/**
 * 自由变换状态下的指针（《交互设计》2.2）：拖控制点缩放（Shift 和等比锁相反、Alt 以参考点为中心、可以拖过头翻过去），
 * 按着 Ctrl 拖边中点斜切，框外面拖旋转（Shift 每 15°），框里面拖移动（Shift 只走水平、竖直、45°），参考点可以拖到别处。
 * 和别的工具一样是纯函数状态机，只是作用在一次变换会话上，不碰对象；确定、取消由画布控制器处理。
 */
import {
  movePivot,
  movePose,
  normalizeAngle,
  pivotPosition,
  rotatePose,
  scaleHandlePose,
  skewHandlePose,
  handlePosition,
  frameCorners,
} from '../document/freeTransform';
import type { Pose, TransformSession } from '../document/freeTransform';
import { distance, rectCenter } from '../geometry';
import type { Point } from '../geometry';
import { applyMatrix } from '../document/pageSpace';
import { ROTATE_CURSOR } from './cursors';
import { HANDLE_IDS } from './handles';
import type { HandleId } from './handles';
import type { ToolPointerEvent } from './machine';
import { constrainDelta } from './selectTool';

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
    };

export type TransformEvent =
  | ToolPointerEvent
  /** 指针没动、Shift、Alt、Ctrl 按下或放开 */
  | { readonly type: 'keys'; readonly keys: TransformKeys }
  /** 失焦等外部打断：拖着的动作作废 */
  | { readonly type: 'cancel' };

export type TransformEffect =
  /** 拖动过程中框的样子（只动预览） */
  | { readonly type: 'pose'; readonly pose: Pose }
  /** 一个动作做完了：记进会话的撤销栈 */
  | { readonly type: 'record'; readonly pose: Pose; readonly before: Pose }
  /** 做不了的动作，告诉用户原因 */
  | { readonly type: 'status'; readonly message: string };

export interface TransformContext {
  readonly session: TransformSession;
  readonly docToScreen: (p: Point) => Point;
  readonly dragThreshold: number;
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

/** 拖到现在框是什么样。`denied` 有值时这个动作做不了（框照原样）。 */
function dragPose(
  session: TransformSession,
  state: Extract<TransformState, { kind: 'pressed' | 'dragging' }>,
): { readonly pose: Pose; readonly denied: string | null } {
  const { target, base, from, current, keys } = state;
  const { start } = session;
  const dx = current.x - from.x;
  const dy = current.y - from.y;
  switch (target.kind) {
    case 'inside': {
      // 和移动对象一样：Shift 只走水平、竖直、斜 45°
      const delta = keys.shift ? constrainDelta(dx, dy) : { x: dx, y: dy };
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
      return {
        pose: scaleHandlePose(start, base, target.handle, from, current, {
          keepRatio: session.uniform !== null || session.lockRatio !== keys.shift,
          fromPivot: keys.alt,
          allowFlip: session.distort === null,
        }),
        denied: null,
      };
    }
  }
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
      const next = { ...state, kind: 'dragging' as const, keys, current };
      const { pose, denied } = dragPose(session, next);
      // 做不了的原因只在动作刚开始时说一次
      const effects: TransformEffect[] =
        denied !== null && state.kind === 'pressed' ? [{ type: 'status', message: denied }] : [];
      effects.push({ type: 'pose', pose });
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
      const { pose } = dragPose(session, done);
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
