// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ExportImagesStarted } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TileProvider } from '../canvas/tileProvider';
import type { DocumentEditor } from '../document/documentEditor';
import type { DocumentSnapshot, PageObject } from '../document/types';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { EditorShell } from './EditorShell';
import type { EditorHost, ExportImagesRequest } from './editorHost';
import { EXPORT_PREFS_KEY } from './exportPrefs';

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

/** 菜单栏、面板接的是全局的 store，测试也用它，测完关掉文档。 */
const store = editorStore;

function unmount() {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    for (const id of [...store.getState().documentOrder]) store.getState().closeDocument(id);
  });
}

afterEach(unmount);

const shape = (id: string): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x: 20, y: 20, width: 30, height: 40 },
});

/** 两页的文档：第 1 页两个对象，第 2 页一个。 */
function contract(id: string): DocumentSnapshot {
  return {
    id,
    name: `${id}.pdf`,
    dirty: false,
    version: 0,
    pages: [
      { index: 0, width: 288, height: 144, objects: [shape('p0-1'), shape('p0-2')] },
      { index: 1, width: 288, height: 144, objects: [shape('p1-3')] },
    ],
  };
}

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
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 两份文档，看着第一份。 */
async function mount(options: { readonly canExport?: boolean } = {}) {
  for (const id of ['engine-1', 'engine-2']) store.getState().openDocument(contract(id));
  const requests: [string, ExportImagesRequest][] = [];
  // 瓦片一直“在画”、不真的画：jsdom 里没有 OffscreenCanvas
  const tiles: TileProvider = { renderTile: () => new Promise(() => undefined) };
  // 属性面板选中一个对象时会读它的文字和颜色
  const editor = {
    readText: () => Promise.resolve(null),
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
  } as unknown as DocumentEditor;
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => tiles,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
    ...(options.canExport === false
      ? {}
      : {
          exportImages: (documentId: string, request: ExportImagesRequest) => {
            requests.push([documentId, request]);
            const started: ExportImagesStarted = { jobId: 9, files: 2, name: '图' };
            return Promise.resolve(started);
          },
        }),
  };
  const storage = memoryStorage();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<EditorShell store={store} storage={storage} demoDocuments={false} host={host} />);
  });
  await settle();
  // 工作台挂载时会把最后建的标签页当成当前的：这里切回第一份
  await act(async () => store.getState().activateDocument('engine-1'));
  await settle();
  return { storage, requests };
}

const dialog = () => document.querySelector<HTMLDialogElement>('.mg-export-dialog');
const canvasMenu = () => document.querySelector<HTMLElement>('.mg-canvas-menu');
/** 画布右键菜单里的“导出为图片…” */
const exportItem = () =>
  [...canvasMenu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent === t.menuItems.exportImages,
  )!;

/** 点开菜单栏里的一个菜单，返回里面叫“导出为图片…”的那一项。 */
async function menuItem(menu: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (found) => found.textContent === menu,
  )!;
  await act(async () => button.click());
  return [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
    (found) => found.querySelector('.mg-menu-label')?.textContent === t.menuItems.exportImages,
  )!;
}

async function fromMenu(menu: string) {
  const item = await menuItem(menu);
  await act(async () => item.click());
  await settle();
}

const radio = (text: string) =>
  [...dialog()!.querySelectorAll('label')]
    .find((label) => label.textContent === text)!
    .querySelector('input')!;

async function press(label: string) {
  const button = [...dialog()!.querySelectorAll('button')].find(
    (found) => found.textContent === label,
  )!;
  await act(async () => button.click());
  await settle();
}

