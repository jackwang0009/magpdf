import { EXPORT_MAX_PIXELS, RENDER_REGION_DPI_MAX, RENDER_REGION_DPI_MIN } from '@magpdf/protocol';
import type { ExportFormat } from '@magpdf/protocol';
import { clamp } from '../geometry';
import type { Rect, Size } from '../geometry';

/** “导出为图片”出图有多少像素（方案 9.1），和引擎的算法一致，对话框里照着写、照着拦。 */

/** JPEG 每边最多这么多像素（格式的限制，引擎同样检查）。 */
export const JPEG_MAX_SIDE = 65_535;

/**
 * 整页按 `dpi` 导出多少像素：显示尺寸（pt，转过的按转过的）× dpi ÷ 72，四舍五入、至少 1。和引擎一样用单精度算
 * （它那边的页面尺寸、比例都是单精度）。
 */
export function pagePixels(page: Size, dpi: number): Size {
  const scale = Math.fround(dpi / 72);
  const side = (pt: number) => Math.max(1, Math.round(Math.fround(Math.fround(pt) * scale)));
  return { width: side(page.width), height: side(page.height) };
}

/**
 * 只导出选中对象时大约多少像素：和引擎一样，外框的并集四边各多 1 像素、裁到页面以内。引擎按对象实际的边界算，
 * 和界面上的外框不一定一样，所以是估的。
 */
export function areaPixels(page: Size, area: Rect, dpi: number): Size {
  const full = pagePixels(page, dpi);
  const span = (low: number, high: number, pixels: number, size: number) => {
    const scale = pixels / Math.fround(size);
    const start = clamp(Math.floor(low * scale) - 1, 0, pixels - 1);
    const end = clamp(Math.ceil(high * scale) + 1, start + 1, pixels);
    return end - start;
  };
  return {
    width: span(area.x, area.x + area.width, full.width, page.width),
    height: span(area.y, area.y + area.height, full.height, page.height),
  };
}

/** 一张图这么大能不能导出。 */
export function fitsLimits({ width, height }: Size, format: ExportFormat): boolean {
  if (format === 'jpeg' && Math.max(width, height) > JPEG_MAX_SIDE) return false;
  return width * height <= EXPORT_MAX_PIXELS;
}

/** 在能填的范围里，不超过限制的最高分辨率；降到最低还超时是 null。分辨率越高图越大，二分找。 */
export function maxDpi(fits: (dpi: number) => boolean): number | null {
  let low: number = RENDER_REGION_DPI_MIN;
  let high: number = RENDER_REGION_DPI_MAX;
  if (!fits(low)) return null;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}
