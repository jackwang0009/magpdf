/**
 * 批注和表单域的状态和命令（《交互设计》2.8）。每份文档按页记着引擎给的清单（`DocumentState.annotPages`，和对象列表
 * 一起要，见 `engine/engineSession`）和选中的一页上的几个（`annotSelection`），和对象不混选。删掉的还记着是选中的：
 * 撤销以后回来照样选中；用的时候只算清单里还在的（{@link selectedAnnots}）。挪、删走 {@link requestAnnotMove}、
 * {@link requestAnnotDelete}，做不了时在状态栏说原因。
 */
import { annotsNoun } from '../document/annots';
import type { PageAnnot } from '../document/annots';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { PageSnapshot } from '../document/types';
import type { Point } from '../geometry';
import { format, t } from '../i18n';
import type { CommandId } from '../tools/shortcuts';
import { lengthNumber } from '../units';
import type { DocumentState, EditorStore } from './editorStore';
import { documentRestriction, permitted, readOnlyReason } from './pageAccess';

/** 页在清单里按什么记：引擎的页面编号（页挪了位置跟着走）。 */
export function annotPageKey(page: PageSnapshot): number {
  return page.key ?? page.index;
}

const NONE: readonly PageAnnot[] = [];

/** 这一页（页序号）上的批注清单；没要过、没有是空的。 */
export function pageAnnots(doc: DocumentState | undefined, index: number): readonly PageAnnot[] {
  const page = doc?.snapshot.pages[index];
  return (page && doc?.annotPages?.get(annotPageKey(page))?.annots) ?? NONE;
}

/** 选中的批注：在哪一页（页序号），是哪几个（按清单里的先后）。 */
export interface SelectedAnnots {
  readonly page: number;
  readonly annots: readonly PageAnnot[];
}

/** 菜单、面板每次重画都问：按文档状态记着，同一份状态给同一个结果。 */
const selectedCache = new WeakMap<DocumentState, SelectedAnnots | null>();

/** 现在选中的批注（只算清单里还在的）；没有是 null。 */
export function selectedAnnots(doc: DocumentState | undefined): SelectedAnnots | null {
  if (!doc?.annotSelection) return null;
  let found = selectedCache.get(doc);
  if (found === undefined) {
    const { page: key, ids } = doc.annotSelection;
    const page = doc.snapshot.pages.findIndex((each) => annotPageKey(each) === key);
    const wanted = new Set(ids);
    const annots = page < 0 ? NONE : pageAnnots(doc, page).filter((a) => wanted.has(a.id));
    found = annots.length > 0 ? { page, annots } : null;
    selectedCache.set(doc, found);
  }
  return found;
}

/**
 * 选中这一页（页序号）上的这几个批注，null 或空的是取消。新选上的里有不能动的，状态栏说原因（属性面板也写着）。
 */
export function selectAnnots(
  store: EditorStore,
  documentId: string,
  selection: { readonly page: number; readonly ids: readonly number[] } | null,
): void {
  const state = store.getState();
  const doc = state.documents[documentId];
  if (!doc) return;
  const page = selection ? doc.snapshot.pages[selection.page] : undefined;
  if (!selection || !page || selection.ids.length === 0) {
    state.setAnnotSelection(documentId, null);
    return;
  }
  const before = selectedAnnots(doc);
  const kept = new Set(before?.page === selection.page ? before.annots.map((a) => a.id) : []);
  state.setAnnotSelection(documentId, { page: annotPageKey(page), ids: selection.ids });
  const fresh = pageAnnots(doc, selection.page).filter(
    (annot) => selection.ids.includes(annot.id) && !kept.has(annot.id),
  );
  const reason = fixedReason(fresh);
  if (reason !== null) state.setStatusMessage(reason, 'warning');
}

/**
 * 点了清单（右键菜单、图层面板）里的一个批注：选中它，按着 Shift（或 Ctrl）时加上、拿掉。和对象不混选、一次只选
 * 同一页（页序号）上的：做不到时状态栏说一声，选区不动。
 */
export function pickAnnot(
  store: EditorStore,
  documentId: string,
  page: number,
  id: number,
  extend: boolean,
): void {
  const doc = store.getState().documents[documentId];
  if (!doc) return;
  const now = selectedAnnots(doc);
  if (extend && (doc.selection.length > 0 || (now && now.page !== page))) {
    const reason = doc.selection.length > 0 ? t.annots.noMix : t.annots.samePage;
    store.getState().setStatusMessage(reason, 'warning');
    return;
  }
  const ids = now?.page === page ? now.annots.map((annot) => annot.id) : [];
  const next = !extend
    ? [id]
    : ids.includes(id)
      ? ids.filter((other) => other !== id)
      : [...ids, id];
  selectAnnots(store, documentId, { page, ids: next });
}

/** 这几个里不能挪、不能删的那一句原因（几个原因不一样说第一个）；都能动是 null。 */
export function fixedReason(annots: readonly PageAnnot[]): string | null {
  return annots.find((annot) => annot.fixed !== undefined)?.fixed ?? null;
}

