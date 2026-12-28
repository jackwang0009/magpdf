// @vitest-environment jsdom
/**
 * 模板管理：新建对话框里的“共享模板”和卡片右键菜单、模板库对话框、迟到结果、拖进来导入（《交互设计》6.1）。
 */
import { act } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { t } from '../i18n';
import type {
  NewDocumentSource,
  TemplateEntry,
  TemplateFolder,
  TemplateHost,
  TemplateImportResult,
  TemplateLibraryHost,
} from './editorHost';
import { pickPreview } from './templateCatalog';
import { NewPdfDialog, TemplateLibraryDialog } from './TemplateDialogs';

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

function entry(id: string, name: string, extra: Partial<TemplateEntry> = {}): TemplateEntry {
  return {
    id,
    name,
    category: '货代',
    builtin: false,
    overlay: false,
    pageCount: 1,
    pageWidth: mmToPt(100),
    pageHeight: mmToPt(100),
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
    ...extra,
  };
}

/** 共享文件夹里还没读过缩略图的一份 */
function pending(id: string, name: string, folder: string, category: string): TemplateEntry {
  return entry(id, name, {
    folder,
    category,
    pending: true,
    pageCount: 0,
    pageWidth: 0,
    pageHeight: 0,
  });
}

const COMPANY: TemplateFolder = { id: 'shared-a', name: '公司', path: '\\\\服务器\\模板\\公司' };
const TEAM: TemplateFolder = { id: 'shared-b', name: '部门', path: 'D:\\同步盘\\部门' };

/** 模板库里现在有什么；管理的操作改它，重新读就读到改过的 */
interface World {
  builtin: TemplateEntry[];
  mine: TemplateEntry[];
  folders: TemplateFolder[];
  shared: Record<string, TemplateEntry[]>;
}

