// @vitest-environment jsdom
import { act } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import { startPose } from '../document/freeTransform';
import type { PageObject, PageSnapshot } from '../document/types';
import { t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { CommandId } from '../tools/shortcuts';
import { toolTooltip, v1Tools } from '../tools/tools';
import { comboLabel } from '../tools/userShortcuts';
import { MAX_ZOOM, MIN_ZOOM } from '../view/viewState';
import { CanvasContextMenu } from './CanvasContextMenu';
import { commandTitle } from './commandHint';
import { EditorHostContext } from './editorHost';
import type { EditorHost } from './editorHost';
import { MenuBar } from './MenuBar';
import { OptionsBar } from './OptionsBar';
import { LayersPanel } from './panels/LayersPanel';
import { PagesPanel } from './panels/PagesPanel';
import { RecognitionPanel } from './panels/RecognitionPanel';
import { RecentDocumentsContext } from './recentDocuments';
import type { RecentDocumentsModel } from './recentDocuments';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';
import { Toolbar } from './Toolbar';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'reasons-doc';
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function unmount(): void {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
}

function closeDocument(): void {
  act(() => {
    editorStore.getState().setTransform(null);
    if (editorStore.getState().documents[ID]) editorStore.getState().closeDocument(ID);
  });
}

afterEach(() => {
  unmount();
  closeDocument();
});

/** 什么方法都有的修改入口：菜单画出来时只看有没有这个方法，不调它（读文字、读样式的两个给个空结果） */
const methods: Record<string, unknown> = {
  readText: () => Promise.resolve(null),
  readStyle: () => Promise.resolve({ fill: null, stroke: null }),
};
const fullEditor = new Proxy(methods, {
  get: (target, key) => (typeof key === 'string' ? (target[key] ?? (() => undefined)) : undefined),
}) as unknown as DocumentEditor;

const never = () => new Promise<never>(() => undefined);
/** 这些本事都有的宿主（桌面端） */
const desktop = {
  openDocument: never,
  tileProvider: () => undefined,
  documentEditor: () => fullEditor,
  onNotice: () => () => undefined,
  saveDocument: never,
  recognizePage: never,
  pageThumbnail: never,
  rotatePages: never,
  deskewPages: never,
  deletePages: never,
  movePages: never,
  insertBlankPage: never,
  insertPagesFromFile: never,
  extractPages: never,
  resetCropBox: never,
  exit: () => undefined,
  openManual: never,
  exportImages: never,
  exportOriginal: never,
  optimizeSave: never,
  templates: { library: {} },
  overlay: {},
  diagnostics: {},
  batch: {},
  split: {},
  impose: {},
  print: {},
} as unknown as EditorHost;

const noRecent: RecentDocumentsModel = {
  version: 0,
  list: () => Promise.resolve([]),
  remove: () => Promise.resolve([]),
  open: () => Promise.resolve(),
};

function mount(element: ReactElement, host: EditorHost | null): HTMLDivElement {
  unmount();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={{} as ShellCommands}>
        <EditorHostContext.Provider value={host}>
          <RecentDocumentsContext.Provider value={noRecent}>
            {element}
          </RecentDocumentsContext.Provider>
        </EditorHostContext.Provider>
      </ShellContext.Provider>,
    ),
  );
  return container;
}

const menuBar = <MenuBar workspace="freight" showRulers showFrameStats={false} />;

const box = { x: 0, y: 0, width: 60, height: 60 };
const object = (
  id: string,
  type: PageObject['type'],
  extra: Partial<PageObject> = {},
): PageObject => ({ id, type, name: id, bbox: box, ...extra });
const OBJECTS: readonly PageObject[] = [
  object('p0-1', 'path'),
  object('p0-2', 'path'),
  object('p0-3', 'image'),
  object('p0-4', 'form'),
  object('p0-5', 'path', { locked: true }),
  object('p0-6', 'component', {
    component: { kind: 'textstamp', values: { content: '已验货', size: 24 } },
  }),
];

