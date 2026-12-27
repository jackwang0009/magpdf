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

/** 子菜单和父项上端对齐时往上挪这么多（子菜单的内边距加边框），第一项正好和父项一样高（px） */
const SUBMENU_INSET = 5;

/**
 * 子菜单放在哪（视口坐标）。`anchor`：左右是父菜单的两边、上下是父项。贴着父菜单右边，第一项和父项对齐；右边放不下
 * 翻到父菜单左边；下面放不下往上挪到下端和父项对齐，还放不下贴着窗口底边。规矩和 {@link menuPosition} 一样。
 */
export function submenuPosition(
  anchor: {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
  },
  menu: Size,
  view: Size,
): Point {
  const x = anchor.right + menu.width <= view.width ? anchor.right : anchor.left - menu.width;
  let y = anchor.top - SUBMENU_INSET;
  if (y + menu.height > view.height) y = anchor.bottom + SUBMENU_INSET - menu.height;
  y = Math.min(y, view.height - menu.height);
  return { x: Math.max(0, x), y: Math.max(0, y) };
}