describe('外壳里的导出为图片', () => {
  it('文件菜单开整页的对话框；开始以后关掉，记住格式，下次打开先填上', async () => {
    const { storage, requests } = await mount();
    await act(async () => store.getState().setPageSelection('engine-1', [1, 0]));
    await fromMenu(t.menu.file);
    expect(radio(format(t.print.rangeSelected, { n: 2 })).checked).toBe(true);
    await act(async () => radio(t.exportImages.formats.jpeg).click());
    await press(t.exportImages.start);
    expect(requests).toEqual([
      ['engine-1', { pages: [0, 1], format: 'jpeg', dpi: 200, quality: 90, backdrop: false }],
    ]);
    expect(dialog()).toBeNull();
    expect(JSON.parse(storage.getItem(EXPORT_PREFS_KEY)!)).toEqual({
      format: 'jpeg',
      dpi: 200,
      quality: 90,
    });
    await fromMenu(t.menu.file);
    expect(radio(t.exportImages.formats.jpeg).checked).toBe(true);
    await press(t.exportImages.cancel);
    expect(dialog()).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('对象菜单开的只对着选中的对象', async () => {
    const { requests } = await mount();
    await act(async () => store.getState().setSelection('engine-1', ['p0-1', 'p0-2']));
    await fromMenu(t.menu.object);
    expect(dialog()!.textContent).toContain(format(t.exportImages.selection, { n: 2 }));
    await press(t.exportImages.start);
    expect(requests).toEqual([
      [
        'engine-1',
        {
          pages: [0],
          only: ['p0-1', 'p0-2'],
          format: 'png',
          dpi: 200,
          quality: 90,
          backdrop: false,
        },
      ],
    ]);
    expect(dialog()).toBeNull();
  });

  it('画布的右键菜单：点“导出为图片…”收起菜单、开同一个对话框', async () => {
    const { requests } = await mount();
    await act(async () => {
      store.getState().setSelection('engine-1', ['p0-2']);
      store.getState().setCanvasMenu({ documentId: 'engine-1', x: 10, y: 10 });
    });
    const item = exportItem();
    expect(item.disabled).toBe(false);
    await act(async () => item.click());
    await settle();
    expect(canvasMenu()).toBeNull();
    expect(dialog()!.textContent).toContain(format(t.exportImages.selection, { n: 1 }));
    await press(t.exportImages.start);
    expect(requests[0]?.[1].only).toEqual(['p0-2']);
  });

  it('换了当前文档，画布的右键菜单收起来', async () => {
    await mount();
    await act(async () => {
      store.getState().setSelection('engine-1', ['p0-1']);
      store.getState().setCanvasMenu({ documentId: 'engine-1', x: 10, y: 10 });
    });
    expect(canvasMenu()).not.toBeNull();
    await act(async () => store.getState().activateDocument('engine-2'));
    await act(async () => store.getState().activateDocument('engine-1'));
    expect(canvasMenu()).toBeNull();
    expect(store.getState().canvasMenu).toBeNull();
  });

  it('右键菜单里那一项：选中的跨页、宿主不能导出时灰着', async () => {
    await mount();
    await act(async () => {
      store.getState().setSelection('engine-1', ['p0-1', 'p1-3']);
      store.getState().setCanvasMenu({ documentId: 'engine-1', x: 10, y: 10 });
    });
    const item = exportItem;
    expect(item().disabled).toBe(true);
    unmount();

    await mount({ canExport: false });
    await act(async () => {
      store.getState().setSelection('engine-1', ['p0-1']);
      store.getState().setCanvasMenu({ documentId: 'engine-1', x: 10, y: 10 });
    });
    expect(item().disabled).toBe(true);
  });

  it('开着时换了当前文档对话框留着；那份文档关了就收掉，之后照样能再开', async () => {
    const { requests } = await mount();
    await fromMenu(t.menu.file);
    await act(async () => store.getState().activateDocument('engine-2'));
    expect(dialog()).not.toBeNull();
    await act(async () => store.getState().closeDocument('engine-1'));
    expect(dialog()).toBeNull();
    expect(store.getState().exportTarget).toBeNull();
    await fromMenu(t.menu.file);
    await press(t.exportImages.start);
    expect(requests.map(([documentId]) => documentId)).toEqual(['engine-2']);
  });
});
