// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecentComponentId } from '../../document/componentUse';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { defaultSizeText, placeHoverCard } from './ComponentHoverCard';
import { ComponentsPanel } from './ComponentsPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.replaceChildren();
  editorStore.getState().setPlacing(null);
  editorStore.getState().setComponentView('grid');
  editorStore.getState().restoreComponentPrefs([], {});
  vi.useRealTimers();
});

function render(): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<ComponentsPanel />));
  return container;
}

function button(view: HTMLElement, name: string): HTMLButtonElement {
  return [...view.querySelectorAll<HTMLButtonElement>('.mg-comp-item')].find(
    (b) => b.querySelector('.mg-comp-name')?.textContent === name,
  )!;
}

/** 指针停上去的是这个列表项（灰按钮不接鼠标，事件就落在它上面） */
function cell(view: HTMLElement, name: string): HTMLLIElement {
  return button(view, name).closest('li')!;
}

function pointer(target: Element, type: string, relatedTarget: Element | null) {
  act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget }));
  });
}
const over = (element: Element) => pointer(element, 'pointerover', null);
const out = (element: Element, to: Element = document.body) => pointer(element, 'pointerout', to);

/** 指针从一张卡片直接挪到另一张 */
function move(from: Element, to: Element) {
  out(from, to);
  pointer(to, 'pointerover', from);
}

const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const card = () => document.querySelector<HTMLElement>('.mg-comp-card');
const cardName = () => card()?.querySelector('.mg-comp-card-name')?.textContent ?? null;

/** 停在这张上直到大图出来 */
function show(view: HTMLElement, name: string) {
  over(cell(view, name));
  wait(600);
  expect(cardName()).toBe(name);
}

const names = t.components.items;

