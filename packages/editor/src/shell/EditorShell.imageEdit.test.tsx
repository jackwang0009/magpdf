// @vitest-environment jsdom
// 裁剪图片、替换图片的入口：菜单栏“对象”、画布和图层面板的右键菜单、属性面板；接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { METHOD } from '@magpdf/protocol';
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

/**
 * 一页：路径 `p0-1`、置入的图 `p0-2`（200×100 pt）、文件里原有的图 `p0-3`、套打底图 `p0-4`、骑缝章分片 `p0-5`。
 */
async function mount() {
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
          image: { kind: 'image', name: '照片.png', pixelWidth: 400, pixelHeight: 200, dpi: 144 },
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
      ],
    },
  ]);
  session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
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
  const object = (id: string) =>
    store.getState().documents['engine-1']!.snapshot.pages[0]!.objects.find((o) => o.id === id)!;
  const select = async (...ids: string[]) => {
    await act(async () => store.getState().setSelection('engine-1', ids));
    await settle();
  };
  return { engine, object, select };
}

const cropDialog = () => document.querySelector<HTMLDialogElement>('.mg-image-crop-dialog');
const canvasMenu = () => document.querySelector<HTMLElement>('.mg-canvas-menu');
/** 项上的字（不算右边的快捷键） */
const labelOf = (item: Element) => item.querySelector('.mg-menu-label')?.textContent;
const labels = (menu: Element | null) =>
  [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].map(labelOf);
const items = (menu: Element | null) => [
  ...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
];
const itemByLabel = (menu: Element | null, label: string) =>
  items(menu).find((item) => labelOf(item) === label)!;

/** 打开菜单栏的“对象”，返回裁剪、替换两项。 */
async function objectMenu() {
  const button = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (found) => found.textContent === t.menu.object,
  )!;
  if (!document.querySelector('.mg-menu-popup')) await act(async () => button.click());
  const find = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
      (item) => item.querySelector('.mg-menu-label')?.textContent === label,
    )!;
  return { crop: find(t.menuItems.cropImage), replace: find(t.menuItems.replaceImage) };
}

async function openCanvasMenu() {
  await act(async () => store.getState().setCanvasMenu({ documentId: 'engine-1', x: 10, y: 10 }));
}

const actions = () => [
  ...document.querySelectorAll<HTMLButtonElement>('.mg-properties-panel .mg-props-action'),
];

/** 只有文件头的 PNG：假引擎只看像素尺寸。 */
function pngFile(width: number, height: number): File {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return new File([bytes], '新图.png', { type: 'image/png' });
}

/** 替换图片用的选文件框。 */
const replaceInput = () =>
  document.querySelector<HTMLInputElement>(`input[aria-label="${t.imageEdit.replaceFile}"]`)!;

async function choose(file: File) {
  const input = replaceInput();
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle();
}

