import { groupCarried } from '../document/groups';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import { findObject } from './editorStore';
import type { DocumentState, EditorStore, ExportTarget } from './editorStore';
import { permitted } from './pageAccess';

/** 能一起导出为图片的几个对象（《交互设计》6.12）。 */
export interface ExportableSelection {
  /** 它们所在的页（从 0 数） */
  readonly page: number;
  readonly ids: readonly string[];
  readonly objects: readonly PageObject[];
}

/**
 * “导出为图片”对着这几个对象（选区、右键点的那一个）：能导出时是它们，不能时是原因。要至少一个、都还在页面上、都在
 * 同一页（一张图只画一页）、没有隐藏的（整个选上的编组里藏着的成员不算，导出看得见的那些）。
 */
function examine(
  doc: DocumentState | undefined,
  ids: readonly string[],
): ExportableSelection | string {
  if (!doc || ids.length === 0) return t.unavailable.selectFirst;
  const hidden = new Set(doc.hidden ?? []);
  const carried = groupCarried(doc.snapshot.pages, ids, hidden);
  const kept: string[] = [];
  const objects: PageObject[] = [];
  let page: number | undefined;
  for (const id of ids) {
    const found = findObject(doc, id);
    if (!found) return t.host.cannotEdit;
    if (page !== undefined && found.page !== page) return t.clipboard.samePage;
    page = found.page;
    if (hidden.has(id)) {
      if (!carried(id)) return t.exportImages.hiddenObject;
      continue;
    }
    kept.push(id);
    objects.push(found.object);
  }
  return page === undefined || kept.length === 0
    ? t.exportImages.hiddenObject
    : { page, ids: kept, objects };
}

/** 当前选区的结果按文档状态记着：菜单每次 store 变化都来问，选中几千个时不重算 */
const selectionExports = new WeakMap<DocumentState, ExportableSelection | string>();

function examined(
  doc: DocumentState | undefined,
  ids: readonly string[],
): ExportableSelection | string {
  if (!doc || ids !== doc.selection) return examine(doc, ids);
  let result = selectionExports.get(doc);
  if (result === undefined) {
    result = examine(doc, ids);
    selectionExports.set(doc, result);
  }
  return result;
}

/** 能一起导出时给出它们，不能时是 null。 */
export function exportableSelection(
  doc: DocumentState | undefined,
  ids: readonly string[],
): ExportableSelection | null {
  const result = examined(doc, ids);
  return typeof result === 'string' ? null : result;
}

/** “导出为图片”对着这几个对象为什么做不了（写在灰着的菜单项上）；能做是 null。 */
export function exportSelectionBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
): string | null {
  const result = examined(doc, ids);
  return typeof result === 'string' ? result : null;
}

/**
 * 打开“导出为图片”对话框。导出要复制的权限（方案 9.4）：不许复制的弹权限密码框，输对了接着开（要导出的页、对象没变
 * 的话）。
 */
export function openExportImages(store: EditorStore, target: ExportTarget): void {
  const open = () => store.getState().setExportTarget(target);
  const need =
    target.kind === 'objects'
      ? { pages: [target.page], objects: target.ids }
      : { pages: [target.currentPage, ...target.selected] };
  if (permitted(store, target.documentId, 'copy', open, need)) open();
}
