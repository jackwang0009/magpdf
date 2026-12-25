// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { PrinterCapabilities } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TileProvider } from '../canvas/tileProvider';
import type { DeleteOptions, DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { DocumentSnapshot, PageObject } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import type { EditorStore } from '../store/editorStore';
import { EditorShell } from './EditorShell';
import type { EditorHost, PrintHost } from './editorHost';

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

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const box = { x: 20, y: 20, width: 30, height: 40 };

const shape = (id: string, patch: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: box,
  ...patch,
});

/** 骑缝章的一条分片。 */
const part = (id: string, index: number): PageObject =>
  shape(id, {
    type: 'image',
    image: {
      kind: 'seal',
      name: '公章.png',
      pixelWidth: 10,
      pixelHeight: 10,
      dpi: 72,
      seam: { group: 'seam-1', index, count: 2 },
    },
  });

/** 两页的文档：第 1 页两个对象，第 2 页一个。 */
function contract(
  id = 'engine-1',
  name = '合同.pdf',
  patch: { readonly dirty?: boolean; readonly first?: readonly PageObject[] } = {},
): DocumentSnapshot {
  return {
    id,
    name,
    dirty: patch.dirty ?? false,
    version: 0,
    pages: [
      {
        index: 0,
        width: 600,
        height: 800,
        objects: patch.first ?? [shape('p0-1'), shape('p0-2')],
      },
      { index: 1, width: 600, height: 800, objects: [shape('p1-3')] },
    ],
  };
}

interface Delete {
  readonly ids: readonly string[];
  readonly options: DeleteOptions | undefined;
  readonly feedback: EditFeedback | undefined;
}

/** 假宿主：记下存了什么、删了什么。删除的结果由测试说（`feedback`）。 */
function fakeHost(print?: PrintHost) {
  const saves: [string, boolean][] = [];
  const deletes: Delete[] = [];
  let exit = (): void => undefined;
  let exits = 0;
  const editor = {
    deleteObjects: (
      ids: readonly string[],
      options?: DeleteOptions,
      feedback?: EditFeedback,
    ): void => {
      deletes.push({ ids, options, feedback });
    },
  } as unknown as DocumentEditor;
  // 瓦片一直“在画”、不真的画：jsdom 里没有 OffscreenCanvas
  const tiles: TileProvider = { renderTile: () => new Promise(() => undefined) };
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => tiles,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
    saveDocument: (id, saveAs) => {
      saves.push([id, saveAs]);
      return Promise.resolve(true);
    },
    onExitRequest: (listener) => {
      exit = listener;
      return () => undefined;
    },
    exit: () => {
      exits++;
    },
    ...(print ? { print } : {}),
  };
  return { host, saves, deletes, requestExit: () => exit(), exits: () => exits };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(documents: readonly DocumentSnapshot[] = [contract()], print?: PrintHost) {
  const store: EditorStore = createEditorStore();
  for (const document_ of documents) store.getState().openDocument(document_);
  const fake = fakeHost(print);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorShell store={store} storage={null} demoDocuments={false} host={fake.host} />,
    );
  });
  await settle();
  const hide = (documentId: string, ...ids: string[]) =>
    act(() => store.getState().setHidden(documentId, ids, true));
  const show = (documentId: string, ...ids: string[]) =>
    act(() => store.getState().setHidden(documentId, ids, false));
  return { store, hide, show, ...fake };
}

