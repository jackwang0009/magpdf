import { clamp, distance, rectFromPoints } from '../geometry';
import type { Point, Rect } from '../geometry';
import { transition } from './machine';
import type { ToolContext, ToolEffect, ToolMachine } from './machine';

/**
 * 裁剪工具（C）：在一页上拖出一个框，松开后这一页只留框里的部分（改页面的可见区域，内容不动，可以撤销）。
 * 框只能画在按下去的那一页上，拖出页面时贴着页边；太小的框（不到 3pt）不算。点一下什么也不做，Esc 放弃。
 */
export type CropState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'pressed';
      readonly page: number;
      /** 按下的地方（文档坐标） */
      readonly start: Point;
      readonly startScreen: Point;
    }
  | {
      readonly kind: 'dragging';
      readonly page: number;
      readonly start: Point;
      readonly current: Point;
    };

/** 裁剪后页面至少多大（pt）：ISO 32000-1 附录 C，页面的边长至少 3 个单位。 */
export const MIN_CROP = 3;

const idle: CropState = { kind: 'idle' };

/** 把文档坐标的点夹进这一页里。 */
function clampToPage(ctx: ToolContext, page: number, point: Point): Point {
  const r = ctx.layout.pageRect(page);
  return { x: clamp(point.x, r.x, r.x + r.width), y: clamp(point.y, r.y, r.y + r.height) };
}

function overlayOf(ctx: ToolContext, page: number, start: Point, current: Point): ToolEffect {
  return {
    type: 'overlay',
    overlay: { crop: { page: ctx.layout.pageRect(page), rect: rectFromPoints(start, current) } },
  };
}

export const cropTool: ToolMachine<CropState> = {
  id: 'crop',
  initial: () => idle,
  transition(state, event, ctx) {
    switch (event.type) {
      case 'pointerdown': {
        if (state.kind !== 'idle' || event.button !== 0) return transition(state);
        const hit = ctx.layout.pageAtPoint(event.doc);
        if (!hit) return transition(state);
        return transition<CropState>({
          kind: 'pressed',
          page: hit.index,
          start: event.doc,
          startScreen: event.screen,
        });
      }
      case 'pointermove': {
        if (state.kind === 'idle') return transition(state);
        if (
          state.kind === 'pressed' &&
          distance(state.startScreen, event.screen) < ctx.options.dragThreshold
        ) {
          return transition(state);
        }
        const current = clampToPage(ctx, state.page, event.doc);
        const next: CropState = { kind: 'dragging', page: state.page, start: state.start, current };
        return transition(next, overlayOf(ctx, state.page, state.start, current));
      }
      case 'pointerup': {
        if (state.kind !== 'dragging') return transition(idle);
        const current = clampToPage(ctx, state.page, event.doc);
        const box = rectFromPoints(state.start, current);
        if (box.width < MIN_CROP || box.height < MIN_CROP) {
          return transition(idle, { type: 'overlay', overlay: null });
        }
        const origin = ctx.layout.pageRect(state.page);
        const rect: Rect = { ...box, x: box.x - origin.x, y: box.y - origin.y };
        return transition(
          idle,
          { type: 'overlay', overlay: null },
          { type: 'cropPage', page: state.page, rect },
        );
      }
      case 'command':
        if (event.command !== 'edit.deselect') return transition(state);
        return state.kind === 'dragging'
          ? transition(idle, { type: 'overlay', overlay: null })
          : transition(idle);
      case 'pointercancel':
      case 'cancel':
        return state.kind === 'dragging'
          ? transition(idle, { type: 'overlay', overlay: null })
          : transition(idle);
    }
  },
  cursor: () => 'crosshair',
};
