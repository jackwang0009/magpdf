/**
 * “裁剪图片…”“替换图片…”（《交互设计》6.14）的判断和做法：属性面板、画布和图层面板的右键菜单、菜单栏“对象”
 * 都走这里，能不能做只写这一份。
 */
import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import type { DocumentEditor } from '../document/documentEditor';
import { isSeamPart } from '../document/objectLabel';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import { findObject } from './editorStore';
import type { DocumentState, EditorStore } from './editorStore';
import { documentRestriction, isFrozenByPage, readOnlyReason } from './pageAccess';
import { unsupportedUnless } from './unavailable';

/** 这两项只对图片出现。套打底图虽然也是图，当别的对象看。 */
export function isImageObject(object: Pick<PageObject, 'type' | 'backdrop'>): boolean {
  return object.type === 'image' && !object.backdrop;
}

/**
 * 这几个对象为什么不能裁剪、替换（写在灰着的菜单项上）；能做是 null。只看界面上知道的：正好一张图，没有锁定、没有
 * 隐藏，不是骑缝章的分片，所在的页不是只能添加内容（本次新加的图可以），作者没有不许修改，这份文档有修改入口
 * （模拟文档没有）。引擎还会拒绝的（图已经被别的形状剪切、改完外观会变）由它说原因。
 */
export function editImageBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): string | null {
  const restricted = documentRestriction(doc, 'modify');
  if (restricted !== null) return restricted;
  const [only] = ids;
  if (!doc || only === undefined) return t.imageEdit.selectOne;
  if (ids.length > 1) return t.imageEdit.several;
  const found = findObject(doc, only);
  if (!found) return t.host.cannotEdit;
  const { object } = found;
  if (!isImageObject(object)) return t.imageEdit.selectOne;
  // 页的原因先说：解了锁、显示出来也换不了
  const page = doc.snapshot.pages[found.page];
  if (isFrozenByPage(page, object)) return readOnlyReason(page) ?? t.imageEdit.overlayOnly;
  if (isSeamPart(object)) return t.imageEdit.seamPart;
  if (object.locked || doc.locked?.includes(only)) return t.imageEdit.locked;
  if (doc.hidden?.includes(only)) return t.imageEdit.hidden;
  return unsupportedUnless(
    Boolean(editor?.readImageCrop && editor.cropImage && editor.replaceImage),
  );
}

/** 这张图现在能不能裁剪、替换（见 {@link editImageBlocked}）。 */
export function canEditImage(
  doc: DocumentState | undefined,
  objectId: string,
  editor: DocumentEditor | null | undefined,
): boolean {
  return editImageBlocked(doc, [objectId], editor) === null;
}

/** 选中的正好是一张图（只选了这一张）时给出它，否则是 null。能不能裁剪、替换另看 {@link canEditImage}。 */
export function selectedImage(doc: DocumentState | undefined): PageObject | null {
  const selection = doc?.selection ?? [];
  const only = selection.length === 1 ? selection[0] : undefined;
  const object = doc && only !== undefined ? findObject(doc, only)?.object : undefined;
  return object && isImageObject(object) ? object : null;
}

/** 选中的正好是一张能裁剪、能替换的图时给出它的 id，否则是 null。 */
export function editableImageSelection(
  doc: DocumentState | undefined,
  editor: DocumentEditor | null | undefined,
): string | null {
  const image = selectedImage(doc);
  return image && canEditImage(doc, image.id, editor) ? image.id : null;
}

/**
 * 把一张图换成用户选的文件。太大的直接说；发出去之后状态栏先说“正在替换”，引擎回话之后说结果（换好了，或者引擎
 * 说的原因）。选文件那一会儿这张图变得换不了（没了、锁上了）时也说一声。
 */
export function replaceImage(
  store: EditorStore,
  documentId: string,
  objectId: string,
  editor: DocumentEditor | null | undefined,
  file: File,
): void {
  const state = store.getState();
  if (!editor?.replaceImage || !canEditImage(state.documents[documentId], objectId, editor)) {
    state.setStatusMessage(t.host.cannotEdit, 'warning');
    return;
  }
  if (file.size > MAX_IMAGE_FILE_BYTES) {
    state.setStatusMessage(
      format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) }),
      'warning',
    );
    return;
  }
  state.setStatusMessage(t.imageEdit.replacing);
  editor.replaceImage(objectId, file, {
    done: () =>
      store.getState().setStatusMessage(format(t.imageEdit.replaced, { name: file.name })),
    failed: (message) => store.getState().setStatusMessage(message, 'warning'),
  });
}
