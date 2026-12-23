/**
 * 网格（《交互设计》8）：从每页左上角起，主线按间距画，主线之间再分成几份画细线。屏幕上细线离得不到 6 px 时只画
 * 主线，主线也不到 6 px 时全不画；画不出来的网格也不吸。
 */
import { mmToPt } from '../geometry';

export interface GridSettings {
  /** 主线间距（mm） */
  readonly spacing: number;
  /** 两条主线之间分成几份 */
  readonly subdivisions: number;
}

export const DEFAULT_GRID: GridSettings = { spacing: 5, subdivisions: 5 };

/** 偏好设置里能填的范围 */
export const GRID_RANGES = {
  spacing: { min: 1, max: 100 },
  subdivisions: { min: 1, max: 10 },
} as const;

/** 屏幕上两条线至少离这么远（px）才画 */
export const MIN_GRID_PX = 6;

export interface GridSteps {
  /** 现在画的线的步长（pt） */
  readonly step: number;
  /** 每几条里有一条主线（只画主线时是 1） */
  readonly majorEvery: number;
}

/** 这个缩放下画哪些线；`pxPerPt` 是 1 pt 在屏幕上的像素数。一条都画不出来是 null。 */
export function gridSteps(settings: GridSettings, pxPerPt: number): GridSteps | null {
  const major = mmToPt(settings.spacing);
  const minor = major / settings.subdivisions;
  if (minor * pxPerPt >= MIN_GRID_PX - 1e-9) {
    return { step: minor, majorEvery: settings.subdivisions };
  }
  if (major * pxPerPt >= MIN_GRID_PX - 1e-9) return { step: major, majorEvery: 1 };
  return null;
}

/** 一个方向上的一条网格线：`at` 是页面坐标里的位置（pt）。 */
export interface GridLine {
  readonly at: number;
  readonly major: boolean;
}

/** 长 `size` 的页面上落在 `[from, to]`（页面坐标）里的网格线。 */
export function gridLines(size: number, steps: GridSteps, from: number, to: number): GridLine[] {
  const { step, majorEvery } = steps;
  const first = Math.max(0, Math.ceil(from / step - 1e-9));
  const last = Math.floor(Math.min(to, size) / step + 1e-9);
  const lines: GridLine[] = [];
  for (let i = first; i <= last; i++) lines.push({ at: i * step, major: i % majorEvery === 0 });
  return lines;
}
