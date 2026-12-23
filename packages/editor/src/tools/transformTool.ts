/**
 * 自由变换状态下的指针（《交互设计》2.2）：拖控制点缩放（Shift 和等比锁相反、Alt 以参考点为中心、可以拖过头翻过去），
 * 按着 Ctrl 拖边中点斜切，框外面拖旋转（Shift 每 15°），框里面拖移动（Shift 只走水平、竖直、45°），参考点可以拖到别处。
 * 和别的工具一样是纯函数状态机，只是作用在一次变换会话上，不碰对象；确定、取消由画布控制器处理。
 *
 * 开着吸附时拖框里面移动、拖控制点缩放会吸过去（见 `document/snapping`），按住 Ctrl 暂时不吸；旋转、斜切、拖参考点
 * 不吸。
 */
import {
  isAxisAligned,
  localHandle,
  movePivot,
  movePose,
  normalizeAngle,
  oppositeHandle,
  pivotPosition,
  rotatePose,
  scaleHandlePose,
  skewHandlePose,
  handlePosition,
  frameCorners,
} from '../document/freeTransform';
import type { Pose, ScaleOptions, TransformSession } from '../document/freeTransform';
import { distance, rectCenter } from '../geometry';
import type { Point, Rect } from '../geometry';
import { applyMatrix, transformRect } from '../document/pageSpace';
import type { Matrix } from '../document/pageSpace';
import {
  BOTH_AXES,
  alignmentLines,
  moveFeedback,
  snapEither,
  snapMove,
  snapPoint,
} from '../document/snapping';
import type { SnapAxes, SnapContext, SnapFeedback, SnapTargets } from '../document/snapping';
import { ROTATE_CURSOR } from './cursors';
import { HANDLE_IDS } from './handles';
import type { HandleId } from './handles';
import type { Measure, ToolPointerEvent } from './machine';
import { constrainDelta, constrainedAxes } from './selectTool';

/** 变换框的控制点画多大、多近算点中（px），比平时大一点 */
export const TRANSFORM_HANDLE_SIZE = 9;
export const TRANSFORM_HIT_RADIUS = 6;
/** 参考点（十字圆圈）的命中半径（px） */
export const PIVOT_HIT_RADIUS = 6;
/** 框太扁、太窄时，离边这么近也算框里面（px） */
const EDGE_TOLERANCE = 3;
/** 旋转时按着 Shift 吸附的角度 */
const SNAP_DEGREES = 15;

export type TransformTarget =
  | { readonly kind: 'pivot' }
  | { readonly kind: 'handle'; readonly handle: HandleId }
  | { readonly kind: 'inside' }
  | { readonly kind: 'outside' };

export interface TransformKeys {
  readonly shift: boolean;
  readonly alt: boolean;
  readonly ctrl: boolean;
}

export type TransformState =
  | { readonly kind: 'idle' }
  | {
      /** `pressed`：按下了还没拖出阈值；`dragging`：拖着 */
      readonly kind: 'pressed' | 'dragging';
      readonly target: TransformTarget;
      /** 按下时框的样子：拖动过程中的样子都从它算起 */
      readonly base: Pose;
      /** 按下的地方（文档坐标、屏幕坐标） */
      readonly from: Point;
      readonly fromScreen: Point;
      readonly current: Point;
      readonly keys: TransformKeys;
      /** 开始拖时算好的能吸的东西；没开吸附、对象在几页上时没有 */
      readonly snapping?: SnapTargets;
    };

export type TransformEvent =
  | ToolPointerEvent
  /** 指针没动、Shift、Alt、Ctrl 按下或放开 */
  | { readonly type: 'keys'; readonly keys: TransformKeys }
  /** 失焦等外部打断：拖着的动作作废 */
  | { readonly type: 'cancel' };

