import type { ShapeKind } from '@magpdf/protocol';
import { dragGeometry, MIN_SHAPE_PX, tooSmallShape } from '../document/shapes';
import type { DragModifiers, ShapeGeometry } from '../document/shapes';
import { alignmentLines, snapPoint, snapSquare } from '../document/snapping';
import type { SnapContext, SnapTargets } from '../document/snapping';
import { distance, rectFromPoints } from '../geometry';
import type { Point } from '../geometry';
import { documentRestriction } from '../store/pageAccess';
import { addBlockedUnder, transition } from './machine';
import type { ToolContext, ToolEffect, ToolMachine, Transition } from './machine';
import { selectTool } from './selectTool';

/**
 * 形状工具（U）：在一页上拖一下画出矩形、圆角矩形、椭圆或直线（形状在选项栏里挑，Shift+U 依次换）。按住 Shift
 * 画正方形、圆、水平/竖直/45° 的线，按住 Alt 从中心往外画，拖的中途按下、放开立刻生效。从页面外面开始拖不算，
 * 拖出页面时贴着页边；太小的（不到 3 屏幕像素）不算。Esc 放弃。画完选中它，工具不换，接着能画下一个。
 *
 * 这里只管几何：颜色、线宽这些样子由控制器按形状设置添上。没在拖的时候，删除、微移、全选、取消选中照选择工具
 * （刚画的东西马上就能删、能挪）。
 *
 * 开着吸附时按下的点、拖到的点都吸过去（按住 Ctrl 暂时不吸）；Shift 画水平、竖直的线只沿线的方向吸，45° 的线
 * 不吸，正方形、圆吸住一条边、另一条照边长算。
 */
export type ShapeState =
  | { readonly kind: 'idle' }
  | ({
      /** `pressed`：按下了还没挪出几个像素；`dragging`：在画 */
      readonly kind: 'pressed' | 'dragging';
      readonly page: number;
      /** 按下的地方、指针现在的地方（文档坐标） */
      readonly start: Point;
      readonly pointer: Point;
      readonly startScreen: Point;
      /** 按着 Ctrl：暂时不吸 */
      readonly noSnap: boolean;
      /** 开始画时算好的能吸的东西；没开吸附时没有 */
      readonly snapping?: SnapTargets;
    } & DragModifiers);

type Drawing = Extract<ShapeState, { kind: 'pressed' | 'dragging' }>;

const idle: ShapeState = { kind: 'idle' };

/** 现在选的形状；没给的话是矩形。 */
function shapeOf(ctx: ToolContext): ShapeKind {
  return ctx.shapeKind ?? 'rect';
}

/** 这一步能不能吸：开着吸附、开始画时算过、没按 Ctrl。 */
function snapping(
  ctx: ToolContext,
  state: Drawing,
): { readonly targets: SnapTargets; readonly options: SnapContext } | null {
  return ctx.snap && state.snapping && !state.noSnap
    ? { targets: state.snapping, options: ctx.snap }
    : null;
}

/** 按下的点和指针位置，能吸的话吸过去。 */
function snapped(
  ctx: ToolContext,
  state: Drawing,
): { readonly start: Point; readonly pointer: Point } {
  const snap = snapping(ctx, state);
  if (!snap) return state;
  const { targets, options } = snap;
  const start = snapPoint(targets, state.start, options);
  const { pointer } = state;
  if (!state.shift) return { start, pointer: snapPoint(targets, pointer, options) };
  if (shapeOf(ctx) !== 'line') {
    return { start, pointer: snapSquare(targets, start, pointer, options) };
  }
  // Shift 画直线取水平、竖直、45°（和 dragGeometry 一样按 45° 一档）
  const step = Math.round(Math.atan2(pointer.y - start.y, pointer.x - start.x) / (Math.PI / 4));
  if (step % 2 !== 0) return { start, pointer };
  return step % 4 === 0
    ? { start, pointer: { x: snapPoint(targets, pointer, options).x, y: start.y } }
    : { start, pointer: { x: start.x, y: snapPoint(targets, pointer, options).y } };
}

/** 按现在的指针位置、修饰键算出的两个点（文档坐标）。 */
function geometry(ctx: ToolContext, state: Drawing): ShapeGeometry {
  const { start, pointer } = snapped(ctx, state);
  return dragGeometry(shapeOf(ctx), start, pointer, state, ctx.layout.pageRect(state.page));
}

