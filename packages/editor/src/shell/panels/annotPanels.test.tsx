// @vitest-environment jsdom
// 图层面板的“批注和表单域”一组、属性面板、信息面板和状态栏在选中批注时说的话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageAnnot } from '../../document/annots';
import type { DocumentEditor } from '../../document/documentEditor';
import type { PageObject } from '../../document/types';
import { format, t } from '../../i18n';
import { selectAnnots, selectedAnnots } from '../../store/annots';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { ShellContext } from '../shellContext';
import type { ShellCommands } from '../shellContext';
import { StatusBar } from '../StatusBar';
import { InfoPanel } from './InfoPanel';
import { LayersPanel } from './LayersPanel';
import { PropertiesPanel } from './PropertiesPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'annot-doc';
const FIXED = '签过名的签名域不能移动、删除';

const objects: PageObject[] = [
  { id: 'p0-1', type: 'path', name: '框', bbox: { x: 0, y: 0, width: 10, height: 10 } },
];
const annots: PageAnnot[] = [
  { id: 0, kind: 'highlight', bbox: { x: 10, y: 10, width: 50, height: 12 } },
  {
    id: 1,
    kind: 'text',
    bbox: { x: 20, y: 40, width: 20, height: 20 },
    text: '请核对数量',
  },
  {
    id: 2,
    kind: 'widget',
    field: 'signature',
    bbox: { x: 30, y: 90, width: 100, height: 40 },
    text: '签收',
    fixed: FIXED,
  },
];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const deleteAnnots = vi.fn();
const host = {
  documentEditor: () => ({ deleteAnnots }) as unknown as DocumentEditor,
} as unknown as EditorHost;

beforeEach(() => {
  deleteAnnots.mockReset();
  editorStore.getState().openDocument({
    id: ID,
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, key: 10, width: 600, height: 800, objects }],
  });
  editorStore.getState().setPageAnnots(ID, 10, { version: 0, annots });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument(ID);
  editorStore.getState().setStatusMessage(null);
});

function render(node: React.ReactNode): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(<EditorHostContext.Provider value={host}>{node}</EditorHostContext.Provider>),
  );
  return container;
}

const doc = () => editorStore.getState().documents[ID]!;
const chosen = () => selectedAnnots(doc())?.annots.map((annot) => annot.id) ?? [];
const names = (view: HTMLElement) =>
  [...view.querySelectorAll('.mg-layers .mg-layer-name')].map((name) => name.textContent);
const item = (view: HTMLElement, name: string) =>
  [...view.querySelectorAll<HTMLLIElement>('.mg-layers li')].find(
    (li) => li.querySelector('.mg-layer-name')?.textContent === name,
  )!;
const button = (view: HTMLElement, name: string) =>
  item(view, name).querySelector<HTMLButtonElement>('button.mg-layer')!;
const click = (element: Element, init: MouseEventInit = {}) =>
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, ...init }));
  });

const note = '便签：请核对数量';
const sign = '表单域（签名域）：签收';

