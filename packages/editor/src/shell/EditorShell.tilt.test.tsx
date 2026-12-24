// @vitest-environment jsdom
// 扫描页转正、纠偏走一遍外壳：提示条、撤销重做的快捷键、页面菜单。接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { METHOD } from '@magpdf/protocol';
import type { PageDeskewParams, PageRotateParams } from '@magpdf/protocol';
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
    for (let i = 0; i < 16; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 两页扫描件：第 1 页放倒了，第 2 页歪了 1.4°。 */
async function mount() {
  const engine = new FakeEngine();
  const scan = (pageId: number, extra: { upright: number; skew?: number }) => ({
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440] as [number, number, number, number],
    objects: [],
    kind: 'scan' as const,
    ...extra,
  });
  const info = engine.open('扫描件.pdf', [
    scan(20, { upright: 90 }),
    scan(21, { upright: 0, skew: 1.4 }),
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
  return { engine };
}

async function press(key: string, modifiers: KeyboardEventInit = {}) {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }),
    );
  });
  await settle();
}

const banner = () => document.querySelector('.mg-tilt-banner .mg-tilt-banner-text')?.textContent;
const bannerButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.mg-tilt-banner button')].find(
    (button) => button.textContent === label,
  )!;

describe('外壳：扫描页转正、纠偏', () => {
  it('提示条「全部转正」转正；撤销以后又出来；点了「不用」以后撤销重做都不再出', async () => {
    const { engine } = await mount();
    const rotations = () => engine.transport.sent<PageRotateParams>(METHOD.PAGE_ROTATE);
    const expected = format(t.tilt.banner, { pages: format(t.tilt.pages, { pages: '1' }) });
    expect(banner()).toBe(expected);

    await act(async () => bannerButton(t.tilt.turnAll).click());
    await settle();
    expect(rotations().map(({ pageIds, angle }) => [pageIds, angle])).toEqual([[[20], 90]]);
    expect(banner()).toBeUndefined();

    await press('z', { ctrlKey: true });
    expect(banner()).toBe(expected);

    await act(async () => bannerButton(t.tilt.dismiss).click());
    await press('y', { ctrlKey: true });
    await press('z', { ctrlKey: true });
    expect(banner()).toBeUndefined();
  });

  it('页面菜单「纠偏」给当前页纠偏', async () => {
    const { engine } = await mount();
    const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.page,
    )!;
    await act(async () => menu.click());
    const item = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup button')].find(
      (button) => button.querySelector('.mg-menu-label')?.textContent === t.menuItems.deskewPages,
    )!;
    await act(async () => {
      // jsdom 里画布滚不动，重画时会把当前页改回第 1 页，所以和点菜单放在同一步
      store.getState().setCurrentPage('engine-1', 1);
      item.click();
    });
    await settle();
    expect(engine.transport.sent<PageDeskewParams>(METHOD.PAGE_DESKEW)).toEqual([
      { docId: 1, baseVersion: 0, pages: [{ pageId: 21, angle: -1.4 }] },
    ]);
    expect(store.getState().statusMessage?.text).toBe(format(t.tilt.done, { page: 2 }));
  });
});
