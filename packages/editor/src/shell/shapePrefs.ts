import { DEFAULT_SHAPE_SETTINGS, mergeShapeSettings } from '../document/shapes';
import type { ShapeSettings } from '../document/shapes';
import type { WorkspaceStorage } from '../workspace/workspaces';

/** 本地存储里的键（和工作区布局一起，下次启动还在）。 */
export const SHAPE_PREFS_KEY = 'magpdf.shape';

/** 形状工具上次用的样子；没记过、看不懂、写错的那几项用默认值。 */
export function loadShapeSettings(storage: WorkspaceStorage | null): ShapeSettings {
  let saved: Readonly<Record<string, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(SHAPE_PREFS_KEY) ?? '{}');
    if (typeof parsed === 'object' && parsed !== null) saved = parsed as Record<string, unknown>;
  } catch {
    // 看不懂的当没记过
  }
  return mergeShapeSettings(DEFAULT_SHAPE_SETTINGS, saved);
}

export function saveShapeSettings(storage: WorkspaceStorage | null, settings: ShapeSettings): void {
  storage?.setItem(SHAPE_PREFS_KEY, JSON.stringify(settings));
}
