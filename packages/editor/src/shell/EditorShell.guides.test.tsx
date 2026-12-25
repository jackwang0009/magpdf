// @vitest-environment jsdom
// 外壳里的参考线、网格、吸附（《交互设计》8）：快捷键、记在本机、位置对话框、偏好设置里的网格，导出和打印的
// 请求里没有它们。
import type { ExportImagesStarted, PrintPreview, PrinterCapabilities } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TileProvider } from '../canvas/tileProvider';
import type { DocumentEditor } from '../document/documentEditor';
import { DEFAULT_VIEW_AIDS } from '../document/viewAids';
import { mmToPt, ptToMm } from '../geometry';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { EditorShell } from './EditorShell';
import type { EditorHost, ExportImagesRequest, PrintHost } from './editorHost';
import { VIEW_AID_PREFS_KEY } from './viewAidPrefs';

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

/** 菜单栏、面板接的是全局的 store，测试也用它，测完关掉文档、开关改回默认。 */
const store = editorStore;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    const state = store.getState();
    for (const id of [...state.documentOrder]) state.closeDocument(id);
    state.setViewAids(DEFAULT_VIEW_AIDS);
    state.setGuidesLocked(false);
    state.setGuideDialog(null);
  });
});

function memoryStorage(initial: Readonly<Record<string, string>> = {}): WorkspaceStorage {
  const map = new Map(Object.entries(initial));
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

const CAPABILITIES: PrinterCapabilities = {
  papers: [{ id: 9, name: 'A4', width: mmToPt(210), height: mmToPt(297) }],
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

const PREVIEW: PrintPreview = {
  png: 'AAAA',
  paper: [595, 842],
  printable: [8, 8, 587, 834],
  placement: [8, 8, 587, 834],
  rotated: false,
  scale: 1,
  clipped: false,
  sizeMismatch: false,
  fitScale: 1,
};

async function mount(storage: WorkspaceStorage = memoryStorage()) {
  store.getState().openDocument({
    id: 'engine-1',
    name: '图.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        index: 0,
        width: 288,
        height: 144,
        objects: [
          {
            id: 'p0-1',
            type: 'path',
            name: '路径 1',
            bbox: { x: 10, y: 10, width: 40, height: 40 },
          },
        ],
      },
    ],
  });
  const exported: ExportImagesRequest[] = [];
  const printed: unknown[][] = [];
  const print: PrintHost = {
    printers: () =>
      Promise.resolve([
        { name: 'Office', driver: 'Generic', isDefault: true, status: 'ready', toFile: false },
      ]),
    capabilities: () => Promise.resolve(CAPABILITIES),
    properties: () => Promise.resolve(null),
    preview: () => Promise.resolve(PREVIEW),
    start: (...args) => {
      printed.push(args);
      return Promise.resolve(true);
    },
  };
  // 瓦片一直“在画”、不真的画：jsdom 里没有 OffscreenCanvas
  const tiles: TileProvider = { renderTile: () => new Promise(() => undefined) };
  const editor = {
    readText: () => Promise.resolve(null),
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
  } as unknown as DocumentEditor;
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => tiles,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
    print,
    exportImages: (_documentId, request) => {
      exported.push(request);
      const started: ExportImagesStarted = { jobId: 9, files: 1, name: '图' };
      return Promise.resolve(started);
    },
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<EditorShell store={store} storage={storage} demoDocuments={false} host={host} />);
  });
  await settle();
  return { storage, exported, printed };
}

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => window.dispatchEvent(event));
  await settle();
  return event;
}

const aids = () => store.getState().viewAids;

const button = (scope: string, label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find(
    (found) => found.textContent === label,
  )!;

async function click(scope: string, label: string) {
  await act(async () => button(scope, label).click());
  await settle();
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function enter(input: HTMLInputElement) {
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
  });
  await settle();
}