function openDoc(page: Partial<PageSnapshot> = {}): void {
  closeDocument();
  act(() =>
    editorStore.getState().openDocument({
      id: ID,
      name: '测试.pdf',
      dirty: false,
      version: 0,
      pages: [{ index: 0, width: 600, height: 800, objects: [...OBJECTS], ...page }],
    }),
  );
}
const select = (...ids: string[]) => act(() => editorStore.getState().setSelection(ID, ids));
const hide = (id: string) => act(() => editorStore.getState().setHidden(ID, [id], true));
const lock = (id: string) => act(() => editorStore.getState().setLocked(ID, [id], true));
function protect(
  protection: Parameters<ReturnType<typeof editorStore.getState>['setProtection']>[1],
) {
  act(() => editorStore.getState().setProtection(ID, protection));
}
function startTransform(): void {
  act(() =>
    editorStore.getState().setTransform({
      documentId: ID,
      ids: ['p0-1'],
      start: box,
      pose: startPose(box),
      past: [],
      lockRatio: false,
      uniform: null,
      distort: null,
      rotate: null,
      origins: new Map(),
      pageOrigin: { x: 0, y: 0 },
    }),
  );
}
function zoomTo(zoom: number): void {
  act(() => {
    const state = editorStore.getState();
    state.setView(ID, { ...state.documents[ID]!.view, zoom });
  });
}

/** 打开一份文档、摆成某种状态 */
const STATES: readonly (readonly [string, () => void])[] = [
  ['没开文档', closeDocument],
  ['开了没选', () => openDoc()],
  [
    '选一个路径',
    () => {
      openDoc();
      select('p0-1');
    },
  ],
  [
    '选两个',
    () => {
      openDoc();
      select('p0-1', 'p0-2');
    },
  ],
  [
    '选一张图',
    () => {
      openDoc();
      select('p0-3');
    },
  ],
  [
    '选内容组',
    () => {
      openDoc();
      select('p0-4');
    },
  ],
  [
    '选锁定的',
    () => {
      openDoc();
      select('p0-5');
    },
  ],
  [
    '选组件',
    () => {
      openDoc();
      select('p0-6');
    },
  ],
  [
    '选藏起来的',
    () => {
      openDoc();
      hide('p0-3');
      select('p0-3');
    },
  ],
  [
    '只能添加内容的页',
    () => {
      openDoc({ overlayOnly: { reason: '画面会变' } });
      select('p0-1');
    },
  ],
  [
    '只能查看的页',
    () => {
      openDoc({ overlayOnly: { reason: '这一页打不开', readOnly: true } });
      select('p0-3');
    },
  ],
  ['空白页', () => openDoc({ objects: [] })],
  [
    '自由变换中',
    () => {
      openDoc();
      select('p0-1');
      startTransform();
    },
  ],
  [
    '只有权限密码限制',
    () => {
      openDoc();
      protect({ permissions: { modify: false, assemble: false, copy: false, print: 'full' } });
      select('p0-3');
    },
  ],
  [
    '已签名',
    () => {
      openDoc();
      protect({ signed: true });
      select('p0-1');
    },
  ],
];

const labelOf = (button: Element) => button.querySelector('.mg-menu-label')?.textContent ?? '';

/** 弹出着的菜单连同它的每个子菜单里灰着的项：在哪 → 悬停说什么 */
function collectGreyed(scope: ParentNode, prefix: string, greyed: Map<string, string>): void {
  const collect = () => {
    for (const button of scope.querySelectorAll<HTMLButtonElement>(
      '.mg-menu-popup .mg-menu-item',
    )) {
      if (button.disabled) greyed.set(`${prefix}${labelOf(button)}`, button.title);
    }
  };
  collect();
  for (const parent of scope.querySelectorAll<HTMLButtonElement>(
    '.mg-menu-popup [aria-haspopup="menu"]',
  )) {
    if (parent.disabled) continue;
    act(() => parent.click());
    collect();
  }
}

/** 菜单栏每个菜单、子菜单都打开一遍 */
async function sweepMenuBar(view: HTMLElement): Promise<Map<string, string>> {
  const greyed = new Map<string, string>();
  for (const top of view.querySelectorAll<HTMLButtonElement>('.mg-menu')) {
    // 最近打开的文档是展开“文件”时读的
    await act(async () => top.click());
    collectGreyed(view, `${top.textContent} › `, greyed);
    await act(async () => top.click());
  }
  return greyed;
}

