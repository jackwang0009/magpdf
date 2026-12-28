import { useEffect, useRef, useState } from 'react';
import type { DiagnosticsExportResult, DiagnosticsPreview } from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { DiagnosticsHost } from './editorHost';
import { formatSize } from './formatSize';

/**
 * 导出诊断包（方案 13.4）：先列出诊断包里有什么、各多大，并说明不含文档内容和文件名；「附上当前文档」默认
 * 不勾，勾上时说明里面有这份文档的全部内容。附的是磁盘上那一份：有没保存的修改就说附的是上次保存的样子，
 * 从没存过盘的新文档附不了（灰着，说明原因）。点「导出…」由主进程弹系统的保存对话框；写好之后换成结果和
 * 「打开所在文件夹」。
 */
export function DiagnosticsDialog({
  host,
  documentId,
  unsaved,
  onExported,
  onClose,
}: {
  readonly host: DiagnosticsHost;
  /** 当前文档；没有（或者不是引擎打开的）时是 null */
  readonly documentId: string | null;
  /** 当前文档有没有没保存的修改 */
  readonly unsaved: boolean;
  /** 写好了一份诊断包（用户在保存对话框里取消的不算） */
  readonly onExported?: (result: DiagnosticsExportResult) => void;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<DiagnosticsPreview | null>(null);
  const [attach, setAttach] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<DiagnosticsExportResult | null>(null);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  useEffect(() => {
    let alive = true;
    host.preview(documentId).then(
      (value) => {
        if (alive) setPreview(value);
      },
      (error: unknown) => {
        if (alive)
          setProblem(format(t.diagnostics.previewFailed, { reason: describeError(error) }));
      },
    );
    return () => {
      alive = false;
    };
  }, [host, documentId]);

  const attachable = preview?.document?.attachable === true;
  // “附上当前文档”灰着的原因：下面那一行和悬停说的是同一句（清单还没读到时不写）
  const attachReason =
    preview && !attachable ? (preview.document?.reason ?? t.diagnostics.noDocument) : undefined;

  async function exportBundle() {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await host.export(attach && attachable ? documentId : null);
      if (result.saved) {
        setDone(result);
        onExported?.(result);
      }
    } catch (error) {
      setProblem(format(t.diagnostics.failed, { reason: describeError(error) }));
    } finally {
      setBusy(false);
    }
  }

  async function reveal() {
    try {
      await host.reveal();
    } catch (error) {
      setProblem(format(t.diagnostics.revealFailed, { reason: describeError(error) }));
    }
  }

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-diagnostics-dialog"
      aria-label={t.diagnostics.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">
        {done ? t.diagnostics.doneTitle : t.diagnostics.title}
      </header>
      {done ? (
        <div className="mg-diagnostics-body">
          <p>{format(t.diagnostics.done, { size: formatSize(done.bytes) })}</p>
          {problem ? (
            <p className="mg-diagnostics-problem" role="alert">
              {problem}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="mg-diagnostics-body">
          <p>{t.diagnostics.intro}</p>
          {preview ? (
            <table className="mg-diagnostics-items" aria-label={t.diagnostics.contents}>
              <tbody>
                {preview.items.map((item) => (
                  <tr key={item.name}>
                    <td>{item.name}</td>
                    <td className="mg-diagnostics-detail">{item.detail}</td>
                    <td className="mg-diagnostics-size">{formatSize(item.bytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : problem ? null : (
            <p className="mg-dialog-meta">{t.diagnostics.loading}</p>
          )}
          <label className="mg-diagnostics-attach" title={attachReason}>
            <input
              type="checkbox"
              checked={attach && attachable}
              disabled={busy || !attachable}
              title={attachReason}
              onChange={(event) => setAttach(event.currentTarget.checked)}
            />
            <span>{t.diagnostics.attach}</span>
            {attachable && preview?.document ? (
              <span className="mg-diagnostics-detail">
                {format(t.diagnostics.attachSize, { size: formatSize(preview.document.bytes) })}
              </span>
            ) : null}
          </label>
          {attachReason !== undefined ? <p className="mg-dialog-meta">{attachReason}</p> : null}
          {attach && attachable ? (
            <p className="mg-dialog-meta mg-diagnostics-warning">
              {t.diagnostics.attachWarning}
              {unsaved ? ` ${t.diagnostics.attachUnsaved}` : ''}
            </p>
          ) : null}
          {problem ? (
            <p className="mg-diagnostics-problem" role="alert">
              {problem}
            </p>
          ) : null}
        </div>
      )}
      <footer className="mg-dialog-actions">
        {done ? (
          <>
            <button type="button" onClick={() => void reveal()}>
              {t.diagnostics.reveal}
            </button>
            <button type="button" className="mg-primary" autoFocus onClick={onClose}>
              {t.diagnostics.finish}
            </button>
          </>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={onClose}>
              {t.diagnostics.cancel}
            </button>
            <button
              type="button"
              className="mg-primary"
              autoFocus
              disabled={busy || preview === null}
              onClick={() => void exportBundle()}
            >
              {busy ? t.diagnostics.exporting : t.diagnostics.export}
            </button>
          </>
        )}
      </footer>
    </dialog>
  );
}