describe('参考线、网格的快捷键和记住的开关', () => {
  it("Ctrl+;、Ctrl+Alt+;、Ctrl+'（中文标点按键位认），改了记在本机", async () => {
    const { storage } = await mount();
    expect((await press(';', { ctrlKey: true, code: 'Semicolon' })).defaultPrevented).toBe(true);
    expect(aids().showGuides).toBe(false);
    await press('；', { ctrlKey: true, altKey: true, code: 'Semicolon' });
    expect(store.getState().guidesLocked).toBe(true);
    await press('‘', { ctrlKey: true, code: 'Quote' });
    expect(aids().showGrid).toBe(true);
    expect(JSON.parse(storage.getItem(VIEW_AID_PREFS_KEY)!)).toMatchObject({
      showGuides: false,
      showGrid: true,
    });
  });

  it('启动时读回上次的开关', async () => {
    const saved = { ...DEFAULT_VIEW_AIDS, snap: false, showGrid: true };
    await mount(memoryStorage({ [VIEW_AID_PREFS_KEY]: JSON.stringify(saved) }));
    expect(aids()).toEqual(saved);
  });

  it('偏好设置里改网格间距和细分', async () => {
    const { storage } = await mount();
    await press('k', { ctrlKey: true });
    await click('.mg-preferences-dialog', t.preferences.tabs.edit);
    const field = (label: string) =>
      [...document.querySelectorAll('.mg-preferences-dialog label')]
        .find((row) => row.textContent?.startsWith(label))!
        .querySelector('input')!;
    type(field(t.preferences.gridSpacing), '10');
    type(field(t.preferences.gridSubdivisions), '2');
    await click('.mg-preferences-dialog', t.preferences.ok);
    expect(aids().grid).toEqual({ spacing: 10, subdivisions: 2 });
    expect(JSON.parse(storage.getItem(VIEW_AID_PREFS_KEY)!).grid).toEqual(aids().grid);
  });
});

describe('自由变换中', () => {
  it('视图里的开关照常能按，变换不受影响', async () => {
    await mount();
    await act(async () => store.getState().setSelection('engine-1', ['p0-1']));
    await press('t', { ctrlKey: true });
    expect(store.getState().transform).not.toBeNull();
    await press(';', { ctrlKey: true, code: 'Semicolon' });
    await press("'", { ctrlKey: true, code: 'Quote' });
    expect(aids()).toMatchObject({ showGuides: false, showGrid: true });
    expect(store.getState().transform).not.toBeNull();
  });
});

describe('参考线位置对话框', () => {
  const dialog = () => document.querySelector<HTMLDialogElement>('.mg-guide-dialog');
  const input = () => dialog()!.querySelector('input')!;

  async function open() {
    await mount();
    let id = 0;
    await act(async () => {
      id = store.getState().addGuide('engine-1', 0, 'x', mmToPt(10))!;
      store.getState().setGuideDialog({ documentId: 'engine-1', pageKey: 0, guideId: id });
    });
    const position = () => store.getState().documents['engine-1']!.guides!.get(0)![0]!.position;
    return { position };
  }

  it('框里写算式按回车，参考线挪过去、框关掉', async () => {
    const { position } = await open();
    expect(input().value).toBe('10.00');
    type(input(), '40+2');
    await enter(input());
    expect(position()).toBeCloseTo(mmToPt(42), 9);
    expect(dialog()).toBeNull();
  });

  it('超出页面、看不懂的写法：说原因，不改；取消关掉', async () => {
    const { position } = await open();
    type(input(), '200');
    await enter(input());
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.guideDialog.range, { max: ptToMm(288).toFixed(2), unit: 'mm' }),
    );
    type(input(), '二十');
    await enter(input());
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(t.guideDialog.invalid);
    await click('.mg-guide-dialog', t.guideDialog.cancel);
    expect(dialog()).toBeNull();
    expect(position()).toBeCloseTo(mmToPt(10), 9);
  });

  it('点“确定”按框里的值挪', async () => {
    const { position } = await open();
    type(input(), '50');
    await act(async () => input().dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    await click('.mg-guide-dialog', t.guideDialog.ok);
    expect(position()).toBeCloseTo(mmToPt(50), 9);
  });
});

describe('参考线、网格不打印、不导出', () => {
  async function exportAll() {
    const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (found) => found.textContent === t.menu.file,
    )!;
    await act(async () => menu.click());
    const item = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
      (found) => found.querySelector('.mg-menu-label')?.textContent === t.menuItems.exportImages,
    )!;
    await act(async () => item.click());
    await settle();
    await click('.mg-export-dialog', t.exportImages.start);
  }

  async function printAll() {
    await press('p', { ctrlKey: true });
    await settle();
    await click('.mg-print-dialog', t.print.start);
  }

  it('加了参考线、打开网格以后，导出、打印发出去的请求和原来一样', async () => {
    const { exported, printed } = await mount();
    await exportAll();
    await printAll();
    await act(async () => {
      store.getState().addGuide('engine-1', 0, 'x', 50);
      store.getState().addGuide('engine-1', 0, 'y', 60);
      store.getState().setViewAids({ showGrid: true });
    });
    await exportAll();
    await printAll();
    expect(exported).toHaveLength(2);
    expect(exported[1]).toEqual(exported[0]);
    expect(printed).toHaveLength(2);
    expect(printed[1]).toEqual(printed[0]);
    expect(JSON.stringify([exported, printed])).not.toContain('guide');
  });
});
