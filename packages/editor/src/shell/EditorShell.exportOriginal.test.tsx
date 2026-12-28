// @vitest-environment jsdom
// 导出原图：菜单栏“对象”、画布和图层面板的右键菜单、属性面板四个入口，灰着的原因，裁过的提示，状态栏和“打开文件夹”，
// 取消、失败、连点；接的是假引擎、真的会话和假的主进程命令。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { ERROR_CODE, METHOD } from '@magpdf/protocol';
import type { ExportOriginalParams, ImageSource, OriginalExported } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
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

/** 菜单栏、面板接的是全局的 store，测试也用它，测完关掉文档。 */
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
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * 假的主进程：`export_original` 和真的一样先问引擎这张图是什么格式、弹“另存为”（`saveAs`，测试里定，取消给 null），
 * 再让引擎写出去；`export_original_reveal` 只记下号。
 */
function fakeMain(engine: FakeEngine) {
  const saveAs = vi.fn((name: string): Promise<string | null> =>
    Promise.resolve(`D:\\out\\${name}`),
  );
  let exports = 0;
  const exportOriginal = vi.fn(
    async ({ docId, id }: ExportOriginalParams): Promise<OriginalExported | null> => {
      const source = await engine.transport.request<ImageSource>(METHOD.OBJ_IMAGE_SOURCE, {
        docId,
        id,
      });
      const path = await saveAs(source.format === 'jpeg' ? '提单-图片.jpg' : '提单-图片.png');
      if (path === null) return null;
      const written = await engine.transport.request<ImageSource>(METHOD.OBJ_EXPORT_IMAGE, {
        docId,
        id,
        path,
        format: source.format,
      });
      exports += 1;
      return {
        exportId: exports,
        name: path.slice(path.lastIndexOf('\\') + 1),
        width: written.width,
        height: written.height,
        ...(written.cropped ? { cropped: true } : {}),
      };
    },
  );
  const revealOriginal = vi.fn((_exportId: number) => Promise.resolve());
  return { saveAs, exportOriginal, revealOriginal };
}

/**
 * 第 1 页：路径 `p0-1`、置入的 JPEG `p0-2`、文件里原有的图 `p0-3`、套打底图 `p0-4`、骑缝章分片 `p0-5`、内容组
 * `p0-6`、锁定的图 `p0-7`、裁过的图 `p0-8`、被形状剪切的图 `p0-9`、签名 `p0-10`；第 2 页通不过保真校验，上面一张
 * 原有的图 `p1-11`。`desktop` 为假时没有主进程的两条命令（浏览器里看界面）。
 */
async function mount({ desktop = true, reveal = true } = {}) {
  const engine = new FakeEngine();
  const info = engine.open('提单.pdf', [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [
        { id: 4, kind: 'image', bbox: [0, 0, 300, 440], backdrop: true },
        { id: 1, kind: 'path', bbox: [10, 10, 40, 40] },
        {
          id: 2,
          kind: 'image',
          bbox: [50, 100, 250, 200],
          image: { kind: 'image', name: '照片.jpg', pixelWidth: 400, pixelHeight: 200, dpi: 144 },
        },
        { id: 3, kind: 'image', bbox: [20, 300, 120, 400] },
        {
          id: 5,
          kind: 'image',
          bbox: [290, 0, 300, 100],
          image: {
            kind: 'seal',
            name: '章.png',
            pixelWidth: 20,
            pixelHeight: 200,
            dpi: 144,
            seam: { group: 'g', index: 1, count: 2 },
          },
        },
        { id: 6, kind: 'form', bbox: [150, 300, 200, 340] },
        {
          id: 7,
          kind: 'image',
          bbox: [200, 350, 260, 390],
          image: { kind: 'image', name: 'logo.png', pixelWidth: 120, pixelHeight: 80, dpi: 144 },
          locked: true,
        },
        {
          id: 8,
          kind: 'image',
          bbox: [10, 200, 40, 260],
          image: { kind: 'image', name: '扫描.png', pixelWidth: 100, pixelHeight: 100, dpi: 120 },
          crop: [0, 0, 0.5, 1],
        },
        { id: 9, kind: 'image', bbox: [60, 200, 100, 260], clip: [60, 200, 80, 260] },
        {
          id: 10,
          kind: 'image',
          bbox: [110, 200, 140, 230],
          image: {
            kind: 'signature',
            name: '签名.png',
            pixelWidth: 60,
            pixelHeight: 60,
            dpi: 144,
          },
        },
      ],
    },
    {
      pageId: 21,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      overlayOnly: true,
      objects: [{ id: 11, kind: 'image', bbox: [20, 300, 120, 400] }],
    },
  ]);
  const main = fakeMain(engine);
  session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
    ...(desktop ? { exportOriginal: main.exportOriginal } : {}),
    ...(desktop && reveal ? { revealOriginal: main.revealOriginal } : {}),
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
    await act(async () => store.getState().setSelection('engine-1', ids));
    await settle();
  };
  return { engine, main, select };
}