export type TransformEffect =
  /** 拖动过程中框的样子（只动预览），连同对上了什么、光标旁标的数 */
  | {
      readonly type: 'pose';
      readonly pose: Pose;
      readonly snap?: SnapFeedback;
      readonly measure?: Measure;
    }
  /** 一个动作做完了：记进会话的撤销栈 */
  | { readonly type: 'record'; readonly pose: Pose; readonly before: Pose }
  /** 做不了的动作，告诉用户原因 */
  | { readonly type: 'status'; readonly message: string };

export interface TransformContext {
  readonly session: TransformSession;
  readonly docToScreen: (p: Point) => Point;
  readonly dragThreshold: number;
  /** 吸附；没开时不给 */
  readonly snap?: SnapContext;
  /** 会话里的对象所在的页；在几页上时不给（不吸） */
  readonly page?: number;
}

export interface TransformTransition {
  readonly state: TransformState;
  readonly effects: readonly TransformEffect[];
}

export const transformIdle: TransformState = { kind: 'idle' };

/** 画出来、点得中的控制点（屏幕坐标）。框太扁、太窄时和平时一样只留长边两头的两个，长边也太短时一个也不留。 */
export function screenHandles(
  session: TransformSession,
  docToScreen: (p: Point) => Point,
): readonly { readonly id: HandleId; readonly center: Point }[] {
  const { start, pose } = session;
  const at = (handle: HandleId) => docToScreen(handlePosition(start, pose.matrix, handle));
  const width = distance(at('w'), at('e'));
  const height = distance(at('n'), at('s'));
  const flat = height <= 2 * TRANSFORM_HIT_RADIUS;
  const narrow = width <= 2 * TRANSFORM_HIT_RADIUS;
  let ids: readonly HandleId[] = HANDLE_IDS;
  if (flat || narrow) {
    const long = flat ? width : height;
    if ((flat && narrow) || long < 4 * TRANSFORM_HIT_RADIUS) return [];
    ids = flat ? ['w', 'e'] : ['n', 's'];
  }
  return ids.map((id) => ({ id, center: at(id) }));
}

function insideQuad(corners: readonly Point[], point: Point): boolean {
  let positive = false;
  let negative = false;
  for (let i = 0; i < corners.length; i += 1) {
    const a = corners[i]!;
    const b = corners[(i + 1) % corners.length]!;
    const edge = { x: b.x - a.x, y: b.y - a.y };
    const to = { x: point.x - a.x, y: point.y - a.y };
    const lengthSquared = edge.x * edge.x + edge.y * edge.y;
    const along =
      lengthSquared === 0
        ? 0
        : Math.max(0, Math.min(1, (to.x * edge.x + to.y * edge.y) / lengthSquared));
    if (distance(point, { x: a.x + edge.x * along, y: a.y + edge.y * along }) <= EDGE_TOLERANCE) {
      return true;
    }
    const cross = edge.x * to.y - edge.y * to.x;
    if (cross > 0) positive = true;
    else if (cross < 0) negative = true;
  }
  return !(positive && negative) && (positive || negative);
}

/** 屏幕上这一点按下去是什么。控制点在前；参考点只有框够大时能抓（不然框里面就没法拖着移动了）。 */
export function hitFrame(
  session: TransformSession,
  docToScreen: (p: Point) => Point,
  screen: Point,
): TransformTarget {
  for (const handle of screenHandles(session, docToScreen)) {
    if (distance(screen, handle.center) <= TRANSFORM_HIT_RADIUS * Math.SQRT2) {
      return { kind: 'handle', handle: handle.id };
    }
  }
  const corners = frameCorners(session.start, session.pose.matrix).map(docToScreen);
  const inside = insideQuad(corners, screen);
  const pivot = docToScreen(pivotPosition(session.pose));
  const roomy =
    distance(corners[0]!, corners[1]!) >= 4 * PIVOT_HIT_RADIUS &&
    distance(corners[0]!, corners[3]!) >= 4 * PIVOT_HIT_RADIUS;
  if ((roomy || !inside) && distance(screen, pivot) <= PIVOT_HIT_RADIUS) return { kind: 'pivot' };
  return { kind: inside ? 'inside' : 'outside' };
}

