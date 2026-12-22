import { useEffect, useId, useRef, useState } from 'react';
import { CALIBRATION_CROSS_MM, CALIBRATION_MIN_PAPER_MM } from '@magpdf/protocol';
import type { PrinterCapabilities } from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import {
  calibrationSettings,
  correctedOffset,
  measuredOf,
  paperFitsCalibration,
} from './calibration';
import type { CalibrationRun, PrintHost } from './editorHost';
import { numberText, offsetOf } from './printSettings';
import type { PrintFields } from './printSettings';

/** 量到的两个框里一开始写的数：打得准的话十字线离纸的左边、上边正好是 20 mm。 */
const ON_TARGET: readonly [string, string] = [
  String(CALIBRATION_CROSS_MM),
  String(CALIBRATION_CROSS_MM),
];

export interface PrintCalibrationProps {
  readonly id: string;
  /** 这一节现在画不画。收起时不画，但填过的数、在打的任务都还在。 */
  readonly shown: boolean;
  /** 要有 `calibrate` 和 `rememberOffset` 两项 */
  readonly print: PrintHost;
  readonly printer: string | null;
  /** 这台打印机把文档存成文件 */
  readonly toFile: boolean;
  /** 这台打印机的能力；还没问到时是 null */
  readonly caps: PrinterCapabilities | null;
  readonly fields: PrintFields;
  /** 现在选的纸张的宽、高（pt）；还不知道时是 null */
  readonly paper: readonly [number, number] | null;
  /** 对话框在忙（正在开始打印、开着系统对话框） */
  readonly busy: boolean;
  readonly onBusy: (busy: boolean) => void;
  /** 打印没开始、没打成，偏移没记下：原因显示在对话框底下 */
  readonly onProblem: (problem: string | null) => void;
  /** 在这台打印机上开始打校准页了 */
  readonly onStarted: (printer: string) => void;
  /** 算出了新的偏移：填进“打印偏移”的两个框 */
  readonly onOffset: (x: string, y: string) => void;
  /** 这台打印机的偏移记下了 */
  readonly onRemembered: (printer: string, offsetMm: [number, number]) => void;
}

/**
 * 打印对话框“高级”里的打印校准页（《交互设计》6.4）：打一张校准页（用现在选的打印机、驱动设置、纸张和偏移，对话框
 * 不关），量了十字线离纸边多远，填进来算出新的偏移（现在的偏移 + (20 − 量到的)），并且马上记给这台打印机。
 *
 * 对话框开着的时候状态栏上的“取消”点不到、弹出的提示框被挡在后面，所以在打的时候这里有一个“取消打印”，打不成的
 * 原因显示在对话框底下。
 */
