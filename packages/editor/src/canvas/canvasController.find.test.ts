// @vitest-environment jsdom
// 查找条命中的字在画布上：交给叠加层的框换到屏幕坐标，查找有结果时重画；露出当前这一处时不压在查找条下面。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import { createEditorStore } from '../store/editorStore';
import { findRegistry } from '../store/findSession';
import { cssPxPerPt, visibleDocRect } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';
import { drawOverlay } from './overlay';
import type * as Overlay from './overlay';
import type { OverlayScene } from './overlay';

vi.mock('./overlay', async (importOriginal) => ({
  ...(await importOriginal<typeof Overlay>()),
  drawOverlay: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

/** 一页 600×800 pt，页面文字里两处 acme；`size` 是画布容器的大小。 */
function mount(size = { width: 800, height: 600 }) {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.spyOn(GlTileRenderer, 'create').mockReturnValue({
    isLost: false,
    frameStats: { draws: 0, uploads: 0 },
    resize: () => undefined,
    beginFrame: () => undefined,
    drawQuad: () => undefined,
    endFrame: () => undefined,
    uploadTexture: () => null,
    deleteTexture: () => undefined,
    onContextLost: () => () => undefined,
    dispose: () => undefined,
  } as unknown as GlTileRenderer);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as unknown as RenderingContext,
  );
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '清单.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [] }],
  });
  const editor = {
    pageText: () => Promise.resolve({ version: 0, text: 'acme\nacme' }),
    textRects: () =>
      Promise.resolve({
        version: 0,
        rects: [
          [{ x: 100, y: 50, width: 40, height: 12 }],
          [{ x: 100, y: 700, width: 40, height: 12 }],
        ],
      }),
  } as unknown as DocumentEditor;
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, size.width, size.height);
  document.body.append(container);
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    editor,
    provider: { renderTile: () => new Promise(() => undefined) },
  });
  const find = findRegistry(store).ensure({
    store,
    documentId: 'doc',
    editor,
    view: { reveal: (page, rect, cover) => controller.revealPageRect(page, rect, cover) },
  });
  /** 画完排着的帧，返回最后交给叠加层的场景 */
  const scene = (): OverlayScene => {
    for (const frame of frames.splice(0)) frame(performance.now());
    return vi.mocked(drawOverlay).mock.lastCall![1];
  };
  return { store, controller, find, scene, frames };
}

async function searched(context: ReturnType<typeof mount>) {
  context.store.getState().openFind('doc');
  context.store.getState().setFindQuery('doc', 'acme');
  context.find.step(1);
  for (let i = 0; i < 50 && !context.find.status.done; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(context.find.status).toMatchObject({ done: true, total: 2, at: 1 });
}

describe('查找命中画在画布上', () => {
  it('结果回来就重画：看得见的页上的框换到屏幕坐标，当前那一处另外给；收起查找条就没有了', async () => {
    const context = mount();
    const { store, controller, scene, frames } = context;
    try {
      scene();
      await searched(context);
      // 查找有变化就排了一帧
      expect(frames.length).toBeGreaterThan(0);
      scene();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const { findMatches, findFocus } = scene();
      expect(findMatches).toHaveLength(2);
      expect(findFocus).toHaveLength(1);
      const view = controller.view;
      const page = controller.pageLayout.pageRect(0);
      const s = cssPxPerPt(view.zoom);
      const left = (page.x + 100 - view.x) * s;
      const top = (page.y + 50 - view.y) * s;
      const [filled] = findMatches![0]!;
      expect(filled!.x).toBeCloseTo(left);
      expect(filled!.y).toBeCloseTo(top);
      // 描边四边各离字 2 像素
      const [a, , c] = findFocus![0]!;
      expect(a!.x).toBeCloseTo(left - 2);
      expect(a!.y).toBeCloseTo(top - 2);
      expect(c!.x).toBeCloseTo(left + 40 * s + 2);
      expect(c!.y).toBeCloseTo(top + 12 * s + 2);
      store.getState().closeFind('doc');
      expect(scene().findMatches).toEqual([]);
      expect(scene().findFocus).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('翻到看不见的一处时把它挪过来；整块看得见就不动，压在查找条下面的也挪', async () => {
    const context = mount();
    const { controller, find } = context;
    try {
      // 放大到 300%：上下左右都有挪的余地
      controller.setView({ ...controller.view, zoom: 3 });
      await searched(context);
      const page = controller.pageLayout.pageRect(0);
      const shown = () => {
        const visible = visibleDocRect(controller.view, controller.viewport);
        return page.y + 700 >= visible.y && page.y + 712 <= visible.y + visible.height;
      };
      expect(shown()).toBe(false);
      find.step(1);
      expect(shown()).toBe(true);
      // 中间那一页的位置挪到视口右上角附近：整块看得见时不动
      const s = cssPxPerPt(controller.view.zoom);
      const viewport = controller.viewport;
      const rect = { x: 300, y: 400, width: 40, height: 12 };
      controller.setView({
        ...controller.view,
        x: page.x + rect.x - (viewport.width - 200) / s,
        y: page.y + rect.y - 20 / s,
      });
      const before = controller.view;
      controller.revealPageRect(0, rect);
      expect(controller.view).toBe(before);
      // 查找条正好盖住它（容器坐标，标尺占了左、上各一条）：挪开
      const left = (page.x + rect.x - before.x) * s + 20;
      const top = (page.y + rect.y - before.y) * s + 20;
      controller.revealPageRect(0, rect, { x: left - 100, y: top - 10, width: 220, height: 60 });
      expect(controller.view).not.toEqual(before);
    } finally {
      controller.dispose();
    }
  });

  it('画布没有尺寸（标签切到了别的文档）时不挪视图', () => {
    const context = mount({ width: 0, height: 0 });
    const { controller } = context;
    try {
      const before = controller.view;
      controller.revealPageRect(0, { x: 100, y: 700, width: 40, height: 12 });
      expect(controller.view).toBe(before);
    } finally {
      controller.dispose();
    }
  });
});
