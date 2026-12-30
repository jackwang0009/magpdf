import { t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { DocumentState } from '../store/editorStore';
import { permitted } from '../store/pageAccess';
import type { EditorHost } from './editorHost';

/**
 * 页面命令（《交互设计》5.4）：页面面板的右键菜单和菜单栏的「页面」菜单共用。命令交给宿主做，做完了把选中的页、
 * 当前页摆好：插进来的、挪过去的页选中并翻过去，删完停在原来的位置。只有宿主打开的文档能做（模拟文档不能）。
 */
export interface PageTarget {
  readonly host: EditorHost | null;
  readonly documentId: string;
  /** 画布翻到这一页。只在这份文档是活动文档时叫。 */
  readonly scrollToPage: (index: number) => void;
}

/** 选中的页：页面面板里选过就是选的那些（页数变少了的话去掉没有了的页），没选过就是当前页。 */
export function selectedPages(doc: DocumentState): readonly number[] {
  const count = doc.snapshot.pages.length;
  const chosen = doc.pageSelection?.filter((page) => page < count) ?? [];
  return chosen.length ? chosen : [doc.currentPage];
}

/** 这份文档能做哪些页面命令。 */
export function pageAbilities(host: EditorHost | null, documentId: string | null | undefined) {
  const editable = Boolean(documentId && host?.documentEditor(documentId));
  return {
    rotate: editable && Boolean(host?.rotatePages),
    // 裁剪和旋转一样只改页面字典，只能叠加内容的页也行
    resetCrop: editable && Boolean(host?.resetCropBox),
    delete: editable && Boolean(host?.deletePages),
    move: editable && Boolean(host?.movePages),
    insertBlank: editable && Boolean(host?.insertBlankPage),
    insertFile: editable && Boolean(host?.insertPagesFromFile),
    // 提取不是修改，只能叠加内容的页也能提取
    extract: editable && Boolean(host?.extractPages),
    // 拆分也不改这份文档，结果是一份新文档
    split: editable && Boolean(host?.split),
    // 拼版同样不改这份文档
    impose: editable && Boolean(host?.impose),
    recognize: editable && Boolean(host?.recognizePage),
    turn: editable && Boolean(host?.turnPages),
    deskew: editable && Boolean(host?.deskewPages),
  };
}

/** 选中这几页，翻到 `current`。 */
function show(target: PageTarget, pages: readonly number[], current: number): void {
  const store = editorStore.getState();
  if (!store.documents[target.documentId]) return;
  store.setPageSelection(target.documentId, pages);
  store.setCurrentPage(target.documentId, current);
  if (store.activeDocumentId === target.documentId) target.scrollToPage(current);
}

/** 转这几页（`angle` 是 90 的倍数，正的顺时针）。 */
export function rotatePages(target: PageTarget, chosen: readonly number[], angle: number): void {
  void target.host?.rotatePages?.(target.documentId, chosen, angle);
}

/** 取消这几页的裁剪：可见区域回到整个 MediaBox。 */
export function resetCropBox(target: PageTarget, chosen: readonly number[]): Promise<boolean> {
  return target.host?.resetCropBox?.(target.documentId, chosen) ?? Promise.resolve(false);
}

/** 在第 `at` 页插入一页和第 `like` 页一样大的空白页；插完选中它、翻过去。 */
export async function insertBlankPage(
  target: PageTarget,
  at: number,
  like: number,
): Promise<boolean> {
  const { host, documentId } = target;
  const size = editorStore.getState().documents[documentId]?.snapshot.pages[like];
  if (!host?.insertBlankPage || !size) return false;
  const inserted = await host.insertBlankPage(documentId, at, size.width, size.height);
  if (inserted) show(target, [at], at);
  return inserted;
}

/** 主进程弹对话框选一份 PDF，插在第 `at` 页；插完选中插进来的第一页、翻过去。 */
export async function insertPagesFromFile(target: PageTarget, at: number): Promise<boolean> {
  const { host, documentId } = target;
  if (!host?.insertPagesFromFile) return false;
  const inserted = await host.insertPagesFromFile(documentId, at);
  if (inserted) show(target, [at], at);
  return inserted;
}

/**
 * 删掉这几页；删完选中并翻到顶上第一页位置的那一页（删的是最后几页时是新的最后一页）。要删掉全部页面时只在
 * 状态栏说一声。
 */
export async function deletePages(target: PageTarget, chosen: readonly number[]): Promise<boolean> {
  const { host, documentId } = target;
  const count = editorStore.getState().documents[documentId]?.snapshot.pages.length ?? 0;
  if (!host?.deletePages || chosen.length === 0) return false;
  if (new Set(chosen).size >= count) {
    editorStore.getState().setStatusMessage(t.pages.cannotDeleteAll);
    return false;
  }
  // 整份文档不许调整页面：弹权限密码框，输对了接着删这几页
  const again = () => void deletePages(target, chosen);
  if (!permitted(editorStore, documentId, 'assemble', again, { pages: chosen })) return false;
  const first = Math.min(...chosen);
  await host.deletePages(documentId, chosen);
  const left = editorStore.getState().documents[documentId]?.snapshot.pages.length ?? 0;
  if (left === count) return false;
  const at = Math.min(first, left - 1);
  show(target, [at], at);
  return true;
}

/** 把这几页（从小到大）挪到第 `to` 页；挪完选中它们，翻到第一页。 */
export async function movePages(
  target: PageTarget,
  chosen: readonly number[],
  to: number,
): Promise<boolean> {
  const { host, documentId } = target;
  if (!host?.movePages) return false;
  const moved = await host.movePages(documentId, chosen, to);
  if (moved)
    show(
      target,
      chosen.map((_, i) => to + i),
      to,
    );
  return moved;
}

/** 把这几页存成一份新的 PDF（主进程弹对话框）。不许复制的文档先要权限密码。 */
export function extractPages(target: PageTarget, chosen: readonly number[]): Promise<boolean> {
  const again = () => void extractPages(target, chosen);
  if (!permitted(editorStore, target.documentId, 'copy', again, { pages: chosen })) {
    return Promise.resolve(false);
  }
  return target.host?.extractPages?.(target.documentId, chosen) ?? Promise.resolve(false);
}

/** 把这几页里认出放倒了的转正。不许调整页面的文档先要权限密码。 */
export function turnPages(target: PageTarget, chosen: readonly number[]): void {
  const again = () => turnPages(target, chosen);
  if (!permitted(editorStore, target.documentId, 'assemble', again, { pages: chosen })) return;
  void target.host?.turnPages?.(target.documentId, chosen);
}

/** 给这几页纠偏。不许修改的文档先要权限密码。 */
export function deskewPages(target: PageTarget, chosen: readonly number[]): void {
  const again = () => deskewPages(target, chosen);
  if (!permitted(editorStore, target.documentId, 'modify', again, { pages: chosen })) return;
  void target.host?.deskewPages?.(target.documentId, chosen);
}

/** 重新识别这几页的文字（排队，一次一页）。 */
export function recognizePages(target: PageTarget, chosen: readonly number[]): void {
  const language = editorStore.getState().ocrLanguage;
  for (const page of chosen) void target.host?.recognizePage?.(target.documentId, page, language);
}
