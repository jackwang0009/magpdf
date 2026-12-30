/**
 * 拼版对话框里填的东西（《交互设计》6.18）：纸张、行列、页边距、间距、每页怎么放、排多少，自带的预设，以及换成交给
 * 引擎的版面（长度换成 pt）。对话框里的长度是 mm，从 1 数的起始格换成引擎的从 0 数。
 */
import type { ImposeLayout, ImposeOrder, ImposeScale } from '@magpdf/protocol';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { mmLabel } from './imposeLayout';

export type ImposePaper = 'a4' | 'a5' | 'a3' | 'letter' | 'custom';

/** 对话框里列出的纸张，自定义在最后。 */
export const IMPOSE_PAPERS: readonly ImposePaper[] = ['a4', 'a5', 'a3', 'letter', 'custom'];

/** 纸纵向时的宽、高（mm）。 */
export const PAPER_MM: Readonly<Record<Exclude<ImposePaper, 'custom'>, readonly [number, number]>> =
  {
    a4: [210, 297],
    a5: [148, 210],
    a3: [297, 420],
    letter: [215.9, 279.4],
  };

/** 排多少：按顺序排一遍、每页重复几份、每页铺满一张纸。 */
export type ImposeMode = 'once' | 'copies' | 'fill';

export interface ImposeFields {
  readonly paper: ImposePaper;
  /** 自定义纸张的宽、高（mm），已经按方向；别的纸张不看 */
  readonly width: string;
  readonly height: string;
  readonly landscape: boolean;
  readonly cols: string;
  readonly rows: string;
  /** 页边距（mm） */
  readonly top: string;
  readonly right: string;
  readonly bottom: string;
  readonly left: string;
  /** 列和列、行和行之间的间距（mm） */
  readonly gapX: string;
  readonly gapY: string;
  readonly scale: ImposeScale;
  /** 页面和格子一横一竖时转 90° */
  readonly rotate: boolean;
  readonly mode: ImposeMode;
  /** 每页几份（`mode` 是 copies 时才用） */
  readonly copies: string;
  /** 第一张纸从第几格开始，从 1 数（铺满时不用） */
  readonly start: string;
  readonly order: ImposeOrder;
  /** 画出格子的边框 */
  readonly borders: boolean;
  /** 批注和表单域里填的内容画进页面 */
  readonly annotations: boolean;
}

export const DEFAULT_IMPOSE_FIELDS: ImposeFields = {
  paper: 'a4',
  width: '210',
  height: '297',
  landscape: false,
  cols: '2',
  rows: '2',
  top: '0',
  right: '0',
  bottom: '0',
  left: '0',
  gapX: '0',
  gapY: '0',
  scale: 'actual',
  rotate: true,
  mode: 'once',
  copies: '2',
  start: '1',
  order: 'across',
  borders: false,
  annotations: true,
};

/** 预设记的是版面的尺寸（长度 mm），怎么放、排多少不在里面。 */
export interface ImposeGeometry {
  readonly paper: ImposePaper;
  /** 纸的宽、高，已经按方向 */
  readonly width: number;
  readonly height: number;
  readonly landscape: boolean;
  readonly cols: number;
  readonly rows: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
  readonly gapX: number;
  readonly gapY: number;
}

/** 自带的预设（按 A4 等分），列 × 行。页边距、间距都是 0。 */
const A4_DIVISIONS: readonly (readonly [number, number])[] = [
  [2, 2],
  [2, 4],
  [3, 7],
  [3, 8],
  [4, 10],
];

export interface BuiltinPreset {
  readonly id: string;
  /** 名字里写出每格多大 */
  readonly name: string;
  readonly geometry: ImposeGeometry;
}

export const BUILTIN_PRESETS: readonly BuiltinPreset[] = A4_DIVISIONS.map(([cols, rows]) => {
  const [width, height] = PAPER_MM.a4;
  return {
    id: `a4-${cols}x${rows}`,
    name: format(t.impose.builtinPreset, {
      cols,
      rows,
      w: mmLabel(mmToPt(width / cols)),
      h: mmLabel(mmToPt(height / rows)),
    }),
    geometry: {
      paper: 'a4',
      width,
      height,
      landscape: false,
      cols,
      rows,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      gapX: 0,
      gapY: 0,
    },
  };
});

/** 输入框里的数；空着、不是数的是 NaN。 */
export function decimalOf(text: string): number {
  const trimmed = text.trim();
  if (trimmed === '') return NaN;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : NaN;
}

/** 输入框里的整数（不带正负号、小数点）；别的是 NaN。 */
export function wholeOf(text: string): number {
  return /^\s*\d+\s*$/.test(text) ? Number(text) : NaN;
}

