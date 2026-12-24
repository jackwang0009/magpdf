// @vitest-environment jsdom
/** 存储为模板：分类能挑已有的、“存到”哪里、同名的要勾“换掉原来的”（《交互设计》6.1）。 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import type {
  StoreTemplateOptions,
  TemplateEntry,
  TemplateFolder,
  TemplateHost,
  TemplateLibraryHost,
} from './editorHost';
import { StoreTemplateDialog } from './TemplateDialogs';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom 没有模态对话框
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function unmount(): void {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
}

afterEach(unmount);

function entry(id: string, name: string, category: string, builtin = false): TemplateEntry {
  return {
    id,
    name,
    category,
    builtin,
    overlay: false,
    pageCount: 1,
    pageWidth: mmToPt(100),
    pageHeight: mmToPt(100),
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  };
}

const COMPANY: TemplateFolder = { id: 'shared-a', name: '公司', path: 'D:\\同步盘\\公司' };

interface Options {
  /** 给了共享文件夹时宿主能管理模板 */
  readonly folders?: readonly TemplateFolder[];
  readonly mine?: TemplateEntry[];
  readonly shared?: readonly TemplateEntry[];
  readonly initialFolder?: string | null;
  readonly refuse?: () => string | null;
}

function setup({
  folders,
  mine = [entry('box', '箱唛', '标签'), entry('bl', 'Invoice', '未分类')],
  shared = [entry('shared:1', '订舱单', '订舱')],
  initialFolder,
  refuse,
}: Options = {}) {
  const stores: [string, string, string, StoreTemplateOptions | undefined][] = [];
  const stored: [string, string | null][] = [];
  const library: Partial<TemplateLibraryHost> = {
    folders: () => Promise.resolve(folders ?? []),
    sharedList: () => Promise.resolve({ templates: shared, truncated: false }),
  };
  const templates: TemplateHost = {
    list: () => Promise.resolve([entry('builtin:x', '进仓标签', '标签', true), ...mine]),
    create: () => Promise.reject(new Error('这个对话框用不到')),
    store: (documentId, name, category, options) => {
      stores.push([documentId, name, category, options]);
      const reason = refuse?.() ?? null;
      if (reason !== null) return Promise.reject(new Error(reason));
      return Promise.resolve(entry('new', name, category || '未分类'));
    },
    ...(folders ? { library: library as TemplateLibraryHost } : {}),
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <StoreTemplateDialog
        templates={templates}
        documentId="engine-1"
        suggestedName="提单"
        initialFolder={initialFolder}
        onStored={(item, folder) => stored.push([item.name, folder])}
        onClose={() => {}}
      />,
    ),
  );
  const view = container;
  const field = (label: string) => {
    const found = [...view.querySelectorAll('label')].find(
      (l) => l.querySelector('span')?.textContent === label,
    );
    const input = found?.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error(`没有输入框 ${label}`);
    return input;
  };
  const save = () =>
    [...view.querySelectorAll('button')].find((b) => b.textContent === '存入模板库')!;
  return {
    view,
    name: () => field('名称'),
    category: () => field('分类'),
    destination: () => view.querySelector('select'),
    replace: () => view.querySelector<HTMLInputElement>('input[type="checkbox"]'),
    save,
    text: () => view.textContent ?? '',
    alert: () => view.querySelector('[role="alert"]')?.textContent ?? null,
    options: () => {
      const id = field('分类').getAttribute('list')!;
      return [...document.getElementById(id)!.querySelectorAll('option')].map((o) => o.value);
    },
    stores,
    stored,
  };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function choose(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function click(element: HTMLElement) {
  act(() => element.click());
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('存储为模板对话框', () => {
  it('分类能挑已有的（内置的不算）；没有共享文件夹时没有“存到”，存进“我的模板”', async () => {
    const dialog = setup();
    await settle();
    expect(dialog.destination()).toBeNull();
    expect(dialog.options()).toEqual(['标签', '未分类']);
    expect(dialog.name().value).toBe('提单');
    type(dialog.category(), ' 货代 ');
    click(dialog.save());
    await settle();
    expect(dialog.stores).toEqual([['engine-1', '提单', '货代', { folder: null, replace: false }]]);
    expect(dialog.stored).toEqual([['提单', null]]);
  });

  it('同一处已经有同分类同名的（不分大小写，没填分类算“未分类”）：要勾“换掉原来的”才能存', async () => {
    const dialog = setup();
    await settle();
    expect(dialog.replace()).toBeNull();
    type(dialog.name(), 'invoice');
    expect(dialog.text()).toContain('已经有「Invoice」了');
    expect(dialog.save().disabled).toBe(true);
    click(dialog.replace()!);
    expect(dialog.save().disabled).toBe(false);
    // 改了名字、又撞上另一份：要重新勾
    type(dialog.name(), '箱唛');
    expect(dialog.replace()).toBeNull();
    type(dialog.category(), '标签');
    expect(dialog.text()).toContain('已经有「箱唛」了');
    expect(dialog.replace()!.checked).toBe(false);
    click(dialog.replace()!);
    click(dialog.save());
    await settle();
    expect(dialog.stores).toEqual([['engine-1', '箱唛', '标签', { folder: null, replace: true }]]);
  });

  it('有共享文件夹时“存到”默认是上次选的，查重名、分类下拉跟着换', async () => {
    const dialog = setup({ folders: [COMPANY], initialFolder: 'shared-a' });
    await settle();
    const select = dialog.destination()!;
    expect([...select.options].map((o) => o.textContent)).toEqual(['我的模板', '公司']);
    expect(select.value).toBe('shared-a');
    expect(dialog.options()).toEqual(['订舱']);
    type(dialog.name(), '订舱单');
    type(dialog.category(), '订舱');
    expect(dialog.text()).toContain('已经有「订舱单」了');
    choose(select, '');
    await settle();
    expect(dialog.text()).not.toContain('已经有');
    choose(select, 'shared-a');
    click(dialog.replace()!);
    click(dialog.save());
    await settle();
    expect(dialog.stores).toEqual([
      ['engine-1', '订舱单', '订舱', { folder: 'shared-a', replace: true }],
    ]);
    expect(dialog.stored).toEqual([['订舱单', 'shared-a']]);
  });

  it('上次选的文件夹已经移除：回到“我的模板”', async () => {
    const dialog = setup({ folders: [COMPANY], initialFolder: 'shared-gone' });
    await settle();
    expect(dialog.destination()!.value).toBe('');
  });

  it('共享文件夹还没读到时不能存，免得存错地方', async () => {
    const dialog = setup({ folders: [COMPANY], initialFolder: 'shared-a' });
    expect(dialog.save().disabled).toBe(true);
    await settle();
    expect(dialog.save().disabled).toBe(false);
  });

  it('存不进去：说原因，重新读一遍这个地方（别人刚存进来的同名能看到）', async () => {
    const mine = [entry('box', '箱唛', '标签')];
    const dialog = setup({
      mine,
      refuse: () => {
        mine.push(entry('other', '提单', '未分类'));
        return '已经有同名的模板';
      },
    });
    await settle();
    click(dialog.save());
    await settle();
    await settle();
    expect(dialog.alert()).toBe('已经有同名的模板');
    expect(dialog.text()).toContain('已经有「提单」了');
    expect(dialog.replace()!.checked).toBe(false);
  });
});
