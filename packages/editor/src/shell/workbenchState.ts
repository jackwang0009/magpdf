import type {
  Box,
  Direction,
  DockviewApi,
  DockviewTheme,
  SerializedDockview,
} from 'dockview-react';
import type { ComponentPanelMode, PanelId, WorkspaceLayout } from '../workspace/workspaceTypes';
import {
  COMPONENT_PANEL_WIDTH,
  DOCUMENTS_GROUP_ID,
  ICON_STRIP_WIDTH,
  RIGHT_BOTTOM_GROUP_ID,
  RIGHT_DOCK_WIDTH,
  RIGHT_TOP_GROUP_ID,
  SIDE_PANEL_MAX_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
  STARTER_PANELS,
  isPanelId,
} from '../workspace/workspaceTypes';
import {
  clampSideWidths,
  cleanDockviewLayout,
  defaultRightTopShare,
  isShare,
  panelTitle,
  RIGHT_TOP_SHARE,
  rightDockTopShare,
  rightDockUntouched,
  withRightTopShare,
} from '../workspace/workspaces';

/**
 * 工作区布局在 dockview 上的操作：应用内置布局、取回当前布局。
 * 只依赖 dockview API 和纯数据，不涉及 React，便于测试。
 */
export const MAGPDF_THEME: DockviewTheme = {
  name: 'magpdf',
  className: 'dockview-theme-magpdf',
  // 深浅不写在这里（`colorScheme` 是选填的，dockview 自己不读）：样式表里照 --mg-color-scheme 取
  gap: 0,
  dndOverlayMounting: 'absolute',
  dndPanelOverlay: 'group',
};

export const COMPONENTS_GROUP = 'components';
export const COMPONENTS_PANEL = 'components';
export const RIGHT_GROUP = 'right';

/** 旧版浮动工具栏的面板 id（布局版本 2 之前）：只用来在应用旧布局时丢弃残留面板，不再新建。 */
export const LEGACY_TOOLBAR_PANEL = 'toolbar';
export const STRIP_PANEL = 'strip';
export const DOC_PANEL_PREFIX = 'doc:';

function leafIds(root: SerializedDockview['grid']['root']): string[] {
  const ids: string[] = [];
  const walk = (nodes: { type: string; data: unknown }[]) => {
    for (const node of nodes) {
      if (node.type === 'branch') walk(node.data as { type: string; data: unknown }[]);
      else ids.push((node.data as { id: string }).id);
    }
  };
  if (root.type === 'branch') walk(root.data as { type: string; data: unknown }[]);
  return ids;
}

/** 布局里右侧停靠组（从上到下） */
export function rightGroupIds(layout: SerializedDockview): string[] {
  const all = leafIds(layout.grid.root);
  const right = all.filter((id) => id.startsWith('right'));
  return right.length ? right : [RIGHT_GROUP];
}

/**
 * 应用工作区：fromJSON，然后补上图标条、丢弃旧版浮动工具栏残留、重新按容器尺寸布局。
 * 不在这里补文档面板——文档随会话走，由 Workbench 的同步逻辑负责。
 */
export function applyWorkspace(
  api: DockviewApi,
  layout: WorkspaceLayout,
  width: number,
  height: number,
): void {
  // fromJSON 会跟着触发异步布局；显式按容器尺寸再排一次，避免在容器尺寸为 0 时套用保存的像素尺寸
  api.clear();
  // 先清掉保存值里残留的文档视图和空组再 fromJSON：dockview 会跳过面板表里没有的视图、把组留空，
  // 空组在 closeEmptyGroups={false} 时不自动消失，只显示“没有打开的文档”水印
  const dockview = clampSideWidths(cleanDockviewLayout(layout.dockview));
  api.fromJSON(dockview);
  preferDocuments(api);
  api.layout(width, height, true);
  ensureStrip(api);
  // 旧布局里可能还残留浮动工具栏面板（布局版本 2 之前）：丢弃它，工具栏现在在外壳顶部
  const legacyToolbar = api.getPanel(LEGACY_TOOLBAR_PANEL);
  if (legacyToolbar) api.removePanel(legacyToolbar);
  applySideWidths(api, layout, width, height);
  // 旧的保存值里空着的侧边组藏起来（不然只显示“没有打开的文档”）
  tidyEmptyGroups(api);
  const saved = rightDockTopShare(dockview);
  if (saved === undefined) {
    rightSplits.delete(api);
    return;
  }
  // 没拖过分隔条的按工作台现在的高度分，拖过的照记下的
  const split = rightDockUntouched(dockview)
    ? { share: defaultRightTopShare(height), auto: true }
    : { share: saved, auto: false };
  rightSplits.set(api, split);
  sizeRightDock(api, split.share);
}

