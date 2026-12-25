import { alignmentLines, snapPoint } from '../document/snapping';
import type { SnapContext, SnapTargets } from '../document/snapping';
import { clamp, distance, rectFromPoints } from '../geometry';
import type { Point, Rect } from '../geometry';
import { documentRestriction } from '../store/pageAccess';
import { transition } from './machine';
import type { ToolContext, ToolEffect, ToolMachine } from './machine';
import { selectionEffects } from './selectTool';

/**
 * 裁剪工具（C）：在一页上拖出一个框，松开后这一页只留框里的部分（改页面的可见区域，内容不动，可以撤销）。
 * 框只能画在按下去的那一页上，拖出页面时贴着页边；太小的框（不到 3pt）不算。点一下什么也不做，Esc 放弃。
 * 开着吸附时框的两个角都吸过去（按住 Ctrl 暂时不吸）。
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
      /** 指针现在的地方（文档坐标，没夹进页里） */
      readonly current: Point;
      /** 按着 Ctrl：暂时不吸 */
      readonly noSnap: boolean;
      /** 开始拖时算好的能吸的东西；没开吸附时没有 */
      readonly snapping?: SnapTargets;
    };

type Dragging = Extract<CropState, { kind: 'dragging' }>;

/** 裁剪后页面至少多大（pt）：ISO 32000-1 附录 C，页面的边长至少 3 个单位。 */
export const MIN_CROP = 3;

const idle: CropState = { kind: 'idle' };

/** 把文档坐标的点夹进这一页里。 */
function clampToPage(ctx: ToolContext, page: number, point: Point): Point {
  const r = ctx.layout.pageRect(page);
  return { x: clamp(point.x, r.x, r.x + r.width), y: clamp(point.y, r.y, r.y + r.height) };
}

/** 这一步能不能吸：开着吸附、开始拖时算过、没按 Ctrl。 */
function snapping(
  ctx: ToolContext,
  state: Dragging,
): { readonly targets: SnapTargets; readonly options: SnapContext } | null {
  return ctx.snap && state.snapping && !state.noSnap
    ? { targets: state.snapping, options: ctx.snap }
    : null;
}

/** 拖出来的框（文档坐标），夹在页里。 */
function cropBox(ctx: ToolContext, state: Dragging): Rect {
  const snap = snapping(ctx, state);
  const snapped = (p: Point) => (snap ? snapPoint(snap.targets, p, snap.options) : p);
  return rectFromPoints(
    clampToPage(ctx, state.page, snapped(state.start)),
    clampToPage(ctx, state.page, snapped(state.current)),
  );
}

function overlayOf(ctx: ToolContext, state: Dragging): ToolEffect {
  const box = cropBox(ctx, state);
  const snap = snapping(ctx, state);
  const lines = snap
    ? alignmentLines(snap.targets, box, [box.x, box.x + box.width], [box.y, box.y + box.height])
    : [];
  return {
    type: 'overlay',
    overlay: {
      crop: { page: ctx.layout.pageRect(state.page), rect: box },
      measure: { kind: 'size', width: box.width, height: box.height },
      ...(lines.length > 0 ? { snap: { lines, gaps: [] } } : {}),
    },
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
        // 整份文档不许调整页面：弹权限密码框，输对了再拖框
        if (documentRestriction(ctx, 'assemble') !== null) {
          return transition(state, { type: 'askPermission', need: 'assemble', page: hit.index });
        }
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
        const targets =
          state.kind === 'dragging' ? state.snapping : ctx.snap?.targets(state.page, []);
        const next: Dragging = {
          kind: 'dragging',
          page: state.page,
          start: state.start,
          current: event.doc,
          noSnap: event.ctrl,
          ...(targets ? { snapping: targets } : {}),
        };
        return transition<CropState>(next, overlayOf(ctx, next));
      }
      case 'pointerup': {
        if (state.kind !== 'dragging') return transition(idle);
        const box = cropBox(ctx, { ...state, current: event.doc, noSnap: event.ctrl });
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
        if (state.kind === 'idle') return { state, effects: selectionEffects(event, ctx) };
        // 按着、拖着裁剪框时：Esc 放弃这个框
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
  modifiers(state, keys, ctx) {
    if (state.kind !== 'dragging') return transition(state);
    const next = { ...state, noSnap: keys.ctrl ?? state.noSnap };
    return transition<CropState>(next, overlayOf(ctx, next));
  },
  cursor: (state, ctx) =>
    state.kind === 'idle' && documentRestriction(ctx, 'assemble') !== null
      ? 'not-allowed'
      : 'crosshair',
};
