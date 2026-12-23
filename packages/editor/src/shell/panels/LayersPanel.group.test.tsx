// @vitest-environment jsdom
// 图层面板里的编组：树、折叠、整组选中、画布选中时展开、改名、键盘、组行的开关、右键菜单、筛选。用模拟文档。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PageObject } from '../../document/types';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { LayersPanel } from './LayersPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const DOC = 'tree-doc';
const A = { id: '000000a1' };
const box = { x: 0, y: 0, width: 10, height: 10 };
const object = (id: string, name: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name,
  bbox: box,
  ...extra,
});

/** 从下到上：框 a、标题 b（组里）、框 c、框 d（组里）、框 e。 */
const objects: PageObject[] = [
  object('a', '框 a'),
  object('b', '标题 b', { type: 'text', groups: [A] }),
  object('c', '框 c'),
  object('d', '框 d', { groups: [A] }),
  object('e', '框 e'),
];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  editorStore.getState().openDocument({
    id: DOC,
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects }],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => editorStore.getState().closeDocument(DOC));
});

function render(): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<LayersPanel />));
  return container;
}

const doc = () => editorStore.getState().documents[DOC]!;
const selection = () => [...doc().selection].sort();
const items = (view: HTMLElement) => [...view.querySelectorAll<HTMLLIElement>('.mg-layers > li')];
const names = (view: HTMLElement) =>
  items(view).map((li) => li.querySelector('.mg-layer-name')?.textContent ?? '');
const item = (view: HTMLElement, name: string) =>
  items(view).find((li) => li.querySelector('.mg-layer-name')?.textContent === name)!;
const main = (view: HTMLElement, name: string) =>
  item(view, name).querySelector<HTMLElement>('.mg-layer')!;
const button = (view: HTMLElement, label: string) =>
  view.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const expand = (view: HTMLElement, name = t.layers.group) =>
  act(() => button(view, `${t.layers.expand} ${name}`).click());
const click = (element: Element, init: MouseEventInit = {}) =>
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, ...init }));
  });
const dblclick = (element: Element) =>
  act(() => {
    element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
const key = (element: Element, name: string) =>
  act(() => {
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }),
    );
  });

/** 在改名框里输入。 */
function type(view: HTMLElement, value: string) {
  const input = view.querySelector<HTMLInputElement>('.mg-layer-rename')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  return input;
}

describe('图层面板：编组', () => {
  it('组排在它最上面那个成员的位置上，默认收起', () => {
    const view = render();
    expect(names(view)).toEqual(['框 e', t.layers.group, '框 c', '框 a']);
    const group = item(view, t.layers.group);
    expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(group.textContent).toContain(format(t.layers.objectCount, { n: 2 }));
    expect(view.querySelector('.mg-layers')!.getAttribute('role')).toBe('tree');
  });

  it('展开后成员缩进一层', () => {
    const view = render();
    expand(view);
    expect(names(view)).toEqual(['框 e', t.layers.group, '框 d', '标题 b', '框 c', '框 a']);
    expect(item(view, t.layers.group).getAttribute('aria-expanded')).toBe('true');
    expect(item(view, '框 d').getAttribute('aria-level')).toBe('2');
    expect(item(view, '框 a').getAttribute('aria-level')).toBe('1');
    act(() => button(view, `${t.layers.collapse} ${t.layers.group}`).click());
    expect(names(view)).toHaveLength(4);
  });

  it('点组行、点成员都选中整组；Shift 点整组加上去', () => {
    const view = render();
    click(main(view, t.layers.group));
    expect(selection()).toEqual(['b', 'd']);
    expect(item(view, t.layers.group).getAttribute('aria-selected')).toBe('true');
    expand(view);
    act(() => editorStore.getState().setSelection(DOC, []));
    click(main(view, '框 d'));
    expect(selection()).toEqual(['b', 'd']);
    click(main(view, '框 a'), { shiftKey: true });
    expect(selection()).toEqual(['a', 'b', 'd']);
    click(main(view, '标题 b'), { shiftKey: true });
    expect(selection()).toEqual(['a']);
  });

  it('画布上单独选中组里的对象时展开到它', () => {
    const view = render();
    act(() => editorStore.getState().setSelection(DOC, ['b']));
    expect(names(view)).toContain('标题 b');
    expect(item(view, '标题 b').getAttribute('aria-selected')).toBe('true');
  });

  it('画布上选中整组时不用展开', () => {
    const view = render();
    act(() => editorStore.getState().setSelection(DOC, ['b', 'd']));
    expect(names(view)).toHaveLength(4);
  });
});

