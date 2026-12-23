// @vitest-environment jsdom
// 编组的入口：快捷键、对象菜单、画布右键菜单、状态栏；接的是假引擎和真的会话。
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

/** 一页，三个方块 `p0-1`、`p0-2`、`p0-3`。 */
async function mount() {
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
      <EditorShell store={store} storage={memoryStorage()} demoDocuments={false} host={session!} />,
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

async function press(key: string, modifiers: KeyboardEventInit = {}) {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }),
    );
  });
  await settle();
}

const status = () => store.getState().statusMessage?.text;
const statusBar = () => document.querySelector('.mg-status')!.textContent ?? '';
const canvasMenuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.mg-canvas-menu [role="menuitem"]')].find(
    (item) => item.textContent === label,
  )!;

async function openCanvasMenu(objects: readonly string[]) {
  await act(async () =>
    store.getState().setCanvasMenu({
      documentId: 'engine-1',
      x: 10,
      y: 10,
      objects,
      blank: false,
      at: { page: 0, point: { x: 150, y: 220 } },
    }),
  );
  await settle();
}

/** 打开“对象”菜单，返回里面那一项。 */
async function objectMenuItem(label: string) {
  const open = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === t.menu.object,
  )!;
  await act(async () => open.click());
  return [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup button')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === label,
  )!;
}

describe('外壳里的编组', () => {
  it('Ctrl+G 编组、状态栏说几个，选区显示“1 个编组”；Ctrl+Shift+G 取消', async () => {
    const { engine, object, select } = await mount();
    await select('p0-1', 'p0-2');
    await press('g', { ctrlKey: true });
    expect(engine.transport.sent(METHOD.EDIT_GROUP)).toHaveLength(1);
    expect(status()).toBe(format(t.grouping.grouped, { n: 2 }));
    expect(object('p0-1').groups).toHaveLength(1);
    expect(statusBar()).toContain(format(t.status.selectionGroup, { n: 2 }));
    await press('G', { ctrlKey: true, shiftKey: true });
    expect(engine.transport.sent(METHOD.EDIT_UNGROUP)).toHaveLength(1);
    expect(status()).toBe(t.grouping.ungrouped);
    expect(object('p0-1').groups).toBeUndefined();
  });

  it('对象菜单里不能做的灰着，悬停写原因', async () => {
    const { select } = await mount();
    await select('p0-1');
    const group = await objectMenuItem(t.menuItems.group);
    expect(group.disabled).toBe(true);
    expect(group.title).toBe(t.grouping.onlyOne);
  });

  it('画布右键锁定：发给引擎，对象锁上、从选区里拿掉', async () => {
    const { engine, object, doc, select } = await mount();
    await select('p0-1', 'p0-2');
    await openCanvasMenu(['p0-1']);
    await act(async () => canvasMenuItem(t.layers.lockLayer).click());
    await settle();
    expect(engine.transport.sent(METHOD.EDIT_SET_META)).toEqual([
      expect.objectContaining({ ids: [1, 2], locked: true }),
    ]);
    expect(object('p0-1').locked).toBe(true);
    expect(object('p0-2').locked).toBe(true);
    expect(doc().selection).toEqual([]);
  });

  it('Esc 从编组里出来', async () => {
    const { object, select, doc } = await mount();
    await select('p0-1', 'p0-2');
    await press('g', { ctrlKey: true });
    const group = object('p0-1').groups![0]!.id;
    await act(async () => {
      store.getState().setSelection('engine-1', ['p0-1']);
      store.getState().setGroupScope('engine-1', { page: 0, ids: [group] });
    });
    await settle();
    await press('Escape');
    expect(doc().groupScope).toBeUndefined();
    expect([...doc().selection].sort()).toEqual(['p0-1', 'p0-2']);
  });
});
