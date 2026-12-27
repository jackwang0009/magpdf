import { format, t } from '../i18n';
import { holdsBrowserShortcut } from './browserShortcuts';

export interface HiddenSaveDialogProps {
  /** 要保存的文档名 */
  readonly name: string;
  /** 藏着几个对象 */
  readonly count: number;
  /** 恢复显示：全部显示出来，接着保存 */
  readonly onShow: () => void;
  /** 删除这些对象，接着保存 */
  readonly onDelete: () => void;
  /** 照常保存：什么也不改 */
  readonly onKeep: () => void;
  /** 不保存 */
  readonly onCancel: () => void;
}

/**
 * 保存时还有隐藏的对象（《交互设计》2.3）。样子和关闭前问保存的那个一样；默认按钮是“照常保存”（不放在删除上），
 * Esc 等于“取消”，对话框里的按键不往外传。
 */
export function HiddenSaveDialog({
  name,
  count,
  onShow,
  onDelete,
  onKeep,
  onCancel,
}: HiddenSaveDialogProps) {
  const title = format(t.hiddenSave.title, { name });
  return (
    <div
      className="mg-dialog-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
      // 点了空白处焦点落在背景上，按键还是归对话框
      tabIndex={-1}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (holdsBrowserShortcut(event)) event.preventDefault();
        if (event.key === 'Escape') onCancel();
      }}
    >
      <div className="mg-dialog mg-notice">
        <header className="mg-dialog-title">{title}</header>
        <p className="mg-notice-message">{format(t.hiddenSave.message, { n: count })}</p>
        <div className="mg-dialog-actions">
          <button type="button" onClick={onShow}>
            {t.hiddenSave.show}
          </button>
          <button type="button" onClick={onDelete}>
            {t.hiddenSave.delete}
          </button>
          <button type="button" className="mg-primary" onClick={onKeep} autoFocus>
            {t.hiddenSave.keep}
          </button>
          <button type="button" onClick={onCancel}>
            {t.hiddenSave.cancel}
          </button>
        </div>
      </div>
    </div>
  );
}
