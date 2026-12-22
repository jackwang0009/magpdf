import { MIN_BOX_PT } from '../document/textBox';
import type { PageObject } from '../document/types';
import { distance, rectFromPoints, translateRect } from '../geometry';
import type { Point, Rect } from '../geometry';
import { cssPxPerPt } from '../view/viewState';
import { transition } from './machine';
import type { ToolContext, ToolEffect, ToolMachine, ToolPointerEvent } from './machine';

/**
 * 文字工具（T）：点一下已有的文字，就地修改它；点在别处（空白、图片、线条、别的组件），就在那里新建文字；
 * 在那里按下拖出一个框，建有框的文本（方案 10.6）。状态机只认“点的是什么、拖出了多大的框”，开编辑框、建组件是
 * 控制器的事（副作用 `editText`、`newText`）。
 *
 * 按下的那一刻定下做什么，抬起时才做：按下和抬起相差不到 `dragThreshold` 算点。在已有的文字上按下拖出去的
 * 什么也不做（拖着平移、手滑拖了一下，不该冒出一个编辑框）。框太小（不到 2 mm）的当作点了一下。点在页面外面
 * 什么也不做。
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
    };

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

/** 从按下的地方到现在的框（页面坐标），不出这一页。 */
function draggedBox(
  ctx: ToolContext,
  state: Extract<TextToolState, { kind: 'dragging' }>,
  doc: Point,
): Rect {
  const page = ctx.layout.pageRect(state.page);
  const end = {
    x: Math.min(page.width, Math.max(0, doc.x - page.x)),
    y: Math.min(page.height, Math.max(0, doc.y - page.y)),
  };
  return rectFromPoints(state.start, end);
}

/** 拖框的虚线预览（文档坐标）。 */
function preview(
  ctx: ToolContext,
  state: Extract<TextToolState, { kind: 'dragging' }>,
  doc: Point,
): ToolEffect {
  const page = ctx.layout.pageRect(state.page);
  return {
    type: 'overlay',
    overlay: { box: translateRect(draggedBox(ctx, state, doc), page.x, page.y) },
  };
}

export const textTool: ToolMachine<TextToolState> = {
  id: 'text',
  initial: () => idle,
  transition(state, event, ctx) {
    switch (event.type) {
      case 'pointerdown':
        if (state.kind !== 'idle' || event.button !== 0) return transition(state);
        return transition<TextToolState>({
          kind: 'pressed',
          startScreen: event.screen,
          action: actionAt(ctx, event),
        });
      case 'pointermove': {
        if (state.kind === 'dragging') return transition(state, preview(ctx, state, event.doc));
        if (
          state.kind !== 'pressed' ||
          distance(state.startScreen, event.screen) < ctx.options.dragThreshold
        ) {
          return transition(state);
        }
        const { action } = state;
        if (action?.type !== 'newText') return transition(idle);
        const next: TextToolState = { kind: 'dragging', page: action.page, start: action.at };
        return transition(next, preview(ctx, next, event.doc));
      }
      case 'pointerup': {
        if (state.kind === 'dragging') {
          const box = draggedBox(ctx, state, event.doc);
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
        if (event.command !== 'edit.deselect') return transition(state);
        return cancel(state);
      case 'pointercancel':
      case 'cancel':
        return cancel(state);
    }
  },
  cursor: (state) => (state.kind === 'dragging' ? 'crosshair' : 'text'),
};

function cancel(state: TextToolState) {
  return state.kind === 'dragging'
    ? transition(idle, { type: 'overlay', overlay: null })
    : transition(idle);
}
