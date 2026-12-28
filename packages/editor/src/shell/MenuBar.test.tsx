// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import { startPose } from '../document/freeTransform';
import { DEFAULT_VIEW_AIDS } from '../document/viewAids';
import type { PageObject, PageSnapshot } from '../document/types';
import { t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { CommandId } from '../tools/shortcuts';
import { MAX_ZOOM, MIN_ZOOM } from '../view/viewState';
import { EditorHostContext } from './editorHost';
import type {
  DiagnosticsHost,
  EditorHost,
  OverlayHost,
  PrintHost,
  TemplateHost,
  TemplateLibraryHost,
} from './editorHost';
import { MenuBar } from './MenuBar';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';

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
  editorStore.getState().openDocument({
    id: 'menu-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [] }],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument('menu-doc');
});

/** 灰着的命令停上去两行：第一行是用处，第二行是原因 */
const withHint = (command: CommandId, reason: string) => `${t.commandHints[command]}\n${reason}`;

/** 引擎打开的文档的宿主：只要有修改入口就行。 */
const engineHost: EditorHost = {
  openDocument: () => Promise.resolve(),
  tileProvider: () => undefined,
  documentEditor: () => ({}) as DocumentEditor,
  onNotice: () => () => undefined,
};

function openEditMenu(host: EditorHost | null): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={{} as ShellCommands}>
        <EditorHostContext.Provider value={host}>
          <MenuBar workspace="freight" showRulers showFrameStats={false} />
        </EditorHostContext.Provider>
      </ShellContext.Provider>,
    ),
  );
  const edit = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === t.menu.edit,
  )!;
  act(() => edit.click());
  return container;
}

const item = (view: HTMLElement, label: string) =>
  [...view.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === label,
  )!;

it('应用菜单栏只包含菜单', () => {
  const view = openEditMenu(null);
  const bar = view.querySelector<HTMLElement>('.mg-menubar')!;
  const menus = bar.querySelector('nav')!;
  expect([...bar.children]).toEqual([menus]);
  expect(menus.querySelectorAll('button.mg-menu')).toHaveLength(8);
});

describe('菜单栏：撤销、重做随历史记录变灰', () => {
  it('引擎的文档：有可撤销的才能撤销，有撤销了的才能重做', () => {
    const history = [t.history.opened, '移动 1 个对象', '删除 1 个对象'];
    act(() => editorStore.getState().setHistory('menu-doc', history, 1));
    const view = openEditMenu(engineHost);
    expect(item(view, t.menuItems.undo).disabled).toBe(false);
    expect(item(view, t.menuItems.redo).disabled).toBe(false);

    act(() => editorStore.getState().setHistory('menu-doc', history, 0));
    expect(item(view, t.menuItems.undo).disabled).toBe(true);
    expect(item(view, t.menuItems.redo).disabled).toBe(false);

    act(() => editorStore.getState().setHistory('menu-doc', history, 2));
    expect(item(view, t.menuItems.undo).disabled).toBe(false);
    expect(item(view, t.menuItems.redo).disabled).toBe(true);
  });

  it('模拟文档没有撤销：两项都是灰的', () => {
    const view = openEditMenu(null);
    expect(item(view, t.menuItems.undo).disabled).toBe(true);
    expect(item(view, t.menuItems.redo).disabled).toBe(true);
  });
});

describe('菜单栏：调整层级', () => {
  function withObject(overlayOnly: boolean) {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['menu-doc']!.snapshot;
      state.updateSnapshot('menu-doc', {
        ...snapshot,
        pages: [
          {
            ...snapshot.pages[0]!,
            ...(overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
            objects: [
              { id: 'r1', type: 'path', name: '框', bbox: { x: 0, y: 0, width: 9, height: 9 } },
            ],
          },
        ],
      });
    });
  }
  const layerItems = [
    t.menuItems.bringToFront,
    t.menuItems.bringForward,
    t.menuItems.sendBackward,
    t.menuItems.sendToBack,
  ];
  const openObjectMenu = (view: HTMLElement) => {
    const menu = [...view.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.object,
    )!;
    act(() => menu.click());
  };

  it('有选中的对象才能用；选中的在只能叠加内容的页上时是灰的', () => {
    withObject(false);
    const view = openEditMenu(engineHost);
    openObjectMenu(view);
    expect(layerItems.map((label) => item(view, label).disabled)).toEqual([true, true, true, true]);

    act(() => editorStore.getState().setSelection('menu-doc', ['r1']));
    expect(layerItems.map((label) => item(view, label).disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(item(view, t.menuItems.bringToFront).textContent).toContain('Ctrl+Shift+]');

    withObject(true);
    expect(item(view, t.menuItems.sendToBack).disabled).toBe(true);
  });
});

describe('菜单栏：页面', () => {
  function openPageMenu(host: EditorHost | null, run: string[]): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.page,
    )!;
    act(() => menu.click());
    return container;
  }

  const labels = [
    t.menuItems.insertBlankPage,
    t.menuItems.insertPagesFromFile,
    t.menuItems.deletePages,
    t.menuItems.rotatePageRight,
    t.menuItems.rotatePageLeft,
    t.menuItems.rotatePageHalf,
    t.menuItems.resetCrop,
    t.menuItems.extractPages,
  ];

  it('宿主做得了的页面命令才能点，点了交给外壳执行', () => {
    const run: string[] = [];
    const host: EditorHost = {
      ...engineHost,
      insertBlankPage: () => Promise.resolve(true),
      insertPagesFromFile: () => Promise.resolve(true),
      deletePages: () => Promise.resolve(),
      rotatePages: () => Promise.resolve(),
      resetCropBox: () => Promise.resolve(true),
      extractPages: () => Promise.resolve(true),
    };
    const view = openPageMenu(host, run);
    for (const label of labels) expect(item(view, label).disabled).toBe(false);
    act(() => item(view, t.menuItems.rotatePageLeft).click());
    expect(run).toEqual(['page.rotateLeft']);
  });

  it('模拟文档、宿主做不了的都是灰的', () => {
    const view = openPageMenu(engineHost, []);
    for (const label of labels) expect(item(view, label).disabled).toBe(true);
  });
});

