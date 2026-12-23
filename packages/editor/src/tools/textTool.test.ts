import { describe, expect, it } from 'vitest';
import { linearHitTester } from '../document/hitTest';
import { PageLayout } from '../document/pageLayout';
import { snapContext } from '../document/snapContext';
import { COMPONENT_DEFAULTS } from '../document/components';
import type { PageObject, PageSnapshot } from '../document/types';
import type { Point } from '../geometry';
import type { ToolContext, ToolEffect, ToolEvent, ToolPointerEvent } from './machine';
import { textTool } from './textTool';
import type { TextToolState } from './textTool';

// 两页 200×100，页间距 12、四周留白 24：第 1 页在 (24, 24)，第 2 页在 (24, 136)
const layout = new PageLayout(
  [
    { width: 200, height: 100 },
    { width: 200, height: 100 },
  ],
  { gap: 12, margin: 24 },
);

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

/** 第 1 页上的对象，页面坐标 */
const objects: PageObject[] = [
  // 铺满整页的白底：点不中（`pickable: false`）
  { id: 'bg', type: 'path', name: '底', bbox: box(0, 0, 200, 100), pickable: false },
  { id: 'text', type: 'text', name: '文字', bbox: box(10, 10, 60, 12) },
  {
    id: 'comp',
    type: 'component',
    name: '文本',
    bbox: box(100, 10, 50, 12),
    component: { kind: 'text', values: COMPONENT_DEFAULTS.text },
  },
  {
    id: 'bars',
    type: 'component',
    name: 'Code 128',
    bbox: box(10, 40, 60, 20),
    component: { kind: 'code128', values: COMPONENT_DEFAULTS.code128 },
  },
  { id: 'path', type: 'path', name: '框', bbox: box(100, 40, 50, 20) },
  { id: 'image', type: 'image', name: '图', bbox: box(150, 70, 40, 25) },
  { id: 'locked', type: 'text', name: '锁定的文字', bbox: box(10, 75, 60, 12), locked: true },
];

function contextAt(zoom = 1): ToolContext {
  const pages: PageSnapshot[] = [
    { index: 0, width: 200, height: 100, objects },
    { index: 1, width: 200, height: 100, objects: [] },
  ];
  return {
    view: { zoom, x: 0, y: 0 },
    viewport: { width: 1000, height: 800 },
    layout,
    pages,
    hitTester: linearHitTester,
    selection: [],
    objectById: () => undefined,
    docToScreen: (p) => p,
    screenToDoc: (p) => p,
    options: { marqueeMode: 'intersect', nudgeStep: 0.35, dragThreshold: 4 },
  };
}

/** 页内坐标 → 文档坐标（第 1 页在 (24, 24)） */
const onFirst = (x: number, y: number): Point => ({ x: 24 + x, y: 24 + y });

function pointer(type: ToolPointerEvent['type'], at: Point, button = 0): ToolPointerEvent {
  return { type, screen: at, doc: at, button, shift: false, alt: false, ctrl: false };
}

