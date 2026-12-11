import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { DEFAULT_SPLIT_FIELDS, checkSplit, fieldsFromGuess, splitCells } from './splitGrid';
import type { SplitFields } from './splitGrid';

const A4 = { width: mmToPt(210), height: mmToPt(297) };

function fields(patch: Partial<SplitFields>): SplitFields {
  return { ...DEFAULT_SPLIT_FIELDS, ...patch };
}

function problem(patch: Partial<SplitFields>, pages = [A4]): string {
  const check = checkSplit(fields(patch), pages);
  if (check.ok) throw new Error('应该不通过');
  return check.problem;
}

describe('按网格拆分的填写检查', () => {
  it('默认 2×2、没有页边距、和格子一样大：每格是页面的四分之一，不缩放', () => {
    const check = checkSplit(DEFAULT_SPLIT_FIELDS, [A4, A4]);
    expect(check).toMatchObject({ ok: true, count: 8, scale: 1 });
    if (!check.ok) return;
    expect(check.grid).toEqual({
      cols: 2,
      rows: 2,
      margins: { top: 0, right: 0, bottom: 0, left: 0 },
      labelSize: null,
    });
    expect(check.output.width).toBeCloseTo(A4.width / 2);
    expect(check.output.height).toBeCloseTo(A4.height / 2);
  });

  it('页边距是 mm；选了标签尺寸时每页是标签大小，格子等比缩放到放得下', () => {
    const check = checkSplit(
      fields({
        cols: '2',
        rows: '2',
        top: '10',
        bottom: '10',
        left: '5',
        right: '5',
        label: '100x150',
      }),
      [A4],
    );
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(check.grid.margins.top).toBeCloseTo(mmToPt(10));
    expect(check.grid.margins.left).toBeCloseTo(mmToPt(5));
    expect(check.grid.labelSize![0]).toBeCloseTo(mmToPt(100));
    expect(check.grid.labelSize![1]).toBeCloseTo(mmToPt(150));
    // 格子 100×138.5 mm，标签 100×150：按宽缩放，正好 100%
    expect(check.scale).toBeCloseTo(1);
    const small = checkSplit(fields({ label: '60x40' }), [A4]);
    // 格子 105×148.5 mm 放进 60×40：按高缩到 40/148.5
    expect(small.ok && small.scale).toBeCloseTo(40 / 148.5);
    const custom = checkSplit(fields({ label: 'custom', labelWidth: '80', labelHeight: '120' }), [
      A4,
    ]);
    expect(custom.ok && custom.output.width).toBeCloseTo(mmToPt(80));
  });

  it('填错了说明哪里不对', () => {
    for (const cols of ['0', '11', '1.5', '', 'x']) {
      expect(problem({ cols })).toBe(t.split.badCount);
    }
    expect(problem({ rows: '0' })).toBe(t.split.badCount);
    expect(problem({ top: '-1' })).toBe(t.split.badMargin);
    expect(problem({ left: '' })).toBe(t.split.badMargin);
    expect(problem({ label: 'custom', labelWidth: '4' })).toBe(t.split.badLabel);
    expect(problem({ label: 'custom', labelHeight: '1001' })).toBe(t.split.badLabel);
    // A4 宽 210 mm，去掉 200 mm 页边距分 3 列，每列不到 5 mm
    expect(problem({ cols: '3', left: '100', right: '100' })).toBe(t.split.tooSmall);
    const narrow = { width: mmToPt(20), height: mmToPt(297) };
    // 20 mm 宽的页分 5 列，每列 4 mm
    expect(problem({ cols: '5' }, [A4, narrow])).toBe(format(t.split.tooSmallPage, { n: 2 }));
    const many = Array.from({ length: 101 }, () => A4);
    expect(problem({ cols: '10', rows: '10' }, many)).toBe(format(t.split.tooMany, { n: 10100 }));
  });

  it('格子从上到下、从左到右；自动检测的结果换掉行列和页边距（mm，一位小数）', () => {
    const grid = {
      cols: 2,
      rows: 2,
      margins: { top: 10, right: 20, bottom: 30, left: 40 },
      labelSize: null,
    };
    expect(splitCells(grid, { width: 240, height: 240 })).toEqual([
      { x: 40, y: 10, width: 90, height: 100 },
      { x: 130, y: 10, width: 90, height: 100 },
      { x: 40, y: 110, width: 90, height: 100 },
      { x: 130, y: 110, width: 90, height: 100 },
    ]);
    const guessed = fieldsFromGuess(fields({ label: '100x150' }), {
      cols: 3,
      rows: 2,
      margins: { top: mmToPt(5), right: mmToPt(2.04), bottom: 0, left: mmToPt(12.36) },
    });
    expect(guessed).toEqual(
      fields({
        cols: '3',
        rows: '2',
        top: '5',
        right: '2',
        bottom: '0',
        left: '12.4',
        label: '100x150',
      }),
    );
  });
});
