import { describe, expect, it } from 'vitest';
import { linearHitTester } from '../document/hitTest';
import { PageLayout } from '../document/pageLayout';
import { snapContext } from '../document/snapContext';
import type { SnapToggles } from '../document/snapContext';
import type { PageObject, PageSnapshot } from '../document/types';
import { A4 } from '../document/types';
import { mmToPt } from '../geometry';
import type { Point, Rect } from '../geometry';
import { cssPxPerPt } from '../view/viewState';
import type { ViewState } from '../view/viewState';
import { ROTATE_CURSOR } from './cursors';
import { hasFrozenObject } from './machine';
import type { ToolContext, ToolEffect, ToolPointerEvent } from './machine';
import { NUDGE_STEP_PT, selectTool } from './selectTool';
import type { SelectState } from './selectTool';

function obj(id: string, x: number, y: number, w = 40, h = 20): PageObject {
  return {
    id,
    type: 'text',
    name: id,
    bbox: { x, y, width: w, height: h },
    appearance: { kind: 'rect', fill: '#000' },
  };
}

const page: PageSnapshot = {
  index: 0,
  width: A4.width,
  height: A4.height,
  objects: [obj('a', 20, 20), obj('b', 200, 20)],
};
const layout = new PageLayout([A4]);
const view: ViewState = { zoom: 1, x: 0, y: 0 };
const pageOrigin = layout.pageRect(0);

function context(
  selection: readonly string[] = [],
  pages: readonly PageSnapshot[] = [page],
): ToolContext {
  const objects = new Map<string, Rect>();
  const byId = new Map<string, PageObject>();
  for (const o of pages[0]!.objects) {
    objects.set(o.id, {
      x: o.bbox.x + pageOrigin.x,
      y: o.bbox.y + pageOrigin.y,
      width: o.bbox.width,
      height: o.bbox.height,
    });
    byId.set(o.id, o);
  }
  const s = cssPxPerPt(view.zoom);
  return {
    view,
    viewport: { width: 1200, height: 900 },
    layout,
    pages,
    hitTester: linearHitTester,
    selection,
    objectById: (id) => {
      const object = byId.get(id);
      const rect = objects.get(id);
      return object && rect ? { page: 0, object, docRect: rect } : undefined;
    },
    docToScreen: (p) => ({ x: (p.x - view.x) * s, y: (p.y - view.y) * s }),
    screenToDoc: (p) => ({ x: view.x + p.x / s, y: view.y + p.y / s }),
    options: { marqueeMode: 'intersect', nudgeStep: NUDGE_STEP_PT, dragThreshold: 4 },
  };
}

function pointer(
  type: ToolPointerEvent['type'],
  doc: Point,
  extra: Partial<ToolPointerEvent> = {},
): ToolPointerEvent {
  const ctx = context();
  return {
    type,
    doc,
    screen: ctx.docToScreen(doc),
    button: 0,
    shift: false,
    alt: false,
    ctrl: false,
    ...extra,
  };
}

