// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasController } from '../../canvas/canvasController';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { MAX_ZOOM, MIN_ZOOM } from '../../view/viewState';
import type { ViewState } from '../../view/viewState';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { ShellContext } from '../shellContext';
import type { ShellCommands } from '../shellContext';
import { NavigatorPanel, sliderOfZoom, zoomOfSlider } from './NavigatorPanel';
import { PagesPanel } from './PagesPanel';
import type { PanelVisibility } from './usePanelVisible';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'nav-doc';
/** 页面在文档里的位置：两页 300×400，左边留白 24，页间距 12。 */
const PAGE_X = 24;
const PAGE_Y = [24, 436];
/** 这个缩放下 1 pt 是 2 个 CSS 像素：400×200 的画布看得见 200×100 pt。 */
const ZOOM = 1.5;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  editorStore.getState().openDocument({
    id: ID,
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [0, 1].map((index) => ({ index, width: 300, height: 400, objects: [] })),
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => editorStore.getState().closeDocument(ID));
});

/** 画布量到的大小和现在看的地方：左上角在文档坐标 (x, y)。 */
function look(x: number, y: number) {
  act(() => {
    editorStore.getState().setViewportSize(ID, { width: 400, height: 200 });
    editorStore.getState().setView(ID, { zoom: ZOOM, x, y });
  });
}

/** 记下挪了几次视图、缩放到几倍；挪视图照样写进 store，框跟着动。 */
function fakeController() {
  const moves: ViewState[] = [];
  const zooms: number[] = [];
  const controller = {
    setView: (view: ViewState) => {
      moves.push(view);
      editorStore.getState().setView(ID, view);
    },
    zoomTo: (zoom: number) => zooms.push(zoom),
  } as unknown as CanvasController;
  return { controller, moves, zooms };
}

function thumbnailHost() {
  const pageThumbnail = vi.fn(() => Promise.resolve('data:image/png;base64,AAAA'));
  const host = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => undefined,
    onNotice: () => () => undefined,
    pageThumbnail,
  } as unknown as EditorHost;
  return { host, pageThumbnail };
}

function render(
  host: EditorHost | null = null,
  controller: CanvasController | null = null,
  api?: PanelVisibility,
  extra?: boolean,
) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const commands = { controller: () => controller } as unknown as ShellCommands;
  act(() =>
    root!.render(
      <ShellContext.Provider value={commands}>
        <EditorHostContext.Provider value={host}>
          <NavigatorPanel {...(api ? { api } : {})} />
          {extra ? <PagesPanel /> : null}
        </EditorHostContext.Provider>
      </ShellContext.Provider>,
    ),
  );
}

const find = <T extends Element>(selector: string) => container!.querySelector<T>(selector);
const boxStyle = () => find<HTMLDivElement>('.mg-navigator-box')!.style;
const caption = () => find('.mg-navigator-caption')!.textContent;

/** 缩略图在屏幕上从 (10, 20) 起、192×256（96×128 放大两倍）。指针给占页面宽高的比例。 */
function pointer(type: string, fx: number, fy: number, button = 0) {
  const frame = find<HTMLDivElement>('.mg-navigator-page')!;
  vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
    left: 10,
    top: 20,
    width: 192,
    height: 256,
  } as DOMRect);
  // jsdom 里用 MouseEvent 带指针事件的名字（React 只看事件名）
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button,
    clientX: 10 + fx * 192,
    clientY: 20 + fy * 256,
  });
  act(() => {
    frame.dispatchEvent(event);
  });
}

