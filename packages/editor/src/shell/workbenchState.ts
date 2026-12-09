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
import { clampSideWidths, cleanDockviewLayout, rightDockTopShare } from '../workspace/workspaces';

/**
 * 工作区布局在 dockview 上的操作：应用内置布局、取回当前布局。
 * 只依赖 dockview API 和纯数据，不涉及 React，便于测试。
 */
export const MAGPDF_THEME: DockviewTheme = {
  name: 'magpdf',
  className: 'dockview-theme-magpdf',
  colorScheme: 'dark',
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
): number | undefined {
  // fromJSON 会跟着触发异步布局；显式按容器尺寸再排一次，避免在容器尺寸为 0 时套用保存的像素尺寸
  api.clear();
  // 先清掉保存值里残留的文档视图和空组再 fromJSON：dockview 会跳过面板表里没有的视图、把组留空，
  // 空组在 closeEmptyGroups={false} 时不自动消失，只显示“没有打开的文档”水印
  const dockview = clampSideWidths(cleanDockviewLayout(layout.dockview));
  api.fromJSON(dockview);
  api.layout(width, height, true);
  ensureStrip(api);
  // 旧布局里可能还残留浮动工具栏面板（布局版本 2 之前）：丢弃它，工具栏现在在外壳顶部
  const legacyToolbar = api.getPanel(LEGACY_TOOLBAR_PANEL);
  if (legacyToolbar) api.removePanel(legacyToolbar);
  applySideWidths(api, layout, width, height);
  const topShare = rightDockTopShare(dockview);
  sizeRightDock(api, topShare);
  return topShare;
}

function sizeRightDock(api: DockviewApi, topShare: number | undefined): void {
  if (topShare === undefined) return;
  const top = api.getGroup(RIGHT_TOP_GROUP_ID);
  const bottom = api.getGroup(RIGHT_BOTTOM_GROUP_ID);
  if (!top || !bottom || top.height <= 0 || bottom.height <= 0) return;
  const height = Math.round((top.height + bottom.height) * topShare);
  if (height !== top.height) top.api.setSize({ height });
}

/** 横向由文档区吸收尺寸变化，右侧上下组按当前比例缩放。 */
export function resizeWorkspace(
  api: DockviewApi,
  width: number,
  height: number,
  topShare: number | undefined,
): void {
  api.layout(width, height);
  sizeRightDock(api, topShare);
}

function clampExpandedWidth(width: number): number {
  return Math.min(SIDE_PANEL_MAX_WIDTH, Math.max(SIDE_PANEL_MIN_WIDTH, width));
}

/** 组件面板展开时可拖动调整宽度，折叠时固定在图标条的宽度。 */
export function sizeComponentsPanel(
  api: DockviewApi,
  mode: ComponentPanelMode,
  preferredWidth: number,
): void {
  const group = api.getPanel(COMPONENTS_PANEL)?.group;
  if (group?.id !== COMPONENTS_GROUP || mode === 'hidden') return;
  const collapsed = mode === 'collapsed';
  const width = collapsed
    ? ICON_STRIP_WIDTH
    : clampExpandedWidth(
        preferredWidth <= ICON_STRIP_WIDTH ? COMPONENT_PANEL_WIDTH : preferredWidth,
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

function ensureStrip(api: DockviewApi): void {
  // 内置布局自带组件面板组：没有的话说明是用户存过又改坏了的布局，补一个左侧停靠组
  if (!api.getPanel(COMPONENTS_PANEL)) {
    const reference = api.getGroup(COMPONENTS_GROUP) ?? api.groups[0];
    if (reference) {
      api.addPanel({
        id: COMPONENTS_PANEL,
        component: 'components',
        title: '',
        position: { referenceGroup: reference.id, direction: 'left' as Direction },
      });
    }
  }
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
    const panel = api.getGroup(group) as { api?: { boundingBox?: Box } } | undefined;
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
  const dockview = clampSideWidths(cleanDockviewLayout(raw));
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

export function panelIdsOf(layout: SerializedDockview): PanelId[] {
  return Object.keys(layout.panels).filter(isPanelId);
}

/** 工作区里没出现的面板默认收进图标条 */
export function defaultCollapsedPanels(layout: SerializedDockview): PanelId[] {
  const present = new Set(panelIdsOf(layout));
  return STARTER_PANELS.filter((id) => !present.has(id));
}
