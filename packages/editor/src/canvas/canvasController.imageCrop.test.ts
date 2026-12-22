// @vitest-environment jsdom
// 裁过的图在画布上：选中、拖动、拖角缩放都照露出来的那一块（`bbox`），裁掉的部分点不到。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor, PageTransform } from '../document/documentEditor';
import { applyMatrix, transformRect } from '../document/pageSpace';
import type { PageObject } from '../document/types';
import { createEditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';

/** 原来 200×100 的图裁掉左边一半：露出来的是 (200, 100)–(300, 200)。 */
const cropped: PageObject = {
  id: 'p0-1',
  type: 'image',
  name: '照片.png',
  bbox: { x: 200, y: 100, width: 100, height: 100 },
  cropped: true,
};

function mount() {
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
    pages: [{ index: 0, width: 600, height: 800, objects: [cropped] }],
  });
  const edits: PageTransform[] = [];
  const editor = {
    transformObjects: (changes: readonly PageTransform[]) => edits.push(...changes),
    readText: () => Promise.resolve(null),
  } as unknown as DocumentEditor;
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const controller = new CanvasController({ store, documentId: 'doc', container, editor });
  store.getState().setTool('select');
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
  const pointer = (type: string, x: number, y: number) => {
    overlay.dispatchEvent(new MouseEvent(type, { ...client(x, y), button: 0, bubbles: true }));
  };
  const drag = (from: readonly [number, number], to: readonly [number, number]) => {
    pointer('pointerdown', ...from);
    pointer('pointermove', ...to);
    pointer('pointerup', ...to);
  };
  const selection = () => store.getState().documents.doc!.selection;
  return { controller, client, overlay, drag, selection, edits };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('画布上裁过的图', () => {
  it('点露出来的部分选中；点裁掉的那一半点不到', () => {
    const { controller, drag, selection } = mount();
    try {
      drag([150, 150], [150, 150]);
      expect(selection()).toEqual([]);
      drag([250, 150], [250, 150]);
      expect(selection()).toEqual(['p0-1']);
    } finally {
      controller.dispose();
    }
  });

  it('拖动：按露出来的那一块平移', () => {
    const { controller, drag, edits } = mount();
    try {
      drag([250, 150], [280, 190]);
      expect(edits).toHaveLength(1);
      const moved = transformRect(edits[0]!.matrix, cropped.bbox);
      // 页面坐标 y 向下，引擎矩阵按页面坐标给：露出来的框挪了 (30, 40)
      expect(moved.x).toBeCloseTo(230);
      expect(moved.y).toBeCloseTo(140);
      expect([moved.width, moved.height]).toEqual([100, 100]);
    } finally {
      controller.dispose();
    }
  });

  it('拖右下角缩放：露出来的框是缩放的基准', () => {
    const { controller, drag, edits } = mount();
    try {
      drag([250, 150], [250, 150]);
      drag([300, 200], [350, 250]);
      expect(edits).toHaveLength(1);
      const scaled = transformRect(edits[0]!.matrix, cropped.bbox);
      expect(scaled.x).toBeCloseTo(200);
      expect(scaled.y).toBeCloseTo(100);
      expect(scaled.width).toBeCloseTo(150);
      expect(scaled.height).toBeCloseTo(150);
    } finally {
      controller.dispose();
    }
  });

  it('在角外面拖动旋转：绕露出来那一块的中心转', () => {
    const { controller, client, overlay, drag, edits } = mount();
    try {
      drag([250, 150], [250, 150]);
      const center = client(250, 150);
      const corner = client(300, 200);
      const send = (type: string, clientX: number, clientY: number) => {
        overlay.dispatchEvent(
          new MouseEvent(type, { clientX, clientY, button: 0, shiftKey: true, bubbles: true }),
        );
      };
      // 右下角外面 10 px 的地方拖到左下角外面：顺时针转 90°
      const from = { x: corner.clientX + 10, y: corner.clientY + 10 };
      const to = {
        x: center.clientX - (from.y - center.clientY),
        y: center.clientY + (from.x - center.clientX),
      };
      send('pointerdown', from.x, from.y);
      send('pointermove', to.x, to.y);
      send('pointerup', to.x, to.y);
      expect(edits).toHaveLength(1);
      const middle = applyMatrix(edits[0]!.matrix, 250, 150);
      expect([middle.x, middle.y]).toEqual([expect.closeTo(250, 5), expect.closeTo(150, 5)]);
      const turned = applyMatrix(edits[0]!.matrix, 200, 100);
      expect([turned.x, turned.y]).toEqual([expect.closeTo(300, 5), expect.closeTo(100, 5)]);
    } finally {
      controller.dispose();
    }
  });
});