/** 依次执行事件，返回最终状态与全部副作用 */
function run(
  start: SelectState,
  events: Parameters<typeof selectTool.transition>[1][],
  ctx = context(),
) {
  let state = start;
  const effects: ToolEffect[] = [];
  for (const event of events) {
    const result = selectTool.transition(state, event, ctx);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const center = (id: string) => {
  const o = page.objects.find((p) => p.id === id)!;
  return { x: pageOrigin.x + o.bbox.x + 5, y: pageOrigin.y + o.bbox.y + 5 };
};

describe('选择工具状态机', () => {
  it('点击选中，点空白取消选中', () => {
    const click = run({ kind: 'idle' }, [
      pointer('pointerdown', center('a')),
      pointer('pointerup', center('a')),
    ]);
    expect(click.state.kind).toBe('idle');
    expect(click.effects).toContainEqual({ type: 'setSelection', ids: ['a'] });

    const blank = run(
      { kind: 'idle' },
      [pointer('pointerdown', { x: pageOrigin.x + 300, y: pageOrigin.y + 300 })],
      context(['a']),
    );
    expect(blank.effects[0]).toEqual({ type: 'setSelection', ids: [] });
  });

  it('Shift 点击加选，再 Shift 点击取消', () => {
    const add = run(
      { kind: 'idle' },
      [pointer('pointerdown', center('b'), { shift: true })],
      context(['a']),
    );
    expect(add.effects).toContainEqual({ type: 'setSelection', ids: ['a', 'b'] });

    const remove = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', center('b'), { shift: true }),
        pointer('pointerup', center('b'), { shift: true }),
      ],
      context(['a', 'b']),
    );
    expect(remove.effects).toContainEqual({ type: 'setSelection', ids: ['a'] });
  });

  it('框选：相交选中的对象，叠加 Shift 保留原选区', () => {
    const start = pointer('pointerdown', { x: pageOrigin.x + 10, y: pageOrigin.y + 10 });
    const move = pointer('pointermove', { x: pageOrigin.x + 100, y: pageOrigin.y + 80 });
    const up = pointer('pointerup', { x: pageOrigin.x + 100, y: pageOrigin.y + 80 });
    const result = run({ kind: 'idle' }, [start, move, up]);
    expect(result.state.kind).toBe('idle');
    expect(result.effects).toContainEqual({ type: 'setSelection', ids: ['a'] });
    expect(result.effects.some((e) => e.type === 'overlay' && e.overlay?.marquee)).toBe(true);
  });

  it('拖动移动：提交位移副作用，预览不进状态', () => {
    const from = center('a');
    const to = { x: from.x + 30, y: from.y + 40 };
    const result = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', to), pointer('pointerup', to)],
      context(['a']),
    );
    expect(result.effects).toContainEqual({ type: 'moveObjects', ids: ['a'], dx: 30, dy: 40 });
    expect(result.state).toEqual({ kind: 'idle' });
  });

  it('移动中的预览矩形跟着指针走', () => {
    const from = center('a');
    const result = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', { x: from.x + 10, y: from.y + 10 })],
      context(['a']),
    );
    const overlay = result.effects.find((e) => e.type === 'overlay');
    expect(
      overlay && overlay.type === 'overlay' ? overlay.overlay?.preview?.get('a') : null,
    ).toMatchObject({
      x: pageOrigin.x + 30,
      y: pageOrigin.y + 30,
    });
  });

  it('方向键微移 0.1 mm，Shift 十倍，没有选中时不产生副作用', () => {
    expect(NUDGE_STEP_PT).toBeCloseTo(mmToPt(0.1), 6);
    const one = run(
      { kind: 'idle' },
      [{ type: 'command', command: 'edit.nudgeRight' }],
      context(['a']),
    );
    expect(one.effects[0]).toEqual({ type: 'moveObjects', ids: ['a'], dx: NUDGE_STEP_PT, dy: 0 });
    const large = run(
      { kind: 'idle' },
      [{ type: 'command', command: 'edit.nudgeUpLarge' }],
      context(['a']),
    );
    expect(large.effects[0]).toEqual({
      type: 'moveObjects',
      ids: ['a'],
      dx: 0,
      dy: -NUDGE_STEP_PT * 10,
    });
    const none = run({ kind: 'idle' }, [{ type: 'command', command: 'edit.nudgeLeft' }]);
    expect(none.effects).toHaveLength(0);
  });

  it('Delete 删除选中、Esc 取消除选中', () => {
    const del = run(
      { kind: 'idle' },
      [{ type: 'command', command: 'edit.delete' }],
      context(['a', 'b']),
    );
    expect(del.effects[0]).toEqual({ type: 'deleteObjects', ids: ['a', 'b'] });
    const esc = run(
      { kind: 'idle' },
      [{ type: 'command', command: 'edit.deselect' }],
      context(['a']),
    );
    expect(esc.effects[0]).toEqual({ type: 'setSelection', ids: [] });
  });

  it('拖控制点缩放：提交每页内的新矩形', () => {
    const ctx = context(['a']);
    const rect = ctx.objectById('a')!.docRect;
    const se = { x: rect.x + rect.width, y: rect.y + rect.height };
    const result = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', se),
        pointer('pointermove', { x: se.x + 10, y: se.y + 10 }),
        pointer('pointerup', { x: se.x + 10, y: se.y + 10 }),
      ],
      ctx,
    );
    const resize = result.effects.find((e) => e.type === 'resizeObjects');
    expect(resize && resize.type === 'resizeObjects' ? resize.rects.get('a') : null).toMatchObject({
      x: rect.x,
      y: rect.y,
      width: rect.width + 10,
      height: rect.height + 10,
    });
    // 同时给出选区包围盒缩放前后的样子：交给引擎的是“把前一个映到后一个”的变换
    expect(resize).toMatchObject({
      from: rect,
      to: { x: rect.x, y: rect.y, width: rect.width + 10, height: rect.height + 10 },
    });
  });

  it('多选缩放：前后两个包围盒是整个选区的，每个对象按同一个变换缩放', () => {
    const ctx = context(['a', 'b']);
    const a = ctx.objectById('a')!.docRect;
    const b = ctx.objectById('b')!.docRect;
    // 选区从 a 的左上角到 b 的右下角；拖右边中点把宽度加一倍
    const box = { x: a.x, y: a.y, width: b.x + b.width - a.x, height: a.height };
    const east = { x: box.x + box.width, y: box.y + box.height / 2 };
    const result = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', east),
        pointer('pointermove', { x: east.x + box.width, y: east.y }),
        pointer('pointerup', { x: east.x + box.width, y: east.y }),
      ],
      ctx,
    );
    const resize = result.effects.find((e) => e.type === 'resizeObjects');
    expect(resize).toMatchObject({ from: box, to: { ...box, width: box.width * 2 } });
    const rects = resize && resize.type === 'resizeObjects' ? resize.rects : new Map();
    expect(rects.get('a')).toMatchObject({ x: a.x, width: a.width * 2 });
    expect(rects.get('b')).toMatchObject({ x: a.x + (b.x - a.x) * 2, width: b.width * 2 });
  });

  it('旋转热区按下进入旋转状态（光标随之改变）', () => {
    const ctx = context(['a']);
    const rect = ctx.objectById('a')!.docRect;
    // 角外侧 12 pt：在控制点命中半径之外、旋转热区之内
    const outside = { x: rect.x - 12, y: rect.y - 12 };
    const result = run({ kind: 'idle' }, [pointer('pointerdown', outside)], ctx);
    expect(result.state.kind).toBe('rotating');
    expect(result.effects.some((e) => e.type === 'overlay' && e.overlay?.rotation === 0)).toBe(
      true,
    );
    expect(selectTool.cursor(result.state, ctx, outside)).toBe(ROTATE_CURSOR);
    // 有选中对象时，悬停到其角外侧显示旋转光标；没有选中时是普通光标
    // （光标判定用屏幕坐标，这里取选择框左上角像素再往外 12px）
    const screenBox = ctx;
    const corner = screenBox.docToScreen({ x: rect.x, y: rect.y });
    const screenOutside = { x: corner.x - 12, y: corner.y - 12 };
    expect(selectTool.cursor({ kind: 'idle' }, screenBox, screenOutside)).toBe(ROTATE_CURSOR);
    expect(selectTool.cursor({ kind: 'idle' }, context([]), screenOutside)).toBe('default');
  });

  it('旋转松手：绕选区中心转过的角度交出去（顺时针为正）；按着 Shift 吸附到 15°；几乎没转不交', () => {
    const ctx = context(['a']);
    const rect = ctx.objectById('a')!.docRect;
    const c = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    const outside = { x: rect.x - 12, y: rect.y - 12 };
    /** 把按下的点绕中心转 `deg` 度之后的位置 */
    const turned = (deg: number) => {
      const r = (deg * Math.PI) / 180;
      const dx = outside.x - c.x;
      const dy = outside.y - c.y;
      return {
        x: c.x + dx * Math.cos(r) - dy * Math.sin(r),
        y: c.y + dx * Math.sin(r) + dy * Math.cos(r),
      };
    };
    const rotate = (deg: number, shift = false) => {
      const to = turned(deg);
      const result = run(
        { kind: 'idle' },
        [
          pointer('pointerdown', outside),
          pointer('pointermove', to, { shift }),
          pointer('pointerup', to, { shift }),
        ],
        ctx,
      );
      expect(result.state.kind).toBe('idle');
      return result.effects.find((e) => e.type === 'rotateObjects');
    };

    const plain = rotate(30);
    expect(plain).toMatchObject({ ids: ['a'], center: c });
    expect(plain?.type === 'rotateObjects' && plain.degrees).toBeCloseTo(30, 6);
    const back = rotate(-200);
    expect(back?.type === 'rotateObjects' && back.degrees).toBeCloseTo(160, 6);
    const snapped = rotate(37, true);
    expect(snapped?.type === 'rotateObjects' && snapped.degrees).toBe(30);
    expect(rotate(0.01)).toBeUndefined();
    expect(rotate(5, true)).toBeUndefined();
  });

  it('取消事件回到空闲并清掉叠加层', () => {
    const result = run(
      { kind: 'idle' },
      [pointer('pointerdown', center('a')), { type: 'cancel' }],
      context(['a']),
    );
    expect(result.state).toEqual({ kind: 'idle' });
    expect(result.effects).toContainEqual({ type: 'overlay', overlay: null });
  });
});