function openContextMenu(target: Element): void {
  act(() => {
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
}

describe.each([
  ['桌面端', desktop],
  ['浏览器里看界面', null],
] as const)('灰着的项都说原因（%s）', (_name, host) => {
  const hints: ReadonlySet<string | undefined> = new Set(Object.values(t.commandHints));
  /** 记下灰着又没写原因的（应当没有）和一共看到几项灰的（防止这里什么也没扫到） */
  function report() {
    const missing: string[] = [];
    let seen = 0;
    return {
      add(state: string, greyed: ReadonlyMap<string, string>) {
        for (const [where, title] of greyed) {
          seen += 1;
          // 只写了用处也算没说原因
          if (title === '' || hints.has(title)) missing.push(`${state} · ${where}`);
        }
      },
      check(atLeast: number) {
        expect(missing).toEqual([]);
        expect(seen).toBeGreaterThanOrEqual(atLeast);
      },
    };
  }

  it('菜单栏每个菜单、子菜单', async () => {
    const view = mount(menuBar, host);
    const found = report();
    for (const [state, setup] of STATES) {
      setup();
      found.add(state, await sweepMenuBar(view));
    }
    found.check(200);
  });

  it('画布右键菜单：点在对象上、点在空白处', () => {
    const found = report();
    for (const [state, setup] of STATES) {
      // 画布上没开文档、自由变换中时不开右键菜单
      if (state === '没开文档' || state === '自由变换中') continue;
      for (const blank of [false, true]) {
        setup();
        const doc = editorStore.getState().documents[ID]!;
        mount(
          <CanvasContextMenu
            store={editorStore}
            menu={{
              documentId: ID,
              x: 10,
              y: 10,
              blank,
              objects: blank ? [] : [...doc.selection],
              at: { page: 0, point: { x: 1, y: 1 } },
            }}
            doc={doc}
            editor={host?.documentEditor(ID)}
            canExport={Boolean(host?.exportImages)}
            canExportOriginal={Boolean(host?.exportOriginal)}
            run={() => undefined}
            paste={() => undefined}
            openPanel={() => undefined}
          />,
          host,
        );
        const greyed = new Map<string, string>();
        collectGreyed(document.body, blank ? '空白处 › ' : '对象 › ', greyed);
        found.add(state, greyed);
      }
    }
    found.check(40);
  });

  it('图层面板右键菜单：每一行', () => {
    const found = report();
    for (const [state, setup] of STATES) {
      if (state === '没开文档') continue;
      for (let index = 0; ; index++) {
        setup();
        const view = mount(<LayersPanel />, host);
        const row = view.querySelectorAll<HTMLElement>('.mg-layers li')[index];
        if (!row) break;
        openContextMenu(row);
        const greyed = new Map<string, string>();
        collectGreyed(document.body, `${row.textContent} › `, greyed);
        found.add(state, greyed);
      }
    }
    found.check(100);
  });

  it('页面面板右键菜单：一页、选中全部页', () => {
    const found = report();
    for (const [state, setup] of STATES) {
      if (state === '没开文档') continue;
      for (const whole of [false, true]) {
        setup();
        if (whole) act(() => editorStore.getState().setPageSelection(ID, [0]));
        const view = mount(<PagesPanel />, host);
        openContextMenu(view.querySelector('[role="option"]')!);
        const greyed = new Map<string, string>();
        collectGreyed(document.body, '', greyed);
        found.add(state, greyed);
      }
    }
    found.check(20);
  });
});

/** 灰着的命令停上去两行：第一行是用处，第二行是原因 */
const hinted = (command: CommandId, reason: string) => `${t.commandHints[command]}\n${reason}`;

/** 打开菜单栏的一个菜单（有子菜单时再展开它），读那一项现在灰不灰、悬停说什么 */
async function entry(
  view: HTMLElement,
  menu: string,
  label: string,
  submenu?: string,
): Promise<[boolean, string]> {
  const top = [...view.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === menu,
  )!;
  await act(async () => top.click());
  const find = (text: string) =>
    [...view.querySelectorAll<HTMLButtonElement>('.mg-menu-popup .mg-menu-item')].find(
      (button) => labelOf(button) === text,
    )!;
  if (submenu !== undefined) act(() => find(submenu).click());
  const found = find(label);
  const state: [boolean, string] = [found.disabled, found.title];
  await act(async () => top.click());
  return state;
}

describe('灰着时菜单上的原话', () => {
  it('没开文档、没有可做的、没选中、到头了', async () => {
    const view = mount(menuBar, desktop);
    const edit = (label: string) => entry(view, t.menu.edit, label);
    const viewMenu = (label: string) => entry(view, t.menu.view, label);

    expect(await edit(t.menuItems.undo)).toEqual([true, t.unavailable.noDocument]);
    expect(await edit(t.menuItems.cut)).toEqual([true, t.unavailable.noDocument]);
    expect(await entry(view, t.menu.file, t.menuItems.openRecent)).toEqual([
      true,
      t.unavailable.noRecent,
    ]);
    const impose = () => entry(view, t.menu.page, t.menuItems.impose);
    expect(await impose()).toEqual([true, hinted('page.impose', t.unavailable.noDocument)]);

    openDoc();
    expect(await impose()).toEqual([false, t.commandHints['page.impose']]);
    expect(await edit(t.menuItems.undo)).toEqual([true, t.unavailable.nothingToUndo]);
    expect(await edit(t.menuItems.redo)).toEqual([true, t.unavailable.nothingToRedo]);
    expect(await edit(t.menuItems.cut)).toEqual([true, t.unavailable.selectFirst]);
    expect(await edit(t.menuItems.deselect)).toEqual([true, t.unavailable.nothingToDeselect]);
    expect(await viewMenu(t.menuItems.clearGuides)).toEqual([true, t.unavailable.noGuides]);
    expect(await viewMenu(t.menuItems.showTabOrder)).toEqual([
      true,
      hinted('view.tabOrder', t.unavailable.noTabOrder),
    ]);

    zoomTo(MAX_ZOOM);
    expect(await viewMenu(t.menuItems.zoomIn)).toEqual([true, t.unavailable.maxZoom]);
    zoomTo(MIN_ZOOM);
    expect(await viewMenu(t.menuItems.zoomOut)).toEqual([true, t.unavailable.minZoom]);

    openDoc({ objects: [] });
    expect(await edit(t.menuItems.selectAll)).toEqual([true, t.unavailable.nothingToSelect]);

    openDoc({ overlayOnly: { reason: '画面会变' } });
    select('p0-1');
    expect(await entry(view, t.menu.object, t.menuItems.bringToFront)).toEqual([
      true,
      t.unavailable.reorderOverlayOnly,
    ]);
  });

  it('自由变换中改文档的命令都说先做完变换', async () => {
    openDoc();
    select('p0-1');
    startTransform();
    const view = mount(menuBar, desktop);
    expect(await entry(view, t.menu.edit, t.menuItems.cut)).toEqual([
      true,
      t.unavailable.transforming,
    ]);
    expect(await entry(view, t.menu.object, t.menuItems.freeTransform, t.transform.menu)).toEqual([
      true,
      hinted('object.freeTransform', t.unavailable.transforming),
    ]);
  });

  it('模拟文档、宿主没有这个本事时说一句通用的', async () => {
    openDoc();
    const view = mount(menuBar, null);
    expect(await entry(view, t.menu.file, t.menuItems.save)).toEqual([
      true,
      t.unavailable.document,
    ]);
    expect(await entry(view, t.menu.file, t.menuItems.exit)).toEqual([true, t.unavailable.app]);
    expect(await entry(view, t.menu.help, t.menuItems.manual)).toEqual([true, t.unavailable.app]);
  });

  it('拆开内容组：选错、锁着、藏着、识别出来的、只能添加内容的页各说各的', async () => {
    openDoc();
    const view = mount(menuBar, desktop);
    const explode = () => entry(view, t.menu.object, t.menuItems.explodeForm);
    const reason = (text: string) => [true, hinted('object.explodeForm', text)];

    expect(await explode()).toEqual(reason(t.form.selectOne));
    select('p0-1', 'p0-2');
    expect(await explode()).toEqual(reason(t.form.several));
    select('p0-4');
    expect(await explode()).toEqual([false, t.commandHints['object.explodeForm']]);
    lock('p0-4');
    select('p0-4');
    expect(await explode()).toEqual(reason(t.form.locked));
    openDoc();
    hide('p0-4');
    select('p0-4');
    expect(await explode()).toEqual(reason(t.form.hidden));
    openDoc({ objects: [object('p0-4', 'form', { ocrText: true })] });
    select('p0-4');
    expect(await explode()).toEqual(reason(t.form.ocrText));
    openDoc({ overlayOnly: { reason: '画面会变' } });
    select('p0-4');
    expect(await explode()).toEqual(reason(t.form.overlayOnly));
  });

  it('裁剪、替换图片：选错、锁着、藏着、骑缝章、只能添加内容的页各说各的', async () => {
    openDoc();
    const view = mount(menuBar, desktop);
    const crop = () => entry(view, t.menu.object, t.menuItems.cropImage);

    expect(await crop()).toEqual([true, t.imageEdit.selectOne]);
    select('p0-3', 'p0-1');
    expect(await crop()).toEqual([true, t.imageEdit.several]);
    lock('p0-3');
    select('p0-3');
    expect(await crop()).toEqual([true, t.imageEdit.locked]);
    openDoc();
    hide('p0-3');
    select('p0-3');
    expect(await crop()).toEqual([true, t.imageEdit.hidden]);
    const seam = {
      kind: 'seal',
      name: '章',
      pixelWidth: 1,
      pixelHeight: 1,
      dpi: 72,
      seam: {},
    } as unknown as NonNullable<PageObject['image']>;
    openDoc({ objects: [object('p0-3', 'image', { image: seam })] });
    select('p0-3');
    expect(await crop()).toEqual([true, t.imageEdit.seamPart]);
    openDoc({ overlayOnly: { reason: '画面会变' } });
    select('p0-3');
    expect(await crop()).toEqual([true, t.imageEdit.overlayOnly]);
  });

  it('导出为图片：藏起来的导不出去', async () => {
    openDoc();
    hide('p0-3');
    select('p0-3');
    const view = mount(menuBar, desktop);
    expect(await entry(view, t.menu.object, t.menuItems.exportImages)).toEqual([
      true,
      t.exportImages.hiddenObject,
    ]);
  });

  it('画布右键的锁定、隐藏：本来就锁着、藏着时照实说', () => {
    openDoc();
    lock('p0-1');
    hide('p0-1');
    select('p0-1');
    const doc = editorStore.getState().documents[ID]!;
    mount(
      <CanvasContextMenu
        store={editorStore}
        menu={{ documentId: ID, x: 10, y: 10, blank: false, objects: ['p0-1'] }}
        doc={doc}
        editor={fullEditor}
        canExport
        canExportOriginal
        run={() => undefined}
        paste={() => undefined}
        openPanel={() => undefined}
      />,
      desktop,
    );
    const item = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.mg-canvas-menu .mg-menu-item')].find(
        (button) => labelOf(button) === label,
      )!;
    expect([item(t.layers.lockLayer).disabled, item(t.layers.lockLayer).title]).toEqual([
      true,
      t.unavailable.alreadyLocked,
    ]);
    expect([item(t.layers.hide).disabled, item(t.layers.hide).title]).toEqual([
      true,
      t.unavailable.alreadyHidden,
    ]);
  });

  it('页面面板右键：不能把页删光', () => {
    openDoc();
    const view = mount(<PagesPanel />, desktop);
    openContextMenu(view.querySelector('[role="option"]')!);
    const remove = [
      ...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup .mg-menu-item'),
    ].find((button) => labelOf(button) === t.pages.deletePage)!;
    expect([remove.disabled, remove.title]).toEqual([true, t.unavailable.keepOnePage]);
  });
});

describe('面板、选项栏上的图标按钮灰着时：第二行说原因，读屏只念名字', () => {
  /** 找名字以 `label` 开头的按钮：灰不灰、停上去说什么 */
  const button = (view: HTMLElement, label: string) => {
    const found = [...view.querySelectorAll<HTMLButtonElement>('button[aria-label]')].find((each) =>
      each.getAttribute('aria-label')!.startsWith(label),
    )!;
    const name = found.getAttribute('aria-label')!;
    expect(name).not.toContain('\n');
    expect(found.title.startsWith(name)).toBe(true);
    return [found.disabled, found.title.slice(name.length)];
  };

  it('选项栏的放大、缩小、适合页面', () => {
    act(() => editorStore.getState().setTool('zoom'));
    let view = mount(<OptionsBar />, desktop);
    for (const label of [t.options.zoomIn, t.options.zoomOut, t.options.fitPage]) {
      expect(button(view, label)).toEqual([true, `\n${t.unavailable.noDocument}`]);
    }
    openDoc();
    zoomTo(MAX_ZOOM);
    view = mount(<OptionsBar />, desktop);
    expect(button(view, t.options.zoomIn)).toEqual([true, `\n${t.unavailable.maxZoom}`]);
    expect(button(view, t.options.zoomOut)).toEqual([false, '']);
    act(() => editorStore.getState().setTool('select'));
  });

  it('图层面板的删除、页面面板的菜单', () => {
    let view = mount(<LayersPanel />, desktop);
    const remove = () => button(view, t.layers.deleteSelection);
    expect(remove()).toEqual([true, `\n${t.unavailable.noDocument}`]);
    openDoc();
    expect(remove()).toEqual([true, `\n${t.unavailable.selectFirst}`]);
    select('p0-5');
    expect(remove()).toEqual([true, `\n${t.grouping.lockedSelection}`]);
    select('p0-1');
    expect(remove()).toEqual([false, '']);

    closeDocument();
    view = mount(<PagesPanel />, desktop);
    expect(button(view, t.panelActions.menu)).toEqual([true, `\n${t.unavailable.noDocument}`]);
    openDoc();
    expect(button(view, t.panelActions.menu)).toEqual([false, '']);
  });

  it('识别面板的上一处、下一处', () => {
    openDoc();
    const view = mount(<RecognitionPanel />, desktop);
    expect(button(view, t.ocr.next)).toEqual([true, `\n${t.ocr.typeFirst}`]);
    const input = view.querySelector<HTMLInputElement>('.mg-ocr-find input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '甲');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(button(view, t.ocr.previous)).toEqual([true, `\n${t.ocr.noMatches}`]);
  });
});

describe('停上去的用处', () => {
  it('每条用处一句话：不空、不超过 30 个字、句末不带句号', () => {
    const hints = [...Object.values(t.commandHints), ...Object.values(t.toolHints)];
    expect(hints.length).toBeGreaterThan(30);
    for (const hint of hints) {
      expect(hint, hint).not.toBe('');
      expect([...hint!].length, hint).toBeLessThanOrEqual(30);
      expect(hint, hint).not.toMatch(/[。.]$/);
    }
  });

  it('用处和原因按行拼起来，都没有时不写 title', () => {
    const hint = t.commandHints['page.deskew']!;
    expect(commandTitle('page.deskew', '原因')).toBe(`${hint}\n原因`);
    expect(commandTitle('page.deskew', null)).toBe(hint);
    expect(commandTitle('edit.copy', '原因')).toBe('原因');
    expect(commandTitle(undefined, undefined)).toBeUndefined();
    expect(commandTitle('edit.copy', null)).toBeUndefined();
  });

  it('工具栏每个工具两行：名字和快捷键、用处；读屏只念第一行', () => {
    const view = mount(<Toolbar />, null);
    const buttons = [...view.querySelectorAll<HTMLButtonElement>('.mg-tool')];
    expect(buttons).toHaveLength(v1Tools.length);
    v1Tools.forEach((spec, index) => {
      const combo = editorStore.getState().shortcutMap.comboFor(`tool.${spec.id}`);
      const name = toolTooltip(spec.id, combo && comboLabel(combo));
      expect(buttons[index]!.title).toBe(`${name}\n${t.toolHints[spec.id]}`);
      expect(buttons[index]!.getAttribute('aria-label')).toBe(name);
    });
  });
});
