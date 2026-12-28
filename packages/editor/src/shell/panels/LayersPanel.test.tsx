// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DocumentEditor } from '../../document/documentEditor';
import type { PageObject } from '../../document/types';
import type { ZOrderTarget } from '../../document/zOrder';
import { format, t } from '../../i18n';
import { readStamp } from '../../store/barcodeReads';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { LayersPanel } from './LayersPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const box = { x: 0, y: 0, width: 10, height: 10 };
/** 从下到上：框 a、文字 b、框 c */
const objects: PageObject[] = [
  { id: 'a', type: 'path', name: '框 a', bbox: box },
  { id: 'b', type: 'text', name: '标题 b', bbox: box },
  { id: 'c', type: 'path', name: '框 c', bbox: box },
];

function openDoc(overlayOnly = false) {
  editorStore.getState().openDocument({
    id: 'layers-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        index: 0,
        width: 600,
        height: 800,
        objects,
        ...(overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
      },
    ],
  });
}

beforeEach(() => openDoc());

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument('layers-doc');
});

function render(host: EditorHost | null = null): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <LayersPanel />
      </EditorHostContext.Provider>,
    ),
  );
  return container;
}

const rows = (view: HTMLElement) =>
  [...view.querySelectorAll<HTMLElement>('.mg-layer-name')].map((name) => name.textContent);
const row = (view: HTMLElement, name: string) =>
  [...view.querySelectorAll<HTMLLIElement>('.mg-layers li')].find(
    (li) => li.querySelector('.mg-layer-name')?.textContent === name,
  )!;
const order = () =>
  editorStore.getState().documents['layers-doc']!.snapshot.pages[0]!.objects.map((o) => o.id);

/** 拖放事件：jsdom 没有 DragEvent，用普通事件带上 clientY；行的位置按 top 100、高 20 算。 */
function fire(target: Element, type: string, clientY = 0) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clientY', { value: clientY });
  act(() => {
    target.dispatchEvent(event);
  });
}
function drag(view: HTMLElement, from: string, to: string, above: boolean) {
  const target = row(view, to);
  target.getBoundingClientRect = () => ({ top: 100, height: 20 }) as DOMRect;
  const handle = row(view, from).querySelector('button.mg-layer')!;
  fire(handle, 'dragstart');
  const y = above ? 104 : 116;
  fire(target, 'dragover', y);
  fire(target, 'drop', y);
  fire(handle, 'dragend');
}

function recordingHost() {
  const calls: [readonly string[], ZOrderTarget][] = [];
  const deletions: (readonly string[])[] = [];
  const editor: DocumentEditor = {
    transformObjects: () => undefined,
    deleteObjects: (ids) => deletions.push(ids),
    placeComponent: () => undefined,
    updateComponent: () => undefined,
    readText: () => Promise.resolve(null),
    setText: () => undefined,
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
    setFill: () => undefined,
    reorder: (ids, op) => calls.push([ids, op]),
    undo: () => undefined,
    redo: () => undefined,
    jumpHistory: () => undefined,
  };
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
  };
  return { host, calls, deletions };
}

describe('图层面板：筛选', () => {
  it('按名字或种类筛，大小写不分；对不上时说一声；Esc 清掉', () => {
    const view = render();
    expect(rows(view)).toEqual(['框 c', '标题 b', '框 a']);
    const input = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
    const type = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    type('框');
    expect(rows(view)).toEqual(['框 c', '框 a']);
    type(t.objectTypes.text);
    expect(rows(view)).toEqual(['标题 b']);
    type('没有这个');
    expect(rows(view)).toEqual([]);
    expect(view.textContent).toContain(t.layers.noMatch);
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(rows(view)).toHaveLength(3);
  });
});

