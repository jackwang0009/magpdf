import { Icon } from '@magpdf/ui';
import { format, t } from '../../i18n';
import type { StampEntry } from '../editorHost';

/** 悬停、读屏时怎么称呼印章库里的这一枚：设了密码的要说出来。 */
export function stampLabel(entry: StampEntry): string {
  return entry.protected ? format(t.stampLibrary.protectedName, { name: entry.name }) : entry.name;
}

/**
 * 印章库里一枚的缩略图。设了密码的库里只给长边 16 像素的小图，放大铺满预览格（模糊是故意的），角上一把锁。
 * 读屏、悬停的“设了密码”在外面的按钮上（{@link stampLabel}），这里的锁只是图。
 */
export function StampThumbnail({
  entry,
  className,
}: {
  readonly entry: StampEntry;
  /** 预览格的样子：印章库里和骑缝章对话框里大小不一样 */
  readonly className: string;
}) {
  return (
    <span className={className} data-protected={entry.protected || undefined}>
      <img src={`data:image/png;base64,${entry.thumbnail}`} alt="" draggable={false} />
      {entry.protected ? (
        <span className="mg-stamp-lock" aria-hidden="true">
          <Icon name="lock" size={11} />
        </span>
      ) : null}
    </span>
  );
}