describe('选择工具：拖动时的 Alt（复制）和 Shift（限定方向）', () => {
  const from = center('a');
  const at = (dx: number, dy: number) => ({ x: from.x + dx, y: from.y + dy });

  it('按着 Alt 松手是复制一份到拖到的地方；拖动中放开就照常移动', () => {
    const copied = run({ kind: 'idle' }, [
      pointer('pointerdown', from),
      pointer('pointermove', at(30, 40), { alt: true }),
      pointer('pointerup', at(30, 40), { alt: true }),
    ]);
    expect(copied.effects).toContainEqual({
      type: 'duplicateObjects',
      ids: ['a'],
      dx: 30,
      dy: 40,
    });
    expect(copied.effects.some((e) => e.type === 'moveObjects')).toBe(false);

    const moved = run({ kind: 'idle' }, [
      pointer('pointerdown', from),
      pointer('pointermove', at(30, 40), { alt: true }),
      pointer('pointerup', at(30, 40)),
    ]);
    expect(moved.effects).toContainEqual({ type: 'moveObjects', ids: ['a'], dx: 30, dy: 40 });
  });

  it('按住 Alt 点一下不算拖', () => {
    const click = run({ kind: 'idle' }, [
      pointer('pointerdown', from, { alt: true }),
      pointer('pointermove', at(1, 1), { alt: true }),
      pointer('pointerup', at(1, 1), { alt: true }),
    ]);
    expect(click.effects).toEqual([{ type: 'setSelection', ids: ['a'] }]);
  });

  it('拖动中按下、放开 Alt 时光标和预览马上跟着变', () => {
    const ctx = context(['a']);
    const dragging = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', at(30, 0))],
      ctx,
    );
    expect(selectTool.cursor(dragging.state, ctx, null)).toBe('move');
    const pressed = selectTool.modifiers!(dragging.state, { shift: false, alt: true }, ctx);
    expect(selectTool.cursor(pressed.state, ctx, null)).toBe('copy');
    expect(pressed.effects).toEqual([
      { type: 'overlay', overlay: expect.objectContaining({ copy: true }) },
    ]);
  });

  it('按着 Shift 只沿水平、竖直、45° 方向', () => {
    const drag = (dx: number, dy: number, alt = false) =>
      run({ kind: 'idle' }, [
        pointer('pointerdown', from),
        pointer('pointermove', at(dx, dy), { shift: true, alt }),
        pointer('pointerup', at(dx, dy), { shift: true, alt }),
      ]).effects.find((e) => e.type === 'moveObjects' || e.type === 'duplicateObjects');
    expect(drag(50, 10)).toMatchObject({ dx: 50, dy: 0 });
    expect(drag(-8, -50)).toMatchObject({ dx: 0, dy: -50 });
    expect(drag(30, -40, true)).toMatchObject({ type: 'duplicateObjects', dx: 35, dy: -35 });
  });
});

