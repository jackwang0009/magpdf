/**
 * 页面上、文档里哪些能做（方案 2.3、9.4）。
 *
 * 改不了原有内容的页有两种（`PageSnapshot.overlayOnly`）：
 *
 * - 只能添加内容：原有的对象不能改，新加的（组件、形状……）照常；
 * - 连添加都不行（`readOnly`）：什么都加不了、改不了，只有整页操作（插入、删除、移动、旋转、裁剪）照常。
 *
 * 作者用权限密码限制了的文档（`DocumentState.permissions`）另有整份文档的限制：不许修改（对象的一切编辑、往页面上加
 * 东西）、不许增删调整页面、不许复制内容、不许打印。没输权限密码之前，改不了的和“只能添加内容的页”一样：能选、能看，
 * 拖不动、菜单灰着、写原因；明确要做一件事（双击文字、按 Delete、点“打印…”……）时弹密码框，输对了接着做
 * （{@link permitted}）。
 *
 * 规则只写在这里，往页面上加东西、改东西、复制内容、打印的入口都来问。页本身不行的先说页的原因（输了密码也做不了，
 * 不弹密码框），整份文档的原因前面不带页码。
 */
import type { DocPermissions, PermissionNeed } from '@magpdf/protocol';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import type { DocumentState, EditorStore } from './editorStore';

/** 一句话里最多列出几个页码，再多就写“等 N 页”（同文档顶部的提示条）。 */
const LISTED_PAGES = 3;

type Page = Pick<PageSnapshot, 'overlayOnly'>;

/** 带着权限限制的东西（文档、工具上下文）。 */
export interface Restricted {
  readonly permissions?: DocPermissions | undefined;
}

/** 这件事作者许不许：不许时返回写给用户看的原因，许（或者没有限制）是 null。 */
export function documentRestriction(
  doc: Restricted | undefined,
  need: PermissionNeed,
): string | null {
  const permissions = doc?.permissions;
  if (!permissions) return null;
  const allowed = need === 'print' ? permissions.print !== 'none' : permissions[need];
  return allowed ? null : t.permission[need];
}

/** 只许低质量打印：要按图像 150 dpi 打印。 */
export function lowQualityPrint(doc: Restricted | undefined): boolean {
  return doc?.permissions?.print === 'low';
}

/** 提示条上列的不许的事（不许修改时包含了不能增删页面，不重复写）。 */
export function restrictedItems(permissions: DocPermissions): string[] {
  const items: string[] = [];
  if (!permissions.modify) items.push(t.permission.noModify);
  else if (!permissions.assemble) items.push(t.permission.noAssemble);
  if (!permissions.copy) items.push(t.permission.noCopy);
  if (permissions.print === 'none') items.push(t.permission.noPrint);
  if (permissions.print === 'low') items.push(t.permission.lowPrint);
  return items;
}

/** 解开限制时密码框上按哪一种说：提示条上列的第一项。 */
export function restrictedNeed(permissions: DocPermissions): PermissionNeed {
  if (!permissions.modify) return 'modify';
  if (!permissions.assemble) return 'assemble';
  return permissions.copy ? 'print' : 'copy';
}

/** 这个对象是不是因为它所在的页改不了（不看整份文档的权限）。找不到的对象按原有的算。 */
export function isFrozenByPage(
  page: Page | undefined,
  object: Pick<PageObject, 'added'> | undefined,
): boolean {
  const overlay = page?.overlayOnly;
  return overlay !== undefined && (overlay.readOnly === true || !object?.added);
}

/** 这个对象改不改得了：整份文档不许修改，或者所在的页不让改。 */
export function isFrozenObject(
  doc: Restricted | undefined,
  page: Page | undefined,
  object: Pick<PageObject, 'added'> | undefined,
): boolean {
  return documentRestriction(doc, 'modify') !== null || isFrozenByPage(page, object);
}

