/**
 * 编辑菜单里“全选”“取消选择”为什么做不了（做不了时灰着、悬停写原因）。和选择工具做这两条命令时同一套条件
 * （`tools/selectTool`）。
 */
import { t } from '../i18n';
import { selectedAnnots } from './annots';
import type { DocumentState } from './editorStore';

/** “全选”：当前页（进到编组里时是那一页）上要有点得到的对象（没锁定、没隐藏）。能做是 null。 */
export function selectAllBlocked(doc: DocumentState | undefined): string | null {
  const page = doc?.snapshot.pages[doc.groupScope?.page ?? doc.currentPage];
  if (!doc || !page) return t.unavailable.nothingToSelect;
  const skipped = new Set([...(doc.hidden ?? []), ...(doc.locked ?? [])]);
  return page.objects.some((object) => !object.locked && !skipped.has(object.id))
    ? null
    : t.unavailable.nothingToSelect;
}

/** “取消选择”：有选中的对象、进到了编组里面、或者正在显示填写顺序（取消选择会退出来）。能做是 null。 */
export function deselectBlocked(doc: DocumentState | undefined): string | null {
  return doc && (doc.selection.length > 0 || selectedAnnots(doc) || doc.groupScope || doc.tabOrder)
    ? null
    : t.unavailable.nothingToDeselect;
}
