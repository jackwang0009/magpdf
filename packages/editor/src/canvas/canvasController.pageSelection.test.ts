// @vitest-environment jsdom
// 翻页以后页面面板里只选着一页、那一页看不见了就清掉：不然“页面”菜单改到看不见的页。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditorStore } from '../store/editorStore';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';

/** 控制器用到的那部分合成器接口；测试里不真的画。 */
function stubRenderer(): GlTileRenderer {
  return {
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
  } as unknown as GlTileRenderer;
}

let controller: CanvasController | null = null;

afterEach(() => {
  controller?.dispose();
  controller = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const pages = (sizes: readonly (readonly [number, number])[]) =>
  sizes.map(([width, height], index) => ({ index, width, height, objects: [] }));
const A4: readonly [number, number] = [600, 800];

/** 画布 800×600 px（放大到 100% 时一屏看得下一页的上面一半多一点）。 */
function mount(sizes: readonly (readonly [number, number])[] = [A4, A4, A4, A4]) {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.spyOn(GlTileRenderer, 'create').mockReturnValue(stubRenderer());
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: pages(sizes),
  });
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const made = new CanvasController({ store, documentId: 'doc', container });
  controller = made;
  const frame = () => {
    for (const callback of frames.splice(0)) callback(performance.now());
  };
  const doc = () => store.getState().documents.doc!;
  return {
    store,
    controller: made,
    frame,
    selection: () => doc().pageSelection,
    current: () => doc().currentPage,
    select: (...chosen: number[]) => store.getState().setPageSelection('doc', chosen),
    /** 翻到第 `index` 页（从 0 数）的顶上 */
    goTo: (index: number) => {
      made.scrollToPage(index);
      frame();
    },
    /** 视图顶上挪到第 `index` 页顶往下 `offset` pt */
    scrollInto: (index: number, offset: number) => {
      const view = made.view;
      store.getState().setView('doc', { ...view, y: made.pageLayout.pageRect(index).y + offset });
      frame();
    },
  };
}

describe('画布翻页时清掉看不见的单页选中', () => {
  it('翻走以后那一页一点都看不见：清掉', () => {
    const { frame, select, goTo, current, selection } = mount();
    frame();
    select(0);
    goTo(2);
    expect(current()).toBe(2);
    expect(selection()).toEqual([]);
  });

  it('翻到下一页，选着的那一页还露着一截：留着', () => {
    const { frame, select, goTo, scrollInto, current, selection } = mount();
    frame();
    goTo(1);
    select(1);
    scrollInto(1, 650);
    expect(current()).toBe(2);
    expect(selection()).toEqual([1]);
  });

  it('点最后一张小页的缩略图（滚到底它也占不了大半）：留着', () => {
    const { store, controller, frame, select, current, selection } = mount([A4, A4, [600, 100]]);
    frame();
    // 和页面面板一样：先记下选中、当前页，再滚过去
    select(2);
    store.getState().setCurrentPage('doc', 2);
    controller.scrollToPage(2);
    frame();
    expect(current()).toBe(1);
    expect(selection()).toEqual([2]);
  });

  it('选了两页以上的不动', () => {
    const { frame, select, goTo, selection } = mount();
    frame();
    select(0, 1);
    goTo(3);
    expect(selection()).toEqual([0, 1]);
  });

  it('缩略图上右键、拖动只改选中、不翻页：不清', () => {
    const { frame, select, selection } = mount();
    frame();
    select(3);
    frame();
    expect(selection()).toEqual([3]);
  });

  it('先改了当前页再滚过去的（问题清单里点一行）也算翻页', () => {
    const { store, controller, frame, select, selection } = mount();
    frame();
    select(0);
    store.getState().setCurrentPage('doc', 2);
    controller.scrollToPage(2);
    frame();
    expect(selection()).toEqual([]);
  });

  it('页多出来（撤销删页）而选着的那一页看不见：清掉；看得见的留着', () => {
    const { store, frame, select, selection } = mount([A4, A4]);
    frame();
    const snapshot = () => store.getState().documents.doc!.snapshot;
    store.getState().updateSnapshot('doc', { ...snapshot(), pages: pages([A4, A4, A4]) });
    select(0);
    frame();
    expect(selection()).toEqual([0]);
    store.getState().updateSnapshot('doc', { ...snapshot(), pages: pages([A4, A4, A4, A4]) });
    select(3);
    frame();
    expect(selection()).toEqual([]);
  });
});
