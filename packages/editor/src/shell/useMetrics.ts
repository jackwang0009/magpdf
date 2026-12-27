import { metricsFor } from '@magpdf/ui';
import type { Metrics } from '@magpdf/ui';
import { shownFontSize, useEditorStore } from '../store/editorStore';

/** 现在这一档字号的尺寸（方案 8.3）：虚拟列表的行高这类要在脚本里算的跟着它走，偏好设置里试看时也算。 */
export function useMetrics(): Metrics {
  return metricsFor(useEditorStore(shownFontSize));
}