describe('图层面板：拖动改层级', () => {
  it('模拟文档：框 a 拖到框 c 上面，到了最上面；拖到标题 b 下面，回到最下面', () => {
    const view = render();
    drag(view, '框 a', '框 c', true);
    expect(order()).toEqual(['b', 'c', 'a']);
    expect(editorStore.getState().documents['layers-doc']!.selection).toEqual(['a']);
    drag(view, '框 a', '标题 b', false);
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('引擎的文档：交给修改入口，带的是没被拖的对象里数的位置；选中的几行一起拖', () => {
    const { host, calls } = recordingHost();
    const view = render(host);
    drag(view, '框 a', '框 c', true);
    act(() => editorStore.getState().setSelection('layers-doc', ['a', 'b']));
    drag(view, '标题 b', '框 c', false);
    expect(calls).toEqual([
      [['a'], { index: 2 }],
      [['a', 'b'], { index: 0 }],
    ]);
    // 界面上不先改，新顺序随对象列表回来
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('隐藏、锁定的行变灰，点不了、拖不动；开关再点一下恢复；隐藏、锁定的从选区里去掉', () => {
    act(() => editorStore.getState().setSelection('layers-doc', ['a', 'b']));
    const view = render();
    const toggle = (name: string, which: 0 | 1) =>
      row(view, name).querySelectorAll<HTMLButtonElement>('.mg-layer-toggle')[which]!;
    act(() => toggle('框 a', 0).click());
    act(() => toggle('标题 b', 1).click());
    const state = () => editorStore.getState().documents['layers-doc']!;
    expect(state().hidden).toEqual(['a']);
    expect(state().locked).toEqual(['b']);
    expect(state().selection).toEqual([]);
    expect(toggle('框 a', 0).getAttribute('aria-pressed')).toBe('false');
    expect(row(view, '框 a').querySelector('button.mg-layer')).toBeNull();
    // 名字占满了整行，提示要写在它上面才看得到
    expect(row(view, '框 a').querySelector<HTMLElement>('.mg-layer-name')!.title).toBe(
      `框 a（${t.layers.hidden}）`,
    );
    expect(row(view, '标题 b').querySelector('.mg-layer-locked')).not.toBeNull();
    expect(view.querySelectorAll('button[draggable="true"]')).toHaveLength(1);

    act(() => toggle('框 a', 0).click());
    act(() => toggle('标题 b', 1).click());
    expect(state().hidden).toEqual([]);
    expect(state().locked).toEqual([]);
    expect(view.querySelectorAll('button[draggable="true"]')).toHaveLength(3);
  });

  it('只能叠加内容的页、筛选的时候不能拖', () => {
    editorStore.getState().closeDocument('layers-doc');
    openDoc(true);
    let view = render();
    expect(view.querySelector('button[draggable="true"]')).toBeNull();
    act(() => root?.unmount());
    container?.remove();

    editorStore.getState().closeDocument('layers-doc');
    openDoc();
    view = render();
    expect(view.querySelectorAll('button[draggable="true"]')).toHaveLength(3);
    const input = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, '框');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(view.querySelector('button[draggable="true"]')).toBeNull();
  });
});

/** 右键菜单项上的字（不算右边的快捷键） */
const labelOf = (item: Element) => item.querySelector('.mg-menu-label')?.textContent;

/** 右键菜单里叫这个名字的一项；没有这一项时是 undefined。 */
const menuItem = (label: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => labelOf(item) === label,
  );

describe('图层面板：右键删除', () => {
  const deleteButton = () => menuItem(t.menuItems.delete)!;

  it('右键未选中的行时删这行，原来选中的对象不在命令里', () => {
    const { host, deletions } = recordingHost();
    act(() => editorStore.getState().setSelection('layers-doc', ['a']));
    const view = render(host);
    fire(row(view, '标题 b'), 'contextmenu');
    expect(editorStore.getState().documents['layers-doc']!.selection).toEqual(['b']);
    act(() => deleteButton().click());
    expect(deletions).toEqual([['b']]);
    expect(menuItem(t.menuItems.delete)).toBeUndefined();
  });

  it('右键选中的行：选区不动，删除对选中的全部起作用', () => {
    const { host, deletions } = recordingHost();
    act(() => editorStore.getState().setSelection('layers-doc', ['a', 'c']));
    const view = render(host);
    fire(row(view, '框 c'), 'contextmenu');
    expect(editorStore.getState().documents['layers-doc']!.selection).toEqual(['a', 'c']);
    act(() => deleteButton().click());
    expect(deletions).toEqual([['a', 'c']]);
  });

  it('锁定、隐藏或只能叠加页的原有对象不能删，同页新置入的组件可以删', () => {
    const { host, deletions } = recordingHost();
    act(() => {
      const state = editorStore.getState();
      state.setLocked('layers-doc', ['a'], true);
      state.setHidden('layers-doc', ['b'], true);
      state.placeComponent('layers-doc', 0, 'code128', { x: 30, y: 40 });
    });
    const view = render(host);
    for (const name of ['框 a', '标题 b']) {
      fire(row(view, name), 'contextmenu');
      expect(deleteButton().disabled).toBe(true);
      act(() => deleteButton().click());
    }
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['layers-doc']!.snapshot;
      state.updateSnapshot('layers-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' } }],
      });
    });
    fire(row(view, '框 c'), 'contextmenu');
    expect(deleteButton().disabled).toBe(true);
    act(() => deleteButton().click());
    expect(deletions).toEqual([]);

    const added = editorStore
      .getState()
      .documents['layers-doc']!.snapshot.pages[0]!.objects.at(-1)!;
    fire(row(view, added.name), 'contextmenu');
    expect(deleteButton().disabled).toBe(false);
    act(() => deleteButton().click());
    expect(deletions).toEqual([[added.id]]);
  });

  it('按 Esc 收起菜单并把焦点还给图层行，点菜单外也会收起', () => {
    const view = render();
    const opener = row(view, '框 a').querySelector('button.mg-layer')!;
    fire(opener, 'contextmenu');
    act(() =>
      deleteButton().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(menuItem(t.menuItems.delete)).toBeUndefined();
    expect(document.activeElement).toBe(opener);
    fire(opener, 'contextmenu');
    fire(document.body, 'pointerdown');
    expect(menuItem(t.menuItems.delete)).toBeUndefined();
    expect(order()).toEqual(['a', 'b', 'c']);
  });
});