describe('选择工具：只能叠加内容的页上的对象（方案 2.3）', () => {
  /** 同一页，但没有通过保真校验 */
  const frozen = (selection: readonly string[] = []) =>
    context(selection, [{ ...page, overlayOnly: { reason: '测试' } }]);
  const changes = (effects: readonly ToolEffect[]) =>
    effects.filter((e) => ['moveObjects', 'resizeObjects', 'deleteObjects'].includes(e.type));

  it('按着 Alt 拖是复制，原来的不动，可以', () => {
    const from = center('a');
    const to = { x: from.x + 30, y: from.y + 40 };
    const ctx = frozen(['a']);
    const dragging = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', to, { alt: true })],
      ctx,
    );
    expect(dragging.effects.at(-1)).toMatchObject({ type: 'overlay', overlay: { copy: true } });
    expect(selectTool.cursor(dragging.state, ctx, ctx.docToScreen(to))).toBe('copy');
    // 放开 Alt：画着的撤掉，光标又是“不行”
    const released = selectTool.modifiers!(dragging.state, { shift: false, alt: false }, ctx);
    expect(released.effects).toEqual([{ type: 'overlay', overlay: null }]);
    expect(selectTool.cursor(released.state, ctx, ctx.docToScreen(to))).toBe('not-allowed');
    const up = run(dragging.state, [pointer('pointerup', to, { alt: true })], ctx);
    expect(up.effects).toContainEqual({ type: 'duplicateObjects', ids: ['a'], dx: 30, dy: 40 });
  });

  it('照常能点选、框选', () => {
    const click = run(
      { kind: 'idle' },
      [pointer('pointerdown', center('a')), pointer('pointerup', center('a'))],
      frozen(),
    );
    expect(click.effects).toContainEqual({ type: 'setSelection', ids: ['a'] });

    const corner = { x: pageOrigin.x + 10, y: pageOrigin.y + 10 };
    const far = { x: pageOrigin.x + 300, y: pageOrigin.y + 80 };
    const marquee = run(
      { kind: 'idle' },
      [pointer('pointerdown', corner), pointer('pointermove', far), pointer('pointerup', far)],
      frozen(),
    );
    expect(marquee.effects).toContainEqual({ type: 'setSelection', ids: ['a', 'b'] });
  });

  it('拖不动：没有位移也没有预览，光标提示“不行”，抬起后回到空闲', () => {
    const from = center('a');
    const to = { x: from.x + 30, y: from.y + 40 };
    const ctx = frozen(['a']);
    const dragging = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', to), pointer('pointermove', to)],
      ctx,
    );
    expect(dragging.state).toMatchObject({ kind: 'moving', frozen: true, copy: false });
    expect(dragging.effects).toEqual([]);
    expect(selectTool.cursor(dragging.state, ctx, ctx.docToScreen(to))).toBe('not-allowed');

    const released = run(dragging.state, [pointer('pointerup', to)], ctx);
    expect(released.state).toEqual({ kind: 'idle' });
    expect(released.effects).toEqual([]);

    // 没选中就直接按住拖也一样：选中了，但不动
    const direct = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', to), pointer('pointerup', to)],
      frozen(),
    );
    expect(direct.effects).toEqual([{ type: 'setSelection', ids: ['a'] }]);
  });

  it('没有控制点和旋转热区：按在那些位置上和按在别处一样', () => {
    const ctx = frozen(['a']);
    const rect = ctx.objectById('a')!.docRect;
    const corner = { x: rect.x + rect.width, y: rect.y + rect.height };
    const outside = { x: rect.x - 12, y: rect.y - 12 };

    // 右下角：能改的页上这里是控制点，现在按下去只是普通的一次按下
    const press = run({ kind: 'idle' }, [pointer('pointerdown', corner)], ctx);
    expect(press.state.kind).toBe('pressed');
    const drag = run(
      press.state,
      [pointer('pointermove', { x: corner.x + 10, y: corner.y + 10 })],
      ctx,
    );
    expect(changes(drag.effects)).toEqual([]);
    expect(drag.state.kind).not.toBe('scaling');

    // 角外侧：能改的页上是旋转热区，现在是点在空白处（取消选中，接着可以框选）
    const rotate = run({ kind: 'idle' }, [pointer('pointerdown', outside)], ctx);
    expect(rotate.state.kind).toBe('pressed');
    expect(rotate.effects).toEqual([{ type: 'setSelection', ids: [] }]);

    // 悬停时也不出缩放、旋转、移动的光标
    for (const point of [corner, outside, center('a')]) {
      expect(selectTool.cursor({ kind: 'idle' }, ctx, ctx.docToScreen(point))).toBe('default');
    }
    // 对照：同样的位置，在能改的页上分别是缩放、旋转、移动
    const editable = context(['a']);
    expect(selectTool.cursor({ kind: 'idle' }, editable, editable.docToScreen(outside))).toBe(
      ROTATE_CURSOR,
    );
    expect(selectTool.cursor({ kind: 'idle' }, editable, editable.docToScreen(center('a')))).toBe(
      'move',
    );
  });

  it('方向键和 Delete 不起作用，Esc、全选照常', () => {
    for (const command of ['edit.nudgeRight', 'edit.nudgeUpLarge', 'edit.delete'] as const) {
      const result = run({ kind: 'idle' }, [{ type: 'command', command }], frozen(['a', 'b']));
      expect(result.effects).toEqual([]);
    }
    const esc = run(
      { kind: 'idle' },
      [{ type: 'command', command: 'edit.deselect' }],
      frozen(['a']),
    );
    expect(esc.effects).toEqual([{ type: 'setSelection', ids: [] }]);
    const all = run({ kind: 'idle' }, [{ type: 'command', command: 'edit.selectAll' }], frozen());
    expect(all.effects).toEqual([{ type: 'setSelection', ids: ['a', 'b'] }]);
  });

  it('跨页的选区里只要有一个不能改的对象，就算不能改', () => {
    // 两页：第 1 页不能改，第 2 页能改
    const pages: PageSnapshot[] = [
      { ...page, overlayOnly: { reason: '测试' } },
      { ...page, index: 1, objects: [obj('c', 20, 20)] },
    ];
    const pageOf: Record<string, number> = { a: 0, b: 0, c: 1 };
    const ctx = {
      pages,
      objectById: (id: string) => {
        const index = pageOf[id];
        const object =
          index === undefined ? undefined : pages[index]!.objects.find((o) => o.id === id);
        return object ? { page: index!, object, docRect: object.bbox } : undefined;
      },
    };
    expect(hasFrozenObject(ctx, ['c'])).toBe(false);
    expect(hasFrozenObject(ctx, ['c', 'a'])).toBe(true);
    expect(hasFrozenObject(ctx, [])).toBe(false);
    // 已经不存在的对象不算
    expect(hasFrozenObject(ctx, ['gone'])).toBe(false);
  });
});