/** 打开菜单栏的“对象”，返回“导出原图…”那一项。 */
async function menuEntry() {
  const button = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (found) => found.textContent === t.menu.object,
  )!;
  if (!document.querySelector('.mg-menu-popup')) await act(async () => button.click());
  return [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
    (item) => item.querySelector('.mg-menu-label')?.textContent === t.menuItems.exportOriginal,
  )!;
}

/** 在菜单栏里点“导出原图…”。 */
async function exportFromMenu() {
  const entry = await menuEntry();
  await act(async () => entry.click());
  await settle();
}

async function openCanvasMenu() {
  await act(async () => store.getState().setCanvasMenu({ documentId: 'engine-1', x: 10, y: 10 }));
}

const canvasMenu = () => document.querySelector<HTMLElement>('.mg-canvas-menu');
const items = (menu: Element | null) => [
  ...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
];
const labels = (menu: Element | null) => items(menu).map((item) => item.textContent);
const itemByLabel = (menu: Element | null, label: string) =>
  items(menu).find((item) => item.textContent === label);
const canvasEntry = () => itemByLabel(canvasMenu(), t.menuItems.exportOriginal);

/** 在图层面板里右键名字是 `name` 的那一行。 */
async function openLayerMenu(name: string) {
  const row = [...document.querySelectorAll<HTMLElement>('.mg-layers-panel li')].find((li) =>
    li.textContent?.includes(name),
  )!;
  await act(async () => {
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  return document.querySelector('.mg-layer-context-menu');
}

const panelButtons = () => [
  ...document.querySelectorAll<HTMLButtonElement>('.mg-properties-panel .mg-props-action'),
];
const panelEntry = () =>
  panelButtons().find((button) => button.textContent === t.menuItems.exportOriginal)!;

const status = () => store.getState().statusMessage;
const statusButton = () => document.querySelector<HTMLButtonElement>('.mg-status-action');
const noticeText = () => document.querySelector('.mg-notice-message')?.textContent;

const done = (name: string, w: number, h: number) => format(t.exportOriginal.done, { name, w, h });

/** 菜单项、属性面板的按钮停上去：第一行是用处，第二行是原因或提示 */
const HINT = t.commandHints['object.exportOriginal']!;
const menuTitle = (line: string) => `${HINT}\n${line}`;

describe('外壳里的导出原图：能不能点', () => {
  it('“对象”菜单：一直在，做不了时灰着、悬停写原因', async () => {
    const { select } = await mount();
    const state = async () => {
      const entry = await menuEntry();
      return [entry.disabled, entry.getAttribute('title')];
    };
    expect(await state()).toEqual([true, menuTitle(t.exportOriginal.nothingSelected)]);
    const reasons: [string[], string][] = [
      [['p0-1'], t.exportOriginal.notImage],
      [['p0-4'], t.exportOriginal.notImage],
      [['p0-5'], t.exportOriginal.seamPart],
      [['p0-6'], t.exportOriginal.insideForm],
      [['p0-2', 'p0-3'], t.exportOriginal.several],
      [['p0-1', 'p0-2'], t.exportOriginal.several],
    ];
    for (const [ids, reason] of reasons) {
      await select(...ids);
      expect(await state(), ids.join()).toEqual([true, menuTitle(reason)]);
    }
  });

  it('只读：置入的、原有的、签名、锁定的、藏起来的、只能添加内容的页上的图都能点', async () => {
    const { select } = await mount();
    const state = async () => {
      const entry = await menuEntry();
      return [entry.disabled, entry.getAttribute('title')];
    };
    for (const id of ['p0-2', 'p0-3', 'p0-10', 'p0-7', 'p1-11']) {
      await select(id);
      expect(await state(), id).toEqual([false, HINT]);
    }
    // 这次打开里锁的、藏起来的也一样
    await act(async () => store.getState().setLocked('engine-1', ['p0-2'], true));
    await select('p0-2');
    expect(await state()).toEqual([false, HINT]);
    await act(async () => store.getState().setHidden('engine-1', ['p0-3'], true));
    await select('p0-3');
    expect(await state()).toEqual([false, HINT]);
  });

  it('画布右键菜单：只对着一张图时有，排在“替换图片…”后面；骑缝章的分片灰着', async () => {
    const { select } = await mount();
    await select('p0-2');
    await openCanvasMenu();
    const found = labels(canvasMenu());
    expect(found.indexOf(t.menuItems.exportOriginal)).toBe(
      found.indexOf(t.menuItems.replaceImage) + 1,
    );
    expect(canvasEntry()!.disabled).toBe(false);
    for (const ids of [['p0-1'], ['p0-6'], ['p0-2', 'p0-3']]) {
      await select(...ids);
      expect(canvasEntry(), ids.join()).toBeUndefined();
    }
    await select('p0-5');
    expect(canvasEntry()!.disabled).toBe(true);
    expect(canvasEntry()!.title).toBe(menuTitle(t.exportOriginal.seamPart));
    await select('p0-7');
    expect(canvasEntry()!.disabled).toBe(false);
  });

  it('图层面板右键菜单：图片行有，别的行没有；锁定的图能导，骑缝章的分片灰着', async () => {
    await mount();
    let menu = await openLayerMenu('照片.jpg');
    let entry = itemByLabel(menu, t.menuItems.exportOriginal)!;
    expect(labels(menu).indexOf(t.menuItems.exportOriginal)).toBe(
      labels(menu).indexOf(t.menuItems.replaceImage) + 1,
    );
    expect(entry.disabled).toBe(false);

    menu = await openLayerMenu('logo.png');
    expect(itemByLabel(menu, t.menuItems.cropImage)!.disabled).toBe(true);
    entry = itemByLabel(menu, t.menuItems.exportOriginal)!;
    expect(entry.disabled).toBe(false);

    menu = await openLayerMenu(format(t.seam.partName, { index: 1, count: 2 }));
    entry = itemByLabel(menu, t.menuItems.exportOriginal)!;
    expect(entry.disabled).toBe(true);
    expect(entry.title).toBe(menuTitle(t.exportOriginal.seamPart));
  });

  it('属性面板“图片”一节：和裁剪、替换在一起；锁定的能导，骑缝章的分片灰着', async () => {
    const { select } = await mount();
    await select('p0-2');
    expect(panelButtons().map((button) => button.textContent)).toEqual([
      t.menuItems.cropImage,
      t.menuItems.replaceImage,
      t.menuItems.exportOriginal,
    ]);
    expect(panelEntry().disabled).toBe(false);
    expect(panelEntry().title).toBe(t.commandHints['object.exportOriginal']);
    await select('p0-7');
    expect(panelButtons().map((button) => button.disabled)).toEqual([true, true, false]);
    expect(panelButtons()[0]!.title).toBe(t.imageEdit.locked);
    await select('p0-5');
    expect(panelEntry().disabled).toBe(true);
    expect(panelEntry().title).toBe(menuTitle(t.exportOriginal.seamPart));
    await select('p0-1');
    expect(panelButtons()).toEqual([]);
  });

  it('裁过、剪切过的图：四处都提示“裁掉的部分也在里面”', async () => {
    const { select } = await mount();
    const note = t.exportOriginal.wholeImage;
    for (const id of ['p0-8', 'p0-9']) {
      await select(id);
      expect((await menuEntry()).title, id).toBe(menuTitle(note));
      await openCanvasMenu();
      expect(canvasEntry()!.title, id).toBe(menuTitle(note));
      await act(async () => store.getState().setCanvasMenu(null));
      expect(panelEntry().title, id).toBe(menuTitle(note));
      expect(panelEntry().disabled, id).toBe(false);
    }
    const menu = await openLayerMenu('扫描.png');
    expect(itemByLabel(menu, t.menuItems.exportOriginal)!.title).toBe(menuTitle(note));
  });

  it('浏览器里看界面（没有主进程的命令）时四处都灰着', async () => {
    const { select } = await mount({ desktop: false });
    await select('p0-2');
    const entry = await menuEntry();
    expect([entry.disabled, entry.title]).toEqual([true, menuTitle(t.exportOriginal.unavailable)]);
    await openCanvasMenu();
    expect(canvasEntry()!.disabled).toBe(true);
    await act(async () => store.getState().setCanvasMenu(null));
    expect(panelEntry().disabled).toBe(true);
    const menu = await openLayerMenu('照片.jpg');
    expect(itemByLabel(menu, t.menuItems.exportOriginal)!.disabled).toBe(true);
    expect(session!.exportOriginal).toBeUndefined();
    expect(session!.revealOriginal).toBeUndefined();
  });

  it('自由变换中灰着，点了不做', async () => {
    const { main, select } = await mount();
    await select('p0-2');
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await settle();
    expect(document.querySelector('.mg-transform-bar')).not.toBeNull();
    const entry = await menuEntry();
    expect([entry.disabled, entry.title]).toEqual([true, menuTitle(t.unavailable.transforming)]);
    await act(async () => panelEntry().click());
    await settle();
    expect(main.exportOriginal).not.toHaveBeenCalled();
  });
});

describe('外壳里的导出原图：导出', () => {
  it('菜单栏点了导出：状态栏说文件名和像素，“打开文件夹”让主进程选中它', async () => {
    const { engine, main, select } = await mount();
    await select('p0-2');
    await exportFromMenu();
    expect(main.exportOriginal).toHaveBeenCalledWith({ docId: 1, id: 2 });
    expect(main.saveAs).toHaveBeenCalledWith('提单-图片.jpg');
    expect(engine.exportedImages).toEqual([{ id: 2, path: 'D:\\out\\提单-图片.jpg' }]);
    expect(status()).toMatchObject({ text: done('提单-图片.jpg', 400, 200) });
    expect(status()!.tone).toBeUndefined();
    expect(statusButton()!.textContent).toBe(t.exportOriginal.reveal);
    await act(async () => statusButton()!.click());
    expect(main.revealOriginal).toHaveBeenCalledWith(1);
    // 只读：文档没改、没变成“已修改”
    expect(store.getState().documents['engine-1']!.snapshot).toMatchObject({
      version: 0,
      dirty: false,
    });
  });

  it('画布、图层面板、属性面板的入口都能导出对着的那张图', async () => {
    const { engine, main, select } = await mount();
    await select('p0-3');
    await openCanvasMenu();
    await act(async () => canvasEntry()!.click());
    await settle();
    expect(canvasMenu()).toBeNull();
    // 图层面板右键点的不是选中着的那一行：导出点的那张
    const menu = await openLayerMenu('logo.png');
    await act(async () => itemByLabel(menu, t.menuItems.exportOriginal)!.click());
    await settle();
    await select('p0-10');
    await act(async () => panelEntry().click());
    await settle();
    expect(main.exportOriginal.mock.calls.map(([params]) => params.id)).toEqual([3, 7, 10]);
    expect(engine.exportedImages.map((written) => written.id)).toEqual([3, 7, 10]);
  });

  it('裁过的图导出的是整张，状态栏接一句“裁掉的部分也在里面”', async () => {
    const { select } = await mount();
    await select('p0-8');
    await exportFromMenu();
    expect(status()).toMatchObject({
      text: format(t.exportOriginal.doneWhole, { name: '提单-图片.png', w: 100, h: 100 }),
      tone: 'warning',
    });
  });

  it('在“另存为”里取消：状态栏不留话，什么也不写', async () => {
    const { engine, main, select } = await mount();
    main.saveAs.mockResolvedValueOnce(null);
    await select('p0-2');
    await exportFromMenu();
    expect(main.exportOriginal).toHaveBeenCalledTimes(1);
    expect(status()).toBeNull();
    expect(noticeText()).toBeUndefined();
    expect(engine.exportedImages).toEqual([]);
  });

  it('做不成时弹提示写原因，状态栏不留话', async () => {
    const { main, select } = await mount();
    main.exportOriginal.mockRejectedValueOnce({
      code: ERROR_CODE.E_INVALID_ARGUMENT,
      message: '这张图太大（12000 × 9000 像素），不能导出',
    });
    await select('p0-2');
    await exportFromMenu();
    expect(noticeText()).toBe(
      format(t.exportOriginal.failed, {
        reason: '这张图太大（12000 × 9000 像素），不能导出',
      }),
    );
    expect(status()).toBeNull();
  });

  it('弹着“另存为”时图换掉了：引擎不写，提示重新导出；这期间修改照常发', async () => {
    const { engine, main, select } = await mount();
    main.saveAs.mockImplementationOnce(async (name) => {
      // 只有文件头的 PNG：假引擎只看像素尺寸和后缀
      const bytes = new Uint8Array(24);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
      bytes.set([0x49, 0x48, 0x44, 0x52], 12);
      new DataView(bytes.buffer).setUint32(16, 10);
      new DataView(bytes.buffer).setUint32(20, 10);
      await new Promise<void>((resolve, reject) => {
        session!.documentEditor('engine-1')!.replaceImage!(
          'p0-2',
          new File([bytes], '新图.png', { type: 'image/png' }),
          { done: resolve, failed: reject },
        );
      });
      return `D:\\out\\${name}`;
    });
    await select('p0-2');
    await exportFromMenu();
    await vi.waitFor(() => expect(noticeText()).toBeDefined());
    expect(engine.transport.sent(METHOD.EDIT_REPLACE_IMAGE)).toHaveLength(1);
    expect(noticeText()).toBe(
      format(t.exportOriginal.failed, { reason: '图片已经换过，请重新导出' }),
    );
    expect(engine.exportedImages).toEqual([]);
  });

  it('等调用时排着的修改做完了才问主进程：导出的是改完的样子', async () => {
    const { engine } = await mount();
    const editor = session!.documentEditor('engine-1')!;
    let written: OriginalExported | null = null;
    await act(async () => {
      editor.cropImage!('p0-2', [0, 0, 0.5, 1]);
      written = await session!.exportOriginal!('engine-1', 'p0-2');
    });
    expect(written).toMatchObject({ width: 400, height: 200, cropped: true });
    const methods = engine.transport.requests.map((request) => request.method);
    expect(methods.indexOf(METHOD.OBJ_IMAGE_SOURCE)).toBeGreaterThan(
      methods.indexOf(METHOD.EDIT_CROP_IMAGE),
    );
  });

  it('没导完之前再点不重复发，导完了能再导', async () => {
    const { engine, main, select } = await mount();
    const release = engine.transport.hold(METHOD.OBJ_IMAGE_SOURCE);
    await select('p0-2');
    await exportFromMenu();
    expect(status()).toMatchObject({ text: t.exportOriginal.running });
    await exportFromMenu();
    await act(async () => panelEntry().click());
    await settle();
    expect(main.exportOriginal).toHaveBeenCalledTimes(1);
    expect(status()).toMatchObject({ text: t.exportOriginal.running });
    await act(async () => release());
    await settle();
    expect(status()).toMatchObject({ text: done('提单-图片.jpg', 400, 200) });
    await exportFromMenu();
    expect(main.exportOriginal).toHaveBeenCalledTimes(2);
  });

  it('主进程没有“打开文件夹”这条命令时只说做完了', async () => {
    const { select } = await mount({ reveal: false });
    await select('p0-2');
    await exportFromMenu();
    expect(status()).toMatchObject({ text: done('提单-图片.jpg', 400, 200) });
    expect(statusButton()).toBeNull();
  });

  it('打不开文件夹时弹提示', async () => {
    const { main, select } = await mount();
    main.revealOriginal.mockRejectedValueOnce('文件已经不在了');
    await select('p0-2');
    await exportFromMenu();
    await act(async () => statusButton()!.click());
    await settle();
    expect(noticeText()).toBe(format(t.exportOriginal.revealFailed, { reason: '文件已经不在了' }));
  });
});
