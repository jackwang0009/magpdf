/**
 * 进到编组里面时别的对象变淡（《交互设计》2.5）：这一页盖一层半透明白，这一层里各个成员看得见的外框处挖空。拖动、
 * 变换预览时挖空跟着走。这里只算盖哪里、挖哪里（屏幕坐标），画在叠加层最底下。
 */
import type { Matrix } from '../document/pageSpace';
import type { Point, Rect } from '../geometry';
import { frameCorners } from '../document/freeTransform';

export interface DimScene {
  /** 进到的组所在的页 */
  readonly page: Rect;
  /** 挖空的矩形 */
  readonly holes: readonly Rect[];
  /** 转过、斜过的预览里挖空的四边形 */
  readonly quads: readonly (readonly Point[])[];
}

export interface DimInput {
  /** 这一层里的成员 */
  readonly members: Iterable<string>;
  readonly hidden: ReadonlySet<string>;
  /** 成员看得见的外框（文档坐标），和选框同一个口径 */
  readonly rectOf: (id: string) => Rect | undefined;
  /** 拖着、缩放着改到的地方：对象 id → 新的文档矩形 */
  readonly moved?: ReadonlyMap<string, Rect> | null;
  /** 旋转、斜切、自由变换的预览：这些对象做同一个变换（文档坐标） */
  readonly transform?: { readonly ids: ReadonlySet<string>; readonly matrix: Matrix } | null;
  /** 原来的地方照样挖：预览只是虚线框（对象还画在原处），或者拖的是复制品 */
  readonly keepOriginal: boolean;
  readonly toScreenRect: (rect: Rect) => Rect;
  readonly toScreen: (point: Point) => Point;
}

export function scopeHoles(input: DimInput): Pick<DimScene, 'holes' | 'quads'> {
  const { members, hidden, rectOf, moved, transform, keepOriginal, toScreenRect, toScreen } = input;
  const holes: Rect[] = [];
  const quads: (readonly Point[])[] = [];
  for (const id of members) {
    if (hidden.has(id)) continue;
    const rect = rectOf(id);
    if (!rect) continue;
    const to = moved?.get(id);
    const turned = !to && transform?.ids.has(id) === true;
    if (to) holes.push(toScreenRect(to));
    else if (turned) quads.push(frameCorners(rect, transform.matrix).map(toScreen));
    if (keepOriginal || (!to && !turned)) holes.push(toScreenRect(rect));
  }
  return { holes, quads };
}
