import { describe, expect, it } from 'vitest';
import { linearHitTester } from '../document/hitTest';
import { PageLayout } from '../document/pageLayout';
import { snapContext } from '../document/snapContext';
import type { PageObject } from '../document/types';
import type { Point } from '../geometry';
import type { ToolContext, ToolEffect, ToolEvent, ToolPointerEvent } from './machine';
import { shapeTool } from './shapeTool';
import type { ShapeState } from './shapeTool';

// 两页 200×100，页间距 12、四周留白 24：第 1 页在 (24, 24)，第 2 页在 (24, 136)；屏幕坐标和文档坐标一样
const layout = new PageLayout(
  [
    { width: 200, height: 100 },
    { width: 200, height: 100 },
  ],
  { gap: 12, margin: 24 },
);
const line: PageObject = {
  id: 'l',
  type: 'path',
  name: '线',
  bbox: { x: 10, y: 10, width: 50, height: 0 },
};

function context(extra: Partial<ToolContext> = {}): ToolContext {
  return {
    view: { zoom: 1, x: 0, y: 0 },
    viewport: { width: 1000, height: 800 },
    layout,
    pages: [
      { index: 0, width: 200, height: 100, objects: [line] },
      { index: 1, width: 200, height: 100, objects: [] },
    ],
    hitTester: linearHitTester,
    selection: [],
    objectById: (id) =>
      id === 'l'
        ? { page: 0, object: line, docRect: { x: 34, y: 34, width: 50, height: 0 } }
        : undefined,
    docToScreen: (p) => p,
    screenToDoc: (p) => p,
    options: { marqueeMode: 'intersect', nudgeStep: 0.35, dragThreshold: 4 },
    ...extra,
  };
}

function pointer(
  type: ToolPointerEvent['type'],
  at: Point,
  extra: Partial<ToolPointerEvent> = {},
): ToolPointerEvent {
  return { type, screen: at, doc: at, button: 0, shift: false, alt: false, ctrl: false, ...extra };
}

