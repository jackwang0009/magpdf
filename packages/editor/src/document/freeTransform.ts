/**
 * 自由变换（《交互设计》2.2）的几何：斜着的框、按控制点缩放和斜切、旋转、翻过去、参考点、选项栏里的几个数。
 * 全是纯函数，画布和选项栏共用。
 *
 * 变换是文档坐标（各页从上到下排开的坐标系，y 向下）里的一个累计矩阵，作用在进入时的框 `start` 上：框现在的样子
 * 是 `start` 的四个角经过这个矩阵。参考点记在 `start` 的坐标系里，跟着框走。拖控制点时位移先换回这个坐标系再算，
 * 所以转过、斜过的框接着拖是按斜的框算的。
 */
import { clamp, rectCenter } from '../geometry';
import type { Point, Rect } from '../geometry';
import type { HandleId } from '../tools/handles';
import {
  IDENTITY_MATRIX,
  applyMatrix,
  composeMatrix,
  invertMatrix,
  rotationMatrix,
  translationMatrix,
} from './pageSpace';
import type { Matrix } from './pageSpace';

/** 框变成了什么样。 */
export interface Pose {
  readonly matrix: Matrix;
  /** 参考点，在起始框的坐标系里 */
  readonly pivot: Point;
  /**
   * 现在的旋转角（度，顺时针为正）。同一个矩阵有两种写法（转 180° 加负的宽，或者不转、宽是正的），取和上一次
   * 近的那个，免得数字框里的角度突然跳。
   */
  readonly angle: number;
}

/** 一次自由变换：从进入到确定、取消为止。 */
export interface TransformSession {
  readonly documentId: string;
  /** 进入时选中的对象 */
  readonly ids: readonly string[];
  /** 进入时的框（文档坐标） */
  readonly start: Rect;
  readonly pose: Pose;
  /** 每做一个动作之前的样子，Ctrl+Z 从后往前退 */
  readonly past: readonly Pose[];
  /** 等比（选项栏里的锁）：拖控制点时 Shift 反过来 */
  readonly lockRatio: boolean;
  /** 宽、高只能一起改的原因（选区里有转过的条码）：锁着、开不了；能分开改是 null */
  readonly uniform: string | null;
  /** 翻转、斜切做不了的原因；能做是 null */
  readonly distort: string | null;
  /** 旋转做不了的原因；能做是 null */
  readonly rotate: string | null;
  /** 进入时各对象在文档里的外框。别的地方改过（对象没了、挪了、页面换了位置）这次变换就作废 */
  readonly origins: ReadonlyMap<string, Rect>;
  /** 对象所在那一页的左上角（文档坐标），选项栏里 X、Y 从这里量起；对象在几页上时是 null */
  readonly pageOrigin: Point | null;
}

/** 选项栏里写的几个数。 */
export interface TransformParams {
  /** 参考点在文档坐标里的位置 */
  readonly position: Point;
  /** 相对进入时的缩放，1 是原样；负的是翻过去了 */
  readonly scaleX: number;
  readonly scaleY: number;
  /** 度，顺时针为正 */
  readonly angle: number;
  /** 水平斜切角（度），正的是框往右倒（像斜体） */
  readonly skew: number;
}

/** 框的边最短多少 pt（和选择工具拖控制点一样）。 */
export const MIN_SIDE = 0.5;
/** 斜切最多到多少度：再斜就压成一条线了 */
export const MAX_SKEW = 85;
const MAX_SHEAR = Math.tan((MAX_SKEW * Math.PI) / 180);
const EPSILON = 1e-9;

export function startPose(start: Rect): Pose {
  return { matrix: IDENTITY_MATRIX, pivot: rectCenter(start), angle: 0 };
}

/** 控制点在起始框坐标系里的位置。 */
export function localHandle(start: Rect, handle: HandleId): Point {
  const x = handle.includes('w')
    ? start.x
    : handle.includes('e')
      ? start.x + start.width
      : start.x + start.width / 2;
  const y = handle.includes('n')
    ? start.y
    : handle.includes('s')
      ? start.y + start.height
      : start.y + start.height / 2;
  return { x, y };
}

