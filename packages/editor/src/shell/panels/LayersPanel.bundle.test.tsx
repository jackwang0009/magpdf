// @vitest-environment jsdom
// 图层面板里自动收起来的行：PDF 图层、文字段落（《交互设计》5.2）。点选、开关、拖不动、右键菜单、改名、键盘、筛选、
// 画布选中时展开、段落名是第一行的字。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../../document/documentEditor';
import type { PageObject } from '../../document/types';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { LayersPanel } from './LayersPanel';
import { PARAGRAPH_BUNDLE_OVER } from './layerTree';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const DOC = 'bundle-doc';
const object = (id: string, name: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name,
  bbox: { x: 0, y: 0, width: 10, height: 10 },
  ...extra,
});

/** 从下到上：框 a、标注图层里的框 b、框 c、不在图层里的框 d、又是标注图层里的框 e。 */
const layered: PageObject[] = [
  object('a', '框 a'),
  object('b', '框 b', { layer: '标注' }),
  object('c', '框 c', { layer: '标注' }),
  object('d', '框 d'),
  object('e', '框 e', { layer: '标注' }),
];

/** 200 个垫着的框，上面三行字（从下到上画、从上到下排）。 */
const paragraph: PageObject[] = [
  ...Array.from({ length: PARAGRAPH_BUNDLE_OVER }, (_, i) =>
    object(`f${i}`, `垫框 ${i}`, { bbox: { x: 0, y: 0, width: 1, height: 1 } }),
  ),
  ...[0, 1, 2].map((i) =>
    object(`t${i}`, `文字 ${i}`, {
      type: 'text',
      bbox: { x: 40, y: 100 + 14 * i, width: 100, height: 9 },
    }),
  ),
];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    editorStore.getState().closeDocument(DOC);
    editorStore.getState().setStatusMessage(null);
  });
});

async function render(objects: readonly PageObject[], editor?: DocumentEditor) {
  editorStore.getState().openDocument({
    id: DOC,
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects }],
  });
  const host = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
  } as unknown as EditorHost;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <LayersPanel />
      </EditorHostContext.Provider>,
    ),
  );
  return container;
}

const doc = () => editorStore.getState().documents[DOC]!;
const selection = () => [...doc().selection].sort();
const hidden = () => [...(doc().hidden ?? [])].sort();
const items = () => [...container!.querySelectorAll<HTMLLIElement>('.mg-layers > li')];
const nameOf = (li: Element) => li.querySelector('.mg-layer-name')?.textContent ?? '';
const names = () => items().map(nameOf);
/** 同名的行从上到下第几个（缺省第一个）。 */
const item = (name: string, nth = 0) => items().filter((li) => nameOf(li) === name)[nth]!;
const main = (name: string, nth = 0) => item(name, nth).querySelector<HTMLElement>('.mg-layer')!;
const click = (element: Element) => act(() => (element as HTMLElement).click());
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
const toggle = (li: Element, index: number) =>
  li.querySelectorAll<HTMLButtonElement>('.mg-layer-toggle')[index]!;