/** 这一页连添加内容都不行时，引擎给的那一句原因（可以直接显示）；别的页是 null。 */
export function readOnlyReason(page: Page | undefined): string | null {
  return page?.overlayOnly?.readOnly ? page.overlayOnly.reason : null;
}

/**
 * 改这一页上的对象为什么不行：连添加都不行的页说引擎给的原因，整份文档不许修改说那一句。只是“只能添加内容”时是
 * null，原因由调用的人说。
 */
export function unmodifiableReason(
  doc: Restricted | undefined,
  page: Page | undefined,
): string | null {
  return readOnlyReason(page) ?? documentRestriction(doc, 'modify');
}

/**
 * 更新版本的 MagPDF 做的组件（《文件私有数据格式规范》第 8 节）参数改不了，只能整体挪动、缩放、删除。改参数、改外观
 * 的入口为什么不行；别的对象是 null。所在的页本身不让改的先说页的原因（更新了软件也改不了）。
 */
export function tooNewReason(object: Pick<PageObject, 'component'> | undefined): string | null {
  return object?.component?.tooNew ? t.properties.tooNew : null;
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

/** 这一页本身为什么不能往上加东西（带页码）；能加是 null。不看整份文档的权限。 */
export function addBlockedByPage(doc: DocumentState | undefined, page: number): string | null {
  const reason = readOnlyReason(doc?.snapshot.pages[page]);
  return reason === null ? null : pageReason([page], reason);
}

/**
 * 这一页为什么不能往上加东西（给用户看的一句话）；能加是 null。页本身不行的带页码，整份文档不许修改的不带。往页面上
 * 加东西的入口都先问它：不能加就不开始，状态栏用警告的样子说这一句。明确的动作用 {@link mayAddOnPage}（不许修改时弹
 * 密码框）。
 */
export function addBlockedReason(doc: DocumentState | undefined, page: number): string | null {
  return addBlockedByPage(doc, page) ?? documentRestriction(doc, 'modify');
}

/** 要一次往几页上加（骑缝章、文字层）：有不能加的就说是哪几页、为什么；都能加是 null。 */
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
  if (blocked.length > 0) return pageReason(blocked, [...reasons].join('；'));
  return pages.length > 0 ? documentRestriction(doc, 'modify') : null;
}

/** 整份文档没有一页能加东西（页本身的原因）时的那一句，按当前页说；有一页能加是 null。 */
export function addBlockedEverywhereByPage(doc: DocumentState | undefined): string | null {
  const pages = doc?.snapshot.pages;
  if (!doc || !pages?.length || pages.some((page) => readOnlyReason(page) === null)) return null;
  return addBlockedByPage(doc, doc.currentPage);
}

// ---------- 明确的动作 ----------

/** 接着做那一步时要核对的当时的东西：页按序号记，对象按编号记。 */
export interface PermissionTarget {
  readonly pages?: readonly number[];
  readonly objects?: readonly string[];
}

/**
 * 做这件事要的权限都有就返回 true，照常做。缺一样就弹权限密码框（一次只开一个）、返回 false；密码对了接着做 `then`
 * （权限密码一输，所有限制一起没了）。记的是这一步动作、不是按键：只有当时的东西还在（文档还是当前的那一份，
 * `target` 里的页没挪没删、对象没删没换）才做，否则安静地不做。引擎重启过也不做（对象编号换了，见
 * `EditorState.dropPermissionResume`）。
 */
export function permitted(
  store: EditorStore,
  documentId: string,
  needs: PermissionNeed | readonly PermissionNeed[],
  then?: () => void,
  target: PermissionTarget = {},
): boolean {
  const doc = store.getState().documents[documentId];
  const list = typeof needs === 'string' ? [needs] : needs;
  const missing = list.find((need) => documentRestriction(doc, need) !== null);
  if (missing === undefined) return true;
  store.getState().requestPermission({
    documentId,
    need: missing,
    ...(then ? { resume: whileUnchanged(store, documentId, target, then) } : {}),
  });
  return false;
}

