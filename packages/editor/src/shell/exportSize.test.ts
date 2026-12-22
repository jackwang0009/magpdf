import { describe, expect, it } from 'vitest';
import { EXPORT_MAX_PIXELS } from '@magpdf/protocol';
import { JPEG_MAX_SIDE, areaPixels, fitsLimits, maxDpi, pagePixels } from './exportSize';

const page = { width: 595.276, height: 841.89 };

describe('导出的像素数', () => {
  it('整页：显示尺寸 × dpi ÷ 72，四舍五入，至少 1', () => {
    expect(pagePixels(page, 200)).toEqual({ width: 1654, height: 2339 });
    expect(pagePixels(page, 72)).toEqual({ width: 595, height: 842 });
    expect(pagePixels({ width: 0.1, height: 72 }, 36)).toEqual({ width: 1, height: 36 });
  });

  it('选中的对象：外框四边各多 1 像素，不超出页面', () => {
    const square = { width: 144, height: 144 };
    // 144 dpi：1 pt 是 2 像素
    expect(areaPixels(square, { x: 10, y: 20, width: 30, height: 40 }, 144)).toEqual({
      width: 62,
      height: 82,
    });
    // 贴着边、伸出页面的裁掉
    expect(areaPixels(square, { x: 0, y: -5, width: 144, height: 200 }, 144)).toEqual({
      width: 288,
      height: 288,
    });
    // 完全在页面外面的至少 1 像素
    expect(areaPixels(square, { x: 500, y: 500, width: 10, height: 10 }, 144)).toEqual({
      width: 1,
      height: 1,
    });
  });

  it('上限：总像素数；JPEG 每边另外有上限', () => {
    expect(fitsLimits({ width: EXPORT_MAX_PIXELS / 10_000, height: 10_000 }, 'png')).toBe(true);
    expect(fitsLimits({ width: EXPORT_MAX_PIXELS / 10_000 + 1, height: 10_000 }, 'png')).toBe(
      false,
    );
    expect(fitsLimits({ width: JPEG_MAX_SIDE + 1, height: 1 }, 'png')).toBe(true);
    expect(fitsLimits({ width: JPEG_MAX_SIDE + 1, height: 1 }, 'jpeg')).toBe(false);
    expect(fitsLimits({ width: 1, height: JPEG_MAX_SIDE }, 'jpeg')).toBe(true);
  });

  it('最高能填的分辨率：正好放得下的那一个；最低都超时没有', () => {
    expect(maxDpi((dpi) => dpi <= 301)).toBe(301);
    expect(maxDpi((dpi) => dpi <= 36)).toBe(36);
    expect(maxDpi(() => true)).toBe(1200);
    expect(maxDpi(() => false)).toBeNull();
  });
});
