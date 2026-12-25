/**
 * 设为不打印、恢复打印（《交互设计》5.2）：菜单栏“对象”、画布和图层面板的右键菜单、快捷键都走这里，能不能做、不能做
 * 的原因、状态栏说什么只写这一份。设成不打印的对象屏幕上照常显示、能改，打印（预览、打印前检查）时不输出；套打底图也是
 * 不打印的，但还锁定着、点不到，不归这里管。
 *
 * 引擎打开的文档由引擎做（`edit.setMeta` 的 `noPrint`），存进文件、能撤销；模拟文档在界面上做。和改名一样：锁定的对象
 * 也能设（它不改样子），只能添加内容的页上原有的对象设不了；套打底图、识别出的文字层没有这一项。
 */
import type { DocumentEditor } from '../document/documentEditor';
import { format, t } from '../i18n';
import type { DocumentState, EditorStore } from './editorStore';
import { storable, targetObjects } from './grouping';
import { unmodifiableReason } from './pageAccess';

export interface NoPrintOffer {
  /** 选中的全是不打印的：这一项是“恢复打印”，否则是“设为不打印”（一部分是时点了全设） */
  readonly restore: boolean;
  /** 做不了的原因；能做是 null */
  readonly blocked: string | null;
}

/** 这几个对象上的那一项现在是什么、做不做得了。 */
export function noPrintOffer(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): NoPrintOffer {
  const found = doc && ids.length > 0 ? targetObjects(doc, { ids }) : [];
  const restore = found.length > 0 && found.every(({ object }) => object.noPrint === true);
  return { restore, blocked: blockedReason(doc, ids, found, editor) };
}

function blockedReason(
  doc: DocumentState | undefined,
  ids: readonly string[],
  found: ReturnType<typeof targetObjects>,
  editor: DocumentEditor | null | undefined,
): string | null {
  if (!doc || ids.length === 0) return t.grouping.nothingSelected;
  if (editor && !editor.setMeta) return t.noPrint.unsupported;
  if (found.length !== ids.length) return t.host.cannotEdit;
  if (found.some(({ object }) => object.backdrop)) return t.noPrint.backdrop;
  if (found.some(({ object }) => object.ocrText)) return t.noPrint.ocrText;
  if (!editor) return null;
  const frozen = found.find((each) => !storable(doc, each));
  if (!frozen) return null;
  return unmodifiableReason(doc, frozen.page) ?? t.noPrint.overlayOnly;
}

/** 把这几个对象设为不打印；本来全是不打印的，改回照常打印。做不了时状态栏说原因。 */
export function toggleNoPrint(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): void {
  const say = (text: string, tone?: 'warning') => store.getState().setStatusMessage(text, tone);
  const doc = store.getState().documents[documentId];
  const { restore, blocked } = noPrintOffer(doc, ids, editor);
  if (blocked !== null || !doc) return say(blocked ?? t.host.cannotEdit, 'warning');
  const noPrint = !restore;
  // 一条 edit.setMeta 只能改一页上的对象：按页分开发，本来就是这样的页不发
  const pages = new Map<number, string[]>();
  const changing = new Set<number>();
  let changed = 0;
  for (const { page, object } of targetObjects(doc, { ids })) {
    const onPage = pages.get(page.index);
    if (onPage) onPage.push(object.id);
    else pages.set(page.index, [object.id]);
    if (Boolean(object.noPrint) === noPrint) continue;
    changing.add(page.index);
    changed += 1;
  }
  const message = format(noPrint ? t.noPrint.done : t.noPrint.restored, { n: changed });
  if (!editor) {
    store.getState().setNoPrint(documentId, ids, noPrint);
    return say(message);
  }
  for (const [page, onPage] of pages) {
    if (!changing.has(page)) continue;
    editor.setMeta!(
      { ids: onPage },
      { noPrint },
      { done: () => say(message), failed: (reason) => say(reason, 'warning') },
    );
  }
}

/** 快照里第 `page` 页（从 0 数）设为不打印的对象个数。 */
export function noPrintOnPage(doc: DocumentState | undefined, page: number): number {
  return doc?.snapshot.pages[page]?.objects.filter((object) => object.noPrint).length ?? 0;
}