/** 两侧的组：里面的面板关光了藏起来，组还留着，再打开时原地放回来。 */
const SIDE_GROUPS: readonly string[] = [
  COMPONENTS_GROUP,
  RIGHT_TOP_GROUP_ID,
  RIGHT_BOTTOM_GROUP_ID,
  RIGHT_GROUP,
];

/**
 * 右侧上下两组都开着时怎么分：上面那组占的比例；`auto` 是用户没拖过分隔条，比例跟着工作台高度走（见
 * `defaultRightTopShare`）。藏起一组之前记下，再放出来时照它分。
 */
const rightSplits = new WeakMap<DockviewApi, { share: number; auto: boolean }>();

/** 记下右侧现在的比例。和记着的差不到 1 px（没动过分隔条）时原样留着。 */
function rememberSplit(api: DockviewApi, share: number): void {
  const known = rightSplits.get(api);
  if (known && isShare(share, known.share, api.height)) return;
  const auto = isShare(share, defaultRightTopShare(api.height), api.height);
  rightSplits.set(api, { share, auto });
}

/** 布局变了（拖过分隔条、拖过面板）：记下右侧现在上下怎么分。有一组藏着时看不出比例，不记。 */
export function noteRightDock(api: DockviewApi): void {
  const top = api.getGroup(RIGHT_TOP_GROUP_ID);
  const bottom = api.getGroup(RIGHT_BOTTOM_GROUP_ID);
  if (!top?.api.isVisible || !bottom?.api.isVisible || top.height <= 0 || bottom.height <= 0)
    return;
  rememberSplit(api, top.height / (top.height + bottom.height));
}

/**
 * 面板关光了的组：两侧的组藏起来（地方让给文档区），拖出去另开的组拆掉。dockview 按 `closeEmptyGroups={false}`
 * 留着空组，空着时只会显示“没有打开的文档”。全部面板收着时不动。
 */
export function tidyEmptyGroups(api: DockviewApi): void {
  if (api.hasMaximizedGroup()) return;
  const top = api.getGroup(RIGHT_TOP_GROUP_ID);
  const bottom = api.getGroup(RIGHT_BOTTOM_GROUP_ID);
  if (top && bottom && (top.panels.length === 0 || bottom.panels.length === 0)) noteRightDock(api);
  for (const group of [...api.groups]) {
    if (group.id === DOCUMENTS_GROUP_ID || group.panels.length > 0) continue;
    if (!SIDE_GROUPS.includes(group.id)) api.removeGroup(group);
    else if (group.api.isVisible) group.api.setVisible(false);
  }
}

/** 藏着的侧边组放出来；右侧上下两组都开着时按原来的比例分高度。 */
export function revealGroup(api: DockviewApi, groupId: string): void {
  const group = api.getGroup(groupId);
  if (!group || group.api.isVisible) return;
  group.api.setVisible(true);
  if (groupId === RIGHT_TOP_GROUP_ID || groupId === RIGHT_BOTTOM_GROUP_ID) {
    const top = api.getGroup(RIGHT_TOP_GROUP_ID);
    if (top?.api.isVisible && api.getGroup(RIGHT_BOTTOM_GROUP_ID)?.api.isVisible) {
      const split = rightSplits.get(api);
      sizeRightDock(api, split && !split.auto ? split.share : defaultRightTopShare(api.height));
    }
  }
}

/**
 * 让文档区吸收宽度的变化：组件面板藏、放、折叠、展开，全部面板收起、放出来，窗口改大小时，两侧的宽度都不动。
 * dockview 要分出去、收回来的地方按每个分组的 `priority` 决定先给谁（默认从最后一个起，右边那一列先变宽、变窄），
 * 可它的分组没有设这一项的接口（`fromJSON` 不认叶子上的 `priority`），所以这里盖掉文档组这个只读属性。
 */
function preferDocuments(api: DockviewApi): void {
  const documents = api.getGroup(DOCUMENTS_GROUP_ID);
  if (!documents) return;
  Object.defineProperty(documents, 'priority', { configurable: true, get: () => 'high' });
}

function sizeRightDock(api: DockviewApi, topShare: number): void {
  const top = api.getGroup(RIGHT_TOP_GROUP_ID);
  const bottom = api.getGroup(RIGHT_BOTTOM_GROUP_ID);
  if (!top || !bottom || top.height <= 0 || bottom.height <= 0) return;
  const height = Math.round((top.height + bottom.height) * topShare);
  if (height !== top.height) top.api.setSize({ height });
}

/**
 * 横向由文档区吸收尺寸变化，右侧上下组按记下的比例分；没拖过分隔条的换成新高度下的默认比例。
 */
