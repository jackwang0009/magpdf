/**
 * 吸附（《交互设计》2.2）：拖动时让选区的边、中线对到页面、参考线、别的对象、网格上，两边空隙相等时也对上。
 * 全是纯函数：开始拖时按这一页算一次能吸的东西（按位置排好序），拖的每一步只二分查找。改的是“指针走了多少”
 * （dx、dy），不是对象；算出来的结果是准的，不是差不多。
 *
 * 坐标一律是文档坐标（pt）。
 */
import { translateRect, unionRects } from '../geometry';
import type { Point, Rect } from '../geometry';
import type { HandleId } from '../tools/handles';
import { resizeRectAboutCenter, resizeRectByHandle } from '../tools/handles';
import { inScope } from './groups';
import type { GroupScope } from './groups';
import type { PageObject } from './types';

/** 屏幕上差这么多像素以内就吸过去。 */
export const SNAP_DISTANCE_PX = 6;

/** 位置、距离算作一样的误差（pt） */
const EPSILON = 1e-6;
/** 两段空隙差这么多以内算相等（pt） */
const EQUAL_GAP = 1e-3;

/** 几个候选一样近时的先后：页面、参考线、对象、（等距）、网格。 */
const RANK = { page: 0, guide: 1, object: 2, spacing: 3, grid: 4 } as const;

export type SnapAxis = 'x' | 'y';

export interface SnapAxes {
  readonly x: boolean;
  readonly y: boolean;
}

export const BOTH_AXES: SnapAxes = { x: true, y: true };
export const NO_AXES: SnapAxes = { x: false, y: false };

/**
 * 一条能吸的线：`at` 是 x（竖线）或 y（横线）；`from`、`to` 是这条线上的东西在另一个方向占的范围，画对齐线用。
 * 参考线不占范围（`from` 是正无穷、`to` 是负无穷），对齐线只画在选区旁边。
 */
export interface SnapLine {
  readonly at: number;
  readonly kind: 'page' | 'guide' | 'object';
  readonly from: number;
  readonly to: number;
}

/** 一页上能吸的东西。 */
export interface SnapTargets {
  /** 所在的页（网格从它的左上角起） */
  readonly page: Rect;
  /** 竖线、横线，按位置从小到大排好，同一个位置只有一条 */
  readonly x: readonly SnapLine[];
  readonly y: readonly SnapLine[];
  /** 等距用：对象（编组按整组算一个）的外框，分别按右边、左边、下边、上边排好 */
  readonly byRight: readonly Rect[];
  readonly byLeft: readonly Rect[];
  readonly byBottom: readonly Rect[];
  readonly byTop: readonly Rect[];
}

export interface SnapSources {
  readonly page: Rect;
  /** 吸不吸页面的四边和中线 */
  readonly pageEdges: boolean;
  /** 别的对象的外框（编组合成一个）；不吸对象时给空的 */
  readonly objects: readonly Rect[];
  /** 参考线在文档坐标里的位置：`x` 是竖线，`y` 是横线 */
  readonly guides: { readonly x: readonly number[]; readonly y: readonly number[] };
}

/** 每一步的设置：阈值随缩放变，网格只在画得出来时能吸。 */
export interface SnapOptions {
  /** 阈值（pt） */
  readonly threshold: number;
  /** 能吸的网格步长（pt）；不吸网格时没有 */
  readonly gridStep?: number;
}

/** 工具要用的吸附：开始拖时问它要这一页能吸的东西。 */
export interface SnapContext extends SnapOptions {
  /** 第 `page` 页上能吸的东西；`exclude` 是正在拖的对象 */
  targets(page: number, exclude: readonly string[]): SnapTargets;
}

/** 对齐线：`axis` 是 `x` 时是 x = `at` 上从 y = `from` 到 `to` 的竖线段。 */
export interface SnapGuideLine {
  readonly axis: SnapAxis;
  readonly at: number;
  readonly from: number;
  readonly to: number;
}

/** 一段相等的空隙：`axis` 是 `x` 时从 x = `from` 到 `to`，画在高度 `cross` 上。 */
export interface SnapGap {
  readonly axis: SnapAxis;
  readonly from: number;
  readonly to: number;
  readonly cross: number;
}

export interface SnapFeedback {
  readonly lines: readonly SnapGuideLine[];
  readonly gaps: readonly SnapGap[];
}

