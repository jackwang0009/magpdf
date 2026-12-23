import { describe, expect, it } from 'vitest';
import type { Point, Rect } from '../geometry';
import { HANDLE_IDS } from '../tools/handles';
import type { HandleId } from '../tools/handles';
import {
  MIN_SIDE,
  decompose,
  frameCorners,
  handlePosition,
  isAxisAligned,
  isIdentity,
  isMirrored,
  isSkewed,
  isTranslation,
  localHandle,
  mirrorPose,
  movePivot,
  movePose,
  oppositeHandle,
  pivotPosition,
  poseParams,
  recordPose,
  rotatePose,
  scaleHandlePose,
  skewHandlePose,
  startPose,
  undoPose,
  withParams,
} from './freeTransform';
import type { Pose, ScaleOptions, TransformSession } from './freeTransform';
import { IDENTITY_MATRIX, applyMatrix } from './pageSpace';

const start: Rect = { x: 100, y: 200, width: 80, height: 40 };
const center = { x: 140, y: 220 };
const free: ScaleOptions = { keepRatio: false, fromPivot: false, allowFlip: true };

function expectPoint(actual: Point, expected: Point, digits = 6) {
  expect(actual.x).toBeCloseTo(expected.x, digits);
  expect(actual.y).toBeCloseTo(expected.y, digits);
}

/** 一个转过 30°、横向放大过的框：后面的动作按斜的框算。 */
function slanted(): Pose {
  const wide = scaleHandlePose(
    start,
    startPose(start),
    'e',
    { x: 180, y: 220 },
    { x: 220, y: 220 },
    free,
  );
  return rotatePose(wide, 30);
}

/** 从 `handle` 现在的位置拖 `(dx, dy)`。 */
function drag(pose: Pose, handle: HandleId, dx: number, dy: number, options = free): Pose {
  const from = handlePosition(start, pose.matrix, handle);
  return scaleHandlePose(start, pose, handle, from, { x: from.x + dx, y: from.y + dy }, options);
}