it('工具栏只删除当前筛选列表里选中的图层', () => {
  act(() => editorStore.getState().setSelection('layers-doc', ['a', 'b']));
  const view = render();
  const filter = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  const remove = view.querySelector<HTMLButtonElement>(
    'button[aria-label="' + t.layers.deleteSelection + '"]',
  )!;
  act(() => {
    setter.call(filter, '框');
    filter.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(remove.disabled).toBe(false);
  act(() => remove.click());
  expect(order()).toEqual(['b', 'c']);
  expect(remove.disabled).toBe(true);
});

describe('图层面板：骑缝章的分片', () => {
  /** 骑缝章的一条分片：图片印章，名字是文件名（各条都一样） */
  function part(id: string, index: number): PageObject {
    return {
      id,
      type: 'image',
      name: '公章.png',
      bbox: box,
      image: {
        kind: 'seal',
        name: '公章.png',
        pixelWidth: 10,
        pixelHeight: 10,
        dpi: 72,
        seam: { group: 'seam-1', index, count: 5 },
      },
    };
  }

  /** 第 1 页上从下到上是：框 a、第 2 条、第 3 条 */
  function showParts() {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['layers-doc']!.snapshot;
      state.updateSnapshot('layers-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: [objects[0]!, part('s2', 2), part('s3', 3)] }],
      });
    });
  }

  const trash = (view: HTMLElement) =>
    view.querySelector<HTMLButtonElement>(`button[aria-label="${t.layers.deleteSelection}"]`)!;
  const question = () => editorStore.getState().seamDeleteQuestion;

  it('分片的名字写“骑缝章 第几条/一共几条”，各条分得出来；按这个名字也筛得出来', () => {
    showParts();
    const view = render();
    expect(rows(view)).toEqual(['骑缝章 3/5', '骑缝章 2/5', '框 a']);
    const input = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, '骑缝章 2');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rows(view)).toEqual(['骑缝章 2/5']);
    // 文件名不再是图层的名字
    act(() => {
      setter.call(input, '公章.png');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rows(view)).toEqual([]);
  });

  it('工具栏的删除：选中的有分片就不马上删，先问；问题里记着要删的对象', () => {
    showParts();
    const { host, deletions } = recordingHost();
    act(() => editorStore.getState().setSelection('layers-doc', ['s2']));
    const view = render(host);
    act(() => trash(view).click());
    expect(deletions).toEqual([]);
    expect(question()).toEqual({ documentId: 'layers-doc', ids: ['s2'], parts: 1 });
    expect(rows(view)).toHaveLength(3);
    expect(editorStore.getState().documents['layers-doc']!.selection).toEqual(['s2']);
  });

  it('分片和别的图层一起选中：整批都先问，分片数只算分片', () => {
    showParts();
    const { host, deletions } = recordingHost();
    act(() => editorStore.getState().setSelection('layers-doc', ['a', 's2', 's3']));
    const view = render(host);
    act(() => trash(view).click());
    expect(deletions).toEqual([]);
    expect(question()?.parts).toBe(2);
    expect([...(question()?.ids ?? [])].sort()).toEqual(['a', 's2', 's3']);
  });

  it('右键菜单里的删除：点在分片上也先问；点在别的图层上照旧马上删', () => {
    showParts();
    const { host, deletions } = recordingHost();
    const view = render(host);
    const deleteItem = () => menuItem(t.menuItems.delete)!;
    fire(row(view, '骑缝章 2/5'), 'contextmenu');
    act(() => deleteItem().click());
    expect(deletions).toEqual([]);
    expect(question()).toEqual({ documentId: 'layers-doc', ids: ['s2'], parts: 1 });
    editorStore.getState().setSeamDeleteQuestion(null);

    fire(row(view, '框 a'), 'contextmenu');
    act(() => deleteItem().click());
    expect(deletions).toEqual([['a']]);
    expect(question()).toBeNull();
  });

  it('模拟文档（没有修改入口）里也先问，问的时候对象还在', () => {
    showParts();
    act(() => editorStore.getState().setSelection('layers-doc', ['s3']));
    const view = render();
    act(() => trash(view).click());
    expect(question()).toEqual({ documentId: 'layers-doc', ids: ['s3'], parts: 1 });
    expect(rows(view)).toHaveLength(3);
  });
});

