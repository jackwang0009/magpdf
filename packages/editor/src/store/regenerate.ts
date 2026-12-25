import type { DocumentEditor } from '../document/documentEditor';
import { t } from '../i18n';
import { findObject } from './editorStore';
import type { DocumentState, EditorStore } from './editorStore';
import { isFrozenObject, unmodifiableReason } from './pageAccess';

/**
 * “按参数重新生成”（《交互设计》4.3）：组件的内容被别的软件改过、和记下的参数对不上时（`component.modified`），发一个
 * 一项参数都不改的 `comp.update`，引擎照现在的参数重新生成。画布右键、图层面板右键、属性面板都走这里。
 */

/**
 * 这些对象上要不要出“按参数重新生成”：正好对着一个被改过的组件才有这一项，别的是 null。能做是空串；做不了是原因，
 * 这一项灰着。什么时候做不了和改参数一样：整份文档不许修改，或者所在的页不让改。锁定的组件照样能改参数，也就能
 * 重新生成。
 */
export function regenerateOffer(
  doc: DocumentState | undefined,
  ids: readonly string[],
): string | null {
  const [id, ...rest] = ids;
  if (!doc || id === undefined || rest.length > 0) return null;
  const found = findObject(doc, id);
  // 太新的组件不能重新生成（引擎也不给 `modified`）
  if (!found?.object.component?.modified || found.object.component.tooNew) return null;
  const page = doc.snapshot.pages[found.page];
  if (!isFrozenObject(doc, page, found.object)) return '';
  return unmodifiableReason(doc, page) ?? t.overlayOnly.properties;
}

/** 照现在的参数重新生成组件 `id`。引擎不收时和改参数一样说明。 */
export function regenerateComponent(
  store: EditorStore,
  documentId: string,
  id: string,
  editor: DocumentEditor | null | undefined,
): void {
  if (editor) editor.updateComponent(id, {});
  else store.getState().updateComponent(documentId, id, {});
}
