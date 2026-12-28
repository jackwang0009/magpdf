// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import type { CanvasMenu } from '../store/editorStore';
import { CanvasContextMenu } from './CanvasContextMenu';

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
});

interface Setup {
  /** 第一页上的对象 */
  readonly objects?: readonly PageObject[];
  readonly selection?: readonly string[];
  readonly editor?: DocumentEditor;
  readonly run?: (command: string) => void;
}

/** 开一份两页的文档，在上面弹出画布右键菜单。 */
function open(menu: Omit<CanvasMenu, 'documentId' | 'x' | 'y'>, setup: Setup = {}) {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'menu-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      { index: 0, width: 600, height: 800, objects: [...(setup.objects ?? [])] },
      { index: 1, width: 600, height: 800, objects: [] },
    ],
  });
  if (setup.selection) store.getState().setSelection('menu-doc', [...setup.selection]);
  const openPanel = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <CanvasContextMenu
        store={store}
        menu={{ documentId: 'menu-doc', x: 10, y: 10, ...menu }}
        doc={store.getState().documents['menu-doc']!}
        editor={setup.editor}
        canExport={false}
        canExportOriginal={false}
        run={setup.run ?? (() => undefined)}
        paste={() => undefined}
        openPanel={openPanel}
      />,
    ),
  );
  return { store, openPanel };
}

const items = () => [
  ...document.querySelectorAll<HTMLElement>(
    '.mg-canvas-menu [role="menuitem"], .mg-canvas-menu [role="menuitemcheckbox"], .mg-canvas-menu [role="separator"]',
  ),
];
/** 项上的字（不算右边的快捷键） */
const labelOf = (entry: Element) =>
  entry.querySelector('.mg-menu-label')?.textContent ?? entry.textContent;
const item = (label: string) => items().find((entry) => labelOf(entry) === label);
const openSubmenu = (label: string) => act(() => item(label)!.click());

describe('画布右键菜单：光标下的对象', () => {
  const box = { x: 0, y: 0, width: 60, height: 60 };
  const long = '很长的名字'.repeat(10);
  const shape = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
    id,
    type: 'path',
    name: id,
    bbox: box,
    ...extra,
  });

  it('悬停看得到完整的名字，锁着的再写“已锁定”', () => {
    open(
      { objects: ['p0-1', 'p0-2'] },
      { objects: [shape('p0-1', { name: long }), shape('p0-2', { locked: true })] },
    );
    const rows = document.querySelectorAll<HTMLButtonElement>(
      '.mg-canvas-menu-objects [role="menuitemcheckbox"]',
    );
    expect([...rows].map((row) => row.title)).toEqual([long, `p0-2（${t.layers.locked}）`]);
  });
});

describe('画布右键菜单：页面属性', () => {
  it('点在空白处时排在最后、前面一条分隔线；点了打开信息面板、滚到“页面”，说点的那一页', () => {
    const { store, openPanel } = open({ blank: true, at: { page: 1, point: { x: 1, y: 2 } } });
    const all = items();
    expect(all.at(-1)!.textContent).toBe(t.menuItems.pageProperties);
    expect(all.at(-2)!.getAttribute('role')).toBe('separator');
    act(() => item(t.menuItems.pageProperties)!.click());
    expect(openPanel).toHaveBeenCalledWith('info');
    expect(store.getState().pageInfoRequest).toBe(1);
    expect(store.getState().documents['menu-doc']!.currentPage).toBe(1);
  });

  it('点在页面外面的空白处：当前页不变', () => {
    const { store } = open({ blank: true });
    act(() => item(t.menuItems.pageProperties)!.click());
    expect(store.getState().documents['menu-doc']!.currentPage).toBe(0);
    expect(store.getState().pageInfoRequest).toBe(1);
  });

  it('点在对象上的菜单没有这一项', () => {
    open({ blank: false });
    expect(item(t.menuItems.pageProperties)).toBeUndefined();
  });
});

describe('画布右键菜单：按参数重新生成', () => {
  const box = { x: 0, y: 0, width: 60, height: 60 };
  const component = (id: string, modified: boolean): PageObject => ({
    id,
    type: 'component',
    name: '二维码',
    bbox: box,
    component: {
      kind: 'qr',
      values: { content: 'A1', size: 60 },
      ...(modified ? { modified: true } : {}),
    },
  });
  const objects = [component('p0-1', true), component('p0-2', false)];
  /** 修改入口：记下 comp.update 发了什么 */
  const editorRecording = (updates: [string, unknown][]) =>
    ({
      updateComponent: (id: string, values: unknown) => updates.push([id, values]),
    }) as unknown as DocumentEditor;

  it('只选中一个改过的组件时多这一项，点了发一个什么参数都不改的 comp.update', () => {
    const updates: [string, unknown][] = [];
    open({ blank: false }, { objects, selection: ['p0-1'], editor: editorRecording(updates) });
    act(() => item(t.menuItems.regenerateComponent)!.click());
    expect(updates).toEqual([['p0-1', {}]]);
  });

  it('没改过的组件、一次选中几个时没有这一项', () => {
    open({ blank: false }, { objects, selection: ['p0-2'], editor: editorRecording([]) });
    expect(item(t.menuItems.regenerateComponent)).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();
    open({ blank: false }, { objects, selection: ['p0-1', 'p0-2'], editor: editorRecording([]) });
    expect(item(t.menuItems.regenerateComponent)).toBeUndefined();
  });
});