/** 依次发事件，返回最后的状态和全部副作用。 */
function run(
  events: readonly ToolEvent[],
  ctx = contextAt(),
): { state: TextToolState; effects: ToolEffect[] } {
  let state = textTool.initial();
  const effects: ToolEffect[] = [];
  for (const event of events) {
    const result = textTool.transition(state, event, ctx);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const click = (at: Point, ctx = contextAt()) =>
  run([pointer('pointerdown', at), pointer('pointerup', at)], ctx);

describe('文字工具：点已有的文字', () => {
  it('点普通文字：抬起时要求就地修改它，按下时还什么都不做', () => {
    const down = run([pointer('pointerdown', onFirst(30, 16))]);
    expect(down.effects).toEqual([]);
    expect(down.state.kind).toBe('pressed');
    const { state, effects } = click(onFirst(30, 16));
    expect(effects).toEqual([{ type: 'editText', id: 'text' }]);
    expect(state.kind).toBe('idle');
  });

  it('点“文本”组件：一样就地修改', () => {
    expect(click(onFirst(120, 16)).effects).toEqual([{ type: 'editText', id: 'comp' }]);
  });

  it('点选的容差是 3 个屏幕像素，按缩放换成 pt', () => {
    // 100% 下 1 pt = 4/3 px，3 px = 2.25 pt：文字的右边缘在 x = 70
    expect(click(onFirst(72, 16)).effects).toEqual([{ type: 'editText', id: 'text' }]);
    expect(click(onFirst(73, 16)).effects).toEqual([
      { type: 'newText', page: 0, at: { x: 73, y: 16 } },
    ]);
    // 放大到 400%：3 px = 0.5625 pt，差 1 pt 就点不中了
    expect(click(onFirst(71, 16), contextAt(4)).effects).toEqual([
      { type: 'newText', page: 0, at: { x: 71, y: 16 } },
    ]);
  });
});

describe('文字工具：点在别处新建文字', () => {
  it('点空白处：在那一点新建，点是页面坐标', () => {
    expect(click(onFirst(40, 30)).effects).toEqual([
      { type: 'newText', page: 0, at: { x: 40, y: 30 } },
    ]);
  });

  it('白底（点不中的对象）上也是空白；第 2 页上按第 2 页的坐标', () => {
    expect(click(onFirst(5, 95)).effects).toEqual([
      { type: 'newText', page: 0, at: { x: 5, y: 95 } },
    ]);
    expect(click({ x: 24 + 50, y: 136 + 20 }).effects).toEqual([
      { type: 'newText', page: 1, at: { x: 50, y: 20 } },
    ]);
  });

  it('点在图片、线条、别的组件上：也是新建，不动它们', () => {
    for (const [x, y] of [
      [170, 80],
      [120, 50],
      [30, 50],
    ] as const) {
      expect(click(onFirst(x, y)).effects).toEqual([{ type: 'newText', page: 0, at: { x, y } }]);
    }
  });

  it('锁定的文字点不中，当作空白', () => {
    // 引擎文档里“锁定”是界面这边记的，传给工具的页面上对象带 locked
    expect(click(onFirst(30, 80)).effects).toEqual([
      { type: 'newText', page: 0, at: { x: 30, y: 80 } },
    ]);
  });

  it('点在页面外面（页间距、页外）：什么也不做', () => {
    expect(click({ x: 10, y: 10 }).effects).toEqual([]);
    expect(click({ x: 24 + 100, y: 24 + 100 + 6 }).effects).toEqual([]);
    expect(click({ x: 24 + 300, y: 60 }).effects).toEqual([]);
  });
});

describe('文字工具：不算点的情况', () => {
  it('按下之后拖出去（超过拖动阈值）：什么也不做，之后抬起也不做', () => {
    const { state, effects } = run([
      pointer('pointerdown', onFirst(30, 16)),
      pointer('pointermove', onFirst(60, 40)),
      pointer('pointerup', onFirst(60, 40)),
    ]);
    expect(effects).toEqual([]);
    expect(state.kind).toBe('idle');
  });

  it('手抖了一点（没超过阈值）还是点', () => {
    const { effects } = run([
      pointer('pointerdown', onFirst(30, 16)),
      pointer('pointermove', onFirst(32, 17)),
      pointer('pointerup', onFirst(32, 17)),
    ]);
    expect(effects).toEqual([{ type: 'editText', id: 'text' }]);
  });

  it('抬起时已经离开按下的地方很远：不算点', () => {
    const { effects } = run([
      pointer('pointerdown', onFirst(30, 16)),
      pointer('pointerup', onFirst(90, 16)),
    ]);
    expect(effects).toEqual([]);
  });

  it('只认左键；中键、右键按下不进入按下状态', () => {
    for (const button of [1, 2]) {
      const { state, effects } = run([
        pointer('pointerdown', onFirst(40, 30), button),
        pointer('pointerup', onFirst(40, 30), button),
      ]);
      expect(effects).toEqual([]);
      expect(state.kind).toBe('idle');
    }
  });

  it('按下之后被取消（pointercancel、切工具、Esc）：抬起不再做事', () => {
    const cancels: ToolEvent[] = [
      pointer('pointercancel', onFirst(40, 30)),
      { type: 'cancel' },
      { type: 'command', command: 'edit.deselect' },
    ];
    for (const cancel of cancels) {
      const { state, effects } = run([
        pointer('pointerdown', onFirst(40, 30)),
        cancel,
        pointer('pointerup', onFirst(40, 30)),
      ]);
      expect(state.kind).toBe('idle');
      expect(effects).toEqual([]);
    }
  });

  it('没按下就抬起、别的快捷键：什么也不做', () => {
    expect(run([pointer('pointerup', onFirst(40, 30))]).effects).toEqual([]);
    const { state } = run([
      pointer('pointerdown', onFirst(40, 30)),
      { type: 'command', command: 'edit.nudgeLeft' },
    ]);
    expect(state.kind).toBe('pressed');
  });
});

describe('文字工具：拖框', () => {
  const drag = (from: Point, to: Point) =>
    run([pointer('pointerdown', from), pointer('pointermove', to), pointer('pointerup', to)]);

  it('在空白处拖出框：拖动中画虚线框，抬起时按框新建，点是框的左上角', () => {
    const moving = run([
      pointer('pointerdown', onFirst(40, 30)),
      pointer('pointermove', onFirst(100, 55)),
    ]);
    expect(moving.state.kind).toBe('dragging');
    // 预览是文档坐标，标框的大小
    const drawn = {
      type: 'overlay',
      overlay: { box: box(64, 54, 60, 25), measure: { kind: 'size', width: 60, height: 25 } },
    };
    expect(moving.effects).toEqual([drawn]);
    expect(drag(onFirst(40, 30), onFirst(100, 55)).effects).toEqual([
      drawn,
      { type: 'overlay', overlay: null },
      { type: 'newText', page: 0, at: { x: 40, y: 30 }, box: { width: 60, height: 25 } },
    ]);
  });

  it('往左上拖：左上角还是框的左上角；拖出页面的部分不要', () => {
    expect(drag(onFirst(100, 55), onFirst(40, 30)).effects.at(-1)).toEqual({
      type: 'newText',
      page: 0,
      at: { x: 40, y: 30 },
      box: { width: 60, height: 25 },
    });
    expect(drag(onFirst(150, 60), onFirst(260, 200)).effects.at(-1)).toEqual({
      type: 'newText',
      page: 0,
      at: { x: 150, y: 60 },
      box: { width: 50, height: 40 },
    });
  });

  it('框太小（宽或高不到 2 mm）当作在按下的地方点了一下', () => {
    for (const to of [onFirst(46, 31), onFirst(100, 35)]) {
      expect(drag(onFirst(40, 30), to).effects.at(-1)).toEqual({
        type: 'newText',
        page: 0,
        at: { x: 40, y: 30 },
      });
    }
  });

  it('拖到一半按 Esc、切工具：虚线框撤掉，抬起不建', () => {
    const cancels: ToolEvent[] = [
      pointer('pointercancel', onFirst(100, 55)),
      { type: 'cancel' },
      { type: 'command', command: 'edit.deselect' },
    ];
    for (const cancel of cancels) {
      const { state, effects } = run([
        pointer('pointerdown', onFirst(40, 30)),
        pointer('pointermove', onFirst(100, 55)),
        cancel,
        pointer('pointerup', onFirst(100, 55)),
      ]);
      expect(state.kind).toBe('idle');
      expect(effects.at(-1)).toEqual({ type: 'overlay', overlay: null });
    }
  });

  it('拖框中光标是十字', () => {
    const { state } = run([
      pointer('pointerdown', onFirst(40, 30)),
      pointer('pointermove', onFirst(100, 55)),
    ]);
    expect(textTool.cursor(state, contextAt(), null)).toBe('crosshair');
  });
});

describe('文字工具：光标', () => {
  it('一直是 I 形', () => {
    const ctx = contextAt();
    expect(textTool.cursor(textTool.initial(), ctx, null)).toBe('text');
    expect(textTool.cursor(textTool.initial(), ctx, onFirst(30, 16))).toBe('text');
  });
});

describe('文字工具：拖框时吸附', () => {
  const snapping = (): ToolContext => {
    const ctx = contextAt();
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

  it('框的两个角吸过去，按住 Ctrl 不吸，点一下不吸', () => {
    // 第 1 页从 (24, 24) 起，文字对象占页面坐标 (10, 10) 宽 60、高 12
    const drag = (ctrl = false) =>
      run(
        [
          { ...pointer('pointerdown', onFirst(72, 40)), ctrl },
          { ...pointer('pointermove', onFirst(197, 70)), ctrl },
          { ...pointer('pointerup', onFirst(197, 70)), ctrl },
        ],
        snapping(),
      ).effects.at(-1);
    expect(drag()).toEqual({
      type: 'newText',
      page: 0,
      at: { x: 70, y: 40 },
      box: { width: 130, height: 30 },
    });
    expect(drag(true)).toMatchObject({ at: { x: 72, y: 40 }, box: { width: 125 } });
    const click = run(
      [pointer('pointerdown', onFirst(72, 40)), pointer('pointerup', onFirst(72, 40))],
      snapping(),
    );
    expect(click.effects.at(-1)).toMatchObject({ type: 'newText', at: { x: 72, y: 40 } });
  });
});