function preview(ctx: ToolContext, state: Drawing): ToolEffect {
  const { from, to } = geometry(ctx, state);
  const box = rectFromPoints(from, to);
  const snap = snapping(ctx, state);
  const lines = snap ? alignmentLines(snap.targets, box, [from.x, to.x], [from.y, to.y]) : [];
  return {
    type: 'overlay',
    overlay: {
      shape: { kind: shapeOf(ctx), from, to },
      measure: { kind: 'size', width: box.width, height: box.height },
      ...(lines.length > 0 ? { snap: { lines, gaps: [] } } : {}),
    },
  };
}

const clear: ToolEffect = { type: 'overlay', overlay: null };

function cancel(state: ShapeState): Transition<ShapeState> {
  return state.kind === 'dragging' ? transition(idle, clear) : transition(idle);
}

export const shapeTool: ToolMachine<ShapeState> = {
  id: 'shape',
  initial: () => idle,
  transition(state, event, ctx) {
    switch (event.type) {
      case 'pointerdown': {
        if (state.kind !== 'idle' || event.button !== 0) return transition(state);
        const hit = ctx.layout.pageAtPoint(event.doc);
        if (!hit) return transition(state);
        // 这一页连添加都不行：不开始画，说原因
        const blocked = ctx.addBlocked?.(hit.index);
        if (blocked) return transition(state, { type: 'status', message: blocked });
        // 整份文档不许修改：弹权限密码框。按一下还没画出东西，输对了只解开限制
        if (documentRestriction(ctx, 'modify') !== null) {
          return transition(state, { type: 'askPermission', need: 'modify', page: hit.index });
        }
        return transition<ShapeState>({
          kind: 'pressed',
          page: hit.index,
          start: event.doc,
          pointer: event.doc,
          startScreen: event.screen,
          shift: event.shift,
          alt: event.alt,
          noSnap: event.ctrl,
        });
      }
      case 'pointermove': {
        if (state.kind === 'idle') return transition(state);
        const moved = {
          ...state,
          pointer: event.doc,
          shift: event.shift,
          alt: event.alt,
          noSnap: event.ctrl,
        };
        if (state.kind === 'pressed' && distance(state.startScreen, event.screen) < MIN_SHAPE_PX) {
          return transition<ShapeState>(moved);
        }
        const targets = moved.snapping ?? ctx.snap?.targets(moved.page, []);
        const next: Drawing = {
          ...moved,
          kind: 'dragging',
          ...(targets ? { snapping: targets } : {}),
        };
        return transition<ShapeState>(next, preview(ctx, next));
      }
      case 'pointerup': {
        if (state.kind !== 'dragging') return transition(idle);
        const last = {
          ...state,
          pointer: event.doc,
          shift: event.shift,
          alt: event.alt,
          noSnap: event.ctrl,
        };
        const { from, to } = geometry(ctx, last);
        if (tooSmallShape(shapeOf(ctx), ctx.docToScreen(from), ctx.docToScreen(to))) {
          return transition(idle, clear);
        }
        const origin = ctx.layout.pageRect(state.page);
        const onPage = (p: Point) => ({ x: p.x - origin.x, y: p.y - origin.y });
        return transition(idle, clear, {
          type: 'insertShape',
          page: state.page,
          shape: shapeOf(ctx),
          from: onPage(from),
          to: onPage(to),
        });
      }
      case 'command':
        if (state.kind === 'idle') {
          return {
            state,
            effects: selectTool.transition(selectTool.initial(), event, ctx).effects,
          };
        }
        return event.command === 'edit.deselect' ? cancel(state) : transition(state);
      case 'pointercancel':
      case 'cancel':
        return cancel(state);
    }
  },
  modifiers(state, keys, ctx) {
    if (state.kind === 'idle') return transition(state);
    const noSnap = keys.ctrl ?? state.noSnap;
    const next: Drawing = { ...state, shift: keys.shift, alt: keys.alt, noSnap };
    return next.kind === 'dragging'
      ? transition<ShapeState>(next, preview(ctx, next))
      : transition<ShapeState>(next);
  },
  cursor: (state, ctx, hover) =>
    state.kind === 'idle' && addBlockedUnder(ctx, hover) ? 'not-allowed' : 'crosshair',
};
