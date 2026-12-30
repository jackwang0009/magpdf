import { PER_SHEET_CHOICES } from '@magpdf/protocol';
import type {
  PerSheetOrder,
  PrintAnnotations,
  PrintColor,
  PrintDuplex,
  PrintScale,
  PrintSettings,
  PrinterCapabilities,
  PrinterPaper,
} from '@magpdf/protocol';
import { ptToMm } from '../geometry';
import { format, t } from '../i18n';
import type { RangeChoice, RangeResult } from './printRange';

/**
 * 打印对话框的填写和检查（方案 9.4）。范围和引擎、主进程一致：份数 1–999，自定义比例 1%–1000%；打印偏移
 * 限在 ±100 mm 里（校准出来的偏差只有几毫米，填得更大多半是写错了）。
 */
export const MAX_COPIES = 999;
export const MIN_PERCENT = 1;
export const MAX_PERCENT = 1000;
export const MAX_OFFSET_MM = 100;

export type ScaleChoice = 'actual' | 'fit' | 'shrink' | 'custom';
export const SCALE_CHOICES: readonly ScaleChoice[] = ['actual', 'fit', 'shrink', 'custom'];

/** 一张纸上打几页：1 是一页一张，别的照协议（{@link PER_SHEET_CHOICES}）。 */
export type PerSheetChoice = 1 | (typeof PER_SHEET_CHOICES)[number];
export const PER_SHEET_OPTIONS: readonly PerSheetChoice[] = [1, ...PER_SHEET_CHOICES];

/** 对话框里填的。数是文字：填错了也得留着让用户改。 */
export interface PrintFields {
  /** 纸张编号；null 是按驱动设置里的纸张（驱动设的是自定义尺寸，不在纸张列表里） */
  readonly paperId: number | null;
  readonly range: RangeChoice;
  /** 范围选“页码”时写的 */
  readonly rangeText: string;
  readonly copies: string;
  readonly collate: boolean;
  readonly scale: ScaleChoice;
  /** 缩放选“自定义比例”时写的（%） */
  readonly percent: string;
  /** 每张纸打几页。标签模式下不起作用（那一行不出，见 {@link pagesPerSheet}） */
  readonly perSheet: PerSheetChoice;
  /** 每张纸打多页时页的先后 */
  readonly order: PerSheetOrder;
  /** 每张纸打多页时画出每页的边框 */
  readonly borders: boolean;
  readonly duplex: PrintDuplex;
  readonly color: PrintColor;
  readonly annotations: PrintAnnotations;
  /** 标签模式 */
  readonly label: boolean;
  readonly asImage: boolean;
  /** 打印偏移 X、Y（mm） */
  readonly offsetX: string;
  readonly offsetY: string;
}

/** 还没问到打印机时的样子；`range` 是一开始选的范围。 */
export function defaultFields(range: RangeChoice): PrintFields {
  return {
    paperId: null,
    range,
    rangeText: '',
    copies: '1',
    collate: false,
    scale: 'actual',
    percent: '100',
    perSheet: 1,
    order: 'across',
    borders: false,
    duplex: 'none',
    color: 'color',
    annotations: 'docAndAnnots',
    label: false,
    asImage: false,
    offsetX: '0',
    offsetY: '0',
  };
}

