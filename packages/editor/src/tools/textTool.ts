import { alignmentLines, snapPoint } from '../document/snapping';
import type { SnapContext, SnapTargets } from '../document/snapping';
import { MIN_BOX_PT } from '../document/textBox';
import type { PageObject } from '../document/types';
import { distance, rectFromPoints, translateRect } from '../geometry';
import type { Point, Rect } from '../geometry';
import { cssPxPerPt } from '../view/viewState';
import { documentRestriction } from '../store/pageAccess';
import { addBlockedUnder, transition } from './machine';
import type { ToolContext, ToolEffect, ToolMachine, ToolPointerEvent } from './machine';
import { selectionEffects } from './selectTool';

/**
 * 文字工具（T）：点一下已有的文字，就地修改它；点在别处（空白、图片、线条、别的组件），就在那里新建文字；
 * 在那里按下拖出一个框，建有框的文本（方案 10.6）。状态机只认“点的是什么、拖出了多大的框”，开编辑框、建组件是
 * 控制器的事（副作用 `editText`、`newText`）。
 *
 * 按下的那一刻定下做什么，抬起时才做：按下和抬起相差不到 `dragThreshold` 算点。在已有的文字上按下拖出去的
 * 什么也不做（拖着平移、手滑拖了一下，不该冒出一个编辑框）。框太小（不到 2 mm）的当作点了一下。点在页面外面
 * 什么也不做。
 *
 * 开着吸附时拖框的两个角都吸过去（按住 Ctrl 暂时不吸）；点一下不吸。
 */
export type TextToolState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'pressed';
      readonly startScreen: Point;
      /** 抬起时做的事；按在页面外面时为 null */
      readonly action: TextAction | null;
    }
  | {
      /** 正在拖框 */
      readonly kind: 'dragging';
      readonly page: number;
      /** 按下的地方（页面坐标） */
      readonly start: Point;
      /** 指针现在的地方（文档坐标） */
      readonly current: Point;
      /** 按着 Ctrl：暂时不吸 */
      readonly noSnap: boolean;
      /** 开始拖时算好的能吸的东西；没开吸附时没有 */
      readonly snapping?: SnapTargets;
    };

type Dragging = Extract<TextToolState, { kind: 'dragging' }>;

type TextAction =
  | { readonly type: 'editText'; readonly id: string }
  | { readonly type: 'newText'; readonly page: number; readonly at: Point };

/** 点选容差（px），和选择工具一样 */
const HIT_TOLERANCE_PX = 3;

const idle: TextToolState = { kind: 'idle' };

/** 文字工具能就地修改的对象：普通文字，和“文本”组件。 */
export function isEditableText(object: PageObject): boolean {
  return (
    object.type === 'text' || (object.type === 'component' && object.component?.kind === 'text')
  );
}

