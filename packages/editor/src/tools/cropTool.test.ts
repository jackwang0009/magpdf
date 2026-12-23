import { describe, expect, it } from 'vitest';
import { linearHitTester } from '../document/hitTest';
import { PageLayout } from '../document/pageLayout';
import { snapContext } from '../document/snapContext';
import type { Point } from '../geometry';
import { cropTool } from './cropTool';
import type { CropState } from './cropTool';
import type { ToolContext, ToolEffect, ToolEvent, ToolPointerEvent } from './machine';

// 两页 200×100，页间距 12、四周留白 24：第 1 页在 (24, 24)，第 2 页在 (24, 136)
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
  pages: [0, 1].map((index) => ({ index, width: 200, height: 100, objects: [] })),
  hitTester: linearHitTester,
  selection: [],
  objectById: () => undefined,
  docToScreen: (p) => p,
  screenToDoc: (p) => p,
  options: { marqueeMode: 'intersect', nudgeStep: 0.35, dragThreshold: 4 },
};

function pointer(type: ToolPointerEvent['type'], at: Point, button = 0): ToolPointerEvent {
  return { type, screen: at, doc: at, button, shift: false, alt: false, ctrl: false };
}

/** 依次发事件，返回最后的状态和全部副作用。 */
function run(events: readonly ToolEvent[]): { state: CropState; effects: ToolEffect[] } {
  let state = cropTool.initial();
  const effects: ToolEffect[] = [];
  for (const event of events) {
    const result = cropTool.transition(state, event, ctx);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const crops = (effects: readonly ToolEffect[]) => effects.filter((e) => e.type === 'cropPage');

describe('裁剪工具', () => {
  it('在页上拖出一个框：拖的时候画框，松开裁剪这一页（页面坐标）', () => {
    const { state, effects } = run([
      pointer('pointerdown', { x: 44, y: 34 }),
      pointer('pointermove', { x: 100, y: 80 }),
      pointer('pointerup', { x: 144, y: 94 }),
    ]);
    expect(state.kind).toBe('idle');
    const drawn = effects.find((e) => e.type === 'overlay' && e.overlay?.crop);
    expect(drawn).toEqual({
      type: 'overlay',
      overlay: {
        crop: {
          page: { x: 24, y: 24, width: 200, height: 100 },
          rect: { x: 44, y: 34, width: 56, height: 46 },
        },
        measure: { kind: 'size', width: 56, height: 46 },
      },
    });
    expect(effects.at(-2)).toEqual({ type: 'overlay', overlay: null });
    expect(crops(effects)).toEqual([
      { type: 'cropPage', page: 0, rect: { x: 20, y: 10, width: 100, height: 60 } },
    ]);
  });

  it('框只在按下去的那一页上，拖出页面时贴着页边', () => {
    const { effects } = run([
      pointer('pointerdown', { x: 124, y: 186 }),
      pointer('pointermove', { x: 400, y: 20 }),
      pointer('pointerup', { x: 400, y: 20 }),
    ]);
    // 第 2 页：右边贴到 x = 200，上边贴到 y = 0
    expect(crops(effects)).toEqual([
      { type: 'cropPage', page: 1, rect: { x: 100, y: 0, width: 100, height: 50 } },
    ]);
  });

  it('点一下、框太小、在页外按下、右键：都不裁', () => {
    const click = run([
      pointer('pointerdown', { x: 50, y: 50 }),
      pointer('pointerup', { x: 51, y: 51 }),
    ]);
    expect(crops(click.effects)).toEqual([]);
    const thin = run([
      pointer('pointerdown', { x: 50, y: 50 }),
      pointer('pointermove', { x: 150, y: 52 }),
      pointer('pointerup', { x: 150, y: 52 }),
    ]);
    expect(crops(thin.effects)).toEqual([]);
    expect(thin.effects.at(-1)).toEqual({ type: 'overlay', overlay: null });
    const outside = run([
      pointer('pointerdown', { x: 5, y: 5 }),
      pointer('pointermove', { x: 150, y: 80 }),
      pointer('pointerup', { x: 150, y: 80 }),
    ]);
    expect(outside.effects).toEqual([]);
    const right = run([
      pointer('pointerdown', { x: 50, y: 50 }, 2),
      pointer('pointermove', { x: 150, y: 80 }),
      pointer('pointerup', { x: 150, y: 80 }),
    ]);
    expect(right.effects).toEqual([]);
  });

  it('Esc、外部打断时放弃，框去掉', () => {
    for (const stop of [
      { type: 'command', command: 'edit.deselect' },
      { type: 'cancel' },
    ] as const) {
      const { state, effects } = run([
        pointer('pointerdown', { x: 50, y: 50 }),
        pointer('pointermove', { x: 150, y: 80 }),
        stop,
        pointer('pointerup', { x: 150, y: 80 }),
      ]);
      expect(state.kind).toBe('idle');
      expect(crops(effects)).toEqual([]);
      expect(effects.at(-1)).toEqual({ type: 'overlay', overlay: null });
    }
  });
});

describe('裁剪工具：吸附', () => {
  it('框的两个角吸到页边，拖到一半按下 Ctrl 马上不吸', () => {
    const snapping: ToolContext = {
      ...ctx,
      snap: snapContext({
        layout,
        pages: ctx.pages,
        zoom: 1,
        to: { page: true, objects: true, guides: true, grid: true },
      }),
    };
    const step = (state: CropState, event: ToolEvent) =>
      cropTool.transition(state, event, snapping);
    const pressed = step(cropTool.initial(), pointer('pointerdown', { x: 26, y: 28 }));
    const dragged = step(pressed.state, pointer('pointermove', { x: 221, y: 90 }));
    expect(dragged.effects[0]).toMatchObject({
      overlay: { crop: { rect: { x: 24, y: 24, width: 200, height: 66 } } },
    });
    const held = cropTool.modifiers!(
      dragged.state,
      { shift: false, alt: false, ctrl: true },
      snapping,
    );
    expect(held.effects[0]).toMatchObject({
      overlay: { crop: { rect: { x: 26, y: 28, width: 195, height: 62 } } },
    });
    const up = step(dragged.state, pointer('pointerup', { x: 221, y: 90 }));
    expect(up.effects.at(-1)).toMatchObject({
      type: 'cropPage',
      rect: { x: 0, y: 0, width: 200, height: 66 },
    });
  });
});
