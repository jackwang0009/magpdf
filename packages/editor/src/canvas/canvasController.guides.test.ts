// @vitest-environment jsdom
// 画布上的参考线、网格和吸附（《交互设计》2.2、8）：从标尺拖出、挪、拖回标尺删、双击、锁定、隐藏、跟着页走；
// 拖对象吸到参考线上，拖动时画对齐线、标数。
import { metrics } from '@magpdf/ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import { createEditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';
import { drawOverlay } from './overlay';
import type * as Overlay from './overlay';
import type { OverlayScene } from './overlay';

vi.mock('./overlay', async (importOriginal) => ({
  ...(await importOriginal<typeof Overlay>()),
  drawOverlay: vi.fn(),
}));

const RULER = metrics.rulerSize;

/** 第 1 页上的一个框：x 100–200、y 100–150 */
const OBJECT: PageObject = {
  id: 'a',
  type: 'path',
  name: '框',
  bbox: { x: 100, y: 100, width: 100, height: 50 },
};

const PAGES: readonly PageSnapshot[] = [
  { index: 0, key: 10, width: 600, height: 800, objects: [OBJECT] },
  { index: 1, key: 11, width: 600, height: 800, objects: [] },
];

function mount() {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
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
  // 叠加层的画法换成了记录场景的替身，上下文随便给一个
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as CanvasRenderingContext2D,
  );
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [...PAGES],
  });
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  // 瓦片一直不到：这里看的是叠加层
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    provider: { renderTile: () => new Promise(() => undefined) },
  });
  const overlay = container.querySelector<HTMLCanvasElement>('.mg-canvas-overlay')!;

  const scale = () => cssPxPerPt(controller.view.zoom);
  /** 第几页上页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const client = (x: number, y: number, page = 0) => {
    const rect = controller.pageLayout.pageRect(page);
    return {
      clientX: (rect.x + x - controller.view.x) * scale() + RULER,
      clientY: (rect.y + y - controller.view.y) * scale() + RULER,
    };
  };
  type At = { readonly clientX: number; readonly clientY: number };
  const fire = (type: string, at: At, init: MouseEventInit = {}) =>
    overlay.dispatchEvent(
      new MouseEvent(type, { ...at, button: 0, bubbles: true, cancelable: true, ...init }),
    );
  const drag = (from: At, to: At, init: MouseEventInit = {}) => {
    fire('pointerdown', from, init);
    fire('pointermove', to, init);
    fire('pointerup', to, init);
  };
  /** 上标尺上、和页面里 x 处对齐的一点 */
  const topRuler = (x: number) => ({ clientX: client(x, 0).clientX, clientY: RULER / 2 });
  const leftRuler = (y: number) => ({ clientX: RULER / 2, clientY: client(0, y).clientY });
  const guides = (key = 10) => store.getState().documents['doc']!.guides?.get(key) ?? [];
  const object = () => store.getState().documents['doc']!.snapshot.pages[0]!.objects[0]!.bbox;
  /** 画一帧，返回交给叠加层的场景 */
  const scene = (): OverlayScene => {
    controller.invalidate();
    for (const frame of frames.splice(0)) frame(performance.now());
    return vi.mocked(drawOverlay).mock.lastCall![1];
  };
  return {
    store,
    controller,
    overlay,
    scale,
    client,
    fire,
    drag,
    topRuler,
    leftRuler,
    guides,
    object,
    scene,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('从标尺拖参考线', () => {
  it('上边的标尺拖出横线、左边的拖出竖线，放在哪一页就属于哪一页', () => {
    const view = mount();
    const { controller, client, fire, drag, topRuler, leftRuler, guides, overlay } = view;
    try {
      fire('pointermove', topRuler(300));
      expect(overlay.style.cursor).toBe('row-resize');
      drag(topRuler(300), client(300, 300));
      expect(guides()).toMatchObject([{ axis: 'y' }]);
      expect(guides()[0]!.position).toBeCloseTo(300, 6);
      drag(leftRuler(300), client(50, 300, 1));
      expect(guides(11)).toMatchObject([{ axis: 'x' }]);
      expect(guides(11)[0]!.position).toBeCloseTo(50, 6);
      // 页外的空白处、又拖回标尺上的不建
      drag(topRuler(300), { clientX: client(700, 0).clientX, clientY: client(0, 300).clientY });
      drag(topRuler(300), topRuler(400));
      expect(guides()).toHaveLength(1);
    } finally {
      controller.dispose();
    }
  });

  it('吸页面和对象，不吸别的参考线和网格；按住 Ctrl 不吸', () => {
    const { controller, store, client, drag, topRuler, leftRuler, guides, scale } = mount();
    try {
      store.getState().setViewAids({ showGrid: true });
      const near = 4 / scale();
      // 页面中线 x = 300
      drag(leftRuler(300), client(300 + near, 300));
      expect(guides().at(-1)!.position).toBeCloseTo(300, 9);
      drag(leftRuler(300), client(300 + near, 300), { ctrlKey: true });
      expect(guides().at(-1)!.position).toBeCloseTo(300 + near, 6);
      // 对象的下边 y = 150
      drag(topRuler(300), client(400, 150 + near));
      expect(guides().at(-1)!.position).toBeCloseTo(150, 9);
      // 刚建的参考线 y = 150、网格线（5 mm 一条）都不吸
      store.getState().addGuide('doc', 10, 'y', 500);
      drag(topRuler(300), client(400, 500 + near));
      expect(guides().at(-1)!.position).toBeCloseTo(500 + near, 6);
    } finally {
      controller.dispose();
    }
  });

  it('参考线藏着时拖出一条会显示出来；Esc 放弃正在拖的', () => {
    const { controller, store, client, fire, drag, topRuler, guides } = mount();
    try {
      store.getState().setViewAids({ showGuides: false });
      drag(topRuler(300), client(300, 300));
      expect(guides()).toHaveLength(1);
      expect(store.getState().viewAids.showGuides).toBe(true);
      fire('pointerdown', topRuler(300));
      fire('pointermove', client(300, 600));
      controller.escape();
      fire('pointerup', client(300, 600));
      expect(guides()).toHaveLength(1);
    } finally {
      controller.dispose();
    }
  });
});

describe('选择工具拖参考线', () => {
  it('挪到别处、挪到别的页，拖回标尺上删掉，拖到页外留在原处', () => {
    const { controller, store, client, fire, drag, topRuler, guides, overlay } = mount();
    try {
      store.getState().addGuide('doc', 10, 'y', 300);
      fire('pointermove', client(50, 300));
      expect(overlay.style.cursor).toBe('row-resize');
      drag(client(50, 300), client(50, 500));
      expect(guides()[0]!.position).toBeCloseTo(500, 6);
      drag(client(50, 500), { clientX: client(700, 0).clientX, clientY: client(0, 500).clientY });
      expect(guides()[0]!.position).toBeCloseTo(500, 6);
      drag(client(50, 500), client(50, 200, 1));
      expect(guides()).toEqual([]);
      expect(guides(11)[0]!.position).toBeCloseTo(200, 6);
      drag(client(50, 200, 1), topRuler(50));
      expect(guides(11)).toEqual([]);
      // 挪参考线不动对象、不改选区
      expect(store.getState().documents['doc']!.selection).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('双击弹框；锁定、隐藏以后抓不住', () => {
    const { controller, store, client, fire, drag, guides } = mount();
    try {
      const id = store.getState().addGuide('doc', 10, 'y', 300)!;
      fire('dblclick', client(50, 300));
      expect(store.getState().guideDialog).toEqual({ documentId: 'doc', pageKey: 10, guideId: id });
      store.getState().setGuideDialog(null);
      for (const lock of [true, false]) {
        store.getState().setGuidesLocked(lock);
        store.getState().setViewAids({ showGuides: lock });
        fire('dblclick', client(50, 300));
        expect(store.getState().guideDialog).toBeNull();
        drag(client(50, 300), client(50, 500));
        expect(guides()[0]!.position).toBe(300);
      }
    } finally {
      controller.dispose();
    }
  });

  it('点在选区的控制点上先算控制点，别处的参考线照样能拖', () => {
    const { controller, store, client, drag, guides, object } = mount();
    try {
      store.getState().setSelection('doc', ['a']);
      store.getState().addGuide('doc', 10, 'y', 150);
      // 下边中点的控制点在参考线上：拖的是控制点
      drag(client(150, 150), client(150, 220));
      expect(object().height).toBeCloseTo(120, 6);
      expect(guides()[0]!.position).toBe(150);
      drag(client(400, 150), client(400, 420));
      expect(guides()[0]!.position).toBeCloseTo(420, 6);
    } finally {
      controller.dispose();
    }
  });

  it('参考线跟着页走：页面换了顺序，在新的位置照样抓得住', () => {
    const { controller, store, client, fire } = mount();
    try {
      const id = store.getState().addGuide('doc', 10, 'y', 300)!;
      const snapshot = store.getState().documents['doc']!.snapshot;
      const [first, second] = snapshot.pages;
      store.getState().updateSnapshot('doc', {
        ...snapshot,
        version: snapshot.version + 1,
        pages: [
          { ...second!, index: 0 },
          { ...first!, index: 1 },
        ],
      });
      fire('dblclick', client(50, 300, 1));
      expect(store.getState().guideDialog).toEqual({ documentId: 'doc', pageKey: 10, guideId: id });
    } finally {
      controller.dispose();
    }
  });
});

describe('长度单位', () => {
  it('偏好设置换成 pt：标尺按 pt 画，拖参考线时光标旁写 pt', () => {
    const { controller, store, client, fire, topRuler, scale, scene } = mount();
    try {
      store.getState().setSettings({ ...DEFAULT_SETTINGS, unit: 'pt' });
      fire('pointerdown', topRuler(300));
      fire('pointermove', client(300, 300));
      const drawn = scene();
      expect(drawn.measure?.text).toBe('Y 300.0 pt');
      expect(drawn.pxPerUnit).toBeCloseTo(scale(), 9);
      fire('pointerup', client(300, 300));
    } finally {
      controller.dispose();
    }
  });
});

describe('长度单位', () => {
  it('偏好设置换成 pt：标尺按 pt 画，拖参考线时光标旁写 pt', () => {
    const { controller, store, client, fire, topRuler, scale, scene } = mount();
    try {
      store.getState().setSettings({ ...DEFAULT_SETTINGS, unit: 'pt' });
      fire('pointerdown', topRuler(300));
      fire('pointermove', client(300, 300));
      const drawn = scene();
      expect(drawn.measure?.text).toBe('Y 300.0 pt');
      expect(drawn.pxPerUnit).toBeCloseTo(scale(), 9);
      fire('pointerup', client(300, 300));
    } finally {
      controller.dispose();
    }
  });
});

describe('拖对象时的吸附', () => {
  it('吸到参考线上，画对齐线、标 ΔX ΔY；按住 Ctrl 不吸', () => {
    const { controller, store, client, fire, object, scale, scene } = mount();
    try {
      store.getState().addGuide('doc', 10, 'x', 400);
      const near = 4 / scale();
      const from = client(150, 125);
      const to = client(450 + near, 125);
      fire('pointerdown', from);
      fire('pointermove', to);
      const drawn = scene();
      expect(drawn.guides).toHaveLength(1);
      expect(drawn.snapLines?.length).toBeGreaterThan(0);
      expect(drawn.measure?.text).toBe(
        format(t.measure.move, { x: '105.83', y: '0.00', unit: 'mm' }),
      );
      fire('pointerup', to);
      expect(object().x).toBeCloseTo(400, 9);
      expect(scene().snapLines).toEqual([]);
      expect(scene().measure).toBeNull();

      fire('pointerdown', client(450, 125));
      fire('pointermove', client(450 - near, 125), { ctrlKey: true });
      fire('pointerup', client(450 - near, 125), { ctrlKey: true });
      expect(object().x).toBeCloseTo(400 - near, 6);
    } finally {
      controller.dispose();
    }
  });

  it('网格：显示时画出来、能吸；关掉“吸附”后不吸', () => {
    const { controller, store, client, drag, object, scale, scene } = mount();
    try {
      expect(scene().grid).toEqual([]);
      store.getState().setViewAids({ showGrid: true, grid: { spacing: 100, subdivisions: 1 } });
      const grid = scene().grid!;
      expect(grid[0]!.x.every((line) => line.major)).toBe(true);
      // 100 mm = 283.46 pt 一条：把左边拖到第 1 条附近（离页面中线 300 有 16.5 pt，吸不上中线）
      const line = (100 * 72) / 25.4;
      const off = 3 / scale();
      drag(client(150, 125), client(150 + line - 100 - off, 125));
      expect(object().x).toBeCloseTo(line, 9);
      // 关掉“吸附”：挪到页面中线右边一点点，停在那里
      store.getState().setViewAids({ snap: false });
      drag(client(line + 50, 125), client(350 + off, 125));
      expect(object().x).toBeCloseTo(300 + off, 6);
    } finally {
      controller.dispose();
    }
  });
});
