import { distance } from '../geometry';
import type { Point } from '../geometry';
import { transition } from './machine';
import type { ToolMachine } from './machine';
import { selectTool } from './selectTool';

/**
 * 吸管（I）：在页面上按下、原地松开，吸那里的颜色；按住 Alt 点，用到另一样（填充 ↔ 描边）。页面外面按下、按下后
 * 拖开都不算。吸到的颜色用在哪里由控制器决定。删除、微移、全选、取消选中照选择工具。
 */
export type EyedropperState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'pressed';
      readonly page: number;
      /** 按下的地方（页面坐标） */
      readonly at: Point;
      readonly startScreen: Point;
      readonly alt: boolean;
    };

const idle: EyedropperState = { kind: 'idle' };

export const eyedropperTool: ToolMachine<EyedropperState> = {
  id: 'eyedropper',
  initial: () => idle,
  transition(state, event, ctx) {
    switch (event.type) {
      case 'pointerdown': {
        if (state.kind !== 'idle' || event.button !== 0) return transition(state);
        const hit = ctx.layout.pageAtPoint(event.doc);
        if (!hit) return transition(state);
        const origin = ctx.layout.pageRect(hit.index);
        return transition<EyedropperState>({
          kind: 'pressed',
          page: hit.index,
          at: { x: event.doc.x - origin.x, y: event.doc.y - origin.y },
          startScreen: event.screen,
          alt: event.alt,
        });
      }
      case 'pointermove':
        if (
          state.kind === 'pressed' &&
          distance(state.startScreen, event.screen) >= ctx.options.dragThreshold
        ) {
          return transition(idle);
        }
        return transition(state);
      case 'pointerup':
        if (state.kind !== 'pressed') return transition(state);
        return transition(idle, {
          type: 'pickColor',
          page: state.page,
          at: state.at,
          alt: state.alt,
        });
      case 'command':
        if (state.kind === 'idle') {
          return {
            state,
            effects: selectTool.transition(selectTool.initial(), event, ctx).effects,
          };
        }
        return event.command === 'edit.deselect' ? transition(idle) : transition(state);
      case 'pointercancel':
      case 'cancel':
        return transition(idle);
    }
  },
  cursor: () => 'crosshair',
};