describe('斜框的控制点', () => {
  it('控制点跟着矩阵走：转过以后在转过的框上，四个角按起始框的顺序给出', () => {
    const pose = rotatePose(startPose(start), 90);
    expectPoint(handlePosition(start, pose.matrix, 'nw'), { x: 160, y: 180 });
    expectPoint(handlePosition(start, pose.matrix, 'e'), { x: 140, y: 260 });
    const [nw, ne, se, sw] = frameCorners(start, pose.matrix);
    expectPoint(nw, { x: 160, y: 180 });
    expectPoint(ne, { x: 160, y: 260 });
    expectPoint(se, { x: 120, y: 260 });
    expectPoint(sw, { x: 120, y: 180 });
  });

  it('对角、对边的控制点两两相对', () => {
    for (const id of HANDLE_IDS) {
      expect(oppositeHandle(oppositeHandle(id))).toBe(id);
      const a = localHandle(start, id);
      const b = localHandle(start, oppositeHandle(id));
      expectPoint({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, center);
    }
  });
});

describe('按控制点拖动缩放', () => {
  it('不按 Alt 时对着的控制点不动，拖着的控制点跟着指针（正着的框和斜的框一样）', () => {
    for (const base of [startPose(start), slanted()]) {
      for (const id of ['nw', 'ne', 'se', 'sw'] as const) {
        const before = handlePosition(start, base.matrix, id);
        const next = drag(base, id, 13, -7);
        const anchor = oppositeHandle(id);
        expectPoint(
          handlePosition(start, next.matrix, anchor),
          handlePosition(start, base.matrix, anchor),
        );
        expectPoint(handlePosition(start, next.matrix, id), { x: before.x + 13, y: before.y - 7 });
      }
    }
  });

  it('边中点只改一个方向：对边不动，另一个方向的尺寸不变', () => {
    for (const base of [startPose(start), slanted()]) {
      const before = poseParams(base);
      for (const id of ['n', 'e', 's', 'w'] as const) {
        const next = drag(base, id, 9, 11);
        const anchor = oppositeHandle(id);
        expectPoint(
          handlePosition(start, next.matrix, anchor),
          handlePosition(start, base.matrix, anchor),
        );
        const after = poseParams(next);
        if (id === 'n' || id === 's') expect(after.scaleX).toBeCloseTo(before.scaleX, 6);
        else expect(after.scaleY).toBeCloseTo(before.scaleY, 6);
      }
    }
  });

  it('Alt 以参考点为中心：参考点不动，对着的控制点对称地走', () => {
    for (const base of [startPose(start), slanted()]) {
      const moved = movePivot(base, handlePosition(start, base.matrix, 'w'));
      for (const pose of [base, moved]) {
        for (const id of ['se', 'e', 's'] as const) {
          const next = drag(pose, id, 6, 4, { ...free, fromPivot: true });
          expectPoint(pivotPosition(next), pivotPosition(pose));
        }
      }
    }
    // 参考点在中心时对着的角走反方向的同样距离
    const next = drag(startPose(start), 'se', 10, 6, { ...free, fromPivot: true });
    expectPoint(handlePosition(start, next.matrix, 'se'), { x: 190, y: 246 });
    expectPoint(handlePosition(start, next.matrix, 'nw'), { x: 90, y: 194 });
  });

  it('Shift 等比：角控制点取变化大的那个倍数；边中点连另一个方向一起缩放，对边中点不动', () => {
    const corner = poseParams(drag(startPose(start), 'se', 80, 1, { ...free, keepRatio: true }));
    expect(corner.scaleX).toBeCloseTo(2, 6);
    expect(corner.scaleY).toBeCloseTo(2, 6);
    const pose = drag(startPose(start), 'e', 40, 0, { ...free, keepRatio: true });
    expect(poseParams(pose).scaleY).toBeCloseTo(1.5, 6);
    expectPoint(handlePosition(start, pose.matrix, 'w'), { x: 100, y: 220 });
    expectPoint(handlePosition(start, pose.matrix, 'e'), { x: 220, y: 220 });
    const corners = poseParams(drag(slanted(), 'ne', 31, -2, { ...free, keepRatio: true }));
    expect(corners.scaleX / corners.scaleY).toBeCloseTo(1.5, 6);
  });

  it('拖过头翻过去：对着的控制点不动，那个方向的倍数变成负的', () => {
    const next = drag(startPose(start), 'e', -100, 0);
    expectPoint(handlePosition(start, next.matrix, 'w'), { x: 100, y: 220 });
    expectPoint(handlePosition(start, next.matrix, 'e'), { x: 80, y: 220 });
    expect(poseParams(next).scaleX).toBeCloseTo(-0.25, 6);
    expect(poseParams(next).scaleY).toBeCloseTo(1, 6);
    expect(isMirrored(next.matrix)).toBe(true);
    const both = drag(startPose(start), 'se', -100, -60);
    expectPoint(handlePosition(start, both.matrix, 'nw'), { x: 100, y: 200 });
    expect(poseParams(both)).toMatchObject({ angle: 0 });
    expect(poseParams(both).scaleX).toBeLessThan(0);
    expect(poseParams(both).scaleY).toBeLessThan(0);
    expect(isMirrored(both.matrix)).toBe(false);
  });

  it('不许翻时停在最小尺寸；正好拖到零也不会压成一条线', () => {
    const next = drag(startPose(start), 'e', -100, 0, { ...free, allowFlip: false });
    expect(poseParams(next).scaleX).toBeCloseTo(MIN_SIDE / start.width, 9);
    const zero = drag(startPose(start), 'e', -80, 0);
    expect(Math.abs(poseParams(zero).scaleX)).toBeCloseTo(MIN_SIDE / start.width, 9);
  });

  it('边长是 0 的方向不缩放（水平线的框）', () => {
    const line: Rect = { x: 0, y: 50, width: 100, height: 0 };
    const next = scaleHandlePose(
      line,
      startPose(line),
      'e',
      { x: 100, y: 50 },
      { x: 150, y: 90 },
      { ...free, keepRatio: true },
    );
    expect(next.matrix[3]).toBe(1);
    expectPoint(handlePosition(line, next.matrix, 'e'), { x: 150, y: 50 });
  });
});

describe('斜切', () => {
  const skew = (pose: Pose, id: HandleId, dx: number, dy: number, fromPivot = false) => {
    const from = handlePosition(start, pose.matrix, id);
    return skewHandlePose(start, pose, id, from, { x: from.x + dx, y: from.y + dy }, fromPivot);
  };

  it('拖边中点：这条边沿自己挪，对边两个角都不动', () => {
    for (const base of [startPose(start), slanted()]) {
      for (const id of ['n', 'e', 's', 'w'] as const) {
        const [a, b] =
          id === 'n' || id === 's'
            ? [localHandle(start, 'w'), localHandle(start, 'e')]
            : [localHandle(start, 'n'), localHandle(start, 's')];
        const along = {
          x: applyMatrix(base.matrix, b.x, b.y).x - applyMatrix(base.matrix, a.x, a.y).x,
          y: applyMatrix(base.matrix, b.x, b.y).y - applyMatrix(base.matrix, a.x, a.y).y,
        };
        const length = Math.hypot(along.x, along.y);
        const step = { x: (along.x / length) * 12, y: (along.y / length) * 12 };
        const next = skew(base, id, step.x, step.y);
        const before = handlePosition(start, base.matrix, id);
        expectPoint(handlePosition(start, next.matrix, id), {
          x: before.x + step.x,
          y: before.y + step.y,
        });
        const opposite = oppositeHandle(id);
        expectPoint(
          handlePosition(start, next.matrix, opposite),
          handlePosition(start, base.matrix, opposite),
        );
        expect(isSkewed(next.matrix)).toBe(true);
      }
    }
  });

  it('按着 Alt 时过参考点的那条线不动', () => {
    const next = skew(startPose(start), 'n', 10, 0, true);
    expectPoint(pivotPosition(next), center);
    expectPoint(handlePosition(start, next.matrix, 'n'), { x: 150, y: 200 });
    expectPoint(handlePosition(start, next.matrix, 's'), { x: 130, y: 240 });
  });

  it('上边往右拖是正的斜切角（像斜体），数字对得上', () => {
    const next = skew(startPose(start), 'n', 40, 0);
    expect(poseParams(next).skew).toBeCloseTo(45, 6);
    expect(poseParams(next).angle).toBeCloseTo(0, 6);
  });

  it('角控制点不做斜切', () => {
    const base = startPose(start);
    expect(skew(base, 'se', 10, 10)).toBe(base);
  });
});

describe('旋转、翻转、参考点', () => {
  it('旋转绕参考点转，参考点不动；角度接着累计', () => {
    const base = movePivot(startPose(start), { x: 100, y: 200 });
    const next = rotatePose(rotatePose(base, 30), 45);
    expectPoint(pivotPosition(next), { x: 100, y: 200 });
    expect(next.angle).toBeCloseTo(75, 6);
    expect(poseParams(next).scaleX).toBeCloseTo(1, 6);
  });

  it('转过半圈仍然写成 180°，不写成负的倍数', () => {
    const half = rotatePose(startPose(start), 180);
    expect(half.angle).toBeCloseTo(180, 6);
    expect(poseParams(half).scaleX).toBeCloseTo(1, 6);
  });

  it('翻转过参考点的轴，参考点不动，框在原地翻过去', () => {
    const pose = mirrorPose(startPose(start), 'horizontal');
    expectPoint(pivotPosition(pose), center);
    expectPoint(handlePosition(start, pose.matrix, 'w'), { x: 180, y: 220 });
    expect(poseParams(pose).scaleX).toBeCloseTo(-1, 6);
    expect(poseParams(pose).angle).toBeCloseTo(0, 6);
    const down = mirrorPose(startPose(start), 'vertical');
    expectPoint(handlePosition(start, down.matrix, 'n'), { x: 140, y: 240 });
    expect(poseParams(down).scaleY).toBeCloseTo(-1, 6);
    // 转过的框水平翻：角度反过来
    const turned = mirrorPose(rotatePose(startPose(start), 30), 'horizontal');
    expect(turned.angle).toBeCloseTo(-30, 6);
  });

  it('参考点拖到别处后跟着框走，框本身不变', () => {
    const base = slanted();
    const moved = movePivot(base, { x: 7, y: 9 });
    expect(moved.matrix).toEqual(base.matrix);
    expectPoint(pivotPosition(moved), { x: 7, y: 9 });
    expectPoint(pivotPosition(movePose(moved, 5, -3)), { x: 12, y: 6 });
  });
});

describe('选项栏的数', () => {
  it('分解得回矩阵：缩放、斜切、旋转各种组合来回一致', () => {
    const cases = [
      { scaleX: 1.5, scaleY: 0.5, angle: 30, skew: 0 },
      { scaleX: 1, scaleY: 1, angle: -135, skew: 20 },
      { scaleX: -2, scaleY: 1, angle: 10, skew: -40 },
      { scaleX: 1, scaleY: -0.25, angle: 170, skew: 5 },
    ];
    for (const params of cases) {
      const pose = withParams(start, startPose(start), params);
      const back = decompose(pose.matrix, params.angle);
      expect(back.scaleX).toBeCloseTo(params.scaleX, 6);
      expect(back.scaleY).toBeCloseTo(params.scaleY, 6);
      expect(back.angle).toBeCloseTo(params.angle, 6);
      expect(back.skew).toBeCloseTo(params.skew, 6);
      // 改缩放、角度、斜切时参考点不动
      expectPoint(pivotPosition(pose), center);
    }
  });

  it('只改位置：参考点挪到那里，形状不变', () => {
    const base = slanted();
    const next = withParams(start, base, { position: { x: 300, y: 100 } });
    expectPoint(pivotPosition(next), { x: 300, y: 100 });
    expect(next.matrix.slice(0, 4)).toEqual(base.matrix.slice(0, 4));
  });

  it('改角度时缩放、斜切照旧；倍数写 0 时停在最小尺寸，斜切角有上限', () => {
    const base = slanted();
    const turned = poseParams(withParams(start, base, { angle: 45 }));
    expect(turned.scaleX).toBeCloseTo(1.5, 6);
    expect(turned.angle).toBeCloseTo(45, 6);
    const flat = poseParams(withParams(start, startPose(start), { scaleY: 0, skew: 120 }));
    expect(flat.scaleY).toBeCloseTo(MIN_SIDE / start.height, 9);
    expect(flat.skew).toBeCloseTo(85, 6);
  });
});

describe('会话里的撤销', () => {
  const session = (): TransformSession => ({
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
  });

  it('每个动作记一次，Ctrl+Z 退回上一个动作之前；没变化不记', () => {
    let current = recordPose(session(), movePose(startPose(start), 10, 0));
    current = recordPose(current, rotatePose(current.pose, 15));
    current = recordPose(current, current.pose);
    expect(current.past).toHaveLength(2);
    current = undoPose(current);
    expect(isTranslation(current.pose.matrix)).toBe(true);
    current = undoPose(current);
    expect(isIdentity(current.pose.matrix)).toBe(true);
    expect(undoPose(current)).toBe(current);
  });

  it('拖动结束时记的是拖动开始前的样子', () => {
    const base = session();
    const middle = { ...base, pose: movePose(base.pose, 3, 3) };
    const done = recordPose(middle, movePose(base.pose, 8, 8), base.pose);
    expect(done.past).toEqual([base.pose]);
  });
});

describe('矩阵的几种判断', () => {
  it('单位矩阵、平移、轴对齐、镜像、斜切', () => {
    expect(isIdentity(IDENTITY_MATRIX)).toBe(true);
    expect(isTranslation([1, 0, 0, 1, 3, 4])).toBe(true);
    expect(isIdentity([1, 0, 0, 1, 3, 4])).toBe(false);
    expect(isAxisAligned([2, 0, 0, -1, 0, 0])).toBe(true);
    expect(isAxisAligned([0, 1, -1, 0, 0, 0])).toBe(true);
    expect(isAxisAligned(slanted().matrix)).toBe(false);
    expect(isMirrored([-1, 0, 0, 1, 0, 0])).toBe(true);
    expect(isSkewed([1, 0, 0.5, 1, 0, 0])).toBe(true);
    expect(isSkewed(slanted().matrix)).toBe(false);
  });
});
