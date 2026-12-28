// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TileProvider } from '../canvas/tileProvider';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { DocumentSnapshot, PageObject } from '../document/types';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import { EditorShell } from './EditorShell';
import type { EditorHost } from './editorHost';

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

/** 菜单栏接的是全局的 store，测试也用它，测完关掉文档。 */
const store = editorStore;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    for (const id of [...store.getState().documentOrder]) store.getState().closeDocument(id);
  });
});

const shape = (id: string): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x: 20, y: 20, width: 30, height: 40 },
});

const contract: DocumentSnapshot = {
  id: 'engine-1',
  name: '合同.pdf',
  dirty: false,
  version: 0,
  pages: [{ index: 0, width: 288, height: 144, objects: [shape('p0-1'), shape('p0-2')] }],
};

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount() {
  store.getState().openDocument(contract);
  /** 宿主收到的优化保存、删除 */
  const optimized: string[] = [];
  const deleted: (readonly string[])[] = [];
  const editor = {
    readText: () => Promise.resolve(null),
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
    deleteObjects: (ids: readonly string[], _options: unknown, feedback?: EditFeedback) => {
      deleted.push(ids);
      feedback?.done?.();
    },
  } as unknown as DocumentEditor;
  // 瓦片一直“在画”、不真的画：jsdom 里没有 OffscreenCanvas
  const tiles: TileProvider = { renderTile: () => new Promise(() => undefined) };
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => tiles,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
    optimizeSave: (documentId) => {
      optimized.push(documentId);
      return Promise.resolve(true);
    },
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<EditorShell store={store} storage={null} demoDocuments={false} host={host} />);
  });
  await settle();
  const hide = (...ids: string[]) => act(() => store.getState().setHidden('engine-1', ids, true));
  return { optimized, deleted, hide };
}

/** 打开“文件”菜单，返回里面的“优化保存…”那一项。 */
function menuItem(): HTMLButtonElement {
  const menu = [...container!.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === t.menu.file,
  )!;
  if (menu.getAttribute('aria-expanded') !== 'true') act(() => menu.click());
  return [...container!.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === t.menuItems.optimizeSave,
  )!;
}

async function choose() {
  const item = menuItem();
  await act(async () => item.click());
  await settle();
}

const question = () =>
  [...document.querySelectorAll<HTMLElement>('[role="alertdialog"]')].find(
    (dialog) =>
      dialog.getAttribute('aria-label') === format(t.hiddenSave.title, { name: '合同.pdf' }),
  ) ?? null;

async function answer(label: string) {
  const button = [...(question()?.querySelectorAll('button') ?? [])].find(
    (found) => found.textContent === label,
  );
  if (!button) throw new Error(`对话框里没有按钮 ${label}`);
  await act(async () => button.click());
  await settle();
}

describe('外壳里的优化保存', () => {
  it('文件菜单点“优化保存…”：对当前文档调宿主，没有隐藏的对象不问', async () => {
    const { optimized } = await mount();
    await choose();
    expect(question()).toBeNull();
    expect(optimized).toEqual(['engine-1']);
  });

  it('还有隐藏的对象时先问（和另存为一样）：取消不做，“照常保存”才做', async () => {
    const { optimized, deleted, hide } = await mount();
    hide('p0-1');
    await choose();
    expect(question()?.textContent).toContain(format(t.hiddenSave.message, { n: 1 }));
    expect(optimized).toEqual([]);
    await answer(t.hiddenSave.cancel);
    expect(optimized).toEqual([]);
    await choose();
    await answer(t.hiddenSave.keep);
    expect(optimized).toEqual(['engine-1']);
    expect(deleted).toEqual([]);
  });

  it('选“删除这些对象”：删掉了才做', async () => {
    const { optimized, deleted, hide } = await mount();
    hide('p0-2');
    await choose();
    await answer(t.hiddenSave.delete);
    expect(deleted).toEqual([['p0-2']]);
    expect(optimized).toEqual(['engine-1']);
  });

  it('已签名、加了密的文档：菜单里灰着，点了不做', async () => {
    const { optimized } = await mount();
    for (const [protection, reason] of [
      [{ signed: true }, t.optimize.signed],
      [{ encrypted: true }, t.optimize.encrypted],
    ] as const) {
      act(() => store.getState().setProtection('engine-1', protection));
      const item = menuItem();
      expect(item.disabled).toBe(true);
      expect(item.title).toBe(`${t.commandHints['file.optimizeSave']}\n${reason}`);
      await act(async () => item.click());
      await settle();
    }
    expect(optimized).toEqual([]);
  });
});