/**
 * 选中的这几个为什么挪不了：所在的页连添加都不行、有不能动的、整份文档不许修改。能挪是 null。只能叠加内容的页上
 * 批注照样能挪、能删。
 */
export function annotMoveBlocked(doc: DocumentState, selected: SelectedAnnots): string | null {
  return (
    readOnlyReason(doc.snapshot.pages[selected.page]) ??
    fixedReason(selected.annots) ??
    documentRestriction(doc, 'modify')
  );
}

/**
 * “删除”为什么灰着（选中的是批注时）；能删是 null，什么批注也没选是空串。整份文档不许修改的不算在内：点了弹权限
 * 密码框（和删对象一样，见 `store/deleteRequest`）。
 */
export function annotDeleteBlocked(doc: DocumentState | undefined): string | null {
  const selected = selectedAnnots(doc);
  if (!doc || !selected) return '';
  return readOnlyReason(doc.snapshot.pages[selected.page]) ?? fixedReason(selected.annots);
}

/** 这一页（页序号）上清单里还在的这几个；一个都不在了是 null。 */
function present(
  doc: DocumentState | undefined,
  page: number,
  ids: readonly number[],
): SelectedAnnots | null {
  const wanted = new Set(ids);
  const annots = pageAnnots(doc, page).filter((annot) => wanted.has(annot.id));
  return annots.length > 0 ? { page, annots } : null;
}

function failedToStatus(store: EditorStore, done: () => void): EditFeedback {
  return {
    done,
    failed: (message) => store.getState().setStatusMessage(message, 'warning'),
  };
}

/**
 * 挪这一页上的几个批注，`delta` 是页面坐标里的距离。做不了时状态栏说原因；引擎拒绝时框回原处、状态栏写引擎的话；
 * 做成了状态栏说挪到了哪里（读屏念得到）。
 */
export function requestAnnotMove(
  store: EditorStore,
  documentId: string,
  target: { readonly page: number; readonly ids: readonly number[] },
  delta: Point,
  editor: DocumentEditor | null | undefined,
): void {
  const doc = store.getState().documents[documentId];
  const found = present(doc, target.page, target.ids);
  if (!doc || !found) return;
  const reason = annotMoveBlocked(doc, found);
  if (reason !== null) {
    store.getState().setStatusMessage(reason, 'warning');
    return;
  }
  const message = movedMessage(store, found, delta);
  editor?.moveAnnots?.(
    found.page,
    found.annots.map((annot) => annot.id),
    delta,
    failedToStatus(store, () => store.getState().setStatusMessage(message)),
  );
}

/** 挪完说的话：一个写挪到了哪里，几个写个数。 */
function movedMessage(store: EditorStore, found: SelectedAnnots, delta: Point): string {
  const [only] = found.annots;
  const what = annotsNoun(found.annots);
  if (!only || found.annots.length > 1) return format(t.annots.moved, { what });
  const { unit } = store.getState().settings;
  return format(t.annots.movedTo, {
    what,
    x: lengthNumber(only.bbox.x + delta.x, unit),
    y: lengthNumber(only.bbox.y + delta.y, unit),
    unit,
  });
}

/**
 * 删这一页上的几个批注（回复引擎一起删）：“删除”键、编辑菜单、右键菜单、图层面板都走这里。所在的页连添加都不行、
 * 有不能动的说原因；整份文档不许修改的弹权限密码框，输对了接着删。
 */
export function requestAnnotDelete(
  store: EditorStore,
  documentId: string,
  target: { readonly page: number; readonly ids: readonly number[] },
  editor: DocumentEditor | null | undefined,
): void {
  const doc = store.getState().documents[documentId];
  const found = present(doc, target.page, target.ids);
  if (!doc || !found) return;
  const blocked = readOnlyReason(doc.snapshot.pages[found.page]) ?? fixedReason(found.annots);
  if (blocked !== null) {
    store.getState().setStatusMessage(blocked, 'warning');
    return;
  }
  const again = () => requestAnnotDelete(store, documentId, target, editor);
  if (!permitted(store, documentId, 'modify', again, { pages: [found.page] })) return;
  const what = annotsNoun(found.annots);
  editor?.deleteAnnots?.(
    found.page,
    found.annots.map((annot) => annot.id),
    failedToStatus(store, () =>
      store.getState().setStatusMessage(format(t.annots.deleted, { what })),
    ),
  );
}

/** 只对页面上的对象有意义的命令：选中批注时做不了。对齐到哪是设置，照样换。 */
export function isObjectCommand(command: CommandId): boolean {
  if (command === 'object.alignToSelection' || command === 'object.alignToPage') return false;
  return command.startsWith('object.') || command === 'edit.cut' || command === 'edit.copy';
}

/** 选中批注时用了只对对象有意义的命令（快捷键）：状态栏说一声，返回 true，命令不做。 */
export function refusedForAnnots(store: EditorStore, command: CommandId): boolean {
  if (!isObjectCommand(command)) return false;
  const { activeDocumentId, documents } = store.getState();
  if (!activeDocumentId || !selectedAnnots(documents[activeDocumentId])) return false;
  store.getState().setStatusMessage(t.annots.objectsOnly, 'warning');
  return true;
}
