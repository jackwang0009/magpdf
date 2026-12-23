/**
 * 页面上哪些能做（方案 2.3）。改不了原有内容的页有两种（`PageSnapshot.overlayOnly`）：
 *
 * - 只能添加内容：原有的对象不能改，新加的（组件、形状……）照常；
 * - 连添加都不行（`readOnly`）：什么都加不了、改不了，只有整页操作（插入、删除、移动、旋转、裁剪）照常。
 *
 * 规则只写在这里，往页面上加东西、改东西的入口都来问。以后加密文档的权限（整份文档不许改）也从这里出。
 */
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import type { DocumentState, EditorStore } from './editorStore';

/** 一句话里最多列出几个页码，再多就写“等 N 页”（同文档顶部的提示条）。 */
const LISTED_PAGES = 3;

type Page = Pick<PageSnapshot, 'overlayOnly'>;

/** 这个对象在这一页上是不是改不了。找不到的对象按原有的算。 */
export function isFrozenObject(
  page: Page | undefined,
  object: Pick<PageObject, 'added'> | undefined,
): boolean {
  const overlay = page?.overlayOnly;
  return overlay !== undefined && (overlay.readOnly === true || !object?.added);
}

/** 这一页连添加内容都不行时，引擎给的那一句原因（可以直接显示）；别的页是 null。 */
export function readOnlyReason(page: Page | undefined): string | null {
  return page?.overlayOnly?.readOnly ? page.overlayOnly.reason : null;
}

/** 几页（页序号，从 0 开始）连添加都不行的原因，写给用户看：页码在前。 */
export function pageReason(pages: readonly number[], reason: string): string {
  const listed = pages
    .slice(0, LISTED_PAGES)
    .map((index) => index + 1)
    .join(t.overlayOnly.pageSeparator);
  return pages.length <= LISTED_PAGES
    ? format(t.overlayOnly.onPages, { pages: listed, reason })
    : format(t.overlayOnly.onManyPages, { pages: listed, n: pages.length, reason });
}

/**
 * 这一页为什么不能往上加东西（给用户看的一句话，带页码）；能加是 null。往页面上加东西的入口都先问它：
 * 不能加就不开始，状态栏用警告的样子说这一句。参数要整份文档：以后文档的权限也在这里判。
 */
export function addBlockedReason(doc: DocumentState | undefined, page: number): string | null {
  const reason = readOnlyReason(doc?.snapshot.pages[page]);
  return reason === null ? null : pageReason([page], reason);
}

/** 要一次往几页上加（骑缝章）：有不能加的就说是哪几页、为什么；都能加是 null。 */
export function addBlockedOnPages(
  doc: DocumentState | undefined,
  pages: readonly number[],
): string | null {
  const blocked: number[] = [];
  const reasons = new Set<string>();
  for (const index of pages) {
    const reason = readOnlyReason(doc?.snapshot.pages[index]);
    if (reason === null) continue;
    blocked.push(index);
    reasons.add(reason);
  }
  return blocked.length === 0 ? null : pageReason(blocked, [...reasons].join('；'));
}

/**
 * 整份文档没有一页能加东西时的那一句（按当前页说）；有一页能加是 null。还不知道要放到哪一页的入口
 * （先选东西、再点页面放下的）用它，免得让人进了放置状态却哪里也点不下去。
 */
export function addBlockedEverywhere(doc: DocumentState | undefined): string | null {
  const pages = doc?.snapshot.pages;
  if (!doc || !pages?.length || pages.some((page) => readOnlyReason(page) === null)) return null;
  return addBlockedReason(doc, doc.currentPage);
}

/** 整份文档哪一页都加不了东西时在状态栏说原因、返回 true（调用的人什么都不做）。 */
export function refuseEverywhere(store: EditorStore, documentId: string | null): boolean {
  const state = store.getState();
  const blocked = addBlockedEverywhere(documentId ? state.documents[documentId] : undefined);
  if (blocked === null) return false;
  state.setStatusMessage(blocked, 'warning');
  return true;
}
