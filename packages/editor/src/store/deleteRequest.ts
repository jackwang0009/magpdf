import type { DocumentEditor } from '../document/documentEditor';
import { isSeamPart } from '../document/objectLabel';
import { findObject } from './editorStore';
import type { EditorStore } from './editorStore';
import { permitted } from './pageAccess';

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
