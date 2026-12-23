import { groupCarried } from '../document/groups';
import type { PageObject } from '../document/types';
import { findObject } from './editorStore';
import type { DocumentState } from './editorStore';

/** 能一起导出为图片的几个对象（《交互设计》6.12）。 */
export interface ExportableSelection {
  /** 它们所在的页（从 0 数） */
  readonly page: number;
  readonly ids: readonly string[];
  readonly objects: readonly PageObject[];
}

/**
 * “导出为图片”能不能对着这几个对象（选区、右键点的那一个）：至少一个、都还在页面上、都在同一页（一张图只画一页）、
 * 没有隐藏的。整个选上的编组里藏着的成员不算，导出看得见的那些。不能时是 null，菜单里那一项灰着。
 */
export function exportableSelection(
  doc: DocumentState | undefined,
  ids: readonly string[],
): ExportableSelection | null {
  if (!doc || ids.length === 0) return null;
  const hidden = new Set(doc.hidden ?? []);
  const carried = groupCarried(doc.snapshot.pages, ids, hidden);
  const kept: string[] = [];
  const objects: PageObject[] = [];
  let page: number | undefined;
  for (const id of ids) {
    const found = findObject(doc, id);
    if (!found || (page !== undefined && found.page !== page)) return null;
    page = found.page;
    if (hidden.has(id)) {
      if (!carried(id)) return null;
      continue;
    }
    kept.push(id);
    objects.push(found.object);
  }
  return page === undefined || kept.length === 0 ? null : { page, ids: kept, objects };
}