export function resizeWorkspace(api: DockviewApi, width: number, height: number): void {
  api.layout(width, height);
  const split = rightSplits.get(api);
  if (!split) return;
  if (split.auto) split.share = defaultRightTopShare(height);
  sizeRightDock(api, split.share);
}

function clampExpandedWidth(width: number): number {
  return Math.min(SIDE_PANEL_MAX_WIDTH, Math.max(SIDE_PANEL_MIN_WIDTH, width));
}

/** 收起全部面板（Tab）：只留文档区；再放出来时各组回到原来的大小，本来藏着的照样藏着。 */
export function setPanelsHidden(api: DockviewApi, hidden: boolean): void {
  const documents = api.getGroup(DOCUMENTS_GROUP_ID);
  if (!documents) return;
  if (hidden) documents.api.maximize();
  else if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
}

/**
 * 组件面板展开时可拖动调整宽度，折叠时固定在图标条的宽度；藏起来时整组不占地方。关掉了（点了标签上的“×”）
 * 再要展开、折叠时放回左边那一组。
 */
export function sizeComponentsPanel(
  api: DockviewApi,
  mode: ComponentPanelMode,
  preferredWidth: number,
): void {
  if (mode !== 'hidden' && !api.getPanel(COMPONENTS_PANEL)) addComponentsPanel(api);
  const group = api.getPanel(COMPONENTS_PANEL)?.group;
  if (group?.id !== COMPONENTS_GROUP) return;
  const shown = mode !== 'hidden';
  // 藏着的放出来时，dockview 按藏之前的宽度摆：还在展开的范围里就照它，不然用记下的
  const revealed = shown && !group.api.isVisible;
  if (group.api.isVisible !== shown) group.api.setVisible(shown);
  if (!shown) return;
  const collapsed = mode === 'collapsed';
  const kept = revealed && group.api.width >= SIDE_PANEL_MIN_WIDTH ? group.api.width : undefined;
  const width = collapsed
    ? ICON_STRIP_WIDTH
    : clampExpandedWidth(
        kept ?? (preferredWidth <= ICON_STRIP_WIDTH ? COMPONENT_PANEL_WIDTH : preferredWidth),
      );
  group.header.hidden = collapsed;
  group.api.setConstraints({
    minimumWidth: collapsed ? ICON_STRIP_WIDTH : SIDE_PANEL_MIN_WIDTH,
    maximumWidth: collapsed ? ICON_STRIP_WIDTH : SIDE_PANEL_MAX_WIDTH,
  });
  group.api.setSize({ width });
}

/** 补上图标条后重新应用工作区记录的宽度，文档区吸收剩余空间。 */
function applySideWidths(
  api: DockviewApi,
  layout: WorkspaceLayout,
  width: number,
  height: number,
): void {
  const right = [RIGHT_GROUP, RIGHT_BOTTOM_GROUP_ID, RIGHT_TOP_GROUP_ID]
    .map((id) => api.getGroup(id))
    .filter((group) => group !== undefined);
  const rightWidth = clampExpandedWidth(layout.sideWidths.rightDock);
  // 右侧上下叠放的面板共用横向宽度，先对齐宽度，再恢复可拖动的范围。
  for (const group of right) {
    group.api.setConstraints({ minimumWidth: rightWidth, maximumWidth: rightWidth });
  }
  sizeComponentsPanel(api, layout.componentPanelMode, layout.sideWidths.components);
  api.layout(width, height, true);
  for (const group of right) {
    group.api.setConstraints({
      minimumWidth: SIDE_PANEL_MIN_WIDTH,
      maximumWidth: SIDE_PANEL_MAX_WIDTH,
    });
  }
}

/** 保存时记下的侧边宽度也收进范围；折叠成图标条的 32px 不动（<=32 的值原样保留） */
function clampRecordedWidth(width: number | undefined, fallback: number): number {
  if (width === undefined) return fallback;
  if (width <= ICON_STRIP_WIDTH) return width;
  return clampExpandedWidth(width);
}

/** 组件面板放回它那一组；那一组也没有了（存过又改坏了的布局）就在左边另开一组。 */
function addComponentsPanel(api: DockviewApi): void {
  const group = api.getGroup(COMPONENTS_GROUP);
  const reference = group ?? api.groups[0];
  if (!reference) return;
  api.addPanel({
    id: COMPONENTS_PANEL,
    component: 'components',
    title: panelTitle('components'),
    position: group
      ? { referenceGroup: group.id, direction: 'within' }
      : { referenceGroup: reference.id, direction: 'left' as Direction },
  });
}

