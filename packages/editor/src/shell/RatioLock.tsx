import { Icon } from '@magpdf/ui';
import type { MouseEvent } from 'react';
import { t } from '../i18n';

/** 宽、高中间的锁：改一个另一个按比例跟着改。`fixed` 有值时开着、不能动（悬停写原因）。 */
export function RatioLock({
  locked,
  fixed,
  onChange,
  onMouseDown,
}: {
  readonly locked: boolean;
  readonly fixed?: string | undefined;
  readonly onChange: (locked: boolean) => void;
  readonly onMouseDown?: (event: MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      className={locked ? 'mg-ibtn mg-ibtn-sm mg-on' : 'mg-ibtn mg-ibtn-sm'}
      aria-label={t.transform.lockRatio}
      aria-pressed={locked}
      title={fixed ?? t.transform.lockRatio}
      disabled={fixed !== undefined}
      onMouseDown={onMouseDown}
      onClick={() => onChange(!locked)}
    >
      <Icon name={locked ? 'lock' : 'unlock'} size={12} />
    </button>
  );
}
