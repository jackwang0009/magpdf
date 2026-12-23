import { describe, expect, it } from 'vitest';
import { mmToPt, unionRects } from '../geometry';
import type { Rect } from '../geometry';
import { resizeRectByHandle } from '../tools/handles';
import { PageLayout } from './pageLayout';
import { snapContext } from './snapContext';
import {
  alignmentLines,
  buildSnapTargets,
  moveFeedback,
  resizeFeedback,
  snapMove,
  snapObjectBoxes,
  snapPoint,
  snapResize,
  snapSquare,
} from './snapping';
import type { SnapOptions, SnapSources, SnapTargets } from './snapping';
import type { PageObject } from './types';

const page: Rect = { x: 0, y: 0, width: 600, height: 800 };
const options: SnapOptions = { threshold: 4.5 };

function targets(sources: Partial<SnapSources> = {}): SnapTargets {
  return buildSnapTargets({
    page,
    pageEdges: true,
    objects: [],
    guides: { x: [], y: [] },
    ...sources,
  });
}

/** 20×10 的框，左上角在 (x, y)。 */
const box = (x: number, y: number, width = 20, height = 10): Rect => ({ x, y, width, height });

const object = (id: string, bbox: Rect, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox,
  ...extra,
});

/** 挪完的框左上角在哪。 */
function moved(t: SnapTargets, rect: Rect, dx: number, dy: number, o = options) {
  const delta = snapMove(t, rect, dx, dy, o);
  return { x: rect.x + delta.x, y: rect.y + delta.y };
}

describe('能吸的东西', () => {
  it('页面的四边和中线：左中右、上中下都对得上，结果是准的', () => {
    const t = targets();
    // 左边对页面左边
    expect(moved(t, box(100, 100), -97, 0)).toEqual({ x: 0, y: 100 });
    // 右边对页面右边
    expect(moved(t, box(100, 100), 476.5, 0)).toEqual({ x: 580, y: 100 });
    // 中线对页面中线（300），上边的 100 和下边不动
    expect(moved(t, box(100, 100), 193, 0)).toEqual({ x: 290, y: 100 });
    // 下边对页面下边
    expect(moved(t, box(100, 100), 0, 688)).toEqual({ x: 100, y: 790 });
  });

  it('对象的边和中线', () => {
    const other = box(200, 300, 50, 40);
    const t = targets({ objects: [other] });
    expect(moved(t, box(100, 100), 97, 198)).toEqual({ x: 200, y: 300 });
    // 右边对它的中线（225）
    expect(moved(t, box(100, 100), 103.5, 0)).toEqual({ x: 205, y: 100 });
    // 中线对它的下边（340）
    expect(moved(t, box(100, 100), 0, 237)).toEqual({ x: 100, y: 335 });
  });

  it('参考线', () => {
    const t = targets({ guides: { x: [123], y: [456] } });
    expect(moved(t, box(100, 100), 21, 357)).toEqual({ x: 123, y: 456 });
  });

  it('网格：从页面左上角起，按步长算，页外没有', () => {
    const inner: Rect = { x: 10, y: 20, width: 100, height: 100 };
    const t = buildSnapTargets({
      page: inner,
      pageEdges: false,
      objects: [],
      guides: { x: [], y: [] },
    });
    const grid: SnapOptions = { threshold: 3, gridStep: 25 };
    expect(snapPoint(t, { x: 36, y: 68 }, grid)).toEqual({ x: 35, y: 70 });
    // 超过阈值不吸
    expect(snapPoint(t, { x: 40, y: 58 }, grid)).toEqual({ x: 40, y: 58 });
    // 页面外面的网格线没有
    expect(snapPoint(t, { x: 135.5, y: 70 }, grid)).toEqual({ x: 135.5, y: 70 });
  });

  it('阈值以内才吸，刚好在阈值上算吸', () => {
    const t = targets({ pageEdges: false, guides: { x: [100], y: [] } });
    expect(snapPoint(t, { x: 104.5, y: 7 }, options).x).toBe(100);
    expect(snapPoint(t, { x: 104.6, y: 7 }, options).x).toBe(104.6);
    // 缩放越大阈值（pt）越小：同样差 2 pt，阈值 1 pt 时不吸
    expect(snapPoint(t, { x: 102, y: 7 }, { threshold: 1 }).x).toBe(102);
  });

  it('界限是屏幕上的 6 px：缩放越大，页面上的距离越小', () => {
    const layout = new PageLayout([{ width: 600, height: 800 }]);
    const pages = [{ index: 0, width: 600, height: 800, objects: [] }];
    const to = { page: true, objects: true, guides: true, grid: true };
    const left = layout.pageRect(0).x;
    /** 这个缩放下，离页面左边 `off` pt 的一点吸过去以后离多远 */
    const snapped = (zoom: number, off: number) => {
      const snap = snapContext({ layout, pages, zoom, to });
      const point = { x: left + off, y: layout.pageRect(0).y + 100 };
      return snapPoint(snap.targets(0, []), point, snap).x - left;
    };
    // 100% 下 4 pt 是 5.3 px，吸得到；200% 下是 10.7 px，吸不到；50% 下 8 pt 也只有 5.3 px
    expect(snapped(1, 4)).toBe(0);
    expect(snapped(2, 4)).toBe(4);
    expect(snapped(0.5, 8)).toBe(0);
    expect(snapped(1, 8)).toBe(8);
  });

  it('空页面只有页面自己的线', () => {
    const t = targets();
    expect(t.x.map((line) => line.at)).toEqual([0, 300, 600]);
    expect(t.y.map((line) => line.at)).toEqual([0, 400, 800]);
  });

  it('另一页按它自己的位置和大小算（横着的页也一样）', () => {
    const second: Rect = { x: -100, y: 900, width: 800, height: 600 };
    const t = buildSnapTargets({
      page: second,
      pageEdges: true,
      objects: [],
      guides: { x: [], y: [] },
    });
    expect(moved(t, box(100, 1000), -197, 196)).toEqual({ x: -100, y: 1195 });
  });
});