function ensureStrip(api: DockviewApi): void {
  // 组件面板关掉了的、用户存过又改坏了的布局：补回来（藏没藏照记下的模式）
  if (!api.getPanel(COMPONENTS_PANEL)) addComponentsPanel(api);
  if (api.getPanel(STRIP_PANEL)) return;
  // 图标条从文档区分出空间，避免新增面板时重新平均分配已保存的侧栏宽度。
  const documents = api.getGroup(DOCUMENTS_GROUP_ID);
  const first = api.groups[0];
  api.addPanel({
    id: STRIP_PANEL,
    component: 'right-strip',
    title: '',
    initialWidth: ICON_STRIP_WIDTH,
    ...(documents
      ? { position: { referenceGroup: documents.id, direction: 'left' as Direction } }
      : first
        ? { position: { referenceGroup: first.id, direction: 'right' as Direction } }
        : {}),
  });
  const panel = api.getPanel(STRIP_PANEL);
  if (!panel) return;
  panel.group.api.setConstraints({ maximumWidth: 32, minimumWidth: 32 });
  panel.group.header.hidden = true;
}

/** 当前布局 → 工作区快照：去掉文档、图标条和旧版工具栏残留，丢弃网格里残留的文档视图和变空的非结构组，记录侧边宽度与折叠面板 */
export function captureWorkspace(
  api: DockviewApi,
  id: WorkspaceLayout['id'],
  mode: ComponentPanelMode,
  collapsed: readonly PanelId[],
): WorkspaceLayout {
  const json = api.toJSON();
  const panels: SerializedDockview['panels'] = {};
  for (const [key, value] of Object.entries(json.panels)) {
    if (key.startsWith(DOC_PANEL_PREFIX) || key === LEGACY_TOOLBAR_PANEL || key === STRIP_PANEL)
      continue;
    panels[key] = value;
  }
  // 组的实际宽度：优先取实测包围盒；虚拟/测试环境里没有 DOM 时用工作区记录值兜底
  const widthOf = (group: string): number | undefined => {
    const panel = api.getGroup(group) as
      { api?: { boundingBox?: Box; isVisible?: boolean } } | undefined;
    // 藏着的组（组件面板藏起来了、右侧面板关光了）包围盒宽 0：用布局里记的藏之前的宽度
    if (panel?.api?.isVisible === false) return columnWidth(json, group);
    const box = panel?.api?.boundingBox;
    return box ? Math.round(box.width) : undefined;
  };
  const raw: SerializedDockview = { ...json, panels };
  if (json.floatingGroups) {
    raw.floatingGroups = json.floatingGroups.filter((group) => {
      const views = group.data?.views ?? [];
      return !views.includes(LEGACY_TOOLBAR_PANEL) && !views.includes(STRIP_PANEL);
    });
  }
  // 保存前清掉网格里残留的文档视图和变空的非结构组，否则下次 fromJSON 会把组留空；
  // 两侧宽度也收进 200–320px（约束写进叶子节点，下次加载直接生效）
  let dockview = clampSideWidths(cleanDockviewLayout(raw));
  // 没拖过的分隔条记成 5/8 的样子（现在可能是矮窗口里对半分的），下次打开按当时的高度重算
  noteRightDock(api);
  if (rightSplits.get(api)?.auto) dockview = withRightTopShare(dockview, RIGHT_TOP_SHARE);
  return {
    version: 3,
    id,
    dockview,
    componentPanelMode: mode,
    sideWidths: {
      components: clampRecordedWidth(widthOf(COMPONENTS_GROUP), COMPONENT_PANEL_WIDTH),
      rightDock: clampRecordedWidth(
        widthOf(RIGHT_BOTTOM_GROUP_ID) ?? widthOf(RIGHT_TOP_GROUP_ID) ?? widthOf(RIGHT_GROUP),
        RIGHT_DOCK_WIDTH,
      ),
    },
    collapsedPanels: [...collapsed],
  };
}

/** 序列化布局里某一组所在那一列的宽度（藏着的记的是藏之前的宽度）。只认根是横向分割的布局。 */
function columnWidth(layout: SerializedDockview, groupId: string): number | undefined {
  const root = layout.grid.root;
  if (layout.grid.orientation === 'VERTICAL' || root.type !== 'branch') return undefined;
  const column = (root.data as unknown as { size?: number }[]).find((node) =>
    leafIds({ type: 'branch', data: [node] } as unknown as typeof root).includes(groupId),
  );
  return column?.size === undefined ? undefined : Math.round(column.size);
}

export function panelIdsOf(layout: SerializedDockview): PanelId[] {
  return Object.keys(layout.panels).filter(isPanelId);
}

/** 工作区里没出现的面板默认收进图标条 */
export function defaultCollapsedPanels(layout: SerializedDockview): PanelId[] {
  const present = new Set(panelIdsOf(layout));
  return STARTER_PANELS.filter((id) => !present.has(id));
}
