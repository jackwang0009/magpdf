import { describe, expect, it } from 'vitest';
import { mmToPt, ptToMm } from '../geometry';
import { t } from '../i18n';
import {
  NO_CROP,
  checkCut,
  clampToPage,
  cropProblem,
  cropRect,
  cropState,
  defaultCorrection,
  defaultPoint,
  distanceMm,
  dragInsets,
  editCropText,
  movePoint,
  nearestPoint,
  parseInset,
  placePoint,
  resultText,
} from './overlayCut';
import type { CutInput, PageSize } from './overlayCut';

/** 一张 A4 */
const PAGE: PageSize = { width: mmToPt(210), height: mmToPt(297) };

const point = (x: number, y: number) => ({ x: mmToPt(x), y: mmToPt(y) });

function input(patch: Partial<CutInput> = {}): CutInput {
  return {
    pageIndex: 0,
    page: PAGE,
    crop: cropState(),
    points: [],
    correction: 'none',
    actualText: '',
    widthText: '',
    ...patch,
  };
}

describe('套打裁剪：四边裁掉多少', () => {
  it('格子里写一位小数', () => {
    expect(cropState({ left: 0, top: 1.5, right: 12, bottom: 0.1 }).texts).toEqual({
      left: '0.0',
      top: '1.5',
      right: '12.0',
      bottom: '0.1',
    });
  });

  it('只认 0 或更大的数，保留一位小数', () => {
    expect(parseInset('0')).toBe(0);
    expect(parseInset(' 12.34 ')).toBe(12.3);
    expect(parseInset('')).toBeNull();
    expect(parseInset('  ')).toBeNull();
    expect(parseInset('-1')).toBeNull();
    expect(parseInset('abc')).toBeNull();
    expect(parseInset('1e999')).toBeNull();
  });

  it('打对了的数马上进框，打了一半或写错的不进', () => {
    const typed = editCropText(cropState(), 'left', '10', PAGE);
    expect(typed.insets.left).toBe(10);
    expect(typed.texts.left).toBe('10');
    const half = editCropText(typed, 'left', '1x', PAGE);
    expect(half.insets.left).toBe(10);
    expect(half.texts.left).toBe('1x');
  });

  it('裁得比页面还大的数不进框；对边改小之后它自己生效', () => {
    const wide = editCropText(cropState(), 'right', '150', PAGE);
    expect(wide.insets.right).toBe(150);
    const both = editCropText(wide, 'left', '100', PAGE);
    expect(both.insets.left).toBe(0);
    expect(cropProblem(both, PAGE)?.text).toBe(
      t.overlayDialog.cropTooWide.replace('{size}', '210.0'),
    );
    const fixed = editCropText(both, 'right', '20', PAGE);
    expect(fixed.insets).toEqual({ left: 100, top: 0, right: 20, bottom: 0 });
    expect(cropProblem(fixed, PAGE)).toBeNull();
  });

  it('空着的和写错的分开说：空着是还没填，写错了是出错', () => {
    expect(cropProblem(editCropText(cropState(), 'top', '', PAGE), PAGE)).toEqual({
      text: t.overlayDialog.cropNotNumber,
      missing: true,
    });
    expect(cropProblem(editCropText(cropState(), 'top', '-3', PAGE), PAGE)).toEqual({
      text: t.overlayDialog.cropNotNumber,
      missing: false,
    });
    expect(cropProblem(editCropText(cropState(), 'bottom', '300', PAGE), PAGE)?.text).toBe(
      t.overlayDialog.cropTooTall.replace('{size}', '297.0'),
    );
  });

  it('拖右边只改右边：往左拖是多裁掉，往右拖不会超出页面', () => {
    const start = { left: 5, top: 5, right: 10, bottom: 5 };
    expect(dragInsets(start, 'e', -20, 99, PAGE)).toEqual({ ...start, right: 30 });
    expect(dragInsets(start, 'e', 50, 0, PAGE)).toEqual({ ...start, right: 0 });
    expect(dragInsets(start, 'w', 3.24, 0, PAGE)).toEqual({ ...start, left: 8.2 });
  });

  it('拖角同时改两边', () => {
    expect(dragInsets(NO_CROP, 'nw', 10, 20, PAGE)).toEqual({
      left: 10,
      top: 20,
      right: 0,
      bottom: 0,
    });
    expect(dragInsets(NO_CROP, 'se', -10, -20, PAGE)).toEqual({
      left: 0,
      top: 0,
      right: 10,
      bottom: 20,
    });
  });

  it('拖过了对边也至少留 1 mm', () => {
    const insets = dragInsets({ ...NO_CROP, right: 100 }, 'w', 500, 0, PAGE);
    expect(insets.left).toBeCloseTo(210 - 100 - 1, 5);
    expect(dragInsets(NO_CROP, 'n', 0, 1000, PAGE).top).toBeCloseTo(296, 5);
  });

  it('留下的那一块换成 pt', () => {
    const [x, y, width, height] = cropRect({ left: 10, top: 20, right: 30, bottom: 40 }, PAGE);
    expect([x, y, width, height].map(ptToMm).map((v) => Math.round(v * 10) / 10)).toEqual([
      10, 20, 170, 237,
    ]);
  });
});