describe('一样近时的先后', () => {
  // 各种东西都在 x = 100 和 x = 110 上，v = 105 离两边一样远
  const at = (sources: Partial<SnapSources>, o: SnapOptions = { threshold: 6 }) =>
    snapPoint(targets({ pageEdges: false, ...sources }), { x: 105, y: 3000 }, o).x;

  it('页面先于参考线', () => {
    const t = buildSnapTargets({
      page: { x: 110, y: 0, width: 600, height: 800 },
      pageEdges: true,
      objects: [],
      guides: { x: [100], y: [] },
    });
    expect(snapPoint(t, { x: 105, y: 3000 }, { threshold: 6 }).x).toBe(110);
  });

  it('参考线先于对象', () => {
    expect(at({ objects: [box(100, 0, 0, 0)], guides: { x: [110], y: [] } })).toBe(110);
  });

  it('对象先于网格', () => {
    const t = targets({ pageEdges: false, objects: [box(110, 0, 0, 0)] });
    expect(snapPoint(t, { x: 105, y: 3000 }, { threshold: 6, gridStep: 100 }).x).toBe(110);
  });

  it('近的先于远的，不管是什么', () => {
    expect(at({ objects: [box(103, 0, 0, 0)], guides: { x: [110], y: [] } })).toBe(103);
  });

  it('同一个位置上的几样合成一条：画线时范围取并集', () => {
    const t = targets({ pageEdges: false, objects: [box(50, 0), box(50, 100)] });
    const line = t.x.find((each) => each.at === 50)!;
    expect(line).toMatchObject({ kind: 'object', from: 0, to: 110 });
  });
});

describe('Shift 限定方向', () => {
  it('只在给的方向上吸', () => {
    const t = targets();
    const delta = snapMove(t, box(3, 3), 0, 0, options, { x: true, y: false });
    expect(delta).toEqual({ x: -3, y: 0 });
    expect(snapMove(t, box(3, 3), 0, 0, options, { x: false, y: false })).toEqual({ x: 0, y: 0 });
  });
});

