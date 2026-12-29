import { useEffect, useRef, useState } from 'react';
import type { BatchCheckResult } from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import { BatchTablePage } from './BatchTablePage';
import type { BatchHost, BatchParams } from './editorHost';
import { canUseTables, useTableBatch } from './useTableBatch';

type Fields = { readonly total: string; readonly start: string; readonly step: string };

type Mode = 'serial' | 'table';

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
 * 批量生成（《交互设计》6.5）：按序号、按表格两种。打开时按序号检查一遍，模板里写了 {列名} 的停在“按表格”；
 * 宿主不能按表格时没有页签。生成在任务进程里做，对话框随即关掉，进度在状态栏。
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
  const tables = canUseTables(batch);
  const [mode, setMode] = useState<Mode>('serial');
  /** 用户自己点过页签：打开时的检查回来晚了也不再换页 */
  const chosen = useRef(false);
  const [busy, setBusy] = useState(false);
  const serial = useSerialBatch(batch, documentId, (found) => {
    if (!tables || found.placeholders.length === 0 || chosen.current) return;
    // 打开对话框时焦点落在第一个页签上，跟着换过去
    const focused = document.activeElement?.id === 'mg-batch-tab-serial';
    setMode('table');
    if (focused) document.getElementById('mg-batch-tab-table')?.focus();
  });
  const table = useTableBatch(batch, documentId, tables && mode === 'table');

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  const choose = (next: Mode) => {
    chosen.current = true;
    setMode(next);
  };

  /** 点“生成”：开始了就关掉对话框，没开始成原因留在页面上。 */
  const generate = async (start: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(true);
    if (await start()) onClose();
    else setBusy(false);
  };

  return (
    <dialog
      ref={dialog}
      className={`mg-dialog mg-template-dialog mg-batch-dialog${tables ? ' mg-batch-wide' : ''}`}
      aria-label={t.batch.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">{t.batch.title}</header>
      {tables ? (
        <div className="mg-batch-tabs" role="tablist" aria-label={t.batch.modes}>
          {(['serial', 'table'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`mg-batch-tab-${id}`}
              className="mg-batch-tab"
              aria-selected={mode === id}
              aria-controls="mg-batch-panel"
              tabIndex={mode === id ? 0 : -1}
              onClick={() => choose(id)}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                const other = id === 'serial' ? 'table' : 'serial';
                choose(other);
                document.getElementById(`mg-batch-tab-${other}`)?.focus();
              }}
            >
              {id === 'serial' ? t.batch.serialMode : t.batch.tableMode}
            </button>
          ))}
        </div>
      ) : null}
      <div
        id="mg-batch-panel"
        className="mg-batch-panel"
        {...(tables ? { role: 'tabpanel', 'aria-labelledby': `mg-batch-tab-${mode}` } : {})}
      >
        {mode === 'table' ? (
          <BatchTablePage
            table={table}
            busy={busy}
            onGenerate={() => void generate(table.start)}
            onClose={onClose}
          />
        ) : (
          <SerialPage
            serial={serial}
            tables={tables}
            busy={busy}
            onGenerate={() => void generate(serial.start)}
            onClose={onClose}
          />
        )}
      </div>
    </dialog>
  );
}

/** 按序号那一页的状态：总数、起始值、步长（默认取模板里序号组件的参数），改了停一会儿再查。 */
function useSerialBatch(
  batch: BatchHost,
  documentId: string,
  onOpened: (found: BatchCheckResult) => void,
) {
  const [fields, setFields] = useState<Fields | null>(null);
  const [result, setResult] = useState<BatchCheckResult | null>(null);
  const [checking, setChecking] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const opened = useRef(onOpened);
  opened.current = onOpened;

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
        opened.current(found);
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

  return {
    fields,
    result,
    checking,
    problem,
    params,
    stale,
    setField: (key: keyof Fields, value: string) => {
      setFields((before) => (before ? { ...before, [key]: value } : before));
      setProblem(null);
    },
    /** 开始生成；成了是 true。 */
    start: async (): Promise<boolean> => {
      if (!params) return false;
      setProblem(null);
      try {
        await batch.start(documentId, params);
        return true;
      } catch (error) {
        setProblem(describeError(error));
        return false;
      }
    },
  };
}

type SerialBatch = ReturnType<typeof useSerialBatch>;

/** “生成”现在为什么点不了；能点是 null。 */
function serialBlocked(serial: SerialBatch, tables: boolean, busy: boolean): string | null {
  const { params, fields, result, checking, stale, problem } = serial;
  if (busy) return t.batch.blocked.busy;
  if (fields && !params) return t.batch.blocked.integers;
  if (problem !== null) return problem;
  if (!result || !params || stale || checking) return t.batch.blocked.checking;
  if (result.problemCount === 0) return null;
  if (tables && result.placeholders.length > 0) {
    const names = result.placeholders.map((name) => `{${name}}`).join('、');
    return format(t.batch.blocked.useTable, { names });
  }
  return format(t.batch.blocked.problems, { count: result.problemCount });
}

function SerialPage({
  serial,
  tables,
  busy,
  onGenerate,
  onClose,
}: {
  readonly serial: SerialBatch;
  readonly tables: boolean;
  readonly busy: boolean;
  readonly onGenerate: () => void;
  readonly onClose: () => void;
}) {
  const { fields, result, stale, checking, problem, setField } = serial;
  const reason = serialBlocked(serial, tables, busy);
  const field = (key: keyof Fields, label: string) => (
    <label>
      <span>{label}</span>
      <input
        type="number"
        min={key === 'start' ? 0 : 1}
        step={1}
        value={fields?.[key] ?? ''}
        disabled={busy || fields === null}
        onChange={(event) => setField(key, event.currentTarget.value)}
      />
    </label>
  );

  const shown = result && !stale ? result : null;
  return (
    <form
      className="mg-batch-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (reason === null) onGenerate();
      }}
    >
      <div className="mg-batch-body">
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
      </div>
      <footer className="mg-dialog-actions mg-template-actions">
        <button
          type="button"
          disabled={busy}
          title={busy ? t.batch.blocked.busy : undefined}
          onClick={onClose}
        >
          {t.batch.cancel}
        </button>
        <button
          type="submit"
          className="mg-primary"
          disabled={reason !== null}
          title={reason ?? undefined}
        >
          {t.batch.generate}
        </button>
      </footer>
    </form>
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
