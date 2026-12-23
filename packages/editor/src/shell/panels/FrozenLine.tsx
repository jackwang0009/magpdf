import { Icon } from '@magpdf/ui';
import type { PageSnapshot } from '../../document/types';
import { t } from '../../i18n';
import { overlayOnlyDetail } from '../DocumentBanner';

/**
 * 不能改的对象在面板顶上的那一句（属性、字符、段落、填写面板一样）：只能添加内容的页上是“属性只能查看”，悬停看
 * 引擎给的原因；连添加都不行的页、作者不许修改的文档直接说原因（`store/pageAccess` 的 `unmodifiableReason`）。
 */
export function FrozenLine({
  page,
  reason,
}: {
  readonly page: PageSnapshot;
  readonly reason: string | null;
}) {
  return (
    <p
      className="mg-props-readonly"
      title={reason === null ? overlayOnlyDetail([page]) : undefined}
    >
      <Icon name="lock" size={12} /> {reason ?? t.overlayOnly.properties}
    </p>
  );
}