describe('菜单栏：打印', () => {
  function openFileMenu(host: EditorHost | null, run: string[]): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.file,
    )!;
    act(() => menu.click());
    return container;
  }

  const print: PrintHost = {
    printers: () => Promise.resolve([]),
    capabilities: () => Promise.reject(new Error('用不到')),
    properties: () => Promise.resolve(null),
    preview: () => Promise.reject(new Error('用不到')),
    start: () => Promise.resolve(true),
  };

  it('宿主能打印、文档是引擎打开的：能点，写着 Ctrl+P，点了交给外壳执行', () => {
    const run: string[] = [];
    const view = openFileMenu({ ...engineHost, print }, run);
    const printItem = item(view, t.menuItems.print);
    expect(printItem.disabled).toBe(false);
    expect(printItem.querySelector('.mg-menu-key')?.textContent).toBe('Ctrl+P');
    act(() => printItem.click());
    expect(run).toEqual(['file.print']);
  });

  it('宿主不能打印（没有打印通道）：灰着，点了没反应', () => {
    const run: string[] = [];
    const view = openFileMenu(engineHost, run);
    expect(item(view, t.menuItems.print).disabled).toBe(true);
    act(() => item(view, t.menuItems.print).click());
    expect(run).toEqual([]);
  });

  it('文档是模拟的（宿主不认得）：灰着', () => {
    const run: string[] = [];
    const view = openFileMenu({ ...engineHost, print, documentEditor: () => undefined }, run);
    expect(item(view, t.menuItems.print).disabled).toBe(true);
    act(() => item(view, t.menuItems.print).click());
    expect(run).toEqual([]);
  });

  it('没有宿主（浏览器里直接看界面）：灰着', () => {
    const view = openFileMenu(null, []);
    expect(item(view, t.menuItems.print).disabled).toBe(true);
  });
});

describe('菜单栏：导出为图片', () => {
  const object: PageObject = {
    id: 'a',
    type: 'path',
    name: 'a',
    bbox: { x: 0, y: 0, width: 10, height: 10 },
  };
  const exporting: EditorHost = { ...engineHost, exportImages: () => Promise.resolve(null) };

  beforeEach(() => {
    act(() =>
      editorStore.getState().openDocument({
        id: 'menu-doc',
        name: '测试.pdf',
        dirty: false,
        version: 0,
        pages: [
          { index: 0, width: 600, height: 800, objects: [object] },
          { index: 1, width: 600, height: 800, objects: [{ ...object, id: 'b' }] },
        ],
      }),
    );
  });

  /** 打开一个菜单，返回里面叫“导出为图片…”的那一项。 */
  function exportItemIn(title: string, host: EditorHost | null, run: string[] = []) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === title,
    )!;
    act(() => menu.click());
    return item(container, t.menuItems.exportImages);
  }

  it('文件菜单：在打印前面，能导出时点了交给外壳执行', () => {
    const run: string[] = [];
    const found = exportItemIn(t.menu.file, exporting, run);
    expect(found.disabled).toBe(false);
    const labels = [...container!.querySelectorAll('.mg-menu-label')].map((el) => el.textContent);
    expect(labels.indexOf(t.menuItems.exportImages)).toBe(labels.indexOf(t.menuItems.print) - 1);
    act(() => found.click());
    expect(run).toEqual(['file.exportImages']);
  });

  it('文件菜单：宿主不能导出、模拟文档、没有宿主时灰着', () => {
    for (const host of [engineHost, { ...exporting, documentEditor: () => undefined }, null]) {
      const run: string[] = [];
      const found = exportItemIn(t.menu.file, host, run);
      expect(found.disabled).toBe(true);
      act(() => found.click());
      expect(run).toEqual([]);
      act(() => root?.unmount());
      container?.remove();
    }
  });

  it('对象菜单：选中了同一页上的对象才能点', () => {
    const run: string[] = [];
    const found = exportItemIn(t.menu.object, exporting, run);
    expect(found.disabled).toBe(true);
    act(() => editorStore.getState().setSelection('menu-doc', ['a']));
    expect(found.disabled).toBe(false);
    // 跨页的、藏起来的导不成一张图
    act(() => editorStore.getState().setSelection('menu-doc', ['a', 'b']));
    expect(found.disabled).toBe(true);
    act(() => editorStore.getState().setSelection('menu-doc', ['a']));
    act(() => editorStore.getState().setHidden('menu-doc', ['a'], true));
    act(() => editorStore.getState().setSelection('menu-doc', ['a']));
    expect(found.disabled).toBe(true);
    act(() => editorStore.getState().setHidden('menu-doc', ['a'], false));
    expect(found.disabled).toBe(false);
    act(() => found.click());
    expect(run).toEqual(['object.exportImages']);
  });

  it('对象菜单：宿主不能导出时，选中了也灰着', () => {
    act(() => editorStore.getState().setSelection('menu-doc', ['a']));
    expect(exportItemIn(t.menu.object, engineHost).disabled).toBe(true);
  });
});

