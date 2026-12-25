// @vitest-environment jsdom
// 编号检查的虚线框和悬停说明、看得见的页、“解散组件”的命令。
import type { WrongNumber } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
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

/** 一页 600×800 pt，上面有一个条码组件（`extra` 是另外放的对象），查出一个箱号。 */
function mount(extra: readonly PageObject[] = []) {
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
    pages: [{ index: 0, width: 600, height: 800, objects: [barcode, ...extra] }],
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

describe('选框角上的对象记号', () => {
  /** 被别的软件改过、又是更新版本做的组件（两样都有），和一个没事的框。 */
  const marked = (id: string): PageObject => {
    const object = mockComponentObject(id, 'code128', COMPONENT_DEFAULTS.code128, {
      x: 100,
      y: 450,
    });
    return { ...object, component: { ...object.component!, modified: true, tooNew: true } };
  };
  const plain: PageObject = {
    id: 'r1',
    type: 'path',
    name: '框',
    bbox: { x: 300, y: 500, width: 50, height: 40 },
  };

  it('选中的对象有问题时在右上角外侧画最重的那一个，停在上面说全部', () => {
    const { store, controller, overlay, scene, move } = mount([marked('m'), plain]);
    try {
      expect(scene().marks).toEqual([]);
      store.getState().setSelection('doc', ['m', 'r1']);
      const [mark, ...rest] = scene().marks!;
      expect(rest).toEqual([]);
      expect(mark!.kind).toBe('tooNew');
      const view = controller.view;
      const pageRect = controller.pageLayout.pageRect(0);
      const scale = cssPxPerPt(view.zoom);
      const box = marked('m').bbox;
      expect(mark!.center.x).toBeCloseTo((pageRect.x + box.x + box.width - view.x) * scale + 12);
      expect(mark!.center.y).toBeCloseTo((pageRect.y + box.y - view.y) * scale - 12);
      move(box.x + box.width + 12 / scale, box.y - 12 / scale);
      expect(overlay.title).toBe(`${t.layers.tooNew}；${t.layers.modified}`);
      move(box.x + 5, box.y + 5);
      expect(overlay.title).toBe('');
    } finally {
      controller.dispose();
    }
  });

  it('藏起来的不画；选中超过 200 个不画', () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ ...marked(`m${i}`) }));
    const { store, controller, scene } = mount(many);
    try {
      store.getState().setSelection('doc', ['m0', 'm1']);
      expect(scene().marks).toHaveLength(2);
      store.getState().setHidden('doc', ['m1'], true);
      store.getState().setSelection('doc', ['m0', 'm1']);
      expect(scene().marks).toHaveLength(1);
      store.getState().setHidden('doc', ['m1'], false);
      store.getState().setSelection(
        'doc',
        many.map((each) => each.id),
      );
      expect(scene().marks).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('拖着的时候不画', () => {
    const { store, controller, overlay, scene } = mount([marked('m')]);
    try {
      store.getState().setTool('select');
      store.getState().setSelection('doc', ['m']);
      const view = controller.view;
      const pageRect = controller.pageLayout.pageRect(0);
      const scale = cssPxPerPt(view.zoom);
      const box = marked('m').bbox;
      const fire = (type: string, dx: number) =>
        overlay.dispatchEvent(
          new MouseEvent(type, {
            clientX: (pageRect.x + box.x + 5 - view.x) * scale + 20 + dx,
            clientY: (pageRect.y + box.y + 5 - view.y) * scale + 20,
            bubbles: true,
          }),
        );
      fire('pointerdown', 0);
      fire('pointermove', 40);
      expect(scene().marks).toEqual([]);
      fire('pointerup', 40);
    } finally {
      controller.dispose();
    }
  });
});