describe('图层面板：右键拆开内容组', () => {
  /** 从下到上：内容组 f1、路径 a、识别出来的文字层 o1、内容组 f2 */
  const withForms = (overlayOnly = false) =>
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['layers-doc']!.snapshot;
      const { overlayOnly: _before, ...page } = snapshot.pages[0]!;
      state.updateSnapshot('layers-doc', {
        ...snapshot,
        pages: [
          {
            ...page,
            ...(overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
            objects: [
              { id: 'f1', type: 'form', name: '内容组 1', bbox: box },
              { id: 'a', type: 'path', name: '框 a', bbox: box },
              { id: 'o1', type: 'form', name: '文字层', bbox: box, ocrText: true },
              { id: 'f2', type: 'form', name: '内容组 2', bbox: box },
            ],
          },
        ],
      });
    });
  /** 宿主：修改入口会拆开内容组，记下收到的对象 */
  function explodingHost() {
    const explodes: string[] = [];
    const { host } = recordingHost();
    host.documentEditor('layers-doc')!.explodeForm = (id) => explodes.push(id);
    return { host, explodes };
  }
  const items = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  const explodeItem = () => items().find((i) => labelOf(i) === t.menuItems.explodeForm);

  it('右键内容组：菜单里除了删除还有“拆开内容组”，点了拆开这个内容组并收起菜单', () => {
    withForms();
    const { host, explodes } = explodingHost();
    const view = render(host);
    fire(row(view, '内容组 1'), 'contextmenu');
    expect(items().map(labelOf)).toEqual([
      t.menuItems.cut,
      t.menuItems.copy,
      t.menuItems.paste,
      t.menuItems.delete,
      t.layers.lockLayer,
      t.menuItems.setNoPrint,
      t.layers.rename,
      t.menuItems.group,
      t.menuItems.ungroup,
      t.menuItems.explodeForm,
      t.menuItems.clipMenu,
      t.menuItems.exportImages,
    ]);
    expect(explodeItem()!.disabled).toBe(false);
    act(() => explodeItem()!.click());
    expect(explodes).toEqual(['f1']);
    expect(editorStore.getState().statusMessage?.text).toBe(t.form.exploding);
    expect(items()).toEqual([]);
  });

  it('右键别的对象（路径、识别出来的文字层）：灰着，点了没反应', () => {
    withForms();
    const { host, explodes } = explodingHost();
    const view = render(host);
    for (const name of ['框 a', '文字层']) {
      fire(row(view, name), 'contextmenu');
      expect(explodeItem()!.disabled).toBe(true);
      act(() => explodeItem()!.click());
    }
    expect(explodes).toEqual([]);
  });

  it('图层面板里锁定、隐藏的内容组：灰着', () => {
    withForms();
    act(() => {
      const state = editorStore.getState();
      state.setLocked('layers-doc', ['f1'], true);
      state.setHidden('layers-doc', ['f2'], true);
    });
    const { host, explodes } = explodingHost();
    const view = render(host);
    for (const name of ['内容组 1', '内容组 2']) {
      fire(row(view, name), 'contextmenu');
      expect(explodeItem()!.disabled).toBe(true);
      act(() => explodeItem()!.click());
    }
    expect(explodes).toEqual([]);
  });

  it('只能叠加内容的页、模拟文档（没有修改入口）：灰着', () => {
    withForms(true);
    const { host, explodes } = explodingHost();
    let view = render(host);
    fire(row(view, '内容组 1'), 'contextmenu');
    expect(explodeItem()!.disabled).toBe(true);
    act(() => explodeItem()!.click());
    expect(explodes).toEqual([]);
    act(() => root?.unmount());
    container?.remove();

    withForms(false);
    view = render();
    fire(row(view, '内容组 1'), 'contextmenu');
    expect(explodeItem()!.disabled).toBe(true);
  });
});

