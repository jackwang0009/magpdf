/** “按表格”批量生成那一页（《交互设计》6.5）。状态在 {@link useTableBatch}。 */
import type { BatchTableProblem, BatchTableResult, TableInfo } from '@magpdf/protocol';
import { Icon } from '@magpdf/ui';
import { Fragment } from 'react';
import { format, t } from '../i18n';
import type { TableBatch } from './useTableBatch';

/** “生成”现在为什么点不了；能点是 null。 */
function blockedReason(table: TableBatch, busy: boolean): string | null {
  const { picked, bad, stale, error, result } = table;
  if (busy) return t.batch.blocked.busy;
  if (!picked) return t.batch.blocked.noTable;
  if (bad) {
    const template = bad.zeroAllowed ? t.batch.blocked.whole : t.batch.blocked.positive;
    return format(template, { field: bad.field });
  }
  if (stale) return t.batch.blocked.checking;
  if (error) return error.message;
  if (!result) return t.batch.blocked.checking;
  if (result.ready) return null;
  const fatal = result.problems.find((problem) => problem.row === undefined);
  if (fatal) return problemText(fatal);
  if (result.problemCount > 0 && !table.choices.skip) {
    return format(t.batch.blocked.tableProblems, { count: result.problemCount });
  }
  return t.batch.blocked.nothing;
}

/** 一处问题写成一句：“第 15 行 · Code 128：内容只能是…”；跳不过去的不带行号。 */
function problemText(problem: BatchTableProblem): string {
  const where = [
    problem.row === undefined ? '' : format(t.batch.table.problemRow, { row: problem.row }),
    problem.component,
  ].filter(Boolean);
  return where.length ? `${where.join(' · ')}：${problem.message}` : problem.message;
}

/** 底下那一句总数。 */
function totalText(result: BatchTableResult): string {
  const { rows, labels, pages, skippedRows, skippedLabels } = result;
  let text = format(t.batch.table.total, { rows, labels });
  if (pages > 1) text += format(t.batch.table.pages, { n: pages, count: pages * labels });
  if (skippedRows > 0) {
    text +=
      skippedLabels > 0
        ? format(t.batch.table.skipped, { rows: skippedRows, labels: skippedLabels })
        : format(t.batch.table.skippedRows, { rows: skippedRows });
  }
  return text;
}

