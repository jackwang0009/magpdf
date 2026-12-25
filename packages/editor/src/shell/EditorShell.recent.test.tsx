// @vitest-environment jsdom
/** 外壳里的最近使用（《交互设计》6.1）：启动页、文件菜单里的最近打开的文档、新建对话框的默认分组、组件记在本机。 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { RECENT_COMPONENTS_KEY } from './componentPrefs';
import { EditorShell } from './EditorShell';
import type { EditorHost, RecentDocument, TemplateEntry, TemplateHost } from './editorHost';
import { SETTINGS_KEY } from './settings';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

/** 和 `EditorShell.test.tsx` 一样：jsdom 没有的东西给最小桩，外壳才挂得上。 */
beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver ??= StubResizeObserver as unknown as typeof ResizeObserver;
  const original = HTMLCanvasElement.prototype.getContext;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
    ...rest: unknown[]
  ) {
    if (contextId === 'webgl2') return null;
    return (original as (...args: unknown[]) => unknown).call(this, contextId, ...rest);
  } as unknown as HTMLCanvasElement['getContext']);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

// 只固定日期：时间写“今天”“昨天”看的是现在是哪一天
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 24, 9, 30));
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    for (const id of [...editorStore.getState().documentOrder]) {
      editorStore.getState().closeDocument(id);
    }
    editorStore.getState().restoreComponentPrefs([], {});
  });
  vi.useRealTimers();
});

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 组件面板、启动页看的是全局的 store，外壳也用它。 */
async function mount(host: EditorHost | undefined, storage: WorkspaceStorage | null = null) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorShell
        store={editorStore}
        storage={storage}
        demoDocuments={false}
        {...(host ? { host } : {})}
      />,
    );
  });
  await settle();
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const recentFile = (id: string, name: string, folder: string, at: Date): RecentDocument => ({
  id,
  name,
  folder,
  at: at.getTime(),
});

const A = recentFile('id-a', '提单.pdf', 'D:\\单据\\A', new Date(2026, 11, 24, 8, 7));
const B = recentFile('id-b', '提单.pdf', 'D:\\单据\\B', new Date(2026, 11, 23, 14, 5));
const C = recentFile('id-c', '箱唛.pdf', 'D:\\', new Date(2025, 0, 3, 10, 0));

function entry(id: string, name: string): TemplateEntry {
  return {
    id,
    name,
    category: '货代',
    builtin: false,
    overlay: false,
    pageCount: 1,
    pageWidth: 283,
    pageHeight: 283,
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  };
}

interface FakeOptions {
  readonly entries?: readonly RecentDocument[];
  readonly list?: () => Promise<RecentDocument[]>;
  readonly open?: (id: string) => Promise<void>;
  /** 宿主不记最近使用 */
  readonly withoutRecent?: boolean;
  /** 给了就能从模板新建，这些是最近用过的模板 */
  readonly recentTemplates?: readonly string[];
}

function fakeHost(options: FakeOptions = {}) {
  let entries = [...(options.entries ?? [])];
  const calls = { open: [] as string[], remove: [] as (string | undefined)[], openDialog: 0 };
  const templates: TemplateHost = {
    list: () => Promise.resolve([entry('box', '箱唛')]),
    create: () => Promise.resolve(),
    store: () => Promise.reject(new Error('这个用例用不到')),
    recentTemplates: () => Promise.resolve(options.recentTemplates ?? []),
  };
  const host: EditorHost = {
    openDocument: () => {
      calls.openDialog += 1;
      return Promise.resolve();
    },
    tileProvider: () => undefined,
    documentEditor: () => undefined,
    onNotice: () => () => undefined,
    ...(options.withoutRecent
      ? {}
      : {
          recent: {
            documents: options.list ?? (() => Promise.resolve([...entries])),
            open: (id) => {
              calls.open.push(id);
              return options.open?.(id) ?? Promise.resolve();
            },
            remove: (id) => {
              calls.remove.push(id);
              entries = id === undefined ? [] : entries.filter((other) => other.id !== id);
              return Promise.resolve([...entries]);
            },
          },
        }),
    ...(options.recentTemplates ? { templates } : {}),
  };
  return { host, calls };
}