type Gesture = Extract<TransformState, { kind: 'pressed' | 'dragging' }>;

/** 这一步能不能吸：开着吸附、开始拖时算过、没按 Ctrl。 */
function snapping(
  state: Gesture,
  ctx: TransformContext,
): { readonly targets: SnapTargets; readonly options: SnapContext } | null {
  return ctx.snap && state.snapping && !state.keys.ctrl
    ? { targets: state.snapping, options: ctx.snap }
    : null;
}

/** 控制点缩放时的几个开关。 */
function scaleOptions(session: TransformSession, keys: TransformKeys): ScaleOptions {
  return {
    keepRatio: session.uniform !== null || session.lockRatio !== keys.shift,
    fromPivot: keys.alt,
    allowFlip: session.distort === null,
  };
}

/** 横平竖直的框上拖这个控制点，文档的哪个方向在变（转了 90° 时横竖换过来）。 */
function movingAxes(matrix: Matrix, handle: HandleId): SnapAxes {
  const horizontal = handle.includes('w') || handle.includes('e');
  const vertical = handle.includes('n') || handle.includes('s');
  return Math.abs(matrix[1]) < 1e-9 && Math.abs(matrix[2]) < 1e-9
    ? { x: horizontal, y: vertical }
    : { x: vertical, y: horizontal };
}

/**
 * 拖控制点缩放时的吸附：把指针修正到让拖着的控制点正好落在能吸的位置上。框横平竖直时吸拖着的边（等比时吸近的那
 * 条，另一条按比例）；转过、斜过的框只在不等比地拖角时吸角点（这时角点正好跟着指针走）。
 */
function snapScale(
  { targets, options }: { readonly targets: SnapTargets; readonly options: SnapContext },
  start: Rect,
  base: Pose,
  handle: HandleId,
  from: Point,
  to: Point,
  scale: ScaleOptions,
): Point {
  const straight = isAxisAligned(base.matrix);
  if (!straight && (scale.keepRatio || handle.length !== 2)) return to;
  const raw = scaleHandlePose(start, base, handle, from, to, scale);
  const now = handlePosition(start, raw.matrix, handle);
  const axes = straight ? movingAxes(base.matrix, handle) : BOTH_AXES;
  if (!scale.keepRatio) {
    const snapped = snapPoint(targets, now, options, axes);
    return { x: to.x + snapped.x - now.x, y: to.y + snapped.y - now.y };
  }
  const pick = snapEither(targets, now, axes, options);
  if (!pick) return to;
  const anchorLocal = scale.fromPivot ? base.pivot : localHandle(start, oppositeHandle(handle));
  const anchor = applyMatrix(base.matrix, anchorLocal.x, anchorLocal.y);
  const grabbed = handlePosition(start, base.matrix, handle);
  const span = grabbed[pick.axis] - anchor[pick.axis];
  if (Math.abs(span) < 1e-9) return to;
  const factor = Math.abs((pick.at - anchor[pick.axis]) / span);
  // 两个方向按同一个倍数（翻过去的方向照旧），控制点应该在的地方
  const along = (axis: 'x' | 'y') => {
    const side = grabbed[axis] - anchor[axis];
    if (Math.abs(side) < 1e-9) return grabbed[axis];
    const sign = (now[axis] - anchor[axis]) / side < 0 ? -1 : 1;
    return anchor[axis] + sign * factor * side;
  };
  return { x: from.x + along('x') - grabbed.x, y: from.y + along('y') - grabbed.y };
}