async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('外壳里的裁剪图片、替换图片', () => {
  it('“对象”菜单：两项一直在，只选中一张能做的图时可用', async () => {
    const { select } = await mount();
    const disabled = async () => {
      const menu = await objectMenu();
      return [menu.crop.disabled, menu.replace.disabled];
    };
    expect(await disabled()).toEqual([true, true]);
    await select('p0-2');
    expect(await disabled()).toEqual([false, false]);
    await select('p0-3');
    expect(await disabled()).toEqual([false, false]);
    for (const ids of [['p0-1'], ['p0-5'], ['p0-2', 'p0-3']]) {
      await select(...ids);
      expect(await disabled()).toEqual([true, true]);
    }
    await select('p0-2');
    await act(async () => store.getState().setLocked('engine-1', ['p0-2'], true));
    expect(await disabled()).toEqual([true, true]);
  });

  it('画布的右键菜单：只选中一张图时多三项，排在“导出为图片…”上面', async () => {
    const { select } = await mount();
    await select('p0-2');
    await openCanvasMenu();
    // 上面是每个对象都有的：剪切、复制、删除、隐藏、锁定、设为不打印、编组和收着下一级的变换、排列、剪切路径；
    // 下面是看对象是什么的几项
    const common = [
      t.menuItems.cut,
      t.menuItems.copy,
      t.menuItems.paste,
      t.menuItems.pasteInPlace,
      t.menuItems.duplicate,
      t.menuItems.delete,
      t.layers.hide,
      t.layers.lockLayer,
      t.menuItems.setNoPrint,
      t.menuItems.group,
      t.menuItems.ungroup,
      t.transform.menu,
      t.menuItems.arrangeMenu,
      t.menuItems.clipMenu,
    ];
    const rest = () => labels(canvasMenu()).slice(common.length);
    const restDisabled = () =>
      items(canvasMenu())
        .slice(common.length)
        .map((item) => item.disabled);
    expect(labels(canvasMenu()).slice(0, common.length)).toEqual(common);
    expect(rest()).toEqual([
      t.menuItems.cropImage,
      t.menuItems.replaceImage,
      t.menuItems.exportOriginal,
      t.menuItems.exportImages,
    ]);
    expect(restDisabled()).toEqual([false, false, true, true]);
    for (const ids of [['p0-1'], ['p0-2', 'p0-3']]) {
      await select(...ids);
      expect(rest()).toEqual([t.menuItems.exportImages]);
    }
    // 骑缝章的分片：有这三项，灰着
    await select('p0-5');
    expect(restDisabled()).toEqual([true, true, true, true]);
    // 剪切路径的两项总在下一级里，只选一个、没剪切时灰着
    await act(async () => itemByLabel(canvasMenu(), t.menuItems.clipMenu).click());
    const sub = canvasMenu()!.querySelector('.mg-submenu-flyout');
    expect(labels(sub)).toEqual([t.menuItems.clipWithShape, t.menuItems.releaseClip]);
    expect(items(sub).map((item) => item.disabled)).toEqual([true, true]);
  });

  it('图层面板的右键菜单：图片行多两项，套打底图没有', async () => {
    const { select } = await mount();
    await select('p0-2');
    const rows = () => [...document.querySelectorAll<HTMLElement>('.mg-layers-panel li')];
    const openRow = async (name: string) => {
      const row = rows().find((li) => li.textContent?.includes(name))!;
      await act(async () => {
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      return document.querySelector('.mg-layer-context-menu');
    };
    const menu = await openRow('照片.png');
    expect(labels(menu)).toContain(t.menuItems.cropImage);
    await act(async () => itemByLabel(menu, t.menuItems.cropImage).click());
    await settle();
    expect(cropDialog()).not.toBeNull();
    expect(store.getState().imageCropTarget).toEqual({ documentId: 'engine-1', objectId: 'p0-2' });
  });

  it('属性面板：文件名、像素、分辨率和三个按钮；裁过的写“已裁剪”', async () => {
    const { select } = await mount();
    await select('p0-2');
    const panel = () => document.querySelector('.mg-properties-panel')!;
    expect(panel().textContent).toContain('照片.png');
    expect(panel().textContent).toContain('400 × 200');
    expect(panel().textContent).not.toContain(t.imageEdit.cropped);
    // 第三个是导出原图：这里没有主进程的命令，一直灰着
    expect(actions().map((button) => button.textContent)).toEqual([
      t.menuItems.cropImage,
      t.menuItems.replaceImage,
      t.menuItems.exportOriginal,
    ]);
    // 文件里原有的图没有文件名、像素，也能裁剪、替换
    await select('p0-3');
    expect(panel().textContent).not.toContain(t.properties.imagePixels);
    expect(actions().map((button) => button.disabled)).toEqual([false, false, true]);
    await select('p0-5');
    expect(actions().map((button) => button.disabled)).toEqual([true, true, true]);
    expect(panel().textContent).toContain(t.imageEdit.seamPart);
    await select('p0-1');
    expect(actions()).toEqual([]);
  });

  it('裁剪：读图、改格子、确定；对话框关掉，框跟着变小；撤销恢复', async () => {
    const { engine, object, select } = await mount();
    await select('p0-2');
    await act(async () => actions()[0]!.click());
    await settle();
    const left = cropDialog()!.querySelector<HTMLInputElement>('input')!;
    expect(left.value).toBe('0.0');
    await type(left, '10');
    await act(async () =>
      cropDialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
    );
    await settle();
    expect(cropDialog()).toBeNull();
    expect(store.getState().imageCropTarget).toBeNull();
    expect(engine.transport.sent(METHOD.EDIT_CROP_IMAGE)).toHaveLength(1);
    expect(object('p0-2').bbox.width).toBeCloseTo(200 - (10 * 72) / 25.4);
    expect(document.querySelector('.mg-properties-panel')!.textContent).toContain(
      t.imageEdit.cropped,
    );
    await act(async () => session!.documentEditor('engine-1')!.undo());
    await settle();
    expect(object('p0-2').bbox.width).toBe(200);
  });

  it('打开期间图没了（撤销、别处删掉）对话框收起来，之后不再弹出', async () => {
    const { select } = await mount();
    await select('p0-2');
    await act(async () => (await objectMenu()).crop.click());
    await settle();
    expect(cropDialog()).not.toBeNull();
    await act(async () => session!.documentEditor('engine-1')!.deleteObjects(['p0-2']));
    await settle();
    expect(cropDialog()).toBeNull();
    expect(store.getState().imageCropTarget).toBeNull();
    await act(async () => session!.documentEditor('engine-1')!.undo());
    await settle();
    expect(cropDialog()).toBeNull();
  });

  it('打开期间关掉文档：对话框收起来', async () => {
    const { select } = await mount();
    await select('p0-2');
    await openCanvasMenu();
    await act(async () => itemByLabel(canvasMenu(), t.menuItems.cropImage).click());
    await settle();
    expect(canvasMenu()).toBeNull();
    expect(cropDialog()).not.toBeNull();
    await act(async () => store.getState().closeDocument('engine-1'));
    await settle();
    expect(cropDialog()).toBeNull();
  });

  it('替换：选好文件就换，状态栏说换好了；取消什么也不做', async () => {
    const { engine, object, select } = await mount();
    await select('p0-2');
    const opened = vi.spyOn(replaceInput(), 'click').mockImplementation(() => undefined);
    await act(async () => (await objectMenu()).replace.click());
    expect(opened).toHaveBeenCalledTimes(1);
    expect(replaceInput().accept).toBe('image/png,image/jpeg,.png,.jpg,.jpeg');
    // 取消：不会有 change 事件
    expect(engine.transport.sent(METHOD.EDIT_REPLACE_IMAGE)).toHaveLength(0);
    await choose(pngFile(100, 100));
    expect(engine.transport.sent(METHOD.EDIT_REPLACE_IMAGE)).toHaveLength(1);
    expect(store.getState().statusMessage?.text).toBe(
      format(t.imageEdit.replaced, { name: '新图.png' }),
    );
    expect(object('p0-2').bbox.width).toBe(100);
  });
});
