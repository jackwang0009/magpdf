import type { Point, Size } from '../../geometry';

/** 上下都放不下、只好盖住指针那一行时，菜单离指针这么远（px） */
const POINTER_GAP = 2;

/**
 * 右键菜单放在哪（视口坐标）：平时左上角在指针上；右边放不下就放到指针左边，下面放不下就放到指针上面，和系统的
 * 菜单一样。上下都放不下时贴着窗口底边、往旁边让开一点。这样指针不会一打开就压在某一项上。
 */
export function menuPosition(pointer: Point, menu: Size, view: Size): Point {
  const { x, y } = pointer;
  const below = y + menu.height <= view.height;
  const above = y - menu.height >= 0;
  const gap = below || above ? 0 : POINTER_GAP;
  const left = x + gap + menu.width <= view.width ? x + gap : x - gap - menu.width;
  const top = below ? y : above ? y - menu.height : view.height - menu.height;
  return { x: Math.max(0, left), y: Math.max(0, top) };
}