describe('套打校正：量两点', () => {
  it('点在页面外面时收到页面里', () => {
    expect(clampToPage({ x: -5, y: 9999 }, PAGE)).toEqual({ x: 0, y: PAGE.height });
  });

  it('前两下放两个点，之后挪离得近的那个', () => {
    const one = placePoint([], point(10, 10), PAGE);
    expect(one.index).toBe(0);
    const two = placePoint(one.points, point(110, 10), PAGE);
    expect(two.index).toBe(1);
    const moved = placePoint(two.points, point(100, 30), PAGE);
    expect(moved.index).toBe(1);
    expect(moved.points).toEqual([point(10, 10), point(100, 30)]);
    expect(nearestPoint(two.points, point(30, 10))).toBe(0);
  });

  it('两点距离按 mm 算；挪点 0.1 mm，出不了页面', () => {
    expect(distanceMm(point(10, 10), point(40, 50))).toBeCloseTo(50, 6);
    const moved = movePoint(point(10, 10), 0.1, -1, PAGE);
    expect(ptToMm(moved.x)).toBeCloseTo(10.1, 6);
    expect(ptToMm(moved.y)).toBeCloseTo(9, 6);
    expect(movePoint(point(0, 0), -1, -1, PAGE)).toEqual({ x: 0, y: 0 });
  });

  it('键盘放的两个点在裁剪框里中线上，分得开', () => {
    const insets = { left: 10, top: 0, right: 0, bottom: 197 };
    const first = defaultPoint(0, insets, PAGE);
    const second = defaultPoint(1, insets, PAGE);
    expect(ptToMm(first.x)).toBeCloseTo(60, 6);
    expect(ptToMm(second.x)).toBeCloseTo(160, 6);
    expect(ptToMm(first.y)).toBeCloseTo(50, 6);
    expect(distanceMm(first, second)).toBeCloseTo(100, 6);
  });
});