describe('图层面板：右键导出为图片', () => {
  const exportItem = () =>
    [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (found) => labelOf(found) === t.menuItems.exportImages,
    )!;
  const asked = () => editorStore.getState().exportTarget;
  function exportingHost() {
    const { host } = recordingHost();
    return { ...host, exportImages: () => Promise.resolve(null) };
  }
  afterEach(() => act(() => editorStore.getState().setExportTarget(null)));

  it('点在选中的行上导出选中的全部，点在别的行上改选它；点了收起菜单、记下要导出谁', () => {
    act(() => editorStore.getState().setSelection('layers-doc', ['a', 'c']));
    const view = render(exportingHost());
    fire(row(view, '框 a'), 'contextmenu');
    expect(editorStore.getState().documents['layers-doc']!.selection).toEqual(['a', 'c']);
    act(() => exportItem().click());
    expect(asked()).toEqual({
      documentId: 'layers-doc',
      kind: 'objects',
      page: 0,
      ids: ['a', 'c'],
    });
    expect(exportItem()).toBeUndefined();
    act(() => editorStore.getState().setExportTarget(null));

    fire(row(view, '标题 b'), 'contextmenu');
    expect(editorStore.getState().documents['layers-doc']!.selection).toEqual(['b']);
    act(() => exportItem().click());
    expect(asked()).toMatchObject({ ids: ['b'] });
  });

  it('锁定的行能导出；隐藏的行灰着；宿主不能导出、模拟文档（没有修改入口）灰着', () => {
    act(() => {
      const state = editorStore.getState();
      state.setLocked('layers-doc', ['a'], true);
      state.setHidden('layers-doc', ['b'], true);
    });
    let view = render(exportingHost());
    fire(row(view, '框 a'), 'contextmenu');
    expect(exportItem().disabled).toBe(false);
    fire(row(view, '标题 b'), 'contextmenu');
    expect(exportItem().disabled).toBe(true);
    act(() => exportItem().click());
    expect(asked()).toBeNull();
    act(() => root?.unmount());
    container?.remove();

    view = render(recordingHost().host);
    fire(row(view, '框 c'), 'contextmenu');
    expect(exportItem().disabled).toBe(true);
    act(() => root?.unmount());
    container?.remove();

    view = render();
    fire(row(view, '框 c'), 'contextmenu');
    expect(exportItem().disabled).toBe(true);
  });
});

describe('图层面板：右键剪切路径', () => {
  /** 从下到上：色块 a、已经剪过的文字 t、形状 s */
  const clipObjects: PageObject[] = [
    { id: 'a', type: 'path', name: '色块', bbox: box },
    { id: 't', type: 'text', name: '收货人', bbox: box, clipped: true },
    { id: 's', type: 'path', name: '椭圆', bbox: box },
  ];
  beforeEach(() => {
    const state = editorStore.getState();
    const snapshot = state.documents['layers-doc']!.snapshot;
    state.updateSnapshot('layers-doc', {
      ...snapshot,
      pages: [{ ...snapshot.pages[0]!, objects: clipObjects }],
    });
  });
  /** 宿主：修改入口会剪切，记下收到的参数 */
  function clippingHost() {
    const calls: [readonly string[], string | null][] = [];
    const { host } = recordingHost();
    host.documentEditor('layers-doc')!.setClip = (ids, shape) => calls.push([ids, shape]);
    return { host, calls };
  }
  const item = (label: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (found) => labelOf(found) === label,
    )!;
  /** 剪切的两项在“剪切路径”下一级里：先展开它 */
  const openClip = () => act(() => item(t.menuItems.clipMenu).click());
  const clip = () => item(t.menuItems.clipWithShape);
  const release = () => item(t.menuItems.releaseClip);
  const selection = () => editorStore.getState().documents['layers-doc']!.selection;

  it('右键多选里的一行：选区不动，“用最上面的形状剪切”剪选中的那几个', () => {
    act(() => editorStore.getState().setSelection('layers-doc', ['a', 's']));
    const { host, calls } = clippingHost();
    const view = render(host);
    fire(row(view, '色块'), 'contextmenu');
    expect(selection()).toEqual(['a', 's']);
    openClip();
    expect([clip().disabled, clip().title]).toEqual([
      false,
      t.commandHints['object.clipWithShape'],
    ]);
    act(() => clip().click());
    expect(calls).toEqual([[['a'], 's']]);
    expect(editorStore.getState().statusMessage?.text).toBe(t.clip.clipping);
    expect(clip()).toBeUndefined();
  });

  it('只对着一行（没有多选）时剪切灰着、悬停写原因；“去掉剪切”对点的那一行', () => {
    const { host, calls } = clippingHost();
    const view = render(host);
    fire(row(view, '椭圆'), 'contextmenu');
    openClip();
    expect([clip().disabled, clip().title]).toEqual([
      true,
      `${t.commandHints['object.clipWithShape']}\n${t.clip.selectTwo}`,
    ]);
    expect([release().disabled, release().title]).toEqual([
      true,
      `${t.commandHints['object.releaseClip']}\n${t.clip.notClipped}`,
    ]);
    act(() => clip().click());
    fire(row(view, '收货人'), 'contextmenu');
    openClip();
    expect(release().disabled).toBe(false);
    act(() => release().click());
    expect(calls).toEqual([[['t'], null]]);
  });

  it('模拟文档（没有修改入口）：两项都灰着', () => {
    act(() => editorStore.getState().setSelection('layers-doc', ['a', 's']));
    const view = render();
    fire(row(view, '色块'), 'contextmenu');
    openClip();
    expect([clip().disabled, release().disabled]).toEqual([true, true]);
  });
});