/** 纸的宽、高（mm），按方向；自定义的框里不是数时是 NaN。 */
export function sheetOf(fields: ImposeFields): readonly [number, number] {
  if (fields.paper === 'custom') return [decimalOf(fields.width), decimalOf(fields.height)];
  const [short, long] = PAPER_MM[fields.paper];
  return fields.landscape ? [long, short] : [short, long];
}

/** 交给引擎的版面（长度 pt）。填得不对的数是 NaN，检查时按那一项的问题说。 */
export function layoutOf(fields: ImposeFields): ImposeLayout {
  const [width, height] = sheetOf(fields);
  const fill = fields.mode === 'fill';
  const length = (text: string) => mmToPt(decimalOf(text));
  return {
    sheet: [mmToPt(width), mmToPt(height)],
    cols: wholeOf(fields.cols),
    rows: wholeOf(fields.rows),
    margins: {
      top: length(fields.top),
      right: length(fields.right),
      bottom: length(fields.bottom),
      left: length(fields.left),
    },
    gaps: [length(fields.gapX), length(fields.gapY)],
    scale: fields.scale,
    rotate: fields.rotate,
    copies: fields.mode === 'copies' ? wholeOf(fields.copies) : 1,
    fill,
    start: fill ? 0 : wholeOf(fields.start) - 1,
    order: fields.order,
    borders: fields.borders,
    annotations: fields.annotations,
  };
}

/** 换一种纸。换到自定义时宽、高先填上现在这张纸的。 */
export function choosePaper(fields: ImposeFields, paper: ImposePaper): ImposeFields {
  if (paper !== 'custom') return { ...fields, paper };
  const [width, height] = sheetOf(fields);
  return {
    ...fields,
    paper,
    ...(Number.isNaN(width) || Number.isNaN(height)
      ? {}
      : { width: String(width), height: String(height) }),
  };
}

/** 点“纵向”“横向”：自定义的宽、高跟着对调。 */
export function chooseOrientation(fields: ImposeFields, landscape: boolean): ImposeFields {
  if (landscape === fields.landscape) return fields;
  if (fields.paper !== 'custom') return { ...fields, landscape };
  return { ...fields, landscape, width: fields.height, height: fields.width };
}

/** 改自定义纸张的宽或高：方向跟着变（宽大于高是横向，一样大、还没填成数时不变）。 */
export function editPaperSide(
  fields: ImposeFields,
  side: 'width' | 'height',
  text: string,
): ImposeFields {
  const next = { ...fields, [side]: text };
  const width = decimalOf(next.width);
  const height = decimalOf(next.height);
  if (Number.isNaN(width) || Number.isNaN(height) || width === height) return next;
  return { ...next, landscape: width > height };
}

/** 现在填的版面尺寸；有一项填得不对时是 null。 */
export function geometryOf(fields: ImposeFields): ImposeGeometry | null {
  const [width, height] = sheetOf(fields);
  const geometry: ImposeGeometry = {
    paper: fields.paper,
    width,
    height,
    landscape: fields.landscape,
    cols: wholeOf(fields.cols),
    rows: wholeOf(fields.rows),
    top: decimalOf(fields.top),
    right: decimalOf(fields.right),
    bottom: decimalOf(fields.bottom),
    left: decimalOf(fields.left),
    gapX: decimalOf(fields.gapX),
    gapY: decimalOf(fields.gapY),
  };
  return Object.values(geometry).some((value) => Number.isNaN(value)) ? null : geometry;
}

/** 预设填进对话框：版面尺寸换掉，怎么放、排多少不动。 */
export function applyGeometry(fields: ImposeFields, geometry: ImposeGeometry): ImposeFields {
  return {
    ...fields,
    paper: geometry.paper,
    width: String(geometry.width),
    height: String(geometry.height),
    landscape: geometry.landscape,
    cols: String(geometry.cols),
    rows: String(geometry.rows),
    top: String(geometry.top),
    right: String(geometry.right),
    bottom: String(geometry.bottom),
    left: String(geometry.left),
    gapX: String(geometry.gapX),
    gapY: String(geometry.gapY),
  };
}

/** 现在填的是不是还是这个版面（纸按实际的宽高比，数按值比，"0"、"0.0" 一样）。 */
export function sameGeometry(fields: ImposeFields, geometry: ImposeGeometry): boolean {
  const now = geometryOf(fields);
  if (!now) return false;
  const [width, height] = sheetOf(applyGeometry(fields, geometry));
  const keys = ['cols', 'rows', 'top', 'right', 'bottom', 'left', 'gapX', 'gapY'] as const;
  return (
    Math.abs(now.width - width) < 0.001 &&
    Math.abs(now.height - height) < 0.001 &&
    keys.every((key) => Math.abs(now[key] - geometry[key]) < 0.001)
  );
}