describe('选择工具：套打底图点不中、框不到、全选不算（方案 10.6）', () => {
  // 会话给出的样子：铺满页面、锁定、点不到
  const backdrop: PageObject = {
    ...obj('底图', 0, 0, A4.width, A4.height),
    type: 'image',
    locked: true,
    pickable: false,
    backdrop: true,
  };
  const overlay: PageSnapshot = { ...page, objects: [backdrop, ...page.objects] };
  const ctx = (selection: readonly string[] = []) => context(selection, [overlay]);

  it('点在只有底图的地方等于点空白', () => {
    const at = { x: pageOrigin.x + 300, y: pageOrigin.y + 300 };
    const result = run({ kind: 'idle' }, [pointer('pointerdown', at)], ctx(['a']));
    expect(result.effects[0]).toEqual({ type: 'setSelection', ids: [] });
    expect(linearHitTester.hitPoint(overlay, { x: 300, y: 300 }, 1)).toBeNull();
  });

  it('框选整页只选中底图上面的对象', () => {
    const rect = { x: 0, y: 0, width: A4.width, height: A4.height };
    for (const mode of ['intersect', 'contain'] as const) {
      expect(linearHitTester.hitRect(overlay, rect, mode).map((o) => o.id)).toEqual(['a', 'b']);
    }
  });

  it('全选不选底图', () => {
    const all = run({ kind: 'idle' }, [{ type: 'command', command: 'edit.selectAll' }], ctx());
    expect(all.effects).toEqual([{ type: 'setSelection', ids: ['a', 'b'] }]);
  });
});