/** 依次发事件，返回最后的状态和全部副作用。 */
function run(
  events: readonly ToolEvent[],
  ctx = context(),
  start: ShapeState = shapeTool.initial(),
): { state: ShapeState; effects: ToolEffect[] } {
  let state = start;
  const effects: ToolEffect[] = [];
  for (const event of events) {
    const result = shapeTool.transition(state, event, ctx);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const inserted = (effects: readonly ToolEffect[]) =>
  effects.filter((e) => e.type === 'insertShape');
const overlays = (effects: readonly ToolEffect[]) =>
  effects.flatMap((e) => (e.type === 'overlay' ? [e.overlay] : []));

describe('形状工具', () => {
  it('在页上拖一下：拖的时候画预览，松开画一个形状（页面坐标）', () => {
    const { state, effects } = run([
      pointer('pointerdown', { x: 44, y: 34 }),
      pointer('pointermove', { x: 100, y: 80 }),
      pointer('pointerup', { x: 124, y: 94 }),
    ]);
    expect(state.kind).toBe('idle');
    expect(overlays(effects)).toEqual([
      {
        shape: { kind: 'rect', from: { x: 44, y: 34 }, to: { x: 100, y: 80 } },
        measure: { kind: 'size', width: 56, height: 46 },
      },
      null,
    ]);
    expect(inserted(effects)).toEqual([
      {
        type: 'insertShape',
        page: 0,
        shape: 'rect',
        from: { x: 20, y: 10 },
        to: { x: 100, y: 70 },
      },
    ]);
  });

  it('形状跟着选项栏里的走；在第 2 页上画，坐标相对第 2 页', () => {
    const { effects } = run(
      [
        pointer('pointerdown', { x: 34, y: 146 }),
        pointer('pointermove', { x: 80, y: 180 }),
        pointer('pointerup', { x: 80, y: 180 }),
      ],
      context({ shapeKind: 'ellipse' }),
    );
    expect(inserted(effects)).toEqual([
      {
        type: 'insertShape',
        page: 1,
        shape: 'ellipse',
        from: { x: 10, y: 10 },
        to: { x: 56, y: 44 },
      },
    ]);
  });

  it('从页面外面开始拖不算；拖出页面时贴着页边', () => {
    const outside = run([
      pointer('pointerdown', { x: 10, y: 10 }),
      pointer('pointermove', { x: 100, y: 80 }),
      pointer('pointerup', { x: 100, y: 80 }),
    ]);
    expect(outside.effects).toEqual([]);
    const clamped = run([
      pointer('pointerdown', { x: 44, y: 34 }),
      pointer('pointermove', { x: 500, y: 500 }),
      pointer('pointerup', { x: 500, y: 500 }),
    ]);
    expect(inserted(clamped.effects)[0]).toMatchObject({ page: 0, to: { x: 200, y: 100 } });
  });

  it('太小的不算：点一下、拖出不到 3 像素的框、直线长度不到 3 像素', () => {
    for (const [kind, end] of [
      ['rect', { x: 44, y: 34 }],
      ['rect', { x: 100, y: 36 }],
      ['ellipse', { x: 46, y: 80 }],
      ['line', { x: 45, y: 35 }],
    ] as const) {
      const { effects } = run(
        [
          pointer('pointerdown', { x: 44, y: 34 }),
          pointer('pointermove', end),
          pointer('pointerup', end),
        ],
        context({ shapeKind: kind }),
      );
      expect(inserted(effects)).toEqual([]);
    }
    // 水平的直线高是 0，长度够就算
    const flat = run(
      [
        pointer('pointerdown', { x: 44, y: 34 }),
        pointer('pointermove', { x: 80, y: 34 }),
        pointer('pointerup', { x: 80, y: 34 }),
      ],
      context({ shapeKind: 'line' }),
    );
    expect(inserted(flat.effects)).toHaveLength(1);
  });

  it('拖到一半按下、放开 Shift、Alt 立刻生效，不用动鼠标', () => {
    const ctx = context();
    let state = run(
      [pointer('pointerdown', { x: 100, y: 60 }), pointer('pointermove', { x: 130, y: 70 })],
      ctx,
    ).state;
    const shift = shapeTool.modifiers!(state, { shift: true, alt: false }, ctx);
    state = shift.state;
    expect(shift.effects).toEqual([
      {
        type: 'overlay',
        overlay: {
          shape: { kind: 'rect', from: { x: 100, y: 60 }, to: { x: 130, y: 90 } },
          measure: { kind: 'size', width: 30, height: 30 },
        },
      },
    ]);
    const alt = shapeTool.modifiers!(state, { shift: false, alt: true }, ctx);
    expect(overlays(alt.effects)).toEqual([
      {
        shape: { kind: 'rect', from: { x: 70, y: 50 }, to: { x: 130, y: 70 } },
        measure: { kind: 'size', width: 60, height: 20 },
      },
    ]);
    // 闲着时按键不产生任何东西
    expect(
      shapeTool.modifiers!(shapeTool.initial(), { shift: true, alt: true }, ctx).effects,
    ).toEqual([]);
  });

  it('松开时用松开那一刻的修饰键', () => {
    const { effects } = run([
      pointer('pointerdown', { x: 100, y: 60 }),
      pointer('pointermove', { x: 130, y: 70 }),
      pointer('pointerup', { x: 130, y: 70 }, { shift: true }),
    ]);
    expect(inserted(effects)[0]).toMatchObject({ from: { x: 76, y: 36 }, to: { x: 106, y: 66 } });
  });

  it('Esc、失焦放弃正在画的，不画东西', () => {
    for (const cancel of [
      { type: 'command', command: 'edit.deselect' },
      { type: 'cancel' },
    ] as const) {
      const { state, effects } = run([
        pointer('pointerdown', { x: 44, y: 34 }),
        pointer('pointermove', { x: 100, y: 80 }),
        cancel,
        pointer('pointerup', { x: 100, y: 80 }),
      ]);
      expect(state.kind).toBe('idle');
      expect(overlays(effects).at(-1)).toBeNull();
      expect(inserted(effects)).toEqual([]);
    }
  });

  it('没在画的时候删除、微移、取消选中照选择工具：画完的东西马上能删、能挪', () => {
    const ctx = context({ selection: ['l'] });
    expect(run([{ type: 'command', command: 'edit.delete' }], ctx).effects).toEqual([
      { type: 'deleteObjects', ids: ['l'] },
    ]);
    expect(run([{ type: 'command', command: 'edit.nudgeRight' }], ctx).effects).toEqual([
      { type: 'moveObjects', ids: ['l'], dx: 0.35, dy: 0 },
    ]);
    expect(run([{ type: 'command', command: 'edit.deselect' }], ctx).effects).toEqual([
      { type: 'setSelection', ids: [] },
    ]);
  });

  it('右键、按着时的第二个指针不开始画', () => {
    expect(run([pointer('pointerdown', { x: 44, y: 34 }, { button: 2 })]).state.kind).toBe('idle');
    const { state } = run([
      pointer('pointerdown', { x: 44, y: 34 }),
      pointer('pointerdown', { x: 90, y: 90 }),
    ]);
    expect(state).toMatchObject({ kind: 'pressed', start: { x: 44, y: 34 } });
  });
});

describe('形状工具：吸附', () => {
  const snapping = (extra: Partial<ToolContext> = {}) => {
    const ctx = context(extra);
    return {
      ...ctx,
      snap: snapContext({
        layout,
        pages: ctx.pages,
        zoom: 1,
        to: { page: true, objects: true, guides: true, grid: true },
      }),
    };
  };
  const drawn = (from: Point, to: Point, keys: Partial<ToolPointerEvent> = {}, ctx = snapping()) =>
    inserted(
      run(
        [
          pointer('pointerdown', from, keys),
          pointer('pointermove', to, keys),
          pointer('pointerup', to, keys),
        ],
        ctx,
      ).effects,
    )[0];

  it('按下的点、拖到的点都吸到页面和对象上；按住 Ctrl 不吸', () => {
    // 第 1 页从 (24, 24) 起；线的外框是 (34, 34) 宽 50、高 0
    expect(drawn({ x: 36, y: 26 }, { x: 222, y: 122 })).toMatchObject({
      from: { x: 10, y: 0 },
      to: { x: 200, y: 100 },
    });
    expect(drawn({ x: 36, y: 26 }, { x: 222, y: 122 }, { ctrl: true })).toMatchObject({
      from: { x: 12, y: 2 },
      to: { x: 198, y: 98 },
    });
  });

  it('画正方形时吸一条边，另一条照边长', () => {
    // 竖着拖了 37，下边离页面中线 74 差 3：吸住以后边长是 34
    expect(drawn({ x: 100, y: 40 }, { x: 119, y: 77 }, { shift: true })).toMatchObject({
      from: { x: 76, y: 16 },
      to: { x: 110, y: 50 },
    });
  });

  it('画水平线时只沿线的方向吸', () => {
    const ctx = snapping({ shapeKind: 'line' });
    expect(drawn({ x: 100, y: 60 }, { x: 222, y: 62 }, { shift: true }, ctx)).toMatchObject({
      from: { x: 76, y: 36 },
      to: { x: 200, y: 36 },
    });
  });

  it('拖到一半按下 Ctrl 马上不吸', () => {
    const ctx = snapping();
    const dragging = run(
      [pointer('pointerdown', { x: 100, y: 60 }), pointer('pointermove', { x: 222, y: 80 })],
      ctx,
    );
    expect(overlays(dragging.effects).at(-1)?.shape?.to.x).toBe(224);
    const held = shapeTool.modifiers!(
      dragging.state,
      { shift: false, alt: false, ctrl: true },
      ctx,
    );
    expect(overlays(held.effects).at(-1)?.shape?.to.x).toBe(222);
  });
});
