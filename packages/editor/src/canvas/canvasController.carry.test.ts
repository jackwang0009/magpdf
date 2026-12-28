// @vitest-environment jsdom
// 组件面板拿着的东西在画布上：预览画在哪就放在哪、吸附、推进页里、滚动缩放后重算、点了再放的预览、图片类选图。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import { mmToPt } from '../geometry';
import type { Point } from '../geometry';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import type { CarriedThing, ImageDropTarget } from './canvasController';
import type { ComponentPreviews, PreviewGraphic } from './componentPreviews';
import { GlTileRenderer } from './glRenderer';

/** code128 的预览：框比放下的点往左、往上各多一点（引擎的框就是这样）。 */
const graphic: PreviewGraphic = { left: -2, top: -1, width: 100, height: 40, image: null };
const previews: ComponentPreviews = { load: () => Promise.resolve(graphic) };

const code128 = (): CarriedThing => ({
  type: 'component',
  kind: 'code128',
  graphic,
  loading: Promise.resolve(graphic),
});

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
    pages: [{ index: 0, width: 600, height: 800, objects: [] }],
  });
  const editor = {
    placeComponent: vi.fn(),
    placeImage: vi.fn(),
    insertShape: vi.fn(),
    transformObjects: vi.fn(),
    readText: () => Promise.resolve(null),
  };
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    editor: editor as unknown as DocumentEditor,
    previews,
  });
  const overlay = container.querySelector<HTMLCanvasElement>('.mg-canvas-overlay')!;
  /** 页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const client = (x: number, y: number): Point => {
    const view = controller.view;
    const pageRect = controller.pageLayout.pageRect(0);
    const scale = cssPxPerPt(view.zoom);
    return {
      x: (pageRect.x + x - view.x) * scale + 20,
      y: (pageRect.y + y - view.y) * scale + 20,
    };
  };
  const pointer = (type: string, x: number, y: number, init: MouseEventInit = {}) => {
    const at = client(x, y);
    overlay.dispatchEvent(
      new MouseEvent(type, { clientX: at.x, clientY: at.y, button: 0, bubbles: true, ...init }),
    );
  };
  /** 拖着经过这一点：返回画布怎么说 */
  const move = (x: number, y: number, noSnap = true, thing = code128()) =>
    controller.carryMove(thing, client(x, y), noSnap);
  const drop = (x: number, y: number, noSnap = true, thing = code128()) =>
    controller.carryDrop(thing, client(x, y), noSnap);
  /** 最后一次放组件给的左上角 */
  const placedAt = () => editor.placeComponent.mock.calls.at(-1)![2] as Point;
  return { controller, store, editor, container, client, pointer, move, drop, placedAt };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function expectRect(
  actual: { x: number; y: number; width: number; height: number } | undefined,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  expect(actual).toBeDefined();
  expect(actual!.x).toBeCloseTo(x, 6);
  expect(actual!.y).toBeCloseTo(y, 6);
  expect(actual!.width).toBeCloseTo(width, 6);
  expect(actual!.height).toBeCloseTo(height, 6);
}

