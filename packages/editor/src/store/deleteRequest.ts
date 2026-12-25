import type { DocumentEditor } from '../document/documentEditor';
import { groupCarried } from '../document/groups';
import { isSeamPart } from '../document/objectLabel';
import { t } from '../i18n';
import { findObject } from './editorStore';
import type { DocumentState, EditorStore } from './editorStore';
import { isFrozenByPage, permitted, readOnlyReason } from './pageAccess';

/**
 * 这几个对象为什么删不了（可以直接显示；什么也没选时是空串，不写悬停说明）；删得了是 null。编辑菜单、画布右键菜单、
 * 图层面板的“删除”都照它灰：每个都没锁定、没单独隐藏（整组删时组里藏着的跟着删），只能添加内容的页上只有新加的
 * 能删。整份文档不许修改的不算在内：点了弹权限密码框（见 {@link requestDelete}）。
 */
export function deleteBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
): string | null {
  if (!doc || ids.length === 0) return '';
  const hidden = new Set(doc.hidden ?? []);
  const locked = new Set(doc.locked ?? []);
  const carried = groupCarried(doc.snapshot.pages, ids, hidden);
  let hasLocked = false;
  let hasHidden = false;
  for (const id of ids) {
    const found = findObject(doc, id);
    if (!found) return t.host.cannotEdit;
    const page = doc.snapshot.pages[found.page];
    // 页的原因先说：解了锁也删不掉
    if (isFrozenByPage(page, found.object)) {
      return readOnlyReason(page) ?? t.deleteBlocked.overlayOnly;
    }
    if (found.object.locked || locked.has(id)) hasLocked = true;
    else if (hidden.has(id) && !carried(id)) hasHidden = true;
  }
  if (hasLocked) return t.grouping.lockedSelection;
  return hasHidden ? t.deleteBlocked.hidden : null;
}

/**
 * 删除对象的统一入口：Delete 键、编辑菜单的“删除”（画布）和图层面板的删除（工具栏按钮、右键菜单）都走这里。
 *
 * 要删的对象里有骑缝章的分片时不马上删：在 store 里记下一个问题（`seamDeleteQuestion`），由外壳问用户整枚都删
 * 还是只删选中的，回答之后再用 {@link deleteNow} 删。没有分片就照常删。
 * 整份文档不许修改的先弹权限密码框，输对了接着删（方案 9.4）。
 * 返回 true 是已经删了（交给了修改入口，或者模拟文档直接改了快照），false 是在等用户回答。
 */
export function requestDelete(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): boolean {
  if (ids.length === 0) return true;
  const again = () => void requestDelete(store, documentId, ids, editor);
  if (!permitted(store, documentId, 'modify', again, { objects: ids })) return false;
  const state = store.getState();
  const doc = state.documents[documentId];
  const parts = doc
    ? ids.filter((id) => {
        const found = findObject(doc, id);
        return found !== undefined && isSeamPart(found.object);
      }).length
    : 0;
  if (parts > 0) {
    state.setSeamDeleteQuestion({ documentId, ids: [...ids], parts });
    return false;
  }
  deleteNow(store, documentId, ids, editor, false);
  return true;
}

/**
 * 照用户的回答删：`withSeamGroup` 为真时，骑缝章的分片连同别的页上同一枚章的分片一起删（一次撤销）。
 * 模拟文档里没有骑缝章，直接删这几个。
 */
export function deleteNow(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
  withSeamGroup: boolean,
): void {
  if (!editor) store.getState().deleteObjects(documentId, ids);
  else if (withSeamGroup) editor.deleteObjects(ids, { withSeamGroup: true });
  else editor.deleteObjects(ids);
}
