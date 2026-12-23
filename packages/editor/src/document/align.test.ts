import { describe, expect, it } from 'vitest';
import type { Rect } from '../geometry';
import { alignOffsets, distributeOffsets, isStill } from './align';
import type { AlignEdge } from './align';

const rects: Rect[] = [
  { x: 10, y: 20, width: 30, height: 10 },
  { x: 100, y: 50, width: 20, height: 40 },
];
const target: Rect = { x: 0, y: 0, width: 200, height: 100 };

const applied = (list: readonly Rect[], offsets: readonly { x: number; y: number }[]) =>
  list.map((r, i) => ({ ...r, x: r.x + offsets[i]!.x, y: r.y + offsets[i]!.y }));

describe('对齐', () => {
  it('六个方向各自对齐到目标框的边和中线，另一个方向不动', () => {
    const at = (edge: AlignEdge) => applied(rects, alignOffsets(rects, edge, target));
    expect(at('left').map((r) => r.x)).toEqual([0, 0]);
    expect(at('center').map((r) => r.x + r.width / 2)).toEqual([100, 100]);
    expect(at('right').map((r) => r.x + r.width)).toEqual([200, 200]);
    expect(at('top').map((r) => r.y)).toEqual([0, 0]);
    expect(at('middle').map((r) => r.y + r.height / 2)).toEqual([50, 50]);
    expect(at('bottom').map((r) => r.y + r.height)).toEqual([100, 100]);
    expect(at('left').map((r) => r.y)).toEqual([20, 50]);
    expect(at('top').map((r) => r.x)).toEqual([10, 100]);
  });

  it('本来就在边上的算没动', () => {
    expect(isStill(alignOffsets([rects[0]!], 'left', rects[0]!)[0]!)).toBe(true);
    expect(isStill({ x: 0.005, y: -0.005 })).toBe(true);
    expect(isStill({ x: 0.02, y: 0 })).toBe(false);
  });
});

describe('分布', () => {
  it('两头不动，中间的挪到间隙一样大；和给的顺序无关', () => {
    const list: Rect[] = [
      { x: 90, y: 0, width: 10, height: 10 },
      { x: 0, y: 0, width: 20, height: 10 },
      { x: 25, y: 0, width: 30, height: 10 },
    ];
    const next = applied(list, distributeOffsets(list, 'horizontal'));
    expect(next[0]).toEqual(list[0]);
    expect(next[1]).toEqual(list[1]);
    // 20 到 90 之间放 30 宽的，两边各空 20
    expect(next[2]!.x).toBeCloseTo(40, 9);
  });

  it('竖直方向按 y 分布；不到三个都不动', () => {
    const list: Rect[] = [
      { x: 0, y: 0, width: 5, height: 10 },
      { x: 3, y: 12, width: 5, height: 10 },
      { x: 9, y: 50, width: 5, height: 20 },
    ];
    const next = applied(list, distributeOffsets(list, 'vertical'));
    expect(next.map((r) => r.x)).toEqual([0, 3, 9]);
    expect(next[1]!.y - 10).toBeCloseTo(next[2]!.y - (next[1]!.y + 10), 9);
    expect(distributeOffsets(list.slice(0, 2), 'vertical')).toEqual([
      { x: 0, y: 0 },
      { x: 0, y: 0 },
    ]);
  });

  it('放不下时间隙是负的，重叠量也一样', () => {
    const list: Rect[] = [
      { x: 0, y: 0, width: 40, height: 10 },
      { x: 10, y: 0, width: 40, height: 10 },
      { x: 50, y: 0, width: 40, height: 10 },
    ];
    const next = applied(list, distributeOffsets(list, 'horizontal'));
    expect(next[1]!.x).toBeCloseTo(25, 9);
  });
});
