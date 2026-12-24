import type { DocumentEditor } from '../document/documentEditor';
import { format, t } from '../i18n';
import { keyHint } from '../tools/userShortcuts';
import { findObject } from './editorStore';
import type { DocumentState, EditorStore } from './editorStore';
import { documentRestriction, isFrozenByPage, readOnlyReason } from './pageAccess';

/**
 * 解散组件（`comp.dissolve`，《交互设计》7）的统一入口：编辑菜单、画布右键、图层右键都走这里。选中的里面有组件才有
 * 这一项，做不了时灰着、写原因。只解散是组件的，别的选中对象不动。
 */

/** 这些对象里是组件的那几个（骑缝章、图片印章不是组件）。 */
export function componentIds(doc: DocumentState | undefined, ids: readonly string[]): string[] {
  return doc ? ids.filter((id) => findObject(doc, id)?.object.component !== undefined) : [];
}

/** 当前选区的结果按文档状态记着：菜单每次 store 变了（鼠标一动）都来问，选中几千个时不重算 */
const selectionOffers = new WeakMap<DocumentState, string | null>();

/**
 * 这些对象上要不要出“解散组件”：没有组件（或者模拟文档）是 null，不出这一项；能做是空串；做不了是原因，这一项灰着。
 */
export function dissolveOffer(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): string | null {
  if (!doc || !editor?.dissolveComponents) return null;
  if (ids !== doc.selection) return offerFor(doc, ids);
  let offer = selectionOffers.get(doc);
  if (offer === undefined) {
    offer = offerFor(doc, ids);
    selectionOffers.set(doc, offer);
  }
  return offer;
}

function offerFor(doc: DocumentState, ids: readonly string[]): string | null {
  const found = ids.flatMap((id) => {
    const object = findObject(doc, id);
    return object?.object.component ? [{ id, ...object }] : [];
  });
  if (found.length === 0) return null;
  const restricted = documentRestriction(doc, 'modify');
  if (restricted !== null) return restricted;
  const hidden = new Set(doc.hidden);
  if (found.some(({ id }) => hidden.has(id))) return t.dissolve.hidden;
  const locked = new Set(doc.locked);
  if (found.some(({ id, object }) => object.locked || locked.has(id))) return t.dissolve.locked;
  for (const { page, object } of found) {
    const snapshot = doc.snapshot.pages[page];
    if (isFrozenByPage(snapshot, object)) return readOnlyReason(snapshot) ?? t.dissolve.overlayOnly;
  }
  return '';
}

/** 一次解散这么多个以上要等一会儿（每个几十毫秒），状态栏先说一声 */
const SLOW_COUNT = 10;

/** 正在解散的文档（按修改入口）：引擎做完之前不重复发 */
const running = new WeakSet<DocumentEditor>();

/** 解散 `ids` 里的组件（见 {@link dissolveOffer}）。做完状态栏说一声，选中新的对象由修改入口做。 */
export function dissolveComponents(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): void {
  const doc = store.getState().documents[documentId];
  if (!editor?.dissolveComponents || dissolveOffer(doc, ids, editor) !== '') return;
  if (running.has(editor)) return;
  running.add(editor);
  const targets = componentIds(doc, ids);
  if (targets.length >= SLOW_COUNT) {
    store.getState().setStatusMessage(format(t.dissolve.running, { n: targets.length }));
  }
  editor.dissolveComponents(targets, {
    done: ({ dissolved, keptWhole }) => {
      running.delete(editor);
      const undo = keyHint(store.getState().shortcutMap, 'edit.undo', t.shortcuts.undoAfterComma);
      const message =
        keptWhole > 0
          ? format(t.dissolve.keptWhole, { n: dissolved, kept: keptWhole, undo })
          : format(t.dissolve.done, { n: dissolved, undo });
      store.getState().setStatusMessage(message);
    },
    failed: (message) => {
      running.delete(editor);
      store.getState().setStatusMessage(message, 'warning');
    },
  });
}
