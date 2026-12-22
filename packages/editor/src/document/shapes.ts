import { LINE_WIDTH_MAX_PT, LINE_WIDTH_MIN_PT } from '@magpdf/protocol';
import type { LineDash, ShapeKind } from '@magpdf/protocol';
import { clamp, distance, mmToPt } from '../geometry';
import type { Point, Rect, Size } from '../geometry';
import { normalizeHex } from './componentParams';
import type { ShapeRequest } from './documentEditor';

/** 形状工具画的几种形状，也是按 Shift+U 切换的先后。 */
export const SHAPE_KINDS: readonly ShapeKind[] = ['rect', 'roundRect', 'ellipse', 'line'];

/** 能写的线型。`custom` 是文件里别的虚线，只会读到。 */
export type PlainDash = Exclude<LineDash, 'custom'>;

export const PLAIN_DASHES: readonly PlainDash[] = ['solid', 'dashed', 'dotted'];

/** 形状工具下一次画出来的样子：在选项栏里改，记住上次用的。 */
export interface ShapeSettings {
  readonly shape: ShapeKind;
  /** 填充色 `#rrggbb`。选了“无”时也记着，取消“无”时换回来 */
  readonly fillColor: string;
  readonly fillNone: boolean;
  readonly strokeColor: string;
  readonly strokeNone: boolean;
  /** 线宽（pt） */
  readonly lineWidth: number;
  readonly dash: PlainDash;
  /** 圆角半径（pt），只有圆角矩形用 */
  readonly radius: number;
}

export const DEFAULT_SHAPE_SETTINGS: ShapeSettings = {
  shape: 'rect',
  fillColor: '#ffffff',
  fillNone: true,
  strokeColor: '#000000',
  strokeNone: false,
  lineWidth: 1,
  dash: 'solid',
  radius: mmToPt(3),
};

/** 圆角半径最大能写多少（mm）。比短边一半还大的，画的时候按一半算。 */
export const SHAPE_RADIUS_MAX_MM = 1000;

/**
 * 把 `patch` 里写得对的项换进 `base`：不认识的形状、线型，写错的颜色，超出范围的线宽、半径不收。什么也没变时
 * 返回 `base` 本身。`patch` 里的值来路不明（本地存储里读出来的）也行。
 */
export function mergeShapeSettings(
  base: ShapeSettings,
  patch: { readonly [K in keyof ShapeSettings]?: unknown },
): ShapeSettings {
  const next = { ...base };
  const { shape, fillColor, fillNone, strokeColor, strokeNone, lineWidth, dash, radius } = patch;
  const kind = SHAPE_KINDS.find((k) => k === shape);
  if (kind) next.shape = kind;
  const fill = typeof fillColor === 'string' ? normalizeHex(fillColor) : null;
  if (fill) next.fillColor = fill;
  if (typeof fillNone === 'boolean') next.fillNone = fillNone;
  const stroke = typeof strokeColor === 'string' ? normalizeHex(strokeColor) : null;
  if (stroke) next.strokeColor = stroke;
  if (typeof strokeNone === 'boolean') next.strokeNone = strokeNone;
  if (within(lineWidth, LINE_WIDTH_MIN_PT, LINE_WIDTH_MAX_PT)) next.lineWidth = lineWidth;
  const plain = PLAIN_DASHES.find((d) => d === dash);
  if (plain) next.dash = plain;
  if (within(radius, 0, mmToPt(SHAPE_RADIUS_MAX_MM))) next.radius = radius;
  const keys = Object.keys(next) as (keyof ShapeSettings)[];
  return keys.every((key) => next[key] === base[key]) ? base : next;
}

function within(value: unknown, min: number, max: number): value is number {
  // 线宽经过 pt ↔ 界面的换算，边界上差一点点也算在里面
  return typeof value === 'number' && value >= min - 1e-9 && value <= max + 1e-9;
}

/** 按形状设置画一个形状：发给修改入口的内容。`from`、`to` 是页面坐标。 */
export function shapeRequest(settings: ShapeSettings, from: Point, to: Point): ShapeRequest {
  const { fill, stroke } = shapePaint(settings);
  return {
    shape: settings.shape,
    from,
    to,
    fill,
    stroke,
    lineWidth: settings.lineWidth,
    dash: settings.dash,
    ...(settings.shape === 'roundRect' ? { radius: settings.radius } : {}),
  };
}

/** 圆角矩形的半径比短边的一半大时按一半算（和引擎一样）。 */
export function cornerRadius(radius: number, width: number, height: number): number {
  return Math.max(0, Math.min(radius, Math.abs(width) / 2, Math.abs(height) / 2));
}

/** Shift+U：换到下一种形状。 */
export function nextShape(kind: ShapeKind): ShapeKind {
  return SHAPE_KINDS[(SHAPE_KINDS.indexOf(kind) + 1) % SHAPE_KINDS.length]!;
}

