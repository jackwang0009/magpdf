import type { ShapeKind } from '@magpdf/protocol';
import { dragGeometry, MIN_SHAPE_PX, tooSmallShape } from '../document/shapes';
import type { DragModifiers, ShapeGeometry } from '../document/shapes';
import { distance } from '../geometry';
import type { Point } from '../geometry';
import { transition } from './machine';
import type { ToolContext, ToolEffect, ToolMachine, Transition } from './machine';
import { selectTool } from './selectTool';

/**
 * 形状工具（U）：在一页上拖一下画出矩形、圆角矩形、椭圆或直线（形状在选项栏里挑，Shift+U 依次换）。按住 Shift
 * 画正方形、圆、水平/竖直/45° 的线，按住 Alt 从中心往外画，拖的中途按下、放开立刻生效。从页面外面开始拖不算，
 * 拖出页面时贴着页边；太小的（不到 3 屏幕像素）不算。Esc 放弃。画完选中它，工具不换，接着能画下一个。
 *
 * 这里只管几何：颜色、线宽这些样子由控制器按形状设置添上。没在拖的时候，删除、微移、全选、取消选中照选择工具
 * （刚画的东西马上就能删、能挪）。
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
    } & DragModifiers);

type Drawing = Extract<ShapeState, { kind: 'pressed' | 'dragging' }>;

const idle: ShapeState = { kind: 'idle' };

/** 现在选的形状；没给的话是矩形。 */
function shapeOf(ctx: ToolContext): ShapeKind {
  return ctx.shapeKind ?? 'rect';
}

/** 按现在的指针位置、修饰键算出的两个点（文档坐标）。 */
function geometry(ctx: ToolContext, state: Drawing): ShapeGeometry {
  return dragGeometry(
    shapeOf(ctx),
    state.start,
    state.pointer,
    state,
    ctx.layout.pageRect(state.page),
  );
}

function preview(ctx: ToolContext, state: Drawing): ToolEffect {
  return {
    type: 'overlay',
    overlay: { shape: { kind: shapeOf(ctx), ...geometry(ctx, state) } },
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
        return transition<ShapeState>({
          kind: 'pressed',
          page: hit.index,
          start: event.doc,
          pointer: event.doc,
          startScreen: event.screen,
          shift: event.shift,
          alt: event.alt,
        });
      }
      case 'pointermove': {
        if (state.kind === 'idle') return transition(state);
        const moved = { ...state, pointer: event.doc, shift: event.shift, alt: event.alt };
        if (state.kind === 'pressed' && distance(state.startScreen, event.screen) < MIN_SHAPE_PX) {
          return transition<ShapeState>(moved);
        }
        const next: Drawing = { ...moved, kind: 'dragging' };
        return transition<ShapeState>(next, preview(ctx, next));
      }
      case 'pointerup': {
        if (state.kind !== 'dragging') return transition(idle);
        const last = { ...state, pointer: event.doc, shift: event.shift, alt: event.alt };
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
    const next: Drawing = { ...state, shift: keys.shift, alt: keys.alt };
    return next.kind === 'dragging'
      ? transition<ShapeState>(next, preview(ctx, next))
      : transition<ShapeState>(next);
  },
  cursor: () => 'crosshair',
};
