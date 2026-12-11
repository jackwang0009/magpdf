import type { SplitGuess } from '@magpdf/protocol';
import { mmToPt, ptToMm } from '../geometry';
import { format, t } from '../i18n';
import type { SplitGrid } from './editorHost';

/**
 * 按网格拆分对话框的填写和检查（《货代业务规则》2.5、《交互设计》6.6）。范围和引擎（`split.rs`）一样：行列 1–10，
 * 页边距不小于 0，每格至少 5 mm，标签 5–1000 mm，一次最多拆出 10000 页。引擎拆之前会再查一遍。
 */

/** 预设网格，列×行。 */
export const SPLIT_PRESETS: readonly (readonly [number, number])[] = [
  [1, 2],
  [2, 2],
  [2, 3],
  [3, 2],
];

export const MAX_CELLS = 10;
export const MAX_SPLIT_PAGES = 10_000;
const MIN_SIDE_MM = 5;
const MAX_LABEL_MM = 1000;

/** 常用标签尺寸（宽×高，mm），和新建空白文档的一样（方案 11.7）。 */
export const LABEL_SIZES = {
  '100x150': [100, 150],
  '100x100': [100, 100],
  '4x6': [101.6, 152.4],
  '60x40': [60, 40],
  '50x30': [50, 30],
} as const satisfies Record<string, readonly [number, number]>;

/** 输出的标签尺寸：`cell` 是和格子一样大（不缩放）。 */
export type LabelChoice = 'cell' | keyof typeof LABEL_SIZES | 'custom';

/** 对话框里填的（页边距、自定义标签尺寸是 mm）。 */
export interface SplitFields {
  readonly cols: string;
  readonly rows: string;
  readonly top: string;
  readonly right: string;
  readonly bottom: string;
  readonly left: string;
  readonly label: LabelChoice;
  readonly labelWidth: string;
  readonly labelHeight: string;
}

export const DEFAULT_SPLIT_FIELDS: SplitFields = {
  cols: '2',
  rows: '2',
  top: '0',
  right: '0',
  bottom: '0',
  left: '0',
  label: 'cell',
  labelWidth: '100',
  labelHeight: '150',
};

/** 页面显示的宽高（pt）。 */
export interface PageSize {
  readonly width: number;
  readonly height: number;
}

/** 一格，页面左上角为原点，y 向下，pt。 */
export interface SplitCell {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type SplitCheck =
  | {
      readonly ok: true;
      readonly grid: SplitGrid;
      /** 一共拆出几页 */
      readonly count: number;
      /** 第一页拆出来每页的宽高（pt） */
      readonly output: PageSize;
      /** 第一页的格子放到标签上缩放的倍数；不选标签尺寸时是 1 */
      readonly scale: number;
    }
  | { readonly ok: false; readonly problem: string };

function count(text: string): number | null {
  return /^\s*\d+\s*$/.test(text) ? Number(text) : null;
}

function decimal(text: string): number | null {
  const value = Number(text.trim());
  return text.trim() !== '' && Number.isFinite(value) ? value : null;
}

/** 这一页上的格子，从上到下、从左到右。 */
export function splitCells(grid: SplitGrid, page: PageSize): SplitCell[] {
  const { top, right, bottom, left } = grid.margins;
  const width = (page.width - left - right) / grid.cols;
  const height = (page.height - top - bottom) / grid.rows;
  return Array.from({ length: grid.rows * grid.cols }, (_, index) => ({
    x: left + (index % grid.cols) * width,
    y: top + Math.floor(index / grid.cols) * height,
    width,
    height,
  }));
}

/** 标签尺寸（pt），`cell` 时是 null；自定义的填错了是 undefined。 */
function labelSize(fields: SplitFields): readonly [number, number] | null | undefined {
  if (fields.label === 'cell') return null;
  const [width, height] =
    fields.label === 'custom'
      ? [decimal(fields.labelWidth), decimal(fields.labelHeight)]
      : LABEL_SIZES[fields.label];
  const fits = (mm: number | null) => mm !== null && mm >= MIN_SIDE_MM && mm <= MAX_LABEL_MM;
  if (!fits(width) || !fits(height)) return undefined;
  return [mmToPt(width!), mmToPt(height!)];
}

/** 填的能不能拆这几页：能的话给出交给宿主的网格和拆出来的样子，不能的话给出可以直接显示的原因。 */
export function checkSplit(fields: SplitFields, pages: readonly PageSize[]): SplitCheck {
  const cols = count(fields.cols);
  const rows = count(fields.rows);
  if (
    cols === null ||
    rows === null ||
    cols < 1 ||
    rows < 1 ||
    cols > MAX_CELLS ||
    rows > MAX_CELLS
  )
    return { ok: false, problem: t.split.badCount };
  const margins = [fields.top, fields.right, fields.bottom, fields.left].map(decimal);
  if (margins.some((mm) => mm === null || mm < 0)) return { ok: false, problem: t.split.badMargin };
  const [top, right, bottom, left] = margins.map((mm) => mmToPt(mm!)) as [
    number,
    number,
    number,
    number,
  ];
  const label = labelSize(fields);
  if (label === undefined) return { ok: false, problem: t.split.badLabel };
  const grid: SplitGrid = { cols, rows, margins: { top, right, bottom, left }, labelSize: label };
  const minSide = mmToPt(MIN_SIDE_MM);
  for (const [index, page] of pages.entries()) {
    const cell = splitCells(grid, page)[0]!;
    if (!(cell.width >= minSide && cell.height >= minSide)) {
      return {
        ok: false,
        problem:
          pages.length > 1 ? format(t.split.tooSmallPage, { n: index + 1 }) : t.split.tooSmall,
      };
    }
  }
  const total = pages.length * cols * rows;
  if (total > MAX_SPLIT_PAGES) return { ok: false, problem: format(t.split.tooMany, { n: total }) };
  const first = pages[0] ? splitCells(grid, pages[0])[0]! : { width: 0, height: 0 };
  const output = label ? { width: label[0], height: label[1] } : first;
  const scale = label ? Math.min(label[0] / first.width, label[1] / first.height) : 1;
  return {
    ok: true,
    grid,
    count: total,
    output: { width: output.width, height: output.height },
    scale,
  };
}

/** 页边距 pt → 对话框里的 mm（一位小数）。 */
function mmText(pt: number): string {
  return String(Math.round(ptToMm(pt) * 10) / 10);
}

/** 自动检测的结果填进对话框：行列和页边距换掉，标签尺寸不动。 */
export function fieldsFromGuess(fields: SplitFields, guess: SplitGuess): SplitFields {
  return {
    ...fields,
    cols: String(guess.cols),
    rows: String(guess.rows),
    top: mmText(guess.margins.top),
    right: mmText(guess.margins.right),
    bottom: mmText(guess.margins.bottom),
    left: mmText(guess.margins.left),
  };
}
