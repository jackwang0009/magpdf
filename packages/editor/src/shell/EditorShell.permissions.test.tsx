// @vitest-environment jsdom
// 作者用权限密码限制了的文档在外壳里（《交互设计》6.9“权限”）：提示条、密码框、菜单和快捷键；解开以后马上恢复；
// 密码对了接着做刚才那一步，当时的东西变了就安静地不做。接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { EVENT, METHOD } from '@magpdf/protocol';
import type { DocPermissions } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import type { EngineSessionOptions } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import type { FakePage } from '../engine/fakeEngine';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { EditorShell } from './EditorShell';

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
let session: EngineSession | null = null;

const store = editorStore;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    for (const id of [...store.getState().documentOrder]) store.getState().closeDocument(id);
    store.getState().setStatusMessage(null);
    store.getState().setCanvasMenu(null);
    store.getState().clearPermissionRequest();
  });
  session?.dispose();
  session = null;
});

function memoryStorage(): WorkspaceStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const OWNER = '权限-密码';
/** 不许修改、不许动页面，复制打印照常 */
const NO_MODIFY: DocPermissions = { modify: false, assemble: false, copy: true, print: 'full' };
const DOC = 'engine-1';

function page(pageId: number, objects: FakePage['objects']): FakePage {
  return {
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects,
    checked: true,
  };
}

/** 两页：第 1 页两个方框，第 2 页一个方框、一张图。 */
function pages(): FakePage[] {
  return [
    page(20, [
      { id: 2, kind: 'path', bbox: [10, 300, 110, 400] },
      { id: 4, kind: 'path', bbox: [130, 300, 230, 400] },
    ]),
    page(21, [
      { id: 3, kind: 'path', bbox: [10, 300, 110, 400] },
      { id: 6, kind: 'image', bbox: [130, 300, 230, 400] },
    ]),
  ];
}

async function mount(permissions: DocPermissions, options: Partial<EngineSessionOptions> = {}) {
  const engine = new FakeEngine();
  const protection = { permissions, ownerPassword: OWNER };
  const info = engine.open('提单.pdf', pages(), false, protection);
  /** 扣住解锁的回话：在这之间改界面的状态 */
  let gate = Promise.resolve();
  const unlock = vi.fn(async (docId: number, password: string) => {
    await gate;
    return engine.unlock(docId, password);
  });
  const hold = () => {
    let release = () => {};
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => release();
  };
  session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
    unlockDocument: unlock,
    ...options,
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorShell store={store} storage={memoryStorage()} demoDocuments={false} host={session!} />,
    );
  });
  await act(async () => session!.attach());
  await settle();
  const select = async (...ids: string[]) => {
    await act(async () => store.getState().setSelection(DOC, ids));
    await settle();
  };
  return { engine, unlock, hold, select, protection };
}

async function press(key: string, modifiers: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
  await act(async () => {
    window.dispatchEvent(event);
  });
  await settle();
}

/** Ctrl+X 发出的 `cut` 事件（脚本派发的：写进事件自带的数据里）。 */
async function cutEvent() {
  const written = new Map<string, string>();
  const event = new Event('cut', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { setData: (type: string, value: string) => void written.set(type, value) },
  });
  await act(async () => {
    document.body.dispatchEvent(event);
  });
  await settle();
}

async function openMenu(menu: string) {
  const open = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === menu,
  )!;
  await act(async () => open.click());
  return open;
}

const menuItem = (item: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup button')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === item,
  )!;

/** 菜单栏里一个菜单的一项；返回灰没灰、悬停说明。 */
async function menuBarItem(menu: string, item: string) {
  const open = await openMenu(menu);
  const found = menuItem(item);
  const result = { disabled: found.disabled, title: found.title };
  await act(async () => open.click());
  return result;
}

async function chooseMenu(menu: string, item: string) {
  await openMenu(menu);
  await act(async () => menuItem(item).click());
  await settle();
}

const banners = () =>
  [...document.querySelectorAll('.mg-doc-banner')].map((banner) => banner.textContent);
const unlockButton = () =>
  document.querySelector<HTMLButtonElement>('.mg-permission-banner button')!;
const dialogs = () => [...document.querySelectorAll<HTMLDialogElement>('.mg-permission-password')];
const dialog = () => dialogs()[0] ?? null;
const message = () => dialog()?.querySelector('.mg-document-password-message')?.textContent ?? null;
const alert = () => dialog()?.querySelector('[role="alert"]')?.textContent ?? null;
const banner = (...items: string[]) =>
  format(t.permission.banner, { items: items.join(t.permission.itemSeparator) }) +
  t.permission.unlock;