describe('组件面板：悬停大图', () => {
  it('停 600 ms 才出大图：组件图、名字、一句说明、默认尺寸；移开马上收', () => {
    const view = render();
    over(cell(view, names.code128));
    wait(599);
    expect(card()).toBeNull();
    wait(1);
    expect(cardName()).toBe('Code 128');
    expect(card()!.querySelector('svg.mg-comp-preview')).not.toBeNull();
    expect(card()!.textContent).toContain(format(t.components.placeHint, { name: 'Code 128' }));
    expect(card()!.querySelector('.mg-comp-card-size')!.textContent).toBe('默认尺寸：条高 36 pt');
    // 说明读屏走按钮的 aria-describedby，大图本身不念
    expect(card()!.getAttribute('aria-hidden')).toBe('true');
    expect(card()!.style.left).not.toBe('');
    expect(button(view, names.code128).title).toBe('');

    out(cell(view, names.code128));
    expect(card()).toBeNull();
  });

  it('没到 600 ms 就移开的不出，停到下一张上重新等', () => {
    const view = render();
    over(cell(view, names.text));
    wait(400);
    move(cell(view, names.text), cell(view, names.date));
    wait(400);
    expect(card()).toBeNull();
    wait(200);
    expect(cardName()).toBe(names.date);
  });

  it('出着一张时移到旁边马上换过去；离开所有卡片过了 300 ms 才重新等', () => {
    const view = render();
    show(view, names.text);
    move(cell(view, names.text), cell(view, names.date));
    expect(cardName()).toBe(names.date);

    out(cell(view, names.date));
    wait(299);
    over(cell(view, names.qr));
    expect(cardName()).toBe(names.qr);

    out(cell(view, names.qr));
    wait(300);
    over(cell(view, names.text));
    expect(card()).toBeNull();
    wait(600);
    expect(cardName()).toBe(names.text);
  });

  it('按下、按任意键、滚轮、面板滚动、开始拖：马上收，停回去重新等', () => {
    const view = render();
    const dismissals: readonly (() => void)[] = [
      () => act(() => void document.body.dispatchEvent(new PointerEvent('pointerdown'))),
      () =>
        act(
          () =>
            void document.body.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }),
            ),
        ),
      () => act(() => void document.body.dispatchEvent(new WheelEvent('wheel'))),
      () =>
        act(() => void view.querySelector('.mg-panel-body')!.dispatchEvent(new Event('scroll'))),
      () => act(() => void document.body.dispatchEvent(new Event('dragstart'))),
    ];
    for (const dismiss of dismissals) {
      show(view, names.text);
      dismiss();
      expect(card()).toBeNull();
      // 不算“刚离开”：停到别的卡片上照样要等
      over(cell(view, names.date));
      expect(card()).toBeNull();
      out(cell(view, names.date));
    }
    // 别处的滚动不管
    const elsewhere = document.createElement('div');
    document.body.append(elsewhere);
    show(view, names.text);
    act(() => void elsewhere.dispatchEvent(new Event('scroll')));
    expect(cardName()).toBe(names.text);
  });

  it('大图出着时按 Esc：只收大图，这一下不往外传（画布上选中的不动）', () => {
    const outside = vi.fn();
    window.addEventListener('keydown', outside);
    try {
      const view = render();
      const escape = () =>
        act(
          () =>
            void document.body.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            ),
        );
      show(view, names.text);
      escape();
      expect(card()).toBeNull();
      expect(outside).not.toHaveBeenCalled();
      // 大图没出着时照常传出去
      escape();
      expect(outside).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', outside);
    }
  });

  it('键盘焦点停在卡片上 600 ms 出，焦点走了就收；鼠标点出来的焦点不出', () => {
    const view = render();
    const text = button(view, names.text);
    act(() => text.focus());
    wait(599);
    expect(card()).toBeNull();
    wait(1);
    expect(cardName()).toBe(names.text);
    act(() => text.blur());
    expect(card()).toBeNull();

    const date = button(view, names.date);
    Object.defineProperty(date, 'matches', { value: () => false });
    act(() => date.focus());
    wait(600);
    expect(card()).toBeNull();
  });

  it('拿着组件、正从面板往外拖的时候不出', () => {
    const view = render();
    show(view, names.text);
    act(() => editorStore.getState().setPlacing('qr'));
    expect(card()).toBeNull();
    out(cell(view, names.text));
    over(cell(view, names.date));
    wait(600);
    expect(card()).toBeNull();
    act(() => editorStore.getState().setPlacing(null));

    const drag = (type: 'dragstart' | 'dragend') => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { setData: () => undefined, effectAllowed: '' },
      });
      act(() => void button(view, names.text).dispatchEvent(event));
    };
    drag('dragstart');
    out(cell(view, names.date));
    over(cell(view, names.qr));
    wait(600);
    expect(card()).toBeNull();
    drag('dragend');
    out(cell(view, names.qr));
    show(view, names.date);
  });

  it('按着鼠标划过的不出', () => {
    const view = render();
    act(() => {
      cell(view, names.text).dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, buttons: 1 }),
      );
    });
    wait(600);
    expect(card()).toBeNull();
  });

  it('灰着的也出，写为什么不能用；图片这类没有默认尺寸', () => {
    const view = render();
    expect(button(view, names.image).disabled).toBe(true);
    show(view, names.image);
    expect(card()!.textContent).toContain(
      format(t.components.imageNeedsPdf, { name: names.image }),
    );
    expect(card()!.querySelector('.mg-comp-card-size')).toBeNull();
  });

  it('列表视图、“最近使用”、搜索结果里一样', () => {
    const recent: readonly RecentComponentId[] = ['line'];
    editorStore.getState().restoreComponentPrefs(recent, {});
    editorStore.getState().setComponentView('list');
    const view = render();
    // “最近使用”排在最前面，停的是它那一张
    show(view, names.line);
    expect(card()!.textContent).toContain('默认尺寸：30 mm');
    out(cell(view, names.line));
    wait(300);

    const input = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, '矩形');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    show(view, names.rect);
    expect(card()!.textContent).toContain('默认尺寸：30×20 mm');
  });
});

describe('悬停大图摆在哪里、默认尺寸怎么写', () => {
  it('默认在面板右边，放不下翻到左边，上下不出窗口', () => {
    const viewport = { width: 1000, height: 600 };
    const size = { width: 186, height: 200 };
    expect(placeHoverCard({ top: 100 }, { left: 0, right: 240 }, size, viewport)).toEqual({
      left: 248,
      top: 100,
    });
    expect(placeHoverCard({ top: 500 }, { left: 700, right: 940 }, size, viewport)).toEqual({
      left: 506,
      top: 396,
    });
    expect(placeHoverCard({ top: -50 }, { left: 0, right: 240 }, size, viewport).top).toBe(4);
    // 两边都放不下的窄窗口：贴着右边
    expect(
      placeHoverCard({ top: 0 }, { left: 10, right: 250 }, size, { width: 300, height: 600 }),
    ).toEqual({ left: 110, top: 4 });
  });

  it('形状写默认外框，生成的组件写主要尺寸的默认值，图片、骑缝章不写', () => {
    expect(defaultSizeText('line')).toBe('30 mm');
    expect(defaultSizeText('rect')).toBe('30×20 mm');
    expect(defaultSizeText('text')).toBe('字号 12 pt');
    expect(defaultSizeText('qr')).toBe('模块尺寸 0.5 mm');
    expect(defaultSizeText('checkbox')).toBe('边长 3.5 mm');
    expect(defaultSizeText('image')).toBeNull();
    expect(defaultSizeText('seamseal')).toBeNull();
  });
});