export function BatchTablePage({
  table,
  busy,
  onGenerate,
  onClose,
}: {
  readonly table: TableBatch;
  readonly busy: boolean;
  readonly onGenerate: () => void;
  readonly onClose: () => void;
}) {
  const { picked, choices, result, error, stale, bad, failure, change } = table;
  const reason = blockedReason(table, busy);
  const info = result?.table;
  // 表格读不了时，和读表格有关的几项照样能改（工作表空的、表头选错了行），别的收起来
  const unreadable = error && !error.parameter;
  const shown = result && !error ? result : null;
  const busyReason = busy ? t.batch.blocked.busy : undefined;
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
        <div className="mg-batch-file">
          <button
            type="button"
            disabled={busy}
            title={busyReason}
            onClick={() => void table.pick()}
          >
            {t.batch.table.choose}
          </button>
          {picked ? (
            <>
              <span className="mg-batch-file-name" title={picked.name}>
                {picked.name}
              </span>
              {unreadable && !info ? null : (
                <button type="button" disabled={busy} title={busyReason} onClick={table.reload}>
                  {t.batch.table.reload}
                </button>
              )}
            </>
          ) : null}
        </div>
        {picked ? null : <p className="mg-dialog-meta">{t.batch.table.intro}</p>}
        {unreadable ? (
          <p className="mg-template-error" role="alert">
            {error.message}
          </p>
        ) : null}
        {failure ? (
          <p className="mg-template-error" role="alert">
            {failure}
          </p>
        ) : null}
        {info ? <ReadOptions table={table} info={info} disabled={busy} /> : null}
        {result && info && !unreadable ? (
          <>
            <Columns result={result} />
            <Numbering table={table} info={info} disabled={busy} />
          </>
        ) : null}
        {error?.parameter ? (
          <p className="mg-template-error" role="alert">
            {error.message}
          </p>
        ) : null}
        {shown ? (
          <div className={stale ? 'mg-batch-result mg-batch-stale' : 'mg-batch-result'}>
            {shown.labels > 0 || shown.rows > 0 ? (
              <p className="mg-batch-total">{totalText(shown)}</p>
            ) : null}
            <Preview result={shown} />
            <Problems
              result={shown}
              skip={choices.skip}
              disabled={busy}
              onSkip={(skip) => change({ skip })}
            />
            <Notes result={shown} />
          </div>
        ) : null}
      </div>
      <footer className="mg-dialog-actions mg-template-actions">
        {stale && !bad ? (
          <span className="mg-batch-status" role="status">
            {t.batch.checking}
          </span>
        ) : null}
        <button type="button" disabled={busy} title={busyReason} onClick={onClose}>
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

/** 工作表、表头在第几行、生成哪几行。 */
function ReadOptions({
  table,
  info,
  disabled,
}: {
  readonly table: TableBatch;
  readonly info: TableInfo;
  readonly disabled: boolean;
}) {
  const { choices, change } = table;
  const rowInput = (key: 'firstRow' | 'lastRow', label: string, placeholder: number) => (
    <input
      type="number"
      min={1}
      step={1}
      aria-label={label}
      placeholder={String(placeholder)}
      value={choices[key]}
      disabled={disabled}
      onChange={(event) => change({ [key]: event.currentTarget.value }, true)}
    />
  );
  return (
    <div className="mg-batch-grid">
      {info.sheets.length > 1 ? (
        <label>
          <span>{t.batch.table.sheet}</span>
          <select
            value={choices.sheet ?? info.sheet}
            disabled={disabled}
            onChange={(event) => change({ sheet: event.currentTarget.value })}
          >
            {info.sheets.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label>
        <span>{t.batch.table.headerRow}</span>
        <input
          type="number"
          min={1}
          step={1}
          className="mg-batch-number"
          placeholder={String(info.headerRow)}
          value={choices.headerRow ?? String(info.headerRow)}
          disabled={disabled}
          onChange={(event) => change({ headerRow: event.currentTarget.value }, true)}
        />
      </label>
      <div className="mg-batch-range" role="group" aria-label={t.batch.table.range}>
        <span>{t.batch.table.range}</span>
        <span>
          {rowInput('firstRow', t.batch.table.firstRow, info.headerRow + 1)}
          {t.batch.table.rangeTo}
          {rowInput('lastRow', t.batch.table.lastRow, info.lastRow)}
        </span>
      </div>
    </div>
  );
}

/** 表格的列：模板用到的打勾；模板里写了、表格里没有的另起一行标红。 */
function Columns({ result }: { readonly result: BatchTableResult }) {
  const used = new Set(result.placeholders.flatMap((entry) => entry.column ?? []));
  const missing = result.placeholders.filter((entry) => entry.column === undefined);
  return (
    <div className="mg-batch-columns">
      <span>{t.batch.table.columns}</span>
      <ul aria-label={t.batch.table.columns}>
        {result.table.columns
          .filter((column) => column.name !== '')
          .map((column) => {
            const marked = used.has(column.letter);
            const letter = format(t.batch.table.columnLetter, { letter: column.letter });
            return (
              <li
                key={column.letter}
                className={marked ? 'mg-batch-used' : undefined}
                title={marked ? `${letter}，${t.batch.table.columnUsed}` : letter}
              >
                {marked ? <Icon name="check" size={10} /> : null}
                {column.name}
              </li>
            );
          })}
      </ul>
      {missing.length > 0 ? (
        <p className="mg-batch-missing">
          {format(t.batch.table.missing, {
            names: missing.map((entry) => `{${entry.name}}`).join('、'),
          })}
        </p>
      ) : null}
    </div>
  );
}

/** 件数列、两种编号、起始值和步长。 */
function Numbering({
  table,
  info,
  disabled,
}: {
  readonly table: TableBatch;
  readonly info: TableInfo;
  readonly disabled: boolean;
}) {
  const { choices, change, result } = table;
  const number = (key: 'start' | 'step', label: string) => (
    <label>
      <span>{label}</span>
      <input
        type="number"
        min={key === 'start' ? 0 : 1}
        step={1}
        className="mg-batch-number"
        placeholder={String(result?.[key] ?? '')}
        value={choices[key] ?? String(result?.[key] ?? '')}
        disabled={disabled}
        onChange={(event) => change({ [key]: event.currentTarget.value }, true)}
      />
    </label>
  );
  return (
    <div className="mg-batch-grid">
      <label>
        <span>{t.batch.table.quantity}</span>
        <select
          value={choices.quantity}
          disabled={disabled}
          onChange={(event) => change({ quantity: event.currentTarget.value })}
        >
          <option value="">{t.batch.table.onePerRow}</option>
          {info.columns
            .filter((column) => column.name !== '')
            .map((column) => (
              <option key={column.letter} value={column.letter}>
                {format(t.batch.table.quantityColumn, {
                  name: column.name,
                  letter: column.letter,
                })}
              </option>
            ))}
        </select>
      </label>
      {choices.quantity === '' ? null : (
        <div className="mg-batch-numbering" role="radiogroup" aria-label={t.batch.table.numbering}>
          <span>{t.batch.table.numbering}</span>
          <span>
            {(['continuous', 'perRow'] as const).map((numbering) => (
              <label key={numbering}>
                <input
                  type="radio"
                  name="mg-batch-numbering"
                  checked={choices.numbering === numbering}
                  disabled={disabled}
                  onChange={() => change({ numbering })}
                />
                {t.batch.table[numbering]}
              </label>
            ))}
          </span>
        </div>
      )}
      <div className="mg-batch-start-step">
        {number('start', t.batch.start)}
        {number('step', t.batch.step)}
      </div>
    </div>
  );
}

function Preview({ result }: { readonly result: BatchTableResult }) {
  const { columns, preview, labels } = result;
  if (columns.length === 0) {
    return <p className="mg-dialog-meta">{t.batch.table.noVariables}</p>;
  }
  if (preview.length === 0) return null;
  return (
    <div className="mg-batch-preview">
      <table aria-label={t.batch.preview}>
        <thead>
          <tr>
            <th scope="col">{t.batch.table.rowColumn}</th>
            <th scope="col">{t.batch.table.numberColumn}</th>
            {columns.map((column, index) => (
              <th key={`${index}-${column}`} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {preview.map((row, index) => (
            <Fragment key={index}>
              {/* 前 3 张和最后一张之间还有的，空一行“…” */}
              {index > 0 && index === preview.length - 1 && labels > preview.length ? (
                <tr className="mg-batch-gap" aria-hidden>
                  <td colSpan={columns.length + 2}>…</td>
                </tr>
              ) : null}
              <tr>
                <th scope="row">{row.row}</th>
                <td>{row.n}</td>
                {row.values.map((value, at) => (
                  <td key={at}>{value}</td>
                ))}
              </tr>
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Problems({
  result,
  skip,
  disabled,
  onSkip,
}: {
  readonly result: BatchTableResult;
  readonly skip: boolean;
  readonly disabled: boolean;
  readonly onSkip: (skip: boolean) => void;
}) {
  const { problems, problemCount, skippedRows, ready } = result;
  // 只有“一行的问题”跳得过去；全是跳不过去的问题时不出勾选框。勾着的框一直在，能取消
  const skippable =
    skip ||
    problems.some((problem) => problem.row !== undefined) ||
    problemCount > problems.length ||
    skippedRows > 0;
  if (problemCount === 0 && !skippable) return null;
  return (
    <>
      {problemCount > 0 ? (
        <div className="mg-batch-problems" role="alert">
          <p>
            {format(skip && ready ? t.batch.table.problemsSkipped : t.batch.table.problems, {
              count: problemCount,
            })}
          </p>
          <ul>
            {problems.map((problem, index) => (
              <li key={index}>{problemText(problem)}</li>
            ))}
          </ul>
          {problemCount > problems.length ? (
            <p>{format(t.batch.more, { n: problemCount - problems.length })}</p>
          ) : null}
        </div>
      ) : null}
      {skippable ? (
        <label className="mg-batch-skip">
          <input
            type="checkbox"
            checked={skip}
            disabled={disabled}
            onChange={(event) => onSkip(event.currentTarget.checked)}
          />
          {t.batch.table.skip}
        </label>
      ) : null}
    </>
  );
}

function Notes({ result }: { readonly result: BatchTableResult }) {
  const notes = result.table.garbled ? [t.batch.table.garbled, ...result.notes] : result.notes;
  if (notes.length === 0) return null;
  return (
    <ul className="mg-batch-notes">
      {notes.map((note, index) => (
        <li key={index}>{note}</li>
      ))}
    </ul>
  );
}
