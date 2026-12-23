/**
 * 拖参考线（《交互设计》8）：从标尺往页面里拖是新建（上边的标尺拖出横线，左边的拖出竖线），选择工具拖已有的是
 * 挪，拖回标尺上是删掉。放在哪一页就属于哪一页，页外的空白处不建。只吸页面和对象，不吸别的参考线和网格。
 *
 * 这里只算，状态和事件在画布控制器里。
 */
import { guidesOnPage, hitGuide } from '../document/guides';
import type { Guide, GuideAxis, GuideMap } from '../document/guides';
import type { PageLayout } from '../document/pageLayout';
import { snapPoint } from '../document/snapping';
import type { SnapContext, SnapTargets } from '../document/snapping';
import type { PageSnapshot } from '../document/types';
import { clamp, inflateRect, rectContainsPoint } from '../geometry';
import type { Point } from '../geometry';

/** 拖放的参考线在哪一页的什么位置（页面坐标，pt）。 */
export interface GuidePlace {
  readonly page: number;
  readonly position: number;
}

export interface GuideDrag {
  readonly axis: GuideAxis;
  /** 拖着已有的那条；从标尺拖新的时没有 */
  readonly from: { readonly pageKey: number; readonly id: number } | null;
  /** 按下的地方（屏幕坐标） */
  readonly startScreen: Point;
  /** 拖开了（超过点一下时的抖动） */
  moved: boolean;
  /** 现在会放在哪里；在标尺上、页外时是 null */
  at: GuidePlace | null;
  /** 按页算好的能吸的东西 */
  readonly targets: Map<number, SnapTargets>;
}

/** 屏幕坐标（画布区左上角为原点）落在哪条标尺上，拖出来的是什么线；左上角的方块、画布区里是 null。 */
export function rulerAxis(screen: Point): GuideAxis | null {
  if (screen.y < 0 && screen.x >= 0) return 'y';
  if (screen.x < 0 && screen.y >= 0) return 'x';
  return null;
}

/** 落在标尺（和左上角的方块）上。 */
export function onRuler(screen: Point): boolean {
  return screen.x < 0 || screen.y < 0;
}

/** 参考线上的光标：横线上下拖，竖线左右拖。 */
export const guideCursor = (axis: GuideAxis) => (axis === 'x' ? 'col-resize' : 'row-resize');

/** 文档坐标里这一点抓得住哪条参考线（几页挨得近时取最近的），`tolerance` 是够得着的距离（pt）。 */
export function findGuide(
  layout: PageLayout,
  pages: readonly PageSnapshot[],
  guides: GuideMap,
  point: Point,
  tolerance: number,
): { readonly page: number; readonly guide: Guide } | null {
  let best: { page: number; guide: Guide } | null = null;
  let bestDistance = Infinity;
  for (let i = 0; i < pages.length; i++) {
    const rect = layout.pageRect(i);
    if (!rectContainsPoint(inflateRect(rect, tolerance), point)) continue;
    const guide = hitGuide(guidesOnPage(guides, pages[i]!), rect, point, tolerance);
    if (!guide) continue;
    const at = guide.axis === 'x' ? rect.x + guide.position : rect.y + guide.position;
    const off = Math.abs((guide.axis === 'x' ? point.x : point.y) - at);
    if (off < bestDistance) {
      best = { page: i, guide };
      bestDistance = off;
    }
  }
  return best;
}

/**
 * 拖到文档坐标里这一点时参考线放在哪里：这一点所在的页上，给了 `snap` 时吸过去（按页算一次，记在 `cache` 里）。
 * 页外是 null。
 */
export function placeGuide(
  layout: PageLayout,
  axis: GuideAxis,
  point: Point,
  snap: SnapContext | null,
  cache: Map<number, SnapTargets>,
): GuidePlace | null {
  const hit = layout.pageAtPoint(point);
  if (!hit) return null;
  const rect = layout.pageRect(hit.index);
  let at = point;
  if (snap) {
    let targets = cache.get(hit.index);
    if (!targets) {
      targets = snap.targets(hit.index, []);
      cache.set(hit.index, targets);
    }
    at = snapPoint(targets, point, snap, { x: axis === 'x', y: axis === 'y' });
  }
  return {
    page: hit.index,
    position:
      axis === 'x' ? clamp(at.x - rect.x, 0, rect.width) : clamp(at.y - rect.y, 0, rect.height),
  };
}
