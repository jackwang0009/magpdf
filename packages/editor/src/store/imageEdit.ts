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
import { isFrozenObject } from './pageAccess';

/** 这两项只对图片出现。套打底图虽然也是图，当别的对象看。 */
export function isImageObject(object: Pick<PageObject, 'type' | 'backdrop'>): boolean {
  return object.type === 'image' && !object.backdrop;
}

/**
 * 这张图现在能不能裁剪、替换。只看界面上知道的：没有锁定、没有隐藏，不是骑缝章的分片，所在的页不是只能添加内容
 * （本次新加的图可以），这份文档有修改入口（模拟文档没有）。引擎还会拒绝的（图已经被别的形状剪切、改完外观会变）
 * 由它说原因。
 */
export function canEditImage(
  doc: DocumentState | undefined,
  objectId: string,
  editor: DocumentEditor | null | undefined,
): boolean {
  if (!doc || !editor?.readImageCrop || !editor.cropImage || !editor.replaceImage) return false;
  const found = findObject(doc, objectId);
  if (!found || !isImageObject(found.object)) return false;
  const { object } = found;
  return (
    !object.locked &&
    !doc.locked?.includes(objectId) &&
    !doc.hidden?.includes(objectId) &&
    !isSeamPart(object) &&
    !isFrozenObject(doc, doc.snapshot.pages[found.page], object)
  );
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
