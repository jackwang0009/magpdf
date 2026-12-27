import { useEffect, useRef } from 'react';
import { format, t } from '../i18n';
import { BarcodeIssueList } from './BarcodeIssueList';
import { describeIssues } from './barcodeCheck';
import type { BarcodeIssue, CheckSummary } from './barcodeCheck';

/**
 * 条码检查的结果（《交互设计》6.6）：按网格拆分完成、自动检查查出问题之后弹出。一句说明检查是按什么条件做的，
 * 下面是问题清单；点一行：编辑器翻到那一页，对话框关掉。
 */
export function BarcodeCheckDialog({
  summary,
  onSelect,
  onClose,
}: {
  readonly summary: CheckSummary;
  /** 点了清单里的一行 */
  readonly onSelect: (issue: BarcodeIssue) => void;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-barcode-dialog"
      aria-label={t.barcodeCheck.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="mg-dialog-title">{t.barcodeCheck.title}</header>
      <p className="mg-dialog-meta">{t.barcodeCheck.dialogNote}</p>
      <p className="mg-dialog-meta mg-barcode-heading">
        {format(t.barcodeCheck.heading, { issues: describeIssues(summary) })}
      </p>
      <div className="mg-barcode-dialog-list">
        <BarcodeIssueList issues={summary.issues} onSelect={onSelect} />
      </div>
      <footer className="mg-dialog-actions mg-template-actions">
        <button type="button" className="mg-primary" onClick={onClose}>
          {t.barcodeCheck.close}
        </button>
      </footer>
    </dialog>
  );
}