describe('导航器：缩略图和视口框', () => {
  it('没有打开的文档时只说一句', () => {
    act(() => editorStore.getState().closeDocument(ID));
    render();
    expect(container!.textContent).toBe(t.navigator.empty);
  });

  it('框按画布看得见的那一块画，超出页面的部分不画', () => {
    render();
    // 画布还没量出大小时没有框
    expect(find('.mg-navigator-box')).toBeNull();
    look(74, 74);
    // 第 1 页上的 (50, 50)、200×100
    expect(parseFloat(boxStyle().left)).toBeCloseTo(100 / 6, 3);
    expect(parseFloat(boxStyle().top)).toBeCloseTo(12.5, 3);
    expect(parseFloat(boxStyle().width)).toBeCloseTo(200 / 3, 3);
    expect(parseFloat(boxStyle().height)).toBeCloseTo(25, 3);
    look(PAGE_X - 100, PAGE_Y[0]!);
    expect(boxStyle().left).toBe('0%');
    expect(parseFloat(boxStyle().width)).toBeCloseTo(100 / 3, 3);
    // 整个挪到页面外面：没有框
    look(PAGE_X, PAGE_Y[0]! + 401);
    expect(find('.mg-navigator-box')).toBeNull();
  });

  it('缩略图和页面面板是同一张，同一张只要一次', async () => {
    const { host, pageThumbnail } = thumbnailHost();
    await act(async () => render(host, null, undefined, true));
    // 页面面板两页、导航器当前页：第 1 页只要了一次
    expect(pageThumbnail.mock.calls).toHaveLength(2);
    expect(pageThumbnail).toHaveBeenCalledWith(ID, 0, 96, 128);
    expect(find<HTMLImageElement>('.mg-navigator-page img')!.src).toContain('data:image/png');
  });

  it('面板看不见时什么也不画、不要图；露出来了才要', async () => {
    const { host, pageThumbnail } = thumbnailHost();
    let show: (visible: boolean) => void = () => undefined;
    const api: PanelVisibility = {
      isVisible: false,
      onDidVisibilityChange: (listener) => {
        show = (isVisible) => listener({ isVisible });
        return { dispose: () => undefined };
      },
    };
    await act(async () => render(host, null, api));
    expect(find('.mg-navigator-page')).toBeNull();
    expect(pageThumbnail).not.toHaveBeenCalled();
    await act(async () => show(true));
    expect(pageThumbnail).toHaveBeenCalledTimes(1);
    expect(find('.mg-navigator-page')).not.toBeNull();
  });
});

describe('导航器：挪视图', () => {
  it('点在框外面：框跳到指针上，缩放不变', () => {
    const { controller, moves } = fakeController();
    render(null, controller);
    look(74, 74);
    pointer('pointerdown', 0.5, 0.75);
    // 第 1 页上的 (150, 300) 挪到视口中心
    expect(moves).toEqual([{ zoom: ZOOM, x: PAGE_X + 150 - 100, y: PAGE_Y[0]! + 300 - 50 }]);
    pointer('pointerup', 0.5, 0.75);
    // 抬起以后指针挪动不再带着视图走
    pointer('pointermove', 0.1, 0.1);
    expect(moves).toHaveLength(1);
  });

  it('按在框里拖：框跟着指针挪同样多；拖过页缝时缩略图停在原来那一页', () => {
    const { controller, moves } = fakeController();
    render(null, controller);
    look(74, 74);
    pointer('pointerdown', 0.25, 0.2);
    expect(moves).toEqual([]);
    pointer('pointermove', 0.5, 0.5);
    // 指针往右 75 pt、往下 120 pt
    expect(moves.at(-1)).toEqual({ zoom: ZOOM, x: 74 + 75, y: 74 + 120 });
    act(() => editorStore.getState().setCurrentPage(ID, 1));
    expect(caption()).toBe(format(t.pages.row, { n: 1 }));
    // 拖到缩略图外面：指针夹在页边上
    pointer('pointermove', 0.5, 2);
    expect(moves.at(-1)!.y).toBe(74 + 320);
    pointer('pointerup', 0.5, 2);
    expect(caption()).toBe(format(t.pages.row, { n: 2 }));
  });

  it('右键不挪', () => {
    const { controller, moves } = fakeController();
    render(null, controller);
    look(74, 74);
    pointer('pointerdown', 0.5, 0.75, 2);
    expect(moves).toEqual([]);
  });
});

describe('导航器：缩放', () => {
  const set = (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('滑块按对数对应 5%–3200%', () => {
    expect(sliderOfZoom(MIN_ZOOM)).toBe(0);
    expect(sliderOfZoom(MAX_ZOOM)).toBe(1000);
    expect(zoomOfSlider(0)).toBeCloseTo(MIN_ZOOM, 9);
    expect(zoomOfSlider(1000)).toBeCloseTo(MAX_ZOOM, 9);
    expect(zoomOfSlider(sliderOfZoom(1))).toBeCloseTo(1, 1);
  });

  it('滑块、百分比框都走 zoomTo（和选项栏的缩放框同一个）', () => {
    const { controller, zooms } = fakeController();
    render(null, controller);
    look(74, 74);
    const slider = find<HTMLInputElement>(`input[aria-label="${t.navigator.slider}"]`)!;
    expect(slider.value).toBe(String(sliderOfZoom(ZOOM)));
    set(slider, '500');
    expect(zooms.at(-1)).toBeCloseTo(zoomOfSlider(500), 9);
    const percent = find<HTMLInputElement>(`input[aria-label="${t.navigator.percent}"]`)!;
    expect(percent.value).toBe('150');
    set(percent, '200');
    act(() => {
      percent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(zooms.at(-1)).toBe(2);
  });
});