export const NO_FEEDBACK: SnapFeedback = { lines: [], gaps: [] };

// ---- 能吸的东西 ----

/**
 * 一页上给别的对象吸的外框（页面坐标）：`exclude`（正在拖的）不算；看不见、点不到的不算（不可见文字、铺满页面的
 * 白底，见 `PageObject.pickable`）。编组按整组算一个外框；组里有正在拖的就往里一层看（组的外框会跟着拖动走）。
 * 进到组里时（`scope`）按这一层里的单位算。
 */
export function snapObjectBoxes(
  objects: readonly PageObject[],
  page: number,
  exclude: ReadonlySet<string>,
  scope?: GroupScope,
): Rect[] {
  const touched = new Set<string>();
  for (const object of objects) {
    if (!exclude.has(object.id)) continue;
    for (const group of object.groups ?? []) touched.add(group.id);
  }
  const out: Rect[] = [];
  const units = new Map<string, Rect[]>();
  for (const object of objects) {
    if (exclude.has(object.id)) continue;
    const depth = scope && inScope(object, page, scope) ? scope.ids.length : 0;
    const group = object.groups?.slice(depth).find((each) => !touched.has(each.id));
    if (group) {
      const boxes = units.get(group.id);
      if (boxes) boxes.push(object.bbox);
      else units.set(group.id, [object.bbox]);
    } else if (object.pickable !== false) {
      out.push(object.bbox);
    }
  }
  for (const boxes of units.values()) out.push(unionRects(boxes)!);
  return out;
}

export function buildSnapTargets(sources: SnapSources): SnapTargets {
  const { page, objects, guides } = sources;
  const x: SnapLine[] = [];
  const y: SnapLine[] = [];
  const add = (box: Rect, kind: 'page' | 'object') => {
    const right = box.x + box.width;
    const bottom = box.y + box.height;
    for (const at of [box.x, box.x + box.width / 2, right]) {
      x.push({ at, kind, from: box.y, to: bottom });
    }
    for (const at of [box.y, box.y + box.height / 2, bottom]) {
      y.push({ at, kind, from: box.x, to: right });
    }
  };
  if (sources.pageEdges) add(page, 'page');
  for (const box of objects) add(box, 'object');
  for (const at of guides.x) x.push({ at, kind: 'guide', from: Infinity, to: -Infinity });
  for (const at of guides.y) y.push({ at, kind: 'guide', from: Infinity, to: -Infinity });
  const sorted = (key: (r: Rect) => number) => [...objects].sort((a, b) => key(a) - key(b));
  return {
    page,
    x: mergeLines(x),
    y: mergeLines(y),
    byRight: sorted((r) => r.x + r.width),
    byLeft: sorted((r) => r.x),
    byBottom: sorted((r) => r.y + r.height),
    byTop: sorted((r) => r.y),
  };
}

/** 排序，同一个位置的合成一条：种类取优先的那个（位置也用它的），范围取并集。 */
function mergeLines(lines: SnapLine[]): SnapLine[] {
  lines.sort((a, b) => a.at - b.at || RANK[a.kind] - RANK[b.kind]);
  const out: SnapLine[] = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    if (!last || line.at - last.at > EPSILON) {
      out.push(line);
      continue;
    }
    const first = RANK[line.kind] < RANK[last.kind] ? line : last;
    out[out.length - 1] = {
      at: first.at,
      kind: first.kind,
      from: Math.min(last.from, line.from),
      to: Math.max(last.to, line.to),
    };
  }
  return out;
}

// ---- 找最近的 ----

/** 一个能吸的地方：挪 `delta` 就对上。 */
interface Match {
  readonly at: number;
  readonly delta: number;
  readonly rank: number;
}

function better(a: Match, b: Match | null): boolean {
  if (!b) return true;
  const da = Math.abs(a.delta);
  const db = Math.abs(b.delta);
  if (da < db - EPSILON) return true;
  if (da > db + EPSILON) return false;
  return a.rank < b.rank;
}

