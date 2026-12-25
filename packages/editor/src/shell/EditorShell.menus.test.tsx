// @vitest-environment jsdom
// 菜单栏上的项点了要有反应（真的外壳、真的会话，接假引擎）。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import { t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { PANEL_IDS } from '../workspace/workspaceTypes';
import { EditorShell } from './EditorShell';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

/** 和 `EditorShell.test.tsx` 一样：jsdom 没有的东西给最小桩，外壳才挂得上。 */
beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver ??= StubResizeObserver as unknown as typeof ResizeObserver;
  const original = HTMLCanvasElement.prototype.getContext;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
    ...rest: unknown[]
  ) {
    if (contextId === 'webgl2') return null;
    return (original as (...args: unknown[]) => unknown).call(this, contextId, ...rest);
  } as unknown as HTMLCanvasElement['getContext']);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let session: EngineSession | null = null;
/** 这次挂上去的外壳用的工作区存储 */
let storage = new Map<string, string>();

const store = editorStore;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    for (const id of [...store.getState().documentOrder]) store.getState().closeDocument(id);
    store.getState().setStatusMessage(null);
    store.getState().setTool('select');
    store.getState().setAlignTo('selection');
    if (store.getState().panelsHidden) store.getState().togglePanelsHidden();
    store.getState().setComponentPanelMode('expanded');
  });
  session?.dispose();
  session = null;
});

function memoryStorage(): WorkspaceStorage {
  const map = new Map<string, string>();
  storage = map;
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * `document` 时开着一页三个方块 `p0-1`、`p0-2`、`p0-3`；否则什么文档也不开。`keep` 是上一次挂外壳用的工作区
 * 存储（重启）。
 */
async function mount(document_: boolean, keep?: WorkspaceStorage) {
  const engine = new FakeEngine();
  const info = document_
    ? engine.open('提单.pdf', [
        {
          pageId: 20,
          width: 300,
          height: 440,
          rotate: 0,
          cropBox: [0, 0, 300, 440],
          objects: [1, 2, 3].map((id) => ({
            id,
            kind: 'path' as const,
            bbox: [id * 60, 300, id * 60 + 40, 340],
          })),
        },
      ])
    : null;
  session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve(info ? [info] : []),
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const used = keep ?? memoryStorage();
  await act(async () => {
    root!.render(
      <EditorShell store={store} storage={used} demoDocuments={false} host={session!} />,
    );
  });
  await act(async () => session!.attach());
  await settle();
  return { doc: () => store.getState().documents['engine-1']!, storage: used };
}

const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.mg-menubar .mg-menu-item')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === label,
  )!;

/** 点开菜单栏上的一个菜单，再点里面的一项。 */
async function pick(title: string, ...labels: string[]) {
  await act(async () =>
    [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')]
      .find((button) => button.textContent === title)!
      .click(),
  );
  await settle();
  for (const label of labels) {
    await act(async () => menuItem(label).click());
    await settle();
  }
}

describe('菜单栏', () => {
  it('没开文档时“对齐到…”照样能换', async () => {
    await mount(false);
    await pick(t.menu.object, t.transform.alignMenu, t.transform.alignToPage);
    expect(store.getState().alignTo).toBe('page');
    await pick(t.menu.object, t.transform.alignMenu, t.transform.alignToSelection);
    expect(store.getState().alignTo).toBe('selection');
  });

  it.each(['hand', 'zoom', 'text', 'crop'] as const)(
    '换着别的工具（%s）时，编辑菜单的删除、全选、取消选择照样做',
    async (tool) => {
      const { doc } = await mount(true);
      await act(async () => store.getState().setTool(tool));
      await settle();
      await pick(t.menu.edit, t.menuItems.selectAll);
      expect(doc().selection).toEqual(['p0-1', 'p0-2', 'p0-3']);
      await pick(t.menu.edit, t.menuItems.deselect);
      expect(doc().selection).toEqual([]);
      await act(async () => store.getState().setSelection('engine-1', ['p0-2']));
      await settle();
      await pick(t.menu.edit, t.menuItems.delete);
      expect(doc().snapshot.pages[0]!.objects).toHaveLength(2);
    },
  );
});

/** 这块面板看得见吗：dockview 把藏起来的组外面那层 `.dv-view` 的 `visible` 拿掉。 */
function shown(selector: string): boolean {
  const element = document.querySelector(selector);
  if (!element) return false;
  for (
    let view = element.closest('.dv-view');
    view;
    view = view.parentElement?.closest('.dv-view') ?? null
  ) {
    if (!view.classList.contains('visible')) return false;
  }
  return true;
}

const COMPONENTS_PANEL = '.mg-components-panel';
const PROPERTIES_PANEL = '.mg-properties-panel';
const RIGHT_STRIP = '.mg-strip-right';

async function pressTab() {
  await act(async () => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
  });
  await settle();
}