describe('拖着组件经过画布', () => {
  it('预览框的正中在指针上，松手就放在预览画着的地方', () => {
    const { controller, move, drop, placedAt } = mount();
    try {
      expect(move(200, 300)).toBe('preview');
      expectRect(controller.carriedPreview?.rect, 150, 280, 100, 40);
      expect(drop(200, 300)).toBe('placed');
      expect(placedAt().x).toBeCloseTo(152, 6);
      expect(placedAt().y).toBeCloseTo(281, 6);
      // 松手以后不再画跟手的预览
      expect(controller.carriedPreview).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('靠着页边：整个推进页里（按着 Ctrl 也推）', () => {
    const { controller, move, drop, placedAt } = mount();
    try {
      move(3, 799);
      expectRect(controller.carriedPreview?.rect, 0, 760, 100, 40);
      drop(3, 799);
      expect(placedAt().x).toBeCloseTo(2, 6);
      expect(placedAt().y).toBeCloseTo(761, 6);
    } finally {
      controller.dispose();
    }
  });

  it('整个框吸到页面中线上；按着 Ctrl 不吸', () => {
    const { controller, move } = mount();
    try {
      // 框的正中离页面竖中线 3 pt
      move(303, 100, false);
      expectRect(controller.carriedPreview?.rect, 250, 80, 100, 40);
      move(303, 100, true);
      expectRect(controller.carriedPreview?.rect, 253, 80, 100, 40);
    } finally {
      controller.dispose();
    }
  });

  it('指针没动、视图动了（滚轮、缩放）：预览按新的视图算', () => {
    const { controller, client, move } = mount();
    try {
      const at = client(200, 300);
      move(200, 300);
      const view = controller.view;
      controller.setView({ ...view, zoom: view.zoom * 2 });
      const rect = controller.carriedPreview?.rect;
      const scale = cssPxPerPt(controller.view.zoom);
      const pageRect = controller.pageLayout.pageRect(0);
      const x = (at.x - 20) / scale + controller.view.x - pageRect.x;
      expect(rect!.x).toBeCloseTo(x - 50, 6);
    } finally {
      controller.dispose();
    }
  });

  it('页面外面：仍用小牌，松手什么也不放；标尺上也算页面外', () => {
    const { controller, editor, move, drop } = mount();
    try {
      expect(move(-40, 300)).toBe('card');
      expect(controller.carriedPreview).toBeNull();
      expect(drop(-40, 300)).toBe('outside');
      expect(controller.carryDrop(code128(), { x: 300, y: 5 }, true)).toBe('outside');
      expect(editor.placeComponent).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('预览还没回来：仍用小牌；回来以后按中间放', async () => {
    const { controller, editor, placedAt, client } = mount();
    let answer: (value: PreviewGraphic) => void = () => undefined;
    const loading = new Promise<PreviewGraphic>((resolve) => (answer = resolve));
    const waiting: CarriedThing = { type: 'component', kind: 'code128', graphic: null, loading };
    try {
      expect(controller.carryMove(waiting, client(200, 300), true)).toBe('card');
      expect(controller.carryDrop(waiting, client(200, 300), true)).toBe('placed');
      expect(editor.placeComponent).not.toHaveBeenCalled();
      answer(graphic);
      await vi.waitFor(() => expect(editor.placeComponent).toHaveBeenCalled());
      expect(placedAt().x).toBeCloseTo(152, 6);
    } finally {
      controller.dispose();
    }
  });

  it('预览一秒还没回来：左上角放在松手的点上', async () => {
    vi.useFakeTimers();
    const { controller, editor, placedAt, client } = mount();
    const loading = new Promise<PreviewGraphic>(() => undefined);
    try {
      controller.carryDrop(
        { type: 'component', kind: 'code128', graphic: null, loading },
        client(200, 300),
        true,
      );
      await vi.advanceTimersByTimeAsync(999);
      expect(editor.placeComponent).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(editor.placeComponent).toHaveBeenCalledTimes(1);
      expect(placedAt().x).toBeCloseTo(200, 6);
      expect(placedAt().y).toBeCloseTo(300, 6);
    } finally {
      vi.useRealTimers();
      controller.dispose();
    }
  });
});

describe('点了组件再点页面', () => {
  it('预览的左上角按放下的点摆，点下去就放在那里', async () => {
    const { controller, store, pointer, placedAt } = mount();
    try {
      store.getState().setPlacing('code128');
      await vi.waitFor(() => {
        pointer('pointermove', 200, 300, { ctrlKey: true });
        expect(controller.carriedPreview).not.toBeNull();
      });
      expectRect(controller.carriedPreview?.rect, 198, 299, 100, 40);
      pointer('pointerdown', 200, 300, { ctrlKey: true });
      expect(placedAt().x).toBeCloseTo(200, 6);
      expect(placedAt().y).toBeCloseTo(300, 6);
      expect(store.getState().placing).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('知道大小时整个框吸', async () => {
    const { controller, store, pointer, placedAt } = mount();
    try {
      store.getState().setPlacing('code128');
      await vi.waitFor(() => {
        pointer('pointermove', 501, 300);
        expect(controller.carriedPreview).not.toBeNull();
      });
      // 放下的点 501 离哪都远，框的右边 599 离页面右边 1 pt：整个框吸过去
      expectRect(controller.carriedPreview?.rect, 500, 299, 100, 40);
      pointer('pointerdown', 501, 300);
      expect(placedAt().x).toBeCloseTo(502, 6);
    } finally {
      controller.dispose();
    }
  });
});

describe('点了再放靠着页边', () => {
  it('不推进页里（和原来一样）', async () => {
    const { controller, store, pointer } = mount();
    try {
      store.getState().setPlacing('code128');
      await vi.waitFor(() => {
        pointer('pointermove', 590, 790, { ctrlKey: true });
        expect(controller.carriedPreview).not.toBeNull();
      });
      expectRect(controller.carriedPreview?.rect, 588, 789, 100, 40);
    } finally {
      controller.dispose();
    }
  });
});

/** 只有文件头的 300×300 PNG。 */
function sealPng(): File {
  const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
  bytes.push(0x49, 0x48, 0x44, 0x52, 0, 0, 1, 44, 0, 0, 1, 44, 8, 6, 0, 0, 0);
  return new File([Uint8Array.from(bytes)], '章.png', { type: 'image/png' });
}

describe('拖图片、印章、签名', () => {
  const seal: CarriedThing = { type: 'image', kind: 'seal' };

  it('拖着是虚线框；松手才选图，选好以松手的点为中心放下', async () => {
    const { controller, editor, client, move } = mount();
    try {
      expect(move(200, 300, true, seal)).toBe('preview');
      expectRect(
        controller.carriedPreview?.rect,
        200 - mmToPt(20),
        300 - mmToPt(20),
        mmToPt(40),
        mmToPt(40),
      );
      const pick = vi.fn<(target: ImageDropTarget) => void>();
      expect(controller.carryDrop(seal, client(200, 300), true, pick)).toBe('placed');
      expect(pick).toHaveBeenCalledTimes(1);
      const target = pick.mock.calls[0]![0];
      expect(target).toMatchObject({ documentId: 'doc', kind: 'seal', page: 0 });
      expect(target.center.x).toBeCloseTo(200, 6);
      expect(editor.placeImage).not.toHaveBeenCalled();

      await controller.placeCarriedImage(target, sealPng());
      expect(editor.placeImage).toHaveBeenCalledTimes(1);
      const [page, , at, kind] = editor.placeImage.mock.calls[0]!;
      expect([page, kind]).toEqual([0, 'seal']);
      expect((at as Point).x).toBeCloseTo(200 - mmToPt(20), 6);
      expect((at as Point).y).toBeCloseTo(300 - mmToPt(20), 6);
    } finally {
      controller.dispose();
    }
  });

  it('选图时换了文档：不放了', async () => {
    const { controller, store, editor, client } = mount();
    try {
      const pick = vi.fn<(target: ImageDropTarget) => void>();
      controller.carryDrop(seal, client(200, 300), true, pick);
      store.getState().openDocument({
        id: 'other',
        name: '别的.pdf',
        dirty: false,
        version: 0,
        pages: [{ index: 0, width: 600, height: 800, objects: [] }],
      });
      await controller.placeCarriedImage(pick.mock.calls[0]![0], sealPng());
      expect(editor.placeImage).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('拖得久了浏览器不让直接弹选图框：松手处放“选择图片…”按钮，点它再弹；Esc 收掉', () => {
    const { controller, container, client, store } = mount();
    Object.defineProperty(navigator, 'userActivation', {
      value: { isActive: false },
      configurable: true,
    });
    const button = () => container.querySelector<HTMLButtonElement>('.mg-canvas-pick');
    try {
      const open = vi.fn();
      let target: ImageDropTarget | null = null;
      controller.carryDrop(seal, client(200, 300), true, (to) => (target = to));
      controller.pickImageAt(target!, open);
      expect(open).not.toHaveBeenCalled();
      expect(button()?.textContent).toBe(t.components.chooseImage);
      expect(store.getState().statusMessage?.text).toBe(t.components.chooseImageHint);
      button()!.click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(button()).toBeNull();

      controller.pickImageAt(target!, open);
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
      document.body.dispatchEvent(escape);
      expect(button()).toBeNull();
      expect(open).toHaveBeenCalledTimes(1);

      controller.pickImageAt(target!, open);
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      expect(button()).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'userActivation');
      controller.dispose();
    }
  });
});