function actionAt(ctx: ToolContext, event: ToolPointerEvent): TextAction | null {
  const hit = ctx.layout.pageAtPoint(event.doc);
  if (!hit) return null;
  const page = ctx.pages[hit.index];
  const tolerance = HIT_TOLERANCE_PX / cssPxPerPt(ctx.view.zoom);
  const object = page ? ctx.hitTester.hitPoint(page, hit.local, tolerance) : null;
  if (object && isEditableText(object)) return { type: 'editText', id: object.id };
  return { type: 'newText', page: hit.index, at: hit.local };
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

/** 从按下的地方到现在的框（页面坐标），不出这一页。 */
function draggedBox(ctx: ToolContext, state: Dragging): Rect {
  const page = ctx.layout.pageRect(state.page);
  const snap = snapping(ctx, state);
  const snapped = (p: Point) => (snap ? snapPoint(snap.targets, p, snap.options) : p);
  const start = snapped({ x: page.x + state.start.x, y: page.y + state.start.y });
  const current = snapped(state.current);
  const inPage = (p: Point) => ({
    x: Math.min(page.width, Math.max(0, p.x - page.x)),
    y: Math.min(page.height, Math.max(0, p.y - page.y)),
  });
  return rectFromPoints(inPage(start), inPage(current));
}

/** 拖框的虚线预览（文档坐标），标框的大小。 */
function preview(ctx: ToolContext, state: Dragging): ToolEffect {
  const page = ctx.layout.pageRect(state.page);
  const box = translateRect(draggedBox(ctx, state), page.x, page.y);
  const snap = snapping(ctx, state);
  const lines = snap
    ? alignmentLines(snap.targets, box, [box.x, box.x + box.width], [box.y, box.y + box.height])
    : [];
  return {
    type: 'overlay',
    overlay: {
      box,
      measure: { kind: 'size', width: box.width, height: box.height },
      ...(lines.length > 0 ? { snap: { lines, gaps: [] } } : {}),
    },
  };
}

export const textTool: ToolMachine<TextToolState> = {
  id: 'text',
  initial: () => idle,
  transition(state, event, ctx) {
    switch (event.type) {
      case 'pointerdown': {
        if (state.kind !== 'idle' || event.button !== 0) return transition(state);
        const action = actionAt(ctx, event);
        // 要在连添加都不行的页上新建文字：点也好、拖框也好都不开始，说原因
        const blocked = action?.type === 'newText' ? ctx.addBlocked?.(action.page) : null;
        if (blocked) return transition(state, { type: 'status', message: blocked });
        // 整份文档不许修改：弹权限密码框，输对了在按下的地方新建（改已有的文字由 `editText` 那一步问）
        if (action?.type === 'newText' && documentRestriction(ctx, 'modify') !== null) {
          const { page } = action;
          return transition(state, { type: 'askPermission', need: 'modify', page, resume: action });
        }
        return transition<TextToolState>({
          kind: 'pressed',
          startScreen: event.screen,
          action,
        });
      }
      case 'pointermove': {
        if (state.kind === 'dragging') {
          const next = { ...state, current: event.doc, noSnap: event.ctrl };
          return transition<TextToolState>(next, preview(ctx, next));
        }
        if (
          state.kind !== 'pressed' ||
          distance(state.startScreen, event.screen) < ctx.options.dragThreshold
        ) {
          return transition(state);
        }
        const { action } = state;
        if (action?.type !== 'newText') return transition(idle);
        const targets = ctx.snap?.targets(action.page, []);
        const next: Dragging = {
          kind: 'dragging',
          page: action.page,
          start: action.at,
          current: event.doc,
          noSnap: event.ctrl,
          ...(targets ? { snapping: targets } : {}),
        };
        return transition<TextToolState>(next, preview(ctx, next));
      }
      case 'pointerup': {
        if (state.kind === 'dragging') {
          const box = draggedBox(ctx, { ...state, current: event.doc, noSnap: event.ctrl });
          const effect: ToolEffect =
            box.width < MIN_BOX_PT || box.height < MIN_BOX_PT
              ? { type: 'newText', page: state.page, at: state.start }
              : {
                  type: 'newText',
                  page: state.page,
                  at: { x: box.x, y: box.y },
                  box: { width: box.width, height: box.height },
                };
          return transition(idle, { type: 'overlay', overlay: null }, effect);
        }
        if (
          state.kind !== 'pressed' ||
          !state.action ||
          distance(state.startScreen, event.screen) >= ctx.options.dragThreshold
        ) {
          return transition(idle);
        }
        return transition(idle, state.action);
      }
      case 'command':
        if (state.kind === 'idle') return { state, effects: selectionEffects(event, ctx) };
        return event.command === 'edit.deselect' ? cancel(state) : transition(state);
      case 'pointercancel':
      case 'cancel':
        return cancel(state);
    }
  },
  modifiers(state, keys, ctx) {
    if (state.kind !== 'dragging') return transition(state);
    const next = { ...state, noSnap: keys.ctrl ?? state.noSnap };
    return transition<TextToolState>(next, preview(ctx, next));
  },
  cursor: (state, ctx, hover) => {
    if (state.kind === 'dragging') return 'crosshair';
    return addBlockedUnder(ctx, hover) ? 'not-allowed' : 'text';
  },
};

function cancel(state: TextToolState) {
  return state.kind === 'dragging'
    ? transition(idle, { type: 'overlay', overlay: null })
    : transition(idle);
}