const OPPOSITE: Readonly<Record<HandleId, HandleId>> = {
  nw: 'se',
  n: 's',
  ne: 'sw',
  e: 'w',
  se: 'nw',
  s: 'n',
  sw: 'ne',
  w: 'e',
};

export function oppositeHandle(handle: HandleId): HandleId {
  return OPPOSITE[handle];
}

/** 框现在的四个角（左上、右上、右下、左下，按起始框说的）。 */
export function frameCorners(start: Rect, matrix: Matrix): readonly [Point, Point, Point, Point] {
  const at = (handle: HandleId) => {
    const local = localHandle(start, handle);
    return applyMatrix(matrix, local.x, local.y);
  };
  return [at('nw'), at('ne'), at('se'), at('sw')];
}

/** 控制点现在在哪（文档坐标）。 */
export function handlePosition(start: Rect, matrix: Matrix, handle: HandleId): Point {
  const local = localHandle(start, handle);
  return applyMatrix(matrix, local.x, local.y);
}

/** 参考点现在在哪（文档坐标）。 */
export function pivotPosition(pose: Pose): Point {
  return applyMatrix(pose.matrix, pose.pivot.x, pose.pivot.y);
}

/** 角度落到 (-180, 180]。 */
export function normalizeAngle(degrees: number): number {
  let value = degrees % 360;
  if (value > 180) value -= 360;
  if (value <= -180) value += 360;
  return value || 0;
}

function angleDistance(a: number, b: number): number {
  return Math.abs(normalizeAngle(a - b));
}

/**
 * 矩阵的线性部分分解成：先缩放，再水平斜切，最后旋转。`hint` 是上一次的角度：两种写法里取角度和它近的那个。
 */