async function submit(password: string) {
  const input = dialog()!.querySelector('input')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, password);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => {
    dialog()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  // 第一轮：引擎回话、框收起来；第二轮：接着做的那一步（读文件、发请求这些异步的事）
  await settle();
  await settle();
}

async function cancel() {
  const button = [...dialog()!.querySelectorAll('button')].find(
    (found) => found.textContent === t.documentPassword.cancel,
  )!;
  await act(async () => button.click());
  await settle();
}

const ids = (engine: FakeEngine, method: string) =>
  engine.transport.requests
    .filter((request) => request.method === method)
    .map((request) => (request.params as { ids: number[] }).ids);

describe('提示条和密码框', () => {
  it('提示条只列不许的；点“输入权限密码…”弹框，密码不对标红再试', async () => {
    const { unlock } = await mount({ ...NO_MODIFY, print: 'none' });
    expect(banners()).toEqual([banner(t.permission.noModify, t.permission.noPrint)]);
    await act(async () => unlockButton().click());
    await settle();
    expect(dialog()!.getAttribute('aria-label')).toBe(t.permission.title);
    expect(message()).toBe(format(t.permission.messages.modify, { name: '提单.pdf' }));
    await submit('不对的');
    expect(alert()).toBe(t.permission.wrong);
    expect(dialog()).not.toBeNull();
    await submit(OWNER);
    expect(dialog()).toBeNull();
    expect(banners()).toEqual([]);
    expect(unlock).toHaveBeenLastCalledWith(1, OWNER);
  });

  it('解开以后菜单、页面面板马上恢复，不用重开', async () => {
    const { select } = await mount(NO_MODIFY);
    await select('p0-2');
    const reason = { disabled: true, title: t.permission.modify };
    expect(await menuBarItem(t.menu.object, t.menuItems.bringToFront)).toEqual(reason);
    expect(await menuBarItem(t.menu.object, t.menuItems.duplicate)).toEqual(reason);
    expect(await menuBarItem(t.menu.page, t.menuItems.rotatePageRight)).toEqual({
      disabled: true,
      title: t.permission.assemble,
    });
    // 明确的动作不灰：点了弹密码框
    for (const [menu, item] of [
      [t.menu.edit, t.menuItems.cut],
      [t.menu.edit, t.menuItems.copy],
      [t.menu.edit, t.menuItems.paste],
      [t.menu.page, t.menuItems.deletePages],
    ] as const) {
      expect((await menuBarItem(menu, item)).disabled).toBe(false);
    }
    await act(async () => unlockButton().click());
    await settle();
    await submit(OWNER);
    for (const [menu, item] of [
      [t.menu.object, t.menuItems.bringToFront],
      [t.menu.object, t.menuItems.duplicate],
      [t.menu.page, t.menuItems.rotatePageRight],
    ] as const) {
      expect((await menuBarItem(menu, item)).disabled).toBe(false);
    }
  });

  it('按 Delete 弹框，输对了删当时选中的那个：之后换了选区也不删别的', async () => {
    const { engine, select, hold } = await mount(NO_MODIFY);
    await select('p0-2');
    await press('Delete');
    expect(message()).toBe(format(t.permission.messages.modify, { name: '提单.pdf' }));
    const release = hold();
    await submit(OWNER);
    await select('p0-4');
    await act(async () => release());
    await settle();
    expect(dialog()).toBeNull();
    expect(ids(engine, METHOD.EDIT_DELETE)).toEqual([[2]]);
  });

  it('连着按两下只弹一个框；取消什么也不做', async () => {
    const { engine, select, unlock } = await mount(NO_MODIFY);
    await select('p0-2');
    await press('Delete');
    await press('Delete');
    expect(dialogs()).toHaveLength(1);
    await cancel();
    expect(dialog()).toBeNull();
    expect(banners()).toHaveLength(1);
    expect(unlock).not.toHaveBeenCalled();
    expect(ids(engine, METHOD.EDIT_DELETE)).toEqual([]);
  });

  it('输密码期间文档关了：框收起来，回话到了也什么都不做', async () => {
    const { engine, select, hold } = await mount(NO_MODIFY);
    await select('p0-2');
    await press('Delete');
    const release = hold();
    await submit(OWNER);
    await act(async () => store.getState().closeDocument(DOC));
    await settle();
    expect(dialog()).toBeNull();
    await act(async () => release());
    await settle();
    expect(ids(engine, METHOD.EDIT_DELETE)).toEqual([]);
  });

  it('输密码期间引擎重启了（对象编号换了）：只解开，刚才那一步不做', async () => {
    const { engine, select, protection } = await mount(NO_MODIFY);
    await select('p0-2');
    await press('Delete');
    await act(async () => {
      engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
      const docs = engine.restart([{ name: '提单.pdf', pages: pages(), protection }]);
      engine.transport.emit(EVENT.ENGINE_RESTORED, {
        docIds: docs.map((doc) => doc.docId),
        docs,
      });
    });
    await settle();
    await submit(OWNER);
    expect(dialog()).toBeNull();
    expect(banners()).toEqual([]);
    expect(ids(engine, METHOD.EDIT_DELETE)).toEqual([]);
  });

  it('剪切要复制、修改两样：只问一次，输对了接着剪', async () => {
    const { engine, select, unlock } = await mount({ ...NO_MODIFY, copy: false });
    await select('p0-2');
    await cutEvent();
    expect(message()).toBe(format(t.permission.messages.copy, { name: '提单.pdf' }));
    await submit(OWNER);
    expect(dialog()).toBeNull();
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(ids(engine, METHOD.CLIPBOARD_COPY)).toEqual([[2]]);
    expect(ids(engine, METHOD.EDIT_DELETE)).toEqual([[2]]);
  });
});