describe('选择工具：有框的文本拖控制点改框（方案 10.6）', () => {
  const bbox = { x: 100, y: 100, width: 120, height: 40 };
  /** 有框的文本；`scale` 省略时（转过角度、拉变形的）和别的组件一样整体缩放 */
  const boxed = (scale?: number): PageObject => ({
    ...obj('t', bbox.x, bbox.y, bbox.width, bbox.height),
    type: 'component',
    component: {
      kind: 'text',
      values: { content: '收货人', size: 12, extra: { boxWidth: 120 } },
      box: { size: 12, overflow: false, ...(scale === undefined ? {} : { scale }) },
    },
  });
  const rect = { ...bbox, x: pageOrigin.x + bbox.x, y: pageOrigin.y + bbox.y };
  const contextWith = (object: PageObject, selection: readonly string[] = ['t']): ToolContext => ({
    ...context(selection),
    objectById: (id) =>
      id === 't' ? { page: 0, object, docRect: rect } : context().objectById(id),
  });
  /** 拖 `from` 上的控制点 (dx, dy) */
  const drag = (ctx: ToolContext, from: Point, dx: number, dy: number) => {
    const to = { x: from.x + dx, y: from.y + dy };
    return run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', to), pointer('pointerup', to)],
      ctx,
    ).effects;
  };
  const east = { x: rect.x + rect.width, y: rect.y + rect.height / 2 };
  const south = { x: rect.x + rect.width / 2, y: rect.y + rect.height };

  it('拖动中只画新的框，不画对象的虚线框；抬起时改框', () => {
    const effects = drag(contextWith(boxed(1)), east, 30, 10);
    const to = { ...rect, width: rect.width + 30 };
    expect(effects).toEqual([
      {
        type: 'overlay',
        overlay: { box: to, measure: { kind: 'size', width: to.width, height: to.height } },
      },
      { type: 'overlay', overlay: null },
      { type: 'resizeBox', id: 't', from: rect, to, vertical: false },
    ]);
  });

  it('拖上下的控制点改的是框高（vertical）', () => {
    expect(drag(contextWith(boxed(1)), south, 0, 20).at(-1)).toEqual({
      type: 'resizeBox',
      id: 't',
      from: rect,
      to: { ...rect, height: rect.height + 20 },
      vertical: true,
    });
  });

  it('框最小 2 mm；没改大小不提交', () => {
    const last = drag(contextWith(boxed(1)), east, -500, 0).at(-1);
    expect(last?.type === 'resizeBox' && last.to.width).toBeCloseTo(mmToPt(2), 6);
    expect(drag(contextWith(boxed(1)), east, 0, 5).at(-1)).toEqual({
      type: 'overlay',
      overlay: null,
    });
  });

  it('多选、转过的照旧整体缩放', () => {
    // 'a' 在 't' 的左上方，选区的右下角就是 't' 的右下角
    const corner = { x: rect.x + rect.width, y: rect.y + rect.height };
    for (const ctx of [contextWith(boxed()), contextWith(boxed(1), ['t', 'a'])]) {
      const effects = drag(ctx, corner, 10, 10);
      expect(effects.map((e) => e.type)).toEqual(['overlay', 'overlay', 'resizeObjects']);
      expect(effects[0]).toMatchObject({ overlay: { preview: expect.any(Map) } });
    }
  });

  it('太新的组件改不了参数：有框也按普通对象缩放', () => {
    const outdated = boxed(1);
    const object = { ...outdated, component: { ...outdated.component!, tooNew: true } };
    const effects = drag(contextWith(object), east, 30, 0);
    expect(effects.map((e) => e.type)).toEqual(['overlay', 'overlay', 'resizeObjects']);
  });

  it('按着 Alt 拖右边：框的两边一起动，改框时中心不动', () => {
    const to = { x: east.x + 20, y: east.y };
    const effects = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', east),
        pointer('pointermove', to, { alt: true }),
        pointer('pointerup', to, { alt: true }),
      ],
      contextWith(boxed(1)),
    ).effects;
    expect(effects.at(-1)).toMatchObject({
      type: 'resizeBox',
      to: { x: rect.x - 20, y: rect.y, width: rect.width + 40, height: rect.height },
    });
  });
});

describe('选择工具：Alt 以中心为准、Ctrl 拖边中点斜切（《交互设计》2.2）', () => {
  const a = { x: pageOrigin.x + 20, y: pageOrigin.y + 20, width: 40, height: 20 };
  const se = { x: a.x + a.width, y: a.y + a.height };
  const north = { x: a.x + a.width / 2, y: a.y };
  const limited = (reason: string): ToolContext => ({
    ...context(['a']),
    limits: { distort: () => reason, rotate: () => null },
  });

  it('Alt 拖角控制点：中心不动，对角反着走', () => {
    const to = { x: se.x + 10, y: se.y + 4 };
    const result = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', se),
        pointer('pointermove', to, { alt: true }),
        pointer('pointerup', to, { alt: true }),
      ],
      context(['a']),
    );
    expect(result.effects.at(-1)).toMatchObject({
      type: 'resizeObjects',
      from: a,
      to: { x: a.x - 10, y: a.y - 4, width: 60, height: 28 },
    });
  });

  it('拖着按下、放开 Alt 立刻换算法', () => {
    const to = { x: se.x + 10, y: se.y + 4 };
    const ctx = context(['a']);
    const dragging = run(
      { kind: 'idle' },
      [pointer('pointerdown', se), pointer('pointermove', to)],
      ctx,
    );
    const pressed = selectTool.modifiers!(dragging.state, { shift: false, alt: true }, ctx);
    const [effect] = pressed.effects;
    const rect = effect?.type === 'overlay' ? effect.overlay?.preview?.get('a') : undefined;
    expect(rect?.x).toBeCloseTo(a.x - 10, 6);
    expect(rect?.y).toBeCloseTo(a.y - 4, 6);
    expect(rect?.width).toBeCloseTo(60, 6);
    expect(rect?.height).toBeCloseTo(28, 6);
  });

  it('Ctrl 拖上边中点：下边不动，预览和松手都是同一个斜切', () => {
    const to = { x: north.x + 10, y: north.y };
    const result = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', north, { ctrl: true }),
        pointer('pointermove', to, { ctrl: true }),
        pointer('pointerup', to, { ctrl: true }),
      ],
      context(['a']),
    );
    const effect = result.effects.find((e) => e.type === 'transformObjects');
    expect(effect?.type === 'transformObjects' && effect.ids).toEqual(['a']);
    const m = effect?.type === 'transformObjects' ? effect.matrix : [0, 0, 0, 0, 0, 0];
    // 上边挪 10，下边不动
    expect(m[0] * north.x + m[2] * north.y + m[4]).toBeCloseTo(north.x + 10, 6);
    expect(m[0] * a.x + m[2] * se.y + m[4]).toBeCloseTo(a.x, 6);
    expect(result.effects[0]).toMatchObject({ type: 'overlay', overlay: { transform: {} } });
  });

  it('宽高只能一起改时（转过的条码）：拖边中点，另一个方向按同样的倍数绕中线缩放', () => {
    const ctx: ToolContext = {
      ...context(['a']),
      limits: { distort: () => null, rotate: () => null, uniform: () => '只能一起改' },
    };
    const east = { x: a.x + a.width, y: a.y + a.height / 2 };
    const to = { x: east.x + 20, y: east.y };
    const result = run(
      { kind: 'idle' },
      [pointer('pointerdown', east), pointer('pointermove', to), pointer('pointerup', to)],
      ctx,
    );
    const effect = result.effects.find((e) => e.type === 'resizeObjects');
    const rect = effect?.type === 'resizeObjects' ? effect.rects.get('a')! : null;
    expect(rect).toMatchObject({ x: a.x, width: 60 });
    expect(rect!.height).toBeCloseTo(30, 6);
    expect(rect!.y).toBeCloseTo(a.y - 5, 6);
  });

  it('做不了斜切的：说一声原因，不画、不提交；缩放照旧', () => {
    const to = { x: north.x + 10, y: north.y };
    const ctx = limited('条码翻转或斜切后扫不出来');
    const result = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', north, { ctrl: true }),
        pointer('pointermove', to, { ctrl: true }),
        pointer('pointermove', { x: to.x + 4, y: to.y }, { ctrl: true }),
        pointer('pointerup', to, { ctrl: true }),
      ],
      ctx,
    );
    expect(result.effects.filter((e) => e.type === 'status')).toEqual([
      { type: 'status', message: '条码翻转或斜切后扫不出来' },
    ]);
    expect(result.effects.some((e) => e.type === 'transformObjects')).toBe(false);
    const up = { x: north.x, y: north.y - 10 };
    const scale = run(
      { kind: 'idle' },
      [pointer('pointerdown', north), pointer('pointermove', up), pointer('pointerup', up)],
      ctx,
    );
    expect(scale.effects.some((e) => e.type === 'resizeObjects')).toBe(true);
  });
});