/** 按现在的设置画出来用什么颜色（null 是不画）。直线只有描边；别的填充、描边至少有一样。 */
export function shapePaint(settings: ShapeSettings): {
  readonly fill: string | null;
  readonly stroke: string | null;
} {
  if (settings.shape === 'line') return { fill: null, stroke: settings.strokeColor };
  const fill = settings.fillNone ? null : settings.fillColor;
  const stroke = settings.strokeNone && fill !== null ? null : settings.strokeColor;
  return { fill, stroke };
}

/** 虚线的实、空长度（和线宽一个单位）：虚线是线宽的 4 倍实、2 倍空；点线是圆点（长 0 的线段加圆头），隔线宽的 2 倍一个。 */
export function dashPattern(dash: PlainDash, width: number): readonly number[] {
  if (dash === 'dashed') return [4 * width, 2 * width];
  if (dash === 'dotted') return [0, 2 * width];
  return [];
}

/** 一个形状的两个点：直线是两头，别的是外框的两个对角。 */
export interface ShapeGeometry {
  readonly from: Point;
  readonly to: Point;
}

export interface DragModifiers {
  /** 画正方形、圆；直线取水平、竖直、45° */
  readonly shift: boolean;
  /** 按下的地方是中心，往两边画 */
  readonly alt: boolean;
}

/**
 * 按下在 `start`、指针在 `pointer` 时画出来的两个点。结果不出 `page`（`start` 已经在页里）：拖出页面时贴着页边；
 * 从中心画时两头都要在页里；按着 Shift 的话两边一起收短，形状（正方形、45°）不变。
 */
export function dragGeometry(
  kind: ShapeKind,
  start: Point,
  pointer: Point,
  { shift, alt }: DragModifiers,
  page: Rect,
): ShapeGeometry {
  const left = start.x - page.x;
  const right = page.x + page.width - start.x;
  const up = start.y - page.y;
  const down = page.y + page.height - start.y;
  /** 往这个方向（正、负）最多能走多远 */
  const limitX = (sign: number) => (alt ? Math.min(left, right) : sign < 0 ? left : right);
  const limitY = (sign: number) => (alt ? Math.min(up, down) : sign < 0 ? up : down);

  let dx = pointer.x - start.x;
  let dy = pointer.y - start.y;
  if (kind === 'line' && shift) {
    const step = Math.PI / 4;
    const angle = Math.round(Math.atan2(dy, dx) / step) * step;
    // cos、sin 里的浮点误差（如 cos 90°）收成 0，水平、竖直的线才是严格的水平、竖直
    const unit = (value: number) => (Math.abs(value) < 1e-9 ? 0 : value);
    const ux = unit(Math.cos(angle));
    const uy = unit(Math.sin(angle));
    let length = dx * ux + dy * uy;
    if (ux !== 0) length = Math.min(length, limitX(ux) / Math.abs(ux));
    if (uy !== 0) length = Math.min(length, limitY(uy) / Math.abs(uy));
    dx = ux * length;
    dy = uy * length;
  } else if (shift) {
    const sx = dx < 0 ? -1 : 1;
    const sy = dy < 0 ? -1 : 1;
    const side = Math.min(Math.max(Math.abs(dx), Math.abs(dy)), limitX(sx), limitY(sy));
    dx = sx * side;
    dy = sy * side;
  } else {
    dx = clamp(dx, -limitX(-1), limitX(1));
    dy = clamp(dy, -limitY(-1), limitY(1));
  }
  return {
    from: alt ? { x: start.x - dx, y: start.y - dy } : start,
    to: { x: start.x + dx, y: start.y + dy },
  };
}

/** 比这还小（屏幕像素）的不算：手滑点了一下，不该画出东西。 */
export const MIN_SHAPE_PX = 3;

/** 拖出来的够不够大：`a`、`b` 是屏幕坐标。直线看长度，别的看宽和高。 */
export function tooSmallShape(kind: ShapeKind, a: Point, b: Point): boolean {
  if (kind === 'line') return distance(a, b) < MIN_SHAPE_PX;
  return Math.abs(a.x - b.x) < MIN_SHAPE_PX || Math.abs(a.y - b.y) < MIN_SHAPE_PX;
}

/** 从组件面板拖到页面上时的默认尺寸（pt）：矩形 30×20 mm，直线 30 mm。 */
export const DEFAULT_SHAPE_SIZE: Size = { width: mmToPt(30), height: mmToPt(20) };

/**
 * 默认尺寸的形状放在页面上：左上角（直线是左端）在 `at`，放不下时往左、往上挪到页里（页面比默认尺寸还小时
 * 缩到页面那么大）。
 */
export function defaultShapeGeometry(kind: ShapeKind, at: Point, page: Size): ShapeGeometry {
  const width = Math.min(DEFAULT_SHAPE_SIZE.width, page.width);
  const height = kind === 'line' ? 0 : Math.min(DEFAULT_SHAPE_SIZE.height, page.height);
  const from = {
    x: clamp(at.x, 0, page.width - width),
    y: clamp(at.y, 0, page.height - height),
  };
  return { from, to: { x: from.x + width, y: from.y + height } };
}
