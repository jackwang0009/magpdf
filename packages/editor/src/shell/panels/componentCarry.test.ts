// @vitest-environment jsdom
// 从组件面板往页上拖（componentCarry）：挪过 4 px 才算拖、小牌和光标、每一种结束方式、图片类松手才选图。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasController } from '../../canvas/canvasController';
import type { ComponentPreviews, PreviewGraphic } from '../../canvas/componentPreviews';
import { GlTileRenderer } from '../../canvas/glRenderer';
import type { DocumentEditor } from '../../document/documentEditor';
import type { PageSnapshot } from '../../document/types';
import { format, t } from '../../i18n';
import { createEditorStore } from '../../store/editorStore';
import { cssPxPerPt } from '../../view/viewState';
import { pressCard } from './componentCarry';
import type { CarrySource } from './componentCarry';

const graphic: PreviewGraphic = { left: -2, top: -1, width: 100, height: 40, image: null };
/** 面板、窗口里别处的点：指针底下分别是卡片、别的东西。 */
const ON_CARD = { x: 1050, y: 100 };
const ELSEWHERE = { x: 950, y: 100 };
const OUTSIDE = { x: -30, y: 100 };

let cleanup: (() => void) | null = null;

beforeEach(() => {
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
});

afterEach(() => {
  // 还拖着的收掉
  window.dispatchEvent(new FocusEvent('blur'));
  cleanup?.();
  cleanup = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function mount(page: Partial<PageSnapshot> = {}) {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [], ...page }],
  });
  const editor = { placeComponent: vi.fn(), insertShape: vi.fn(), readText: vi.fn() };
  const load = vi.fn<ComponentPreviews['load']>(() => Promise.resolve(graphic));
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  const panel = document.createElement('div');
  panel.className = 'mg-components-panel';
  const card = document.createElement('button');
  card.innerHTML = '<svg class="mg-comp-preview"></svg><span>Code 128</span>';
  panel.append(card);
  document.body.append(container, panel);
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    editor: editor as unknown as DocumentEditor,
    previews: { load },
  });
  cleanup = () => controller.dispose();
  const overlay = container.querySelector<HTMLCanvasElement>('.mg-canvas-overlay')!;
  const elementAt = (x: number, y: number): Element | null => {
    if (x < 0 || y < 0) return null;
    if (x >= 1000) return card;
    return x >= 900 ? document.body : overlay;
  };
  document.elementFromPoint = elementAt;
  /** 页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const client = (x: number, y: number) => {
    const view = controller.view;
    const rect = controller.pageLayout.pageRect(0);
    const scale = cssPxPerPt(view.zoom);
    return { x: (rect.x + x - view.x) * scale + 20, y: (rect.y + y - view.y) * scale + 20 };
  };
  const press = (source?: CarrySource, pointerType: 'mouse' | 'touch' = 'mouse') =>
    pressCard(
      {
        button: 0,
        clientX: ON_CARD.x,
        clientY: ON_CARD.y,
        pointerId: 1,
        pointerType,
        currentTarget: card,
      },
      store,
      source ?? { type: 'component', kind: 'code128', previews: { load } },
    );
  const fire = (type: string, at: { x: number; y: number }, init: PointerEventInit = {}) => {
    const event = new PointerEvent(type, {
      pointerId: 1,
      clientX: at.x,
      clientY: at.y,
      button: type === 'pointerup' ? 0 : -1,
      buttons: type === 'pointerup' ? 0 : 1,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    (elementAt(at.x, at.y) ?? window).dispatchEvent(event);
    return event;
  };
  const move = (at: { x: number; y: number }, init?: PointerEventInit) =>
    fire('pointermove', at, init);
  const up = (at: { x: number; y: number }) => fire('pointerup', at);
  const key = (type: 'keydown' | 'keyup', name: string, init: KeyboardEventInit = {}) =>
    document.body.dispatchEvent(
      new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true, ...init }),
    );
  const tag = () => document.querySelector<HTMLElement>('.mg-carry-tag');
  const classes = () => document.documentElement.classList;
  const carrying = () => store.getState().carrying;
  const status = () => store.getState().statusMessage?.text;
  /** 一点不剩：类、小牌、拿着的种类、跟手的预览 */
  const expectClean = () => {
    expect(classes().contains('mg-carrying')).toBe(false);
    expect(classes().contains('mg-carrying-blocked')).toBe(false);
    expect(tag()).toBeNull();
    expect(carrying()).toBeNull();
    expect(controller.carriedPreview).toBeNull();
  };
  return {
    store,
    controller,
    editor,
    load,
    card,
    client,
    press,
    move,
    up,
    key,
    tag,
    classes,
    carrying,
    status,
    expectClean,
  };
}