/** 拖到现在框是什么样。`denied` 有值时这个动作做不了（框照原样）。 */
function dragPose(
  state: Gesture,
  ctx: TransformContext,
): { readonly pose: Pose; readonly denied: string | null } {
  const { session } = ctx;
  const { target, base, from, current, keys } = state;
  const { start } = session;
  const dx = current.x - from.x;
  const dy = current.y - from.y;
  const snap = snapping(state, ctx);
  switch (target.kind) {
    case 'inside': {
      // 和移动对象一样：Shift 只走水平、竖直、斜 45°
      const raw = keys.shift ? constrainDelta(dx, dy) : { x: dx, y: dy };
      const axes = keys.shift ? constrainedAxes(raw) : BOTH_AXES;
      const delta = snap
        ? snapMove(
            snap.targets,
            transformRect(base.matrix, start),
            raw.x,
            raw.y,
            snap.options,
            axes,
          )
        : raw;
      return { pose: movePose(base, delta.x, delta.y), denied: null };
    }
    case 'outside': {
      if (session.rotate !== null) return { pose: base, denied: session.rotate };
      const center = pivotPosition(base);
      const angle = (p: Point) => (Math.atan2(p.y - center.y, p.x - center.x) * 180) / Math.PI;
      let turned = normalizeAngle(angle(current) - angle(from));
      if (keys.shift) {
        const snapped = Math.round((base.angle + turned) / SNAP_DEGREES) * SNAP_DEGREES;
        turned = snapped - base.angle;
      }
      return { pose: rotatePose(base, turned), denied: null };
    }
    case 'pivot': {
      const at = pivotPosition(base);
      return { pose: movePivot(base, { x: at.x + dx, y: at.y + dy }), denied: null };
    }
    case 'handle': {
      if (keys.ctrl && target.handle.length === 1) {
        if (session.distort !== null) return { pose: base, denied: session.distort };
        return {
          pose: skewHandlePose(start, base, target.handle, from, current, keys.alt),
          denied: null,
        };
      }
      const scale = scaleOptions(session, keys);
      const to = snap ? snapScale(snap, start, base, target.handle, from, current, scale) : current;
      return {
        pose: scaleHandlePose(start, base, target.handle, from, to, scale),
        denied: null,
      };
    }
  }
}

/** 拖到现在对上了什么、光标旁标什么数：移动是 ΔX、ΔY，缩放是框的宽、高。 */
function hints(
  state: Gesture,
  pose: Pose,
  ctx: TransformContext,
): { readonly snap?: SnapFeedback; readonly measure?: Measure } {
  const { session } = ctx;
  const { target, base, keys } = state;
  const snap = snapping(state, ctx);
  const shown = (feedback: SnapFeedback) =>
    feedback.lines.length > 0 || feedback.gaps.length > 0 ? { snap: feedback } : {};
  if (target.kind === 'inside') {
    const before = pivotPosition(base);
    const after = pivotPosition(pose);
    const measure = { kind: 'move', dx: after.x - before.x, dy: after.y - before.y } as const;
    if (!snap) return { measure };
    const box = transformRect(pose.matrix, session.start);
    return { measure, ...shown(moveFeedback(snap.targets, box)) };
  }
  if (target.kind !== 'handle' || (keys.ctrl && target.handle.length === 1)) return {};
  const [nw, ne, , sw] = frameCorners(session.start, pose.matrix);
  const measure = { kind: 'size', width: distance(nw, ne), height: distance(nw, sw) } as const;
  if (!snap) return { measure };
  const at = handlePosition(session.start, pose.matrix, target.handle);
  const axes = isAxisAligned(base.matrix) ? movingAxes(base.matrix, target.handle) : BOTH_AXES;
  const box = transformRect(pose.matrix, session.start);
  const lines = alignmentLines(snap.targets, box, axes.x ? [at.x] : [], axes.y ? [at.y] : []);
  return { measure, ...shown({ lines, gaps: [] }) };
}

