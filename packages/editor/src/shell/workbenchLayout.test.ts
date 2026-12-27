// @vitest-environment jsdom
// 工作区布局在真的 dockview 上：两侧的面板藏、放、折叠、展开，Tab 收起、放出来，窗口改大小，宽度的变化都只由
// 文档区吸收。jsdom 里没有排版：尺寸是按 `api.layout` 给的容器大小算的，和应用里一样。
import { createDockview } from 'dockview-react';
import type { DockviewApi } from 'dockview-react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { builtinWorkspace } from '../workspace/workspaces';
import {
  applyWorkspace,
  captureWorkspace,
  MAGPDF_THEME,
  noteRightDock,
  resizeWorkspace,
  revealGroup,
  setPanelsHidden,
  sizeComponentsPanel,
  tidyEmptyGroups,
} from './workbenchState';

const WIDTH = 1440;
const HEIGHT = 900;

const disposers: (() => void)[] = [];

// jsdom 没有 ResizeObserver，dockview 要用；尺寸都是 `api.layout` 给的，用不着它真的观察
beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = () => undefined;
      unobserve = () => undefined;
      disconnect = () => undefined;
    },
  );
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

/** 和应用里同样设置的 dockview，面板里什么也不画。 */
function dock(): DockviewApi {
  const container = document.createElement('div');
  document.body.append(container);
  const api = createDockview(container, {
    createComponent: () => ({ element: document.createElement('div'), init: () => undefined }),
    theme: MAGPDF_THEME,
    disableAutoResizing: true,
    proportionalLayout: false,
    closeEmptyGroups: false,
    singleTabMode: 'fullwidth',
  });
  disposers.push(() => {
    api.dispose();
    container.remove();
  });
  return api;
}

/** 打开一个内置工作区。 */
function opened(id: 'freight' | 'basic' = 'freight'): DockviewApi {
  const api = dock();
  applyWorkspace(api, builtinWorkspace(id, { width: WIDTH, height: HEIGHT }), WIDTH, HEIGHT);
  return api;
}

/** 各组现在的宽高（藏着的宽度记 0）。 */
function sizes(api: DockviewApi): Record<string, { width: number; height: number }> {
  return Object.fromEntries(
    api.groups.map((group) => [
      group.id,
      { width: group.api.isVisible ? group.width : 0, height: group.height },
    ]),
  );
}

const widths = (api: DockviewApi) =>
  Object.fromEntries(Object.entries(sizes(api)).map(([id, size]) => [id, size.width]));

describe('组件面板藏、放、折叠、展开', () => {
  it('藏起来、放出来：右边那一列一直是原来的宽度，让出来、收回去的都是文档区', () => {
    const api = opened();
    const before = widths(api);
    expect(before).toMatchObject({ components: 240, 'right-top': 280, 'right-bottom': 280 });
    for (let round = 0; round < 2; round++) {
      sizeComponentsPanel(api, 'hidden', 240);
      expect(widths(api)).toEqual({
        ...before,
        components: 0,
        documents: before['documents']! + 240,
      });
      sizeComponentsPanel(api, 'expanded', 240);
      expect(widths(api)).toEqual(before);
    }
  });

  it('折叠成图标条、再展开也一样', () => {
    const api = opened();
    const before = widths(api);
    sizeComponentsPanel(api, 'collapsed', 240);
    expect(widths(api)).toEqual({
      ...before,
      components: 32,
      documents: before['documents']! + 208,
    });
    sizeComponentsPanel(api, 'expanded', 240);
    expect(widths(api)).toEqual(before);
  });

  it('两侧拖过宽度以后再藏、放，照拖成的宽度回来', () => {
    const api = opened();
    api.getGroup('right-top')!.api.setSize({ width: 300 });
    api.getGroup('components')!.api.setSize({ width: 260 });
    const before = widths(api);
    expect(before).toMatchObject({ components: 260, 'right-top': 300, 'right-bottom': 300 });
    sizeComponentsPanel(api, 'hidden', 240);
    expect(widths(api)['right-top']).toBe(300);
    sizeComponentsPanel(api, 'expanded', 240);
    expect(widths(api)).toEqual(before);
  });

  it('“基础”工作区里展开、折叠，右边那一组不动', () => {
    const api = opened('basic');
    const before = widths(api);
    expect(before).toMatchObject({ components: 32, right: 280 });
    sizeComponentsPanel(api, 'expanded', 240);
    expect(widths(api)).toEqual({
      ...before,
      components: 240,
      documents: before['documents']! - 208,
    });
    sizeComponentsPanel(api, 'hidden', 240);
    expect(widths(api).right).toBe(280);
    sizeComponentsPanel(api, 'collapsed', 240);
    expect(widths(api)).toEqual(before);
  });
});