/** 偏移在对话框里的样子：最多两位小数，去掉多余的 0。 */
export function numberText(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** 驱动设置里现在选的纸张；不在纸张列表里（自定义尺寸）时是 null。 */
function driverPaper(caps: PrinterCapabilities): number | null {
  return caps.paperId !== null && caps.papers.some((paper) => paper.id === caps.paperId)
    ? caps.paperId
    : null;
}

/** 默认选的纸张：这台打印机记住过的（按名字），没有就是驱动设置里的。 */
function initialPaper(caps: PrinterCapabilities): number | null {
  const remembered = caps.remembered.paper;
  const found = remembered ? caps.papers.find((paper) => paper.name === remembered) : undefined;
  return found ? found.id : driverPaper(caps);
}

/** 这台打印机不支持的选项退回默认：不能双面就是单面，黑白打印机只有灰度，不能逐份就不逐份。 */
function withinCapabilities(fields: PrintFields, caps: PrinterCapabilities): PrintFields {
  return {
    ...fields,
    duplex: caps.duplex ? fields.duplex : 'none',
    color: caps.color ? fields.color : 'gray',
    collate: caps.collate ? fields.collate : false,
  };
}

/**
 * 换了打印机（或者第一次问到）：和打印机有关的选项取这台的默认值——纸张、标签模式、作为图像打印、打印偏移；
 * 范围、份数、缩放、批注这些和打印机无关的留着用户填的。
 */
export function fieldsForPrinter(fields: PrintFields, caps: PrinterCapabilities): PrintFields {
  const [x, y] = caps.remembered.offsetMm ?? [0, 0];
  return {
    ...withinCapabilities(fields, caps),
    paperId: initialPaper(caps),
    label: caps.label,
    asImage: false,
    offsetX: numberText(x),
    offsetY: numberText(y),
  };
}

/**
 * 在驱动的设置对话框里改过之后（同一台打印机，换了驱动设置）：驱动里换了纸张就跟着换，没换的话留着用户在
 * 对话框里选的纸张；别的选项只按新的能力收一收。
 */
export function fieldsAfterDriver(
  fields: PrintFields,
  caps: PrinterCapabilities,
  before: PrinterCapabilities,
): PrintFields {
  const known = fields.paperId === null || caps.papers.some((paper) => paper.id === fields.paperId);
  const paperId = caps.paperId !== before.paperId || !known ? driverPaper(caps) : fields.paperId;
  return { ...withinCapabilities(fields, caps), paperId };
}

/** 打印偏移现在不是 0（默认折叠的“高级”里有东西生效，打开对话框时先展开让用户看见）。 */
export function hasOffset(caps: PrinterCapabilities): boolean {
  return (caps.remembered.offsetMm ?? [0, 0]).some((value) => Math.abs(value) >= 0.005);
}

/** 份数：1–999 的整数。 */
export function copiesOf(text: string): number | null {
  if (!/^\s*\d+\s*$/.test(text)) return null;
  const copies = Number(text);
  return copies >= 1 && copies <= MAX_COPIES ? copies : null;
}

/** 自定义比例（%）：1–1000，可以带小数和结尾的 %。 */
export function percentOf(text: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(text);
  if (!match) return null;
  const percent = Number(match[1]);
  return percent >= MIN_PERCENT && percent <= MAX_PERCENT ? percent : null;
}

/** 打印偏移框里的数（mm，±{@link MAX_OFFSET_MM}）；填得不对是 null。 */
export function offsetValue(text: string): number | null {
  if (!/^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*$/.test(text)) return null;
  const value = Number(text);
  return Math.abs(value) <= MAX_OFFSET_MM ? value : null;
}

/** 打印偏移 X、Y（mm）：两个都填对了才有。 */
export function offsetOf(fields: PrintFields): [number, number] | null {
  const x = offsetValue(fields.offsetX);
  const y = offsetValue(fields.offsetY);
  return x === null || y === null ? null : [x, y];
}

/** 缩放：自定义比例填错了是 null。 */
export function scaleOf(fields: PrintFields): PrintScale | null {
  if (fields.scale !== 'custom') return { mode: fields.scale };
  const percent = percentOf(fields.percent);
  return percent === null ? null : { mode: 'custom', percent };
}

/** 这套填写一张纸上打几页：标签要 1:1，标签模式下一定是 1。 */
export function pagesPerSheet(fields: PrintFields): PerSheetChoice {
  return fields.label ? 1 : fields.perSheet;
}

/** 排成几张（面）：每张 `perSheet` 页，最后一张可以排不满。 */
export function sheetsFor(pages: number, perSheet: number): number {
  return Math.ceil(pages / perSheet);
}

/**
 * 范围下面写的那一句：打几页、几份；每张纸打多页时还写排成几张纸（双面时一张纸两面，写几面、几张纸）。
 */
export function countText(
  pages: number,
  copies: number | null,
  perSheet: number,
  duplex: boolean,
): string {
  if (perSheet === 1) {
    return copies !== null && copies > 1
      ? format(t.print.rangeCountCopies, { n: pages, copies })
      : format(t.print.rangeCount, { n: pages });
  }
  const m = sheetsFor(pages, perSheet);
  const summary = duplex
    ? format(t.print.rangeSides, { n: pages, m, sheets: sheetsFor(m, 2) })
    : format(t.print.rangeSheets, { n: pages, m });
  return copies !== null && copies > 1 ? summary + format(t.print.andCopies, { copies }) : summary;
}

/**
 * 交给宿主的缩放。每张纸打多页时每页缩放到格子里，固定送“适合纸张”：缩放那一行不出，框里写的东西也不校验
 * （藏起来的框不能挡住打印）。
 */
function sentScale(fields: PrintFields): PrintScale | null {
  return pagesPerSheet(fields) > 1 ? { mode: 'fit' } : scaleOf(fields);
}

function assemble(
  printer: string,
  caps: PrinterCapabilities,
  fields: PrintFields,
  copies: number,
  scale: PrintScale,
  offsetMm: [number, number],
): PrintSettings {
  const perSheet = pagesPerSheet(fields);
  return {
    printer,
    devmode: caps.devmode,
    paperId: fields.paperId,
    copies,
    collate: fields.collate && caps.collate && copies > 1,
    scale,
    duplex: caps.duplex ? fields.duplex : 'none',
    color: caps.color ? fields.color : 'gray',
    annotations: fields.annotations,
    offsetMm,
    asImage: fields.asImage,
    label: fields.label,
    ...(perSheet > 1
      ? { perSheet: { pages: perSheet, order: fields.order, borders: fields.borders } }
      : {}),
  };
}

/**
 * 预览用的设置：版面只看纸张、缩放、每张几页、颜色、偏移这些，份数、逐份和范围填错了不影响预览（份数按 1 份
 * 算，这样改份数不会重画预览）。缩放比例、偏移没填对时是 null。
 */
export function previewSettings(
  printer: string,
  caps: PrinterCapabilities,
  fields: PrintFields,
): PrintSettings | null {
  const scale = sentScale(fields);
  const offset = offsetOf(fields);
  return scale && offset ? assemble(printer, caps, fields, 1, scale, offset) : null;
}

export type PrintCheck =
  | { readonly ok: true; readonly settings: PrintSettings; readonly pages: readonly number[] }
  | { readonly ok: false; readonly problem: string };

/**
 * 填的能不能打印：能的话给出交给宿主的设置和要打的页，不能的话给出可以直接显示的原因（按范围、份数、
 * 缩放比例、偏移的先后报第一处）。
 */
export function checkPrint(
  printer: string,
  caps: PrinterCapabilities,
  fields: PrintFields,
  range: RangeResult,
): PrintCheck {
  if (!range.ok) return { ok: false, problem: range.problem };
  if (range.pages.length === 0) return { ok: false, problem: t.print.problems.rangeEmpty };
  const copies = copiesOf(fields.copies);
  if (copies === null) return { ok: false, problem: t.print.problems.copies };
  const scale = sentScale(fields);
  if (!scale) return { ok: false, problem: t.print.problems.percent };
  const offset = offsetOf(fields);
  if (!offset) return { ok: false, problem: t.print.problems.offset };
  return {
    ok: true,
    settings: assemble(printer, caps, fields, copies, scale, offset),
    pages: range.pages,
  };
}

/** pt → mm 的文字：一位小数，整数不带小数点（210、215.9）。 */
export function mmText(pt: number): string {
  return String(Math.round(ptToMm(pt) * 10) / 10);
}

/** 纸张下拉里的一项：名字和宽×高（mm，纵向）。 */
export function paperLabel(paper: PrinterPaper): string {
  return format(t.print.paperOption, {
    name: paper.name,
    w: mmText(paper.width),
    h: mmText(paper.height),
  });
}

/** 打印机的分辨率：横纵一样时是一个数，不一样写成 203×300。 */
export function dpiText(dpi: readonly [number, number]): string {
  return dpi[0] === dpi[1] ? String(dpi[0]) : `${dpi[0]}×${dpi[1]}`;
}

/** “需要缩小到 98%”：向下取整，写出来的比例一定放得下。 */
export function shrinkPercent(fitScale: number): number {
  return Math.max(1, Math.floor(fitScale * 100 + 1e-6));
}