describe('图层面板的批注和表单域一组', () => {
  it('排在最前，表单域在上面，其次按编号从大到小；每行是种类和内容开头、域名', () => {
    const view = render(<LayersPanel />);
    expect(names(view)).toEqual([t.annots.group, sign, note, '高亮', '框']);
    expect(item(view, sign).getAttribute('aria-level')).toBe('2');
    expect(item(view, sign).getAttribute('aria-selected')).toBe('false');
    // 没有眼睛、锁
    expect(item(view, note).querySelector('.mg-layer-toggle')).toBeNull();
  });

  it('点一行选中，Shift、Ctrl 加选减选；再点对象时批注的选择取消', () => {
    const view = render(<LayersPanel />);
    click(button(view, note));
    expect(chosen()).toEqual([1]);
    expect(item(view, note).getAttribute('aria-selected')).toBe('true');
    click(button(view, '高亮'), { shiftKey: true });
    expect(chosen()).toEqual([0, 1]);
    click(button(view, note), { ctrlKey: true });
    expect(chosen()).toEqual([0]);
    click(button(view, '框'));
    expect(chosen()).toEqual([]);
    expect(doc().selection).toEqual(['p0-1']);
  });

  it('选着对象时 Shift 点批注不混选', () => {
    const view = render(<LayersPanel />);
    click(button(view, '框'));
    click(button(view, note), { shiftKey: true });
    expect(chosen()).toEqual([]);
    expect(editorStore.getState().statusMessage?.text).toBe(t.annots.noMix);
  });

  it('画布上选中的这里跟着亮；收起着时展开', () => {
    const view = render(<LayersPanel />);
    click(view.querySelector(`[aria-label="${t.layers.collapse} ${t.annots.group}"]`)!);
    expect(names(view)).toEqual([t.annots.group, '框']);
    act(() => selectAnnots(editorStore, ID, { page: 0, ids: [1] }));
    expect(item(view, note).getAttribute('aria-selected')).toBe('true');
  });

  it('工具栏的删除、行上的右键菜单删选中的批注', () => {
    const view = render(<LayersPanel />);
    click(button(view, note));
    click(view.querySelector(`[aria-label="${t.layers.deleteSelection}"]`)!);
    expect(deleteAnnots).toHaveBeenLastCalledWith(0, [1], expect.anything());
    act(() => {
      item(view, '高亮').dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    expect(chosen()).toEqual([0]);
    const entry = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((each) =>
      each.textContent?.startsWith(t.menuItems.delete),
    )!;
    click(entry);
    expect(deleteAnnots).toHaveBeenLastCalledWith(0, [0], expect.anything());
  });

  it('不能动的那一行悬停说原因，工具栏的删除灰着说原因', () => {
    const view = render(<LayersPanel />);
    click(button(view, sign));
    expect(button(view, sign).title).toBe(`${sign}（${FIXED}）`);
    const trash = view.querySelector<HTMLButtonElement>(
      `[aria-label="${t.layers.deleteSelection}"]`,
    )!;
    expect(trash.disabled).toBe(true);
    expect(trash.title).toContain(FIXED);
  });

  it('筛选时按行上的名字找', () => {
    const view = render(<LayersPanel />);
    const input = view.querySelector<HTMLInputElement>('input')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '数量');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(names(view)).toEqual([t.annots.group, note]);
    expect(view.textContent).not.toContain(t.layers.noMatch);
  });

  it('键盘在树里走：组行左键收起、右键展开，上下键走过批注行和对象行', () => {
    const view = render(<LayersPanel />);
    const press = (key: string) =>
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
      });
    const focused = () =>
      document.activeElement?.closest('li')?.querySelector('.mg-layer-name')?.textContent;
    act(() => button(view, t.annots.group).focus());
    press('ArrowDown');
    expect(focused()).toBe(sign);
    press('End');
    expect(focused()).toBe('框');
    press('ArrowUp');
    expect(focused()).toBe('高亮');
    press('ArrowLeft');
    expect(focused()).toBe(t.annots.group);
    press('ArrowLeft');
    expect(names(view)).toEqual([t.annots.group, '框']);
    press('ArrowDown');
    expect(focused()).toBe('框');
    press('Home');
    press('ArrowRight');
    expect(names(view)).toContain(note);
  });
});

describe('选中批注时面板和状态栏', () => {
  it('属性面板写种类、内容开头、位置和大小和那句话，没有输入框', () => {
    act(() => selectAnnots(editorStore, ID, { page: 0, ids: [1] }));
    const view = render(<PropertiesPanel />);
    expect(view.querySelector('.mg-props-name')?.textContent).toBe('便签');
    expect(view.querySelector('.mg-props-meta')?.textContent).toBe(
      format(t.annots.meta, { category: t.annots.category, n: 1 }),
    );
    expect(view.textContent).toContain(format(t.annots.content, { text: '请核对数量' }));
    expect(view.textContent).toContain(t.annots.hint);
    expect([...view.querySelectorAll('dd')].map((dd) => dd.textContent)).toEqual([
      '7.06',
      '14.11',
      '7.06',
      '7.06',
    ]);
    expect(view.querySelector('input')).toBeNull();
  });

  it('不能动的：属性面板写原因', () => {
    act(() => selectAnnots(editorStore, ID, { page: 0, ids: [2] }));
    const view = render(<PropertiesPanel />);
    expect(view.querySelector('.mg-props-readonly')?.textContent).toContain(FIXED);
    expect(view.textContent).toContain(format(t.annots.fieldName, { name: '签收' }));
  });

  it('几个一起：写个数和合起来的框', () => {
    act(() => selectAnnots(editorStore, ID, { page: 0, ids: [0, 1] }));
    const view = render(<PropertiesPanel />);
    expect(view.querySelector('.mg-props-name')?.textContent).toBe(
      format(t.annots.count, { n: 2 }),
    );
    expect([...view.querySelectorAll('dd')].map((dd) => dd.textContent)).toEqual([
      '3.53',
      '3.53',
      '17.64',
      '17.64',
    ]);
  });

  it('信息面板写种类和位置', () => {
    act(() => selectAnnots(editorStore, ID, { page: 0, ids: [1] }));
    const view = render(<InfoPanel />);
    expect(view.textContent).toContain('便签');
    expect(view.textContent).not.toContain(t.info.noSelection);
  });

  it('状态栏说选中了什么', () => {
    const commands = {} as ShellCommands;
    const view = render(
      <ShellContext.Provider value={commands}>
        <StatusBar />
      </ShellContext.Provider>,
    );
    act(() => selectAnnots(editorStore, ID, { page: 0, ids: [1] }));
    const live = () => view.querySelector('[aria-live="polite"]')?.textContent;
    expect(live()).toBe(format(t.annots.selectedOne, { kind: '便签' }));
    act(() => selectAnnots(editorStore, ID, { page: 0, ids: [0, 1] }));
    expect(live()).toBe(format(t.annots.selectedMany, { n: 2 }));
  });
});