describe('全部面板收起、放出来', () => {
  it('每一组和收起前一样大', () => {
    const api = opened();
    api.getGroup('right-top')!.api.setSize({ width: 300 });
    const before = sizes(api);
    setPanelsHidden(api, true);
    expect(widths(api)['documents']).toBe(WIDTH);
    setPanelsHidden(api, false);
    expect(sizes(api)).toEqual(before);
  });

  it('右边整列关光了时收起、放出来，照样不占地方', () => {
    const api = opened();
    close(api, ...TOP, ...BOTTOM);
    const before = sizes(api);
    setPanelsHidden(api, true);
    setPanelsHidden(api, false);
    tidyEmptyGroups(api);
    expect(sizes(api)).toEqual(before);
  });

  it('组件面板藏着时收起、放出来，组件面板照样藏着', () => {
    const api = opened();
    sizeComponentsPanel(api, 'hidden', 240);
    const before = sizes(api);
    setPanelsHidden(api, true);
    setPanelsHidden(api, false);
    expect(sizes(api)).toEqual(before);
  });
});

describe('窗口改大小', () => {
  it('两侧宽度不动，多出来、少掉的都是文档区', () => {
    const api = opened();
    const before = widths(api);
    resizeWorkspace(api, 1700, HEIGHT);
    expect(widths(api)).toEqual({ ...before, documents: before['documents']! + 260 });
    resizeWorkspace(api, 1200, HEIGHT);
    expect(widths(api)).toEqual({ ...before, documents: before['documents']! - 240 });
  });
});

describe('右侧上下两组的默认高度', () => {
  const topOf = (api: DockviewApi) => api.getGroup('right-top')!.height;
  /** 高 `height` 的窗口里打开一份布局（缺省是内置的货代单证）。 */
  function openedAt(
    height: number,
    layout = builtinWorkspace('freight', { width: WIDTH, height }),
  ) {
    const api = dock();
    applyWorkspace(api, layout, WIDTH, height);
    return api;
  }

  it('工作台矮于 760 时对半分，够高时上面占 5/8', () => {
    expect(topOf(openedAt(759))).toBe(Math.round(759 / 2));
    expect(topOf(openedAt(760))).toBe(Math.round((760 * 5) / 8));
  });

  it('没拖过分隔条：改窗口高度、下次打开都按那时的高度分，存下来的记成 5/8', () => {
    const api = opened();
    expect(topOf(api)).toBe(Math.round((HEIGHT * 5) / 8));
    resizeWorkspace(api, WIDTH, 600);
    expect(topOf(api)).toBe(300);

    const saved = captureWorkspace(api, 'freight', 'expanded', []);
    expect(topOf(openedAt(900, saved))).toBe(Math.round((900 * 5) / 8));
    expect(topOf(openedAt(600, saved))).toBe(300);

    resizeWorkspace(api, WIDTH, HEIGHT);
    expect(topOf(api)).toBe(Math.round((HEIGHT * 5) / 8));
  });

  it('5/8 存下来的旧布局在矮窗口里打开时按高度重算', () => {
    const tall = builtinWorkspace('freight', { width: WIDTH, height: 900 });
    expect(topOf(openedAt(640, tall))).toBe(320);
  });

  it('拖过的分隔条不动：改窗口高度按原比例，重新打开还是那个比例', () => {
    const api = opened();
    api.getGroup('right-top')!.api.setSize({ height: 360 });
    noteRightDock(api);
    resizeWorkspace(api, WIDTH, 600);
    expect(topOf(api)).toBe(240);
    const saved = captureWorkspace(api, 'freight', 'expanded', []);
    expect(topOf(openedAt(600, saved))).toBe(240);
    expect(topOf(openedAt(900, saved))).toBe(360);
    resizeWorkspace(api, WIDTH, HEIGHT);
    expect(topOf(api)).toBe(360);
  });
});