describe('图层面板：套打字段', () => {
  const field = (id: string, name: string | undefined, overflow: boolean): PageObject => ({
    id,
    type: 'component',
    name: '文本',
    bbox: box,
    component: {
      kind: 'text',
      values: { content: '收货人', size: 12, extra: { boxWidth: 100, overflow: 'warn' } },
      box: { size: 12, overflow, scale: 1 },
      ...(name ? { field: { name } } : {}),
    },
  });

  it('起了名字的字段显示名字，按名字也筛得出来；框里放不下的名字标红、悬停说原因', () => {
    editorStore.getState().updateSnapshot('layers-doc', {
      ...editorStore.getState().documents['layers-doc']!.snapshot,
      pages: [
        {
          index: 0,
          width: 600,
          height: 800,
          objects: [field('x', '收货人', false), field('y', undefined, true)],
        },
      ],
    });
    const view = render();
    expect(rows(view)).toEqual(['文本', '收货人']);
    const name = (label: string) => row(view, label).querySelector<HTMLElement>('.mg-layer-name')!;
    expect(name('收货人').classList.contains('mg-bad')).toBe(false);
    expect(name('文本').classList.contains('mg-bad')).toBe(true);
    expect(name('文本').title).toBe(`文本（${t.field.overflowed}）`);
  });
});

describe('图层面板：套打底图', () => {
  /** 会话给出的样子：铺满页面、锁定、点不到，在最下面 */
  const backdrop: PageObject = {
    id: 'bg',
    type: 'image',
    name: t.overlay.backdropName,
    bbox: box,
    locked: true,
    pickable: false,
    backdrop: true,
  };
  beforeEach(() => {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['layers-doc']!.snapshot;
      state.updateSnapshot('layers-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: [backdrop, ...objects] }],
      });
    });
  });
  const backdropRow = (view: HTMLElement) => row(view, t.overlay.backdropName);
  const toggles = (li: HTMLElement) => [
    ...li.querySelectorAll<HTMLButtonElement>('.mg-layer-toggle'),
  ];

  it('带“不打印”标记；锁定解不开；看得见看不见可以开关；点不中、拖不动', () => {
    const view = render();
    const li = backdropRow(view);
    expect(li.querySelector('.mg-layer-badge')?.textContent).toBe(t.overlay.noPrint);
    expect(view.querySelectorAll('.mg-layer-badge')).toHaveLength(1);
    const [eye, lock] = toggles(li);
    expect(lock!.disabled).toBe(true);
    expect(lock!.title).toBe(t.overlay.backdropLocked);
    expect(li.querySelector('button.mg-layer')).toBeNull();
    act(() => eye!.click());
    expect(editorStore.getState().documents['layers-doc']!.hidden).toEqual(['bg']);
  });

  it('别的图层拖不到底图下面：下半行不让放；上半行放在它上面一层', () => {
    const { host, calls } = recordingHost();
    const view = render(host);
    const target = backdropRow(view);
    target.getBoundingClientRect = () => ({ top: 100, height: 20 }) as DOMRect;
    const handle = row(view, '框 c').querySelector('button.mg-layer')!;
    fire(handle, 'dragstart');
    fire(target, 'dragover', 116);
    expect(target.className).not.toContain('mg-drop-below');
    fire(target, 'drop', 116);
    fire(handle, 'dragend');
    expect(calls).toEqual([]);

    drag(view, '框 c', t.overlay.backdropName, true);
    expect(calls).toEqual([[['c'], { index: 1 }]]);
  });

  it('模拟文档里拖到最下面的图层下边，就是紧挨着底图上面', () => {
    const view = render();
    drag(view, '框 c', '框 a', false);
    expect(order()).toEqual(['bg', 'c', 'a', 'b']);
  });

  it('右键菜单里删除、拆开都是灰的', () => {
    const { host, deletions } = recordingHost();
    host.documentEditor('layers-doc')!.explodeForm = () => undefined;
    const view = render(host);
    fire(backdropRow(view), 'contextmenu');
    const items = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    // 宿主不能导出时“导出为图片”也灰着；剪切、复制、粘贴、编组、锁定、不打印、改名同样灰着；
    // “剪切路径”能展开，里面两项灰着
    expect(items).toHaveLength(12);
    expect(items.filter((item) => !item.disabled).map(labelOf)).toEqual([t.menuItems.clipMenu]);
    act(() => menuItem(t.menuItems.clipMenu)!.click());
    expect([
      menuItem(t.menuItems.clipWithShape)!.disabled,
      menuItem(t.menuItems.releaseClip)!.disabled,
    ]).toEqual([true, true]);
    act(() => menuItem(t.menuItems.delete)!.click());
    expect(deletions).toEqual([]);
  });

  it('底图这一行能单独导出为图片（它选不中，只能从这里）', () => {
    const { host } = recordingHost();
    const view = render({ ...host, exportImages: () => Promise.resolve(null) });
    fire(backdropRow(view), 'contextmenu');
    const item = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (found) => labelOf(found) === t.menuItems.exportImages,
    )!;
    expect(item.disabled).toBe(false);
    act(() => item.click());
    expect(editorStore.getState().exportTarget).toEqual({
      documentId: 'layers-doc',
      kind: 'objects',
      page: 0,
      ids: ['bg'],
    });
  });
});