const startPage = () => document.querySelector('.mg-start');
const rows = () => [...document.querySelectorAll<HTMLElement>('.mg-start-row')];
const rowButton = (index: number) =>
  rows()[index]!.querySelector<HTMLButtonElement>('.mg-start-open')!;
const rowTexts = () =>
  rows().map((row) =>
    ['.mg-start-name', '.mg-start-folder', '.mg-start-time'].map(
      (selector) => row.querySelector(selector)?.textContent,
    ),
  );

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((b) => b.textContent === text);
  if (!found) throw new Error(`没有按钮 ${text}`);
  return found;
}

async function click(element: HTMLElement) {
  act(() => element.click());
  await settle();
}

async function keyDown(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  await settle();
  return event;
}

/** 展开文件菜单（不等读取），返回按名字找菜单项的方法。 */
function openFileMenu() {
  const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === t.menu.file,
  )!;
  act(() => menu.click());
  return (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
      (button) => button.querySelector('.mg-menu-label')?.textContent === label,
    );
}

const submenuLabels = () =>
  [...document.querySelectorAll('.mg-recent-menu .mg-menu-label')].map((el) => el.textContent);

const alert = () => document.querySelector('[role="alertdialog"]');
const checkedGroup = () =>
  document.querySelector('.mg-new-group:has(input:checked)')?.textContent ?? null;