describe('选择工具：框外一圈旋转（《交互设计》2.2）', () => {
  const a = { x: pageOrigin.x + 20, y: pageOrigin.y + 20, width: 40, height: 20 };
  /** 下边中点往下 9 pt（12 px） */
  const below = { x: a.x + a.width / 2, y: a.y + a.height + 9 };

  it('边中点外面也能转：拖出去连对象一起预览', () => {
    const ctx = context(['a']);
    const to = { x: a.x - 20, y: a.y + a.height / 2 };
    const result = run(
      { kind: 'idle' },
      [pointer('pointerdown', below), pointer('pointermove', to), pointer('pointerup', to)],
      ctx,
    );
    expect(result.effects.find((e) => e.type === 'rotateObjects')).toMatchObject({ ids: ['a'] });
    expect(result.effects[1]).toMatchObject({ type: 'overlay', overlay: { transform: {} } });
  });

  it('只点一下没拖：照点在空白处算，取消选中', () => {
    const result = run(
      { kind: 'idle' },
      [pointer('pointerdown', below), pointer('pointerup', below)],
      context(['a']),
    );
    expect(result.effects).toContainEqual({ type: 'setSelection', ids: [] });
    expect(result.effects.some((e) => e.type === 'rotateObjects')).toBe(false);
  });

  it('圈里有别的对象时是点它，不是旋转', () => {
    const near: PageSnapshot = { ...page, objects: [obj('a', 20, 20), obj('c', 20, 46)] };
    const over = { x: a.x + a.width / 2, y: a.y + a.height + 8 };
    const result = run({ kind: 'idle' }, [pointer('pointerdown', over)], context(['a'], [near]));
    expect(result.state.kind).toBe('pressed');
    expect(result.effects).toContainEqual({ type: 'setSelection', ids: ['c'] });
  });

  it('不能旋转时这一圈就是普通的空白处', () => {
    const ctx: ToolContext = {
      ...context(['a']),
      limits: { distort: () => null, rotate: () => '没有引擎时不能旋转' },
    };
    const result = run({ kind: 'idle' }, [pointer('pointerdown', below)], ctx);
    expect(result.state.kind).toBe('pressed');
    expect(selectTool.cursor({ kind: 'idle' }, ctx, ctx.docToScreen(below))).toBe('default');
  });
});

