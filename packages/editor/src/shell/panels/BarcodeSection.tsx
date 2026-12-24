import type { BarcodeReadProblem, ReadBarcode } from '@magpdf/protocol';
import { Icon } from '@magpdf/ui';
import { useLayoutEffect, useRef, useState } from 'react';
import { describeError } from '../../engine/transport';
import { format, t } from '../../i18n';
import { currentRead } from '../../store/barcodeReads';
import type { BarcodeReadEntry } from '../../store/barcodeReads';
import { editorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { guardNativeCopy, permitted } from '../../store/pageAccess';
import { isReadError, readProblemText, symbologyName } from '../barcodeCheck';
import { PropertySection } from './PropertySection';

/**
 * 条码组件在参数下面的回读检查结果（《交互设计》4.2）：全过是两行绿勾，有问题一条一行。查出来之前写
 * “正在检查…”，按两行占位（样式里的 `.mg-barcode-checks`），结果出来下面的内容不跳。引擎还没有这个功能时
 * 什么也不显示。
 */
export function BarcodeChecks({
  doc,
  objectId,
}: {
  readonly doc: DocumentState;
  readonly objectId: string;
}) {
  if (doc.barcodeReadOff) return null;
  const entry = currentRead(doc, objectId);
  return (
    <div className="mg-barcode-checks" role="status">
      {entry ? (
        <CheckResult entry={entry} />
      ) : (
        <p className="mg-check-line mg-pending">{t.barcodeRead.checking}</p>
      )}
    </div>
  );
}

function CheckResult({ entry }: { readonly entry: BarcodeReadEntry }) {
  if (entry.result === null) {
    const text = format(t.barcodeRead.failed, { reason: entry.failed });
    return <ProblemLine error={false} text={text} />;
  }
  const checks = entry.result.checks ?? [];
  if (checks.length > 0) return <Problems problems={checks} />;
  return (
    <>
      {[t.properties.readbackPassed, t.properties.sizeChecksPassed].map((text) => (
        <p key={text} className="mg-check-line">
          <Icon name="check" size={12} title={t.barcodeRead.passed} /> {text}
        </p>
      ))}
    </>
  );
}

function Problems({ problems }: { readonly problems: readonly BarcodeReadProblem[] }) {
  return problems.map((problem) => (
    <ProblemLine key={problem.kind} error={isReadError(problem)} text={readProblemText(problem)} />
  ));
}

function ProblemLine({ error, text }: { readonly error: boolean; readonly text: string }) {
  return (
    <p className={error ? 'mg-check-line mg-bad' : 'mg-check-line mg-warn'}>
      <Icon name="warning" size={12} title={error ? t.barcodeRead.error : t.barcodeRead.warning} />{' '}
      {text}
    </p>
  );
}

/** 不是条码组件的对象（图片、内容组、路径）里读出的条码，在“变换”下面单独一节；一个也没读到时什么也不显示。 */
export function FoundBarcodes({
  doc,
  objectId,
}: {
  readonly doc: DocumentState;
  readonly objectId: string;
}) {
  const barcodes = currentRead(doc, objectId)?.result?.barcodes ?? [];
  if (barcodes.length === 0) return null;
  return (
    <PropertySection title={t.barcodeRead.section}>
      {barcodes.map((barcode, index) => (
        <FoundBarcode
          key={`${index}:${barcode.text}`}
          documentId={doc.snapshot.id}
          objectId={objectId}
          barcode={barcode}
        />
      ))}
    </PropertySection>
  );
}

function FoundBarcode({
  documentId,
  objectId,
  barcode,
}: {
  readonly documentId: string;
  readonly objectId: string;
  readonly barcode: ReadBarcode;
}) {
  const copy = () => {
    // 条码里的内容也是这份文档的内容：不许复制的先要权限密码，输对了接着复制
    if (!permitted(editorStore, documentId, 'copy', copy, { objects: [objectId] })) return;
    const store = editorStore.getState();
    const failed = (reason: string) =>
      store.setStatusMessage(format(t.barcodeRead.copyFailed, { reason }), 'warning');
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard) {
      failed(t.ocr.noClipboard);
      return;
    }
    clipboard
      .writeText(barcode.text)
      .then(() => store.setStatusMessage(t.barcodeRead.copied))
      .catch((error: unknown) => failed(describeError(error)));
  };
  return (
    <div className="mg-barcode-read">
      <div className="mg-barcode-fields">
        <span>{t.barcodeRead.symbology}</span>
        <span>{symbologyName(barcode.symbology)}</span>
        <span>{t.barcodeRead.content}</span>
        <BarcodeContent documentId={documentId} text={barcode.text} />
      </div>
      <button type="button" className="mg-props-action" onClick={copy}>
        {t.barcodeRead.copy}
      </button>
      {barcode.problems.length > 0 ? (
        <div role="status">
          <Problems problems={barcode.problems} />
        </div>
      ) : null}
    </div>
  );
}

/** 读出来的内容：最多显示三行，长的可以展开。 */
function BarcodeContent({
  documentId,
  text,
}: {
  readonly documentId: string;
  readonly text: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || expanded) return undefined;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    // 面板拉宽、拉窄时重新量
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, expanded]);
  return (
    <div className="mg-barcode-content-cell">
      <span
        ref={ref}
        className={expanded ? 'mg-barcode-content' : 'mg-barcode-content mg-clamped'}
        onCopy={(event) => guardNativeCopy(editorStore, documentId, event)}
        onCut={(event) => guardNativeCopy(editorStore, documentId, event)}
      >
        {text}
      </span>
      {overflows || expanded ? (
        <button
          type="button"
          className="mg-barcode-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t.barcodeRead.collapse : t.barcodeRead.expand}
        </button>
      ) : null}
    </div>
  );
}
