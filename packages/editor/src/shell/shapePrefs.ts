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
  return mergeShapeSettings(DEFAULT_SHAPE_SETTINGS, withoutNamedOriginals(saved));
}

export function saveShapeSettings(storage: WorkspaceStorage | null, settings: ShapeSettings): void {
  storage?.setItem(SHAPE_PREFS_KEY, JSON.stringify(withoutNamedOriginals({ ...settings })));
}

/**
 * 专色、ICC 这些 `named` 原色的编号只在打开的那份文档里能用，存下来下次打开时会指到别的东西上：不存、读到也
 * 不认，只剩看到的颜色。CMYK、灰度照存。
 */
function withoutNamedOriginals<T extends Readonly<Record<string, unknown>>>(settings: T): T {
  const kept: Record<string, unknown> = { ...settings };
  for (const key of ['fillOriginal', 'strokeOriginal']) {
    const original = kept[key] as { color?: { space?: unknown } } | null | undefined;
    if (original?.color?.space === 'named') delete kept[key];
  }
  return kept as T;
}
