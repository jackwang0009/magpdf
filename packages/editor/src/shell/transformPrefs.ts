import type { AlignTo } from '../document/align';
import type { ToolOptions } from '../tools/machine';
import type { WorkspaceStorage } from '../workspace/workspaces';

/** 本地存储里的键（和工作区布局一起，下次启动还在）。 */
export const TRANSFORM_PREFS_KEY = 'magpdf.transform';

/** 移动、对齐、缩放时记住的几个开关。 */
export interface TransformPrefs {
  /** 框选是碰到就选还是完全框住才选（选项栏的勾） */
  readonly marqueeMode: ToolOptions['marqueeMode'];
  /** 对齐到选区还是页面 */
  readonly alignTo: AlignTo;
  /** 宽、高等比 */
  readonly lockRatio: boolean;
}

export const DEFAULT_TRANSFORM_PREFS: TransformPrefs = {
  marqueeMode: 'intersect',
  alignTo: 'selection',
  lockRatio: false,
};

/** 上次的几个开关；没记过、看不懂、写错的那几项用默认值。 */
export function loadTransformPrefs(storage: WorkspaceStorage | null): TransformPrefs {
  let saved: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(TRANSFORM_PREFS_KEY) ?? '{}');
    if (typeof parsed === 'object' && parsed !== null) saved = parsed as Record<string, unknown>;
  } catch {
    // 看不懂的当没记过
  }
  const { marqueeMode, alignTo, lockRatio } = saved;
  return {
    marqueeMode: marqueeMode === 'contain' ? 'contain' : DEFAULT_TRANSFORM_PREFS.marqueeMode,
    alignTo: alignTo === 'page' ? 'page' : DEFAULT_TRANSFORM_PREFS.alignTo,
    lockRatio: typeof lockRatio === 'boolean' ? lockRatio : DEFAULT_TRANSFORM_PREFS.lockRatio,
  };
}

export function saveTransformPrefs(storage: WorkspaceStorage | null, prefs: TransformPrefs): void {
  storage?.setItem(TRANSFORM_PREFS_KEY, JSON.stringify(prefs));
}
