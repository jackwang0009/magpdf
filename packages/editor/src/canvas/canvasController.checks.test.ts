// @vitest-environment jsdom
// 编号检查的虚线框和悬停说明、看得见的页、“解散组件”的命令。
import type { WrongNumber } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import type { DocumentEditor } from '../document/documentEditor';
import { createEditorStore } from '../store/editorStore';
import { numberStamp } from '../store/numberCheck';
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const wrong: WrongNumber = {
  kind: 'container',
  text: 'CSQU3054380',
  corrected: 'CSQU3054383',
  // 斜着的字：框是斜的
  quad: [
    [100, 100],
    [200, 140],
    [194, 155],
    [94, 115],
  ],
};

/** 一页 600×800 pt，上面有一个条码组件，查出一个箱号。 */
function mount() {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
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
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as unknown as RenderingContext,
  );
  const store = createEditorStore();
  const barcode = mockComponentObject('b1', 'code128', COMPONENT_DEFAULTS.code128, {
    x: 100,
    y: 300,
  });
  store.getState().openDocument({
    id: 'doc',
    name: '订舱单.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [barcode] }],
  });
  const dissolved: (readonly string[])[] = [];
  const editor: DocumentEditor = {
    transformObjects: () => undefined,
    deleteObjects: () => undefined,
    placeComponent: () => undefined,
    updateComponent: () => undefined,
    readText: () => Promise.resolve(null),
    setText: () => undefined,
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
    setFill: () => undefined,
    reorder: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    jumpHistory: () => undefined,
    dissolveComponents: (ids) => dissolved.push(ids),
  };
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    editor,
    provider: { renderTile: () => new Promise(() => undefined) },
  });
  const doc = () => store.getState().documents['doc']!;
  store.getState().setNumberPage('doc', 0, { stamp: numberStamp(doc(), 0), numbers: [wrong] });
  const overlay = container.querySelector<HTMLElement>('.mg-canvas-overlay')!;
  /** 页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const move = (x: number, y: number) => {
    const view = controller.view;
    const pageRect = controller.pageLayout.pageRect(0);
    const scale = cssPxPerPt(view.zoom);
    overlay.dispatchEvent(
      new MouseEvent('pointermove', {
        clientX: (pageRect.x + x - view.x) * scale + 20,
        clientY: (pageRect.y + y - view.y) * scale + 20,
        bubbles: true,
      }),
    );
  };
  /** 画一帧，返回交给叠加层的场景 */
  const scene = (): OverlayScene => {
    controller.invalidate();
    for (const frame of frames.splice(0)) frame(performance.now());
    return vi.mocked(drawOverlay).mock.lastCall![1];
  };
  return { store, controller, overlay, move, scene, dissolved };
}

describe('编号检查的虚线框', () => {
  it('框按页面坐标换到屏幕上、斜的画斜的；开关关掉就不画', () => {
    const { store, controller, scene } = mount();
    try {
      const view = controller.view;
      const pageRect = controller.pageLayout.pageRect(0);
      const scale = cssPxPerPt(view.zoom);
      const [quad] = scene().numberMarks!;
      expect(quad).toHaveLength(4);
      quad!.forEach((point, index) => {
        const [x, y] = wrong.quad[index]!;
        expect(point.x).toBeCloseTo((pageRect.x + x - view.x) * scale);
        expect(point.y).toBeCloseTo((pageRect.y + y - view.y) * scale);
      });
      store.getState().setViewAids({ markNumbers: false });
      expect(scene().numberMarks).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('缩放以后跟着走；页面改了、查的结果过时了就不画', () => {
    const { store, controller, scene } = mount();
    try {
      const width = () => {
        const [first, second] = scene().numberMarks![0]!;
        return second!.x - first!.x;
      };
      const before = width();
      controller.runCommand('view.zoomIn');
      expect(width()).toBeGreaterThan(before);
      store.getState().setHidden('doc', ['p0-9'], true);
      expect(scene().numberMarks).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('停在框上时说校验位应为几，挪开就没有了', () => {
    const { controller, overlay, move } = mount();
    try {
      move(150, 130);
      expect(overlay.title).toBe('箱号 CSQU3054380 的校验位应为 3。');
      // 斜框外接矩形里面、框外面
      move(190, 105);
      expect(overlay.title).toBe('');
    } finally {
      controller.dispose();
    }
  });

  it('看得见的页', () => {
    const { controller } = mount();
    try {
      expect(controller.visiblePageIndexes).toEqual([0]);
    } finally {
      controller.dispose();
    }
  });
});

describe('命令“解散组件”', () => {
  it('解散选中的组件；没选组件时什么也不做', () => {
    const { store, controller, dissolved } = mount();
    try {
      expect(controller.runCommand('object.dissolve')).toBe(true);
      expect(dissolved).toEqual([]);
      store.getState().setSelection('doc', ['b1']);
      controller.runCommand('object.dissolve');
      expect(dissolved).toEqual([['b1']]);
    } finally {
      controller.dispose();
    }
  });
});
