import { GRID_RANGES } from '../document/grid';
import type { GridSettings } from '../document/grid';
import type { SnapToggles } from '../document/snapContext';
import { DEFAULT_VIEW_AIDS } from '../document/viewAids';
import type { ViewAids } from '../document/viewAids';
import type { WorkspaceStorage } from '../workspace/workspaces';

/** 本地存储里的键。 */
export const VIEW_AID_PREFS_KEY = 'magpdf.viewAids';

/** 上次「视图」里那几个开关（见 `document/viewAids`）和网格间距；没记过、看不懂、写错的那几项用默认值。 */
export function loadViewAidPrefs(storage: WorkspaceStorage | null): ViewAids {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(storage?.getItem(VIEW_AID_PREFS_KEY) ?? 'null');
  } catch {
    // 看不懂的当没记过
  }
  const saved = record(parsed);
  const snapTo = record(saved.snapTo);
  const grid = record(saved.grid);
  const flag = (value: unknown, fallback: boolean) =>
    typeof value === 'boolean' ? value : fallback;
  const toggle = (key: keyof SnapToggles) => flag(snapTo[key], DEFAULT_VIEW_AIDS.snapTo[key]);
  const spacing = inRange(grid.spacing, GRID_RANGES.spacing);
  const subdivisions = inRange(grid.subdivisions, GRID_RANGES.subdivisions);
  return {
    showGuides: flag(saved.showGuides, DEFAULT_VIEW_AIDS.showGuides),
    showGrid: flag(saved.showGrid, DEFAULT_VIEW_AIDS.showGrid),
    snap: flag(saved.snap, DEFAULT_VIEW_AIDS.snap),
    snapTo: {
      page: toggle('page'),
      objects: toggle('objects'),
      guides: toggle('guides'),
      grid: toggle('grid'),
    },
    grid: {
      spacing: spacing ?? DEFAULT_VIEW_AIDS.grid.spacing,
      subdivisions:
        subdivisions !== null && Number.isInteger(subdivisions)
          ? subdivisions
          : DEFAULT_VIEW_AIDS.grid.subdivisions,
    },
    markNumbers: flag(saved.markNumbers, DEFAULT_VIEW_AIDS.markNumbers),
  };
}

export function saveViewAidPrefs(storage: WorkspaceStorage | null, aids: ViewAids): void {
  storage?.setItem(VIEW_AID_PREFS_KEY, JSON.stringify(aids));
}

/** 偏好设置里填的两项；不在范围里时返回是哪一项。 */
export function checkGrid(
  spacing: string,
  subdivisions: string,
): GridSettings | keyof GridSettings {
  const size = inRange(spacing.trim() === '' ? null : Number(spacing), GRID_RANGES.spacing);
  if (size === null) return 'spacing';
  const count = inRange(
    subdivisions.trim() === '' ? null : Number(subdivisions),
    GRID_RANGES.subdivisions,
  );
  if (count === null || !Number.isInteger(count)) return 'subdivisions';
  return { spacing: size, subdivisions: count };
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function inRange(
  value: unknown,
  { min, max }: { readonly min: number; readonly max: number },
): number | null {
  return typeof value === 'number' && value >= min && value <= max ? value : null;
}