describe('图层面板：组件被别的软件改过', () => {
  const component = (id: string, name: string, modified: boolean): PageObject => ({
    id,
    type: 'component',
    name,
    bbox: box,
    component: {
      kind: 'qr',
      values: { content: 'A1', size: 60 },
      ...(modified ? { modified: true } : {}),
    },
  });
  /** 从下到上：没改过的、改过的两个 */
  const withComponents = (overlayOnly = false) =>
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['layers-doc']!.snapshot;
      const { overlayOnly: _before, ...page } = snapshot.pages[0]!;
      state.updateSnapshot('layers-doc', {
        ...snapshot,
        pages: [
          {
            ...page,
            ...(overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
            objects: [
              component('p0-1', '二维码甲', false),
              component('p0-2', '二维码乙', true),
              component('p0-3', '二维码丙', true),
            ],
          },
        ],
      });
    });
  /** 宿主：记下 comp.update 发了什么 */
  function updatingHost() {
    const updates: [string, unknown][] = [];
    const { host } = recordingHost();
    host.documentEditor('layers-doc')!.updateComponent = (id, values) => updates.push([id, values]);
    return { host, updates };
  }
  const mark = (view: HTMLElement, name: string) =>
    row(view, name).querySelector<HTMLElement>('.mg-layer-mark');
  const regenerate = () => menuItem(t.menuItems.regenerateComponent);

  it('改过的那一行末尾有灰色感叹号，悬停和读屏都说原因；没改过的没有', () => {
    withComponents();
    const view = render();
    expect(mark(view, '二维码甲')).toBeNull();
    const icon = mark(view, '二维码乙')!;
    expect(icon.classList.contains('mg-modified')).toBe(true);
    expect(icon.getAttribute('role')).toBe('img');
    expect(icon.querySelector('title')!.textContent).toBe(t.layers.modified);
    expect(row(view, '二维码乙').querySelector<HTMLElement>('.mg-layer-name')!.title).toBe(
      `二维码乙（${t.layers.modified}）`,
    );
  });

  it('回读查出问题的记号优先：只画条码的，悬停两句都写', () => {
    withComponents();
    act(() => {
      const state = editorStore.getState();
      const stamp = readStamp(state.documents['layers-doc']!, 'p0-2')!;
      state.setBarcodeRead('layers-doc', 'p0-2', {
        stamp,
        result: { version: 0, barcodes: [], checks: [{ kind: 'unreadable' }] },
      });
    });
    const view = render();
    const marks = row(view, '二维码乙').querySelectorAll<HTMLElement>('.mg-layer-mark');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.classList.contains('mg-bad')).toBe(true);
    const both = `${format(t.barcodeRead.mark, { problems: t.barcodeRead.problems.unreadable })}；${t.layers.modified}`;
    expect(marks[0]!.title).toBe(both);
    expect(marks[0]!.getAttribute('aria-label')).toBe(both);
  });

  it('右键一个改过的组件：多一项“按参数重新生成”，点了发一个什么参数都不改的 comp.update', () => {
    withComponents();
    const { host, updates } = updatingHost();
    const view = render(host);
    fire(row(view, '二维码乙'), 'contextmenu');
    expect(regenerate()!.disabled).toBe(false);
    act(() => regenerate()!.click());
    expect(updates).toEqual([['p0-2', {}]]);
    expect(regenerate()).toBeUndefined();
  });

  it('没改过的组件、一次对着几个时没有这一项', () => {
    withComponents();
    const { host } = updatingHost();
    const view = render(host);
    fire(row(view, '二维码甲'), 'contextmenu');
    expect(regenerate()).toBeUndefined();
    act(() => editorStore.getState().setSelection('layers-doc', ['p0-2', 'p0-3']));
    fire(row(view, '二维码乙'), 'contextmenu');
    expect(regenerate()).toBeUndefined();
  });

  it('所在的页改不了参数时灰着写原因；锁定的照样能重新生成', () => {
    withComponents(true);
    const { host, updates } = updatingHost();
    let view = render(host);
    fire(row(view, '二维码乙'), 'contextmenu');
    expect(regenerate()!.disabled).toBe(true);
    expect(regenerate()!.title).toBe(t.overlayOnly.properties);
    act(() => regenerate()!.click());
    expect(updates).toEqual([]);
    act(() => root?.unmount());
    container?.remove();

    withComponents();
    act(() => editorStore.getState().setLocked('layers-doc', ['p0-2'], true));
    view = render(host);
    fire(row(view, '二维码乙'), 'contextmenu');
    expect(regenerate()!.disabled).toBe(false);
  });
});

