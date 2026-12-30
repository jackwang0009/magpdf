import type { JobKind } from '@magpdf/protocol';
import { t } from '../i18n';

/**
 * 各种任务在状态栏和提示里的说法：进度（`running`）、做完（`done`）、取消（`cancelled`）、失败（`failed`）。
 * 任务可能在开始它的命令返回之前就结束，所以按事件里的 `kind` 选，不按界面上点的是哪个。
 */
export function jobWords(kind: JobKind) {
  if (kind === 'print') return t.print;
  if (kind === 'exportImages') return t.exportImages;
  if (kind === 'optimize') return t.optimize;
  if (kind === 'impose') return t.impose;
  return kind === 'splitGrid' ? t.split : t.batch;
}
