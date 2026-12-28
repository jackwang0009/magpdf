import type { DocumentEditor } from '../document/documentEditor';
import { format, t } from '../i18n';
import { keyHint } from '../tools/userShortcuts';
import { findObject } from './editorStore';
import type { DocumentState, EditorStore } from './editorStore';
import { documentRestriction, isFrozenByPage, readOnlyReason } from './pageAccess';
import { unsupportedUnless } from './unavailable';

/**
 * 拆开内容组（Form XObject）的统一入口：选择工具双击、“对象”菜单、图层面板的右键菜单和属性面板的按钮
 * 都走这里，能不能拆、进行中和结果的提示只写这一份。
 *
 * 引擎改不了内容组里面的对象，所以拆开：里面的对象变成页面上一个个单独的对象，内容组本身去掉（撤销可以放回来）。
 * 拆开之后外观会不会变要引擎把页面重新生成、渲染、比对才知道，所以拒绝由引擎说原因，界面不猜。
 */

/**
 * 这几个对象为什么拆不开（写在灰着的菜单项上）；能拆是 null。只看界面上知道的：正好一个内容组（不是组件，也不是识别
 * 出来的文字层），没有隐藏也没有锁定，所在的页不是只能添加内容，作者没有不许修改，这份文档有修改入口（模拟文档没有）。
 */
export function explodeBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): string | null {
  const restricted = documentRestriction(doc, 'modify');
  if (restricted !== null) return restricted;
  const [only] = ids;
  if (!doc || only === undefined) return t.form.selectOne;
  if (ids.length > 1) return t.form.several;
  const found = findObject(doc, only);
  if (!found) return t.host.cannotEdit;
  const { object } = found;
  if (object.type !== 'form') return t.form.selectOne;
  if (object.ocrText) return t.form.ocrText;
  // 页的原因先说：解了锁、显示出来也拆不开
  const page = doc.snapshot.pages[found.page];
  if (isFrozenByPage(page, object)) return readOnlyReason(page) ?? t.form.overlayOnly;
  if (object.locked || doc.locked?.includes(only)) return t.form.locked;
  if (doc.hidden?.includes(only)) return t.form.hidden;
  return unsupportedUnless(Boolean(editor?.explodeForm));
}

/** 这个对象现在能不能拆开（见 {@link explodeBlocked}）。 */
export function canExplodeForm(
  doc: DocumentState | undefined,
  objectId: string,
  editor: DocumentEditor | null | undefined,
): boolean {
  return explodeBlocked(doc, [objectId], editor) === null;
}

/** 选中的正好是一个能拆开的内容组时给出它的 id，否则是 null。 */
export function explodableSelection(
  doc: DocumentState | undefined,
  editor: DocumentEditor | null | undefined,
): string | null {
  const selection = doc?.selection ?? [];
  const only = selection.length === 1 ? selection[0] : undefined;
  return only !== undefined && canExplodeForm(doc, only, editor) ? only : null;
}

/**
 * 正在拆的对象，按修改入口分开记（一份文档一个入口）：引擎做校验要一两秒，这期间同一个对象不重复发。
 * 记在 store 外面：这是一次调用的进行状态，不是文档的内容。
 */
const exploding = new WeakMap<DocumentEditor, Set<string>>();

/**
 * 拆开 `objectId` 这个内容组。条件不满足（见 {@link canExplodeForm}）、或者同一个对象正在拆时什么也不发。
 * 状态栏先说“正在拆开”，引擎回话之后说结果：拆出几个对象，或者引擎说的拒绝原因（警告色）。
 * 选中拆出来的对象由修改入口做：它们要等对象列表回来才有。
 */
export function explodeForm(
  store: EditorStore,
  documentId: string,
  objectId: string,
  editor: DocumentEditor | null | undefined,
): void {
  if (!editor?.explodeForm) return;
  if (!canExplodeForm(store.getState().documents[documentId], objectId, editor)) return;
  store.getState().setStatusMessage(t.form.exploding);
  const running = exploding.get(editor) ?? new Set<string>();
  exploding.set(editor, running);
  if (running.has(objectId)) return;
  running.add(objectId);
  editor.explodeForm(objectId, {
    done: ({ count }) => {
      running.delete(objectId);
      const undo = keyHint(store.getState().shortcutMap, 'edit.undo', t.shortcuts.undoInBrackets);
      store.getState().setStatusMessage(format(t.form.exploded, { n: count, undo }));
    },
    failed: (message) => {
      running.delete(objectId);
      store.getState().setStatusMessage(message, 'warning');
    },
  });
}