describe('图层面板：PDF 图层', () => {
  it('上下挨着的收成一行，默认展开，写图层名和对象数；隔开的另起一行', async () => {
    await render(layered);
    expect(names()).toEqual(['标注', '框 e', '框 d', '标注', '框 c', '框 b', '框 a']);
    const lower = item('标注', 1);
    expect(lower.getAttribute('aria-expanded')).toBe('true');
    expect(lower.textContent).toContain(format(t.layers.objectCount, { n: 2 }));
    expect(item('框 c').getAttribute('aria-level')).toBe('2');
    expect(item('框 a').getAttribute('aria-level')).toBe('1');
  });

  it('点一下选中里面全部；眼睛、锁对全部起作用；拖不动，悬停写为什么', async () => {
    await render(layered);
    await click(main('标注', 1));
    expect(selection()).toEqual(['b', 'c']);
    expect(item('标注', 1).getAttribute('aria-selected')).toBe('true');
    await click(toggle(item('标注', 1), 0));
    expect(hidden()).toEqual(['b', 'c']);
    await click(toggle(item('标注', 1), 0));
    await click(toggle(item('标注', 1), 1));
    expect([...(doc().locked ?? [])].sort()).toEqual(['b', 'c']);
    expect(selection()).toEqual([]);
    await click(toggle(item('标注', 1), 1));
    expect(doc().locked ?? []).toEqual([]);
    const row = main('标注', 1);
    expect(row.getAttribute('draggable')).toBeNull();
    expect(row.title).toBe(t.layers.autoRow);
    expect(row.querySelector('.mg-layer-name')!.getAttribute('title')).toContain(t.layers.autoRow);
    // 对象行照样能拖
    expect(main('框 b').getAttribute('draggable')).toBe('true');
  });

  it('右键菜单对着里面全部：能编组，改不了名；双击名字说为什么', async () => {
    await render(layered);
    act(() => {
      item('标注', 1).dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    expect(selection()).toEqual(['b', 'c']);
    const menuItem = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
        (button) => button.querySelector('.mg-menu-label')?.textContent === label,
      )!;
    expect(menuItem(t.menuItems.group).disabled).toBe(false);
    expect(menuItem(t.layers.rename).disabled).toBe(true);
    expect(menuItem(t.layers.rename).title).toBe(t.layers.autoRow);
    expect(menuItem(t.menuItems.delete).disabled).toBe(false);
    await dblclick(main('标注', 1));
    expect(container!.querySelector('.mg-layer-rename')).toBeNull();
    expect(editorStore.getState().statusMessage?.text).toBe(t.layers.autoRow);
  });

  it('左右键收起、展开，从里面的行回到图层行；收起的不生成里面的行', async () => {
    await render(layered);
    main('框 c').focus();
    await key(main('框 c'), 'ArrowLeft');
    expect(document.activeElement).toBe(main('标注', 1));
    await key(main('标注', 1), 'ArrowLeft');
    expect(names()).toEqual(['标注', '框 e', '框 d', '标注', '框 a']);
    await key(main('标注', 1), 'ArrowRight');
    expect(names()).toContain('框 b');
  });

  it('按图层名筛选找得到里面的对象；画布上选中收起来的对象时展开它', async () => {
    const view = await render(layered);
    const search = view.querySelector<HTMLInputElement>('input[type="search"], input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(search, '标注');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(names()).toEqual(['标注', '框 e', '标注', '框 c', '框 b']);
    expect(view.querySelector('.mg-layer-page')!.textContent).toContain(
      format(t.layers.objectCount, { n: 3 }),
    );
    act(() => {
      setter.call(search, '');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(item('标注', 1).querySelector('.mg-layer-fold')!);
    expect(names()).not.toContain('框 b');
    await act(async () => editorStore.getState().setSelection(DOC, ['b']));
    expect(names()).toContain('框 b');
  });
});

describe('图层面板：文字段落', () => {
  const editor = (texts: readonly (readonly [string, string])[]) => {
    const textNames = vi.fn(() => Promise.resolve(new Map(texts)));
    return { textNames, editor: { textNames } as unknown as DocumentEditor };
  };

  it('默认收着，名字是第一行的字，一页只问一次', async () => {
    const line = '收货人：上海某某国际货运代理有限公司（虹口分公司）';
    const fake = editor([
      ['t0', line],
      ['t1', '地址'],
      ['t2', '电话'],
    ]);
    await render(paragraph, fake.editor);
    expect(names()[0]).toBe(line);
    expect(fake.textNames.mock.calls).toEqual([[0]]);
    const row = items()[0]!;
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(row.textContent).toContain(format(t.layers.objectCount, { n: 3 }));
    expect(names()).not.toContain('文字 0');
    await click(main(line));
    expect(selection()).toEqual(['t0', 't1', 't2']);
  });

  it('读不到字时写“文字段落”；画布上选中里面一行时展开', async () => {
    await render(paragraph, editor([]).editor);
    expect(names()[0]).toBe(t.layers.paragraph);
    await act(async () => editorStore.getState().setSelection(DOC, ['t1']));
    expect(names().slice(0, 4)).toEqual([t.layers.paragraph, '文字 2', '文字 1', '文字 0']);
    expect(items()[2]!.getAttribute('aria-selected')).toBe('true');
  });
});

describe('图层面板：文字对象的名字', () => {
  const lines: PageObject[] = [
    object('t0', '文字 1', { type: 'text' }),
    object('t1', '文字 2', { type: 'text', customName: '发货人栏' }),
    object('t2', '文字 3', { type: 'text' }),
  ];
  const editor = {
    textNames: () =>
      Promise.resolve(
        new Map([
          ['t0', 'BILL OF LADING'],
          ['t1', 'SHIPPER'],
        ]),
      ),
  } as unknown as DocumentEditor;
  const search = (view: HTMLElement, value: string) => {
    const input = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('起的名字在前，其次是文字内容，读不到的照原来的名字；悬停看得到全部', async () => {
    await render(lines, editor);
    expect(names()).toEqual(['文字 3', '发货人栏', 'BILL OF LADING']);
    expect(main('BILL OF LADING').querySelector('.mg-layer-name')!.getAttribute('title')).toBe(
      'BILL OF LADING',
    );
  });

  it('按文字内容筛得出来，起了名字的也算', async () => {
    const view = await render(lines, editor);
    search(view, 'lading');
    expect(names()).toEqual(['BILL OF LADING']);
    search(view, 'shipper');
    expect(names()).toEqual(['发货人栏']);
  });
});