describe('启动页', () => {
  it('两个按钮、拖放提示、最近打开的文档', async () => {
    await mount(fakeHost({ entries: [A, B, C] }).host);
    const page = startPage()!;
    expect(buttonByText(page, '打开…').title).toBe('打开…（Ctrl+O）');
    expect(buttonByText(page, '新建…').title).toBe('新建…（Ctrl+N）');
    expect(page.textContent).toContain('也可以把 PDF 拖进来');
    expect(page.querySelector('h2')?.textContent).toBe('最近打开的文档');
    expect(rowTexts()).toEqual([
      ['提单.pdf', 'D:\\单据\\A', '08:07'],
      ['提单.pdf', 'D:\\单据\\B', '昨天 14:05'],
      ['箱唛.pdf', 'D:\\', '2025 年 1 月 3 日'],
    ]);
    expect(rowButton(0).title).toBe('D:\\单据\\A\\提单.pdf');
    expect(rowButton(2).title).toBe('D:\\箱唛.pdf');
    expect(document.querySelector('.mg-watermark')).toBeNull();
  });

  it('没接宿主时还是原来那句话', async () => {
    await mount(undefined);
    expect(startPage()).toBeNull();
    expect(document.querySelector('.mg-watermark')?.textContent).toBe('没有打开的文档');
  });

  it('宿主不记最近使用时只有两个按钮和提示，文件菜单里也没有那一项', async () => {
    await mount(fakeHost({ withoutRecent: true }).host);
    expect(startPage()?.textContent).toBe('打开…新建…也可以把 PDF 拖进来');
    const item = openFileMenu();
    expect(item('打开…')).toBeDefined();
    expect(item('最近打开的文档')).toBeUndefined();
  });

  it('没有记录时不显示那一段', async () => {
    await mount(fakeHost().host);
    expect(document.querySelector('.mg-start-recent')).toBeNull();
  });

  it('“打开…”走系统对话框，“新建…”开新建对话框', async () => {
    const fake = fakeHost({ recentTemplates: [] });
    await mount(fake.host);
    await click(buttonByText(startPage()!, '打开…'));
    expect(fake.calls.openDialog).toBe(1);
    await click(buttonByText(startPage()!, '新建…'));
    expect(document.querySelector('dialog.mg-template-browser')).not.toBeNull();
  });

  it('点一行打开；打开过程中那一行和两个按钮不能点', async () => {
    const gate = deferred<void>();
    const fake = fakeHost({ entries: [A, B], open: () => gate.promise });
    await mount(fake.host);
    await click(rowButton(1));
    expect(fake.calls.open).toEqual(['id-b']);
    expect(rowButton(1).disabled).toBe(true);
    expect(rowButton(0).disabled).toBe(false);
    expect(buttonByText(startPage()!, '打开…').disabled).toBe(true);
    expect(buttonByText(startPage()!, '新建…').disabled).toBe(true);
    await act(async () => gate.resolve());
    await settle();
    expect(rowButton(1).disabled).toBe(false);
    expect(buttonByText(startPage()!, '打开…').disabled).toBe(false);
  });

  it('打不开的弹提示，那一条留着；提示里点“从列表里去掉”才去掉', async () => {
    const fake = fakeHost({
      entries: [A, B],
      open: () => Promise.reject(new Error('找不到这个文件')),
    });
    await mount(fake.host);
    await click(rowButton(0));
    expect(alert()?.textContent).toContain('这个文件打不开：找不到这个文件');
    await click(buttonByText(alert()!, '知道了'));
    expect(rows()).toHaveLength(2);
    expect(fake.calls.remove).toEqual([]);

    await click(rowButton(0));
    await click(buttonByText(alert()!, '从列表里去掉'));
    expect(alert()).toBeNull();
    expect(fake.calls.remove).toEqual(['id-a']);
    expect(rowTexts().map(([, folder]) => folder)).toEqual(['D:\\单据\\B']);
  });

  it('去掉一条：小按钮和 Delete 键，焦点落到下一行；清空列表', async () => {
    const fake = fakeHost({ entries: [A, B, C] });
    await mount(fake.host);
    act(() => rowButton(1).focus());
    await keyDown(rowButton(1), { key: 'Delete' });
    expect(fake.calls.remove).toEqual(['id-b']);
    expect(rows()).toHaveLength(2);
    expect(document.activeElement).toBe(rowButton(1));
    expect(rowButton(1).title).toBe('D:\\箱唛.pdf');

    // 按住不放不接着删
    await keyDown(rowButton(1), { key: 'Delete', repeat: true });
    expect(rows()).toHaveLength(2);

    const remove = rows()[1]!.querySelector<HTMLButtonElement>('.mg-start-remove')!;
    expect(remove.getAttribute('aria-label')).toBe('从列表里去掉 箱唛.pdf');
    await click(remove);
    expect(document.activeElement).toBe(rowButton(0));

    await click(buttonByText(startPage()!, '清空列表'));
    expect(fake.calls.remove).toEqual(['id-b', 'id-c', undefined]);
    expect(document.querySelector('.mg-start-recent')).toBeNull();
    expect(document.activeElement).toBe(buttonByText(startPage()!, '打开…'));
  });

  it('回到启动页重新读一次，先前迟到的结果不盖新的', async () => {
    const first = deferred<RecentDocument[]>();
    let reads = 0;
    const fake = fakeHost({
      list: () => (++reads === 1 ? first.promise : Promise.resolve([B])),
    });
    await mount(fake.host);
    act(() =>
      editorStore.getState().openDocument({
        id: 'engine-9',
        name: '别的.pdf',
        dirty: false,
        version: 0,
        pages: [{ index: 0, width: 600, height: 800, objects: [] }],
      }),
    );
    await settle();
    expect(startPage()).toBeNull();
    act(() => editorStore.getState().closeDocument('engine-9'));
    await settle();
    expect(rowTexts().map(([, folder]) => folder)).toEqual(['D:\\单据\\B']);
    await act(async () => first.resolve([A, C]));
    await settle();
    expect(rowTexts().map(([, folder]) => folder)).toEqual(['D:\\单据\\B']);
  });

  it('在这一页按 Tab 挪焦点，不收起面板', async () => {
    await mount(fakeHost({ entries: [A] }).host);
    const event = await keyDown(rowButton(0), { key: 'Tab' });
    expect(event.defaultPrevented).toBe(false);
    expect(editorStore.getState().panelsHidden).toBe(false);
  });
});

