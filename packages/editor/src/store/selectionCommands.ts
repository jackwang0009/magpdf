/**
 * 编辑菜单里“全选”“取消选择”现在做不做得了（做不了时灰着）。和选择工具做这两条命令时同一套条件
 * （`tools/selectTool`）。
 */
import type { DocumentState } from './editorStore';

/** 当前页（进到编组里时是那一页）上有没有点得到的对象：没锁定、没隐藏。 */
export function canSelectAll(doc: DocumentState | undefined): boolean {
  const page = doc?.snapshot.pages[doc.groupScope?.page ?? doc.currentPage];
  if (!doc || !page) return false;
  const skipped = new Set([...(doc.hidden ?? []), ...(doc.locked ?? [])]);
  return page.objects.some((object) => !object.locked && !skipped.has(object.id));
}

/** 有选中的对象、进到了编组里面、或者正在显示填写顺序（取消选择会退出来）。 */
export function canDeselect(doc: DocumentState | undefined): boolean {
  return Boolean(doc && (doc.selection.length > 0 || doc.groupScope || doc.tabOrder));
}