describe('菜单栏：优化保存', () => {
  const optimizing: EditorHost = { ...engineHost, optimizeSave: () => Promise.resolve(false) };

  // 已签名、加密记在文档上、关掉才清：每个用例换一份新的
  beforeEach(() => {
    act(() => {
      editorStore.getState().closeDocument('menu-doc');
      editorStore.getState().openDocument({
        id: 'menu-doc',
        name: '测试.pdf',
        dirty: false,
        version: 0,
        pages: [{ index: 0, width: 600, height: 800, objects: [] }],
      });
    });
  });

  /** 打开“文件”菜单，返回里面叫“优化保存…”的那一项。 */
  function optimizeItem(host: EditorHost | null, run: string[] = []) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.file,
    )!;
    act(() => menu.click());
    return item(container, t.menuItems.optimizeSave);
  }

  it('紧跟在“另存为…”下面，引擎打开的文档能点，点了交给外壳执行', () => {
    const run: string[] = [];
    const found = optimizeItem(optimizing, run);
    expect(found.disabled).toBe(false);
    expect(found.title).toBe(t.commandHints['file.optimizeSave']);
    const labels = [...container!.querySelectorAll('.mg-menu-label')].map((el) => el.textContent);
    expect(labels.indexOf(t.menuItems.optimizeSave)).toBe(labels.indexOf(t.menuItems.saveAs) + 1);
    act(() => found.click());
    expect(run).toEqual(['file.optimizeSave']);
  });

  it('没开文档、宿主做不了、模拟文档、没有宿主时灰着', () => {
    for (const host of [engineHost, { ...optimizing, documentEditor: () => undefined }, null]) {
      const run: string[] = [];
      const found = optimizeItem(host, run);
      expect(found.disabled).toBe(true);
      act(() => found.click());
      expect(run).toEqual([]);
      act(() => root?.unmount());
      container?.remove();
    }
    act(() => editorStore.getState().closeDocument('menu-doc'));
    expect(optimizeItem(optimizing).disabled).toBe(true);
  });

  it('已签名、加了密的文档：灰着，悬停写原因；别的文档不受影响', () => {
    const found = optimizeItem(optimizing);
    for (const [protection, reason] of [
      [{ signed: true }, t.optimize.signed],
      [{ encrypted: true }, t.optimize.encrypted],
      [{ signed: true, encrypted: true }, t.optimize.signed],
    ] as const) {
      act(() => editorStore.getState().setProtection('menu-doc', protection));
      expect(found.disabled).toBe(true);
      expect(found.title).toBe(withHint('file.optimizeSave', reason));
    }
    act(() => editorStore.getState().setProtection('menu-doc', {}));
    expect(found.disabled).toBe(false);
    act(() => editorStore.getState().setProtection('menu-doc', { encrypted: true }));
    act(() => {
      editorStore.getState().openDocument({
        id: 'menu-doc-2',
        name: '另一份.pdf',
        dirty: false,
        version: 0,
        pages: [{ index: 0, width: 600, height: 800, objects: [] }],
      });
    });
    expect(found.disabled).toBe(false);
    expect(found.title).toBe(t.commandHints['file.optimizeSave']);
    act(() => editorStore.getState().closeDocument('menu-doc-2'));
  });
});

describe('菜单栏：新建套打模板', () => {
  function openFileMenu(host: EditorHost | null, run: string[]): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.file,
    )!;
    act(() => menu.click());
    return container;
  }

  const templates: TemplateHost = {
    list: () => Promise.resolve([]),
    create: () => Promise.resolve(),
    store: () => Promise.reject(new Error('用不到')),
  };
  const overlay: OverlayHost = {
    pickBase: () => Promise.resolve(null),
    basePage: () => Promise.reject(new Error('用不到')),
    create: () => Promise.resolve(),
  };

  it('宿主能做套打模板：在“存储为模板…”下面，没开着文档也能点，点了交给外壳', () => {
    const run: string[] = [];
    const view = openFileMenu({ ...engineHost, templates, overlay }, run);
    const labels = [...view.querySelectorAll('.mg-menu-popup .mg-menu-label')].map(
      (label) => label.textContent,
    );
    expect(labels[labels.indexOf(t.menuItems.saveTemplate) + 1]).toBe(t.menuItems.newOverlay);
    act(() => item(view, t.menuItems.newOverlay).click());
    expect(run).toEqual(['file.newOverlay']);
    act(() => root?.unmount());
    container?.remove();
    act(() => editorStore.getState().closeDocument('menu-doc'));
    const empty = openFileMenu({ ...engineHost, overlay }, []);
    expect(item(empty, t.menuItems.newOverlay).disabled).toBe(false);
  });

  it('宿主不能做套打模板、没有宿主：菜单里没有这一项', () => {
    for (const host of [{ ...engineHost, templates }, null]) {
      const view = openFileMenu(host, []);
      expect(item(view, t.menuItems.newOverlay)).toBeUndefined();
      act(() => root?.unmount());
      container?.remove();
    }
  });

  it('宿主能管理模板：有“从模板新建…”“导入模板…”“管理模板…”，没开着文档也能点', () => {
    act(() => editorStore.getState().closeDocument('menu-doc'));
    const run: string[] = [];
    const managed = { ...templates, library: {} as TemplateLibraryHost };
    for (const label of ['从模板新建…', '导入模板…', '管理模板…']) {
      const view = openFileMenu({ ...engineHost, templates: managed }, run);
      expect(item(view, label).disabled).toBe(false);
      act(() => item(view, label).click());
      act(() => root?.unmount());
      container?.remove();
    }
    expect(run).toEqual(['file.newFromTemplate', 'file.importTemplate', 'file.manageTemplates']);
  });

  it('宿主不能管理模板：只有“从模板新建…”；没有模板库时三项都没有', () => {
    const view = openFileMenu({ ...engineHost, templates }, []);
    expect(item(view, '从模板新建…')).toBeDefined();
    expect(item(view, '导入模板…')).toBeUndefined();
    expect(item(view, '管理模板…')).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();
    const none = openFileMenu(engineHost, []);
    expect(item(none, '从模板新建…')).toBeUndefined();
  });
});