describe('套打校正：比例和新页面', () => {
  it('尺寸是猜的默认按实际宽度校正，不然默认不校正', () => {
    expect(defaultCorrection({ sizeGuessed: true })).toBe('width');
    expect(defaultCorrection({ sizeGuessed: false })).toBe('none');
  });

  it('不校正：比例 1，新页面就是裁剪之后的大小', () => {
    const crop = cropState({ left: 5, top: 5, right: 5, bottom: 12 });
    const check = checkCut(input({ pageIndex: 2, crop }));
    expect(check.cut).toEqual({ page: 2, crop: cropRect(crop.insets, PAGE), scale: 1 });
    expect(check.output?.width).toBeCloseTo(200, 6);
    expect(check.output?.height).toBeCloseTo(280, 6);
    expect(resultText(check)).toBe('新文档的页面：200.0 × 280.0 mm');
  });

  it('按两点的实际距离：比例是实际长度除以量得的长度', () => {
    const points = [point(10, 10), point(110, 10)];
    const check = checkCut(input({ correction: 'points', points, actualText: '101.2' }));
    expect(check.measuredMm).toBeCloseTo(100, 6);
    expect(check.cut?.scale).toBeCloseTo(1.012, 9);
    expect(resultText(check)).toBe('新文档的页面：212.5 × 300.6 mm（放大到 101.2%）');
  });

  it('按单据的实际宽度：比例是实际宽度除以裁剪之后的宽度', () => {
    const crop = cropState({ ...NO_CROP, left: 5, right: 5 });
    const check = checkCut(input({ correction: 'width', crop, widthText: '180' }));
    expect(check.cut?.scale).toBeCloseTo(180 / 200, 9);
    expect(resultText(check)).toBe('新文档的页面：180.0 × 267.3 mm（缩小到 90.0%）');
  });

  it('校正比例四舍五入后是 100.0% 时不写括号', () => {
    const check = checkCut(input({ correction: 'width', widthText: '210.02' }));
    expect(resultText(check)).toBe('新文档的页面：210.0 × 297.0 mm');
  });

  it('量两点没点全、没填实际距离时说明缺什么，不能新建', () => {
    const problem = (patch: Partial<CutInput>) =>
      checkCut(input({ correction: 'points', ...patch }));
    expect(problem({}).problems.correction).toEqual({
      text: t.overlayDialog.needTwoPoints,
      missing: true,
    });
    expect(problem({ points: [point(10, 10)] }).problems.correction?.text).toBe(
      t.overlayDialog.needSecondPoint,
    );
    const ready = { points: [point(10, 10), point(110, 10)] };
    expect(problem(ready).problems.correction?.text).toBe(t.overlayDialog.needActual);
    expect(problem({ ...ready, actualText: '0' }).problems.correction).toEqual({
      text: t.overlayDialog.badActual,
      missing: false,
    });
    for (const check of [problem({}), problem(ready)]) {
      expect(check.cut).toBeNull();
      expect(check.scale).toBeNull();
      expect(resultText(check)).toBe(t.overlayDialog.resultUnknown);
    }
  });

  it('两点离得不到 5 mm 时不能用', () => {
    const close = [point(10, 10), point(14.9, 10)];
    const check = checkCut(input({ correction: 'points', points: close, actualText: '10' }));
    expect(check.problems.correction?.text).toBe(t.overlayDialog.pointsTooClose);
    expect(check.cut).toBeNull();
    const five = [point(10, 10), point(15, 10)];
    expect(
      checkCut(input({ correction: 'points', points: five, actualText: '5' })).cut?.scale,
    ).toBeCloseTo(1, 9);
  });

  it('没填、填错实际宽度时说明缺什么', () => {
    const check = (widthText: string) => checkCut(input({ correction: 'width', widthText }));
    expect(check('').problems.correction).toEqual({
      text: t.overlayDialog.needWidth,
      missing: true,
    });
    expect(check('-2').problems.correction?.text).toBe(t.overlayDialog.badWidth);
    expect(check('abc').problems.correction?.text).toBe(t.overlayDialog.badWidth);
  });

  it('比例要在 0.2 到 5 之间，两头都算在内', () => {
    const points = [point(10, 10), point(110, 10)];
    const check = (actualText: string) =>
      checkCut(input({ correction: 'points', points, actualText }));
    expect(check('500').cut?.scale).toBeCloseTo(5, 9);
    expect(check('20').cut?.scale).toBeCloseTo(0.2, 9);
    expect(check('501').problems.correction?.text).toBe('要放大到 501.0%，超过了 500%');
    expect(check('501').cut).toBeNull();
    expect(check('19').problems.correction?.text).toBe('要缩小到 19.0%，小于 20%');
    // 超出范围时结果那一行照样写出来，看得出差多少
    expect(resultText(check('501'))).toBe('新文档的页面：1052.1 × 1488.0 mm（放大到 501.0%）');
  });

  it('新页面每边要在 10 到 5080 mm 之间', () => {
    const narrow = cropState({ ...NO_CROP, right: 201 });
    const small = checkCut(input({ crop: narrow }));
    expect(small.problems.size?.text).toBe(t.overlayDialog.sizeAfterCrop);
    expect(small.cut).toBeNull();
    const scaled = checkCut(input({ correction: 'width', widthText: '9', crop: narrow }));
    expect(scaled.problems.size?.text).toBe(t.overlayDialog.sizeAfterScale);
    const huge: PageSize = { width: mmToPt(1100), height: mmToPt(100) };
    const big = checkCut(input({ page: huge, correction: 'width', widthText: '5081' }));
    expect(big.problems.size?.text).toBe(t.overlayDialog.sizeAfterScale);
    const edge = checkCut(input({ page: huge, correction: 'width', widthText: '5080' }));
    expect(edge.cut).not.toBeNull();
  });

  it('裁剪的格子写错时，别的都对也不能新建', () => {
    const crop = editCropText(cropState(), 'left', 'x', PAGE);
    const check = checkCut(input({ crop }));
    expect(check.problems.crop?.text).toBe(t.overlayDialog.cropNotNumber);
    expect(check.cut).toBeNull();
  });
});