describe('图层面板：设为不打印的', () => {
  /** 换掉第一页的对象 */
  function patch(patched: PageObject[]) {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['layers-doc']!.snapshot;
      state.updateSnapshot('layers-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: patched }],
      });
    });
  }
  const group = { id: '000000a1' };
  const [a, b, c] = objects as [PageObject, PageObject, PageObject];
  const badge = (view: HTMLElement, name: string) =>
    row(view, name).querySelector('.mg-layer-badge')?.textContent;
  const menuItem = (label: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.startsWith(label),
    );
  const type = (view: HTMLElement, value: string) => {
    const input = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('名字后面带“不打印”小标签，筛选“不打印”找得到', () => {
    patch([a, { ...b, noPrint: true }, c]);
    const view = render();
    expect(badge(view, '标题 b')).toBe(t.overlay.noPrint);
    expect(view.querySelectorAll('.mg-layer-badge')).toHaveLength(1);
    type(view, t.overlay.noPrint);
    expect(rows(view)).toEqual(['标题 b']);
  });

  it('编组里全是不打印的，组行也带；一部分是的不带', () => {
    patch([a, { ...b, groups: [group], noPrint: true }, { ...c, groups: [group] }]);
    const view = render();
    expect(badge(view, t.layers.group)).toBeUndefined();
    patch([a, { ...b, groups: [group], noPrint: true }, { ...c, groups: [group], noPrint: true }]);
    expect(badge(view, t.layers.group)).toBe(t.overlay.noPrint);
    type(view, t.overlay.noPrint);
    expect(rows(view)).toContain(t.layers.group);
    expect(rows(view)).not.toContain('框 a');
  });

  it('右键菜单：一部分是时写“设为不打印”、点了全设；全是时写“恢复打印”', () => {
    patch([a, { ...b, noPrint: true }, c]);
    act(() => editorStore.getState().setSelection('layers-doc', ['a', 'b']));
    const view = render();
    fire(row(view, '框 a'), 'contextmenu');
    act(() => menuItem(t.menuItems.setNoPrint)!.click());
    const flags = () =>
      editorStore
        .getState()
        .documents['layers-doc']!.snapshot.pages[0]!.objects.map((o) => o.noPrint ?? false);
    expect(flags()).toEqual([true, true, false]);
    fire(row(view, '框 a'), 'contextmenu');
    expect(menuItem(t.menuItems.setNoPrint)).toBeUndefined();
    act(() => menuItem(t.menuItems.restorePrint)!.click());
    expect(flags()).toEqual([false, false, false]);
  });
});