export function PrintCalibration({
  id,
  shown,
  print,
  printer,
  toFile,
  caps,
  fields,
  paper,
  busy,
  onBusy,
  onProblem,
  onStarted,
  onOffset,
  onRemembered,
}: PrintCalibrationProps) {
  const ids = useId();
  const [measured, setMeasured] = useState(ON_TARGET);
  /** 在打的那一张；没有在打时是 null */
  const [run, setRun] = useState<CalibrationRun | null>(null);
  /** 刚算出并记下的偏移：偏移框里还是这两个数时说一声 */
  const [applied, setApplied] = useState<{
    readonly printer: string;
    readonly x: string;
    readonly y: string;
  } | null>(null);
  /** 对话框关掉时中止（见 `CalibrationOptions.watching`） */
  const watching = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    watching.current = controller;
    return () => controller.abort();
  }, []);

  const offset = offsetOf(fields);
  const ready = !busy && caps !== null && printer !== null;
  const printProblem =
    printer === null
      ? t.print.calibration.problems.noPrinter
      : paper !== null && !paperFitsCalibration(paper[0], paper[1])
        ? format(t.print.calibration.problems.paperSmall, { mm: CALIBRATION_MIN_PAPER_MM })
        : offset === null
          ? t.print.problems.offset
          : null;
  const left = measuredOf(measured[0]);
  const top = measuredOf(measured[1]);
  const next =
    offset !== null && left !== null && top !== null ? correctedOffset(offset, [left, top]) : null;
  // 偏移框写错了的话，“打印校准页”旁边已经写了
  const applyProblem =
    left === null || top === null
      ? t.print.calibration.problems.measured
      : offset !== null && next === null
        ? t.print.calibration.problems.outOfRange
        : null;

  async function start() {
    if (!ready || run !== null || printProblem !== null || offset === null) return;
    const signal = watching.current?.signal;
    if (!signal) return;
    onBusy(true);
    onProblem(null);
    try {
      const settings = calibrationSettings(printer, caps, fields, offset);
      const started = await print.calibrate!(settings, { toFile, watching: signal });
      // 打印到文件时在“存到哪里”那一步取消了
      if (!started) return;
      onStarted(printer);
      setRun(started);
      const over = () => setRun((current) => (current === started ? null : current));
      started.finished.then(over, (error: unknown) => {
        over();
        onProblem(format(t.print.failed, { reason: describeError(error) }));
      });
    } catch (error) {
      onProblem(describeError(error));
    } finally {
      onBusy(false);
    }
  }

  async function apply() {
    if (!ready || next === null) return;
    const [x, y] = next;
    const text = { printer, x: numberText(x), y: numberText(y) };
    onProblem(null);
    setApplied(null);
    onOffset(text.x, text.y);
    // 量到的数是按打那一张时的偏移量的：框回到 20，再点一下不会把偏移又改一遍
    setMeasured(ON_TARGET);
    try {
      await print.rememberOffset!(printer, [x, y]);
      onRemembered(printer, [x, y]);
      setApplied(text);
    } catch (error) {
      onProblem(format(t.print.calibration.notRemembered, { reason: describeError(error) }));
    }
  }

  if (!shown) return null;
  const appliedText =
    applied !== null &&
    applied.printer === printer &&
    applied.x === fields.offsetX &&
    applied.y === fields.offsetY
      ? format(t.print.calibration.applied, { x: applied.x, y: applied.y })
      : null;
  const printReasonId = `${ids}-print`;
  const applyReasonId = `${ids}-apply`;

  return (
    <div id={id} className="mg-print-calibration">
      <p className="mg-print-hint">{t.print.calibration.intro}</p>
      <div className="mg-print-calibration-row">
        <button
          type="button"
          disabled={!ready || run !== null || printProblem !== null}
          aria-describedby={run === null && printProblem ? printReasonId : undefined}
          onClick={() => void start()}
        >
          {t.print.calibration.print}
        </button>
        {run ? (
          <>
            <span className="mg-print-hint" role="status">
              {t.print.calibration.running}
            </span>
            <button type="button" onClick={() => run.cancel()}>
              {t.print.calibration.stop}
            </button>
          </>
        ) : printProblem ? (
          <span id={printReasonId} className="mg-print-hint mg-print-error">
            {printProblem}
          </span>
        ) : null}
      </div>
      <div
        className="mg-print-calibration-measured"
        role="group"
        aria-label={t.print.calibration.measured}
      >
        <span>{t.print.calibration.measured}</span>
        {([0, 1] as const).map((axis) => {
          const label =
            axis === 0 ? t.print.calibration.measuredLeft : t.print.calibration.measuredTop;
          return (
            <label key={axis}>
              <span>{label}</span>
              <input
                type="number"
                step={0.1}
                min={0}
                aria-label={label}
                value={measured[axis]}
                disabled={!ready}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setMeasured(([x, y]) => (axis === 0 ? [value, y] : [x, value]));
                }}
                onKeyDown={(event) => {
                  // 回车是算偏移，不能让它提交整个表单（那样就把文档打出来了）
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  void apply();
                }}
              />
              <span className="mg-print-unit">mm</span>
            </label>
          );
        })}
      </div>
      <div className="mg-print-calibration-row">
        <button
          type="button"
          disabled={!ready || next === null}
          aria-describedby={applyProblem ? applyReasonId : undefined}
          onClick={() => void apply()}
        >
          {t.print.calibration.apply}
        </button>
        {applyProblem ? (
          <span id={applyReasonId} className="mg-print-hint mg-print-error">
            {applyProblem}
          </span>
        ) : appliedText ? (
          <span className="mg-print-hint" role="status">
            {appliedText}
          </span>
        ) : null}
      </div>
      <p className="mg-print-hint">
        {format(t.print.calibration.verify, { mm: CALIBRATION_CROSS_MM })}
      </p>
    </div>
  );
}
