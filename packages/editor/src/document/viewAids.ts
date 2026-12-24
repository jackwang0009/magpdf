/**
 * 「视图」菜单里吸附、参考线、网格的开关（《交互设计》8）、网格间距，和信息面板里“编号检查”的“在页面上标出”，
 * 记在本机（见 `shell/viewAidPrefs`）。
 */
import { DEFAULT_GRID } from './grid';
import type { GridSettings } from './grid';
import type { SnapToggles } from './snapContext';

export interface ViewAids {
  readonly showGuides: boolean;
  readonly showGrid: boolean;
  readonly snap: boolean;
  /** 「吸附到」里的几项；网格没显示时不吸网格 */
  readonly snapTo: SnapToggles;
  readonly grid: GridSettings;
  /** 页面上用虚线框标出校验位不对的箱号、空运单号 */
  readonly markNumbers: boolean;
}

export const DEFAULT_VIEW_AIDS: ViewAids = {
  showGuides: true,
  showGrid: false,
  snap: true,
  snapTo: { page: true, objects: true, guides: true, grid: true },
  grid: DEFAULT_GRID,
  markNumbers: true,
};
