// @vitest-environment jsdom
// 连添加内容都不行的页在画布上：画、放、拖、复制的每个入口都不开始，状态栏说引擎给的原因，光标是禁止的样子。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import type { CarriedThing } from './canvasController';
import { GlTileRenderer } from './glRenderer';

const REASON = '这一页的内容组借用页面的资源，改了会变样，暂时改不了';
/** 第 1 页上的动作说的那一句。 */
const BLOCKED = format(t.overlayOnly.onPages, { pages: '1', reason: REASON });

/** 只能查看的页上原有的一段字、以前加的一条线。 */
const original: PageObject = {
  id: 'p0-text',
  type: 'text',
  name: '原有文字',
  bbox: { x: 20, y: 20, width: 60, height: 20 },
};
const added: PageObject = {
  id: 'p0-added',
  type: 'path',
  name: '新加的框',
  bbox: { x: 100, y: 20, width: 40, height: 40 },
  added: true,
};
const backdrop: PageObject = {
  id: 'bg',
  type: 'image',
  name: '底图',
  bbox: { x: 0, y: 0, width: 200, height: 200 },
  locked: true,
  pickable: false,
  backdrop: true,
};
const field = mockComponentObject(
  'p0-field',
  'text',
  { ...COMPONENT_DEFAULTS.text, extra: { boxWidth: 80, boxHeight: 20 } },
  { x: 20, y: 150 },
);

