/**
 * “新建套打模板”对话框里算的部分（方案 10.6、《交互设计》6.7）：四边裁掉多少和裁剪框的换算、量两点、按实际宽度、
 * 校正比例和新页面尺寸的检查。都是纯函数。长度的单位：页面和点是 pt（显示出来的页面，左上角为原点，y 向下），
 * 界面上填的、显示的是 mm。
 */
import type { OverlayBaseCut, OverlayBasePage } from '@magpdf/protocol';
import type { BoxHandle } from '../document/stampSource';
import { mmToPt, ptToMm } from '../geometry';
import type { Point } from '../geometry';
import { format, t } from '../i18n';

/** 新页面每边的范围（mm），引擎查的也是这个（10 mm 到 14400 pt）。 */
export const MIN_SIDE_MM = 10;
export const MAX_SIDE_MM = 5080;
/** 校正比例的范围：实际长度是文件里长度的几倍。 */
export const MIN_SCALE = 0.2;
export const MAX_SCALE = 5;
/** 量两点时两点至少隔这么远（文件里的长度，mm）：太近的话手抖一点就差出很多。 */
export const MIN_POINT_DISTANCE_MM = 5;
/** 裁剪框至少留这么宽、高（mm）：只是不让框拖没了，够不够大另外检查。 */
export const MIN_CROP_MM = 1;
/** 浮点误差的容差。 */
const EPSILON = 1e-6;

export interface PageSize {
  /** pt */
  readonly width: number;
  readonly height: number;
}