/** 关掉这些面板（和点标签上的“×”一样），再收拾空组。 */
function close(api: DockviewApi, ...ids: string[]) {
  for (const id of ids) api.removePanel(api.getPanel(id)!);
  tidyEmptyGroups(api);
}

/** 打开面板，和“窗口”菜单一样放进原来的组里、把组放出来。 */
function reopen(api: DockviewApi, id: string, groupId: string) {
  api.addPanel({
    id,
    component: id,
    title: id,
    position: { referenceGroup: groupId, direction: 'within' },
  });
  revealGroup(api, groupId);
}

const TOP = ['fill', 'properties', 'character', 'paragraph'];
const BOTTOM = ['layers', 'pages', 'history', 'navigator'];

describe('关掉的面板', () => {
  it('右边一组关光了藏起来、整列关光了不占地方，再打开时宽度、上下比例照原来的', () => {
    const api = opened();
    api.getGroup('right-top')!.api.setSize({ width: 300 });
    const before = sizes(api);

    close(api, ...TOP);
    expect(api.getGroup('right-top')!.api.isVisible).toBe(false);
    expect(sizes(api)['right-bottom']).toEqual({ width: 300, height: HEIGHT });

    close(api, ...BOTTOM);
    expect(widths(api)).toMatchObject({ 'right-top': 0, 'right-bottom': 0 });
    expect(widths(api)['documents']).toBe(before['documents']!.width + 300);

    reopen(api, 'layers', 'right-bottom');
    expect(sizes(api)['right-bottom']).toEqual({ width: 300, height: HEIGHT });
    reopen(api, 'properties', 'right-top');
    expect(sizes(api)).toEqual(before);
  });

  it('组件面板关掉以后，要展开时放回左边原来的位置、原来的宽度', () => {
    const api = opened();
    api.getGroup('components')!.api.setSize({ width: 260 });
    const before = widths(api);
    close(api, 'components');
    expect(widths(api)).toEqual({
      ...before,
      components: 0,
      documents: before['documents']! + 260,
    });
    // 藏着的状态下不放回来
    sizeComponentsPanel(api, 'hidden', 240);
    expect(api.getPanel('components')).toBeUndefined();

    sizeComponentsPanel(api, 'expanded', 240);
    expect(api.getPanel('components')!.group.id).toBe('components');
    expect(widths(api)).toEqual(before);
  });

  it('拖出去另开的组关光了就拆掉', () => {
    const api = opened();
    const layers = api.getPanel('layers')!;
    layers.api.moveTo({ group: layers.group, position: 'bottom' });
    const made = layers.group.id;
    expect(made).not.toBe('right-bottom');
    close(api, 'layers');
    expect(api.getGroup(made)).toBeUndefined();
    expect(api.getGroup('right-bottom')!.api.isVisible).toBe(true);
  });

  it('关掉的面板不会在下次打开时回来，藏着的列宽照记的', () => {
    const api = opened();
    api.getGroup('right-top')!.api.setSize({ width: 300 });
    close(api, ...TOP, ...BOTTOM, 'components');
    const saved = captureWorkspace(api, 'freight', 'hidden', []);
    expect(saved.sideWidths).toEqual({ components: 240, rightDock: 300 });

    const next = dock();
    applyWorkspace(next, saved, WIDTH, HEIGHT);
    for (const id of [...TOP, ...BOTTOM]) expect(next.getPanel(id)).toBeUndefined();
    expect(widths(next)).toMatchObject({ components: 0, 'right-top': 0, 'right-bottom': 0 });

    reopen(next, 'history', 'right-bottom');
    expect(widths(next)['right-bottom']).toBe(300);
    reopen(next, 'properties', 'right-top');
    const heights = sizes(next);
    expect(heights['right-top']!.height).toBe(Math.round(HEIGHT * (5 / 8)));
    sizeComponentsPanel(next, 'expanded', saved.sideWidths.components);
    expect(widths(next)['components']).toBe(240);
  });
});
