// @vitest-environment jsdom
// 剪切路径的入口：Ctrl+7、Ctrl+Alt+7、画布右键菜单、裁剪对话框的提示；接的是假引擎和真的会话。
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
    store.getState().setStatusMessage(null);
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

/** 一页，从下到上：色块 `p0-1`、置入的图 `p0-2`、盖在上面的椭圆 `p0-3`。 */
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
        { id: 1, kind: 'path', bbox: [10, 300, 110, 400] },
        {
          id: 2,
          kind: 'image',
          bbox: [100, 300, 250, 400],
          image: { kind: 'image', name: '照片.png', pixelWidth: 300, pixelHeight: 200, dpi: 144 },
        },
        { id: 3, kind: 'path', bbox: [50, 320, 180, 380] },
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
  const ids = () =>
    store.getState().documents['engine-1']!.snapshot.pages[0]!.objects.map((o) => o.id);
  const selection = () => store.getState().documents['engine-1']!.selection;
  const select = async (...chosen: string[]) => {
    await act(async () => store.getState().setSelection('engine-1', chosen));
    await settle();
  };
  return { engine, ids, selection, select };
}

/** 在窗口上按一下键；返回界面有没有接走它（`preventDefault`）。 */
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
  return event.defaultPrevented;
}

const status = () => store.getState().statusMessage;
const canvasMenu = () => document.querySelector<HTMLElement>('.mg-canvas-menu');
const menuItem = (label: string) =>
  [...(canvasMenu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])].find(
    (item) => item.querySelector('.mg-menu-label')?.textContent === label,
  )!;
/** 剪切路径的两项在下一级里：先展开它 */
const openClipMenu = () => act(async () => menuItem(t.menuItems.clipMenu).click());
const openCanvasMenu = () =>
  act(async () => store.getState().setCanvasMenu({ documentId: 'engine-1', x: 10, y: 10 }));

describe('外壳里的剪切路径', () => {
  it('Ctrl+7 用最上面的形状剪切、选中剪过的；Ctrl+Alt+7 去掉', async () => {
    const { engine, ids, selection, select } = await mount();
    await select('p0-1', 'p0-3');
    expect(await press('7', { ctrlKey: true })).toBe(true);
    expect(engine.transport.sent(METHOD.EDIT_SET_CLIP)).toMatchObject([{ ids: [1], shape: 3 }]);
    expect(ids()).toEqual(['p0-1', 'p0-2']);
    expect(selection()).toEqual(['p0-1']);
    expect(status()?.text).toBe(format(t.clip.clipped, { n: 1, undo: '，Ctrl+Z 撤销' }));

    expect(await press('7', { ctrlKey: true, altKey: true })).toBe(true);
    expect(engine.transport.sent(METHOD.EDIT_SET_CLIP).at(-1)).toMatchObject({
      ids: [1],
      shape: null,
    });
    expect(status()?.text).toBe(format(t.clip.released, { n: 1, undo: '，Ctrl+Z 撤销' }));
  });

  it('做不了时快捷键也有回话：状态栏说原因，不发命令', async () => {
    const { engine, select } = await mount();
    await select('p0-3');
    expect(await press('7', { ctrlKey: true })).toBe(true);
    expect(status()).toMatchObject({ text: t.clip.selectTwo, tone: 'warning' });
    await press('7', { ctrlKey: true, altKey: true });
    expect(status()?.text).toBe(t.clip.notClipped);
    expect(engine.transport.sent(METHOD.EDIT_SET_CLIP)).toEqual([]);
  });

  it('画布右键菜单：有两项，做不了的灰着；点了照做', async () => {
    const { ids, select } = await mount();
    await select('p0-1', 'p0-3');
    await openCanvasMenu();
    await openClipMenu();
    expect(menuItem(t.menuItems.releaseClip).disabled).toBe(true);
    expect(menuItem(t.menuItems.releaseClip).title).toBe(
      `${t.commandHints['object.releaseClip']}\n${t.clip.notClipped}`,
    );
    expect(menuItem(t.menuItems.clipWithShape).disabled).toBe(false);
    await act(async () => menuItem(t.menuItems.clipWithShape).click());
    await settle();
    expect(canvasMenu()).toBeNull();
    expect(ids()).toEqual(['p0-1', 'p0-2']);

    await openCanvasMenu();
    await openClipMenu();
    expect(menuItem(t.menuItems.releaseClip).disabled).toBe(false);
    await act(async () => menuItem(t.menuItems.releaseClip).click());
    await settle();
    expect(status()?.text).toBe(format(t.clip.released, { n: 1, undo: '，Ctrl+Z 撤销' }));
  });

  it('被形状剪切的图打开裁剪对话框：引擎说不能裁剪，接着说先去掉剪切', async () => {
    const { select } = await mount();
    await select('p0-2', 'p0-3');
    await press('7', { ctrlKey: true });
    await select('p0-2');
    await openCanvasMenu();
    await act(async () => menuItem(t.menuItems.cropImage).click());
    await settle();
    const dialog = document.querySelector('.mg-image-crop-dialog')!;
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      `这张图已经被别的形状剪切，不能再裁剪。${t.clip.cropFirst}`,
    );
  });
});