describe('缩放', () => {
  const bbox = box(100, 100, 100, 50);
  const to = (handle: Parameters<typeof snapResize>[2], dx: number, dy: number, t: SnapTargets) => {
    const delta = snapResize(
      t,
      bbox,
      handle,
      dx,
      dy,
      { keepRatio: false, aboutCenter: false },
      options,
    );
    return resizeRectByHandle(bbox, handle, delta.x, delta.y);
  };

  it('只吸拖着的边：角上两条各对各的，没拖的边和中线不管', () => {
    const t = targets({ pageEdges: false, objects: [box(250, 200, 0, 0), box(150, 125, 0, 0)] });
    expect(to('se', 48, 47, t)).toEqual(box(100, 100, 150, 100));
    // 拖 e：右边对上，高不变（中线离 150 很近也不管）
    expect(to('e', 48, 46, t)).toEqual(box(100, 100, 150, 50));
    // 拖 n 时左右不动
    expect(to('n', -2, 22, t)).toEqual(box(100, 125, 100, 25));
  });

  it('以中心为准时吸拖着的那条边，对面跟着走', () => {
    const t = targets({ pageEdges: false, guides: { x: [260], y: [] } });
    const delta = snapResize(t, bbox, 'e', 57, 0, { keepRatio: false, aboutCenter: true }, options);
    expect(delta).toEqual({ x: 60, y: 0 });
  });

  it('等比时吸住近的那一条边，另一条按比例算，不再另外吸', () => {
    // 右边离 300 差 1；下边原样算出来是 199.5，离参考线 202 差 2.5：只吸右边，下边按比例
    const t = targets({ pageEdges: false, guides: { x: [300], y: [202] } });
    const delta = snapResize(
      t,
      bbox,
      'se',
      99,
      10,
      { keepRatio: true, aboutCenter: false },
      options,
    );
    const result = resizeRectByHandle(bbox, 'se', delta.x, delta.y, true);
    expect(result.width).toBeCloseTo(200, 9);
    expect(result.height).toBeCloseTo(100, 9);
  });

  it('等比时两条边里离得近的那条说了算（包括下边）', () => {
    const t = targets({ pageEdges: false, guides: { x: [297], y: [200] } });
    const delta = snapResize(
      t,
      bbox,
      'se',
      99,
      0,
      { keepRatio: true, aboutCenter: false },
      options,
    );
    const result = resizeRectByHandle(bbox, 'se', delta.x, delta.y, true);
    expect(result.height).toBeCloseTo(100, 9);
    expect(result.width).toBeCloseTo(200, 9);
  });

  it('等比加以中心为准', () => {
    const t = targets({ pageEdges: false, guides: { x: [303], y: [] } });
    const delta = snapResize(
      t,
      bbox,
      'se',
      101,
      0,
      { keepRatio: true, aboutCenter: true },
      options,
    );
    // 中心 (150, 125)，右边到 303：宽 306，高按比例 153
    const result = resizeRectByHandle(bbox, 'se', delta.x * 2, delta.y * 2, true);
    expect(result.width).toBeCloseTo(306, 9);
    expect(result.height).toBeCloseTo(153, 9);
  });

  it('对齐线只画拖着的边', () => {
    const t = targets({ pageEdges: false, objects: [box(250, 0, 0, 0), box(0, 100, 0, 0)] });
    expect(resizeFeedback(t, box(100, 100, 150, 50), 'e').lines).toEqual([
      { axis: 'x', at: 250, from: 0, to: 150 },
    ]);
    // 上边没拖，不画
    expect(resizeFeedback(t, box(100, 100, 150, 50), 's').lines).toEqual([]);
  });
});

describe('画框', () => {
  it('画正方形时吸住近的一条边，另一条照着同样的边长', () => {
    const t = targets({ pageEdges: false, guides: { x: [200], y: [] } });
    expect(snapSquare(t, { x: 100, y: 100 }, { x: 197, y: 190 }, options)).toEqual({
      x: 200,
      y: 200,
    });
    // 往左上画
    expect(snapSquare(t, { x: 300, y: 300 }, { x: 203, y: 250 }, options)).toEqual({
      x: 200,
      y: 200,
    });
  });
});

describe('对齐线', () => {
  it('从对上的那个东西画到选区；参考线只画在选区旁边；同一条线只画一次', () => {
    const t = targets({
      pageEdges: false,
      objects: [box(100, 500, 20, 10)],
      guides: { x: [120], y: [] },
    });
    expect(alignmentLines(t, box(100, 100), [100, 110, 120], [])).toEqual([
      { axis: 'x', at: 100, from: 100, to: 510 },
      { axis: 'x', at: 110, from: 100, to: 510 },
      { axis: 'x', at: 120, from: 100, to: 510 },
    ]);
    const guideOnly = targets({ pageEdges: false, guides: { x: [120], y: [] } });
    expect(alignmentLines(guideOnly, box(100, 100), [120, 120], [])).toEqual([
      { axis: 'x', at: 120, from: 100, to: 110 },
    ]);
  });

  it('对上页面时从页面的一头画到另一头', () => {
    expect(alignmentLines(targets(), box(0, 100), [0], [])).toEqual([
      { axis: 'x', at: 0, from: 0, to: 800 },
    ]);
  });
});

