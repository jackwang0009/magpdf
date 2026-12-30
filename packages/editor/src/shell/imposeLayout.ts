/**
 * 拼版的版面计算（《交互设计》6.18）：纸按行列分成格子，一页放进一格。和引擎（`magpdf-print` 的 `sheet.rs`）
 * 一套规矩、一样的话，两边都拿例子 `tests/impose/layout-cases.json` 核对：对话框照这里画示意图、随改随报问题，
 * 任务进程拼之前再查一遍。
 *
 * 长度是 pt，纸的左上角是原点，x 向右、y 向下；矩形写成 `[左, 上, 右, 下]`。
 */
import {
  IMPOSE_CELL_MIN_MM,
  IMPOSE_GAP_MAX_MM,
  IMPOSE_MAX_COPIES,
  IMPOSE_MAX_PLACED,
  IMPOSE_MAX_SIDE,
  IMPOSE_SHEET_MAX_MM,
  IMPOSE_SHEET_MIN_MM,
} from '@magpdf/protocol';
import type { ImposeLayout, ImposeScale } from '@magpdf/protocol';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import type { PageSize } from './splitGrid';

/** 实际大小时页面比格子大多少还算放得下（pt）。 */
const FIT_TOLERANCE_PT = 0.5;
/** 宽、高差在这以内算正方形，正方形的页和格子不转（pt）。 */
const SQUARE_TOLERANCE_PT = 0.01;
/** 比较范围时放宽的量（pt）：mm 换成 pt 有舍入，正好在边界上的数不能报成出了范围。 */
const RANGE_SLACK_PT = 0.01;

/** 拼不了的是哪一种（和例子文件里的名字一样，`pageSize` 是引擎那边才会遇到的）。 */
export type ImposeProblemKind =
  | 'noPages'
  | 'paper'
  | 'grid'
  | 'margins'
  | 'gaps'
  | 'copies'
  | 'start'
  | 'cellTooSmall'
  | 'pageSize'
  | 'doesNotFit'
  | 'tooMany';

/** 能拼时的样子。 */
export interface ImposePlan {
  /** 每格的宽、高 */
  readonly cell: PageSize;
  /** 每张纸几格 */
  readonly perSheet: number;
  /** 一共放几个 */
  readonly total: number;
  /** 要几张纸 */
  readonly sheets: number;
  /** 缩放到格子时缩得最小的那个倍数；没有页面缩小（放得下实际大小）时是 null */
  readonly shrink: number | null;
}

/** 拼不了：哪一种问题、给用户看的话。 */
export interface ImposeRefusal {
  readonly ok: false;
  readonly problem: ImposeProblemKind;
  readonly message: string;
}

export type ImposeCheck = ({ readonly ok: true } & ImposePlan) | ImposeRefusal;

/** 一个摆放：第几页放在第几张纸的第几格，落在纸上哪里。 */
export interface Placement {
  /** 第几张纸（从 0 数） */
  readonly sheet: number;
  /** 第几格（从 0 数，按格子的先后） */
  readonly cell: number;
  /** 给的那几页里的第几页（从 0 数） */
  readonly page: number;
  /** 页面落在纸上的矩形（转过的是转过之后的） */
  readonly rect: CellRect;
  /** 页面逆时针转了 90° */
  readonly rotated: boolean;
  /** 缩放倍数（1 是实际大小） */
  readonly scale: number;
}

export type CellRect = readonly [left: number, top: number, right: number, bottom: number];

/**
 * 能不能拼。按引擎一样的先后只报第一条问题：没有页；数不在范围里（纸、行列、页边距、间距、份数、起始格）；格子太小；
 * 页面尺寸不对、实际大小放不下；太多。`pages` 是要拼的各页显示出来的宽、高，按先后。
 */
export function checkImpose(layout: ImposeLayout, pages: readonly PageSize[]): ImposeCheck {
  if (pages.length === 0) return refuse('noPages', t.impose.problems.noPages);
  const ranges = rangeProblem(layout);
  if (ranges) return ranges;
  const perSheet = layout.cols * layout.rows;
  if (!layout.fill) {
    if (!inCount(layout.copies, IMPOSE_MAX_COPIES))
      return refuse('copies', format(t.impose.problems.copies, { max: IMPOSE_MAX_COPIES }));
    if (!(Number.isInteger(layout.start) && layout.start >= 0 && layout.start < perSheet))
      return refuse('start', format(t.impose.problems.start, { max: perSheet }));
  }
  const tooSmall = cellProblem(layout);
  if (tooSmall) return tooSmall;
  const cell = cellSize(layout);
  const pagesProblem = checkPages(layout, pages);
  if (pagesProblem) return pagesProblem;
  const copies = layout.fill ? perSheet : layout.copies;
  const total = pages.length * copies;
  if (total > IMPOSE_MAX_PLACED)
    return refuse(
      'tooMany',
      format(t.impose.problems.tooMany, { count: total, max: IMPOSE_MAX_PLACED }),
    );
  return {
    ok: true,
    cell,
    perSheet,
    total,
    sheets: sheetCount(layout, pages.length),
    shrink: layout.scale === 'fit' ? smallestShrink(layout, pages) : null,
  };
}

