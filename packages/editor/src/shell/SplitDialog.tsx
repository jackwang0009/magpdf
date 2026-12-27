import { useEffect, useRef, useState } from 'react';
import { describeError } from '../engine/transport';
import { ptToMm } from '../geometry';
import { format, t } from '../i18n';
import type { SplitHost } from './editorHost';
import {
  DEFAULT_SPLIT_FIELDS,
  LABEL_SIZES,
  SPLIT_PRESETS,
  checkSplit,
  fieldsFromGuess,
  splitCells,
} from './splitGrid';
import type { LabelChoice, PageSize, SplitCheck, SplitFields } from './splitGrid';

/** 预览框（CSS 像素）。 */
const PREVIEW_WIDTH = 240;
const PREVIEW_HEIGHT = 320;

const LABEL_CHOICES: readonly LabelChoice[] = [
  'cell',
  ...(Object.keys(LABEL_SIZES) as (keyof typeof LABEL_SIZES)[]),
  'custom',
];

function labelName(choice: LabelChoice): string {
  if (choice === 'cell') return t.split.labelCell;
  if (choice === 'custom') return t.split.labelCustom;
  if (choice === '4x6') return t.split.label4x6;
  const [width, height] = LABEL_SIZES[choice];
  return format(t.split.labelMm, { w: width, h: height });
}

/**
 * 按网格拆分（《交互设计》6.6）：左边预览第一页，叠加网格线；右边是预设网格（列×行）、自定义行列、页边距、
 * 输出的标签尺寸，「自动检测」按页面上的空白带推断行列和页边距。拆分在任务进程里做，对话框随即关掉，进度在
 * 状态栏，做完了新文档自动打开。
 */
