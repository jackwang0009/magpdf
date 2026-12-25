import type { SerializedDockview } from 'dockview-react';

/** 内置工作区（《方案》8.2：默认「货代单证」） */
export type WorkspaceId = 'basic' | 'freight';

/** 停靠面板 id；文档面板另用 `doc:<文档 id>` */
export type PanelId =
  | 'components'
  | 'fill'
  | 'properties'
  | 'character'
  | 'paragraph'
  | 'layers'
  | 'pages'
  | 'history'
  | 'navigator'
  | 'swatches'
  | 'info'
  | 'recognition'
  | 'fonts';

export const PANEL_IDS: readonly PanelId[] = [
  'components',
  'fill',
  'properties',
  'character',
  'paragraph',
  'layers',
  'pages',
  'history',
  'navigator',
  'swatches',
  'info',
  'recognition',
  'fonts',
];

/** “窗口”菜单里列面板的顺序（和 `PANEL_IDS` 是同一批） */
export const WINDOW_PANELS: readonly PanelId[] = [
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
];

/** “窗口”菜单里开关一个面板的命令名 */
export type PanelCommand = `window.${PanelId}Panel`;

export function panelCommand(id: PanelId): PanelCommand {
  return `window.${id}Panel`;
}

/** 命令是开关哪个面板的；别的命令是 null。 */
export function panelOfCommand(command: string): PanelId | null {
  const match = /^window\.(\w+)Panel$/.exec(command);
  return match && isPanelId(match[1]!) ? match[1] : null;
}

/** 内置工作区里没放、需要时打开的面板（图标条里显示的默认集合） */
export const STARTER_PANELS: readonly PanelId[] = [
  'character',
  'paragraph',
  'swatches',
  'info',
  'fonts',
];

export const DOCUMENTS_GROUP_ID = 'documents';
export const COMPONENTS_GROUP_ID = 'components';
export const RIGHT_TOP_GROUP_ID = 'right-top';
export const RIGHT_BOTTOM_GROUP_ID = 'right-bottom';
export const STRIP_GROUP_ID = 'strip';
export const STRIP_PANEL_ID = 'strip';
export const DOC_PANEL_PREFIX = 'doc:';

export const COMPONENT_PANEL_WIDTH = 240;
export const RIGHT_DOCK_WIDTH = 280;
/** 两侧（组件面板、右侧停靠组）宽度的上下限：拖分隔条不能超出，旧保存值超出时下次加载自动收进范围 */
export const SIDE_PANEL_MIN_WIDTH = 200;
export const SIDE_PANEL_MAX_WIDTH = 320;
export const ICON_STRIP_WIDTH = 32;

export type ComponentPanelMode = 'expanded' | 'collapsed' | 'hidden';

export interface SideWidths {
  readonly components: number;
  readonly rightDock: number;
}

/** 可序列化的工作区：dockview 布局（不含文档面板）+ 我们自己的几项状态 */
export interface WorkspaceLayout {
  readonly version: 3;
  readonly id: WorkspaceId;
  readonly dockview: SerializedDockview;
  readonly componentPanelMode: ComponentPanelMode;
  readonly sideWidths: SideWidths;
  /** 折叠到右侧图标条里的面板 */
  readonly collapsedPanels: readonly PanelId[];
}

export function docPanelId(documentId: string): string {
  return `${DOC_PANEL_PREFIX}${documentId}`;
}

export function documentIdOfPanel(panelId: string): string | null {
  return panelId.startsWith(DOC_PANEL_PREFIX) ? panelId.slice(DOC_PANEL_PREFIX.length) : null;
}

export function isPanelId(id: string): id is PanelId {
  return (PANEL_IDS as readonly string[]).includes(id);
}
