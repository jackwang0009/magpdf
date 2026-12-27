// @vitest-environment jsdom
// 自由变换、对齐的入口：快捷键、菜单、右键、选项栏的键盘走法、记住的开关；接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { METHOD } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import { t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { EditorShell } from './EditorShell';
import { TRANSFORM_PREFS_KEY } from './transformPrefs';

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
    store.getState().setTool('select');
    store.getState().setToolOptions({ marqueeMode: 'intersect' });
    store.getState().setAlignTo('selection');
    store.getState().setLockRatio(false);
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

/** 一页，三个方块 `p0-1`、`p0-2`、`p0-3`。 */
async function mount(storage: WorkspaceStorage = memoryStorage()) {
  const engine = new FakeEngine();
  const info = engine.open('提单.pdf', [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [1, 2, 3].map((id) => ({
        id,
        kind: 'path' as const,
        bbox: [id * 60, 300, id * 60 + 40, 340],
      })),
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
      <EditorShell store={store} storage={storage} demoDocuments={false} host={session!} />,
    );
  });
  await act(async () => session!.attach());
  await settle();
  const doc = () => store.getState().documents['engine-1']!;
  const object = (id: string) => doc().snapshot.pages[0]!.objects.find((o) => o.id === id)!;
  const select = async (...chosen: string[]) => {
    await act(async () => store.getState().setSelection('engine-1', chosen));
    await settle();
  };
  return { engine, doc, object, select };
}

async function press(
  key: string,
  modifiers: KeyboardEventInit = {},
  target: Window | Element = window,
) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }),
    );
  });
  await settle();
}

const bar = () => document.querySelector<HTMLElement>('.mg-transform-bar');
const input = (label: string) =>
  document.querySelector<HTMLInputElement>(`.mg-options input[aria-label="${label}"]`)!;

async function menuItem(submenu: string, label: string) {
  const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === t.menu.object,
  )!;
  await act(async () => menu.click());
  const named = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup button')].find(
      (button) => button.querySelector('.mg-menu-label')?.textContent === name,
    )!;
  await act(async () => named(submenu).click());
  return named(label);
}