function mount(objects: readonly PageObject[] = [original, added]) {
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
  const page = (index: number, patch: Partial<PageSnapshot> = {}): PageSnapshot => ({
    index,
    width: 200,
    height: 200,
    objects: [],
    ...patch,
  });
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [page(0, { objects, overlayOnly: { reason: REASON, readOnly: true } }), page(1)],
  });
  const editor = {
    insertShape: vi.fn(),
    placeComponent: vi.fn(),
    placeImage: vi.fn(),
    copyObjects: vi.fn(),
    duplicateObjects: vi.fn(),
    pasteObjects: vi.fn(),
    pasteImage: vi.fn(),
    transformObjects: vi.fn(),
    setTabOrder: vi.fn(),
    pageKey: () => 1,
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
  });
  const overlay = container.querySelector<HTMLCanvasElement>('.mg-canvas-overlay')!;
  /** 页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const client = (index: number, x: number, y: number) => {
    const view = controller.view;
    const pageRect = controller.pageLayout.pageRect(index);
    const scale = cssPxPerPt(view.zoom);
    return {
      clientX: (pageRect.x + x - view.x) * scale + 20,
      clientY: (pageRect.y + y - view.y) * scale + 20,
    };
  };
  const pointer = (
    type: string,
    index: number,
    x: number,
    y: number,
    init: MouseEventInit = {},
  ) => {
    overlay.dispatchEvent(
      new MouseEvent(type, { ...client(index, x, y), button: 0, bubbles: true, ...init }),
    );
  };
  const click = (index: number, x: number, y: number) => {
    pointer('pointerdown', index, x, y);
    pointer('pointerup', index, x, y);
  };
  /** 组件面板拿着矩形或者文本组件（见 `componentCarry`） */
  const thing = (kind: 'rect' | 'text'): CarriedThing => {
    if (kind === 'rect') return { type: 'shape', shape: 'rect' };
    const graphic = { left: 0, top: 0, width: 40, height: 20, image: null };
    return { type: 'component', kind, graphic, loading: Promise.resolve(graphic) };
  };
  const at = (index: number) => {
    const { clientX, clientY } = client(index, 50, 100);
    return { x: clientX, y: clientY };
  };
  /** 拿着它挪到这一页上 */
  const move = (kind: 'rect' | 'text', index: number) =>
    controller.carryMove(thing(kind), at(index), false);
  /** 在这一页上松手 */
  const drop = (kind: 'rect' | 'text', index: number) =>
    controller.carryDrop(thing(kind), at(index), false);
  const status = () => store.getState().statusMessage;
  const clear = () => store.getState().setStatusMessage(null);
  const cursor = () => overlay.style.cursor;
  return {
    controller,
    store,
    editor,
    container,
    pointer,
    click,
    move,
    drop,
    status,
    clear,
    cursor,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('连添加都不行的页上画、放、拖', () => {
  it('形状工具按下去不画，说原因，光标是禁止的样子；能加的页照常画', () => {
    const { controller, store, editor, pointer, status, cursor } = mount();
    try {
      store.getState().setTool('shape');
      pointer('pointermove', 0, 50, 100);
      expect(cursor()).toBe('not-allowed');
      pointer('pointerdown', 0, 50, 100);
      pointer('pointermove', 0, 120, 140);
      pointer('pointerup', 0, 120, 140);
      expect(editor.insertShape).not.toHaveBeenCalled();
      expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });

      pointer('pointermove', 1, 50, 100);
      expect(cursor()).toBe('crosshair');
      pointer('pointerdown', 1, 50, 100);
      pointer('pointermove', 1, 120, 140);
      pointer('pointerup', 1, 120, 140);
      expect(editor.insertShape).toHaveBeenCalledTimes(1);
      expect(editor.insertShape.mock.calls[0]![0]).toBe(1);
    } finally {
      controller.dispose();
    }
  });

  it('组件面板拖过来：不让放，松手也不加；能加的页照常', () => {
    const { controller, editor, move, drop, status, clear } = mount();
    try {
      expect(move('rect', 0)).toBe('blocked');
      expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });
      for (const kind of ['rect', 'text'] as const) {
        clear();
        expect(drop(kind, 0)).toBe('blocked');
        expect(status()?.text).toBe(BLOCKED);
      }
      expect(editor.insertShape).not.toHaveBeenCalled();
      expect(editor.placeComponent).not.toHaveBeenCalled();

      expect(move('rect', 1)).toBe('preview');
      expect(drop('rect', 1)).toBe('placed');
      expect(drop('text', 1)).toBe('placed');
      expect(editor.insertShape).toHaveBeenCalledTimes(1);
      expect(editor.placeComponent).toHaveBeenCalledTimes(1);
    } finally {
      controller.dispose();
    }
  });

  it('选好组件、图片再点页面：不放，放置状态留着，点能加的页才放下', () => {
    const { controller, store, editor, pointer, click, status, cursor } = mount();
    try {
      const file = new File(['x'], '章.png', { type: 'image/png' });
      for (const placing of ['code128', { documentId: 'doc', file, kind: 'seal' }] as const) {
        store.getState().setPlacing(placing);
        pointer('pointermove', 0, 50, 100);
        expect(cursor()).toBe('not-allowed');
        click(0, 50, 100);
        expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });
        expect(store.getState().placing).toEqual(placing);
        pointer('pointermove', 1, 50, 100);
        expect(cursor()).toBe('crosshair');
        click(1, 50, 100);
        expect(store.getState().placing).toBeNull();
      }
      expect(editor.placeComponent.mock.calls.map((call) => call[0])).toEqual([1]);
      expect(editor.placeImage.mock.calls.map((call) => call[0])).toEqual([1]);
    } finally {
      controller.dispose();
    }
  });

  it('文字工具：点空白处不开框，点原有的文字也不改，说原因', () => {
    const { controller, store, editor, container, pointer, click, status, cursor } = mount();
    try {
      store.getState().setTool('text');
      pointer('pointermove', 0, 50, 100);
      expect(cursor()).toBe('not-allowed');
      click(0, 50, 100);
      expect(status()?.text).toBe(BLOCKED);
      click(0, 40, 30);
      expect(status()?.text).toBe(REASON);
      expect(container.querySelector('.mg-canvas-text-edit')).toBeNull();
      expect(editor.placeComponent).not.toHaveBeenCalled();
      pointer('pointermove', 1, 50, 100);
      expect(cursor()).toBe('text');
    } finally {
      controller.dispose();
    }
  });

  it('正写着字这一页才查出连添加都不行：提交不发给引擎，框标红留着，说原因', () => {
    const { controller, store, editor, container, click, status } = mount();
    try {
      store.getState().setTool('text');
      click(1, 50, 100);
      const field = container.querySelector<HTMLTextAreaElement>('textarea.mg-canvas-text-edit')!;
      field.value = '收货人';
      const { snapshot } = store.getState().documents.doc!;
      const pages = snapshot.pages.map((page) =>
        page.index === 1
          ? { ...page, overlayOnly: { reason: REASON, readOnly: true as const } }
          : page,
      );
      store.getState().updateSnapshot('doc', { ...snapshot, pages });
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
      );
      expect(editor.placeComponent).not.toHaveBeenCalled();
      expect(status()).toMatchObject({
        text: format(t.overlayOnly.onPages, { pages: '2', reason: REASON }),
        tone: 'warning',
      });
      expect(field.isConnected).toBe(true);
      expect(field.getAttribute('aria-invalid')).toBe('true');
    } finally {
      controller.dispose();
    }
  });

  it('按住 Alt 拖着复制、“创建副本”、原有和新加的对象拖动都不做', () => {
    const { controller, store, editor, pointer, status, clear, cursor } = mount();
    try {
      for (const [id, x] of [
        ['p0-text', 40],
        ['p0-added', 120],
      ] as const) {
        store.getState().setSelection('doc', [id]);
        clear();
        pointer('pointerdown', 0, x, 30, { altKey: true });
        pointer('pointermove', 0, x, 90, { altKey: true });
        expect(cursor()).toBe('not-allowed');
        pointer('pointerup', 0, x, 90, { altKey: true });
        expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });
        // 不按 Alt 是移动：连添加都不行的页上新加的也挪不动
        pointer('pointerdown', 0, x, 30);
        pointer('pointermove', 0, x, 90);
        pointer('pointerup', 0, x, 90);
        clear();
        controller.runCommand('object.duplicate');
        expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });
      }
      expect(editor.duplicateObjects).not.toHaveBeenCalled();
      expect(editor.transformObjects).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('粘贴到这一页：引擎剪贴板里的、系统剪贴板里的图片都不粘', () => {
    const { controller, store, editor, status, clear } = mount();
    try {
      store.getState().setClipboard({
        token: 'token',
        count: 1,
        documentId: 'other',
        pageKey: 7,
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        pastes: 0,
      });
      const image = new File(['x'], 'a.png', { type: 'image/png' });
      for (const content of [
        { token: 'token', images: [] },
        { token: null, images: [image] },
      ]) {
        clear();
        controller.paste(content, 'auto', { page: 0, point: { x: 50, y: 50 } });
        expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });
      }
      expect(editor.pasteObjects).not.toHaveBeenCalled();
      expect(editor.pasteImage).not.toHaveBeenCalled();
      // 别的文档里复制的粘到能加的页上照常
      controller.paste({ token: 'token', images: [] }, 'auto', {
        page: 1,
        point: { x: 50, y: 50 },
      });
      expect(editor.pasteObjects).toHaveBeenCalledTimes(1);
    } finally {
      controller.dispose();
    }
  });

  it('填写顺序：点这一页上的格子不编号，说原因', () => {
    const { controller, store, editor, click, status } = mount([
      backdrop,
      { ...field, added: true },
    ]);
    try {
      controller.runCommand('view.tabOrder');
      click(0, 40, 160);
      expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });
      expect(editor.setTabOrder).not.toHaveBeenCalled();
      expect(store.getState().documents.doc!.tabOrder?.clicked).toEqual([]);
    } finally {
      controller.dispose();
    }
  });
});
