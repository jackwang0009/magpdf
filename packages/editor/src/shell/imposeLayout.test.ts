import type { ImposeLayout } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import cases from '../../../../tests/impose/layout-cases.json';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import {
  cellMmLabel,
  cellRect,
  checkImpose,
  mmLabel,
  placementAt,
  sheetPlacements,
} from './imposeLayout';
import type { CellRect, ImposeCheck } from './imposeLayout';
import type { PageSize } from './splitGrid';

interface ExpectedPlacement {
  readonly sheet: number;
  readonly cell: number;
  readonly page: number;
  readonly rect: readonly [number, number, number, number];
  readonly rotated: boolean;
  readonly scale: number;
}

interface Case {
  readonly name: string;
  readonly layout: ImposeLayout;
  readonly pages: readonly (readonly [number, number])[];
  readonly expect:
    | { readonly problem: string; readonly message: string }
    | {
        readonly cell: readonly [number, number];
        readonly total: number;
        readonly sheets: number;
        readonly placements: readonly ExpectedPlacement[];
      };
}

const shared = cases.cases as unknown as readonly Case[];

const sizes = (pages: readonly (readonly [number, number])[]): PageSize[] =>
  pages.map(([width, height]) => ({ width, height }));

/** 长度差 0.01 pt 以内算一样 */
function close(actual: CellRect, expected: readonly number[]): void {
  actual.forEach((value, index) => expect(Math.abs(value - expected[index]!)).toBeLessThan(0.01));
}

describe('拼版的版面计算（和引擎共用 tests/impose/layout-cases.json）', () => {
  it('整个例子文件都在', () => {
    expect(shared.length).toBeGreaterThanOrEqual(41);
  });

  it.each(shared.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    const pages = sizes(item.pages);
    const check = checkImpose(item.layout, pages);
    const expected = item.expect;
    if ('problem' in expected) {
      expect(check).toEqual({ ok: false, problem: expected.problem, message: expected.message });
      return;
    }
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(Math.abs(check.cell.width - expected.cell[0])).toBeLessThan(0.01);
    expect(Math.abs(check.cell.height - expected.cell[1])).toBeLessThan(0.01);
    expect(check.total).toBe(expected.total);
    expect(check.sheets).toBe(expected.sheets);
    expected.placements.forEach((wanted, index) => {
      const placed = placementAt(item.layout, pages, index)!;
      expect([placed.sheet, placed.cell, placed.page, placed.rotated]).toEqual([
        wanted.sheet,
        wanted.cell,
        wanted.page,
        wanted.rotated,
      ]);
      close(placed.rect, wanted.rect);
      expect(Math.abs(placed.scale - wanted.scale)).toBeLessThan(0.0001);
    });
    // 一张张纸上的摆放加起来正好是全部，纸数和算出来的一样
    const placedOn = Array.from({ length: check.sheets + 1 }, (_, sheet) =>
      sheetPlacements(item.layout, pages, sheet),
    );
    expect(placedOn.flat()).toHaveLength(check.total);
    expect(placedOn[check.sheets]).toEqual([]);
    for (const [sheet, list] of placedOn.entries()) {
      for (const placed of list) expect(placed.sheet).toBe(sheet);
    }
  });
});

/** A4 纵向 2×2、没有页边距，实际大小。 */
const GRID: ImposeLayout = {
  sheet: [mmToPt(210), mmToPt(297)],
  cols: 2,
  rows: 2,
  margins: { top: 0, right: 0, bottom: 0, left: 0 },
  gaps: [0, 0],
  scale: 'actual',
  rotate: true,
  copies: 1,
  fill: false,
  start: 0,
  order: 'across',
  borders: false,
  annotations: true,
};

const label = (width: number, height: number): PageSize => ({
  width: mmToPt(width),
  height: mmToPt(height),
});

function problem(check: ImposeCheck): string {
  if (check.ok) throw new Error('应该拼不了');
  return check.message;
}

describe('拼版的版面计算：例子文件之外的', () => {
  it('缩放时有页面缩小了才提醒缩小：给缩得最小的那个倍数', () => {
    // 格子 105 × 148.5 mm：100 × 150 的标签缩到 99%，A4 的页缩到一半
    const fit = { ...GRID, scale: 'fit' as const };
    const check = checkImpose(fit, [label(50, 50), label(100, 150), label(210, 297)]);
    expect(check.ok && check.shrink).toBeCloseTo(0.5, 4);
    const little = checkImpose(fit, [label(100, 150)]);
    expect(little.ok && little.shrink).toBeCloseTo(148.5 / 150, 4);
    // 放得下实际大小的（放大也算）不提醒
    const larger = checkImpose(fit, [label(50, 50), label(104, 148)]);
    expect(larger.ok && larger.shrink).toBeNull();
    // 实际大小时放得下就没有缩小可提醒
    const actual = checkImpose(GRID, [label(100, 100)]);
    expect(actual.ok && actual.shrink).toBeNull();
  });

  it('页边距框里不是数时另说一句，是负数时照引擎的话', () => {
    const margins = (top: number) => ({ ...GRID, margins: { ...GRID.margins, top } });
    expect(problem(checkImpose(margins(NaN), [label(10, 10)]))).toBe(
      t.impose.problems.marginsNotNumber,
    );
    expect(problem(checkImpose(margins(-1), [label(10, 10)]))).toBe(t.impose.problems.margins);
  });

  it('页面尺寸不是正数时说是哪一页（引擎才会遇到）', () => {
    const pages = [label(10, 10), { width: 0, height: 10 }];
    expect(problem(checkImpose(GRID, pages))).toBe(format(t.impose.problems.pageSize, { page: 2 }));
  });

  it('先竖后横时第几格在第几列、第几行', () => {
    const down = { ...GRID, order: 'down' as const };
    const [left, top, right] = cellRect(down, 1);
    expect([left, top, right]).toEqual([0, mmToPt(297) / 2, mmToPt(210) / 2]);
  });

  it('mm 保留一位小数、整数不带小数，不够 5 mm 的格子不四舍五入成 5', () => {
    expect(mmLabel(mmToPt(74.25))).toBe('74.3');
    expect(mmLabel(mmToPt(37.125))).toBe('37.1');
    expect(mmLabel(mmToPt(70))).toBe('70');
    expect(mmLabel(mmToPt(-3))).toBe('0');
    expect(cellMmLabel(mmToPt(4.97))).toBe('4.9');
    expect(cellMmLabel(mmToPt(5))).toBe('5');
  });
});
