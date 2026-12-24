/**
 * 偏好设置“打印”那一页（《交互设计》6.8）：记着打印偏移、纸张的打印机，一行一台。改偏移（离开输入框或按回车）、
 * 删除都马上生效，不等“确定”，和“模板”页一样；存不成写原因，数字退回去。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { PrinterMemoryHost, PrinterRecord } from './editorHost';
import { MAX_OFFSET_MM, offsetValue } from './printSettings';

/** 一行里正在改、还没存进去的两个框。 */
interface Draft {
  readonly x: string;
  readonly y: string;
}

const round2 = (value: number) => Math.round(value * 100) / 100;
/** 框里写的数：两位小数，没记过偏移按 0。 */
const texts = (record: PrinterRecord): Draft => {
  const [x, y] = record.offsetMm ?? [0, 0];
  return { x: round2(x).toFixed(2), y: round2(y).toFixed(2) };
};

export function PrinterSettings({ host }: { readonly host: PrinterMemoryHost }) {
  /** null：还在读 */
  const [records, setRecords] = useState<readonly PrinterRecord[] | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  const [problem, setProblem] = useState<string | null>(null);
  /** 换了页、关了对话框以后回来的结果不要了 */
  const alive = useRef(true);
  /** 改动按先后一个一个交出去：先改偏移、接着点删除时，删除排在后面 */
  const queue = useRef<Promise<void>>(Promise.resolve());
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const emptyNote = useRef<HTMLParagraphElement>(null);
  /** 删掉一行以后焦点要放到第几行的“删除”上（-1：一台都没有了） */
  const focusRow = useRef<number | null>(null);
  /** 已经交出去存的框：回车存过的，接着离开输入框时不再存一遍 */
  const submitted = useRef(new WeakSet<Draft>());

  useEffect(() => {
    alive.current = true;
    void host.list().then(
      (found) => {
        if (alive.current) setRecords(found);
      },
      (error: unknown) => {
        if (!alive.current) return;
        setRecords([]);
        setProblem(format(t.preferences.printers.loadFailed, { reason: describeError(error) }));
      },
    );
    return () => {
      alive.current = false;
    };
  }, [host]);

  // 删掉一行后焦点不能丢：放到原来位置上的下一台，没有了放到上一台，一台都没有了放到那句说明上
  useLayoutEffect(() => {
    const row = focusRow.current;
    if (row === null || !records) return;
    focusRow.current = null;
    const next = records[Math.min(row, records.length - 1)];
    if (next) removeButtons.current.get(next.printer)?.focus();
    else emptyNote.current?.focus();
  }, [records]);

  function enqueue(task: () => Promise<void>) {
    queue.current = queue.current.then(task);
  }

  /** 这一行的框退回记着的数；`only` 给了时框里还是它才退（存的时候用户又改了就留着）。 */
  function dropDraft(printer: string, only?: Draft) {
    setDrafts((current) => {
      if (!current.has(printer) || (only && current.get(printer) !== only)) return current;
      const next = new Map(current);
      next.delete(printer);
      return next;
    });
  }

  function commit(record: PrinterRecord) {
    const draft = drafts.get(record.printer);
    if (!draft || submitted.current.has(draft)) return;
    const x = offsetValue(draft.x);
    const y = offsetValue(draft.y);
    if (x === null || y === null) {
      setProblem(format(t.preferences.printers.invalid, { max: MAX_OFFSET_MM }));
      dropDraft(record.printer);
      return;
    }
    const offset: [number, number] = [round2(x), round2(y)];
    const [oldX, oldY] = record.offsetMm ?? [0, 0];
    if (offset[0] === round2(oldX) && offset[1] === round2(oldY)) {
      dropDraft(record.printer);
      return;
    }
    setProblem(null);
    submitted.current.add(draft);
    enqueue(async () => {
      try {
        await host.setOffset(record.printer, offset);
        if (!alive.current) return;
        setRecords((current) =>
          (current ?? []).map((entry) =>
            entry.printer === record.printer ? { ...entry, offsetMm: offset } : entry,
          ),
        );
      } catch (error) {
        if (!alive.current) return;
        setProblem(format(t.preferences.printers.saveFailed, { reason: describeError(error) }));
      }
      dropDraft(record.printer, draft);
    });
  }

  function remove(printer: string) {
    setProblem(null);
    enqueue(async () => {
      try {
        const rest = await host.forget(printer);
        if (!alive.current) return;
        const button = removeButtons.current.get(printer);
        // 焦点还在这一行上（没挪到别处）时，删掉后接到旁边那一行
        if (button && button === document.activeElement) {
          focusRow.current = (records ?? []).findIndex((entry) => entry.printer === printer);
        }
        dropDraft(printer);
        setRecords(rest);
      } catch (error) {
        if (!alive.current) return;
        setProblem(format(t.preferences.printers.removeFailed, { reason: describeError(error) }));
      }
    });
  }

  function offsetInput(record: PrinterRecord, axis: 'x' | 'y') {
    const draft = drafts.get(record.printer);
    const label = axis === 'x' ? t.preferences.printers.offsetX : t.preferences.printers.offsetY;
    return (
      <input
        type="number"
        step={0.1}
        min={-MAX_OFFSET_MM}
        max={MAX_OFFSET_MM}
        aria-label={format(t.preferences.printers.offsetName, {
          name: record.printer,
          axis: label,
        })}
        value={(draft ?? texts(record))[axis]}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setDrafts((current) =>
            new Map(current).set(record.printer, {
              ...(current.get(record.printer) ?? texts(record)),
              [axis]: value,
            }),
          );
        }}
        onBlur={() => commit(record)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          // 回车只存这一行，不当作点了“确定”
          event.preventDefault();
          commit(record);
        }}
      />
    );
  }

  return (
    <>
      {records === null ? (
        <p className="mg-preferences-hint">{t.preferences.printers.loading}</p>
      ) : null}
      {records && records.length > 0 ? (
        <>
          <table className="mg-preferences-printers">
            <colgroup>
              <col />
              <col className="mg-preferences-printer-paper" />
              <col className="mg-preferences-printer-offset" />
              <col className="mg-preferences-printer-offset" />
              <col className="mg-preferences-printer-remove" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">{t.preferences.printers.name}</th>
                <th scope="col">{t.preferences.printers.paper}</th>
                <th scope="col">{t.preferences.printers.offsetX}</th>
                <th scope="col">{t.preferences.printers.offsetY}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <tr key={record.printer}>
                  <td title={record.printer}>{record.printer}</td>
                  <td title={record.paper ?? undefined}>{record.paper ?? '—'}</td>
                  <td>{offsetInput(record, 'x')}</td>
                  <td>{offsetInput(record, 'y')}</td>
                  <td>
                    <button
                      type="button"
                      ref={(node) => {
                        if (node) removeButtons.current.set(record.printer, node);
                        else removeButtons.current.delete(record.printer);
                      }}
                      aria-label={format(t.preferences.printers.removeName, {
                        name: record.printer,
                      })}
                      onClick={() => remove(record.printer)}
                    >
                      {t.preferences.printers.remove}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mg-preferences-hint">{t.preferences.printers.hint}</p>
        </>
      ) : null}
      {records?.length === 0 ? (
        <p className="mg-preferences-hint" ref={emptyNote} tabIndex={-1}>
          {t.preferences.printers.none}
        </p>
      ) : null}
      {problem ? (
        <p className="mg-preferences-hint mg-preferences-problem" role="alert">
          {problem}
        </p>
      ) : null}
    </>
  );
}
