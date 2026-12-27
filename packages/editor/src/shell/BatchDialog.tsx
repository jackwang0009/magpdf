import { useEffect, useRef, useState } from 'react';
import type { BatchCheckResult } from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { BatchHost, BatchParams } from './editorHost';

type Fields = { readonly total: string; readonly start: string; readonly step: string };

/** 填的三个数都是非负整数时的参数；范围由引擎查（说法和序号组件的参数一样）。 */
function parseFields(fields: Fields): BatchParams | null {
  const number = (text: string) => (/^\s*\d+\s*$/.test(text) ? Number(text) : null);
  const total = number(fields.total);
  const start = number(fields.start);
  const step = number(fields.step);
  return total === null || start === null || step === null ? null : { total, start, step };
}

function sameParams(params: BatchParams, result: BatchCheckResult): boolean {
  return (
    params.total === result.total && params.start === result.start && params.step === result.step
  );
}

/**
 * 按序号批量生成（《交互设计》6.5）：填总数、起始值、步长（默认取模板里序号组件的参数），预览前 3 张和最后
 * 一张，逐张检查有问题的列出来；没有问题才能生成。生成在任务进程里做，对话框随即关掉，进度在状态栏。
 */
export function BatchDialog({
  batch,
  documentId,
  onClose,
}: {
  readonly batch: BatchHost;
  readonly documentId: string;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [fields, setFields] = useState<Fields | null>(null);
  const [result, setResult] = useState<BatchCheckResult | null>(null);
  const [checking, setChecking] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  // 打开时按模板里的序号组件取默认值
  useEffect(() => {
    let cancelled = false;
    batch
      .check(documentId)
      .then((found) => {
        if (cancelled) return;
        setResult(found);
        setFields({
          total: String(found.total),
          start: String(found.start),
          step: String(found.step),
        });
        setChecking(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setProblem(describeError(error));
        setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [batch, documentId]);

  const params = fields ? parseFields(fields) : null;
  const stale = params !== null && (result === null || !sameParams(params, result));
  // 填的数变了：停一会儿再按最后填的检查
  useEffect(() => {
    if (!params || !stale) return undefined;
    let cancelled = false;
    setChecking(true);
    const timer = setTimeout(() => {
      batch
        .check(documentId, params)
        .then((found) => {
          if (cancelled) return;
          setResult(found);
          setProblem(null);
          setChecking(false);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setProblem(describeError(error));
          setChecking(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // 只看三个数，params 每次渲染都是新对象
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batch, documentId, params?.total, params?.start, params?.step, stale]);

  const ready =
    params !== null &&
    result !== null &&
    !stale &&
    !checking &&
    !busy &&
    problem === null &&
    result.problemCount === 0;

  async function generate() {
    if (!ready || !params) return;
    setBusy(true);
    setProblem(null);
    try {
      await batch.start(documentId, params);
      onClose();
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  }

  const field = (key: keyof Fields, label: string) => (
    <label>
      <span>{label}</span>
      <input
        type="number"
        min={key === 'start' ? 0 : 1}
        step={1}
        value={fields?.[key] ?? ''}
        disabled={busy || fields === null}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setFields((before) => (before ? { ...before, [key]: value } : before));
          setProblem(null);
        }}
      />
    </label>
  );

  const shown = result && !stale ? result : null;
  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-batch-dialog"
      aria-label={t.batch.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">{t.batch.title}</header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void generate();
        }}
      >
        <div className="mg-template-fields mg-batch-fields">
          {field('total', t.batch.total)}
          {field('start', t.batch.start)}
          {field('step', t.batch.step)}
        </div>
        <p className="mg-dialog-meta">{t.batch.hint}</p>
        {shown && shown.pages > 1 ? (
          <p className="mg-dialog-meta">
            {format(t.batch.pages, { n: shown.pages, count: shown.pages * shown.total })}
          </p>
        ) : null}
        {shown && shown.columns.length === 0 ? (
          <p className="mg-dialog-meta">{t.batch.noVariables}</p>
        ) : null}
        {shown && shown.columns.length > 0 ? (
          <div className="mg-batch-preview">
            <table aria-label={t.batch.preview}>
              <thead>
                <tr>
                  <th scope="col">{t.batch.serialColumn}</th>
                  {shown.columns.map((column, index) => (
                    <th key={`${index}-${column}`} scope="col">
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.preview.map((row, index) => (
                  <PreviewRow
                    key={row.n}
                    n={row.n}
                    values={row.values}
                    gap={index === shown.preview.length - 1 && index > 0 && shown.total > 4}
                    columns={shown.columns.length}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {checking ? <p className="mg-dialog-meta">{t.batch.checking}</p> : null}
        {shown && shown.problemCount > 0 ? (
          <div className="mg-batch-problems" role="alert">
            <p>{format(t.batch.problems, { count: shown.problemCount })}</p>
            <ul>
              {shown.problems.map((entry) => (
                <li key={`${entry.n}-${entry.component}-${entry.key}`}>
                  {format(t.batch.problemLine, {
                    n: entry.n,
                    component: entry.component,
                    message: entry.message,
                  })}
                </li>
              ))}
            </ul>
            {shown.problemCount > shown.problems.length ? (
              <p>{format(t.batch.more, { n: shown.problemCount - shown.problems.length })}</p>
            ) : null}
          </div>
        ) : null}
        {problem ? (
          <p className="mg-template-error" role="alert">
            {problem}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-template-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t.batch.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={!ready}>
            {t.batch.generate}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

/** 预览的一行；`gap` 为真时上面先空一行“…”，表示中间省略了。 */
function PreviewRow({
  n,
  values,
  gap,
  columns,
}: {
  readonly n: number;
  readonly values: readonly string[];
  readonly gap: boolean;
  readonly columns: number;
}) {
  return (
    <>
      {gap ? (
        <tr className="mg-batch-gap" aria-hidden>
          <td colSpan={columns + 1}>…</td>
        </tr>
      ) : null}
      <tr>
        <th scope="row">{n}</th>
        {values.map((value, index) => (
          <td key={index}>{value}</td>
        ))}
      </tr>
    </>
  );
}
