import { useEffect, useRef, useState } from 'react';
import type { AboutInfo } from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { DiagnosticsHost } from './editorHost';

/** 第三方许可声明现在的样子。 */
type Licenses =
  | { readonly state: 'closed' }
  | { readonly state: 'loading' }
  /** `text` 是 null：程序旁边没有声明文件（开发版） */
  | { readonly state: 'ready'; readonly text: string | null }
  | { readonly state: 'failed'; readonly reason: string };

/**
 * 关于 MagPDF（方案 13.4）：软件名、版本、PDFium 和 ONNX Runtime 的版本、版权；「第三方许可…」换成一个可以
 * 滚动、选中文字的框，里面是程序旁边的 `THIRD-PARTY-NOTICES.txt`（约 1 MB，点开才读）。
 * 不查更新，也不显示授权信息。
 */
export function AboutDialog({
  host,
  onClose,
}: {
  readonly host: Pick<DiagnosticsHost, 'about' | 'thirdPartyLicenses'>;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [info, setInfo] = useState<AboutInfo | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [licenses, setLicenses] = useState<Licenses>({ state: 'closed' });

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  useEffect(() => {
    let alive = true;
    host.about().then(
      (value) => {
        if (alive) setInfo(value);
      },
      (error: unknown) => {
        if (alive) setProblem(format(t.about.failed, { reason: describeError(error) }));
      },
    );
    return () => {
      alive = false;
    };
  }, [host]);

  // 关掉对话框之后读到的结果不再理会
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  function showLicenses() {
    setLicenses({ state: 'loading' });
    host.thirdPartyLicenses().then(
      (text) => {
        if (open.current) setLicenses({ state: 'ready', text });
      },
      (error: unknown) => {
        if (open.current) setLicenses({ state: 'failed', reason: describeError(error) });
      },
    );
  }

  const reading = licenses.state !== 'closed';
  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-about-dialog"
      aria-label={t.about.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="mg-dialog-title">{reading ? t.about.licensesTitle : t.about.title}</header>
      {reading ? (
        <div className="mg-about-licenses-body">
          {licenses.state === 'loading' ? (
            <p className="mg-dialog-meta">{t.about.licensesLoading}</p>
          ) : null}
          {licenses.state === 'failed' ? (
            <p className="mg-dialog-meta mg-about-problem" role="alert">
              {format(t.about.licensesFailed, { reason: licenses.reason })}
            </p>
          ) : null}
          {licenses.state === 'ready' && licenses.text === null ? (
            <p className="mg-dialog-meta">{t.about.licensesMissing}</p>
          ) : null}
          {licenses.state === 'ready' && licenses.text !== null ? (
            // 一整块文本放进只读的文本框：自带滚动和选中、复制，一兆多的字也不卡
            <textarea
              className="mg-about-licenses"
              aria-label={t.about.licensesTitle}
              readOnly
              spellCheck={false}
              value={licenses.text}
            />
          ) : null}
        </div>
      ) : (
        <div className="mg-about-body">
          {info ? (
            <>
              <div className="mg-about-name">{info.name}</div>
              <div>{format(t.about.version, { version: info.version })}</div>
              {info.pdfium ? <div>{format(t.about.pdfium, { version: info.pdfium })}</div> : null}
              {info.onnxRuntime ? (
                <div>{format(t.about.onnxRuntime, { version: info.onnxRuntime })}</div>
              ) : null}
              <div className="mg-about-copyright">{info.copyright}</div>
            </>
          ) : problem ? (
            <p className="mg-about-problem" role="alert">
              {problem}
            </p>
          ) : (
            <p className="mg-dialog-meta">{t.about.loading}</p>
          )}
        </div>
      )}
      <footer className="mg-dialog-actions">
        {reading ? (
          <button type="button" onClick={() => setLicenses({ state: 'closed' })}>
            {t.about.licensesBack}
          </button>
        ) : (
          <button type="button" onClick={showLicenses}>
            {t.about.licenses}
          </button>
        )}
        <button type="button" className="mg-primary" autoFocus onClick={onClose}>
          {t.about.close}
        </button>
      </footer>
    </dialog>
  );
}