describe('菜单栏：帮助', () => {
  function openHelpMenu(host: EditorHost | null, run: string[]): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.help,
    )!;
    act(() => menu.click());
    return container;
  }

  const diagnostics: DiagnosticsHost = {
    about: () => Promise.reject(new Error('用不到')),
    thirdPartyLicenses: () => Promise.resolve(null),
    preview: () => Promise.reject(new Error('用不到')),
    export: () => Promise.reject(new Error('用不到')),
    reveal: () => Promise.resolve(),
  };

  it('宿主有诊断包：“导出诊断包…”和“关于 MagPDF”都能点，点了交给外壳执行', () => {
    const run: string[] = [];
    const view = openHelpMenu({ ...engineHost, diagnostics }, run);
    expect(item(view, t.menuItems.diagnostics).disabled).toBe(false);
    expect(item(view, t.menuItems.about).disabled).toBe(false);
    act(() => item(view, t.menuItems.diagnostics).click());
    expect(run).toEqual(['help.diagnostics']);
    // 点完菜单收起来了：再打开帮助菜单点“关于”
    const help = [...view.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.help,
    )!;
    act(() => help.click());
    act(() => item(view, t.menuItems.about).click());
    expect(run).toEqual(['help.diagnostics', 'help.about']);
  });

  it('“用户手册”：主进程打得开时能点，没有时灰着', () => {
    const run: string[] = [];
    const view = openHelpMenu({ ...engineHost, openManual: () => Promise.resolve() }, run);
    expect(item(view, t.menuItems.manual).disabled).toBe(false);
    act(() => item(view, t.menuItems.manual).click());
    expect(run).toEqual(['help.manual']);
    act(() => root?.unmount());
    container?.remove();
    const without = openHelpMenu(engineHost, run);
    expect(item(without, t.menuItems.manual).disabled).toBe(true);
  });

  it('宿主没有诊断包、没有宿主：导出灰着点了没反应；“关于”用替身，照样能点', () => {
    for (const host of [engineHost, null]) {
      const run: string[] = [];
      const view = openHelpMenu(host, run);
      expect(item(view, t.menuItems.diagnostics).disabled).toBe(true);
      act(() => item(view, t.menuItems.diagnostics).click());
      expect(run).toEqual([]);
      expect(item(view, t.menuItems.about).disabled).toBe(false);
      act(() => item(view, t.menuItems.about).click());
      expect(run).toEqual(['help.about']);
      act(() => root?.unmount());
      container?.remove();
      root = null;
      container = null;
    }
  });

  it('“用户手册”还没有：灰着', () => {
    const view = openHelpMenu(null, []);
    expect(item(view, t.menuItems.manual).disabled).toBe(true);
  });
});

describe('菜单栏：文字', () => {
  function openTextMenu(host: EditorHost | null, run: string[]): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.text,
    )!;
    act(() => menu.click());
    return container;
  }

  it('字符…、段落…：引擎的文档、模拟文档、没有宿主都能点，点了交给外壳打开面板', () => {
    const hosts = [engineHost, { ...engineHost, documentEditor: () => undefined }, null];
    const entries = [
      [t.menuItems.character, 'text.character'],
      [t.menuItems.paragraph, 'text.paragraph'],
    ] as const;
    for (const host of hosts) {
      for (const [label, command] of entries) {
        const run: string[] = [];
        const view = openTextMenu(host, run);
        expect(item(view, label).disabled).toBe(false);
        act(() => item(view, label).click());
        expect(run).toEqual([command]);
        act(() => root?.unmount());
        container?.remove();
      }
    }
  });
});

describe('菜单栏：显示填写顺序', () => {
  const backdrop: PageObject = {
    id: 'bg',
    type: 'image',
    name: '底图',
    bbox: { x: 0, y: 0, width: 600, height: 800 },
    backdrop: true,
  };

  function openViewMenu(run: string[] = []): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={null}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.view,
    )!;
    act(() => menu.click());
    return container;
  }

  it('没有底图的文档灰着；套打的文档能点，开着时打勾', () => {
    let view = openViewMenu();
    expect(item(view, t.menuItems.showTabOrder).disabled).toBe(true);
    act(() => root?.unmount());
    container?.remove();

    act(() => {
      const snapshot = editorStore.getState().documents['menu-doc']!.snapshot;
      editorStore.getState().updateSnapshot('menu-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: [backdrop] }],
      });
    });
    const run: string[] = [];
    view = openViewMenu(run);
    const entry = item(view, t.menuItems.showTabOrder);
    expect(entry.disabled).toBe(false);
    expect(entry.querySelector('.mg-menu-check svg')).toBeNull();
    act(() => entry.click());
    expect(run).toEqual(['view.tabOrder']);
    act(() => root?.unmount());
    container?.remove();

    act(() => editorStore.getState().setTabOrderMode('menu-doc', true));
    view = openViewMenu();
    expect(item(view, t.menuItems.showTabOrder).querySelector('.mg-menu-check svg')).not.toBeNull();
  });
});