describe('画布右键菜单：设为不打印', () => {
  const box = { x: 0, y: 0, width: 60, height: 60 };
  const shape = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
    id,
    type: 'path',
    name: id,
    bbox: box,
    ...extra,
  });

  it('选中的里有没设的写“设为不打印”，全是时写“恢复打印”；点了走对象菜单那条命令', () => {
    const run = vi.fn();
    open(
      { blank: false },
      {
        objects: [shape('p0-1', { noPrint: true }), shape('p0-2')],
        selection: ['p0-1', 'p0-2'],
        run,
      },
    );
    expect(item(t.menuItems.restorePrint)).toBeUndefined();
    act(() => item(t.menuItems.setNoPrint)!.click());
    expect(run).toHaveBeenCalledWith('object.togglePrint');
    act(() => root?.unmount());
    container?.remove();
    open({ blank: false }, { objects: [shape('p0-1', { noPrint: true })], selection: ['p0-1'] });
    expect(item(t.menuItems.restorePrint)).toBeDefined();
    expect(item(t.menuItems.setNoPrint)).toBeUndefined();
  });

  it('套打底图灰着、悬停写原因', () => {
    open(
      { blank: false },
      { objects: [shape('p0-1', { backdrop: true, locked: true })], selection: ['p0-1'] },
    );
    const entry = item(t.menuItems.setNoPrint) as HTMLButtonElement;
    expect(entry.disabled).toBe(true);
    expect(entry.title).toBe(`${t.commandHints['object.togglePrint']}\n${t.noPrint.backdrop}`);
  });
});

describe('画布右键菜单：原位粘贴、旋转、拆开内容组、编辑参数', () => {
  const box = { x: 0, y: 0, width: 60, height: 60 };
  const qr = (
    id: string,
    extra: Partial<NonNullable<PageObject['component']>> = {},
  ): PageObject => ({
    id,
    type: 'component',
    name: '二维码',
    bbox: box,
    component: { kind: 'qr', values: { content: 'A1', size: 60 }, ...extra },
  });
  const form: PageObject = { id: 'p0-3', type: 'form', name: '内容组', bbox: box };
  const editor = {
    pasteObjects: () => undefined,
    explodeForm: () => undefined,
    transformObjects: () => undefined,
  } as unknown as DocumentEditor;
  const button = (label: string) => item(label) as HTMLButtonElement | undefined;
  const labels = () => items().map(labelOf);

  it('粘贴后面是原位粘贴（灰不灰一样）；“变换”里翻转后面是三个旋转，点了走对象菜单的命令', () => {
    const run: string[] = [];
    open(
      { blank: false },
      { objects: [qr('p0-1')], selection: ['p0-1'], editor, run: (id) => run.push(id) },
    );
    const all = labels();
    expect(all[all.indexOf(t.menuItems.paste) + 1]).toBe(t.menuItems.pasteInPlace);
    expect(button(t.menuItems.pasteInPlace)!.disabled).toBe(button(t.menuItems.paste)!.disabled);
    expect(button(t.transform.rotateLeft)).toBeUndefined();
    openSubmenu(t.transform.menu);
    const sub = labels();
    const flip = sub.indexOf(t.transform.flipVertical);
    // 翻转和旋转之间隔一条分隔线
    expect(sub.slice(flip + 1, flip + 5)).toEqual([
      '',
      t.transform.rotateRight,
      t.transform.rotateLeft,
      t.transform.rotateHalf,
    ]);
    act(() => button(t.transform.rotateLeft)!.click());
    expect(run).toEqual(['object.rotateLeft']);
  });

  it('空白处的菜单也有原位粘贴，没有别的几项', () => {
    open({ blank: true }, { editor });
    expect(button(t.menuItems.pasteInPlace)!.disabled).toBe(false);
    expect(item(t.transform.menu)).toBeUndefined();
    expect(item(t.menuItems.editComponentParams)).toBeUndefined();
  });

  it('正好选中一个内容组才有“拆开内容组”', () => {
    const run: string[] = [];
    open(
      { blank: false },
      { objects: [form], selection: ['p0-3'], editor, run: (id) => run.push(id) },
    );
    act(() => button(t.menuItems.explodeForm)!.click());
    expect(run).toEqual(['object.explodeForm']);
    act(() => root?.unmount());
    container?.remove();
    open({ blank: false }, { objects: [form, qr('p0-1')], selection: ['p0-1', 'p0-3'], editor });
    expect(item(t.menuItems.explodeForm)).toBeUndefined();
  });

  it('正好选中一个组件时“编辑参数…”：打开属性面板、请它滚过去；太新的灰着写原因', () => {
    const { store, openPanel } = open(
      { blank: false },
      { objects: [qr('p0-1')], selection: ['p0-1'], editor },
    );
    act(() => button(t.menuItems.editComponentParams)!.click());
    expect(openPanel).toHaveBeenCalledWith('properties');
    expect(store.getState().componentParamsRequest).toBe(1);
    act(() => root?.unmount());
    container?.remove();
    open(
      { blank: false },
      { objects: [qr('p0-2', { tooNew: true })], selection: ['p0-2'], editor },
    );
    expect(button(t.menuItems.editComponentParams)!.disabled).toBe(true);
    expect(button(t.menuItems.editComponentParams)!.title).toBe(t.properties.tooNew);
  });
});