describe('图层面板：改名', () => {
  it('双击组名改名，回车提交，空的恢复默认', () => {
    const view = render();
    dblclick(main(view, t.layers.group));
    let input = type(view, '  抬头 ');
    expect(input.getAttribute('aria-label')).toBe(t.layers.nameField);
    key(input, 'Enter');
    expect(names(view)).toContain('抬头');
    expect(doc().snapshot.pages[0]!.objects[1]!.groups).toEqual([{ ...A, name: '抬头' }]);
    dblclick(main(view, '抬头'));
    input = type(view, '');
    key(input, 'Enter');
    expect(names(view)).toContain(t.layers.group);
  });

  it('对象也能改名；Esc 取消；没改字不记', () => {
    const view = render();
    dblclick(main(view, '框 a'));
    key(type(view, '别的名字'), 'Escape');
    expect(names(view)).toContain('框 a');
    dblclick(main(view, '框 a'));
    key(view.querySelector('.mg-layer-rename')!, 'Enter');
    expect(doc().snapshot.pages[0]!.objects[0]!.customName).toBeUndefined();
    dblclick(main(view, '框 a'));
    const input = type(view, '二维码框');
    act(() => input.blur());
    expect(names(view)).toContain('二维码框');
  });
});

describe('图层面板：键盘', () => {
  it('右键展开、进去、回到组上、收起，上下键在行之间走', () => {
    const view = render();
    const focused = () =>
      document.activeElement?.closest('li')?.querySelector('.mg-layer-name')?.textContent;
    act(() => main(view, t.layers.group).focus());
    key(document.activeElement!, 'ArrowRight');
    expect(names(view)).toContain('框 d');
    key(document.activeElement!, 'ArrowRight');
    expect(focused()).toBe('框 d');
    key(document.activeElement!, 'ArrowDown');
    expect(focused()).toBe('标题 b');
    key(document.activeElement!, 'ArrowLeft');
    expect(focused()).toBe(t.layers.group);
    key(document.activeElement!, 'ArrowLeft');
    expect(names(view)).not.toContain('框 d');
    key(document.activeElement!, 'ArrowUp');
    expect(focused()).toBe('框 e');
    key(document.activeElement!, 'End');
    expect(focused()).toBe('框 a');
    key(document.activeElement!, 'Home');
    expect(focused()).toBe('框 e');
  });

  /** 按下一个键；返回它有没有留给外面（方向键没被树接走时照旧微移）。 */
  const passes = (element: Element, name: string, init: KeyboardEventInit = {}) => {
    let passed = false;
    act(() => {
      passed = element.dispatchEvent(
        new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }),
      );
    });
    return passed;
  };

  it('鼠标点过的行不接方向键；用 Shift+Tab 走开以后才在树里走', () => {
    const view = render();
    const row = main(view, '框 a');
    act(() => {
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      row.focus();
    });
    expect(passes(row, 'ArrowUp')).toBe(true);
    expect(passes(row, 'ArrowDown')).toBe(true);
    expect(document.activeElement).toBe(row);
    passes(row, 'Tab', { shiftKey: true });
    expect(passes(row, 'ArrowUp')).toBe(false);
    expect(document.activeElement).toBe(main(view, '框 c'));
  });

  it('最外层对象行上的左右键没有可做的，留给微移', () => {
    const view = render();
    act(() => main(view, '框 a').focus());
    expect(passes(document.activeElement!, 'ArrowRight')).toBe(true);
    expect(passes(document.activeElement!, 'ArrowLeft')).toBe(true);
    act(() => main(view, t.layers.group).focus());
    expect(passes(document.activeElement!, 'ArrowLeft')).toBe(true);
    expect(passes(document.activeElement!, 'ArrowRight')).toBe(false);
  });
});

describe('图层面板：组行的开关和右键菜单', () => {
  it('眼睛、锁对整组起作用', () => {
    const view = render();
    act(() => button(view, `${t.layers.hide} ${t.layers.group}`).click());
    expect([...(doc().hidden ?? [])].sort()).toEqual(['b', 'd']);
    act(() => button(view, `${t.layers.lockLayer} ${t.layers.group}`).click());
    expect([...(doc().locked ?? [])].sort()).toEqual(['b', 'd']);
    act(() => button(view, `${t.layers.unlock} ${t.layers.group}`).click());
    expect(doc().locked).toEqual([]);
  });

  it('组行右键：只有一个组不能再编组，取消编组后散开', () => {
    const view = render();
    act(() => {
      main(view, t.layers.group).dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const menuItem = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
        (each) => each.textContent === label,
      )!;
    expect(menuItem(t.menuItems.group).disabled).toBe(true);
    expect(menuItem(t.menuItems.group).title).toBe(t.grouping.onlyOne);
    act(() => menuItem(t.menuItems.ungroup).click());
    expect(names(view)).toEqual(['框 e', '框 d', '框 c', '标题 b', '框 a']);
  });

  it('筛选时列出对得上的成员和它所在的组', () => {
    const view = render();
    const input = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, '标题');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(names(view)).toEqual([t.layers.group, '标题 b']);
  });
});