/** 纸、行列、页边距、间距是不是在范围里；不在时给出那一条问题。版面画得出来、每格多大算得出来的前提。 */
export function rangeProblem(layout: ImposeLayout): ImposeRefusal | null {
  const low = mmToPt(IMPOSE_SHEET_MIN_MM) - RANGE_SLACK_PT;
  const high = mmToPt(IMPOSE_SHEET_MAX_MM) + RANGE_SLACK_PT;
  if (!layout.sheet.every((side) => side >= low && side <= high))
    return refuse(
      'paper',
      format(t.impose.problems.paper, { min: IMPOSE_SHEET_MIN_MM, max: IMPOSE_SHEET_MAX_MM }),
    );
  if (!inCount(layout.cols, IMPOSE_MAX_SIDE) || !inCount(layout.rows, IMPOSE_MAX_SIDE))
    return refuse('grid', format(t.impose.problems.grid, { max: IMPOSE_MAX_SIDE }));
  const { top, right, bottom, left } = layout.margins;
  const margins = [top, right, bottom, left];
  // 输入框里不是数的（NaN）单独说：引擎收不到这样的值
  if (margins.some(Number.isNaN)) return refuse('margins', t.impose.problems.marginsNotNumber);
  if (!margins.every((margin) => margin >= 0 && margin <= Number.MAX_VALUE))
    return refuse('margins', t.impose.problems.margins);
  const widest = mmToPt(IMPOSE_GAP_MAX_MM) + RANGE_SLACK_PT;
  if (!layout.gaps.every((gap) => gap >= 0 && gap <= widest))
    return refuse('gaps', format(t.impose.problems.gaps, { max: IMPOSE_GAP_MAX_MM }));
  return null;
}

/** 格子是不是够大（先过了 {@link rangeProblem} 再看这个）；不够时给出那一条问题。 */
export function cellProblem(layout: ImposeLayout): ImposeRefusal | null {
  const cell = cellSize(layout);
  const smallest = mmToPt(IMPOSE_CELL_MIN_MM) - RANGE_SLACK_PT;
  if (cell.width >= smallest && cell.height >= smallest) return null;
  return refuse(
    'cellTooSmall',
    format(t.impose.problems.cellTooSmall, {
      w: cellMmLabel(cell.width),
      h: cellMmLabel(cell.height),
      min: IMPOSE_CELL_MIN_MM,
    }),
  );
}

/** 这几页照 `layout` 拼要几张纸（版面要先过了检查）。 */
export function sheetCount(layout: ImposeLayout, pageCount: number): number {
  const perSheet = Math.max(layout.cols * layout.rows, 1);
  const copies = layout.fill ? perSheet : layout.copies;
  const start = layout.fill ? 0 : layout.start;
  return Math.ceil((start + pageCount * copies) / perSheet);
}

/** 每格的宽、高。页边距、间距加起来超过纸时是负数。 */
export function cellSize(layout: ImposeLayout): PageSize {
  const side = (sheet: number, margins: number, gap: number, count: number) =>
    (sheet - margins - (count - 1) * gap) / Math.max(count, 1);
  const { top, right, bottom, left } = layout.margins;
  return {
    width: side(layout.sheet[0], left + right, layout.gaps[0], layout.cols),
    height: side(layout.sheet[1], top + bottom, layout.gaps[1], layout.rows),
  };
}

/** 第 `index` 格（从 0 数，先后照 `layout.order`）的矩形。 */
export function cellRect(layout: ImposeLayout, index: number): CellRect {
  const cols = Math.max(layout.cols, 1);
  const rows = Math.max(layout.rows, 1);
  const column = layout.order === 'across' ? index % cols : Math.floor(index / rows);
  const row = layout.order === 'across' ? Math.floor(index / cols) : index % rows;
  const { width, height } = cellSize(layout);
  const left = layout.margins.left + column * (width + layout.gaps[0]);
  const top = layout.margins.top + row * (height + layout.gaps[1]);
  return [left, top, left + width, top + height];
}

/** 页面放进格子（按页面显示出来的宽、高）；实际大小放不下时是 null。 */
export function placePage(
  page: PageSize,
  cell: CellRect,
  scale: ImposeScale,
  rotate: boolean,
): { rect: CellRect; rotated: boolean; scale: number } | null {
  const [left, top, right, bottom] = cell;
  const cellWidth = right - left;
  const cellHeight = bottom - top;
  const rotated = rotate && turns(page, { width: cellWidth, height: cellHeight });
  const [width, height] = rotated ? [page.height, page.width] : [page.width, page.height];
  let factor = 1;
  if (scale === 'fit') factor = Math.min(cellWidth / width, cellHeight / height);
  else if (width > cellWidth + FIT_TOLERANCE_PT || height > cellHeight + FIT_TOLERANCE_PT)
    return null;
  const shownWidth = width * factor;
  const shownHeight = height * factor;
  const x = left + (cellWidth - shownWidth) / 2;
  const y = top + (cellHeight - shownHeight) / 2;
  return { rect: [x, y, x + shownWidth, y + shownHeight], rotated, scale: factor };
}