describe('菜单栏：视图里的参考线、网格、吸附', () => {
  function openViewMenu(run: string[] = []): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={null}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.view,
    )!;
    act(() => menu.click());
    return container;
  }
  const ticked = (view: HTMLElement, label: string) =>
    item(view, label).querySelector('.mg-menu-check svg') !== null;
  const close = () => {
    act(() => root?.unmount());
    container?.remove();
  };

  afterEach(() => {
    act(() => {
      const state = editorStore.getState();
      state.setViewAids(DEFAULT_VIEW_AIDS);
      state.setGuidesLocked(false);
    });
  });

  it('默认参考线、吸附打勾，网格不打勾；点一下交给外壳；没有参考线时“清除参考线”灰着', () => {
    const run: string[] = [];
    let view = openViewMenu(run);
    expect(ticked(view, t.menuItems.guides)).toBe(true);
    expect(ticked(view, t.menuItems.grid)).toBe(false);
    expect(ticked(view, t.menuItems.snap)).toBe(true);
    expect(ticked(view, t.menuItems.lockGuides)).toBe(false);
    expect(item(view, t.menuItems.clearGuides).disabled).toBe(true);
    expect(item(view, t.menuItems.guides).querySelector('.mg-menu-key')?.textContent).toBe(
      'Ctrl+;',
    );
    expect(item(view, t.menuItems.grid).querySelector('.mg-menu-key')?.textContent).toBe("Ctrl+'");
    act(() => item(view, t.menuItems.grid).click());
    expect(run).toEqual(['view.toggleGrid']);
    close();

    act(() => {
      const state = editorStore.getState();
      state.addGuide('menu-doc', 0, 'x', 100);
      state.setViewAids({
        showGrid: true,
        snapTo: { ...DEFAULT_VIEW_AIDS.snapTo, objects: false },
      });
      state.setGuidesLocked(true);
    });
    view = openViewMenu(run);
    expect(ticked(view, t.menuItems.grid)).toBe(true);
    expect(ticked(view, t.menuItems.lockGuides)).toBe(true);
    expect(item(view, t.menuItems.clearGuides).disabled).toBe(false);
    act(() => item(view, t.menuItems.snapTo).click());
    expect(ticked(view, t.snapTo.page)).toBe(true);
    expect(ticked(view, t.snapTo.objects)).toBe(false);
    act(() => item(view, t.snapTo.objects).click());
    expect(run.at(-1)).toBe('view.snapToObjects');
  });
});

describe('菜单栏：拆开内容组', () => {
  const box = { x: 0, y: 0, width: 9, height: 9 };
  /** 第 1 页从下到上：内容组 f1、路径 r1、组件 c1、识别出来的文字层 o1、内容组 f2、文件里锁着的内容组 f3 */
  const pageObjects: PageObject[] = [
    { id: 'f1', type: 'form', name: '内容组 1', bbox: box },
    { id: 'r1', type: 'path', name: '框', bbox: box },
    { id: 'c1', type: 'component', name: '条码', bbox: box },
    { id: 'o1', type: 'form', name: '文字层', bbox: box, ocrText: true },
    { id: 'f2', type: 'form', name: '内容组 2', bbox: box },
    { id: 'f3', type: 'form', name: '内容组 3', bbox: box, locked: true },
  ];
  function withObjects(overlayOnly = false) {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['menu-doc']!.snapshot;
      const { overlayOnly: _before, ...page } = snapshot.pages[0]!;
      state.updateSnapshot('menu-doc', {
        ...snapshot,
        pages: [
          {
            ...page,
            ...(overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
            objects: pageObjects,
          },
        ],
      });
    });
  }
  /** 修改入口：只会拆开内容组（菜单项只看它会不会拆，点了之后由外壳的命令去拆） */
  const exploding = (): EditorHost => ({
    ...engineHost,
    documentEditor: () => ({ explodeForm: () => undefined }) as unknown as DocumentEditor,
  });

  function openObjectMenu(host: EditorHost | null, run: string[]): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.object,
    )!;
    act(() => menu.click());
    return container;
  }
  const select = (...ids: string[]) =>
    act(() => editorStore.getState().setSelection('menu-doc', ids));

  it('在“对象”菜单里、取消编组的后面；没有快捷键', () => {
    withObjects();
    const view = openObjectMenu(exploding(), []);
    const labels = [...view.querySelectorAll('.mg-menu-popup .mg-menu-label')].map(
      (label) => label.textContent,
    );
    const at = labels.indexOf(t.menuItems.explodeForm);
    expect(at).toBeGreaterThan(-1);
    expect(labels[at - 1]).toBe(t.menuItems.ungroup);
    expect(item(view, t.menuItems.explodeForm).getAttribute('role')).toBe('menuitem');
    expect(item(view, t.menuItems.explodeForm).querySelector('.mg-menu-key')?.textContent).toBe('');
  });

  it('选中的正好是一个内容组：能点，点了交给外壳执行 object.explodeForm', () => {
    withObjects();
    select('f1');
    const run: string[] = [];
    const view = openObjectMenu(exploding(), run);
    expect(item(view, t.menuItems.explodeForm).disabled).toBe(false);
    act(() => item(view, t.menuItems.explodeForm).click());
    expect(run).toEqual(['object.explodeForm']);
  });

  it('什么也没选、选了不止一个、选的不是内容组（路径、组件、识别出来的文字层）：灰着，点了没反应', () => {
    withObjects();
    const run: string[] = [];
    const view = openObjectMenu(exploding(), run);
    const button = () => item(view, t.menuItems.explodeForm);
    expect(button().disabled).toBe(true);
    for (const selection of [['f1', 'f2'], ['f1', 'r1'], ['r1'], ['c1'], ['o1']]) {
      select(...selection);
      expect(button().disabled).toBe(true);
    }
    act(() => button().click());
    expect(run).toEqual([]);
    // 选中的换成一个内容组，又能点了
    select('f2');
    expect(button().disabled).toBe(false);
  });

  it('选中的内容组在只能叠加内容的页上：灰着；那一页又能修改了，又能点', () => {
    withObjects(true);
    select('f1');
    const view = openObjectMenu(exploding(), []);
    expect(item(view, t.menuItems.explodeForm).disabled).toBe(true);
    withObjects(false);
    expect(item(view, t.menuItems.explodeForm).disabled).toBe(false);
  });

  it('选中的内容组是锁着的：灰着', () => {
    withObjects();
    select('f3');
    const view = openObjectMenu(exploding(), []);
    expect(item(view, t.menuItems.explodeForm).disabled).toBe(true);
  });

  it('模拟文档（没有修改入口）、修改入口不会拆、没有宿主：灰着', () => {
    withObjects();
    select('f1');
    for (const host of [
      { ...engineHost, documentEditor: () => undefined },
      engineHost,
      null,
    ] satisfies (EditorHost | null)[]) {
      const view = openObjectMenu(host, []);
      expect(item(view, t.menuItems.explodeForm).disabled).toBe(true);
      act(() => root?.unmount());
      container?.remove();
    }
  });
});

