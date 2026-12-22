// @vitest-environment jsdom
// 吸管在画布上：吸到的颜色用到选区或形状工具上，按住 Alt 用到另一样，后点的盖过先点的，模拟文档取对象的填充色。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppColor, PaintRole, PickedColorInfo } from '../document/colors';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';

const CYAN: AppColor = {
  hex: '#00ffff',
  original: { color: { space: 'cmyk', components: [1, 0, 0, 0] } },
};

const objects: PageObject[] = [
  {
    id: 'r',
    type: 'path',
    name: '方块',
    bbox: { x: 50, y: 50, width: 100, height: 100 },
    appearance: { kind: 'rect', fill: '#ff0000' },
  },
  { id: 'i', type: 'image', name: '图片', bbox: { x: 200, y: 50, width: 100, height: 100 } },
];

interface Pick {
  readonly page: number;
  readonly at: { x: number; y: number };
  readonly scale: number;
  readonly resolve: (color: AppColor) => void;
  readonly reject: (error: unknown) => void;
}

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
    pages: [{ index: 0, width: 600, height: 800, objects }],
  });
  const picks: Pick[] = [];
  const paints: { ids: readonly string[]; role: PaintRole; color: AppColor }[] = [];
  const editor = {
    pickColor: (page: number, at: { x: number; y: number }, scale: number) =>
      new Promise<PickedColorInfo>((resolve, reject) => {
        picks.push({
          page,
          at,
          scale,
          resolve: (color) => resolve({ color, source: 'fill' }),
          reject,
        });
      }),
    setPaint: (
      ids: readonly string[],
      role: PaintRole,
      color: AppColor,
      feedback?: EditFeedback,
    ) => {
      paints.push({ ids, role, color });
      feedback?.done?.();
    },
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
  const click = (x: number, y: number, init: MouseEventInit = {}) => {
    const view = controller.view;
    const pageRect = controller.pageLayout.pageRect(0);
    const scale = cssPxPerPt(view.zoom);
    const at = {
      clientX: (pageRect.x + x - view.x) * scale + 20,
      clientY: (pageRect.y + y - view.y) * scale + 20,
    };
    for (const type of ['pointerdown', 'pointerup']) {
      overlay.dispatchEvent(new MouseEvent(type, { ...at, button: 0, bubbles: true, ...init }));
    }
  };
  store.getState().setTool('eyedropper');
  const status = () => store.getState().statusMessage?.text;
  return { controller, store, picks, paints, click, status };
}

/** 吸色的结果回来、用上。 */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('画布上的吸管', () => {
  it('吸到的颜色用到选区上现在改的那一样，Alt 用到另一样；工具不换、选区不变', async () => {
    const { controller, store, picks, paints, click, status } = mount();
    try {
      store.getState().setSelection('doc', ['r']);
      click(100, 100);
      expect(picks).toHaveLength(1);
      expect(picks[0]!.page).toBe(0);
      expect(picks[0]!.at.x).toBeCloseTo(100, 6);
      expect(picks[0]!.at.y).toBeCloseTo(100, 6);
      expect(picks[0]!.scale).toBeCloseTo(cssPxPerPt(controller.view.zoom), 6);
      picks[0]!.resolve(CYAN);
      await settle();
      expect(paints).toEqual([{ ids: ['r'], role: 'fill', color: CYAN }]);
      expect(status()).toBe(
        format(t.colors.picked, { color: ' CMYK 100/0/0/0', role: t.properties.fill }),
      );
      expect(store.getState().lastPicked).toEqual(CYAN);

      click(100, 100, { altKey: true });
      picks[1]!.resolve(CYAN);
      await settle();
      expect(paints[1]!.role).toBe('stroke');
      expect(store.getState().activeTool).toBe('eyedropper');
      expect(store.getState().documents.doc!.selection).toEqual(['r']);
      expect(controller.handleModifiers(new KeyboardEvent('keydown', { key: 'Alt' }))).toBe(true);
    } finally {
      controller.dispose();
    }
  });

  it('没有选中对象：成为形状工具下一次用的颜色；直线没有填充，用到描边', async () => {
    const { controller, store, picks, paints, click, status } = mount();
    try {
      click(400, 400);
      picks[0]!.resolve(CYAN);
      await settle();
      expect(paints).toEqual([]);
      expect(store.getState().shapeSettings).toMatchObject({
        fillColor: '#00ffff',
        fillNone: false,
        fillOriginal: CYAN.original,
      });
      expect(status()).toBe(
        format(t.colors.pickedForShape, { color: ' CMYK 100/0/0/0', role: t.properties.fill }),
      );
      store.getState().setShapeSettings({ shape: 'line' });
      click(400, 400);
      picks[1]!.resolve({ hex: '#123456' });
      await settle();
      expect(store.getState().shapeSettings.strokeColor).toBe('#123456');
    } finally {
      controller.dispose();
    }
  });

  it('选区里有改不了颜色的：不下命令，状态栏说原因', async () => {
    const { controller, store, picks, paints, click, status } = mount();
    try {
      store.getState().setSelection('doc', ['r', 'i']);
      click(100, 100);
      picks[0]!.resolve({ hex: '#123456' });
      await settle();
      expect(paints).toEqual([]);
      expect(status()).toBe(
        format(t.colors.pickedRefused, { color: ' #123456', reason: t.colors.refused.image }),
      );
    } finally {
      controller.dispose();
    }
  });

  it('回来得晚的让后点的盖过；引擎问不出时状态栏说一声', async () => {
    const { controller, store, picks, click, status } = mount();
    try {
      click(400, 400);
      click(401, 401);
      picks[1]!.resolve({ hex: '#222222' });
      picks[0]!.resolve({ hex: '#111111' });
      await settle();
      expect(store.getState().shapeSettings.fillColor).toBe('#222222');
      click(400, 400);
      picks[2]!.reject(new Error('引擎正在重启'));
      await settle();
      expect(status()).toBe(format(t.colors.pickFailed, { reason: '引擎正在重启' }));
    } finally {
      controller.dispose();
    }
  });

  it('模拟文档：取点上对象的填充色；点空白处什么也不做', () => {
    const { controller, store, click } = mount({ editable: false });
    try {
      click(400, 400);
      expect(store.getState().lastPicked).toBeNull();
      click(100, 100);
      expect(store.getState().lastPicked).toEqual({ hex: '#ff0000' });
      expect(store.getState().shapeSettings.fillColor).toBe('#ff0000');
    } finally {
      controller.dispose();
    }
  });
});
