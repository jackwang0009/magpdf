/**
 * 对齐、分布（《用户手册》“对齐和分布”）：算每个单位（一个对象，或一个编组整体）挪多少。坐标是页面坐标（显示出来
 * 的样子，y 向下），单位 pt。
 */
import type { Point, Rect } from '../geometry';

export type AlignEdge = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';
export type DistributeAxis = 'horizontal' | 'vertical';
/** 对齐到选区的外框，还是页面显示出来的可见区域 */
export type AlignTo = 'selection' | 'page';

/** 挪动小于这么多（pt）算本来就对齐着：不发命令，也不进撤销 */
export const ALIGNED_TOLERANCE = 0.01;

/** 每个框挪多少，对齐到 `target`（选区的外框，或者页面）的这条边、中线。 */
export function alignOffsets(rects: readonly Rect[], edge: AlignEdge, target: Rect): Point[] {
  return rects.map((rect) => {
    switch (edge) {
      case 'left':
        return { x: target.x - rect.x, y: 0 };
      case 'center':
        return { x: target.x + target.width / 2 - (rect.x + rect.width / 2), y: 0 };
      case 'right':
        return { x: target.x + target.width - (rect.x + rect.width), y: 0 };
      case 'top':
        return { x: 0, y: target.y - rect.y };
      case 'middle':
        return { x: 0, y: target.y + target.height / 2 - (rect.y + rect.height / 2) };
      case 'bottom':
        return { x: 0, y: target.y + target.height - (rect.y + rect.height) };
    }
  });
}

/**
 * 分布：沿一个方向按中心排好，两头的不动，中间的挪到相邻两个之间的间隙一样大。少于三个时都不动。
 */
export function distributeOffsets(rects: readonly Rect[], axis: DistributeAxis): Point[] {
  const offsets: Point[] = rects.map(() => ({ x: 0, y: 0 }));
  if (rects.length < 3) return offsets;
  const horizontal = axis === 'horizontal';
  const start = (r: Rect) => (horizontal ? r.x : r.y);
  const size = (r: Rect) => (horizontal ? r.width : r.height);
  const order = rects
    .map((_, index) => index)
    .sort((a, b) => {
      const ra = rects[a]!;
      const rb = rects[b]!;
      return start(ra) + size(ra) / 2 - (start(rb) + size(rb) / 2) || start(ra) - start(rb);
    });
  const first = rects[order[0]!]!;
  const last = rects[order[order.length - 1]!]!;
  const taken = rects.reduce((sum, rect) => sum + size(rect), 0);
  const gap = (start(last) + size(last) - start(first) - taken) / (rects.length - 1);
  let cursor = start(first);
  for (const index of order) {
    const delta = cursor - start(rects[index]!);
    offsets[index] = horizontal ? { x: delta, y: 0 } : { x: 0, y: delta };
    cursor += size(rects[index]!) + gap;
  }
  return offsets;
}

export function isStill(offset: Point): boolean {
  return Math.abs(offset.x) < ALIGNED_TOLERANCE && Math.abs(offset.y) < ALIGNED_TOLERANCE;
}