describe('选择工具：吸附（《交互设计》2.2）', () => {
  /** 带吸附的上下文：页面、对象都能吸；`to` 改开关。 */
  const snapping = (
    selection: readonly string[] = [],
    to: Partial<SnapToggles> = {},
    pages: readonly PageSnapshot[] = [page],
  ): ToolContext => ({
    ...context(selection, pages),
    snap: snapContext({
      layout,
      pages,
      zoom: view.zoom,
      to: { page: true, objects: true, guides: true, grid: true, ...to },
    }),
  });
  const a = { x: pageOrigin.x + 20, y: pageOrigin.y + 20, width: 40, height: 20 };
  const from = center('a');
  const at = (dx: number, dy: number) => ({ x: from.x + dx, y: from.y + dy });
  const moveOf = (effects: readonly ToolEffect[]) =>
    effects.find((e) => e.type === 'moveObjects' || e.type === 'duplicateObjects');
  /** 拖着走 (dx, dy) 再松开，返回挪了多少 */
  const drag = (ctx: ToolContext, dx: number, dy: number, extra: Partial<ToolPointerEvent> = {}) =>
    moveOf(
      run(
        { kind: 'idle' },
        [
          pointer('pointerdown', from),
          pointer('pointermove', at(dx, dy), extra),
          pointer('pointerup', at(dx, dy), extra),
        ],
        ctx,
      ).effects,
    );

  it('靠近页边差几个像素就对上页边，画对齐线、标挪了多少；按住 Ctrl 不吸', () => {
    // 左边在 20，往左拖 17：差 3 pt（4 px），吸到页面左边
    expect(drag(snapping(), -17, 0)).toMatchObject({ dx: -20, dy: 0 });
    expect(drag(snapping(), -17, 0, { ctrl: true })).toMatchObject({ dx: -17, dy: 0 });
    // 不开吸附时和以前一样
    expect(drag(context(), -17, 0)).toMatchObject({ dx: -17, dy: 0 });

    const moved = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', at(-17, 0))],
      snapping(),
    ).effects.at(-1);
    expect(moved).toMatchObject({
      type: 'overlay',
      overlay: { measure: { kind: 'move', dx: -20, dy: 0 } },
    });
    const overlay = moved?.type === 'overlay' ? moved.overlay : null;
    expect(overlay?.snap?.lines).toContainEqual({
      axis: 'x',
      at: pageOrigin.x,
      from: pageOrigin.y,
      to: pageOrigin.y + A4.height,
    });
  });

  it('对齐别的对象的边和中线', () => {
    // b 的左边在 200：a 的右边 60 往右拖 137，差 3
    expect(drag(snapping(), 137, 0)).toMatchObject({ dx: 140, dy: 0 });
    // 关掉“对象”就不吸
    expect(drag(snapping([], { objects: false }), 137, 0)).toMatchObject({ dx: 137 });
  });

  it('拖动中按下、放开 Ctrl 马上生效，松手时按当时的算', () => {
    const ctx = snapping(['a']);
    const dragging = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', at(-17, 0))],
      ctx,
    );
    const rect = (effects: readonly ToolEffect[]) => {
      const effect = effects.at(-1);
      return effect?.type === 'overlay' ? effect.overlay?.preview?.get('a') : undefined;
    };
    expect(rect(dragging.effects)?.x).toBeCloseTo(a.x - 20, 9);
    const held = selectTool.modifiers!(
      dragging.state,
      { shift: false, alt: false, ctrl: true },
      ctx,
    );
    expect(rect(held.effects)?.x).toBeCloseTo(a.x - 17, 9);
    const released = selectTool.modifiers!(
      held.state,
      { shift: false, alt: false, ctrl: false },
      ctx,
    );
    expect(rect(released.effects)?.x).toBeCloseTo(a.x - 20, 9);
    const up = run(held.state, [pointer('pointerup', at(-17, 0))], ctx);
    expect(moveOf(up.effects)).toMatchObject({ dx: -20 });
  });

  it('Alt 复制也吸，还能对上原来的那个', () => {
    // 往右拖 43：复制出来的左边离原来的右边 3 pt
    expect(drag(snapping(['a']), 43, 3, { alt: true })).toMatchObject({
      type: 'duplicateObjects',
      dx: 40,
      dy: 0,
    });
    // 移动时原来的位置不算
    expect(drag(snapping(['a']), 43, 3)).toMatchObject({ type: 'moveObjects', dx: 43, dy: 0 });
    // 拖着按下 Alt：重新算能吸的东西
    const ctx = snapping(['a']);
    const dragging = run(
      { kind: 'idle' },
      [pointer('pointerdown', from), pointer('pointermove', at(43, 3))],
      ctx,
    );
    const copy = selectTool.modifiers!(dragging.state, { shift: false, alt: true }, ctx);
    const effect = copy.effects.at(-1);
    expect(effect?.type === 'overlay' && effect.overlay?.measure).toEqual({
      kind: 'move',
      dx: 40,
      dy: 0,
    });
  });

  it('Shift 限定了方向时只在那个方向上吸，走 45° 时不吸', () => {
    expect(drag(snapping(), -17, 2, { shift: true })).toMatchObject({ dx: -20, dy: 0 });
    expect(drag(snapping(), -17, -17, { shift: true })).toMatchObject({ dx: -17, dy: -17 });
  });

  it('缩放只吸拖着的边，标现在多大', () => {
    const east = { x: a.x + a.width, y: a.y + a.height / 2 };
    const effects = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', east),
        pointer('pointermove', { x: east.x + 137, y: east.y }),
        pointer('pointerup', { x: east.x + 137, y: east.y }),
      ],
      snapping(['a']),
    ).effects;
    expect(effects[0]).toMatchObject({
      type: 'overlay',
      overlay: { measure: { kind: 'size', width: 180, height: 20 } },
    });
    expect(effects.at(-1)).toMatchObject({ type: 'resizeObjects', to: { x: a.x, width: 180 } });
    // 角上按着 Ctrl 拖不吸（边中点按着 Ctrl 是斜切）
    const corner = { x: a.x + a.width, y: a.y + a.height };
    const free = run(
      { kind: 'idle' },
      [
        pointer('pointerdown', corner),
        pointer('pointermove', { x: corner.x + 137, y: corner.y }, { ctrl: true }),
        pointer('pointerup', { x: corner.x + 137, y: corner.y }, { ctrl: true }),
      ],
      snapping(['a']),
    ).effects;
    expect(free.at(-1)).toMatchObject({ type: 'resizeObjects', to: { width: 177 } });
  });
});