/** 页在当时是哪一页：引擎的文档认 `pageId`（`PageSnapshot.key`），模拟文档认序号。没有这一页是 null。 */
function pageIdentity(doc: DocumentState | undefined, index: number): number | null {
  const page = doc?.snapshot.pages[index];
  return page ? (page.key ?? index) : null;
}

/** 对象现在在哪一页（同 {@link pageIdentity}）；对象不在了是 null。 */
function objectPlace(doc: DocumentState | undefined, id: string): number | null {
  const index = doc?.snapshot.pages.findIndex((page) =>
    page.objects.some((object) => object.id === id),
  );
  return index === undefined || index < 0 ? null : pageIdentity(doc, index);
}

/** 只在当时的东西还在时做 `then`。 */
function whileUnchanged(
  store: EditorStore,
  documentId: string,
  target: PermissionTarget,
  then: () => void,
): () => void {
  const places = (doc: DocumentState | undefined): (number | null)[] => [
    ...(target.pages ?? []).map((index) => pageIdentity(doc, index)),
    ...(target.objects ?? []).map((id) => objectPlace(doc, id)),
  ];
  const before = places(store.getState().documents[documentId]);
  return () => {
    const { documents, activeDocumentId } = store.getState();
    const doc = documents[documentId];
    if (!doc || activeDocumentId !== documentId) return;
    if (places(doc).every((place, i) => place !== null && place === before[i])) then();
  };
}

/**
 * 还不知道要放到哪一页的入口（组件面板里点组件）：整份文档哪一页都加不了的在状态栏说原因；不许修改的弹密码框，输对了
 * 接着做 `then`。能做返回 true。
 */
export function mayAddSomewhere(
  store: EditorStore,
  documentId: string | null,
  then?: () => void,
): boolean {
  if (documentId === null) return true;
  const blocked = addBlockedEverywhereByPage(store.getState().documents[documentId]);
  if (blocked !== null) {
    store.getState().setStatusMessage(blocked, 'warning');
    return false;
  }
  return permitted(store, documentId, 'modify', then);
}

/**
 * 明确地要往这一页上加东西（点页面放下组件）：这一页本身不行的在状态栏说原因；不许修改的弹密码框，输对了接着做
 * `then`。能做返回 true。
 */
export function mayAddOnPage(
  store: EditorStore,
  documentId: string,
  page: number,
  then?: () => void,
): boolean {
  const blocked = addBlockedByPage(store.getState().documents[documentId], page);
  if (blocked !== null) {
    store.getState().setStatusMessage(blocked, 'warning');
    return false;
  }
  return permitted(store, documentId, 'modify', then, { pages: [page] });
}

/**
 * 明确地要改这个对象（双击进去改）：所在的页不让改的在状态栏说原因（连添加都不行的页说引擎给的原因，别的说
 * `otherwise`）；不许修改的弹密码框，输对了接着做 `then`。能改返回 true。
 */
export function mayEditObject(
  store: EditorStore,
  documentId: string,
  ref: { readonly page: number; readonly object: PageObject },
  otherwise: string,
  then: () => void,
): boolean {
  const page = store.getState().documents[documentId]?.snapshot.pages[ref.page];
  if (isFrozenByPage(page, ref.object)) {
    store.getState().setStatusMessage(readOnlyReason(page) ?? otherwise, 'warning');
    return false;
  }
  return permitted(store, documentId, 'modify', then, { objects: [ref.object.id] });
}

/** 编辑框、属性里原有的文字被复制、剪切（浏览器自己的那一套）：不许复制的拦下、说原因。 */
export function guardNativeCopy(
  store: EditorStore,
  documentId: string,
  event: { preventDefault(): void },
): void {
  const reason = documentRestriction(store.getState().documents[documentId], 'copy');
  if (reason === null) return;
  event.preventDefault();
  store.getState().setStatusMessage(reason, 'warning');
}
