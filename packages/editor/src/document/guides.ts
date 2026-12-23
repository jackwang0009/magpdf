/**
 * 参考线（《交互设计》8）：横线、竖线，属于某一页，位置从页面左上角量（pt）。只管这一次打开：不写进文件、不进撤销、
 * 不算修改。按页的编号记（{@link guideKey}），调页面顺序、旋转页面时跟着页走。
 */
import type { Point, Rect } from '../geometry';
import { applyMatrix } from './pageSpace';
import type { Matrix } from './pageSpace';
import type { PageSnapshot } from './types';

/** `x` 是竖线（位置是横坐标），`y` 是横线。 */
export type GuideAxis = 'x' | 'y';

export interface Guide {
  readonly id: number;
  readonly axis: GuideAxis;
  /** 页面坐标里的位置（pt） */
  readonly position: number;
}

/** 各页的参考线：页的编号 → 这一页的。没有参考线的页不在里面。 */
export type GuideMap = ReadonlyMap<number, readonly Guide[]>;

const NONE: readonly Guide[] = [];

/** 记参考线用的页编号：引擎打开的文档用引擎的页面编号，模拟文档用页序号。 */
export function guideKey(page: Pick<PageSnapshot, 'key' | 'index'>): number {
  return page.key ?? page.index;
}

/** 这一页上画得出来的参考线：旋转、裁剪以后落到页外的不算。 */
export function guidesOnPage(
  guides: GuideMap | undefined,
  page: Pick<PageSnapshot, 'key' | 'index' | 'width' | 'height'>,
): readonly Guide[] {
  const found = guides?.get(guideKey(page));
  if (!found) return NONE;
  return found.filter(
    (guide) =>
      guide.position >= -1e-6 &&
      guide.position <= (guide.axis === 'x' ? page.width : page.height) + 1e-6,
  );
}

/** 参考线在文档坐标里的位置；`page` 是这一页在文档里的矩形。 */
export function guidePositions(
  guides: readonly Guide[],
  page: Rect,
): { readonly x: number[]; readonly y: number[] } {
  const x: number[] = [];
  const y: number[] = [];
  for (const guide of guides) {
    if (guide.axis === 'x') x.push(page.x + guide.position);
    else y.push(page.y + guide.position);
  }
  return { x, y };
}

/**
 * 文档坐标里这一点抓得住哪一条参考线：离线不超过 `tolerance`（pt），并且在页面范围里。几条都够得着时取最近的，
 * 一样近取后画的（画在上面的那条）。
 */
export function hitGuide(
  guides: readonly Guide[],
  page: Rect,
  point: Point,
  tolerance: number,
): Guide | null {
  const inside =
    point.x >= page.x - tolerance &&
    point.x <= page.x + page.width + tolerance &&
    point.y >= page.y - tolerance &&
    point.y <= page.y + page.height + tolerance;
  if (!inside) return null;
  let best: Guide | null = null;
  let bestDistance = tolerance;
  for (const guide of guides) {
    const at = guide.axis === 'x' ? page.x + guide.position : page.y + guide.position;
    const distance = Math.abs((guide.axis === 'x' ? point.x : point.y) - at);
    if (distance <= bestDistance) {
      best = guide;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * 页面的摆法变了（旋转、裁剪）：参考线跟着页面内容走。`matrix` 把原来的页面坐标换到现在的页面坐标，只有平移、
 * 转 90° 的倍数和缩放，横线、竖线换完还是横线、竖线。
 */
export function transformGuide(guide: Guide, matrix: Matrix): Guide {
  const along = guide.axis === 'x' ? { x: 0, y: 1 } : { x: 1, y: 0 };
  const start = guide.axis === 'x' ? { x: guide.position, y: 0 } : { x: 0, y: guide.position };
  const a = applyMatrix(matrix, start.x, start.y);
  const b = applyMatrix(matrix, start.x + along.x, start.y + along.y);
  return Math.abs(a.x - b.x) < 1e-6
    ? { id: guide.id, axis: 'x', position: a.x }
    : { id: guide.id, axis: 'y', position: a.y };
}

/** 换掉（或加上）一页的参考线列表；空列表的页去掉。 */
function withPage(map: GuideMap | undefined, key: number, list: readonly Guide[]): GuideMap {
  const next = new Map(map ?? []);
  if (list.length > 0) next.set(key, list);
  else next.delete(key);
  return next;
}

/** 加一条，或者按编号换掉原来那条（挪到别的页时原来那页的要另外删）。 */
export function withGuide(map: GuideMap | undefined, key: number, guide: Guide): GuideMap {
  const list = map?.get(key) ?? NONE;
  const found = list.some((each) => each.id === guide.id);
  return withPage(
    map,
    key,
    found ? list.map((each) => (each.id === guide.id ? guide : each)) : [...list, guide],
  );
}

export function withoutGuide(map: GuideMap | undefined, key: number, id: number): GuideMap {
  const list = map?.get(key) ?? NONE;
  return withPage(
    map,
    key,
    list.filter((each) => each.id !== id),
  );
}

/** 一页的参考线全部换算一遍（页面旋转、裁剪了）。 */
export function transformPageGuides(map: GuideMap, key: number, matrix: Matrix): GuideMap {
  const list = map.get(key);
  if (!list) return map;
  return withPage(
    map,
    key,
    list.map((guide) => transformGuide(guide, matrix)),
  );
}

/** 页编号换了（引擎重启以后页面编号重新分配）：`rekey` 给旧编号对应的新编号，没有对应的页的丢掉。 */
export function rekeyGuides(map: GuideMap, rekey: (key: number) => number | null): GuideMap {
  const next = new Map<number, readonly Guide[]>();
  for (const [key, list] of map) {
    const to = rekey(key);
    if (to !== null) next.set(to, list);
  }
  return next;
}

export function guideCount(map: GuideMap | undefined): number {
  let count = 0;
  for (const list of map?.values() ?? []) count += list.length;
  return count;
}