describe('窗口菜单里的面板开关', () => {
  it('“组件”只管组件面板：展开着就藏起来，藏着、折叠着就展开', async () => {
    await mount(false);
    const item = () => menuItem(t.panels.components);
    await pick(t.menu.window);
    expect(item().getAttribute('role')).toBe('menuitemcheckbox');
    expect(item().getAttribute('aria-checked')).toBe('true');
    await act(async () => item().click());
    await settle();
    expect(shown(COMPONENTS_PANEL)).toBe(false);
    expect(shown(PROPERTIES_PANEL)).toBe(true);
    expect(store.getState().panelsHidden).toBe(false);

    await pick(t.menu.window);
    expect(item().getAttribute('aria-checked')).toBe('false');
    await act(async () => item().click());
    await settle();
    expect(shown(COMPONENTS_PANEL)).toBe(true);

    await act(async () => store.getState().setComponentPanelMode('collapsed'));
    await settle();
    await pick(t.menu.window);
    expect(item().getAttribute('aria-checked')).toBe('false');
    await act(async () => item().click());
    await settle();
    expect(store.getState().componentPanelMode).toBe('expanded');
    expect(shown(COMPONENTS_PANEL)).toBe(true);
  });

  it('“收起全部面板”和按 Tab 一样：只剩文档区，再来一次放回来，本来藏着的照样藏着', async () => {
    await mount(true);
    await pick(t.menu.window, t.panels.components);
    await pick(t.menu.window, t.menuItems.hidePanels);
    expect(shown(PROPERTIES_PANEL)).toBe(false);
    expect(shown(RIGHT_STRIP)).toBe(false);
    expect(shown('.mg-doc-panel')).toBe(true);

    await pick(t.menu.window, t.menuItems.showPanels);
    expect(shown(PROPERTIES_PANEL)).toBe(true);
    expect(shown(RIGHT_STRIP)).toBe(true);
    expect(shown(COMPONENTS_PANEL)).toBe(false);

    await pressTab();
    expect(store.getState().panelsHidden).toBe(true);
    expect(shown(PROPERTIES_PANEL)).toBe(false);
    await pressTab();
    expect(shown(PROPERTIES_PANEL)).toBe(true);
  });

  it('面板收着时点“组件”“字体”：先把面板放出来', async () => {
    await mount(false);
    await pick(t.menu.window, t.menuItems.hidePanels);
    await pick(t.menu.window, t.panels.components);
    expect(store.getState().panelsHidden).toBe(false);
    expect(shown(COMPONENTS_PANEL)).toBe(true);

    await pick(t.menu.window, t.menuItems.hidePanels);
    await pick(t.menu.window, t.panels.fonts);
    expect(store.getState().panelsHidden).toBe(false);
    expect(shown(PROPERTIES_PANEL)).toBe(true);
  });

  it('面板收着时换工作区：按整套布局摆出来，记下来的不是收着的样子', async () => {
    await mount(false);
    await pick(t.menu.window, t.menuItems.hidePanels);
    await pick(t.menu.window, t.workspaces.basic);
    expect(store.getState().panelsHidden).toBe(false);
    expect(shown(PROPERTIES_PANEL)).toBe(true);
    for (const value of storage.values()) expect(value).not.toContain('maximizedNode');
  });
});

/** 停靠着的面板的标签 */
const tabOf = (title: string) =>
  [...document.querySelectorAll<HTMLElement>('.dv-default-tab')].find(
    (tab) => tab.querySelector('.dv-default-tab-content')?.textContent === title,
  );

/** 这个面板的标签在它那一组最前面吗 */
const inFront = (title: string) => !!tabOf(title)?.closest('.dv-tab')?.matches('.dv-active-tab');

/** 点面板标签上的“×”。 */
async function closeTab(title: string) {
  await act(async () =>
    tabOf(title)!.querySelector<HTMLButtonElement>('.dv-default-tab-action')!.click(),
  );
  await settle();
}

/** 点开“窗口”菜单看一项打没打勾，再收起菜单。 */
async function checkedInWindowMenu(label: string): Promise<boolean> {
  await pick(t.menu.window);
  const value = menuItem(label).getAttribute('aria-checked') === 'true';
  await pick(t.menu.window);
  return value;
}

/** 看得见的“没有打开的文档”水印：空着的侧边组才会有 */
const watermarks = () =>
  [...document.querySelectorAll('.mg-watermark')].filter((element) => {
    for (
      let view = element.closest('.dv-view');
      view;
      view = view.parentElement?.closest('.dv-view') ?? null
    ) {
      if (!view.classList.contains('visible')) return false;
    }
    return true;
  });