/** 预览回来、后续处理做完。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('从组件面板往页上拖', () => {
  it('挪不过 4 px 就松开：还是点击，什么也不变', async () => {
    const { press, move, up, card, expectClean } = mount();
    const click = vi.fn();
    card.addEventListener('click', click);
    press();
    move({ x: ON_CARD.x + 4, y: ON_CARD.y });
    up({ x: ON_CARD.x + 4, y: ON_CARD.y });
    card.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(click).toHaveBeenCalledTimes(1);
    expectClean();
  });

  it('挪过 4 px 拖起来：整个窗口换抓手，跟着一张小牌；到页上换成画布上的预览', async () => {
    const { press, move, client, tag, classes, carrying, controller, load } = mount();
    press();
    expect(load).toHaveBeenCalledTimes(1);
    move({ x: ELSEWHERE.x, y: ELSEWHERE.y });
    expect(carrying()).toBe('code128');
    expect(classes().contains('mg-carrying')).toBe(true);
    expect(tag()!.hidden).toBe(false);
    expect(tag()!.textContent).toBe(t.components.items.code128);
    expect(tag()!.querySelector('svg')).not.toBeNull();
    expect(tag()!.style.transform).toContain(`translate(${ELSEWHERE.x}px, ${ELSEWHERE.y}px)`);

    await settle();
    move(client(200, 300));
    expect(tag()!.hidden).toBe(true);
    expect(controller.carriedPreview?.rect).toMatchObject({ width: 100, height: 40 });
    // 离开页面又换回小牌
    move(ELSEWHERE);
    expect(tag()!.hidden).toBe(false);
    expect(controller.carriedPreview).toBeNull();
    // 同一次拖动只要一次预览
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('在页上松手：放在那里，全部还原，紧跟着的鼠标点击不算', async () => {
    const { press, move, up, client, editor, card, expectClean, status } = mount();
    const click = vi.fn();
    card.addEventListener('click', click);
    press();
    await settle();
    move(client(200, 300));
    up(client(200, 300));
    expect(editor.placeComponent).toHaveBeenCalledTimes(1);
    const [page, kind, at] = editor.placeComponent.mock.calls[0]!;
    expect([page, kind]).toEqual([0, 'code128']);
    expect(at.x).toBeCloseTo(152, 6);
    expectClean();
    expect(status()).toBeUndefined();
    card.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(click).not.toHaveBeenCalled();
    await settle();
    card.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('在页面外、窗口外松手：不放，状态栏说要拖到页面上', () => {
    const { press, move, up, editor, client, status, expectClean, store } = mount();
    for (const at of [ELSEWHERE, OUTSIDE, client(-40, 300)]) {
      store.getState().setStatusMessage(null);
      press();
      move(at);
      up(at);
      expect(status()).toBe(t.components.notDropped);
      expectClean();
    }
    expect(editor.placeComponent).not.toHaveBeenCalled();
  });

  it('分了栏：拖到另一份文档的画布上，预览跟过去，放在那一份里', async () => {
    const { store, controller, editor, press, move, up, client, tag, expectClean } = mount();
    store.getState().openDocument({
      id: 'other',
      name: '另一份.pdf',
      dirty: false,
      version: 0,
      pages: [{ index: 0, width: 600, height: 800, objects: [] }],
    });
    store.getState().activateDocument('doc');
    const container = document.createElement('div');
    container.getBoundingClientRect = () => new DOMRect(0, 1000, 800, 600);
    document.body.append(container);
    const second = { placeComponent: vi.fn() };
    const other = new CanvasController({
      store,
      documentId: 'other',
      container,
      editor: second as unknown as DocumentEditor,
    });
    const overlay = container.querySelector<HTMLCanvasElement>('.mg-canvas-overlay')!;
    overlay.getBoundingClientRect = () => new DOMRect(0, 1000, 800, 600);
    const base = document.elementFromPoint.bind(document);
    document.elementFromPoint = (x, y) => (y >= 1000 ? overlay : base(x, y));
    const view = other.view;
    const paper = other.pageLayout.pageRect(0);
    const scale = cssPxPerPt(view.zoom);
    const there = {
      x: (paper.x + 200 - view.x) * scale + 20,
      y: (paper.y + 300 - view.y) * scale + 20 + 1000,
    };

    press();
    await settle();
    move(client(200, 300));
    expect(controller.carriedPreview).not.toBeNull();
    move(there);
    expect(controller.carriedPreview).toBeNull();
    expect(other.carriedPreview).not.toBeNull();
    expect(tag()!.hidden).toBe(true);
    up(there);
    expect(second.placeComponent).toHaveBeenCalledTimes(1);
    expect(editor.placeComponent).not.toHaveBeenCalled();
    expect(store.getState().activeDocumentId).toBe('other');
    expect(other.carriedPreview).toBeNull();
    expectClean();
    other.dispose();
  });

  it('放回组件面板上：不拖了，什么也不说', () => {
    const { press, move, up, editor, status, expectClean } = mount();
    press();
    move(ELSEWHERE);
    move(ON_CARD);
    up(ON_CARD);
    expect(status()).toBeUndefined();
    expect(editor.placeComponent).not.toHaveBeenCalled();
    expectClean();
  });

  it('连添加都不行的页上：禁止的光标、状态栏说原因，松手不放', async () => {
    const reason = '改了会变样';
    const { press, move, up, client, classes, status, editor, expectClean } = mount({
      overlayOnly: { reason, readOnly: true },
    });
    press();
    await settle();
    move(client(200, 300));
    expect(classes().contains('mg-carrying-blocked')).toBe(true);
    expect(status()).toBe(format(t.overlayOnly.onPages, { pages: '1', reason }));
    // 挪开以后这句话收掉，再回来又说
    move(ELSEWHERE);
    expect(classes().contains('mg-carrying-blocked')).toBe(false);
    expect(status()).toBeUndefined();
    move(client(200, 300));
    expect(status()).toBe(format(t.overlayOnly.onPages, { pages: '1', reason }));
    // 松在这一页上：什么也没放，原因留着
    up(client(200, 300));
    expect(status()).toBe(format(t.overlayOnly.onPages, { pages: '1', reason }));
    expect(editor.placeComponent).not.toHaveBeenCalled();
    expectClean();
  });

  it.each([
    ['按 Esc', (m: ReturnType<typeof mount>) => m.key('keydown', 'Escape')],
    ['按下右键', (m: ReturnType<typeof mount>) => m.move(ELSEWHERE, { buttons: 3, button: 2 })],
    [
      '右键菜单',
      () =>
        document.body.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        ),
    ],
    ['窗口失去焦点', () => window.dispatchEvent(new FocusEvent('blur'))],
    [
      '指针被系统拿走',
      () => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 })),
    ],
    ['左键松开了却没收到', (m: ReturnType<typeof mount>) => m.move(ELSEWHERE, { buttons: 0 })],
    ['关掉文档', (m: ReturnType<typeof mount>) => m.store.getState().closeDocument('doc')],
    [
      '换到别的文档',
      (m: ReturnType<typeof mount>) =>
        m.store.getState().openDocument({
          id: 'other',
          name: '别的.pdf',
          dirty: false,
          version: 0,
          pages: [{ index: 0, width: 600, height: 800, objects: [] }],
        }),
    ],
  ])('拖着时%s：全部收掉，之后松手也不放', async (_name, stop) => {
    const m = mount();
    const escaped = vi.fn();
    window.addEventListener('keydown', escaped);
    try {
      m.press();
      await settle();
      m.move(m.client(200, 300));
      stop(m);
      m.expectClean();
      m.up(ELSEWHERE);
      m.expectClean();
      expect(m.editor.placeComponent).not.toHaveBeenCalled();
      expect(m.status()).toBeUndefined();
      expect(escaped).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', escaped);
    }
  });

  it('按下、放开 Ctrl 立刻不吸、又吸', async () => {
    const { press, move, client, key, controller } = mount();
    press();
    await settle();
    // 框的正中离页面竖中线 3 pt
    move(client(303, 100));
    expect(controller.carriedPreview?.rect.x).toBeCloseTo(250, 6);
    key('keydown', 'Control', { ctrlKey: true });
    expect(controller.carriedPreview?.rect.x).toBeCloseTo(253, 6);
    key('keyup', 'Control');
    expect(controller.carriedPreview?.rect.x).toBeCloseTo(250, 6);
  });

  it('指针没动、视图动了（缩到页面挪出指针底下）：换回小牌', async () => {
    const { press, move, client, tag, controller } = mount();
    press();
    await settle();
    move(client(580, 780));
    expect(tag()!.hidden).toBe(true);
    controller.setView({ ...controller.view, zoom: 0.25 });
    expect(tag()!.hidden).toBe(false);
  });

  it('拖起来时先把正在改的字交掉', () => {
    const { press, move, controller } = mount();
    const commit = vi.spyOn(controller, 'commitTextEdit');
    press();
    expect(commit).not.toHaveBeenCalled();
    move(ELSEWHERE);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('触摸屏上的按下不拖', () => {
    const { press, move, expectClean, load } = mount();
    press(undefined, 'touch');
    move(ELSEWHERE);
    expectClean();
    expect(load).not.toHaveBeenCalled();
  });

  it('线条、矩形按默认尺寸画着走，松手中间在指针上', () => {
    const { press, move, up, client, editor } = mount();
    press({ type: 'shape', shape: 'rect' });
    move(client(200, 300));
    up(client(200, 300));
    expect(editor.insertShape).toHaveBeenCalledTimes(1);
    const [page, request] = editor.insertShape.mock.calls[0]!;
    expect(page).toBe(0);
    expect((request.from.x + request.to.x) / 2).toBeCloseTo(200, 6);
    expect((request.from.y + request.to.y) / 2).toBeCloseTo(300, 6);
  });

  it('图片类：拖着不弹选图框，松在页上才弹；松在页外不弹', () => {
    const { press, move, up, client, status } = mount();
    const pick = vi.fn();
    press({ type: 'image', kind: 'seal', pick });
    move(client(200, 300));
    expect(pick).not.toHaveBeenCalled();
    up(client(200, 300));
    expect(pick).toHaveBeenCalledTimes(1);
    expect(pick.mock.calls[0]![0]).toMatchObject({ documentId: 'doc', kind: 'seal', page: 0 });
    press({ type: 'image', kind: 'seal', pick });
    move(ELSEWHERE);
    up(ELSEWHERE);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(status()).toBe(t.components.notDropped);
  });
});
