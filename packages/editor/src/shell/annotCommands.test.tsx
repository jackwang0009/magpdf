// @vitest-environment jsdom
// 选中批注时菜单栏、画布右键菜单、选项栏：只对对象有意义的灰着说原因，删除能用；不能动的删除也灰着。
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageAnnot } from '../document/annots';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import { selectAnnots } from '../store/annots';
import { editorStore } from '../store/editorStore';
import { CanvasContextMenu } from './CanvasContextMenu';
import { commandTitle } from './commandHint';
import { EditorHostContext } from './editorHost';
import type { EditorHost } from './editorHost';
import { MenuBar } from './MenuBar';
import { OptionsBar } from './OptionsBar';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'annot-menu-doc';
const FIXED = 'XFA 表单的域不能移动、删除';
const object: PageObject = {
  id: 'p0-1',
  type: 'path',
  name: '框',
  bbox: { x: 0, y: 0, width: 100, height: 100 },
};
const annots: PageAnnot[] = [
  { id: 0, kind: 'stamp', bbox: { x: 10, y: 10, width: 40, height: 20 } },
  {
    id: 1,
    kind: 'widget',
    field: 'text',
    text: 'qty',
    bbox: { x: 60, y: 10, width: 40, height: 20 },
    fixed: FIXED,
  },
];

const editor = {
  group: vi.fn(),
  copyObjects: vi.fn(),
  duplicateObjects: vi.fn(),
  setMeta: vi.fn(),
  pasteObjects: vi.fn(),
  transformObjects: vi.fn(),
  reorder: vi.fn(),
} as unknown as DocumentEditor;
const host: EditorHost = {
  openDocument: () => Promise.resolve(),
  tileProvider: () => undefined,
  documentEditor: () => editor,
  onNotice: () => () => undefined,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  editorStore.getState().openDocument({
    id: ID,
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, key: 10, width: 600, height: 800, objects: [object] }],
  });
  editorStore.getState().setPageAnnots(ID, 10, { version: 0, annots });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument(ID);
});

function render(node: ReactNode): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={{ run: () => true } as unknown as ShellCommands}>
        <EditorHostContext.Provider value={host}>{node}</EditorHostContext.Provider>
      </ShellContext.Provider>,
    ),
  );
  return container;
}

const choose = (ids: number[]) => act(() => selectAnnots(editorStore, ID, { page: 0, ids }));

function openMenu(view: HTMLElement, label: string) {
  const menu = [...view.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === label,
  )!;
  act(() => menu.click());
}

const menuItem = (view: HTMLElement, label: string) =>
  [...view.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === label,
  )!;

describe('选中批注时的菜单栏', () => {
  const menuBar = () => <MenuBar workspace="freight" showRulers showFrameStats={false} />;

  it('编辑菜单：剪切、复制灰着说只能移动删除，删除能用，取消选择能用', () => {
    choose([0]);
    const view = render(menuBar());
    openMenu(view, t.menu.edit);
    for (const [label, command] of [
      [t.menuItems.cut, 'edit.cut'],
      [t.menuItems.copy, 'edit.copy'],
    ] as const) {
      expect(menuItem(view, label).disabled).toBe(true);
      expect(menuItem(view, label).title).toBe(commandTitle(command, t.annots.objectsOnly));
    }
    expect(menuItem(view, t.menuItems.delete).disabled).toBe(false);
    expect(menuItem(view, t.menuItems.deselect).disabled).toBe(false);
    expect(menuItem(view, t.menuItems.paste).disabled).toBe(false);
  });

  it('对象菜单里只对对象有意义的都灰着说同一句；对齐到哪照样能换', () => {
    choose([0]);
    const view = render(menuBar());
    openMenu(view, t.menu.object);
    for (const [label, command] of [
      [t.menuItems.duplicate, 'object.duplicate'],
      [t.menuItems.setNoPrint, 'object.togglePrint'],
      [t.menuItems.group, 'object.group'],
      [t.menuItems.bringToFront, 'object.bringToFront'],
      [t.menuItems.exportImages, 'object.exportImages'],
    ] as const) {
      expect(menuItem(view, label).disabled).toBe(true);
      expect(menuItem(view, label).title).toBe(commandTitle(command, t.annots.objectsOnly));
    }
  });

  it('不能动的：删除灰着说原因', () => {
    choose([1]);
    const view = render(menuBar());
    openMenu(view, t.menu.edit);
    expect(menuItem(view, t.menuItems.delete).disabled).toBe(true);
    expect(menuItem(view, t.menuItems.delete).title).toBe(commandTitle('edit.delete', FIXED));
  });
});

describe('选中批注时的选项栏', () => {
  it('对齐、分布、位置和大小灰着说原因', () => {
    choose([0]);
    const view = render(<OptionsBar />);
    const align = view.querySelector<HTMLButtonElement>(`[aria-label="${t.options.alignLeft}"]`)!;
    expect(align.disabled).toBe(true);
    expect(align.title).toContain(t.annots.objectsOnly);
    const x = view.querySelector<HTMLInputElement>(`[aria-label="${t.options.selectionX}"]`)!;
    expect(x.disabled).toBe(true);
    expect(x.title).toBe(t.annots.objectsOnly);
  });
});

describe('选中批注时的画布右键菜单', () => {
  const contextMenu = (ids: number[]) => {
    choose(ids);
    const run = vi.fn();
    render(
      <CanvasContextMenu
        store={editorStore}
        menu={{
          documentId: ID,
          x: 10,
          y: 10,
          annots: ids,
          objects: ['p0-1'],
          blank: false,
          at: { page: 0, point: { x: 20, y: 20 } },
        }}
        doc={editorStore.getState().documents[ID]!}
        editor={editor}
        canExport
        canExportOriginal
        run={run}
        paste={() => undefined}
        openPanel={() => undefined}
      />,
    );
    return run;
  };
  const labels = () =>
    [...document.querySelectorAll('.mg-canvas-menu .mg-menu-label')].map(
      (label) => label.textContent,
    );

  it('指针下的批注排在对象前面，下面只有删除', () => {
    const run = contextMenu([0]);
    expect(labels()).toEqual(['图章', '框', t.menuItems.delete]);
    act(() =>
      document
        .querySelectorAll<HTMLButtonElement>('.mg-canvas-menu .mg-menu-label')[2]!
        .closest('button')!
        .click(),
    );
    expect(run).toHaveBeenCalledWith('edit.delete');
  });

  it('不能动的：清单里悬停写原因，删除灰着说原因', () => {
    contextMenu([1]);
    const [annot] = document.querySelectorAll<HTMLButtonElement>(
      '.mg-canvas-menu-objects [role="menuitemcheckbox"]',
    );
    expect(annot!.title).toBe(`表单域（文本框）：qty（${FIXED}）`);
    const remove = [...document.querySelectorAll<HTMLButtonElement>('.mg-canvas-menu button')].at(
      -1,
    )!;
    expect(remove.disabled).toBe(true);
    expect(remove.title).toBe(commandTitle('edit.delete', FIXED));
  });
});
