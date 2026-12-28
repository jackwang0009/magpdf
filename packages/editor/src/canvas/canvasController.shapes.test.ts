// @vitest-environment jsdom
// 形状工具在画布上：按形状设置画、拖着时按 Shift 立刻生效、组件面板拖过来的按默认尺寸放。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor, ShapeRequest } from '../document/documentEditor';
import { mmToPt } from '../geometry';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';

function mount(options: { readonly editable?: boolean } = {}) {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: () => undefined,
    releasePointerCapture: () => undefined,
    hasPointerCapture: () => false,
  });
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
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [] }],
  });
  const shapes: [number, ShapeRequest][] = [];
  /** 每次画收到的“画成了”回调，和 `shapes` 一一对应；不记“最近使用”的形状是 undefined */
  const placed: (((objectId: string) => void) | undefined)[] = [];
  const editor = {
    insertShape: (
      page: number,
      request: ShapeRequest,
      _feedback?: unknown,
      done?: (objectId: string) => void,
    ) => {
      shapes.push([page, request]);
      placed.push(done);
    },
    transformObjects: () => undefined,
    readText: () => Promise.resolve(null),
  } as unknown as DocumentEditor;
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    ...(options.editable === false ? {} : { editor }),
  });
  const overlay = container.querySelector('.mg-canvas-overlay')!;
  /** 页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const client = (x: number, y: number) => {
    const view = controller.view;
    const pageRect = controller.pageLayout.pageRect(0);
    const scale = cssPxPerPt(view.zoom);
    return {
      clientX: (pageRect.x + x - view.x) * scale + 20,
      clientY: (pageRect.y + y - view.y) * scale + 20,
    };
  };
  const pointer = (type: string, x: number, y: number, init: MouseEventInit = {}) => {
    overlay.dispatchEvent(
      new MouseEvent(type, { ...client(x, y), button: 0, bubbles: true, ...init }),
    );
  };
  const drag = (from: readonly [number, number], to: readonly [number, number]) => {
    pointer('pointerdown', ...from);
    pointer('pointermove', ...to);
    pointer('pointerup', ...to);
  };
  /** 组件面板拿着线条、矩形在这一点松手（见 `componentCarry`），不吸附 */
  const drop = (shape: 'line' | 'rect', x: number, y: number) => {
    const { clientX, clientY } = client(x, y);
    controller.carryDrop({ type: 'shape', shape }, { x: clientX, y: clientY }, true);
  };
  return { controller, store, shapes, placed, drag, pointer, drop };
}

/** 页面坐标换算经过屏幕像素，差在浮点误差里。 */
function expectPoint(actual: { x: number; y: number }, x: number, y: number): void {
  expect(actual.x).toBeCloseTo(x, 6);
  expect(actual.y).toBeCloseTo(y, 6);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('画布上的形状工具', () => {
  it('拖一下：按形状设置的颜色、线宽、线型画', () => {
    const { controller, store, shapes, drag } = mount();
    try {
      store.getState().setShapeSettings({ fillNone: false, fillColor: '#ff0000', dash: 'dashed' });
      store.getState().setTool('shape');
      drag([100, 100], [200, 160]);
      expect(shapes).toHaveLength(1);
      const [page, request] = shapes[0]!;
      expect(page).toBe(0);
      expect(request).toMatchObject({
        shape: 'rect',
        fill: '#ff0000',
        stroke: '#000000',
        lineWidth: 1,
        dash: 'dashed',
      });
      expectPoint(request.from, 100, 100);
      expectPoint(request.to, 200, 160);
      // 工具不换，接着能画下一个
      expect(store.getState().activeTool).toBe('shape');
    } finally {
      controller.dispose();
    }
  });

  it('拖着时按下 Shift 立刻生效；别的工具上 Shift、Alt 不归画布', () => {
    const { controller, store, shapes, pointer } = mount();
    try {
      const shift = new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true });
      expect(controller.handleModifiers(shift)).toBe(false);
      store.getState().setShapeSettings({ shape: 'ellipse' });
      store.getState().setTool('shape');
      pointer('pointerdown', 100, 100);
      pointer('pointermove', 180, 120);
      expect(controller.handleModifiers(shift)).toBe(true);
      pointer('pointerup', 180, 120, { shiftKey: true });
      expectPoint(shapes[0]![1].to, 180, 180);
    } finally {
      controller.dispose();
    }
  });

  it('组件面板拖过来的线条、矩形按默认尺寸画，中间在松手的点上，和现在选的形状无关', () => {
    const { controller, store, shapes, drop } = mount();
    try {
      store.getState().setShapeSettings({ shape: 'ellipse', lineWidth: 2 });
      drop('line', 100, 100);
      drop('rect', 100, 200);
      expect(shapes.map(([, request]) => request.shape)).toEqual(['line', 'rect']);
      expectPoint(shapes[0]![1].from, 100 - mmToPt(15), 100);
      expectPoint(shapes[0]![1].to, 100 + mmToPt(15), 100);
      expect(shapes[0]![1]).toMatchObject({ fill: null, stroke: '#000000', lineWidth: 2 });
      expectPoint(shapes[1]![1].from, 100 - mmToPt(15), 200 - mmToPt(10));
      expectPoint(shapes[1]![1].to, 100 + mmToPt(15), 200 + mmToPt(10));
      // 页面外面放下的什么也不做
      drop('rect', -50, -50);
      expect(shapes).toHaveLength(2);
      // 靠着页边松手：整个推进页内
      drop('rect', 5, 5);
      expectPoint(shapes[2]![1].from, 0, 0);
      expectPoint(shapes[2]![1].to, mmToPt(30), mmToPt(20));
    } finally {
      controller.dispose();
    }
  });

  it('画成了的线条、矩形记进组件面板的“最近使用”；没画成、圆角矩形、椭圆不记', () => {
    const { controller, store, placed, drag, drop } = mount();
    try {
      store.getState().setTool('shape');
      for (const shape of ['roundRect', 'ellipse'] as const) {
        store.getState().setShapeSettings({ shape });
        drag([100, 100], [200, 160]);
      }
      expect(placed).toEqual([undefined, undefined]);
      store.getState().setShapeSettings({ shape: 'rect' });
      drag([100, 100], [200, 160]);
      drop('line', 100, 300);
      // 引擎还没说画成：先不记
      expect(store.getState().recentComponents).toEqual([]);
      placed[2]!('obj-3');
      placed[3]!('obj-4');
      expect(store.getState().recentComponents).toEqual(['line', 'rect']);
    } finally {
      controller.dispose();
    }
  });

  it('模拟文档画不了：状态栏说一声', () => {
    const { controller, store, drag } = mount({ editable: false });
    try {
      store.getState().setTool('shape');
      drag([100, 100], [200, 160]);
      expect(store.getState().statusMessage?.text).toBe(t.status.shapeUnavailable);
    } finally {
      controller.dispose();
    }
  });
});