describe('外壳里的自由变换', () => {
  it('Ctrl+T 进去、选项栏换掉；改文档的命令不做；Tab 走进数字框；回车确定，发一条命令', async () => {
    const { engine, object, select } = await mount();
    await select('p0-1');
    await press('t', { ctrlKey: true });
    expect(bar()).not.toBeNull();
    expect(store.getState().statusMessage?.text).toBe(t.transform.entered);

    await press('Delete');
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toHaveLength(0);

    await press('Tab', {}, document.body);
    expect(document.activeElement).toBe(input(t.transform.pivotX));
    await act(async () => input(t.transform.pivotX).blur());

    await press('ArrowRight');
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(0);
    await press('Enter');
    expect(bar()).toBeNull();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(1);
    expect(store.getState().statusMessage?.text).toBe(t.transform.committed);
    expect(object('p0-1').bbox.x).toBeGreaterThan(60);
  });

  it('“对象 → 变换”进去，Esc 取消，什么也不发', async () => {
    const { engine, object, select } = await mount();
    await select('p0-1');
    const item = await menuItem(t.transform.menu, t.menuItems.freeTransform);
    await act(async () => item.click());
    await settle();
    expect(bar()).not.toBeNull();
    await press('ArrowRight');
    await press('Escape');
    expect(bar()).toBeNull();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(0);
    expect(object('p0-1').bbox.x).toBe(60);
    expect(store.getState().statusMessage?.text).toBe(t.transform.cancelled);
  });

  it('选项栏的名称上拖：预览跟着变，松开记一步，拖着按 Esc 只放弃这一次拖动、变换照旧开着', async () => {
    const { engine, select } = await mount();
    await select('p0-1');
    await press('t', { ctrlKey: true });
    const name = () =>
      [...bar()!.querySelectorAll<HTMLElement>('[data-scrub]')].find(
        (element) => element.textContent === t.transform.angle,
      )!;
    const pointer = async (type: string, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      await act(async () => {
        name().dispatchEvent(event);
      });
    };
    const angle = () => Number(input(t.transform.angle).value);
    await pointer('pointerdown', 100);
    await pointer('pointermove', 120);
    await pointer('pointermove', 130);
    expect(angle()).toBe(30);
    expect(store.getState().transform!.past).toHaveLength(0);
    await pointer('pointerup', 130);
    expect(angle()).toBe(30);
    expect(store.getState().transform!.past).toHaveLength(1);
    await pointer('pointerdown', 100);
    await pointer('pointermove', 150);
    expect(angle()).toBe(80);
    await press('Escape', {}, document.body);
    expect(angle()).toBe(30);
    expect(bar()).not.toBeNull();
    expect(store.getState().transform!.past).toHaveLength(1);
    await pointer('pointerup', 150);
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(0);
  });

  it('画布右键：自由变换、水平翻转', async () => {
    const { engine, select } = await mount();
    await select('p0-1', 'p0-2');
    const openMenu = async () => {
      await act(async () =>
        store.getState().setCanvasMenu({
          documentId: 'engine-1',
          x: 10,
          y: 10,
          objects: ['p0-1'],
          blank: false,
          at: { page: 0, point: { x: 80, y: 120 } },
        }),
      );
      await settle();
    };
    const entry = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.mg-canvas-menu [role="menuitem"]')].find(
        (item) => item.querySelector('.mg-menu-label')?.textContent === label,
      )!;
    await openMenu();
    await act(async () => entry(t.transform.menu).click());
    await act(async () => entry(t.transform.flipHorizontal).click());
    await settle();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM_EACH)).toEqual([
      expect.objectContaining({ label: 'flip' }),
    ]);
    await openMenu();
    await act(async () => entry(t.transform.menu).click());
    await act(async () => entry(t.menuItems.freeTransform).click());
    await settle();
    expect(bar()).not.toBeNull();
  });

  it('换工具按“确定”算', async () => {
    const { engine, select } = await mount();
    await select('p0-1');
    await press('t', { ctrlKey: true });
    await press('ArrowDown');
    await press('t');
    expect(store.getState().activeTool).toBe('text');
    expect(bar()).toBeNull();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(1);
  });

  it('变换中按 Ctrl+S：先按“确定”发出变换，再保存', async () => {
    const { engine, select } = await mount();
    await select('p0-1');
    await press('t', { ctrlKey: true });
    await press('ArrowRight');
    await press('s', { ctrlKey: true });
    expect(bar()).toBeNull();
    const methods = engine.transport.requests
      .map((request) => request.method)
      .filter((method) => method === METHOD.EDIT_TRANSFORM || method === METHOD.DOC_SAVE);
    expect(methods).toEqual([METHOD.EDIT_TRANSFORM, METHOD.DOC_SAVE]);
  });

  it('对齐到页面的开关、框选方式记下来，下次打开还在', async () => {
    const storage = memoryStorage();
    storage.setItem(TRANSFORM_PREFS_KEY, JSON.stringify({ alignTo: 'page' }));
    const { engine, select } = await mount(storage);
    expect(store.getState().alignTo).toBe('page');
    await select('p0-2');
    const align = [...document.querySelectorAll<HTMLButtonElement>('.mg-options button')].find(
      (button) => button.getAttribute('aria-label') === t.options.alignLeft,
    )!;
    await act(async () => align.click());
    await settle();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM_EACH)).toEqual([
      expect.objectContaining({ label: 'align' }),
    ]);
    await act(async () => store.getState().setToolOptions({ marqueeMode: 'contain' }));
    expect(JSON.parse(storage.getItem(TRANSFORM_PREFS_KEY)!)).toEqual({
      marqueeMode: 'contain',
      alignTo: 'page',
      lockRatio: false,
    });
  });
});