/** 导出、拆分、拼版、批量生成的主进程命令：只要对话框开得出来。 */
const JOBS: Partial<EngineSessionOptions> = {
  exportImages: () => Promise.resolve(null),
  startSplit: () => Promise.resolve(1),
  startImpose: () => Promise.resolve(1),
  startBatch: () => Promise.resolve(1),
  cancelJob: () => Promise.resolve(),
};

/** 不许复制，别的照常 */
const NO_COPY: DocPermissions = { modify: true, assemble: true, copy: false, print: 'full' };

async function paste(files: File[]) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { files, getData: () => '', setData: () => undefined },
  });
  await act(async () => {
    document.body.dispatchEvent(event);
  });
  await settle();
}

describe('要权限的动作：先弹密码框，输对了接着做', () => {
  it.each([
    ['导出为图片', t.menu.file, t.menuItems.exportImages, '.mg-export-dialog'],
    ['按网格拆分', t.menu.page, t.menuItems.splitPages, '.mg-split-dialog'],
    ['拼版', t.menu.page, t.menuItems.impose, '.mg-impose-dialog'],
    ['批量生成', t.menu.file, t.menuItems.batch, '.mg-batch-dialog'],
  ])('不许复制时%s：菜单里不灰，输对了开对话框', async (_name, menu, item, opened) => {
    await mount(NO_COPY, JOBS);
    expect((await menuBarItem(menu, item)).disabled).toBe(false);
    await chooseMenu(menu, item);
    expect(message()).toBe(format(t.permission.messages.copy, { name: '提单.pdf' }));
    expect(document.querySelector(opened)).toBeNull();
    await submit(OWNER);
    expect(document.querySelector(opened)).not.toBeNull();
  });

  it('批量生成要修改、复制两样：只问一次', async () => {
    const { unlock } = await mount({ ...NO_MODIFY, copy: false }, JOBS);
    await chooseMenu(t.menu.file, t.menuItems.batch);
    await submit(OWNER);
    expect(dialog()).toBeNull();
    expect(document.querySelector('.mg-batch-dialog')).not.toBeNull();
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it('提取页面：输对了提取当时的那一页', async () => {
    const extractPages = vi.fn(() => Promise.resolve(null));
    await mount(NO_COPY, { extractPages });
    await chooseMenu(t.menu.page, t.menuItems.extractPages);
    expect(message()).toBe(format(t.permission.messages.copy, { name: '提单.pdf' }));
    expect(extractPages).not.toHaveBeenCalled();
    await submit(OWNER);
    expect(extractPages.mock.calls).toEqual([[1, [20]]]);
  });

  it('界面没拦住、引擎拒绝时（2006）：明确的动作弹密码框，别的只说原因', async () => {
    const { engine } = await mount(NO_MODIFY);
    const editor = session!.documentEditor(DOC)!;
    const failed = vi.fn();
    await act(async () =>
      editor.duplicateObjects!(['p0-2'], { x: 10, y: 10 }, { done: vi.fn(), failed }),
    );
    await settle();
    expect(failed).toHaveBeenCalledWith(t.permission.modify);
    expect(dialog()).toBeNull();
    await act(async () => editor.deleteObjects(['p0-2']));
    await settle();
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toHaveLength(1);
    expect(message()).toBe(format(t.permission.messages.modify, { name: '提单.pdf' }));
  });

  it('删除页面：输对了删当时选的那一页', async () => {
    const { engine } = await mount(NO_MODIFY);
    await chooseMenu(t.menu.page, t.menuItems.deletePages);
    expect(message()).toBe(format(t.permission.messages.assemble, { name: '提单.pdf' }));
    expect(engine.transport.sent(METHOD.PAGE_DELETE)).toEqual([]);
    await submit(OWNER);
    expect(engine.transport.sent(METHOD.PAGE_DELETE)).toMatchObject([{ pageIds: [20] }]);
  });

  it('导出原图：输对了导出当时选的那张', async () => {
    const exportOriginal = vi.fn(() => Promise.resolve(null));
    const { select } = await mount(NO_COPY, { exportOriginal });
    await select('p1-6');
    await chooseMenu(t.menu.object, t.menuItems.exportOriginal);
    expect(message()).toBe(format(t.permission.messages.copy, { name: '提单.pdf' }));
    expect(exportOriginal).not.toHaveBeenCalled();
    await submit(OWNER);
    expect(exportOriginal.mock.calls).toEqual([[{ docId: 1, id: 6 }]]);
  });

  it('不许修改时按 Ctrl+V 粘图片：输对了接着放', async () => {
    const { engine } = await mount(NO_MODIFY);
    await paste([new File(['x'], 'a.png', { type: 'image/png' })]);
    expect(message()).toBe(format(t.permission.messages.modify, { name: '提单.pdf' }));
    expect(engine.transport.sent(METHOD.COMP_PLACE_IMAGE)).toEqual([]);
    await submit(OWNER);
    expect(engine.transport.sent(METHOD.COMP_PLACE_IMAGE)).toHaveLength(1);
  });
});

/** 打印的几个主进程命令：没有打印机，对话框照样开得出来。 */
const PRINTING: Partial<EngineSessionOptions> = {
  listPrinters: () => Promise.resolve([]),
  printerCapabilities: () => Promise.reject(new Error('没有打印机')),
  printerProperties: () => Promise.resolve(null),
  printPreview: () => Promise.reject(new Error('没有打印机')),
  startPrint: () => Promise.resolve(null),
};

const printDialog = () => document.querySelector('.mg-print-dialog');

describe('只限制了一样时别的照常', () => {
  it('只不许打印：改、删都不问；按 Ctrl+P 才弹密码框，输对了开打印对话框', async () => {
    const permissions = { modify: true, assemble: true, copy: true, print: 'none' as const };
    const { engine, select } = await mount(permissions, PRINTING);
    expect(banners()).toEqual([banner(t.permission.noPrint)]);
    await select('p0-2');
    await press('Delete');
    expect(dialog()).toBeNull();
    expect(ids(engine, METHOD.EDIT_DELETE)).toEqual([[2]]);
    await press('p', { ctrlKey: true });
    expect(message()).toBe(format(t.permission.messages.print, { name: '提单.pdf' }));
    expect(printDialog()).toBeNull();
    await submit(OWNER);
    expect(printDialog()).not.toBeNull();
  });

  it('只许低质量打印：打印对话框里写明，不问密码', async () => {
    const permissions = { modify: true, assemble: true, copy: true, print: 'low' as const };
    await mount(permissions, PRINTING);
    expect(banners()).toEqual([banner(t.permission.lowPrint)]);
    await press('p', { ctrlKey: true });
    expect(dialog()).toBeNull();
    expect(printDialog()!.querySelector('.mg-print-restricted')?.textContent).toBe(
      t.permission.lowPrintNote,
    );
    // 关掉对话框解开限制，再打开就没有这一句了，不用重开文档
    const close = [...printDialog()!.querySelectorAll('button')].find(
      (button) => button.textContent === t.print.cancel,
    )!;
    await act(async () => close.click());
    await act(async () => unlockButton().click());
    await settle();
    await submit(OWNER);
    expect(banners()).toEqual([]);
    await press('p', { ctrlKey: true });
    expect(printDialog()!.querySelector('.mg-print-restricted')).toBeNull();
  });

  it('不许改内容、许可动页面：页面照常旋转，内容改不了', async () => {
    const { engine } = await mount({ modify: false, assemble: true, copy: true, print: 'full' });
    expect(banners()).toEqual([banner(t.permission.noModify)]);
    await chooseMenu(t.menu.page, t.menuItems.rotatePageRight);
    expect(dialog()).toBeNull();
    expect(engine.transport.sent(METHOD.PAGE_ROTATE)).toHaveLength(1);
  });
});
