import type { SeamEdge } from '@magpdf/protocol';
import type { Rect, Size } from '../geometry';

/**
 * 骑缝章怎么切、怎么放（《组件参数定义》4.11、骑缝章接口约定）。对话框里的检查和预览、假引擎都用这里的算法，
 * 和真引擎的切法一样。尺寸、坐标都在页面显示出来的方向里：左上角为原点，y 向下，单位随调用方（pt 或 mm）。
 */

/** 整枚印章的宽能填的范围（mm）。 */
export const SEAM_WIDTH_MIN_MM = 20;
export const SEAM_WIDTH_MAX_MM = 100;
/** 每条窄到这个宽（mm）以下，骑缝章难以辨认：对话框提醒，照样能盖。 */
export const SEAM_STRIP_WARN_MM = 1.5;
/** 每条窄到这个宽（mm）以下，引擎不收。 */
export const SEAM_STRIP_MIN_MM = 0.5;

/** 第 `index` 条（从 0 数）占图片的哪几列，左闭右开：图片按像素宽度等分，边界四舍五入。 */
export function seamStripColumns(
  pixelWidth: number,
  count: number,
  index: number,
): readonly [number, number] {
  return [Math.round((index * pixelWidth) / count), Math.round(((index + 1) * pixelWidth) / count)];
}

/**
 * 第 `page` 个页（从 0 数）拿印章的第几条（从 0 数）：盖在右边，第 1 个页拿最左边的一条，依次往右；
 * 盖在左边，第 1 个页拿最右边的一条，依次往左。
 */
export function seamStripIndex(edge: SeamEdge, page: number, count: number): number {
  return edge === 'right' ? page : count - 1 - page;
}

/** 整枚印章的高：宽按图片的高宽比。 */
export function seamStampHeight(width: number, pixelWidth: number, pixelHeight: number): number {
  return (width * pixelHeight) / pixelWidth;
}

/** 摆法：整枚印章的大小、盖在哪一边，和图片的像素宽（切条用）。 */
export interface SeamLayout {
  readonly edge: SeamEdge;
  readonly count: number;
  readonly stampWidth: number;
  readonly stampHeight: number;
  readonly pixelWidth: number;
}

/**
 * 第 `strip` 条（从 0 数）在一页上的位置：贴着页面的右边（或左边），`top` 是印章顶边离页面顶边的距离，
 * null 是在这一页上下居中。
 */
export function seamStripRect(
  layout: SeamLayout,
  strip: number,
  page: Size,
  top: number | null,
): Rect {
  const [from, to] = seamStripColumns(layout.pixelWidth, layout.count, strip);
  const width = (layout.stampWidth * (to - from)) / layout.pixelWidth;
  return {
    x: layout.edge === 'right' ? page.width - width : 0,
    y: top ?? (page.height - layout.stampHeight) / 2,
    width,
    height: layout.stampHeight,
  };
}