describe('菜单栏：剪切路径', () => {
  const box = { x: 0, y: 0, width: 9, height: 9 };
  /** 第 1 页从下到上：色块 r1、已经剪过的文字 t1、形状 s1 */
  const pageObjects: PageObject[] = [
    { id: 'r1', type: 'path', name: '色块', bbox: box },
    { id: 't1', type: 'text', name: '收货人', bbox: box, clipped: true },
    { id: 's1', type: 'path', name: '椭圆', bbox: box },
  ];
  const clipping = (): EditorHost => ({
    ...engineHost,
    documentEditor: () => ({ setClip: () => undefined }) as unknown as DocumentEditor,
  });

  function openObjectMenu(host: EditorHost, run: string[]): HTMLDivElement {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['menu-doc']!.snapshot;
      state.updateSnapshot('menu-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: pageObjects }],
      });
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.object,
    )!;
    act(() => menu.click());
    return container;
  }
  const select = (...ids: string[]) =>
    act(() => editorStore.getState().setSelection('menu-doc', ids));

  it('两项都在“对象”菜单里，写着 Ctrl+7、Ctrl+Alt+7', () => {
    const view = openObjectMenu(clipping(), []);
    const keyOf = (label: string) => item(view, label).querySelector('.mg-menu-key')?.textContent;
    expect(keyOf(t.menuItems.clipWithShape)).toBe('Ctrl+7');
    expect(keyOf(t.menuItems.releaseClip)).toBe('Ctrl+Alt+7');
  });

  it('不能做时灰着、悬停写原因；能做时点了交给外壳执行', () => {
    const run: string[] = [];
    const view = openObjectMenu(clipping(), run);
    const clip = () => item(view, t.menuItems.clipWithShape);
    const release = () => item(view, t.menuItems.releaseClip);
    const clipLine = (reason: string) => withHint('object.clipWithShape', reason);
    const releaseLine = (reason: string) => withHint('object.releaseClip', reason);
    expect([clip().disabled, clip().title]).toEqual([true, clipLine(t.clip.selectTwo)]);
    expect([release().disabled, release().title]).toEqual([
      true,
      releaseLine(t.unavailable.selectFirst),
    ]);

    select('r1', 't1');
    expect([clip().disabled, clip().title]).toEqual([true, clipLine(t.clip.topNotShape)]);
    expect(release().disabled).toBe(false);

    select('r1', 's1');
    expect([clip().disabled, clip().title]).toEqual([
      false,
      t.commandHints['object.clipWithShape'],
    ]);
    expect([release().disabled, release().title]).toEqual([true, releaseLine(t.clip.notClipped)]);

    act(() => clip().click());
    expect(run).toEqual(['object.clipWithShape']);
  });

  it('修改入口不会剪切（模拟文档、老引擎）：灰着', () => {
    const view = openObjectMenu(engineHost, []);
    select('r1', 's1');
    expect(item(view, t.menuItems.clipWithShape).disabled).toBe(true);
    select('t1');
    expect(item(view, t.menuItems.releaseClip).disabled).toBe(true);
    expect(item(view, t.menuItems.releaseClip).title).toBe(
      withHint('object.releaseClip', t.clip.unsupported),
    );
  });
});