describe('窗口菜单：全部面板', () => {
  it('列出全部面板，停靠着的打勾，没开的不打勾', async () => {
    await mount(true);
    await pick(t.menu.window);
    const items = [...document.querySelectorAll<HTMLButtonElement>('.mg-menubar .mg-menu-item')];
    const labels = items.map((item) => item.querySelector('.mg-menu-label')!.textContent);
    const panels = [
      'components',
      'properties',
      'fill',
      'character',
      'paragraph',
      'swatches',
      'layers',
      'pages',
      'history',
      'navigator',
      'info',
      'fonts',
      'recognition',
    ] as const;
    expect(labels.slice(-panels.length)).toEqual(panels.map((id) => t.panels[id]));
    expect([...new Set(panels)].sort()).toEqual([...PANEL_IDS].sort());
    expect(
      panels.filter((id) => menuItem(t.panels[id]).getAttribute('aria-checked') === 'true'),
    ).toEqual([
      'components',
      'properties',
      'fill',
      'character',
      'paragraph',
      'layers',
      'pages',
      'history',
      'navigator',
    ]);
  });

  it('开着但不在前面的点了切到前面，已经在最前面的点了关掉，再点打开', async () => {
    await mount(true);
    expect(inFront(t.panels.layers)).toBe(true);
    await pick(t.menu.window, t.panels.history);
    expect(inFront(t.panels.history)).toBe(true);
    expect(await checkedInWindowMenu(t.panels.history)).toBe(true);

    await pick(t.menu.window, t.panels.history);
    expect(tabOf(t.panels.history)).toBeUndefined();
    expect(await checkedInWindowMenu(t.panels.history)).toBe(false);

    await pick(t.menu.window, t.panels.history);
    expect(inFront(t.panels.history)).toBe(true);
    // 和图层、页面在同一组
    expect(tabOf(t.panels.history)!.closest('.dv-groupview')).toBe(
      tabOf(t.panels.layers)!.closest('.dv-groupview'),
    );
  });

  it('点标签上的“×”关掉的组件面板，“窗口 > 组件”放回左边原来的地方', async () => {
    await mount(true);
    await closeTab(t.panels.components);
    expect(shown(COMPONENTS_PANEL)).toBe(false);
    expect(watermarks()).toEqual([]);
    expect(store.getState().componentPanelMode).toBe('hidden');
    expect(await checkedInWindowMenu(t.panels.components)).toBe(false);

    await pick(t.menu.window, t.panels.components);
    expect(shown(COMPONENTS_PANEL)).toBe(true);
    // 最左边那一组
    expect(document.querySelector('.dv-groupview')!.querySelector(COMPONENTS_PANEL)).not.toBeNull();
    expect(await checkedInWindowMenu(t.panels.components)).toBe(true);

    // 新建套打以后要展开组件面板，走的是同一条路
    await closeTab(t.panels.components);
    await act(async () => store.getState().setComponentPanelMode('expanded'));
    await settle();
    expect(shown(COMPONENTS_PANEL)).toBe(true);
  });

  it('右边一整列都关掉了不留空白列，从菜单打开时放回右边', async () => {
    await mount(true);
    for (const id of ['fill', 'properties', 'character', 'paragraph'] as const) {
      if (tabOf(t.panels[id])) await closeTab(t.panels[id]);
    }
    for (const id of ['layers', 'pages', 'history', 'navigator'] as const) {
      await closeTab(t.panels[id]);
    }
    expect(watermarks()).toEqual([]);

    await pick(t.menu.window, t.panels.layers);
    expect(shown('.mg-layers-panel')).toBe(true);
    await pick(t.menu.window, t.panels.properties);
    expect(shown(PROPERTIES_PANEL)).toBe(true);
    expect(shown('.mg-layers-panel')).toBe(true);
    expect(watermarks()).toEqual([]);
  });

  it('关掉的面板换工作区回来、重启以后还是关着的，两个工作区各记各的', async () => {
    const first = await mount(true);
    await closeTab(t.panels.properties);
    await pick(t.menu.window, t.workspaces.basic);
    expect(await checkedInWindowMenu(t.panels.properties)).toBe(true);
    await pick(t.menu.window, t.workspaces.freight);
    expect(await checkedInWindowMenu(t.panels.properties)).toBe(false);

    act(() => root!.unmount());
    container!.remove();
    session!.dispose();
    await mount(true, first.storage);
    expect(tabOf(t.panels.properties)).toBeUndefined();
    expect(await checkedInWindowMenu(t.panels.properties)).toBe(false);
    await pick(t.menu.window, t.panels.properties);
    expect(shown(PROPERTIES_PANEL)).toBe(true);
  });
});
