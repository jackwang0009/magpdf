import { RENDER_REGION_DPI_MAX, RENDER_REGION_DPI_MIN } from '@magpdf/protocol';
import type { ExportFormat } from '@magpdf/protocol';
import type { WorkspaceStorage } from '../workspace/workspaces';

/** “导出为图片”上次用的格式、分辨率、质量，下次打开先填上；范围不记。 */
export interface ExportPrefs {
  readonly format: ExportFormat;
  readonly dpi: number;
  readonly quality: number;
}

export const DEFAULT_EXPORT_PREFS: ExportPrefs = { format: 'png', dpi: 200, quality: 90 };

/** 本地存储里的键（和工作区布局一起，下次启动还在）。 */
export const EXPORT_PREFS_KEY = 'magpdf.exportImages';

const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** 读上次用的；没记过、看不懂、数不在范围里的那几项用默认值。 */
export function loadExportPrefs(storage: WorkspaceStorage | null): ExportPrefs {
  let saved: Partial<Record<keyof ExportPrefs, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(EXPORT_PREFS_KEY) ?? '{}');
    if (typeof parsed === 'object' && parsed !== null) saved = parsed;
  } catch {
    // 看不懂的当没记过
  }
  const { format, dpi, quality } = saved;
  return {
    format: format === 'png' || format === 'jpeg' ? format : DEFAULT_EXPORT_PREFS.format,
    dpi: whole(dpi, RENDER_REGION_DPI_MIN, RENDER_REGION_DPI_MAX) ? dpi : DEFAULT_EXPORT_PREFS.dpi,
    quality: whole(quality, 1, 100) ? quality : DEFAULT_EXPORT_PREFS.quality,
  };
}

export function saveExportPrefs(storage: WorkspaceStorage | null, prefs: ExportPrefs): void {
  storage?.setItem(EXPORT_PREFS_KEY, JSON.stringify(prefs));
}