describe('菜单栏：对象 → 变换、对齐', () => {
  const rects: PageObject[] = [1, 2].map((n) => ({
    id: `r${n}`,
    type: 'path',
    name: `框 ${n}`,
    bbox: { x: n * 40, y: 10, width: 20, height: 20 },
  }));

  function open(host: EditorHost | null, submenu: string, run: string[] = []): HTMLDivElement {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['menu-doc']!.snapshot;
      state.updateSnapshot('menu-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: rects }],
      });
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={host}>
            <MenuBar workspace="freight" showRulers showFrameStats={false} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.object,
    )!;
    act(() => menu.click());
    act(() => item(container!, submenu).click());
    return container;
  }
  const select = (...ids: string[]) =>
    act(() => editorStore.getState().setSelection('menu-doc', ids));
  const state = (view: HTMLElement, label: string) => [
    item(view, label).disabled,
    item(view, label).title,
  ];

  afterEach(() => {
    act(() => {
      editorStore.getState().setAlignTo('selection');
      editorStore.getState().setTransform(null);
    });
  });

  it('变换：自由变换写着 Ctrl+T；没选中灰着；模拟文档不能翻转、旋转', () => {
    const run: string[] = [];
    const view = open(null, t.transform.menu, run);
    expect(state(view, t.menuItems.freeTransform)).toEqual([
      true,
      withHint('object.freeTransform', t.transform.nothingSelected),
    ]);
    select('r1');
    expect(item(view, t.menuItems.freeTransform).querySelector('.mg-menu-key')?.textContent).toBe(
      'Ctrl+T',
    );
    expect(state(view, t.transform.flipHorizontal)).toEqual([true, t.transform.needsEngine]);
    expect(state(view, t.transform.rotateRight)).toEqual([true, t.transform.needsEngine]);
    act(() => item(view, t.menuItems.freeTransform).click());
    expect(run).toEqual(['object.freeTransform']);
    expect(view.querySelector('.mg-menu-popup')).toBeNull();
  });

  it('对齐：做不了写原因；下面两项单选，记着现在对齐到哪', () => {
    const run: string[] = [];
    const view = open(engineHost, t.transform.alignMenu, run);
    expect(state(view, t.options.alignLeft)).toEqual([true, t.transform.nothingSelected]);
    // 只选中一个也能对齐（按页面），分布要三个
    select('r1');
    expect(item(view, t.options.alignLeft).disabled).toBe(false);
    select('r1', 'r2');
    expect(item(view, t.options.alignLeft).disabled).toBe(false);
    expect(state(view, t.transform.distributeHorizontal)).toEqual([
      true,
      withHint('object.distributeHorizontal', t.transform.needThree),
    ]);
    const radio = (label: string) => [
      item(view, label).getAttribute('role'),
      item(view, label).getAttribute('aria-checked'),
    ];
    expect(radio(t.transform.alignToSelection)).toEqual(['menuitemradio', 'true']);
    expect(radio(t.transform.alignToPage)).toEqual(['menuitemradio', 'false']);
    act(() => item(view, t.transform.alignToPage).click());
    expect(run).toEqual(['object.alignToPage']);
  });

  it('键盘：右方向键打开子菜单、焦点到第一项，左方向键、Esc 收起、焦点回父项', () => {
    const view = open(engineHost, t.transform.menu);
    select('r1');
    const parent = item(view, t.transform.menu);
    const press = (target: Element, key: string) =>
      act(() => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    press(parent, 'ArrowLeft');
    expect(parent.getAttribute('aria-expanded')).toBe('false');
    parent.focus();
    press(parent, 'ArrowRight');
    expect(parent.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(item(view, t.menuItems.freeTransform));
    press(document.activeElement!, 'Escape');
    expect(parent.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(parent);
    // 子菜单收起后整个菜单还开着
    expect(view.querySelector('.mg-menu-popup')).not.toBeNull();
  });

  it('自由变换中：改文档的命令灰着，撤销看变换里做没做过动作', () => {
    select('r1');
    const view = open(engineHost, t.transform.menu);
    act(() =>
      editorStore.getState().setTransform({
        documentId: 'menu-doc',
        ids: ['r1'],
        start: rects[0]!.bbox,
        pose: startPose(rects[0]!.bbox),
        past: [],
        lockRatio: false,
        uniform: null,
        distort: null,
        rotate: null,
        origins: new Map(),
        pageOrigin: { x: 0, y: 0 },
      }),
    );
    expect(item(view, t.menuItems.freeTransform).disabled).toBe(true);
    expect(item(view, t.transform.flipVertical).disabled).toBe(false);
    const edit = [...view.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.edit,
    )!;
    act(() => edit.click());
    expect(item(view, t.menuItems.delete).disabled).toBe(true);
    expect(item(view, t.menuItems.undo).disabled).toBe(true);
    const current = editorStore.getState().transform!;
    act(() =>
      editorStore.getState().setTransform({ ...current, past: [startPose(rects[0]!.bbox)] }),
    );
    expect(item(view, t.menuItems.undo).disabled).toBe(false);
    expect(item(view, t.menuItems.redo).disabled).toBe(true);
  });
});

describe('菜单栏：做不了的灰着', () => {
  const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
    id,
    type: 'path',
    name: id,
    bbox: { x: 0, y: 0, width: 9, height: 9 },
    ...extra,
  });

  function showPage(page: Partial<PageSnapshot>): void {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['menu-doc']!.snapshot;
      state.updateSnapshot('menu-doc', {
        ...snapshot,
        pages: [{ index: 0, width: 600, height: 800, objects: [], ...page }],
      });
    });
  }

  const select = (...ids: string[]) =>
    act(() => editorStore.getState().setSelection('menu-doc', ids));

  function openTitle(view: HTMLElement, title: string): HTMLElement {
    const menu = [...view.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === title,
    )!;
    act(() => menu.click());
    return view;
  }

  const disabled = (view: HTMLElement, labels: readonly string[]) =>
    labels.map((label) => [label, item(view, label).disabled]);
  const all = (labels: readonly string[], value: boolean) => labels.map((label) => [label, value]);

  const editLabels = [t.menuItems.delete, t.menuItems.selectAll, t.menuItems.deselect];
  const zoomLabels = [
    t.menuItems.zoomIn,
    t.menuItems.zoomOut,
    t.menuItems.fitPage,
    t.menuItems.actualSize,
  ];

  it('没开文档：删除、全选、取消选择、缩放、关闭都灰着；“对齐到…”两项能换', () => {
    act(() => editorStore.getState().closeDocument('menu-doc'));
    const view = openEditMenu(engineHost);
    expect(disabled(view, editLabels)).toEqual(all(editLabels, true));
    openTitle(view, t.menu.view);
    expect(disabled(view, zoomLabels)).toEqual(all(zoomLabels, true));
    openTitle(view, t.menu.file);
    expect(item(view, t.menuItems.close).disabled).toBe(true);
    openTitle(view, t.menu.object);
    act(() => item(view, t.transform.alignMenu).click());
    expect(item(view, t.transform.alignToSelection).disabled).toBe(false);
    expect(item(view, t.transform.alignToPage).disabled).toBe(false);
  });

  it('什么也没选：删除、取消选择灰着；当前页上没有点得到的对象时全选灰着', () => {
    const view = openEditMenu(engineHost);
    expect(disabled(view, editLabels)).toEqual(all(editLabels, true));
    showPage({ objects: [object('r1'), object('r2')] });
    expect(item(view, t.menuItems.selectAll).disabled).toBe(false);
    expect(item(view, t.menuItems.delete).disabled).toBe(true);
    // 全锁住、全隐藏都点不到
    act(() => editorStore.getState().setLocked('menu-doc', ['r1', 'r2'], true));
    expect(item(view, t.menuItems.selectAll).disabled).toBe(true);
    act(() => editorStore.getState().setLocked('menu-doc', ['r1', 'r2'], false));
    act(() => editorStore.getState().setHidden('menu-doc', ['r1', 'r2'], true));
    expect(item(view, t.menuItems.selectAll).disabled).toBe(true);
  });

  it('删除：锁定的、隐藏着的、只能查看或只能添加的页上原有的灰着写原因；要权限密码的不灰', () => {
    showPage({ objects: [object('r1'), object('r2', { locked: true })] });
    const view = openEditMenu(engineHost);
    const state = () => [
      item(view, t.menuItems.delete).disabled,
      item(view, t.menuItems.delete).title,
    ];
    select('r1');
    expect(state()).toEqual([false, '']);
    expect(item(view, t.menuItems.deselect).disabled).toBe(false);
    select('r1', 'r2');
    expect(state()).toEqual([true, t.grouping.lockedSelection]);
    // 隐藏时会从选区里拿掉，再从图层面板点回来选中
    act(() => editorStore.getState().setHidden('menu-doc', ['r1'], true));
    select('r1');
    expect(state()).toEqual([true, t.deleteBlocked.hidden]);
    act(() => editorStore.getState().setHidden('menu-doc', ['r1'], false));
    showPage({
      objects: [object('r1'), object('a1', { added: true })],
      overlayOnly: { reason: '测试' },
    });
    expect(state()).toEqual([true, t.deleteBlocked.overlayOnly]);
    select('a1');
    expect(state()).toEqual([false, '']);
    showPage({
      objects: [object('r1')],
      overlayOnly: { reason: '这一页打不开', readOnly: true },
    });
    select('r1');
    expect(state()).toEqual([true, '这一页打不开']);
    showPage({ objects: [object('r1')] });
    act(() =>
      editorStore.getState().setProtection('menu-doc', {
        permissions: { modify: false, assemble: false, copy: true, print: 'full' },
      }),
    );
    expect(state()).toEqual([false, '']);
  });

  it('放到最大了放大灰着，缩到最小了缩小灰着', () => {
    const view = openTitle(openEditMenu(engineHost), t.menu.view);
    const zoom = (value: number) =>
      act(() => {
        const state = editorStore.getState();
        state.setView('menu-doc', { ...state.documents['menu-doc']!.view, zoom: value });
      });
    zoom(MAX_ZOOM);
    expect(disabled(view, zoomLabels)).toEqual([
      [t.menuItems.zoomIn, true],
      [t.menuItems.zoomOut, false],
      [t.menuItems.fitPage, false],
      [t.menuItems.actualSize, false],
    ]);
    zoom(MIN_ZOOM);
    expect(item(view, t.menuItems.zoomIn).disabled).toBe(false);
    expect(item(view, t.menuItems.zoomOut).disabled).toBe(true);
  });
});