export function transformTransition(
  state: TransformState,
  event: TransformEvent,
  ctx: TransformContext,
): TransformTransition {
  const { session } = ctx;
  switch (event.type) {
    case 'pointerdown': {
      if (state.kind !== 'idle' || event.button !== 0) return { state, effects: [] };
      return {
        state: {
          kind: 'pressed',
          target: hitFrame(session, ctx.docToScreen, event.screen),
          base: session.pose,
          from: event.doc,
          fromScreen: event.screen,
          current: event.doc,
          keys: { shift: event.shift, alt: event.alt, ctrl: event.ctrl },
        },
        effects: [],
      };
    }
    case 'pointermove':
    case 'keys': {
      if (state.kind === 'idle') return { state, effects: [] };
      const keys =
        event.type === 'keys'
          ? event.keys
          : { shift: event.shift, alt: event.alt, ctrl: event.ctrl };
      const current = event.type === 'keys' ? state.current : event.doc;
      const started =
        state.kind === 'dragging' ||
        (event.type === 'pointermove' &&
          distance(event.screen, state.fromScreen) >= ctx.dragThreshold);
      if (!started) return { state: { ...state, keys, current }, effects: [] };
      const moves = state.target.kind === 'inside' || state.target.kind === 'handle';
      const targets =
        state.kind === 'pressed' && moves && ctx.page !== undefined
          ? ctx.snap?.targets(ctx.page, session.ids)
          : undefined;
      const next = {
        ...state,
        kind: 'dragging' as const,
        keys,
        current,
        ...(targets ? { snapping: targets } : {}),
      };
      const { pose, denied } = dragPose(next, ctx);
      // 做不了的原因只在动作刚开始时说一次
      const effects: TransformEffect[] =
        denied !== null && state.kind === 'pressed' ? [{ type: 'status', message: denied }] : [];
      effects.push({ type: 'pose', pose, ...hints(next, pose, ctx) });
      return { state: next, effects };
    }
    case 'pointerup': {
      if (state.kind === 'idle') return { state, effects: [] };
      if (state.kind === 'pressed') return { state: transformIdle, effects: [] };
      const done = {
        ...state,
        current: event.doc,
        keys: { shift: event.shift, alt: event.alt, ctrl: event.ctrl },
      };
      const { pose } = dragPose(done, ctx);
      return { state: transformIdle, effects: [{ type: 'record', pose, before: state.base }] };
    }
    case 'pointercancel':
    case 'cancel': {
      if (state.kind !== 'dragging') return { state: transformIdle, effects: [] };
      return { state: transformIdle, effects: [{ type: 'pose', pose: state.base }] };
    }
  }
}

const DIRECTION_CURSORS = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'] as const;

/** 缩放光标按控制点在框上朝哪个方向；`along` 时是沿着边（斜切）。 */
function handleDirectionCursor(
  session: TransformSession,
  docToScreen: (p: Point) => Point,
  handle: HandleId,
  along: boolean,
): string {
  const center = rectCenter(session.start);
  const c = docToScreen(applyMatrix(session.pose.matrix, center.x, center.y));
  const p = docToScreen(handlePosition(session.start, session.pose.matrix, handle));
  const degrees = (Math.atan2(p.y - c.y, p.x - c.x) * 180) / Math.PI + (along ? 90 : 0);
  return DIRECTION_CURSORS[((Math.round(degrees / 45) % 4) + 4) % 4]!;
}

export function transformCursor(
  state: TransformState,
  ctx: TransformContext,
  hover: Point | null,
  ctrl = false,
): string {
  const { session, docToScreen } = ctx;
  const target =
    state.kind === 'idle' ? (hover ? hitFrame(session, docToScreen, hover) : null) : state.target;
  if (!target) return 'default';
  switch (target.kind) {
    case 'pivot':
      return 'crosshair';
    case 'inside':
      return 'move';
    case 'outside':
      return session.rotate === null ? ROTATE_CURSOR : 'default';
    case 'handle': {
      const skewing =
        (state.kind === 'idle' ? ctrl : state.keys.ctrl) && target.handle.length === 1;
      return handleDirectionCursor(session, docToScreen, target.handle, skewing);
    }
  }
}
