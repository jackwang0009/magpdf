import type { PageObject } from '../document/types';
import { distance } from '../geometry';
import type { Point } from '../geometry';
import { cssPxPerPt } from '../view/viewState';
import { transition } from './machine';
import type { ToolContext, ToolMachine, ToolPointerEvent } from './machine';

/**
 * 文字工具（T）：点一下已有的文字，就地修改它；点在别处（空白、图片、线条、别的组件），就在那里新建文字。
 * 状态机只认“点的是什么”，开编辑框、建组件是控制器的事（副作用 `editText`、`newText`）。
 *
 * 按下的那一刻定下做什么，抬起时才做：按下和抬起相差不到 `dragThreshold` 才算点，拖出去的不算（拖着平移、
 * 手滑拖了一下，都不该冒出一个编辑框）。点在页面外面什么也不做。
 */
export type TextToolState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'pressed';
      readonly startScreen: Point;
      /** 抬起时做的事；按在页面外面时为 null */
      readonly action: TextAction | null;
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
      case 'pointermove':
        if (
          state.kind === 'pressed' &&
          distance(state.startScreen, event.screen) >= ctx.options.dragThreshold
        ) {
          return transition(idle);
        }
        return transition(state);
      case 'pointerup':
        if (
          state.kind !== 'pressed' ||
          !state.action ||
          distance(state.startScreen, event.screen) >= ctx.options.dragThreshold
        ) {
          return transition(idle);
        }
        return transition(idle, state.action);
      case 'command':
        return event.command === 'edit.deselect' ? transition(idle) : transition(state);
      case 'pointercancel':
      case 'cancel':
        return transition(idle);
    }
  },
  cursor: () => 'text',
};
