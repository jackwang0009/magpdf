import { format, t } from '../i18n';
import { holdsBrowserShortcut } from './browserShortcuts';

export interface SeamDeleteDialogProps {
  /** 要删的对象里有几条骑缝章的分片 */
  readonly parts: number;
  /** 要删的对象里还有别的（不是骑缝章分片的）对象的个数；不管怎么答都一起删 */
  readonly others: number;
  /** 删的是图层面板里隐藏的对象（保存前选了“删除这些对象”），不是选中的：话照着说 */
  readonly hidden?: boolean;
  /** 全部删除：这些分片所在的整枚骑缝章，各页的分片都删 */
  readonly onAll: () => void;
  /** 只删选中的 */
  readonly onOnly: () => void;
  readonly onCancel: () => void;
}

/**
 * 删骑缝章的分片时的确认框：只删选中的这一条，还是把这枚骑缝章在各页的分片全部删除。样式和关闭前问保存的那个
 * 一样（《交互设计》6.10）：“全部删除”是默认按钮，Esc 等于“取消”，对话框里的按键不往外传。
 */
export function SeamDeleteDialog({
  parts,
  others,
  hidden = false,
  onAll,
  onOnly,
  onCancel,
}: SeamDeleteDialogProps) {
  const words = t.seam.delete;
  const single = parts === 1 && others === 0;
  const many = hidden ? words.hiddenMany : words.many;
  const question =
    parts === 1 ? (hidden ? words.hiddenOne : words.one) : format(many, { n: parts });
  return (
    <div
      className="mg-dialog-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-label={t.seam.delete.title}
      // 点了空白处焦点落在背景上，按键还是归对话框
      tabIndex={-1}
      onKeyDown={(event) => {
        event.stopPropagation();
        // 保存前删隐藏对象时弹的，这时再按 Ctrl+S 不能落到 WebView2 自己的“保存网页”上
        if (holdsBrowserShortcut(event)) event.preventDefault();
        if (event.key === 'Escape') onCancel();
      }}
    >
      <div className="mg-dialog mg-notice mg-seam-delete">
        <header className="mg-dialog-title">{t.seam.delete.title}</header>
        <p className="mg-notice-message">
          {others > 0 ? `${question}${hidden ? words.hiddenOthers : words.others}` : question}
        </p>
        <div className="mg-dialog-actions">
          <button type="button" className="mg-seam-delete-all mg-primary" onClick={onAll} autoFocus>
            {t.seam.delete.all}
          </button>
          <button type="button" className="mg-seam-delete-only" onClick={onOnly}>
            {single ? words.only : hidden ? words.onlyHidden : words.onlySelected}
          </button>
          <button type="button" className="mg-seam-delete-cancel" onClick={onCancel}>
            {t.seam.delete.cancel}
          </button>
        </div>
      </div>
    </div>
  );
}