/**
 * 第 `index` 个摆放（从 0 数）。按顺序排时每页连着放几份、接成一串，第一张纸前面空着 `start` 格；铺满时每页占一整张
 * 纸。超出一共放的个数、放不下（实际大小）时是 null。
 */
export function placementAt(
  layout: ImposeLayout,
  pages: readonly PageSize[],
  index: number,
): Placement | null {
  const perSheet = Math.max(layout.cols * layout.rows, 1);
  const copies = layout.fill ? perSheet : Math.max(layout.copies, 1);
  const start = layout.fill ? 0 : layout.start;
  const page = Math.floor(index / copies);
  const size = pages[page];
  if (index < 0 || !size) return null;
  const position = start + index;
  const cell = position % perSheet;
  const placed = placePage(size, cellRect(layout, cell), layout.scale, layout.rotate);
  if (!placed) return null;
  return { sheet: Math.floor(position / perSheet), cell, page, ...placed };
}

/** 第 `sheet` 张纸（从 0 数）上的摆放，按格子的先后。 */
export function sheetPlacements(
  layout: ImposeLayout,
  pages: readonly PageSize[],
  sheet: number,
): Placement[] {
  const perSheet = Math.max(layout.cols * layout.rows, 1);
  const start = layout.fill ? 0 : layout.start;
  const first = Math.max(sheet * perSheet - start, 0);
  const end = (sheet + 1) * perSheet - start;
  const found: Placement[] = [];
  for (let index = first; index < end; index += 1) {
    const placement = placementAt(layout, pages, index);
    if (!placement) break;
    found.push(placement);
  }
  return found;
}

/**
 * pt 写成给人看的 mm：保留一位小数，整数不带小数。离进位的一半不到 0.001 mm 的按进位算，和引擎写的一样。
 */
export function mmLabel(value: number): string {
  return String(tenths(value) / 10);
}

/** 格子的尺寸：同 {@link mmLabel}，只是不够 5 mm 的那一边不许四舍五入成“5”。 */
export function cellMmLabel(value: number): string {
  let rounded = tenths(value);
  if (value < mmToPt(IMPOSE_CELL_MIN_MM) - RANGE_SLACK_PT)
    rounded = Math.min(rounded, IMPOSE_CELL_MIN_MM * 10 - 1);
  return String(rounded / 10);
}

/** 0.1 mm 的个数，负数当 0。 */
function tenths(value: number): number {
  return Math.max(Math.floor(((value * 25.4) / 72) * 10 + 0.51), 0);
}

/** 页面和格子一横一竖（正方形的不算）。 */
function turns(page: PageSize, cell: PageSize): boolean {
  const orientation = ({ width, height }: PageSize) =>
    Math.abs(width - height) <= SQUARE_TOLERANCE_PT ? 0 : width > height ? 1 : -1;
  const a = orientation(page);
  const b = orientation(cell);
  return a !== 0 && b !== 0 && a !== b;
}

/** 每一页尺寸都对、都放得进格子。格子都一样大，拿第一格试就行。 */
function checkPages(layout: ImposeLayout, pages: readonly PageSize[]): ImposeRefusal | null {
  const cell = cellRect(layout, 0);
  let first: { index: number; size: PageSize } | null = null;
  let others = 0;
  for (const [index, page] of pages.entries()) {
    if (![page.width, page.height].every((side) => Number.isFinite(side) && side > 0))
      return refuse('pageSize', format(t.impose.problems.pageSize, { page: index + 1 }));
    if (!placePage(page, cell, layout.scale, layout.rotate)) {
      if (first === null) first = { index, size: page };
      else others += 1;
    }
  }
  if (first === null) return null;
  const size = cellSize(layout);
  return refuse(
    'doesNotFit',
    format(t.impose.problems.doesNotFit, {
      page: first.index + 1,
      w: mmLabel(first.size.width),
      h: mmLabel(first.size.height),
      cw: mmLabel(size.width),
      ch: mmLabel(size.height),
      also: others === 0 ? '' : format(t.impose.problems.alsoMore, { n: others }),
    }),
  );
}

/** 缩放到格子时缩得最小的倍数；都不用缩小（实际大小放得下，0.5 pt 以内的不算）时是 null。 */
function smallestShrink(layout: ImposeLayout, pages: readonly PageSize[]): number | null {
  const cell = cellRect(layout, 0);
  let smallest: number | null = null;
  for (const page of pages) {
    if (placePage(page, cell, 'actual', layout.rotate)) continue;
    const fitted = placePage(page, cell, 'fit', layout.rotate)!;
    smallest = Math.min(smallest ?? fitted.scale, fitted.scale);
  }
  return smallest;
}

/** 一个整数，在 1 到 `max` 之间。 */
function inCount(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max;
}

function refuse(problem: ImposeProblemKind, message: string): ImposeRefusal {
  return { ok: false, problem, message };
}
