import { describe, expect, it } from 'vitest';
import {
  handlePosition,
  pivotPosition,
  poseParams,
  rotatePose,
  startPose,
} from '../document/freeTransform';
import type { Pose, TransformSession } from '../document/freeTransform';
import { buildSnapTargets } from '../document/snapping';
import type { Point, Rect } from '../geometry';
import { ROTATE_CURSOR } from './cursors';
import type { ToolPointerEvent } from './machine';
import {
  hitFrame,
  screenHandles,
  transformCursor,
  transformIdle,
  transformTransition,
} from './transformTool';
import type { TransformEffect, TransformEvent, TransformState } from './transformTool';

const start: Rect = { x: 100, y: 200, width: 200, height: 100 };

function session(patch: Partial<TransformSession> = {}): TransformSession {
  return {
    documentId: 'd',
    ids: ['a'],
    start,
    pose: startPose(start),
    past: [],
    lockRatio: false,
    uniform: null,
    distort: null,
    rotate: null,
    origins: new Map(),
    pageOrigin: null,
    ...patch,
  };
}

/** 屏幕坐标就用文档坐标 */
const same = (p: Point) => p;

function pointer(
  type: ToolPointerEvent['type'],
  at: Point,
  extra: Partial<ToolPointerEvent> = {},
): ToolPointerEvent {
  return { type, doc: at, screen: at, button: 0, shift: false, alt: false, ctrl: false, ...extra };
}