/** 第一个满足 `key(item) >= value` 的下标（`items` 按 `key` 从小到大）。 */
function lowerBound<T>(items: readonly T[], value: number, key: (item: T) => number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (key(items[mid]!) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const lineAt = (line: SnapLine) => line.at;

/** 位置 `v` 在阈值以内最该吸到哪：排好序的线里只看两边最近的两条，网格直接算。 */
function nearest(
  targets: SnapTargets,
  axis: SnapAxis,
  v: number,
  { threshold, gridStep }: SnapOptions,
): Match | null {
  const lines = targets[axis];
  let best: Match | null = null;
  const consider = (at: number, rank: number) => {
    const match = { at, delta: at - v, rank };
    if (Math.abs(match.delta) <= threshold + EPSILON && better(match, best)) best = match;
  };
  const i = lowerBound(lines, v, lineAt);
  const after = lines[i];
  const before = lines[i - 1];
  if (before) consider(before.at, RANK[before.kind]);
  if (after) consider(after.at, RANK[after.kind]);
  if (gridStep !== undefined && gridStep > 0) {
    const origin = axis === 'x' ? targets.page.x : targets.page.y;
    const size = axis === 'x' ? targets.page.width : targets.page.height;
    const at = origin + Math.round((v - origin) / gridStep) * gridStep;
    if (at >= origin - EPSILON && at <= origin + size + EPSILON) consider(at, RANK.grid);
  }
  return best;
}

/** 位置正好在 `v` 上的那条线（网格不算）。 */
function exactLine(lines: readonly SnapLine[], v: number): SnapLine | undefined {
  const line = lines[lowerBound(lines, v - EPSILON, lineAt)];
  return line && line.at - v <= EPSILON ? line : undefined;
}

// ---- 等距 ----

interface Span {
  readonly start: number;
  readonly end: number;
}

const spanOf = (r: Rect, axis: SnapAxis): Span =>
  axis === 'x' ? { start: r.x, end: r.x + r.width } : { start: r.y, end: r.y + r.height };

const crossOf = (r: Rect, axis: SnapAxis): Span => spanOf(r, axis === 'x' ? 'y' : 'x');

/** 同一行（列）里，`rect` 两边最近的对象：中心左边的里右边最靠右的那个，右边同理。 */
function neighbors(
  targets: SnapTargets,
  rect: Rect,
  axis: SnapAxis,
): { readonly before: Rect; readonly after: Rect } | null {
  const own = spanOf(rect, axis);
  const center = (own.start + own.end) / 2;
  const cross = crossOf(rect, axis);
  const inRow = (r: Rect) => {
    const other = crossOf(r, axis);
    return other.start < cross.end - EPSILON && cross.start < other.end - EPSILON;
  };
  const ends = axis === 'x' ? targets.byRight : targets.byBottom;
  const starts = axis === 'x' ? targets.byLeft : targets.byTop;
  let before: Rect | undefined;
  for (let i = lowerBound(ends, center + EPSILON, (r) => spanOf(r, axis).end) - 1; i >= 0; i--) {
    if (inRow(ends[i]!)) {
      before = ends[i];
      break;
    }
  }
  if (!before) return null;
  const from = lowerBound(starts, center - EPSILON, (r) => spanOf(r, axis).start);
  for (let i = from; i < starts.length; i++) {
    if (inRow(starts[i]!)) return { before, after: starts[i]! };
  }
  return null;
}

/** 挪到两边空隙相等要挪多少。 */
function spacing(
  targets: SnapTargets,
  rect: Rect,
  axis: SnapAxis,
  threshold: number,
): Match | null {
  const found = neighbors(targets, rect, axis);
  if (!found) return null;
  const own = spanOf(rect, axis);
  const left = spanOf(found.before, axis).end;
  const right = spanOf(found.after, axis).start;
  const gap = (right - left - (own.end - own.start)) / 2;
  if (gap < -EPSILON) return null;
  const delta = left + gap - own.start;
  return Math.abs(delta) <= threshold + EPSILON
    ? { at: left + gap, delta, rank: RANK.spacing }
    : null;
}

// ---- 移动、缩放、画框 ----

/**
 * 挪一个框：左、中、右（上、中、下）哪个离能吸的最近就按哪个，两个方向分开算。返回修正过的 dx、dy。
 * `axes` 是能吸的方向（Shift 限定了方向的只给那一个）。
 */
export function snapMove(
  targets: SnapTargets,
  rect: Rect,
  dx: number,
  dy: number,
  options: SnapOptions,
  axes: SnapAxes = BOTH_AXES,
): Point {
  const moved = translateRect(rect, dx, dy);
  const correction = (axis: SnapAxis) => {
    if (!axes[axis]) return 0;
    const { start, end } = spanOf(moved, axis);
    let best: Match | null = null;
    for (const v of [start, (start + end) / 2, end]) {
      const match = nearest(targets, axis, v, options);
      if (match && better(match, best)) best = match;
    }
    const equal = spacing(targets, moved, axis, options.threshold);
    if (equal && better(equal, best)) best = equal;
    return best?.delta ?? 0;
  };
  return { x: dx + correction('x'), y: dy + correction('y') };
}

/** 控制点拖着哪几条边。 */
export function draggedEdges(handle: HandleId): SnapAxes {
  return {
    x: handle.includes('w') || handle.includes('e'),
    y: handle.includes('n') || handle.includes('s'),
  };
}

export interface ResizeMode {
  /** 等比（只对角上的控制点起作用，和缩放本身一样） */
  readonly keepRatio: boolean;
  /** 以中心为准（Alt） */
  readonly aboutCenter: boolean;
}

/**
 * 拖控制点缩放：只吸正在拖的那条边（角上的两条各对各的）。等比缩放时吸住近的那一条，另一条按比例算，不再另外吸。
 * 返回修正过的 dx、dy，交给原来的缩放算法。
 */
export function snapResize(
  targets: SnapTargets,
  bbox: Rect,
  handle: HandleId,
  dx: number,
  dy: number,
  mode: ResizeMode,
  options: SnapOptions,
): Point {
  const moving = draggedEdges(handle);
  const edgeX = handle.includes('w') ? bbox.x : bbox.x + bbox.width;
  const edgeY = handle.includes('n') ? bbox.y : bbox.y + bbox.height;
  if (mode.keepRatio && handle.length === 2 && bbox.width > 0 && bbox.height > 0) {
    const resize = mode.aboutCenter ? resizeRectAboutCenter : resizeRectByHandle;
    const raw = resize(bbox, handle, dx, dy, true);
    const rawX = handle.includes('w') ? raw.x : raw.x + raw.width;
    const rawY = handle.includes('n') ? raw.y : raw.y + raw.height;
    const sx = nearest(targets, 'x', rawX, options);
    const sy = nearest(targets, 'y', rawY, options);
    const useX = sx !== null && better(sx, sy);
    const pick = useX ? sx : sy;
    if (!pick) return { x: dx, y: dy };
    // 固定不动的那一点：对角，或者中心
    const anchorX = mode.aboutCenter
      ? bbox.x + bbox.width / 2
      : handle.includes('w')
        ? bbox.x + bbox.width
        : bbox.x;
    const anchorY = mode.aboutCenter
      ? bbox.y + bbox.height / 2
      : handle.includes('n')
        ? bbox.y + bbox.height
        : bbox.y;
    const factor = useX
      ? (pick.at - anchorX) / (edgeX - anchorX)
      : (pick.at - anchorY) / (edgeY - anchorY);
    if (!(factor > 0)) return { x: dx, y: dy };
    return { x: (factor - 1) * (edgeX - anchorX), y: (factor - 1) * (edgeY - anchorY) };
  }
  const sx = moving.x ? nearest(targets, 'x', edgeX + dx, options) : null;
  const sy = moving.y ? nearest(targets, 'y', edgeY + dy, options) : null;
  return { x: dx + (sx?.delta ?? 0), y: dy + (sy?.delta ?? 0) };
}

/**
 * 一个点在两个方向上各自最近的能吸位置里，挑更近（一样近时更优先）的那一个方向；都没有是 null。等比缩放时只吸这
 * 一个方向。
 */
export function snapEither(
  targets: SnapTargets,
  point: Point,
  axes: SnapAxes,
  options: SnapOptions,
): { readonly axis: SnapAxis; readonly at: number } | null {
  const x = axes.x ? nearest(targets, 'x', point.x, options) : null;
  const y = axes.y ? nearest(targets, 'y', point.y, options) : null;
  if (x && better(x, y)) return { axis: 'x', at: x.at };
  return y ? { axis: 'y', at: y.at } : null;
}

/** 画框（形状、文字框、裁剪框）、拖参考线时的一个点：两个方向分开吸。 */
export function snapPoint(
  targets: SnapTargets,
  point: Point,
  options: SnapOptions,
  axes: SnapAxes = BOTH_AXES,
): Point {
  const x = axes.x ? (nearest(targets, 'x', point.x, options)?.at ?? point.x) : point.x;
  const y = axes.y ? (nearest(targets, 'y', point.y, options)?.at ?? point.y) : point.y;
  return { x, y };
}

/**
 * 画正方形、圆（按着 Shift）：拖到的角两条边里吸近的那一条，另一条照着同样的边长算。`start` 是按下的点（从中心画
 * 时是中心），返回修正过的指针位置。
 */
export function snapSquare(
  targets: SnapTargets,
  start: Point,
  pointer: Point,
  options: SnapOptions,
): Point {
  const sx = pointer.x < start.x ? -1 : 1;
  const sy = pointer.y < start.y ? -1 : 1;
  const side = Math.max(Math.abs(pointer.x - start.x), Math.abs(pointer.y - start.y));
  const x = nearest(targets, 'x', start.x + sx * side, options);
  const y = nearest(targets, 'y', start.y + sy * side, options);
  const useX = x !== null && better(x, y);
  const pick = useX ? x : y;
  if (!pick) return pointer;
  const snapped = useX ? (pick.at - start.x) * sx : (pick.at - start.y) * sy;
  if (!(snapped > 0)) return pointer;
  return { x: start.x + sx * snapped, y: start.y + sy * snapped };
}

// ---- 吸住了画什么 ----

/**
 * `rect` 里这些位置（`xs` 竖线、`ys` 横线）正好对上的东西：每个位置一条对齐线，从对上的东西画到 `rect`。
 * 对上网格不画（网格本身看得见）。
 */
export function alignmentLines(
  targets: SnapTargets,
  rect: Rect,
  xs: readonly number[],
  ys: readonly number[],
): SnapGuideLine[] {
  const out: SnapGuideLine[] = [];
  const add = (axis: SnapAxis, values: readonly number[]) => {
    const own = crossOf(rect, axis);
    const done = new Set<number>();
    for (const v of values) {
      const line = exactLine(targets[axis], v);
      if (!line || done.has(line.at)) continue;
      done.add(line.at);
      out.push({
        axis,
        at: line.at,
        from: Math.min(line.from, own.start),
        to: Math.max(line.to, own.end),
      });
    }
  };
  add('x', xs);
  add('y', ys);
  return out;
}

/** 两边空隙正好相等的方向：两段空隙。 */
function equalGaps(targets: SnapTargets, rect: Rect, axis: SnapAxis): SnapGap[] {
  const found = neighbors(targets, rect, axis);
  if (!found) return [];
  const own = spanOf(rect, axis);
  const before = spanOf(found.before, axis).end;
  const after = spanOf(found.after, axis).start;
  const left = own.start - before;
  const right = after - own.end;
  if (left <= EQUAL_GAP || Math.abs(left - right) > EQUAL_GAP) return [];
  const cross = crossOf(rect, axis);
  const middle = (other: Rect) => {
    const span = crossOf(other, axis);
    return (Math.max(cross.start, span.start) + Math.min(cross.end, span.end)) / 2;
  };
  return [
    { axis, from: before, to: own.start, cross: middle(found.before) },
    { axis, from: own.end, to: after, cross: middle(found.after) },
  ];
}

/** 挪完的框该画什么：左中右、上中下对上的线，两边相等的空隙。 */
export function moveFeedback(targets: SnapTargets, rect: Rect): SnapFeedback {
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  return {
    lines: alignmentLines(
      targets,
      rect,
      [rect.x, rect.x + rect.width / 2, right],
      [rect.y, rect.y + rect.height / 2, bottom],
    ),
    gaps: [...equalGaps(targets, rect, 'x'), ...equalGaps(targets, rect, 'y')],
  };
}

/** 缩放完的框该画什么：拖着的边对上的线。 */
export function resizeFeedback(targets: SnapTargets, rect: Rect, handle: HandleId): SnapFeedback {
  const moving = draggedEdges(handle);
  const x = handle.includes('w') ? rect.x : rect.x + rect.width;
  const y = handle.includes('n') ? rect.y : rect.y + rect.height;
  return {
    lines: alignmentLines(targets, rect, moving.x ? [x] : [], moving.y ? [y] : []),
    gaps: [],
  };
}
