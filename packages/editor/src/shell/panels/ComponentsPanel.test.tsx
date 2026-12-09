// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { COMPONENT_DRAG_TYPE } from '../../document/components';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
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

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().setPlacing(null);
  editorStore.getState().setComponentView('grid');
});

function render(): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<ComponentsPanel />));
  return container;
}

function items(view: HTMLElement, name: string): HTMLButtonElement[] {
  return [...view.querySelectorAll<HTMLButtonElement>('.mg-comp-item')].filter(
    (b) => b.querySelector('.mg-comp-name')?.textContent === name,
  );
}

describe('组件面板', () => {
  it('分类显示实际组件数量，收起后切换列表视图仍保持收起', () => {
    const view = render();
    const groups = [...view.querySelectorAll<HTMLDetailsElement>('.mg-comp-group')];
    const barcode = groups.find((group) =>
      group.querySelector('summary')?.textContent?.startsWith(t.components.categories.barcode),
    )!;
    const marks = groups.at(-1)!;
    expect(barcode.open).toBe(true);
    expect(marks.open).toBe(false);
    expect(barcode.querySelector('.mg-comp-count')?.textContent).toBe(
      String(barcode.querySelectorAll('.mg-comp-item').length),
    );
    act(() => barcode.querySelector('summary')!.click());
    expect(barcode.open).toBe(false);
    act(() =>
      view.querySelector<HTMLButtonElement>(`[aria-label="${t.panelActions.listView}"]`)!.click(),
    );
    expect(view.querySelector('.mg-comp-items')?.getAttribute('data-view')).toBe('list');
    expect(barcode.open).toBe(false);
  });

  it('可用的组件能切换放置状态，未实现的码制仍禁用', () => {
    const view = render();
    const [code128] = items(view, t.components.items.code128);
    expect(code128!.disabled).toBe(false);
    expect(code128!.title).toBe(format(t.components.placeHint, { name: 'Code 128' }));
    act(() => code128!.click());
    expect(editorStore.getState().placing).toBe('code128');
    // 同一个组件出现在几个分类里，都亮起来
    for (const button of items(view, t.components.items.code128)) {
      expect(button.getAttribute('aria-pressed')).toBe('true');
    }
    act(() => items(view, t.components.items.text)[0]!.click());
    expect(editorStore.getState().placing).toBe('text');
    act(() => items(view, t.components.items.text)[0]!.click());
    expect(editorStore.getState().placing).toBeNull();

    const [qr] = items(view, t.components.items.qr);
    expect(qr!.disabled).toBe(false);
    act(() => qr!.click());
    expect(editorStore.getState().placing).toBe('qr');
    const [stamp] = items(view, t.components.items.textstamp);
    expect(stamp!.disabled).toBe(false);
    act(() => stamp!.click());
    expect(editorStore.getState().placing).toBe('textstamp');
    const [date] = items(view, t.components.items.date);
    expect(date!.disabled).toBe(false);
    act(() => date!.click());
    expect(editorStore.getState().placing).toBe('date');
    const [checkbox] = items(view, t.components.items.checkbox);
    expect(checkbox!.disabled).toBe(false);
    act(() => checkbox!.click());
    expect(editorStore.getState().placing).toBe('checkbox');
    const [ean] = items(view, t.components.items.ean);
    expect(ean!.disabled).toBe(true);
    expect(ean!.title).toBe(format(t.components.notYet, { name: t.components.items.ean }));
  });

  it('拖出去的时候带上组件种类', () => {
    const view = render();
    const [text] = items(view, t.components.items.text);
    expect(text!.draggable).toBe(true);
    const data = new Map<string, string>();
    const event = new Event('dragstart', { bubbles: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { setData: (k: string, v: string) => data.set(k, v), effectAllowed: '' },
    });
    act(() => text!.dispatchEvent(event));
    expect(data.get(COMPONENT_DRAG_TYPE)).toBe('text');
  });
});