function run(current: TransformSession, events: readonly TransformEvent[]) {
  let state: TransformState = transformIdle;
  const effects: TransformEffect[] = [];
  for (const event of events) {
    const result = transformTransition(state, event, {
      session: current,
      docToScreen: same,
      dragThreshold: 4,
    });
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

/** 从 `from` 拖到 `to`，返回记进撤销栈的那一步。 */
function drag(
  from: Point,
  to: Point,
  keys: Partial<ToolPointerEvent> = {},
  current = session(),
): Pose | undefined {
  const { effects } = run(current, [
    pointer('pointerdown', from, keys),
    pointer('pointermove', to, keys),
    pointer('pointerup', to, keys),
  ]);
  const record = effects.find((e) => e.type === 'record');
  return record?.type === 'record' ? record.pose : undefined;
}

describe('变换框点哪里', () => {
  it('转过 90° 的框：控制点在转过的位置上，里面、外面按转过的框算', () => {
    const current = session({ pose: rotatePose(startPose(start), 90) });
    // 中心 (200, 250)，转 90° 以后宽 100、高 200
    expect(hitFrame(current, same, { x: 250, y: 150 })).toEqual({ kind: 'handle', handle: 'nw' });
    expect(hitFrame(current, same, { x: 200, y: 350 })).toEqual({ kind: 'handle', handle: 'e' });
    expect(hitFrame(current, same, { x: 210, y: 180 })).toEqual({ kind: 'inside' });
    expect(hitFrame(current, same, { x: 120, y: 250 })).toEqual({ kind: 'outside' });
    expect(hitFrame(current, same, { x: 201, y: 251 })).toEqual({ kind: 'pivot' });
  });

  it('框太小时参考点不挡着移动；扁的框只有两头的控制点，线的附近算里面', () => {
    const small: Rect = { x: 0, y: 0, width: 20, height: 20 };
    const current = session({ start: small, pose: startPose(small) });
    expect(hitFrame(current, same, { x: 10, y: 10 })).toEqual({ kind: 'inside' });
    const line: Rect = { x: 0, y: 50, width: 100, height: 0 };
    const flat = session({ start: line, pose: startPose(line) });
    expect(screenHandles(flat, same).map((h) => h.id)).toEqual(['w', 'e']);
    expect(hitFrame(flat, same, { x: 30, y: 52 })).toEqual({ kind: 'inside' });
    expect(hitFrame(flat, same, { x: 30, y: 60 })).toEqual({ kind: 'outside' });
  });
});

describe('变换框上拖动', () => {
  it('拖不到 4 px 什么也不做；拖出去以后松手记一步，之前的样子是按下时的', () => {
    const current = session();
    const still = run(current, [
      pointer('pointerdown', { x: 150, y: 220 }),
      pointer('pointermove', { x: 152, y: 221 }),
      pointer('pointerup', { x: 152, y: 221 }),
    ]);
    expect(still.effects).toEqual([]);
    const moved = run(current, [
      pointer('pointerdown', { x: 150, y: 220 }),
      pointer('pointermove', { x: 180, y: 230 }),
      pointer('pointerup', { x: 180, y: 230 }),
    ]);
    expect(moved.effects.map((e) => e.type)).toEqual(['pose', 'record']);
    const record = moved.effects[1]!;
    expect(record.type === 'record' && record.before).toBe(current.pose);
    expect(record.type === 'record' && record.pose.matrix.slice(4)).toEqual([30, 10]);
    // 按着 Shift 只走一个方向
    expect(drag({ x: 150, y: 220 }, { x: 180, y: 230 }, { shift: true })!.matrix.slice(4)).toEqual([
      30, 0,
    ]);
  });

  it('框外面拖是旋转：绕参考点；按着 Shift 总角度落在 15° 的倍数上', () => {
    // 中心 (200, 250)；按在右边外面，拖到下面是顺时针 90°
    const turned = drag({ x: 340, y: 250 }, { x: 200, y: 390 })!;
    expect(turned.angle).toBeCloseTo(90, 6);
    expect(pivotPosition(turned).x).toBeCloseTo(200, 6);
    const tilted = session({ pose: rotatePose(startPose(start), 8) });
    const snapped = drag({ x: 340, y: 250 }, { x: 330, y: 300 }, { shift: true }, tilted)!;
    expect(snapped.angle).toBeCloseTo(30, 6);
  });

  it('拖控制点缩放：Shift 和锁相反，Alt 以参考点为中心，Ctrl 拖边中点斜切', () => {
    const se = { x: 300, y: 300 };
    const plain = poseParams(drag(se, { x: 340, y: 300 })!);
    expect([plain.scaleX, plain.scaleY]).toEqual([expect.closeTo(1.2, 6), expect.closeTo(1, 6)]);
    const locked = poseParams(drag(se, { x: 340, y: 300 }, {}, session({ lockRatio: true }))!);
    expect(locked.scaleY).toBeCloseTo(1.2, 6);
    const unlocked = poseParams(
      drag(se, { x: 340, y: 300 }, { shift: true }, session({ lockRatio: true }))!,
    );
    expect(unlocked.scaleY).toBeCloseTo(1, 6);
    const alt = drag(se, { x: 340, y: 300 }, { alt: true })!;
    expect(pivotPosition(alt).x).toBeCloseTo(200, 6);
    expect(handlePosition(start, alt.matrix, 'w').x).toBeCloseTo(60, 6);
    const skewed = poseParams(drag({ x: 200, y: 200 }, { x: 250, y: 200 }, { ctrl: true })!);
    expect(skewed.skew).toBeCloseTo((Math.atan(0.5) * 180) / Math.PI, 6);
  });

  it('不能翻转、斜切的：Ctrl 拖边只说一次原因、框不变；拖过头停在最小尺寸', () => {
    const current = session({ distort: '条码翻转或斜切后扫不出来' });
    const skew = run(current, [
      pointer('pointerdown', { x: 200, y: 200 }, { ctrl: true }),
      pointer('pointermove', { x: 230, y: 200 }, { ctrl: true }),
      pointer('pointermove', { x: 260, y: 200 }, { ctrl: true }),
      pointer('pointerup', { x: 260, y: 200 }, { ctrl: true }),
    ]);
    expect(skew.effects.filter((e) => e.type === 'status')).toEqual([
      { type: 'status', message: '条码翻转或斜切后扫不出来' },
    ]);
    for (const effect of skew.effects) {
      if (effect.type === 'pose') expect(effect.pose).toBe(current.pose);
    }
    const past = poseParams(drag({ x: 300, y: 250 }, { x: 0, y: 250 }, {}, current)!);
    expect(past.scaleX).toBeGreaterThan(0);
    const flipped = poseParams(drag({ x: 300, y: 250 }, { x: 0, y: 250 })!);
    expect(flipped.scaleX).toBeLessThan(0);
  });

  it('不能旋转时框外拖只说原因', () => {
    const current = session({ rotate: '没有引擎时不能旋转' });
    const result = run(current, [
      pointer('pointerdown', { x: 340, y: 250 }),
      pointer('pointermove', { x: 200, y: 390 }),
    ]);
    expect(result.effects[0]).toEqual({ type: 'status', message: '没有引擎时不能旋转' });
    expect(
      transformCursor(
        transformIdle,
        { session: current, docToScreen: same, dragThreshold: 4 },
        {
          x: 340,
          y: 250,
        },
      ),
    ).toBe('default');
  });

  it('拖着按下 Alt 立刻换成以中心缩放；被打断时回到按下时的样子', () => {
    const current = session();
    const events: TransformEvent[] = [
      pointer('pointerdown', { x: 300, y: 250 }),
      pointer('pointermove', { x: 320, y: 250 }),
      { type: 'keys', keys: { shift: false, alt: true, ctrl: false } },
    ];
    const altered = run(current, events);
    const last = altered.effects[altered.effects.length - 1]!;
    expect(last.type === 'pose' && handlePosition(start, last.pose.matrix, 'w').x).toBeCloseTo(
      80,
      6,
    );
    const cancelled = run(current, [...events, { type: 'cancel' }]);
    expect(cancelled.effects[cancelled.effects.length - 1]).toEqual({
      type: 'pose',
      pose: current.pose,
    });
    expect(cancelled.state).toBe(transformIdle);
  });
});

describe('光标', () => {
  const ctx = (current: TransformSession) => ({
    session: current,
    docToScreen: same,
    dragThreshold: 4,
  });

  it('控制点的缩放光标跟着框转；里面是移动，外面是旋转；按着 Ctrl 在边中点上是沿边', () => {
    const current = session();
    expect(transformCursor(transformIdle, ctx(current), { x: 300, y: 250 })).toBe('ew-resize');
    expect(transformCursor(transformIdle, ctx(current), { x: 200, y: 200 }, true)).toBe(
      'ew-resize',
    );
    expect(transformCursor(transformIdle, ctx(current), { x: 200, y: 200 })).toBe('ns-resize');
    expect(transformCursor(transformIdle, ctx(current), { x: 150, y: 220 })).toBe('move');
    expect(transformCursor(transformIdle, ctx(current), { x: 340, y: 250 })).toBe(ROTATE_CURSOR);
    const turned = session({ pose: rotatePose(startPose(start), 90) });
    expect(transformCursor(transformIdle, ctx(turned), { x: 200, y: 350 })).toBe('ns-resize');
  });
});

describe('变换框：吸附（《交互设计》2.2）', () => {
  const page: Rect = { x: 0, y: 0, width: 600, height: 800 };
  /** 在 600×800 的页上拖，能吸页面、`objects` 和参考线。返回记下的那一步和拖动中最后一次的提示。 */
  function snapDrag(
    from: Point,
    to: Point,
    {
      objects = [],
      x = [],
      keys = {},
      current = session(),
    }: {
      readonly objects?: readonly Rect[];
      readonly x?: readonly number[];
      readonly keys?: Partial<ToolPointerEvent>;
      readonly current?: TransformSession;
    } = {},
  ) {
    const ctx = {
      session: current,
      docToScreen: same,
      dragThreshold: 4,
      page: 0,
      snap: {
        threshold: 4.5,
        targets: () => buildSnapTargets({ page, pageEdges: true, objects, guides: { x, y: [] } }),
      },
    };
    let state: TransformState = transformIdle;
    const effects: TransformEffect[] = [];
    for (const event of [
      pointer('pointerdown', from, keys),
      pointer('pointermove', to, keys),
      pointer('pointerup', to, keys),
    ]) {
      const result = transformTransition(state, event, ctx);
      state = result.state;
      effects.push(...result.effects);
    }
    const record = effects.find((e) => e.type === 'record');
    const shown = effects.find((e) => e.type === 'pose');
    return {
      pose: record?.type === 'record' ? record.pose : undefined,
      snap: shown?.type === 'pose' ? shown.snap : undefined,
      measure: shown?.type === 'pose' ? shown.measure : undefined,
    };
  }

  it('框里拖着移动：外框吸页面，标挪了多少、画对齐线；按住 Ctrl 不吸', () => {
    const from = { x: 150, y: 220 };
    const moved = snapDrag(from, { x: 53, y: 220 });
    expect(moved.pose!.matrix.slice(4)).toEqual([-100, 0]);
    expect(moved.measure).toEqual({ kind: 'move', dx: -100, dy: 0 });
    expect(moved.snap?.lines).toContainEqual({ axis: 'x', at: 0, from: 0, to: 800 });
    const free = snapDrag(from, { x: 53, y: 220 }, { keys: { ctrl: true } });
    expect(free.pose!.matrix.slice(4)).toEqual([-97, 0]);
    expect(free.snap).toBeUndefined();
  });

  it('拖右边的控制点吸对象的边，标现在多大', () => {
    const dragged = snapDrag(
      { x: 300, y: 250 },
      { x: 347, y: 250 },
      { objects: [{ x: 350, y: 210, width: 10, height: 10 }] },
    );
    expect(handlePosition(start, dragged.pose!.matrix, 'e').x).toBeCloseTo(350, 9);
    expect(dragged.measure).toEqual({
      kind: 'size',
      width: expect.closeTo(250, 9),
      height: expect.closeTo(100, 9),
    });
    expect(dragged.snap?.lines).toEqual([{ axis: 'x', at: 350, from: 200, to: 300 }]);
  });

  it('转了 90° 的框，控制点往下拖时吸横线', () => {
    const current = session({ pose: rotatePose(startPose(start), 90) });
    const dragged = snapDrag(
      { x: 200, y: 350 },
      { x: 200, y: 397 },
      { current, objects: [{ x: 500, y: 400, width: 10, height: 10 }] },
    );
    expect(handlePosition(start, dragged.pose!.matrix, 'e').y).toBeCloseTo(400, 9);
  });

  it('等比拖角：吸近的那条边，另一条按比例', () => {
    const current = session({ lockRatio: true });
    const dragged = snapDrag({ x: 300, y: 300 }, { x: 397, y: 310 }, { current, x: [400] });
    const corner = handlePosition(start, dragged.pose!.matrix, 'se');
    expect(corner.x).toBeCloseTo(400, 9);
    expect(corner.y).toBeCloseTo(350, 9);
  });

  it('转过 30° 的框不等比地拖角：角点吸过去', () => {
    const current = session({ pose: rotatePose(startPose(start), 30) });
    const corner = handlePosition(start, current.pose.matrix, 'se');
    const dragged = snapDrag(corner, { x: corner.x + 6, y: corner.y }, { current, x: [270] });
    const after = handlePosition(start, dragged.pose!.matrix, 'se');
    expect(after.x).toBeCloseTo(270, 9);
    expect(after.y).toBeCloseTo(corner.y, 9);
  });

  it('旋转不吸', () => {
    const rotated = snapDrag({ x: 340, y: 250 }, { x: 340, y: 300 });
    expect(rotated.snap).toBeUndefined();
    expect(rotated.measure).toBeUndefined();
  });
});
