/**
 * 套打字段和填写顺序（方案 10.6）。字段是页面上可以填写的组件：除了序号、文字章以外的全部组件；图片、印章、
 * 普通文字不是。一页上的顺序：有编号的在前、按编号；没编号的在后，按从上到下、从左到右排。画布上的序号徽章、
 * 属性面板里的“第 3 个”都按这个顺序；显示的序号是在这个顺序里的位置（从 1 数），不是文件里记的编号。
 */
import type { PlaceableComponent } from './components';
import type { PageObject, PageSnapshot } from './types';

export function isFieldKind(kind: PlaceableComponent): boolean {
  return kind !== 'serial' && kind !== 'textstamp';
}

/** 这个对象是不是可以填写的字段。 */
export function isField(object: PageObject): boolean {
  return object.component !== undefined && isFieldKind(object.component.kind);
}

/** 这一页上有没有套打底图：套打字段的框、名字、填写顺序只在这样的页上出现。 */
export function hasBackdrop(page: Pick<PageSnapshot, 'objects'>): boolean {
  return page.objects.some((object) => object.backdrop === true);
}

/** 这些对象里的字段，按填写顺序排好。 */
export function fieldsInOrder(objects: readonly PageObject[]): PageObject[] {
  const fields = objects.filter(isField);
  const tab = (object: PageObject) => object.component?.field?.tab;
  const numbered = fields
    .filter((object) => tab(object) !== undefined)
    .sort((a, b) => tab(a)! - tab(b)! || byPosition(a, b));
  return [...numbered, ...inReadingOrder(fields.filter((object) => tab(object) === undefined))];
}

/**
 * 依次点过的字段换到前面（按点的先后），没点过的按原来的先后接在后面。点过的里面已经不在 `order` 里的
 * （删掉了）不算。
 */
export function renumbered(order: readonly string[], clicked: readonly string[]): string[] {
  const present = new Set(order);
  const first = clicked.filter((id) => present.has(id));
  const taken = new Set(first);
  return [...first, ...order.filter((id) => !taken.has(id))];
}

function byPosition(a: PageObject, b: PageObject): number {
  return a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x;
}

/** 两个字段算不算同一行：竖直方向重叠超过较矮那个的一半。 */
function sameRow(a: PageObject, b: PageObject): boolean {
  const overlap =
    Math.min(a.bbox.y + a.bbox.height, b.bbox.y + b.bbox.height) - Math.max(a.bbox.y, b.bbox.y);
  return overlap > Math.min(a.bbox.height, b.bbox.height) / 2;
}

/** 从上到下分行，行内从左到右。一行按它最靠上的那个字段认。 */
function inReadingOrder(fields: readonly PageObject[]): PageObject[] {
  const rows: PageObject[][] = [];
  for (const field of [...fields].sort(byPosition)) {
    const row = rows.at(-1);
    if (row && sameRow(row[0]!, field)) row.push(field);
    else rows.push([field]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.bbox.x - b.bbox.x || a.bbox.y - b.bbox.y));
}
