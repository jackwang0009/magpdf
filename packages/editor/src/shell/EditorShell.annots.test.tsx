// @vitest-environment jsdom
// 整个外壳上选中批注时：快捷键删除、撤销、微移照常，复制、剪切和编组只在状态栏说一声；接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { METHOD } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import { t } from '../i18n';
import { selectAnnots, selectedAnnots } from '../store/annots';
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

/** 一页：一个色块，上面一个便签。挂好外壳，选中便签。 */
async function mount() {
  const engine = new FakeEngine();
  const info = engine.open('合同.pdf', [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [{ id: 1, kind: 'path', bbox: [10, 300, 110, 400] }],
      annots: [{ id: 0, kind: 'text', rect: [40, 320, 60, 340] }],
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
  await act(async () => selectAnnots(store, 'engine-1', { page: 0, ids: [0] }));
  const doc = () => store.getState().documents['engine-1']!;
  const annots = () => doc().annotPages?.get(20)?.annots ?? [];
  const chosen = () => selectedAnnots(doc())?.annots.map((annot) => annot.id) ?? [];
  return { engine, doc, annots, chosen };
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

describe('外壳上选中批注时', () => {
  it('方向键挪、Delete 删、Ctrl+Z 回来还选中着', async () => {
    const { engine, annots, chosen } = await mount();
    const before = annots()[0]!.bbox;
    await press('ArrowRight', { shiftKey: true });
    expect(engine.transport.sent(METHOD.ANNOT_MOVE)).toHaveLength(1);
    expect(annots()[0]!.bbox.x).toBeGreaterThan(before.x);
    await press('Delete');
    expect(annots()).toEqual([]);
    await press('z', { ctrlKey: true });
    expect(chosen()).toEqual([0]);
  });

  it('复制、剪切、编组只在状态栏说一声，什么也不发', async () => {
    const { engine, doc } = await mount();
    for (const type of ['copy', 'cut']) {
      await act(async () => store.getState().setStatusMessage(null));
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { setData: vi.fn() } });
      await act(async () => {
        document.body.dispatchEvent(event);
      });
      expect(status()).toBe(t.annots.objectsOnly);
      expect(event.defaultPrevented).toBe(false);
    }
    await act(async () => store.getState().setStatusMessage(null));
    await press('g', { ctrlKey: true });
    expect(status()).toBe(t.annots.objectsOnly);
    expect(engine.transport.sent(METHOD.EDIT_GROUP)).toEqual([]);
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toEqual([]);
    expect(doc().annotSelection).toBeDefined();
  });
});