describe('菜单栏：开发用的两项', () => {
  function openViewMenu(devTools: boolean, run: string[]): HTMLDivElement {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      run: (command: string) => {
        run.push(command);
        return true;
      },
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <EditorHostContext.Provider value={engineHost}>
            <MenuBar workspace="freight" showRulers showFrameStats devTools={devTools} />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    const menu = [...container.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.view,
    )!;
    act(() => menu.click());
    return container;
  }

  it('打包出来的程序里视图菜单没有帧时间统计和性能基准', () => {
    const view = openViewMenu(false, []);
    expect(item(view, t.menuItems.frameStats)).toBeUndefined();
    expect(item(view, t.menuItems.benchmark)).toBeUndefined();
    // 别的项照旧
    expect(item(view, t.menuItems.grid)).toBeDefined();
  });

  it('开发版里两项都在，点了交给外壳', () => {
    const run: string[] = [];
    const view = openViewMenu(true, run);
    // showFrameStats 开着：打着勾
    expect(item(view, t.menuItems.frameStats).querySelector('.mg-menu-check svg')).not.toBeNull();
    act(() => item(view, t.menuItems.benchmark).click());
    expect(run).toEqual(['window.benchmark']);
  });
});

describe('菜单栏：设为不打印', () => {
  const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
    id,
    type: 'path',
    name: id,
    bbox: { x: 0, y: 0, width: 9, height: 9 },
    ...extra,
  });

  it('对象菜单按选中的写“设为不打印”或“恢复打印”；套打底图灰着写原因', () => {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['menu-doc']!.snapshot;
      const objects = [
        object('bg', { backdrop: true, locked: true }),
        object('a'),
        object('b', { noPrint: true }),
      ];
      state.updateSnapshot('menu-doc', {
        ...snapshot,
        pages: [{ index: 0, width: 600, height: 800, objects }],
      });
    });
    const view = openEditMenu(null);
    const open = [...view.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.object,
    )!;
    act(() => open.click());
    const select = (...ids: string[]) =>
      act(() => editorStore.getState().setSelection('menu-doc', ids));
    select('a', 'b');
    expect(item(view, t.menuItems.setNoPrint).disabled).toBe(false);
    expect(item(view, t.menuItems.restorePrint)).toBeUndefined();
    select('b');
    expect(item(view, t.menuItems.restorePrint).disabled).toBe(false);
    select('bg');
    expect(item(view, t.menuItems.setNoPrint).disabled).toBe(true);
    expect(item(view, t.menuItems.setNoPrint).title).toBe(
      withHint('object.togglePrint', t.noPrint.backdrop),
    );
  });
});