/** 左、上、右、下各裁掉多少（mm，一位小数）。 */
export interface CropInsets {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export type CropSide = keyof CropInsets;

export const CROP_SIDES: readonly CropSide[] = ['left', 'top', 'right', 'bottom'];

export const NO_CROP: CropInsets = { left: 0, top: 0, right: 0, bottom: 0 };

const OPPOSITE: Readonly<Record<CropSide, CropSide>> = {
  left: 'right',
  right: 'left',
  top: 'bottom',
  bottom: 'top',
};

/** 长度（mm）保留一位小数。 */
export function roundMm(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 显示用的长度：一位小数。 */
export function mmText(value: number): string {
  return value.toFixed(1);
}

/**
 * 裁剪的两面：框用的四个数，和输入框里写的字。用户在格子里打字时只有写对了、放得下的数才进 `insets`；
 * 拖框、按方向键、恢复整页时两边一起换。
 */
export interface CropState {
  readonly insets: CropInsets;
  readonly texts: Readonly<Record<CropSide, string>>;
}

export function cropState(insets: CropInsets = NO_CROP): CropState {
  return {
    insets,
    texts: {
      left: mmText(insets.left),
      top: mmText(insets.top),
      right: mmText(insets.right),
      bottom: mmText(insets.bottom),
    },
  };
}

/** 页面在这个方向上的长度（mm）：左右看宽，上下看高。 */
function sideLength(side: CropSide, page: PageSize): number {
  return ptToMm(side === 'left' || side === 'right' ? page.width : page.height);
}

/** 这一边最多能裁多少（mm）：对边裁掉的之外，至少留 {@link MIN_CROP_MM}。 */
function maxInset(side: CropSide, insets: CropInsets, page: PageSize): number {
  const room = sideLength(side, page) - insets[OPPOSITE[side]] - MIN_CROP_MM;
  return Math.max(0, Math.floor(room * 10 + EPSILON) / 10);
}

/** 格子里写的字：0 或更大的数时给出（保留一位小数），不然是 null。 */
export function parseInset(text: string): number | null {
  if (text.trim() === '') return null;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 ? roundMm(value) : null;
}

/** 在裁剪的格子里打了字。对边原来裁得太多、这一格改小之后放得下了的，那一边也跟着生效。 */
export function editCropText(
  state: CropState,
  side: CropSide,
  text: string,
  page: PageSize,
): CropState {
  const texts = { ...state.texts, [side]: text };
  let insets = state.insets;
  for (const each of [side, ...CROP_SIDES.filter((other) => other !== side)]) {
    const value = parseInset(texts[each]);
    if (value !== null && value <= maxInset(each, insets, page) + EPSILON) {
      insets = { ...insets, [each]: value };
    }
  }
  return { insets, texts };
}

/**
 * 拖裁剪框的一个手柄（或者在上面按方向键）：`dx`、`dy` 是手柄从 `start` 时的位置挪了多少（mm，向右、向下为正）。
 * 手柄对着的那几边跟着动，别的边不动；裁到至少还留 {@link MIN_CROP_MM} 就停，也不会裁到页面外面去。
 */
export function dragInsets(
  start: CropInsets,
  handle: BoxHandle,
  dx: number,
  dy: number,
  page: PageSize,
): CropInsets {
  const moved = (side: CropSide, delta: number) =>
    Math.min(maxInset(side, start, page), Math.max(0, roundMm(start[side] + delta)));
  return {
    left: handle.includes('w') ? moved('left', dx) : start.left,
    top: handle.includes('n') ? moved('top', dy) : start.top,
    right: handle.includes('e') ? moved('right', -dx) : start.right,
    bottom: handle.includes('s') ? moved('bottom', -dy) : start.bottom,
  };
}

/** 留下的那一块 `[x, y, 宽, 高]`（pt），给引擎的 `OverlayBaseCut.crop`。 */
export function cropRect(insets: CropInsets, page: PageSize): [number, number, number, number] {
  const left = mmToPt(insets.left);
  const top = mmToPt(insets.top);
  return [
    left,
    top,
    Math.max(0, page.width - left - mmToPt(insets.right)),
    Math.max(0, page.height - top - mmToPt(insets.bottom)),
  ];
}

/** 要写出来的一个原因。`missing` 是还没填、还没点（按提示的样子写），不然是填错了（按出错的样子写）。 */
export interface Problem {
  readonly text: string;
  readonly missing: boolean;
}

const missing = (text: string): Problem => ({ text, missing: true });
const wrong = (text: string): Problem => ({ text, missing: false });

/** 裁剪的格子里哪里不对；都对时为 null。 */
export function cropProblem(state: CropState, page: PageSize): Problem | null {
  for (const side of CROP_SIDES) {
    const value = parseInset(state.texts[side]);
    if (value === null) {
      const empty = state.texts[side].trim() === '';
      return empty ? missing(t.overlayDialog.cropNotNumber) : wrong(t.overlayDialog.cropNotNumber);
    }
    // 写对了但没进框：这一边裁得太多
    if (value !== state.insets[side]) {
      const across = side === 'left' || side === 'right';
      return wrong(
        format(across ? t.overlayDialog.cropTooWide : t.overlayDialog.cropTooTall, {
          size: mmText(sideLength(side, page)),
        }),
      );
    }
  }
  return null;
}

/** 点限制在页面里。 */
export function clampToPage(point: Point, page: PageSize): Point {
  return {
    x: Math.min(page.width, Math.max(0, point.x)),
    y: Math.min(page.height, Math.max(0, point.y)),
  };
}

/** 两点在文件里的距离（mm）。 */
export function distanceMm(a: Point, b: Point): number {
  return ptToMm(Math.hypot(a.x - b.x, a.y - b.y));
}

/** 离 `target` 近的那个点是第几个；一样近算第一个。 */
export function nearestPoint(points: readonly Point[], target: Point): number {
  let best = 0;
  points.forEach((point, index) => {
    const now = points[best]!;
    if (distanceMm(point, target) < distanceMm(now, target)) best = index;
  });
  return best;
}

/**
 * 在图上点了一下：不到两个点时加一个，有两个时挪离得近的那个。返回新的点和动了第几个。
 */
export function placePoint(
  points: readonly Point[],
  target: Point,
  page: PageSize,
): { readonly points: readonly Point[]; readonly index: number } {
  const point = clampToPage(target, page);
  if (points.length < 2) return { points: [...points, point], index: points.length };
  const index = nearestPoint(points, point);
  return { points: points.map((old, i) => (i === index ? point : old)), index };
}

/** 一个点按方向键挪了多少（mm，向右、向下为正），出不了页面。 */
export function movePoint(point: Point, dx: number, dy: number, page: PageSize): Point {
  return clampToPage({ x: point.x + mmToPt(dx), y: point.y + mmToPt(dy) }, page);
}

/** 用键盘放点时放在哪：裁剪框里中线上，离左边四分之一、四分之三处。 */
export function defaultPoint(index: number, insets: CropInsets, page: PageSize): Point {
  const [x, y, width, height] = cropRect(insets, page);
  return clampToPage({ x: x + width * (index === 0 ? 0.25 : 0.75), y: y + height / 2 }, page);
}

/** 尺寸怎么校正：不校正、按两点的实际距离、按单据的实际宽度。 */
export type Correction = 'none' | 'points' | 'width';

/** 打开一份底图时默认怎么校正：尺寸是猜的就要校正，让用户填实际宽度。 */
export function defaultCorrection(page: Pick<OverlayBasePage, 'sizeGuessed'>): Correction {
  return page.sizeGuessed ? 'width' : 'none';
}

export interface CutInput {
  /** 第几页（从 0 数）和它显示出来的大小（pt） */
  readonly pageIndex: number;
  readonly page: PageSize;
  readonly crop: CropState;
  /** 量两点的两个点（pt），还没点全时不到两个 */
  readonly points: readonly Point[];
  readonly correction: Correction;
  /** “实际 __ mm” */
  readonly actualText: string;
  /** “裁剪之后这张单据实际宽 __ mm” */
  readonly widthText: string;
}

export interface CutCheck {
  /** 能新建时交给引擎的取法；有要改的地方时为 null */
  readonly cut: OverlayBaseCut | null;
  /** 各处要写的原因 */
  readonly problems: {
    readonly crop: Problem | null;
    /** 尺寸校正：没填全、填错了、比例超出范围 */
    readonly correction: Problem | null;
    /** 新页面的宽、高超出范围 */
    readonly size: Problem | null;
  };
  /** 两点在文件里的距离（mm），两个点都点了才有 */
  readonly measuredMm: number | null;
  /** 校正比例；算不出来（没填全、填错了）时为 null，超出范围时照样给 */
  readonly scale: number | null;
  /** 新页面的宽、高（mm）；比例算不出来时为 null */
  readonly output: { readonly width: number; readonly height: number } | null;
}

/** 写的是大于 0 的数时给出，不然是 null。 */
function parsePositive(text: string): number | null {
  if (text.trim() === '') return null;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** 校正比例和它的问题。 */
function correctionOf(
  input: CutInput,
  cropWidth: number,
  measured: number | null,
): { readonly scale: number | null; readonly problem: Problem | null } {
  const fail = (problem: Problem) => ({ scale: null, problem });
  if (input.correction === 'none') return { scale: 1, problem: null };
  let scale: number;
  if (input.correction === 'points') {
    if (input.points.length === 0) return fail(missing(t.overlayDialog.needTwoPoints));
    if (measured === null) return fail(missing(t.overlayDialog.needSecondPoint));
    if (measured < MIN_POINT_DISTANCE_MM - EPSILON) {
      return fail(wrong(t.overlayDialog.pointsTooClose));
    }
    const actual = parsePositive(input.actualText);
    if (actual === null) {
      return input.actualText.trim() === ''
        ? fail(missing(t.overlayDialog.needActual))
        : fail(wrong(t.overlayDialog.badActual));
    }
    scale = actual / measured;
  } else {
    const width = parsePositive(input.widthText);
    if (width === null) {
      return input.widthText.trim() === ''
        ? fail(missing(t.overlayDialog.needWidth))
        : fail(wrong(t.overlayDialog.badWidth));
    }
    scale = width / cropWidth;
  }
  const percent = (scale * 100).toFixed(1);
  if (scale > MAX_SCALE + EPSILON) {
    return { scale, problem: wrong(format(t.overlayDialog.scaleTooBig, { percent })) };
  }
  if (scale < MIN_SCALE - EPSILON) {
    return { scale, problem: wrong(format(t.overlayDialog.scaleTooSmall, { percent })) };
  }
  return { scale, problem: null };
}

/** 照对话框里现在填的检查一遍。 */
export function checkCut(input: CutInput): CutCheck {
  const crop = cropRect(input.crop.insets, input.page);
  const [first, second] = input.points;
  const measuredMm = first && second ? distanceMm(first, second) : null;
  const { scale, problem } = correctionOf(input, ptToMm(crop[2]), measuredMm);
  const output =
    scale === null ? null : { width: ptToMm(crop[2]) * scale, height: ptToMm(crop[3]) * scale };
  const fits = (side: number) => side >= MIN_SIDE_MM - EPSILON && side <= MAX_SIDE_MM + EPSILON;
  const size =
    output && !(fits(output.width) && fits(output.height))
      ? wrong(
          input.correction === 'none'
            ? t.overlayDialog.sizeAfterCrop
            : t.overlayDialog.sizeAfterScale,
        )
      : null;
  const problems = { crop: cropProblem(input.crop, input.page), correction: problem, size };
  const ok = !problems.crop && !problems.correction && !problems.size && scale !== null;
  return {
    cut: ok ? { page: input.pageIndex, crop, scale } : null,
    problems,
    measuredMm,
    scale,
    output,
  };
}

/** 结果那一行：“新文档的页面：241.3 × 279.4 mm（放大到 101.2%）”；不缩放时没有括号，算不出时写“—”。 */
export function resultText(check: Pick<CutCheck, 'output' | 'scale'>): string {
  const { output, scale } = check;
  if (!output || scale === null) return t.overlayDialog.resultUnknown;
  const values = { w: mmText(output.width), h: mmText(output.height) };
  const percent = (scale * 100).toFixed(1);
  if (percent === '100.0') return format(t.overlayDialog.result, values);
  const template = scale > 1 ? t.overlayDialog.resultEnlarged : t.overlayDialog.resultReduced;
  return format(template, { ...values, percent });
}