describe('文件菜单：最近打开的文档', () => {
  it('读到之前灰着；同名的带上文件夹名；点一条打开', async () => {
    const fake = fakeHost({ entries: [A, B, C] });
    await mount(fake.host);
    const item = openFileMenu();
    expect(item('最近打开的文档')!.disabled).toBe(true);
    await settle();
    expect(item('最近打开的文档')!.disabled).toBe(false);
    act(() => item('最近打开的文档')!.click());
    expect(submenuLabels()).toEqual(['提单.pdf（A）', '提单.pdf（B）', '箱唛.pdf', '清空列表']);
    expect(item('提单.pdf（B）')!.title).toBe('D:\\单据\\B\\提单.pdf');
    await click(item('提单.pdf（B）')!);
    expect(fake.calls.open).toEqual(['id-b']);
    expect(document.querySelector('.mg-menu-popup')).toBeNull();
  });

  it('清空列表以后启动页上的也没了，菜单里那一项灰着', async () => {
    const fake = fakeHost({ entries: [A] });
    await mount(fake.host);
    let item = openFileMenu();
    await settle();
    act(() => item('最近打开的文档')!.click());
    await click(item('清空列表')!);
    expect(fake.calls.remove).toEqual([undefined]);
    expect(document.querySelector('.mg-start-recent')).toBeNull();
    item = openFileMenu();
    await settle();
    expect(item('最近打开的文档')!.disabled).toBe(true);
  });
});

describe('新建对话框默认选哪一组', () => {
  it('Ctrl+N：有最近使用时选在“最近使用”', async () => {
    await mount(fakeHost({ recentTemplates: ['box'] }).host);
    await keyDown(window, { key: 'n', ctrlKey: true });
    expect(checkedGroup()).toBe('最近使用');
  });

  it('“从模板新建…”还是选在“我的模板”', async () => {
    await mount(fakeHost({ recentTemplates: ['box'] }).host);
    const item = openFileMenu();
    await click(item('从模板新建…')!);
    expect(checkedGroup()).toBe('我的模板');
  });
});

describe('组件面板的最近使用记在本机', () => {
  it('开机读回来，用过新的就存下', async () => {
    const data = new Map([[RECENT_COMPONENTS_KEY, '["code128"]']]);
    await mount(fakeHost().host, {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => void data.set(key, value),
      removeItem: (key) => void data.delete(key),
    });
    expect(editorStore.getState().recentComponents).toEqual(['code128']);
    act(() => editorStore.getState().noteComponentUsed('qr'));
    expect(JSON.parse(data.get(RECENT_COMPONENTS_KEY)!)).toEqual(['qr', 'code128']);
  });
});

describe('启动页开关（偏好设置）', () => {
  afterEach(() => {
    act(() => editorStore.getState().setSettings(DEFAULT_SETTINGS));
  });

  const hint = () => document.querySelector('.mg-watermark-hint')?.textContent;

  it('关掉以后文档区只写怎么打开，键照现在的快捷键；没有键时说菜单；打开马上回来', async () => {
    const saved = new Map([[SETTINGS_KEY, JSON.stringify({ startPage: false })]]);
    const storage: WorkspaceStorage = {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => void saved.set(key, value),
      removeItem: (key) => void saved.delete(key),
    };
    await mount(fakeHost({ entries: [A] }).host, storage);
    expect(startPage()).toBeNull();
    expect(hint()).toBe('把 PDF 拖进来，或者按 Ctrl + O 打开');
    act(() =>
      editorStore
        .getState()
        .setSettings({ ...DEFAULT_SETTINGS, startPage: false, shortcuts: { 'file.open': [] } }),
    );
    expect(hint()).toBe('把 PDF 拖进来，或者用「文件 → 打开…」打开');
    act(() => editorStore.getState().setSettings(DEFAULT_SETTINGS));
    await settle();
    expect(startPage()).not.toBeNull();
    expect(hint()).toBeUndefined();
  });
});