/** 在 `target` 上按一个带 Ctrl 的键；返回浏览器自己的动作有没有被拦下。 */
async function pressCtrl(key: string, target: EventTarget = window, shift = false) {
  const event = new KeyboardEvent('keydown', {
    key,
    ctrlKey: true,
    shiftKey: shift,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  await settle();
  return event.defaultPrevented;
}

const save = () => pressCtrl('s');
const saveAs = () => pressCtrl('S', window, true);

const alerts = () => [...document.querySelectorAll<HTMLElement>('[role="alertdialog"]')];
const alertOf = (title: string) =>
  alerts().find((dialog) => dialog.getAttribute('aria-label') === title) ?? null;
const hiddenDialog = (name = '合同.pdf') => alertOf(format(t.hiddenSave.title, { name }));
const seamDialog = () => alertOf(t.seam.delete.title);
const labels = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll('button')].map((button) => button.textContent);

async function press(dialog: HTMLElement | null, label: string) {
  const button = [...(dialog?.querySelectorAll('button') ?? [])].find(
    (found) => found.textContent === label,
  );
  if (!button) throw new Error(`对话框里没有按钮 ${label}`);
  await act(async () => button.click());
  await settle();
}

describe('保存时还有隐藏的对象', () => {
  it('没有隐藏的对象、藏着的已经不在页面上：直接保存，不问', async () => {
    const { saves, hide } = await mount();
    expect(await save()).toBe(true);
    // 撤销掉的对象记录里还在
    hide('engine-1', 'p0-9');
    await save();
    expect(alerts()).toEqual([]);
    expect(saves).toEqual([
      ['engine-1', false],
      ['engine-1', false],
    ]);
  });

  it('先问再存：说有几个，四个按钮，焦点在“照常保存”上', async () => {
    const { saves, deletes, hide } = await mount();
    hide('engine-1', 'p0-1', 'p1-3');
    expect(await save()).toBe(true);
    const dialog = hiddenDialog()!;
    expect(dialog.textContent).toContain(format(t.hiddenSave.message, { n: 2 }));
    expect(labels(dialog)).toEqual([
      t.hiddenSave.show,
      t.hiddenSave.delete,
      t.hiddenSave.keep,
      t.hiddenSave.cancel,
    ]);
    expect(document.activeElement?.textContent).toBe(t.hiddenSave.keep);
    expect(saves).toEqual([]);
    expect(deletes).toEqual([]);
  });

  it('对话框开着时再按 Ctrl+S、Ctrl+P：不落到浏览器上，也不多弹一个', async () => {
    const { saves, hide } = await mount();
    hide('engine-1', 'p0-1');
    await save();
    const focused = document.activeElement!;
    expect(await pressCtrl('s', focused)).toBe(true);
    expect(await pressCtrl('p', focused)).toBe(true);
    // 焦点跑到对话框外面去了（点了遮罩）：这次按键由外壳接住，照样什么也不做
    expect(await save()).toBe(true);
    expect(alerts()).toHaveLength(1);
    expect(saves).toEqual([]);
  });

  it('恢复显示：全部显示出来，接着保存', async () => {
    const { store, saves, deletes, hide } = await mount();
    hide('engine-1', 'p0-1', 'p1-3');
    await save();
    await press(hiddenDialog(), t.hiddenSave.show);
    expect(store.getState().documents['engine-1']!.hidden).toEqual([]);
    expect(saves).toEqual([['engine-1', false]]);
    expect(deletes).toEqual([]);
    expect(alerts()).toEqual([]);
  });

  it('删除这些对象：几页上的一次交给修改入口，删掉了才保存', async () => {
    const { saves, deletes, hide } = await mount();
    hide('engine-1', 'p0-1', 'p1-3');
    await save();
    await press(hiddenDialog(), t.hiddenSave.delete);
    expect(deletes.map((d) => [d.ids, d.options])).toEqual([[['p0-1', 'p1-3'], undefined]]);
    expect(saves).toEqual([]);
    // 还没删完时再按 Ctrl+S 不理
    await save();
    expect(alerts()).toEqual([]);
    await act(async () => deletes[0]!.feedback!.done!(undefined));
    await settle();
    expect(saves).toEqual([['engine-1', false]]);
  });

  it('引擎没删成：不保存，说明原因', async () => {
    const { saves, deletes, hide } = await mount();
    hide('engine-1', 'p0-1');
    await save();
    await press(hiddenDialog(), t.hiddenSave.delete);
    await act(async () => deletes[0]!.feedback!.failed('引擎忙'));
    await settle();
    expect(saves).toEqual([]);
    expect(alertOf(t.host.errorTitle)?.textContent).toContain(
      format(t.hiddenSave.deleteFailed, { name: '合同.pdf', reason: '引擎忙' }),
    );
  });

  it('有锁定的删不掉：一个都不删，不保存，说明原因', async () => {
    const { store, saves, deletes, hide } = await mount();
    act(() => store.getState().setLocked('engine-1', ['p0-2'], true));
    hide('engine-1', 'p0-1', 'p0-2');
    await save();
    await press(hiddenDialog(), t.hiddenSave.delete);
    expect(deletes).toEqual([]);
    expect(saves).toEqual([]);
    expect(alertOf(t.host.errorTitle)?.textContent).toContain(
      format(t.hiddenSave.locked, { name: '合同.pdf', n: 1 }),
    );
  });

  it('只能添加内容的页上原有的删不掉：不保存，说明原因', async () => {
    const source = contract();
    const [first, second] = source.pages;
    const { saves, deletes, hide } = await mount([
      { ...source, pages: [{ ...first!, overlayOnly: { reason: '原因' } }, second!] },
    ]);
    hide('engine-1', 'p0-1', 'p1-3');
    await save();
    await press(hiddenDialog(), t.hiddenSave.delete);
    expect(deletes).toEqual([]);
    expect(saves).toEqual([]);
    expect(alertOf(t.host.errorTitle)?.textContent).toContain(
      format(t.hiddenSave.frozen, { name: '合同.pdf', n: 1 }),
    );
  });

  it('问着的时候引擎重启过、记录清掉了：选删除也不保存，说一声', async () => {
    const { store, saves, deletes, hide } = await mount();
    hide('engine-1', 'p0-1');
    await save();
    act(() => store.getState().clearHiddenAndLocked('engine-1'));
    await press(hiddenDialog(), t.hiddenSave.delete);
    expect(deletes).toEqual([]);
    expect(saves).toEqual([]);
    expect(alertOf(t.host.errorTitle)?.textContent).toContain(
      format(t.hiddenSave.changed, { name: '合同.pdf' }),
    );
  });

  it('照常保存：什么也不改；没再多藏别的就不再问，又多藏一个再问', async () => {
    const { store, saves, deletes, hide, show } = await mount();
    hide('engine-1', 'p0-1', 'p1-3');
    await save();
    await press(hiddenDialog(), t.hiddenSave.keep);
    expect(store.getState().documents['engine-1']!.hidden).toEqual(['p0-1', 'p1-3']);
    expect(deletes).toEqual([]);
    expect(saves).toEqual([['engine-1', false]]);

    await save();
    show('engine-1', 'p1-3');
    await save();
    expect(alerts()).toEqual([]);
    expect(saves).toHaveLength(3);

    hide('engine-1', 'p0-2');
    await save();
    expect(hiddenDialog()?.textContent).toContain(format(t.hiddenSave.message, { n: 2 }));
    expect(saves).toHaveLength(3);
  });

  it('取消和 Esc 都不保存，下次还问', async () => {
    const { saves, hide } = await mount();
    hide('engine-1', 'p0-1');
    await save();
    await press(hiddenDialog(), t.hiddenSave.cancel);
    expect(alerts()).toEqual([]);

    await save();
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    await act(async () => {
      document.activeElement!.dispatchEvent(escape);
    });
    await settle();
    expect(alerts()).toEqual([]);
    expect(saves).toEqual([]);

    await save();
    expect(hiddenDialog()).not.toBeNull();
  });

  it('另存为也先问', async () => {
    const { saves, hide } = await mount();
    hide('engine-1', 'p0-1');
    await saveAs();
    expect(saves).toEqual([]);
    await press(hiddenDialog(), t.hiddenSave.keep);
    expect(saves).toEqual([['engine-1', true]]);
  });

  it('藏着的里面有骑缝章的分片：删之前问整枚删不删，说的是隐藏的对象', async () => {
    const { saves, deletes, hide } = await mount([
      contract('engine-1', '合同.pdf', { first: [shape('p0-1'), part('p0-2', 1)] }),
    ]);
    hide('engine-1', 'p0-1', 'p0-2');
    const ask = async () => {
      await save();
      await press(hiddenDialog(), t.hiddenSave.delete);
      return seamDialog()!;
    };
    let dialog = await ask();
    expect(dialog.textContent).toContain(t.seam.delete.hiddenOne + t.seam.delete.hiddenOthers);
    expect(labels(dialog)).toEqual([
      t.seam.delete.all,
      t.seam.delete.onlyHidden,
      t.seam.delete.cancel,
    ]);
    // 这里点取消也等于没点保存
    await press(dialog, t.seam.delete.cancel);
    expect(alerts()).toEqual([]);
    expect(deletes).toEqual([]);
    expect(saves).toEqual([]);

    dialog = await ask();
    await press(dialog, t.seam.delete.onlyHidden);
    expect(deletes.at(-1)?.options).toBeUndefined();
    await act(async () => deletes.at(-1)!.feedback!.failed('算了'));
    await settle();
    await press(alertOf(t.host.errorTitle), t.host.ok);

    dialog = await ask();
    await press(dialog, t.seam.delete.all);
    expect(deletes.at(-1)).toMatchObject({
      ids: ['p0-1', 'p0-2'],
      options: { withSeamGroup: true },
    });
    await act(async () => deletes.at(-1)!.feedback!.done!(undefined));
    await settle();
    expect(saves).toEqual([['engine-1', false]]);
  });
});

describe('关闭时保存，还有隐藏的对象', () => {
  const unsaved = (name = '合同.pdf') => alertOf(format(t.unsaved.titleOne, { name }));

  it('点“保存”后先问隐藏的对象；这时取消等于没点“保存”', async () => {
    const { store, saves, hide } = await mount([contract('engine-1', '合同.pdf', { dirty: true })]);
    hide('engine-1', 'p0-1');
    await pressCtrl('w');
    await press(unsaved(), t.unsaved.save);
    // 一次只有一个框
    expect(alerts()).toEqual([hiddenDialog()]);
    await press(hiddenDialog(), t.hiddenSave.cancel);
    expect(alerts()).toEqual([unsaved()]);
    expect(saves).toEqual([]);
    expect(store.getState().documentOrder).toEqual(['engine-1']);

    await press(unsaved(), t.unsaved.save);
    await press(hiddenDialog(), t.hiddenSave.keep);
    expect(saves).toEqual([['engine-1', false]]);
    expect(alerts()).toEqual([]);
    expect(store.getState().documentOrder).toEqual([]);
  });

  it('点“不保存”不问', async () => {
    const { store, saves, hide } = await mount([contract('engine-1', '合同.pdf', { dirty: true })]);
    hide('engine-1', 'p0-1');
    await pressCtrl('w');
    await press(unsaved(), t.unsaved.discard);
    expect(alerts()).toEqual([]);
    expect(saves).toEqual([]);
    expect(store.getState().documentOrder).toEqual([]);
  });

  const two = () => [
    contract('engine-1', '合同.pdf', { dirty: true }),
    contract('engine-2', '装箱单.pdf', { dirty: true }),
  ];
  const unsavedTwo = () => alertOf(format(t.unsaved.titleMany, { n: 2 }));

  it('退出时几份文档只有一份有隐藏的：只问那一份，问完再一份一份存', async () => {
    const { saves, hide, requestExit, exits } = await mount(two());
    hide('engine-2', 'p0-1');
    await act(async () => requestExit());
    await settle();
    await press(unsavedTwo(), t.unsaved.save);
    expect(saves).toEqual([]);
    await press(hiddenDialog('装箱单.pdf'), t.hiddenSave.keep);
    expect(alerts()).toEqual([]);
    expect(saves).toEqual([
      ['engine-1', false],
      ['engine-2', false],
    ]);
    expect(exits()).toBe(1);
  });

  it('隐藏的删不掉：这份不存，程序不退', async () => {
    const { store, saves, hide, requestExit, exits } = await mount(two());
    act(() => store.getState().setLocked('engine-2', ['p0-1'], true));
    hide('engine-2', 'p0-1');
    await act(async () => requestExit());
    await settle();
    await press(unsavedTwo(), t.unsaved.save);
    await press(hiddenDialog('装箱单.pdf'), t.hiddenSave.delete);
    expect(saves).toEqual([['engine-1', false]]);
    expect(exits()).toBe(0);
    expect(alerts()).toEqual([alertOf(t.host.errorTitle)]);
  });
});

describe('打印对话框里隐藏对象的那行字', () => {
  const caps: PrinterCapabilities = {
    papers: [{ id: 9, name: 'A4', width: 595.3, height: 841.9 }],
    paperId: 9,
    dpi: [600, 600],
    duplex: true,
    color: true,
    collate: true,
    maxCopies: 999,
    label: false,
    devmode: 'T2ZmaWNl',
    remembered: { offsetMm: null, paper: null },
  };
  const print: PrintHost = {
    printers: () =>
      Promise.resolve([
        { name: 'Office', driver: 'Generic', isDefault: true, status: 'ready', toFile: false },
      ]),
    capabilities: () => Promise.resolve(caps),
    properties: () => Promise.resolve(null),
    preview: () => new Promise(() => undefined),
    start: () => Promise.resolve(true),
  };

  it('打开时数的是这份文档里藏着的对象', async () => {
    const { hide } = await mount([contract()], print);
    hide('engine-1', 'p0-1', 'p1-3');
    await pressCtrl('p');
    expect(document.querySelector('.mg-print-hidden')?.textContent).toBe(
      format(t.print.hiddenObjects, { n: 2 }),
    );
  });

  it('设为不打印的对象另起一行写明有几个', async () => {
    const first = [shape('p0-1', { noPrint: true }), shape('p0-2', { noPrint: true })];
    const { hide } = await mount([contract('engine-1', '合同.pdf', { first })], print);
    hide('engine-1', 'p1-3');
    await pressCtrl('p');
    expect(
      [...document.querySelectorAll('.mg-print-hidden')].map((note) => note.textContent),
    ).toEqual([format(t.print.hiddenObjects, { n: 1 }), format(t.print.noPrintObjects, { n: 2 })]);
  });
});
