import { describe, expect, it } from 'vitest';
import { linearHitTester } from '../document/hitTest';
import { PageLayout } from '../document/pageLayout';
import type { Point } from '../geometry';
import { eyedropperTool } from './eyedropperTool';
import type { EyedropperState } from './eyedropperTool';
import type { ToolContext, ToolEffect, ToolEvent, ToolPointerEvent } from './machine';

// 两页 200×100，页间距 12、四周留白 24：第 1 页在 (24, 24)，第 2 页在 (24, 136)；屏幕坐标和文档坐标一样
const layout = new PageLayout(
  [
    { width: 200, height: 100 },
    { width: 200, height: 100 },
  ],
  { gap: 12, margin: 24 },
);

const ctx: ToolContext = {
  view: { zoom: 1, x: 0, y: 0 },
  viewport: { width: 1000, height: 800 },
  layout,
  pages: [
    { index: 0, width: 200, height: 100, objects: [] },
    { index: 1, width: 200, height: 100, objects: [] },
  ],
  hitTester: linearHitTester,
  selection: ['a'],
  objectById: () => undefined,
  docToScreen: (p) => p,
  screenToDoc: (p) => p,
  options: { marqueeMode: 'intersect', nudgeStep: 0.35, dragThreshold: 4 },
};

function pointer(
  type: ToolPointerEvent['type'],
  at: Point,
  extra: Partial<ToolPointerEvent> = {},
): ToolPointerEvent {
  return { type, screen: at, doc: at, button: 0, shift: false, alt: false, ctrl: false, ...extra };
}

function run(events: readonly ToolEvent[]): { state: EyedropperState; effects: ToolEffect[] } {
  let state = eyedropperTool.initial();
  const effects: ToolEffect[] = [];
  for (const event of events) {
    const result = eyedropperTool.transition(state, event, ctx);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

describe('吸管工具', () => {
  it('在页上原地点一下：吸按下那一点（页面坐标）', () => {
    const { state, effects } = run([
      pointer('pointerdown', { x: 34, y: 146 }),
      pointer('pointermove', { x: 36, y: 147 }),
      pointer('pointerup', { x: 36, y: 147 }),
    ]);
    expect(state.kind).toBe('idle');
    expect(effects).toEqual([{ type: 'pickColor', page: 1, at: { x: 10, y: 10 }, alt: false }]);
  });

  it('按住 Alt 点：用到另一样', () => {
    const { effects } = run([
      pointer('pointerdown', { x: 30, y: 30 }, { alt: true }),
      pointer('pointerup', { x: 30, y: 30 }, { alt: true }),
    ]);
    expect(effects).toEqual([{ type: 'pickColor', page: 0, at: { x: 6, y: 6 }, alt: true }]);
  });

  it('页面外面按下、按下后拖开、按右键、按 Esc 都不吸', () => {
    for (const events of [
      [pointer('pointerdown', { x: 5, y: 5 }), pointer('pointerup', { x: 5, y: 5 })],
      [
        pointer('pointerdown', { x: 34, y: 34 }),
        pointer('pointermove', { x: 60, y: 34 }),
        pointer('pointerup', { x: 34, y: 34 }),
      ],
      [
        pointer('pointerdown', { x: 34, y: 34 }, { button: 2 }),
        pointer('pointerup', { x: 34, y: 34 }, { button: 2 }),
      ],
      [
        pointer('pointerdown', { x: 34, y: 34 }),
        { type: 'command', command: 'edit.deselect' } as const,
        pointer('pointerup', { x: 34, y: 34 }),
      ],
    ]) {
      expect(run(events).effects).toEqual([]);
    }
  });

  it('没按着时删除、取消选中照选择工具', () => {
    expect(run([{ type: 'command', command: 'edit.delete' }]).effects).toContainEqual({
      type: 'deleteObjects',
      ids: ['a'],
    });
  });
});
