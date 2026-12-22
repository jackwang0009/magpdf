import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import {
  cropStart,
  fractionsOf,
  imageCropProblem,
  isWholeImage,
  sameCrop,
  visibleMm,
} from './imageCrop';
import type { CropStart } from './imageCrop';
import { cropState, editCropText } from './overlayCut';
import type { CropSide, CropState, PageSize } from './overlayCut';

/** 整张图在页面上 100 × 50 mm。 */
const size: PageSize = { width: mmToPt(100), height: mmToPt(50) };
const whole = cropStart([0, 0, 1, 1], size);

/** 在格子里依次打字。 */
function typed(start: CropStart, edits: readonly [CropSide, string][]): CropState {
  return edits.reduce(
    (state, [side, text]) => editCropText(state, side, text, size),
    cropState(start.insets),
  );
}

describe('裁剪图片的换算', () => {
  it('引擎给的比例换成四边各裁掉多少 mm', () => {
    const start = cropStart([0.1, 0, 1, 0.8], size);
    expect(start.insets).toEqual({ left: 10, top: 0, right: 0, bottom: 10 });
    expect(start.rect).toEqual([0.1, 0, 1, 0.8]);
  });

  it('离边不到 0.05 mm 的当作没裁', () => {
    const start = cropStart([0.0004, 0.0009, 0.9996, 1], size);
    expect(start.rect).toEqual([0, 0, 1, 1]);
    expect(isWholeImage(start.rect)).toBe(true);
  });

  it('没改过的边原样用打开时的比例，改过的按 mm 算', () => {
    // 左边裁掉 12.345 mm，格子里写 12.3
    const start = cropStart([0.12345, 0, 1, 1], size);
    expect(start.insets.left).toBe(12.3);
    expect(sameCrop(fractionsOf(start, start.insets, size), start.rect)).toBe(true);
    const next = fractionsOf(start, { ...start.insets, right: 20 }, size);
    expect(next[0]).toBe(0.12345);
    expect(next[2]).toBeCloseTo(0.8, 10);
    expect([next[1], next[3]]).toEqual([0, 1]);
  });

  it('四边都改回 0 就是整张图', () => {
    const start = cropStart([0.2, 0.2, 0.8, 0.8], size);
    const rect = fractionsOf(start, { left: 0, top: 0, right: 0, bottom: 0 }, size);
    expect(rect).toEqual([0, 0, 1, 1]);
    expect(isWholeImage(rect)).toBe(true);
  });

  it('露出来的大小', () => {
    const visible = visibleMm([0.1, 0.2, 0.6, 1], size);
    expect(visible.width).toBeCloseTo(50);
    expect(visible.height).toBeCloseTo(40);
  });

  it('写的不是数、是负数时说要填数', () => {
    for (const text of ['abc', '', '-1']) {
      const problem = imageCropProblem(typed(whole, [['top', text]]), whole, size);
      expect(problem).toEqual({ text: t.imageCrop.badNumber, sides: ['top'] });
    }
  });

  it('露出来的不到 1 mm 时说原因、标那一边', () => {
    const narrow = typed(whole, [
      ['left', '50'],
      ['right', '50'],
    ]);
    expect(imageCropProblem(narrow, whole, size)).toEqual({
      text: format(t.imageCrop.tooNarrow, { size: '100.0' }),
      sides: ['right'],
    });
    const short = typed(whole, [['top', '49.5']]);
    expect(imageCropProblem(short, whole, size)).toEqual({
      text: format(t.imageCrop.tooShort, { size: '50.0' }),
      sides: ['top'],
    });
    // 正好留 1 mm 可以
    expect(imageCropProblem(typed(whole, [['top', '49']]), whole, size)).toBeNull();
  });

  it('打开时已经不到 1 mm 的图也说', () => {
    const start = cropStart([0.5, 0, 0.505, 1], size);
    expect(imageCropProblem(cropState(start.insets), start, size)).toMatchObject({
      sides: ['left', 'right'],
    });
  });

  it('改小对边以后，原来放不下的那一格跟着生效', () => {
    const state = typed(whole, [
      ['left', '60'],
      ['right', '60'],
      ['left', '10'],
    ]);
    expect(state.insets).toEqual({ left: 10, top: 0, right: 60, bottom: 0 });
    expect(imageCropProblem(state, whole, size)).toBeNull();
  });
});