export function decompose(matrix: Matrix, hint = 0): Omit<TransformParams, 'position'> {
  const [a, b, c, d] = matrix;
  const length = Math.hypot(a, b);
  const base = (Math.atan2(b, a) * 180) / Math.PI;
  const turned = normalizeAngle(base + 180);
  const flipped = angleDistance(turned, hint) < angleDistance(base, hint) - 1e-6;
  const angle = normalizeAngle(flipped ? turned : base);
  const scaleX = flipped ? -length : length;
  const radians = (angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const scaleY = -sin * c + cos * d;
  const shear = Math.abs(scaleY) < EPSILON ? 0 : -(cos * c + sin * d) / scaleY;
  return { scaleX, scaleY, angle, skew: (Math.atan(shear) * 180) / Math.PI || 0 };
}

export function poseParams(pose: Pose): TransformParams {
  return { position: pivotPosition(pose), ...decompose(pose.matrix, pose.angle) };
}

/** 换上矩阵，角度按原来的接着算。 */
function withMatrix(pose: Pose, matrix: Matrix, hint = pose.angle): Pose {
  return { matrix, pivot: pose.pivot, angle: decompose(matrix, hint).angle };
}

export function movePose(pose: Pose, dx: number, dy: number): Pose {
  return { ...pose, matrix: composeMatrix(pose.matrix, translationMatrix(dx, dy)) };
}

/** 绕参考点再转 `degrees` 度。 */
export function rotatePose(pose: Pose, degrees: number): Pose {
  const matrix = composeMatrix(pose.matrix, rotationMatrix(pivotPosition(pose), degrees));
  return withMatrix(pose, matrix, pose.angle + degrees);
}

/** 过参考点的竖直线（水平翻转）、水平线（垂直翻转）翻一下。 */
export function mirrorPose(pose: Pose, axis: 'horizontal' | 'vertical'): Pose {
  const at = pivotPosition(pose);
  const mirror: Matrix =
    axis === 'horizontal' ? [-1, 0, 0, 1, 2 * at.x, 0] : [1, 0, 0, -1, 0, 2 * at.y];
  return withMatrix(pose, composeMatrix(pose.matrix, mirror));
}

/** 参考点挪到文档坐标里的 `to`。 */
export function movePivot(pose: Pose, to: Point): Pose {
  const inverse = invertMatrix(pose.matrix);
  return inverse ? { ...pose, pivot: applyMatrix(inverse, to.x, to.y) } : pose;
}

/** 指针从 `from` 拖到 `to`（文档坐标），换到起始框坐标系里是挪了多少。 */
function localDelta(matrix: Matrix, from: Point, to: Point): Point | null {
  const inverse = invertMatrix(matrix);
  if (!inverse) return null;
  const a = applyMatrix(inverse, from.x, from.y);
  const b = applyMatrix(inverse, to.x, to.y);
  return { x: b.x - a.x, y: b.y - a.y };
}

function scaleAbout(anchor: Point, sx: number, sy: number): Matrix {
  return [sx, 0, 0, sy, anchor.x * (1 - sx), anchor.y * (1 - sy)];
}

/** 倍数收到能用的范围：边长 0 的方向不缩放，别的至少留 {@link MIN_SIDE}，不能翻时不过零。 */
export function limitScale(factor: number, side: number, allowFlip: boolean): number {
  if (side <= EPSILON) return 1;
  const min = Math.min(1, MIN_SIDE / side);
  if (!allowFlip) return Math.max(factor, min);
  return Math.abs(factor) < min ? (factor < 0 ? -min : min) : factor;
}

export interface ScaleOptions {
  /** 宽高按同一个倍数（Shift，或者锁着等比） */
  readonly keepRatio: boolean;
  /** 以参考点为中心（Alt），否则对着的控制点不动 */
  readonly fromPivot: boolean;
  /** 能不能拖过头翻过去 */
  readonly allowFlip: boolean;
}

/** 按住 `handle` 从 `from` 拖到 `to`（文档坐标）缩放；沿框现在的两条边算。 */
export function scaleHandlePose(
  start: Rect,
  base: Pose,
  handle: HandleId,
  from: Point,
  to: Point,
  { keepRatio, fromPivot, allowFlip }: ScaleOptions,
): Pose {
  const delta = localDelta(base.matrix, from, to);
  if (!delta) return base;
  const grabbed = localHandle(start, handle);
  const anchor = fromPivot ? base.pivot : localHandle(start, oppositeHandle(handle));
  const spanX = grabbed.x - anchor.x;
  const spanY = grabbed.y - anchor.y;
  const movesX = (handle.includes('w') || handle.includes('e')) && Math.abs(spanX) > EPSILON;
  const movesY = (handle.includes('n') || handle.includes('s')) && Math.abs(spanY) > EPSILON;
  let sx = movesX ? (spanX + delta.x) / spanX : 1;
  let sy = movesY ? (spanY + delta.y) / spanY : 1;
  if (keepRatio && (movesX || movesY)) {
    const factor = Math.max(movesX ? Math.abs(sx) : 0, movesY ? Math.abs(sy) : 0);
    sx = sx < 0 ? -factor : factor;
    sy = sy < 0 ? -factor : factor;
  }
  sx = limitScale(sx, start.width, allowFlip);
  sy = limitScale(sy, start.height, allowFlip);
  return withMatrix(base, composeMatrix(scaleAbout(anchor, sx, sy), base.matrix));
}

/**
 * 按着 Ctrl 拖边中点斜切：这条边沿着自己的方向挪，对着的边不动（按着 Alt 时过参考点的那条线不动）。只认四个边
 * 中点。
 */
export function skewHandlePose(
  start: Rect,
  base: Pose,
  handle: HandleId,
  from: Point,
  to: Point,
  fromPivot: boolean,
): Pose {
  const delta = localDelta(base.matrix, from, to);
  if (!delta || handle.length !== 1) return base;
  const grabbed = localHandle(start, handle);
  const anchor = fromPivot ? base.pivot : localHandle(start, oppositeHandle(handle));
  let shear: Matrix;
  if (handle === 'n' || handle === 's') {
    const span = grabbed.y - anchor.y;
    if (Math.abs(span) <= EPSILON) return base;
    const k = clamp(delta.x / span, -MAX_SHEAR, MAX_SHEAR);
    shear = [1, 0, k, 1, -k * anchor.y, 0];
  } else {
    const span = grabbed.x - anchor.x;
    if (Math.abs(span) <= EPSILON) return base;
    const k = clamp(delta.y / span, -MAX_SHEAR, MAX_SHEAR);
    shear = [1, k, 0, 1, 0, -k * anchor.x];
  }
  return withMatrix(base, composeMatrix(shear, base.matrix));
}

/** 按缩放、斜切、旋转拼出矩阵的线性部分。 */
function linearPart(params: Omit<TransformParams, 'position'>): [number, number, number, number] {
  const radians = (params.angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const t = Math.tan((params.skew * Math.PI) / 180);
  const { scaleX: sx, scaleY: sy } = params;
  return [cos * sx, sin * sx, -cos * t * sy - sin * sy, -sin * t * sy + cos * sy];
}

/** 改选项栏里的几个数：没给的照旧，参考点的位置不因为缩放、旋转、斜切而挪。 */
export function withParams(start: Rect, pose: Pose, patch: Partial<TransformParams>): Pose {
  const current = poseParams(pose);
  const position = patch.position ?? current.position;
  const shape =
    patch.scaleX === undefined &&
    patch.scaleY === undefined &&
    patch.angle === undefined &&
    patch.skew === undefined;
  if (shape) {
    return movePose(pose, position.x - current.position.x, position.y - current.position.y);
  }
  const next = {
    scaleX: limitScale(patch.scaleX ?? current.scaleX, start.width, true),
    scaleY: limitScale(patch.scaleY ?? current.scaleY, start.height, true),
    angle: normalizeAngle(patch.angle ?? current.angle),
    skew: clamp(patch.skew ?? current.skew, -MAX_SKEW, MAX_SKEW),
  };
  const [a, b, c, d] = linearPart(next);
  const { x, y } = pose.pivot;
  const matrix: Matrix = [a, b, c, d, position.x - (a * x + c * y), position.y - (b * x + d * y)];
  return { matrix, pivot: pose.pivot, angle: next.angle };
}

export function isTranslation(m: Matrix): boolean {
  return (
    Math.abs(m[0] - 1) < EPSILON &&
    Math.abs(m[1]) < EPSILON &&
    Math.abs(m[2]) < EPSILON &&
    Math.abs(m[3] - 1) < EPSILON
  );
}

export function isIdentity(m: Matrix): boolean {
  return isTranslation(m) && Math.abs(m[4]) < 1e-6 && Math.abs(m[5]) < 1e-6;
}

/** 只挪动、放大缩小，没有翻过去、转过、斜过。 */
export function isUprightScale(m: Matrix): boolean {
  return Math.abs(m[1]) < EPSILON && Math.abs(m[2]) < EPSILON && m[0] > 0 && m[3] > 0;
}

/** 矩形变换以后还是横平竖直的矩形（平移、缩放、翻转、转 90° 的倍数）。 */
export function isAxisAligned(m: Matrix): boolean {
  return (
    (Math.abs(m[1]) < EPSILON && Math.abs(m[2]) < EPSILON) ||
    (Math.abs(m[0]) < EPSILON && Math.abs(m[3]) < EPSILON)
  );
}

/** 翻转过（面积带负号）。 */
export function isMirrored(m: Matrix): boolean {
  return m[0] * m[3] - m[1] * m[2] < 0;
}

/** 斜切过：原来横平竖直的两个方向变换以后不垂直了。 */
export function isSkewed(m: Matrix): boolean {
  const lengths = Math.hypot(m[0], m[1]) * Math.hypot(m[2], m[3]);
  return Math.abs(m[0] * m[2] + m[1] * m[3]) > 1e-6 * lengths;
}

function samePose(a: Pose, b: Pose): boolean {
  return (
    a.matrix.every((value, i) => Math.abs(value - b.matrix[i]!) < EPSILON) &&
    Math.abs(a.pivot.x - b.pivot.x) < EPSILON &&
    Math.abs(a.pivot.y - b.pivot.y) < EPSILON
  );
}

/**
 * 做完一个动作：`pose` 是做完的样子，`before` 是做之前的（拖动时中间的样子不记）。没变就不记。
 */
export function recordPose(
  session: TransformSession,
  pose: Pose,
  before: Pose = session.pose,
): TransformSession {
  if (samePose(before, pose)) return { ...session, pose };
  return { ...session, pose, past: [...session.past, before] };
}

/** Ctrl+Z：退回上一个动作之前。没有做过动作时原样。 */
export function undoPose(session: TransformSession): TransformSession {
  const previous = session.past[session.past.length - 1];
  if (!previous) return session;
  return { ...session, pose: previous, past: session.past.slice(0, -1) };
}
