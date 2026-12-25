import { describe, expect, it } from 'vitest';
import { translationMatrix } from '../document/pageSpace';
import type { PageObject } from '../document/types';
import { pageIndex } from '../document/groups';
import type { Rect } from '../geometry';
import { scopeHoles } from './scopeDim';
import type { DimInput } from './scopeDim';

const rect = (x: number): Rect => ({ x, y: 0, width: 10, height: 10 });
const rects: Record<string, Rect> = { a: rect(0), b: rect(20), c: rect(40) };

function holes(extra: Partial<DimInput> = {}) {
  return scopeHoles({
    members: ['a', 'b', 'c'],
    hidden: new Set(),
    rectOf: (id) => rects[id],
    keepOriginal: false,
    toScreenRect: (r) => ({ ...r, x: r.x + 1000 }),
    toScreen: (p) => ({ x: p.x + 1000, y: p.y }),
    ...extra,
  });
}

describe('进到编组里面时的挖空', () => {
  it('每个成员按看得见的外框挖一处；藏着的、找不到的不挖', () => {
    expect(holes().holes.map((h) => h.x)).toEqual([1000, 1020, 1040]);
    expect(holes({ hidden: new Set(['b']), members: ['a', 'b', 'x'] }).holes).toHaveLength(1);
  });

  it('拖着的挖在新位置上；预览只是虚线框（或拖的是复制品）时原处也挖', () => {
    const moved = new Map([['b', rect(100)]]);
    expect(holes({ moved }).holes.map((h) => h.x)).toEqual([1000, 1100, 1040]);
    expect(holes({ moved, keepOriginal: true }).holes.map((h) => h.x)).toEqual([
      1000, 1100, 1020, 1040,
    ]);
  });

  it('旋转、变换的预览挖变换后的四边形', () => {
    const transform = { ids: new Set(['c']), matrix: translationMatrix(5, 7) };
    const result = holes({ transform });
    expect(result.holes.map((h) => h.x)).toEqual([1000, 1020]);
    expect(result.quads).toEqual([
      [
        { x: 1045, y: 7 },
        { x: 1055, y: 7 },
        { x: 1055, y: 17 },
        { x: 1045, y: 17 },
      ],
    ]);
  });

  it('一页 5000 个对象、组里 500 个时算一帧的挖空很快', () => {
    const objects: PageObject[] = Array.from({ length: 5000 }, (_, i) => ({
      id: `p0-${i}`,
      type: 'path',
      name: '框',
      bbox: rect(i),
      ...(i % 10 === 0 ? { groups: [{ id: '000000a1' }] } : {}),
    }));
    const members = pageIndex(objects)
      .members.get('000000a1')!
      .map((object) => object.id);
    expect(members).toHaveLength(500);
    const index = pageIndex(objects).byId;
    const frames = 100;
    const start = performance.now();
    for (let frame = 0; frame < frames; frame++) {
      scopeHoles({
        members,
        hidden: new Set(),
        rectOf: (id) => index.get(id)?.bbox,
        keepOriginal: false,
        toScreenRect: (r) => ({ x: r.x * 1.5, y: r.y * 1.5, width: r.width * 1.5, height: 15 }),
        toScreen: (p) => p,
      });
    }
    const perFrame = (performance.now() - start) / frames;
    // 上限放得宽（慢机器上也过），实际数打出来看
    console.log(`500 个成员的挖空每帧 ${perFrame.toFixed(3)} ms`);
    expect(perFrame).toBeLessThan(20);
  });
});
