/**
 * 模板的几个对话框共用的框：`showModal`、标题、Esc 关掉（手上的事不能打断时不关），按键不往外传。
 */
import { useRef } from 'react';
import type { DragEvent, KeyboardEvent, ReactNode, RefObject } from 'react';
import { holdsBrowserShortcut } from './browserShortcuts';
import { useModalDialog } from './useModalDialog';

export interface TemplateDialogDrop {
  readonly onDragEnter: (event: DragEvent) => void;
  readonly onDragOver: (event: DragEvent) => void;
  readonly onDragLeave: (event: DragEvent) => void;
  readonly onDrop: (event: DragEvent) => void;
}

export function TemplateDialog({
  title,
  busy,
  close,
  className,
  dialogRef,
  closeLabel,
  onCancel,
  onKeyDown,
  drop,
  children,
}: {
  readonly title: string;
  readonly busy: boolean;
  readonly close: () => void;
  /** 加在 `mg-dialog mg-template-dialog` 后面的样式类 */
  readonly className?: string;
  /** 外面要用到 `<dialog>` 本身时（右键菜单挂在里面、恢复焦点）给一个 */
  readonly dialogRef?: RefObject<HTMLDialogElement | null> | undefined;
  /** 给了就在标题右边画一个关闭按钮 */
  readonly closeLabel?: string | undefined;
  /** 按 Esc 时先问它：返回 true 是它处理了（比如只关掉右键菜单） */
  readonly onCancel?: (() => boolean) | undefined;
  readonly onKeyDown?: ((event: KeyboardEvent<HTMLDialogElement>) => void) | undefined;
  /** 把文件拖进对话框（导入模板） */
  readonly drop?: TemplateDialogDrop | undefined;
  readonly children: ReactNode;
}) {
  const own = useRef<HTMLDialogElement>(null);
  const dialog = dialogRef ?? own;
  useModalDialog(dialog, busy);
  return (
    <dialog
      ref={dialog}
      className={
        className ? `mg-dialog mg-template-dialog ${className}` : 'mg-dialog mg-template-dialog'
      }
      aria-label={title}
      onKeyDown={(event) => {
        if (holdsBrowserShortcut(event)) event.preventDefault();
        onKeyDown?.(event);
        event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        // 小对话框开在大对话框里面（组件树上是它的子孙）：不拦的话这个 cancel 也递给外层，一个 Esc 两层都关了
        event.stopPropagation();
        if (onCancel?.()) return;
        if (!busy) close();
      }}
      {...drop}
    >
      <header className="mg-dialog-title">
        {title}
        {closeLabel !== undefined ? (
          <button
            type="button"
            className="mg-dialog-close"
            aria-label={closeLabel}
            disabled={busy}
            onClick={close}
          >
            ×
          </button>
        ) : null}
      </header>
      {children}
    </dialog>
  );
}