export function SplitDialog({
  split,
  documentId,
  pages,
  sizes,
  thumbnail,
  onClose,
}: {
  readonly split: SplitHost;
  readonly documentId: string;
  /** 要拆的页（从 0 数），预览第一页 */
  readonly pages: readonly number[];
  /** 这几页显示的宽高（pt），和 `pages` 一一对应 */
  readonly sizes: readonly PageSize[];
  /** 取第一页的缩略图（宽、高是像素）；没有时预览只画网格 */
  readonly thumbnail?: (width: number, height: number) => Promise<string | null>;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [fields, setFields] = useState<SplitFields>(DEFAULT_SPLIT_FIELDS);
  const [note, setNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  const check = checkSplit(fields, sizes);
  const change = (patch: Partial<SplitFields>) => {
    setFields((before) => ({ ...before, ...patch }));
    setNote(null);
    setProblem(null);
  };

  async function detect() {
    if (pages[0] === undefined) return;
    setDetecting(true);
    setProblem(null);
    setNote(null);
    try {
      const guess = await split.detect(documentId, pages[0]);
      if (guess) {
        setFields((before) => fieldsFromGuess(before, guess));
        setNote(format(t.split.detected, { cols: guess.cols, rows: guess.rows }));
      } else {
        setNote(t.split.notDetected);
      }
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setDetecting(false);
    }
  }

  async function start() {
    if (!check.ok || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await split.start(documentId, pages, check.grid);
      onClose();
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  }

  const number = (key: keyof SplitFields, label: string, min: number, max?: number) => (
    <label>
      <span>{label}</span>
      <input
        type="number"
        min={min}
        {...(max === undefined ? { step: 0.1 } : { max, step: 1 })}
        value={fields[key]}
        disabled={busy}
        onChange={(event) => change({ [key]: event.currentTarget.value })}
      />
    </label>
  );

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-split-dialog"
      aria-label={t.split.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">{t.split.title}</header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        <div className="mg-split-body">
          <SplitPreview
            page={sizes[0]}
            check={check}
            {...(thumbnail ? { thumbnail } : {})}
            label={format(t.split.previewOf, { n: (pages[0] ?? 0) + 1 })}
          />
          <div className="mg-split-settings">
            <fieldset>
              <legend>{t.split.presets}</legend>
              <div className="mg-split-presets">
                {SPLIT_PRESETS.map(([cols, rows]) => (
                  <button
                    key={`${cols}x${rows}`}
                    type="button"
                    aria-pressed={fields.cols === String(cols) && fields.rows === String(rows)}
                    disabled={busy}
                    title={t.split.presetHint}
                    onClick={() => change({ cols: String(cols), rows: String(rows) })}
                  >
                    {format(t.split.preset, { cols, rows })}
                  </button>
                ))}
                <button
                  type="button"
                  className="mg-split-detect mg-dialog-button"
                  disabled={busy || detecting}
                  onClick={() => void detect()}
                >
                  {detecting ? t.split.detecting : t.split.detect}
                </button>
              </div>
            </fieldset>
            <div className="mg-split-pair">
              {number('cols', t.split.cols, 1, 10)}
              {number('rows', t.split.rows, 1, 10)}
            </div>
            <fieldset>
              <legend>{t.split.margins}</legend>
              <div className="mg-split-pair">
                {number('top', t.split.top, 0)}
                {number('bottom', t.split.bottom, 0)}
                {number('left', t.split.left, 0)}
                {number('right', t.split.right, 0)}
              </div>
            </fieldset>
            <fieldset>
              <legend>{t.split.label}</legend>
              <select
                aria-label={t.split.label}
                value={fields.label}
                disabled={busy}
                onChange={(event) => change({ label: event.currentTarget.value as LabelChoice })}
              >
                {LABEL_CHOICES.map((choice) => (
                  <option key={choice} value={choice}>
                    {labelName(choice)}
                  </option>
                ))}
              </select>
              {fields.label === 'custom' ? (
                <div className="mg-split-pair">
                  {number('labelWidth', t.split.labelWidth, 5)}
                  {number('labelHeight', t.split.labelHeight, 5)}
                </div>
              ) : null}
            </fieldset>
            {check.ok ? (
              <p className="mg-dialog-meta">
                {format(t.split.summary, {
                  n: check.count,
                  w: ptToMm(check.output.width).toFixed(1),
                  h: ptToMm(check.output.height).toFixed(1),
                })}
                {Math.abs(check.scale - 1) > 0.005
                  ? ` ${format(t.split.scaled, { percent: Math.round(check.scale * 100) })}`
                  : ''}
              </p>
            ) : null}
            {note ? (
              <p className="mg-dialog-meta" role="status">
                {note}
              </p>
            ) : null}
          </div>
        </div>
        {!check.ok || problem ? (
          <p className="mg-template-error" role="alert">
            {problem ?? (check.ok ? null : check.problem)}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-template-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t.split.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={!check.ok || busy || detecting}>
            {t.split.start}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

/** 第一页的缩略图，上面画页边距（虚线）和格子的分界线。 */
function SplitPreview({
  page,
  check,
  thumbnail,
  label,
}: {
  readonly page: PageSize | undefined;
  readonly check: SplitCheck;
  readonly thumbnail?: (width: number, height: number) => Promise<string | null>;
  readonly label: string;
}) {
  const [image, setImage] = useState<string | null>(null);
  const fits = page && page.width > 0 && page.height > 0;
  const scale = fits ? Math.min(PREVIEW_WIDTH / page.width, PREVIEW_HEIGHT / page.height) : 1;
  const frame = fits
    ? { width: Math.max(4, page.width * scale), height: Math.max(4, page.height * scale) }
    : { width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT };

  useEffect(() => {
    if (!thumbnail) return undefined;
    let cancelled = false;
    const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
    thumbnail(Math.round(frame.width * ratio), Math.round(frame.height * ratio))
      .then((url) => {
        if (!cancelled) setImage(url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // 只在打开时取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thumbnail]);

  // 填错了不画网格，下面写着哪里不对
  const grid = check.ok ? check.grid : null;
  const cells = grid && page ? splitCells(grid, page) : [];
  const inner = grid
    ? {
        x: grid.margins.left,
        y: grid.margins.top,
        width: (page?.width ?? 0) - grid.margins.left - grid.margins.right,
        height: (page?.height ?? 0) - grid.margins.top - grid.margins.bottom,
      }
    : null;
  return (
    <figure className="mg-split-preview" aria-label={label}>
      <div className="mg-split-page" style={{ width: frame.width, height: frame.height }}>
        {image ? <img src={image} alt="" draggable={false} /> : null}
        {page && inner ? (
          <svg viewBox={`0 0 ${page.width} ${page.height}`} preserveAspectRatio="none" aria-hidden>
            <rect
              className="mg-split-margin"
              x={inner.x}
              y={inner.y}
              width={Math.max(0, inner.width)}
              height={Math.max(0, inner.height)}
              vectorEffect="non-scaling-stroke"
            />
            {cells.map((cell, index) => (
              <rect
                key={index}
                className="mg-split-cell"
                x={cell.x}
                y={cell.y}
                width={cell.width}
                height={cell.height}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
        ) : null}
      </div>
      <figcaption className="mg-dialog-meta">{label}</figcaption>
    </figure>
  );
}