describe('等距', () => {
  // 左边 [0, 40]，右边 [200, 260]：宽 20 的框放在中间时两边各空 70，左边在 110
  const left = box(0, 100, 40, 10);
  const right = box(200, 105, 60, 10);

  it('同一行两个对象中间、两边空隙相等时也是候选', () => {
    const t = targets({ pageEdges: false, objects: [left, right] });
    const delta = snapMove(t, box(80, 100), 27.5, 0, options);
    expect(delta.x).toBeCloseTo(30, 9);
  });

  it('标出两段空隙', () => {
    const t = targets({ pageEdges: false, objects: [left, right] });
    expect(moveFeedback(t, box(110, 100)).gaps).toEqual([
      { axis: 'x', from: 40, to: 110, cross: 105 },
      { axis: 'x', from: 130, to: 200, cross: 107.5 },
    ]);
    // 不相等时不标
    expect(moveFeedback(t, box(111, 100)).gaps).toEqual([]);
  });

  it('同一列也一样', () => {
    const t = targets({
      pageEdges: false,
      objects: [box(100, 0, 20, 30), box(100, 90, 20, 30)],
    });
    const delta = snapMove(t, box(100, 0), 0, 56, options);
    expect(delta.y).toBeCloseTo(55, 9);
  });

  it('不在同一行的不算；放不下时不算', () => {
    const away = targets({ pageEdges: false, objects: [left, box(200, 400, 60, 10)] });
    expect(snapMove(away, box(80, 100), 27.5, 0, options).x).toBe(27.5);
    // 两个中间只有 18，放不下 20 宽的框：居中（两边各压 1）不算候选，只能对到某一边
    const narrow = targets({ pageEdges: false, objects: [left, box(58, 100, 60, 10)] });
    expect(snapMove(narrow, box(39, 100), 0, 0, options)).toEqual({ x: 1, y: 0 });
  });
});

describe('对象的外框', () => {
  const group = [{ id: 'g1' }];
  const objects = [
    object('a', box(0, 0), { groups: group }),
    object('b', box(100, 0), { groups: group }),
    object('c', box(0, 100)),
    object('d', box(0, 200), { pickable: false }),
  ];

  it('正在拖的、看不见点不到的不算；编组按整组的外框算一个', () => {
    expect(snapObjectBoxes(objects, 0, new Set(['c']))).toEqual([
      unionRects([box(0, 0), box(100, 0)]),
    ]);
    expect(snapObjectBoxes(objects, 0, new Set())).toEqual([
      box(0, 100),
      unionRects([box(0, 0), box(100, 0)]),
    ]);
  });

  it('组里有正在拖的：剩下的按一个个算（组的外框会跟着走）', () => {
    expect(snapObjectBoxes(objects, 0, new Set(['a']))).toEqual([box(100, 0), box(0, 100)]);
  });

  it('进到组里时按这一层算', () => {
    const nested = [
      object('a', box(0, 0), { groups: [{ id: 'g1' }, { id: 'g2' }] }),
      object('b', box(50, 0), { groups: [{ id: 'g1' }, { id: 'g2' }] }),
      object('c', box(100, 0), { groups: [{ id: 'g1' }] }),
    ];
    expect(snapObjectBoxes(nested, 0, new Set())).toEqual([
      unionRects([box(0, 0), box(50, 0), box(100, 0)]),
    ]);
    expect(snapObjectBoxes(nested, 0, new Set(), { page: 0, ids: ['g1'] })).toEqual([
      box(100, 0),
      unionRects([box(0, 0), box(50, 0)]),
    ]);
  });
});

describe('快', () => {
  it('5000 个对象的页上算一次、拖一步要多久（打印出来，不当断言）', () => {
    const objects: Rect[] = [];
    for (let i = 0; i < 5000; i++) {
      // 位置铺得散，几乎没有重合的
      objects.push(box((i * 137.508) % 590, (i * 61.803) % 790, 7, 9));
    }
    const started = performance.now();
    const t = buildSnapTargets({ page, pageEdges: true, objects, guides: { x: [], y: [] } });
    const built = performance.now() - started;
    const selection = box(mmToPt(30), mmToPt(40), 60, 20);
    const steps = 2000;
    const begin = performance.now();
    for (let i = 0; i < steps; i++) {
      const delta = snapMove(t, selection, (i % 97) * 0.7, (i % 89) * 0.9, {
        threshold: 4.5,
        gridStep: mmToPt(1),
      });
      moveFeedback(t, box(selection.x + delta.x, selection.y + delta.y, 60, 20));
    }
    const perStep = (performance.now() - begin) / steps;
    console.log(`吸附：建 ${built.toFixed(2)} ms，每步 ${perStep.toFixed(4)} ms`);
    expect(t.x.length).toBeGreaterThan(5000);
  });
});