function world(): World {
  return {
    builtin: [entry('builtin:carton-mark', '进仓标签', { builtin: true, category: '标签' })],
    mine: [entry('box', '箱唛', { category: '标签' }), entry('bl', '提单')],
    folders: [COMPANY, TEAM],
    shared: {
      'shared-a': [
        pending('shared:1', '订舱单', 'shared-a', '订舱'),
        pending('shared:2', '发票', 'shared-a', '财务'),
      ],
      'shared-b': [
        entry('shared:3', '密码单', { folder: 'shared-b', category: '未分类', locked: true }),
        entry('shared:4', '坏文件', {
          folder: 'shared-b',
          category: '财务',
          problem: '这个文件不是 PDF',
        }),
      ],
    },
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** 读过缩略图的样子 */
function previewed(item: TemplateEntry, pageCount = 1): TemplateEntry {
  return {
    ...item,
    pending: false,
    pageCount,
    pageWidth: mmToPt(210),
    pageHeight: mmToPt(297),
    thumbnail: 'AAAA',
  };
}

/** 一套假的模板库宿主：`calls` 记下调过什么；`override` 换掉某一个方法，`recent` 是“最近使用”的模板编号。 */
function fakeHost(
  state: World,
  override: Partial<TemplateLibraryHost> = {},
  recent?: NonNullable<TemplateHost['recentTemplates']>,
) {
  const calls: string[] = [];
  const creates: NewDocumentSource[] = [];
  const everyShared = () => Object.values(state.shared).flat();
  const find = (id: string) => [...state.mine, ...everyShared()].find((item) => item.id === id)!;
  const library: TemplateLibraryHost = {
    folders: async () => [...state.folders],
    addFolder: async () => {
      calls.push('addFolder');
      state.folders = [COMPANY];
      return [...state.folders];
    },
    removeFolder: async (id) => {
      state.folders = state.folders.filter((folder) => folder.id !== id);
      return [...state.folders];
    },
    sharedList: async (folder) => ({
      templates: [...(state.shared[folder] ?? [])],
      truncated: false,
    }),
    preview: async (id) => {
      calls.push(`preview:${id}`);
      return previewed(find(id));
    },
    update: async (id, name, category) => {
      calls.push(`update:${id}:${name}:${category}`);
      const before = find(id);
      const after = {
        ...before,
        // 共享模板改名就是改文件名，编号跟着变
        id: before.folder === null ? id : `${id}-renamed`,
        name,
        category: category || '未分类',
      };
      const swap = (list: TemplateEntry[]) => list.map((item) => (item.id === id ? after : item));
      state.mine = swap(state.mine);
      for (const key of Object.keys(state.shared)) state.shared[key] = swap(state.shared[key]!);
      return after;
    },
    remove: async (id) => {
      calls.push(`remove:${id}`);
      state.mine = state.mine.filter((item) => item.id !== id);
      for (const key of Object.keys(state.shared)) {
        state.shared[key] = state.shared[key]!.filter((item) => item.id !== id);
      }
    },
    edit: async (id) => {
      calls.push(`edit:${id}`);
    },
    exportTemplate: async (id) => {
      calls.push(`export:${id}`);
      return `${find(id).name}.pdf`;
    },
    importTemplates: async () => null,
    ...override,
  };
  const templates: TemplateHost = {
    list: async () => [...state.builtin, ...state.mine],
    create: async (source) => {
      creates.push(source);
    },
    store: () => Promise.reject(new Error('这个对话框用不到')),
    library,
    ...(recent ? { recentTemplates: recent } : {}),
  };
  return { templates, calls, creates };
}

function render(element: ReactElement): HTMLDivElement {
  unmount();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(element));
  return container;
}

/** 打开模板库或者新建对话框，返回查找用的几个方法。 */
function open(
  host: ReturnType<typeof fakeHost>,
  options: {
    readonly variant?: 'new' | 'library';
    readonly initialImport?: TemplateImportResult;
    /** 新建对话框打开时指定的分组（“从模板新建…”） */
    readonly initialGroup?: 'mine';
  } = {},
) {
  const statuses: string[] = [];
  let closed = 0;
  const props = {
    templates: host.templates,
    setStatusMessage: (text: string) => statuses.push(text),
    onClose: () => closed++,
  };
  const view = render(
    options.variant === 'new' ? (
      <NewPdfDialog {...props} initialGroup={options.initialGroup} />
    ) : (
      <TemplateLibraryDialog {...props} initialImport={options.initialImport} />
    ),
  );
  const dialogs = () => [...view.querySelectorAll('dialog')];
  const radio = (name: string) => {
    const label = [...view.querySelectorAll('.mg-new-group')].find((l) => l.textContent === name);
    const input = label?.querySelector('input');
    if (!input) throw new Error(`没有分组 ${name}`);
    return input;
  };
  const groups = () => [...view.querySelectorAll('.mg-new-group')].map((l) => l.textContent);
  const cards = () => [...view.querySelectorAll<HTMLButtonElement>('.mg-template-card')];
  const card = (name: string) => {
    const found = cards().find(
      (b) => b.querySelector('.mg-template-card-name')?.textContent === name,
    );
    if (!found) throw new Error(`没有模板卡片 ${name}`);
    return found;
  };
  /** 最上面那一层对话框里的按钮 */
  const button = (text: string) => {
    const top = dialogs().at(-1)!;
    const found = [...top.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  const menuItem = (text: string) => {
    const found = [...view.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (item) => item.textContent === text,
    );
    if (!found) throw new Error(`没有菜单项 ${text}`);
    return found;
  };
  const input = (label: string) => {
    const found = [...dialogs().at(-1)!.querySelectorAll('label')].find(
      (l) => l.querySelector('span')?.textContent === label,
    );
    const field = found?.querySelector('input');
    if (!field) throw new Error(`没有输入框 ${label}`);
    return field;
  };
  return {
    view,
    dialogs,
    radio,
    groups,
    cards,
    cardNames: () =>
      cards().map((b) => b.querySelector('.mg-template-card-name')?.textContent ?? ''),
    card,
    button,
    menu: () => view.querySelector('[role="menu"]'),
    menuItem,
    input,
    category: () => view.querySelector<HTMLSelectElement>('select[aria-label="分类"]')!,
    search: () => view.querySelector<HTMLInputElement>('input[type="search"]')!,
    text: () => view.textContent ?? '',
    alerts: () => [...view.querySelectorAll('[role="alert"]')].map((a) => a.textContent),
    statuses,
    closed: () => closed,
  };
}

function click(element: HTMLElement) {
  act(() => element.click());
}

function type(field: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function choose(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function press(element: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => {
    element.dispatchEvent(event);
  });
  return event;
}

function cancel(dialog: Element) {
  act(() => {
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  });
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 合成一个带文件的拖动事件；`files` 给 null 是不带文件的拖动。 */
function drag(target: Element, kind: string, files: readonly File[] | null) {
  const event = new Event(kind, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types: files ? ['Files'] : ['text/plain'],
      files: files ?? [],
      dropEffect: 'uninitialized',
    },
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('新建 PDF 对话框：共享模板', () => {
  it('有共享文件夹时在“我的模板”后面多一组“共享模板”，默认还是空白文档', async () => {
    const view = open(fakeHost(world()), { variant: 'new' });
    await settle();
    expect(view.groups()).toEqual(['空白文档', '内置模板', '我的模板', '共享模板']);
    expect(view.radio('空白文档').checked).toBe(true);
    const bare = open(fakeHost({ ...world(), folders: [] }), { variant: 'new' });
    await settle();
    expect(bare.groups()).toEqual(['空白文档', '内置模板', '我的模板']);
  });

  it('读着的时候写“正在读取共享文件夹…”；读不出来的文件夹写原因，别的照样列；几个文件夹按名字分段', async () => {
    const slow = deferred<{ templates: TemplateEntry[]; truncated: boolean }>();
    const state = world();
    const view = open(
      fakeHost(state, {
        sharedList: (folder) =>
          folder === 'shared-a'
            ? slow.promise
            : Promise.reject(new Error('打不开共享文件夹 D:\\同步盘\\部门')),
      }),
      { variant: 'new' },
    );
    await settle();
    click(view.radio('共享模板'));
    expect(view.text()).toContain('正在读取共享文件夹…');
    expect(view.alerts()).toEqual(['打不开共享文件夹 D:\\同步盘\\部门']);
    slow.resolve({ templates: state.shared['shared-a']!, truncated: true });
    await settle();
    expect(view.text()).not.toContain('正在读取共享文件夹…');
    expect(view.text()).toContain('这个文件夹里的 PDF 太多，只列出了一部分。');
    expect(view.cardNames()).toEqual(['订舱单', '发票']);
    const headings = [...view.view.querySelectorAll('.mg-template-folder > h3')];
    expect(headings.map((h) => h.textContent)).toEqual(['公司', '部门']);
    expect(headings[0]!.getAttribute('title')).toBe(COMPANY.path);
  });

  it('只有一个共享文件夹时不写文件夹名；空文件夹说一声', async () => {
    const view = open(fakeHost({ ...world(), folders: [COMPANY], shared: { 'shared-a': [] } }), {
      variant: 'new',
    });
    await settle();
    click(view.radio('共享模板'));
    expect(view.view.querySelector('.mg-template-folder > h3')).toBeNull();
    expect(view.text()).toContain('这个文件夹里还没有模板。');
  });

  it('没读过的卡片只有名字和占位图；一张一张取预览，同时只有一张在途', async () => {
    const state = world();
    const held: Deferred<TemplateEntry>[] = [];
    const ids: string[] = [];
    const view = open(
      fakeHost(state, {
        preview: (id) => {
          ids.push(id);
          held.push(deferred<TemplateEntry>());
          return held.at(-1)!.promise;
        },
      }),
      { variant: 'new' },
    );
    await settle();
    // 没切到“共享模板”不取
    expect(ids).toEqual([]);
    click(view.radio('共享模板'));
    await settle();
    expect(view.card('订舱单').textContent).toBe('订舱单');
    expect(view.card('订舱单').querySelector('.mg-template-blank')).not.toBeNull();
    expect(ids).toEqual(['shared:1']);
    held[0]!.resolve(previewed(state.shared['shared-a']![0]!, 3));
    await settle();
    expect(view.card('订舱单').textContent).toBe('订舱单210 × 297 mm · 3 页订舱');
    expect(view.card('订舱单').querySelector('img')).not.toBeNull();
    expect(ids).toEqual(['shared:1', 'shared:2']);
  });

  it('预览取不到：卡片写“打不开”，原因在悬停提示里，不反复重试', async () => {
    const state = world();
    const host = fakeHost(state, {
      preview: async (id) => {
        host.calls.push(`preview:${id}`);
        throw new Error('打不开这个文件');
      },
    });
    const view = open(host, { variant: 'new' });
    await settle();
    click(view.radio('共享模板'));
    await settle();
    await settle();
    expect(host.calls).toEqual(['preview:shared:1', 'preview:shared:2']);
    expect(view.card('订舱单').textContent).toBe('订舱单打不开订舱');
    expect(view.card('订舱单').title).toBe('打不开这个文件');
  });

  it('有打开密码的写“有打开密码”，能新建；打不开的写“打不开”，不能新建', async () => {
    const host = fakeHost(world());
    const view = open(host, { variant: 'new' });
    await settle();
    click(view.radio('共享模板'));
    await settle();
    expect(view.card('密码单').textContent).toContain('有打开密码');
    expect(view.card('坏文件').textContent).toContain('打不开');
    expect(view.card('坏文件').title).toBe('这个文件不是 PDF');
    click(view.card('坏文件'));
    expect(view.button('新建').disabled).toBe(true);
    press(view.card('坏文件'), 'Enter');
    await settle();
    expect(host.creates).toEqual([]);
    click(view.card('密码单'));
    click(view.button('新建'));
    await settle();
    expect(host.creates).toEqual([{ kind: 'template', id: 'shared:3' }]);
  });
});

describe('新建 PDF 对话框：迟到的预览和列表', () => {
  /** 预览一直不回来，测试自己放 */
  function slowPreviews(state: World) {
    const held: { id: string; answer: Deferred<TemplateEntry> }[] = [];
    const host = fakeHost(state, {
      preview: (id) => {
        const answer = deferred<TemplateEntry>();
        held.push({ id, answer });
        return answer.promise;
      },
    });
    return { host, held };
  }

  it('对话框关掉以后回来的预览不理，也不再往下取', async () => {
    const state = world();
    const { host, held } = slowPreviews(state);
    const view = open(host, { variant: 'new' });
    await settle();
    click(view.radio('共享模板'));
    await settle();
    expect(held.map((h) => h.id)).toEqual(['shared:1']);
    unmount();
    held[0]!.answer.resolve(previewed(state.shared['shared-a']![0]!));
    await settle();
    expect(held).toHaveLength(1);
  });

  it('换了分组以后回来的预览丢掉，切回来重新取', async () => {
    const state = world();
    const { host, held } = slowPreviews(state);
    const view = open(host, { variant: 'new' });
    await settle();
    click(view.radio('共享模板'));
    await settle();
    click(view.radio('我的模板'));
    held[0]!.answer.resolve(previewed(state.shared['shared-a']![0]!, 99));
    await settle();
    expect(held).toHaveLength(1);
    click(view.radio('共享模板'));
    await settle();
    expect(view.card('订舱单').textContent).toBe('订舱单');
    expect(held.map((h) => h.id)).toEqual(['shared:1', 'shared:1']);
  });

  it('删掉的那一张不会被迟到的预览带回来', async () => {
    const state = world();
    const { host, held } = slowPreviews(state);
    const view = open(host);
    await settle();
    click(view.radio('共享模板'));
    await settle();
    const first = state.shared['shared-a']![0]!;
    click(view.card('订舱单'));
    click(view.button('删除…'));
    click(view.button('删除'));
    await settle();
    held[0]!.answer.resolve(previewed(first));
    await settle();
    expect(view.cardNames()).not.toContain('订舱单');
  });

  it('刷新了列表以后回来的旧预览丢掉，按新列表重新取', async () => {
    const state = world();
    const { host, held } = slowPreviews(state);
    const view = open(host);
    await settle();
    click(view.radio('共享模板'));
    await settle();
    const old = state.shared['shared-a']![0]!;
    // 改掉另一张：列表重新读
    click(view.card('发票'));
    click(view.button('删除…'));
    click(view.button('删除'));
    await settle();
    held[0]!.answer.resolve(previewed(old, 99));
    await settle();
    expect(view.card('订舱单').textContent).toBe('订舱单');
    expect(held.map((h) => h.id)).toEqual(['shared:1', 'shared:1']);
  });

  it('先发出去的旧列表后回来，不盖掉新列表', async () => {
    const state = world();
    state.folders = [COMPANY];
    const lists: Deferred<{ templates: TemplateEntry[]; truncated: boolean }>[] = [];
    const host = fakeHost(state, {
      sharedList: () => {
        lists.push(deferred());
        return lists.at(-1)!.promise;
      },
    });
    const view = open(host);
    await settle();
    // 删一个“我的模板”，列表重新读一遍
    click(view.card('箱唛'));
    click(view.button('删除…'));
    click(view.button('删除'));
    await settle();
    expect(lists).toHaveLength(2);
    lists[1]!.resolve({
      templates: [previewed(pending('new', '新的', 'shared-a', '财务'))],
      truncated: false,
    });
    await settle();
    lists[0]!.resolve({
      templates: [previewed(pending('old', '旧的', 'shared-a', '财务'))],
      truncated: false,
    });
    await settle();
    click(view.radio('共享模板'));
    expect(view.cardNames()).toEqual(['新的']);
  });
});

describe('新建 PDF 对话框：最近使用', () => {
  const recent =
    (...ids: string[]) =>
    () =>
      Promise.resolve(ids);
  const checked = (view: HTMLElement) =>
    view.querySelector('.mg-new-group input:checked')?.parentElement?.textContent;
  const pressed = (card: HTMLButtonElement) => card.getAttribute('aria-pressed') === 'true';
  const submit = async (view: HTMLElement) => {
    act(() => {
      view
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
  };

  it('最上面多一组“最近使用”：打开就选在这一组、选中第一张，焦点在这一组上，直接新建就是它', async () => {
    const host = fakeHost(world(), {}, recent('bl', 'builtin:carton-mark', '没有了'));
    const ui = open(host, { variant: 'new' });
    // 读到之前照旧是空白文档
    expect(checked(ui.view)).toBe('空白文档');
    await settle();
    expect(ui.groups()).toEqual(['最近使用', '空白文档', '内置模板', '我的模板', '共享模板']);
    expect(checked(ui.view)).toBe('最近使用');
    expect(ui.cardNames()).toEqual(['提单', '进仓标签']);
    expect(pressed(ui.card('提单'))).toBe(true);
    expect(document.activeElement).toBe(ui.radio('最近使用'));
    expect(ui.view.querySelector('input[type="search"]')).toBeNull();
    // 我的模板的卡片写分类，内置的不写
    expect(ui.card('提单').querySelectorAll('.mg-template-card-details')).toHaveLength(2);
    expect(ui.card('进仓标签').querySelectorAll('.mg-template-card-details')).toHaveLength(1);
    await submit(ui.view);
    expect(host.creates).toEqual([{ kind: 'template', id: 'bl' }]);
  });

  it('记的模板都不在了、一个也没记过、读不出来：没有这一组，照旧选空白文档', async () => {
    for (const ids of [recent('没有了'), recent(), () => Promise.reject(new Error('读不出来'))]) {
      const ui = open(fakeHost(world(), {}, ids), { variant: 'new' });
      await settle();
      expect(ui.groups()).not.toContain('最近使用');
      expect(checked(ui.view)).toBe('空白文档');
      expect(ui.alerts()).toEqual([]);
    }
  });

  it('读到之前已经点过别的组：不跳过去，这一组照样出现', async () => {
    const slow = deferred<readonly string[]>();
    const ui = open(
      fakeHost(world(), {}, () => slow.promise),
      { variant: 'new' },
    );
    await settle();
    click(ui.radio('内置模板'));
    await act(async () => slow.resolve(['bl']));
    await settle();
    expect(ui.groups()).toContain('最近使用');
    expect(checked(ui.view)).toBe('内置模板');
  });

  it('读到之前在空白文档里填过字、或者用鼠标点过对话框里的地方：不跳过去', async () => {
    for (const touch of [
      (view: HTMLElement) =>
        type(view.querySelector<HTMLInputElement>('input[id$="-pages"]')!, '3'),
      (view: HTMLElement) =>
        act(() => {
          view.querySelector('form')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        }),
    ]) {
      const slow = deferred<readonly string[]>();
      const ui = open(
        fakeHost(world(), {}, () => slow.promise),
        { variant: 'new' },
      );
      await settle();
      touch(ui.view);
      await act(async () => slow.resolve(['bl']));
      await settle();
      expect(ui.groups()).toContain('最近使用');
      expect(checked(ui.view)).toBe('空白文档');
    }
  });

  it('从“从模板新建…”进来选的是“我的模板”，不跳到“最近使用”', async () => {
    const ui = open(fakeHost(world(), {}, recent('bl')), { variant: 'new', initialGroup: 'mine' });
    await settle();
    expect(ui.groups()).toContain('最近使用');
    expect(checked(ui.view)).toBe('我的模板');
  });

  it('共享文件夹的列表晚到：按用过的先后插进来，选中的那张不换；只取列着的那几张的预览', async () => {
    const shared = deferred<{ templates: TemplateEntry[]; truncated: boolean }>();
    const state = world();
    const host = fakeHost(
      state,
      { folders: async () => [COMPANY], sharedList: () => shared.promise },
      recent('shared:1', 'box'),
    );
    const ui = open(host, { variant: 'new' });
    await settle();
    expect(checked(ui.view)).toBe('最近使用');
    expect(ui.cardNames()).toEqual(['箱唛']);
    await act(async () =>
      shared.resolve({ templates: state.shared['shared-a']!, truncated: false }),
    );
    await settle();
    expect(ui.cardNames()).toEqual(['订舱单', '箱唛']);
    expect(pressed(ui.card('箱唛'))).toBe(true);
    expect(pressed(ui.card('订舱单'))).toBe(false);
    expect(host.calls).toEqual(['preview:shared:1']);
  });

  it('只记着共享模板的：默认组在读共享文件夹之前就定了，列表到了这一组才出现，不跳过去', async () => {
    const shared = deferred<{ templates: TemplateEntry[]; truncated: boolean }>();
    const state = world();
    const host = fakeHost(
      state,
      { folders: async () => [COMPANY], sharedList: () => shared.promise },
      recent('shared:2'),
    );
    const ui = open(host, { variant: 'new' });
    await settle();
    expect(ui.groups()).not.toContain('最近使用');
    await act(async () =>
      shared.resolve({ templates: state.shared['shared-a']!, truncated: false }),
    );
    await settle();
    expect(ui.groups()[0]).toBe('最近使用');
    expect(checked(ui.view)).toBe('空白文档');
    click(ui.radio('最近使用'));
    expect(ui.cardNames()).toEqual(['发票']);
    expect(pressed(ui.card('发票'))).toBe(true);
  });

  it('打不开的照样列着，不能选；右键菜单里“从模板新建”灰着', async () => {
    const state = world();
    state.mine.push(entry('bad', '坏的', { problem: '这个文件不是 PDF' }));
    const host = fakeHost(state, {}, recent('bad', 'box'));
    const ui = open(host, { variant: 'new' });
    await settle();
    expect(ui.cardNames()).toEqual(['坏的', '箱唛']);
    expect(pressed(ui.card('箱唛'))).toBe(true);
    click(ui.card('坏的'));
    expect(pressed(ui.card('坏的'))).toBe(false);
    expect(pressed(ui.card('箱唛'))).toBe(true);
    press(ui.card('坏的'), 'F10', { shiftKey: true });
    expect(ui.menuItem('从模板新建').disabled).toBe(true);
    cancel(ui.dialogs()[0]!);
    await submit(ui.view);
    expect(host.creates).toEqual([{ kind: 'template', id: 'box' }]);
  });

  it('改名以后编号变了的共享模板还在这一组里', async () => {
    const host = fakeHost(world(), {}, recent('shared:2'));
    const ui = open(host, { variant: 'new' });
    await settle();
    click(ui.radio('最近使用'));
    press(ui.card('发票'), 'F10', { shiftKey: true });
    click(ui.menuItem('名称和分类…'));
    type(ui.input('名称'), '商业发票');
    click(ui.button('确定'));
    await settle();
    expect(checked(ui.view)).toBe('最近使用');
    expect(ui.cardNames()).toEqual(['商业发票']);
    expect(pressed(ui.card('商业发票'))).toBe(true);
  });
});

describe('预览先取看得见的', () => {
  function box(top: number): DOMRect {
    return { top, bottom: top + 50, height: 50, left: 0, right: 50, width: 50 } as DOMRect;
  }

  it('滚动区域里看得见的那张先取；一张也看不见时按列表的先后', () => {
    const pane = document.createElement('div');
    pane.getBoundingClientRect = () => ({ ...box(100), bottom: 300, height: 200 }) as DOMRect;
    for (const [id, top] of [
      ['a', 0],
      ['b', 40],
      ['c', 150],
      ['d', 500],
    ] as const) {
      const card = document.createElement('button');
      card.dataset.templateId = id;
      card.getBoundingClientRect = () => box(top);
      pane.append(card);
    }
    expect(pickPreview(['a', 'b', 'c', 'd'], pane)).toBe('c');
    expect(pickPreview(['a', 'b', 'd'], pane)).toBe('a');
    expect(pickPreview(['d', 'a'], pane)).toBe('d');
    expect(pickPreview([], pane)).toBeUndefined();
    expect(pickPreview(['x'], null)).toBe('x');
  });
});

describe('模板卡片的右键菜单', () => {
  it('右键、Shift+F10、菜单键都能打开，菜单在对话框里面，五项', async () => {
    const view = open(fakeHost(world()), { variant: 'new' });
    await settle();
    click(view.radio('我的模板'));
    for (const [key, init] of [
      ['F10', { shiftKey: true }],
      ['ContextMenu', {}],
    ] as const) {
      const event = press(view.card('提单'), key, init);
      expect(event.defaultPrevented).toBe(true);
      expect(view.menu()).not.toBeNull();
      expect(view.dialogs()[0]!.contains(view.menu())).toBe(true);
      cancel(view.dialogs()[0]!);
    }
    act(() => {
      view.card('提单').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    const items = [...view.view.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent);
    expect(items).toEqual(['从模板新建', '编辑模板', '名称和分类…', '导出…', '删除…']);
    expect(view.menu()!.getAttribute('aria-label')).toBe('模板“提单”');
  });

  it('Esc 只关菜单、不关对话框，焦点回到卡片', async () => {
    const view = open(fakeHost(world()), { variant: 'new' });
    await settle();
    click(view.radio('我的模板'));
    press(view.card('提单'), 'F10', { shiftKey: true });
    press(document.activeElement!, 'Escape');
    expect(view.menu()).toBeNull();
    expect(document.activeElement).toBe(view.card('提单'));
    press(view.card('提单'), 'F10', { shiftKey: true });
    cancel(view.dialogs()[0]!);
    expect(view.menu()).toBeNull();
    expect(view.closed()).toBe(0);
  });

  it('刷新以后菜单对着的那张没了：菜单收掉，Esc 直接关对话框', async () => {
    const state = world();
    const later = deferred<{ templates: TemplateEntry[]; truncated: boolean }>();
    let lists = 0;
    const host = fakeHost(state, {
      sharedList: async (folder) => {
        // 删掉一份之后重新读的那一次先压着
        if (folder === 'shared-a' && ++lists > 1) return later.promise;
        return { templates: [...(state.shared[folder] ?? [])], truncated: false };
      },
    });
    const view = open(host);
    await settle();
    click(view.radio('共享模板'));
    await settle();
    click(view.card('订舱单'));
    click(view.button('删除…'));
    click(view.button('删除'));
    await settle();
    press(view.card('发票'), 'F10', { shiftKey: true });
    expect(view.menu()).not.toBeNull();
    await act(async () => later.resolve({ templates: [], truncated: false }));
    expect(view.menu()).toBeNull();
    cancel(view.dialogs()[0]!);
    expect(view.closed()).toBe(1);
  });

  it('内置模板没有菜单；宿主不能管理模板时也没有', async () => {
    const view = open(fakeHost(world()), { variant: 'new' });
    await settle();
    click(view.radio('内置模板'));
    press(view.card('进仓标签'), 'F10', { shiftKey: true });
    expect(view.menu()).toBeNull();
    const { templates } = fakeHost(world());
    const bare: TemplateHost = {
      list: templates.list,
      create: templates.create,
      store: templates.store,
    };
    const plain = render(
      <NewPdfDialog templates={bare} setStatusMessage={() => {}} onClose={() => {}} />,
    );
    await settle();
    click(plain.querySelectorAll<HTMLInputElement>('.mg-new-group input')[2]!);
    press(plain.querySelector('.mg-template-card')!, 'F10', { shiftKey: true });
    expect(plain.querySelector('[role="menu"]')).toBeNull();
    expect(plain.textContent).not.toContain('共享模板');
  });

  it('从菜单里“编辑模板”：交给宿主打开，对话框关掉', async () => {
    const host = fakeHost(world());
    const view = open(host, { variant: 'new' });
    await settle();
    click(view.radio('我的模板'));
    press(view.card('提单'), 'F10', { shiftKey: true });
    click(view.menuItem('编辑模板'));
    await settle();
    expect(host.calls).toEqual(['edit:bl']);
    expect(view.closed()).toBe(1);
  });

  it('打不开的模板“从模板新建”“编辑模板”灰着', async () => {
    const view = open(fakeHost(world()));
    await settle();
    click(view.radio('共享模板'));
    await settle(); // 还没读过的那几张在这里读完
    press(view.card('坏文件'), 'F10', { shiftKey: true });
    expect(view.menuItem('从模板新建').disabled).toBe(true);
    expect(view.menuItem('编辑模板').disabled).toBe(true);
    expect(view.menuItem('名称和分类…').disabled).toBe(false);
  });
});

describe('分类下拉', () => {
  it('“全部分类”加上现有的分类；和搜索一起筛，筛完原来选中的取消', async () => {
    const view = open(fakeHost(world()), { variant: 'new' });
    await settle();
    click(view.radio('我的模板'));
    const options = () => [...view.category().options].map((o) => o.textContent);
    expect(options()).toEqual(['全部分类', '标签', '货代']);
    click(view.card('提单'));
    choose(view.category(), '标签');
    expect(view.cardNames()).toEqual(['箱唛']);
    expect(view.button('新建').disabled).toBe(true);
    type(view.search(), '提');
    expect(view.cardNames()).toEqual([]);
    expect(view.text()).toContain('没有匹配的模板');
    type(view.search(), '');
    choose(view.category(), '');
    expect(view.cardNames()).toEqual(['箱唛', '提单']);
  });

  it('共享模板按分类筛时，没有对得上的文件夹整个不列', async () => {
    const view = open(fakeHost(world()), { variant: 'new' });
    await settle();
    click(view.radio('共享模板'));
    await settle();
    choose(view.category(), '订舱');
    expect(view.cardNames()).toEqual(['订舱单']);
    expect(
      [...view.view.querySelectorAll('.mg-template-folder > h3')].map((h) => h.textContent),
    ).toEqual(['公司']);
  });
});

describe('模板库对话框', () => {
  it('标题是“模板库”，只有“我的模板”“共享模板”；没选中时只有“导入…”能点', async () => {
    const view = open(fakeHost(world()));
    await settle();
    expect(view.dialogs()[0]!.getAttribute('aria-label')).toBe('模板库');
    expect(view.groups()).toEqual(['我的模板', '共享模板']);
    expect(view.radio('我的模板').checked).toBe(true);
    for (const name of ['从模板新建', '编辑模板', '名称和分类…', '导出…', '删除…']) {
      expect(view.button(name).disabled).toBe(true);
    }
    expect(view.button('导入…').disabled).toBe(false);
    click(view.card('提单'));
    for (const name of ['从模板新建', '编辑模板', '名称和分类…', '导出…', '删除…']) {
      expect(view.button(name).disabled).toBe(false);
    }
    cancel(view.dialogs()[0]!);
    expect(view.closed()).toBe(1);
  });

  it('灰着的按钮悬停写原因：没选中时说先选中；打不开的模板说它自己的问题', async () => {
    const view = open(fakeHost(world()));
    await settle();
    const names = ['从模板新建', '编辑模板', '名称和分类…', '导出…', '删除…'];
    const titles = () => names.map((name) => view.button(name).title);
    expect(titles()).toEqual(names.map(() => t.templates.selectFirst));
    click(view.radio('共享模板'));
    await settle();
    click(view.card('坏文件'));
    // 新建、编辑灰着；改名、导出、删除照样能做，没有提示
    expect(titles()).toEqual(['这个文件不是 PDF', '这个文件不是 PDF', '', '', '']);
  });

  it('“从模板新建”新建并关掉；“编辑模板”打开并关掉', async () => {
    const host = fakeHost(world());
    const view = open(host);
    await settle();
    click(view.card('提单'));
    click(view.button('从模板新建'));
    await settle();
    expect(host.creates).toEqual([{ kind: 'template', id: 'bl' }]);
    expect(view.closed()).toBe(1);
    const again = open(host);
    await settle();
    click(again.card('箱唛'));
    click(again.button('编辑模板'));
    await settle();
    expect(host.calls).toContain('edit:box');
    expect(again.closed()).toBe(1);
  });

  it('打开失败时原因写在对话框里，对话框不关', async () => {
    const view = open(
      fakeHost(world(), {
        edit: () => Promise.reject(new Error('这份模板正开着，先关掉它')),
      }),
    );
    await settle();
    click(view.card('提单'));
    click(view.button('编辑模板'));
    await settle();
    expect(view.alerts()).toEqual(['这份模板正开着，先关掉它']);
    expect(view.closed()).toBe(0);
  });

  it('没有共享文件夹时“共享模板”里说明一句，点“添加共享文件夹…”加上以后列出来', async () => {
    const state = world();
    state.folders = [];
    const host = fakeHost(state);
    const view = open(host);
    await settle();
    click(view.radio('共享模板'));
    expect(view.text()).toContain('把同步盘或网络共享里的一个文件夹加进来');
    click(view.button('添加共享文件夹…'));
    await settle();
    await settle();
    expect(host.calls).toContain('addFolder');
    expect(view.cardNames()).toEqual(['订舱单', '发票']);
  });

  it('“名称和分类…”：小对话框里改，改完还选着它，焦点回到原来的地方', async () => {
    const host = fakeHost(world());
    const view = open(host);
    await settle();
    click(view.radio('共享模板'));
    await settle();
    click(view.card('发票'));
    click(view.button('名称和分类…'));
    expect(view.dialogs()).toHaveLength(2);
    expect(view.input('名称').value).toBe('发票');
    expect(view.input('分类').value).toBe('财务');
    // 分类能挑这个文件夹里已有的
    const list = view.input('分类').getAttribute('list')!;
    const options = [...document.getElementById(list)!.querySelectorAll('option')];
    // 按拼音排
    expect(options.map((o) => o.value)).toEqual(['财务', '订舱']);
    type(view.input('名称'), '商业发票');
    click(view.button('确定'));
    await settle();
    expect(host.calls).toContain('update:shared:2:商业发票:财务');
    expect(view.dialogs()).toHaveLength(1);
    expect(view.card('商业发票').getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(view.button('名称和分类…'));
    // 从右键菜单改的：焦点回到它的卡片（共享模板改名后编号变了，还是找得到）
    press(view.card('商业发票'), 'F10', { shiftKey: true });
    click(view.menuItem('名称和分类…'));
    type(view.input('名称'), '形式发票');
    click(view.button('确定'));
    await settle();
    expect(document.activeElement).toBe(view.card('形式发票'));
  });

  it('改名失败：原因写在小对话框里；Esc 只关小对话框', async () => {
    const view = open(
      fakeHost(world(), { update: () => Promise.reject(new Error('已经有同名的模板')) }),
    );
    await settle();
    click(view.card('提单'));
    click(view.button('名称和分类…'));
    type(view.input('名称'), '箱唛');
    click(view.button('确定'));
    await settle();
    expect(view.alerts()).toEqual(['已经有同名的模板']);
    cancel(view.dialogs()[1]!);
    expect(view.dialogs()).toHaveLength(1);
    expect(view.closed()).toBe(0);
    expect(document.activeElement).toBe(view.button('名称和分类…'));
  });

  it('删除要先确认：我的模板和共享模板说的话不一样，取消什么也不删', async () => {
    const host = fakeHost(world());
    const view = open(host);
    await settle();
    click(view.card('提单'));
    click(view.button('删除…'));
    expect(view.dialogs()[1]!.textContent).toContain('删除模板“提单”？');
    expect(view.dialogs()[1]!.textContent).toContain(
      '删掉之后找不回来。已经从它新建的文档不受影响。',
    );
    expect(document.activeElement?.textContent).toBe('取消');
    click(view.button('取消'));
    expect(host.calls).toEqual([]);
    click(view.button('删除…'));
    click(view.button('删除'));
    await settle();
    expect(host.calls).toEqual(['remove:bl']);
    expect(view.cardNames()).toEqual(['箱唛']);
    click(view.radio('共享模板'));
    await settle();
    click(view.card('发票'));
    click(view.button('删除…'));
    expect(view.dialogs()[1]!.textContent).toContain(
      '共享文件夹里的文件会一起删掉，别的同事也用不到它了。',
    );
  });

  it('导出：导出了说一声，取消什么也不说', async () => {
    const view = open(fakeHost(world()));
    await settle();
    click(view.card('提单'));
    click(view.button('导出…'));
    await settle();
    expect(view.statuses).toEqual(['已导出模板“提单.pdf”']);
    const cancelled = open(fakeHost(world(), { exportTemplate: async () => null }));
    await settle();
    click(cancelled.card('提单'));
    click(cancelled.button('导出…'));
    await settle();
    expect(cancelled.statuses).toEqual([]);
  });

  it('F2 改名称和分类，Delete 删除（先确认）；在搜索框里按不算', async () => {
    const view = open(fakeHost(world()));
    await settle();
    const card = view.card('提单');
    act(() => card.focus());
    press(card, 'F2');
    expect(view.input('名称').value).toBe('提单');
    cancel(view.dialogs()[1]!);
    expect(document.activeElement).toBe(view.card('提单'));
    press(view.card('提单'), 'Delete');
    expect(view.dialogs()[1]!.textContent).toContain('删除模板“提单”？');
    cancel(view.dialogs()[1]!);
    press(view.search(), 'Delete');
    expect(view.dialogs()).toHaveLength(1);
  });

  it('新建对话框里 F2、Delete 不管', async () => {
    const view = open(fakeHost(world()), { variant: 'new' });
    await settle();
    click(view.radio('我的模板'));
    press(view.card('提单'), 'Delete');
    press(view.card('提单'), 'F2');
    expect(view.dialogs()).toHaveLength(1);
  });
});

const imported = (items: TemplateEntry[], failures: TemplateImportResult['failures'] = []) => ({
  imported: items,
  failures,
});

describe('导入模板', () => {
  it('“导入…”：导进一份时选中它、状态栏说一声、直接打开它的“名称和分类”', async () => {
    const state = world();
    const view = open(
      fakeHost(state, {
        importTemplates: async () => {
          const added = entry('new', '新模板', { category: '未分类' });
          state.mine = [...state.mine, added];
          return imported([added]);
        },
      }),
    );
    await settle();
    click(view.button('导入…'));
    await settle();
    expect(view.statuses).toEqual(['已导入 1 份模板']);
    expect(view.dialogs()).toHaveLength(2);
    expect(view.input('名称').value).toBe('新模板');
    cancel(view.dialogs()[1]!);
    expect(view.card('新模板').getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(view.card('新模板'));
  });

  it('导进几份时选中第一份，没导进来的列出文件名和原因；取消什么也不做', async () => {
    const state = world();
    const answers: (TemplateImportResult | null)[] = [null];
    const view = open(fakeHost(state, { importTemplates: async () => answers.shift() ?? null }));
    await settle();
    click(view.button('导入…'));
    await settle();
    expect(view.statuses).toEqual([]);
    expect(view.dialogs()).toHaveLength(1);
    const added = [entry('n1', '甲'), entry('n2', '乙')];
    state.mine = [...state.mine, ...added];
    answers.push(imported(added, [{ name: '加密.pdf', message: '有打开密码的 PDF 不能导入' }]));
    click(view.button('导入…'));
    await settle();
    expect(view.statuses).toEqual(['已导入 2 份模板']);
    expect(view.dialogs()).toHaveLength(1);
    expect(view.card('甲').getAttribute('aria-pressed')).toBe('true');
    expect(view.alerts()[0]).toContain('有 1 个文件没能导入：');
    expect(view.alerts()[0]).toContain('“加密.pdf”：有打开密码的 PDF 不能导入');
  });

  it('从菜单导入的结果在打开时照样处理', async () => {
    const state = world();
    const added = entry('new', '新模板');
    state.mine = [...state.mine, added];
    const view = open(fakeHost(state), { initialImport: imported([added]) });
    await settle();
    expect(view.statuses).toEqual(['已导入 1 份模板']);
    expect(view.input('名称').value).toBe('新模板');
  });

  it('把 PDF 拖到对话框上：显示提示，松手导入，拦下事件', async () => {
    const state = world();
    const dropped: File[][] = [];
    const host = fakeHost(state, {
      importDropped: async (files) => {
        dropped.push([...files]);
        const added = entry('new', '拖进来的');
        state.mine = [...state.mine, added];
        return imported([added, entry('other', '另一份')]);
      },
    });
    const view = open(host);
    await settle();
    click(view.radio('共享模板'));
    const file = new File(['%PDF'], 'a.pdf', { type: 'application/pdf' });
    const dialog = view.dialogs()[0]!;
    expect(drag(dialog, 'dragenter', [file]).defaultPrevented).toBe(true);
    expect(view.text()).toContain('松开鼠标，导入为模板');
    expect(drag(dialog, 'dragover', [file]).defaultPrevented).toBe(true);
    drag(dialog, 'dragleave', [file]);
    expect(view.text()).not.toContain('松开鼠标，导入为模板');
    drag(dialog, 'dragenter', [file]);
    expect(drag(dialog, 'drop', [file]).defaultPrevented).toBe(true);
    await settle();
    expect(view.text()).not.toContain('松开鼠标，导入为模板');
    expect(dropped).toEqual([[file]]);
    // 导进“我的模板”，切过去选中第一份
    expect(view.radio('我的模板').checked).toBe(true);
    expect(view.card('拖进来的').getAttribute('aria-pressed')).toBe('true');
  });

  it('不带文件的拖动不管；宿主收不了拖放时也不管', async () => {
    const view = open(fakeHost(world(), { importDropped: async () => imported([]) }));
    await settle();
    expect(drag(view.dialogs()[0]!, 'dragenter', null).defaultPrevented).toBe(false);
    expect(drag(view.dialogs()[0]!, 'drop', null).defaultPrevented).toBe(false);
    expect(view.text()).not.toContain('松开鼠标，导入为模板');
    const bare = open(fakeHost(world()));
    await settle();
    const file = new File([''], 'a.pdf');
    expect(drag(bare.dialogs()[0]!, 'dragover', [file]).defaultPrevented).toBe(false);
  });

  it('新建对话框只在“我的模板”这一组收拖放', async () => {
    const calls: number[] = [];
    const view = open(
      fakeHost(world(), {
        importDropped: async (files) => {
          calls.push(files.length);
          return imported([]);
        },
      }),
      { variant: 'new' },
    );
    await settle();
    const file = new File(['%PDF'], 'a.pdf');
    expect(drag(view.dialogs()[0]!, 'drop', [file]).defaultPrevented).toBe(false);
    click(view.radio('我的模板'));
    expect(drag(view.dialogs()[0]!, 'drop', [file]).defaultPrevented).toBe(true);
    await settle();
    expect(calls).toEqual([1]);
  });

  it('上面开着小对话框时拖进来不导入', async () => {
    const calls: number[] = [];
    const view = open(
      fakeHost(world(), {
        importDropped: async (files) => {
          calls.push(files.length);
          return imported([]);
        },
      }),
    );
    await settle();
    click(view.card('提单'));
    click(view.button('删除…'));
    const file = new File(['%PDF'], 'a.pdf');
    expect(drag(view.dialogs()[0]!, 'drop', [file]).defaultPrevented).toBe(true);
    await settle();
    expect(calls).toEqual([]);
  });

  it('拖进来发不出去时的说明写在对话框里', async () => {
    const view = open(
      fakeHost(world(), {
        importDropped: () => Promise.reject(new Error('这台电脑上的 WebView2 太旧')),
      }),
    );
    await settle();
    drag(view.dialogs()[0]!, 'drop', [new File(['%PDF'], 'a.pdf')]);
    await settle();
    expect(view.alerts()).toEqual(['这台电脑上的 WebView2 太旧']);
  });
});
