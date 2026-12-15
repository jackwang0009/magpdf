import { describe, expect, it } from 'vitest';
import {
  SEAM_STRIP_MIN_MM,
  SEAM_STRIP_WARN_MM,
  SEAM_WIDTH_MAX_MM,
  SEAM_WIDTH_MIN_MM,
  seamStampHeight,
  seamStripColumns,
  seamStripIndex,
  seamStripRect,
} from './seamGeometry';

describe('骑缝章怎么切', () => {
  it('图片按像素宽度等分，边界四舍五入', () => {
    expect([0, 1, 2].map((i) => seamStripColumns(100, 3, i))).toEqual([
      [0, 33],
      [33, 67],
      [67, 100],
    ]);
    // 10 列分 4 条：2.5、5、7.5 的边界进位
    expect([0, 1, 2, 3].map((i) => seamStripColumns(10, 4, i))).toEqual([
      [0, 3],
      [3, 5],
      [5, 8],
      [8, 10],
    ]);
  });

  it('各条首尾相接、不漏不重，宽度最多差一列', () => {
    for (const [pixelWidth, count] of [
      [200, 7],
      [99, 98],
      [1000, 200],
      [83, 80],
      [5, 5],
    ] as const) {
      let next = 0;
      const widths: number[] = [];
      for (let i = 0; i < count; i++) {
        const [from, to] = seamStripColumns(pixelWidth, count, i);
        expect(from).toBe(next);
        widths.push(to - from);
        next = to;
      }
      expect(next).toBe(pixelWidth);
      expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
      expect(Math.min(...widths)).toBeGreaterThanOrEqual(1);
    }
  });

  it('盖在右边：第 1 页拿最左边的一条，依次往右；盖在左边：第 1 页拿最右边的一条，依次往左', () => {
    expect([0, 1, 2, 3].map((page) => seamStripIndex('right', page, 4))).toEqual([0, 1, 2, 3]);
    expect([0, 1, 2, 3].map((page) => seamStripIndex('left', page, 4))).toEqual([3, 2, 1, 0]);
  });

  it('整枚印章的高按图片的高宽比', () => {
    expect(seamStampHeight(100, 200, 100)).toBe(50);
    expect(seamStampHeight(60, 90, 180)).toBe(120);
  });

  it('一条的位置：贴着页面的右边（左边）；不给 top 在页面上下居中，给了就是印章顶边离页面顶边的距离', () => {
    const layout = {
      edge: 'right',
      count: 3,
      stampWidth: 99,
      stampHeight: 50,
      pixelWidth: 99,
    } as const;
    const page = { width: 600, height: 800 };
    expect(seamStripRect(layout, 0, page, null)).toEqual({
      x: 600 - 33,
      y: 375,
      width: 33,
      height: 50,
    });
    expect(seamStripRect(layout, 2, page, 100)).toEqual({
      x: 600 - 33,
      y: 100,
      width: 33,
      height: 50,
    });
    expect(seamStripRect({ ...layout, edge: 'left' }, 2, page, null)).toEqual({
      x: 0,
      y: 375,
      width: 33,
      height: 50,
    });
  });

  it('各条的宽度加起来是整枚印章的宽；列数不一样的条宽度也按列数算', () => {
    const layout = {
      edge: 'right',
      count: 4,
      stampWidth: 100,
      stampHeight: 20,
      pixelWidth: 10,
    } as const;
    const widths = [0, 1, 2, 3].map(
      (strip) => seamStripRect(layout, strip, { width: 300, height: 400 }, null).width,
    );
    expect(widths).toEqual([30, 20, 30, 20]);
    expect(widths.reduce((sum, width) => sum + width, 0)).toBeCloseTo(100, 9);
  });

  it('宽度和每条宽度的界限：20–100 mm、每条 1.5 mm 起不提醒、0.5 mm 起引擎才收', () => {
    expect([SEAM_WIDTH_MIN_MM, SEAM_WIDTH_MAX_MM]).toEqual([20, 100]);
    expect([SEAM_STRIP_WARN_MM, SEAM_STRIP_MIN_MM]).toEqual([1.5, 0.5]);
  });
});
