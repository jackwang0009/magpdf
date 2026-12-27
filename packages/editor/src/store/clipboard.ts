/**
 * 复制、剪切、粘贴、复制对象（《交互设计》2.2、7）的统一入口：菜单栏、快捷键、画布和图层面板的右键菜单、Alt 拖动都走
 * 这里，能不能做、不能做的原因、粘到哪里、状态栏说什么只写这一份。系统剪贴板怎么写由调用的人给（按键走事件，菜单走
 * 浏览器接口）。
 */
import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import type { ClipboardContent, ClipboardPayload } from '../document/clipboardData';
import type { CopiedObjects, DocumentEditor } from '../document/documentEditor';
import { groupCarried } from '../document/groups';
import { isSeamPart } from '../document/objectLabel';
import type { PageObject } from '../document/types';
import { mmToPt } from '../geometry';
import type { Point, Rect, Size } from '../geometry';
import { format, t } from '../i18n';
import type { ClipboardRecord, DocumentState, EditorStore } from './editorStore';
import {
  addBlockedByPage,
  addBlockedReason,
  isFrozenByPage,
  permitted,
  readOnlyReason,
} from './pageAccess';

/** 在复制的那一页上接着粘：每次往右下多挪这么多。 */
export const PASTE_STEP_PT = mmToPt(5);
/** “复制对象”往右下挪这么多。 */
export const DUPLICATE_OFFSET: Point = { x: mmToPt(3), y: mmToPt(3) };

/** 把复制的东西放进系统剪贴板；写不进去返回 false。 */
export type ClipboardWriter = (payload: ClipboardPayload) => boolean | Promise<boolean>;

/**
 * 粘到哪里：`auto` 是快捷键、菜单的“粘贴”（复制的那一页上往右下错开，别的页原位），`inPlace` 是“原位粘贴”，
 * `at` 是右键菜单点的地方。
 */
export type PasteMode = 'auto' | 'inPlace' | 'at';

/** 粘到哪一页、哪一点（页面坐标）：右键菜单点的地方，别的是视口中间。 */
export interface PasteTarget {
  readonly page: number;
  readonly point: Point;
}

interface Found {
  readonly object: PageObject;
  readonly page: number;
}

/** 按页扫一遍、找齐了就停（见 `clipEdit` 的同名做法）。 */
function findAll(doc: DocumentState, ids: readonly string[]): Found[] {
  const wanted = new Set(ids);
  const found: Found[] = [];
  for (const [index, page] of doc.snapshot.pages.entries()) {
    if (found.length === wanted.size) break;
    for (const object of page.objects) {
      if (wanted.has(object.id)) found.push({ object, page: index });
    }
  }
  return found;
}

/**
 * 这几个对象能不能复制（复制、复制对象）：同一页上、不是套打底图、没有隐藏（整个选上的编组里藏着的成员跟着整组
 * 走）。锁定的、只能添加内容的页上原有的也能复制（不改它们）。能时是 null，不能时是给用户看的原因；什么也没选时是
 * 空串（不用说什么）。
 */
export function copyBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): string | null {
  if (ids.length === 0) return '';
  if (!doc || !editor?.copyObjects) return t.clipboard.unsupported;
  const found = findAll(doc, ids);
  if (found.length !== ids.length) return t.host.cannotEdit;
  if (found.some((each) => each.page !== found[0]!.page)) return t.clipboard.samePage;
  if (found.some(({ object }) => object.backdrop)) return t.clipboard.noBackdrop;
  const hidden = new Set(doc.hidden ?? []);
  const carried = groupCarried(doc.snapshot.pages, ids, hidden);
  return found.some(({ object }) => hidden.has(object.id) && !carried(object.id))
    ? t.clipboard.hiddenObject
    : null;
}

/**
 * 这几个对象能不能剪切：能复制，并且能删（没锁定、没隐藏；只能添加内容的页上只有新加的能删）。整份文档的权限不在这里
 * 判：剪切是明确的动作，做的时候弹权限密码框。
 */
export function cutBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): string | null {
  const blocked = copyBlocked(doc, ids, editor);
  if (blocked !== null || !doc) return blocked;
  if (!editor?.cutObjects) return t.clipboard.unsupported;
  const locked = new Set(doc.locked ?? []);
  const found = findAll(doc, ids);
  if (found.some(({ object }) => object.locked || locked.has(object.id))) {
    return t.clipboard.cutLocked;
  }
  const frozen = found.find(({ object, page }) => isFrozenByPage(doc.snapshot.pages[page], object));
  return frozen ? (readOnlyReason(doc.snapshot.pages[frozen.page]) ?? t.clipboard.cutFrozen) : null;
}

/**
 * 这几个对象能不能“复制对象”（复制一份到同一页）：能复制，并且这一页能往上加东西。能时是 null，什么也没选时
 * 是空串（同 {@link copyBlocked}）。
 */
export function duplicateBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): string | null {
  const blocked = copyBlocked(doc, ids, editor);
  if (blocked !== null || !doc) return blocked;
  // 能复制的都在同一页上
  const [first] = findAll(doc, ids);
  return first ? addBlockedReason(doc, first.page) : null;
}

/** 状态栏上说一个不能做的原因（什么也没选时不说）。 */
function warn(store: EditorStore, reason: string): void {
  if (reason) store.getState().setStatusMessage(reason, 'warning');
}

function say(store: EditorStore, template: string, n: number): void {
  store.getState().setStatusMessage(format(template, { n }));
}

/** 复制成了：记下这一份（粘贴时认记号、算位置），写进系统剪贴板。写不进去时结果是 false。 */
function keep(
  store: EditorStore,
  documentId: string,
  result: CopiedObjects,
  write: ClipboardWriter,
): Promise<boolean> {
  const { token, count, pageKey, bounds, text } = result;
  store.getState().setClipboard({ token, count, pageKey, bounds, documentId, pastes: 0 });
  const title = store.getState().documents[documentId]?.snapshot.name ?? '';
  return Promise.resolve(write({ token, title, text }));
}

export function copyObjects(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
  write: ClipboardWriter,
): void {
  const blocked = copyBlocked(store.getState().documents[documentId], ids, editor);
  if (blocked !== null) {
    warn(store, blocked);
    return;
  }
  // 不许复制的文档：弹权限密码框，输对了接着复制这几个
  const again = () => copyObjects(store, documentId, ids, editor, write);
  if (!permitted(store, documentId, 'copy', again, { objects: ids })) return;
  editor?.copyObjects?.(ids, {
    done: (result) => {
      say(store, t.clipboard.copied, result.count);
      void keep(store, documentId, result, write).then((written) => {
        if (!written) warn(store, t.clipboard.unwritten);
      });
    },
    failed: (message) => warn(store, message),
  });
}

/**
 * 剪切。选中的里有骑缝章的分片时照删除那一套先问（回答之后用 {@link cutNow}）。
 */
export function cutObjects(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
  write: ClipboardWriter,
): void {
  const doc = store.getState().documents[documentId];
  const blocked = cutBlocked(doc, ids, editor);
  if (blocked !== null || !doc) {
    warn(store, blocked ?? '');
    return;
  }
  // 剪切要复制、修改两样，权限密码一次全解开
  const again = () => cutObjects(store, documentId, ids, editor, write);
  if (!permitted(store, documentId, ['copy', 'modify'], again, { objects: ids })) return;
  const parts = findAll(doc, ids).filter(({ object }) => isSeamPart(object)).length;
  if (parts > 0) {
    store.getState().setSeamDeleteQuestion({ documentId, ids: [...ids], parts, cut: true });
    return;
  }
  cutNow(store, documentId, ids, editor, false, write);
}

/** 照用户的回答剪切：`withSeamGroup` 同删除（别的页上同一枚章的分片一起删，复制的仍是选中的这几个）。 */
export function cutNow(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
  withSeamGroup: boolean,
  write: ClipboardWriter,
): void {
  // 复制成了马上写系统剪贴板（按键、点击的时限内），删掉了才说“已剪切”
  let cut: { count: number; written: Promise<boolean> } | null = null;
  editor?.cutObjects?.(ids, withSeamGroup ? { withSeamGroup: true } : {}, {
    copied: (result) => {
      cut = { count: result.count, written: keep(store, documentId, result, write) };
    },
    done: () => {
      const { count, written } = cut!;
      void written.then((ok) => {
        if (ok) say(store, t.clipboard.cut, count);
        else warn(store, t.clipboard.unwritten);
      });
    },
    failed: (message) => warn(store, message),
  });
}

/** 在同一页上复制一份，往 `offset`（页面坐标，pt）挪：Ctrl+J 是右下 3 mm，Alt 拖动是拖到的地方。 */
export function duplicateObjects(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
  offset: Point = DUPLICATE_OFFSET,
  failed?: () => void,
): void {
  const doc = store.getState().documents[documentId];
  const blocked = duplicateBlocked(doc, ids, editor);
  if (blocked !== null || !editor?.duplicateObjects) {
    warn(store, blocked ?? t.clipboard.unsupported);
    failed?.();
    return;
  }
  editor.duplicateObjects(ids, offset, {
    done: ({ count }) => say(store, t.clipboard.duplicated, count),
    failed: (message) => {
      warn(store, message);
      failed?.();
    },
  });
}

/** 有一半以上落在页外。 */
function mostlyOutside(rect: Rect, page: Size): boolean {
  // 横线、竖线的外框一边是 0：当它有一点点宽
  const width = Math.max(rect.width, 1e-3);
  const height = Math.max(rect.height, 1e-3);
  const overlap = (from: number, length: number, limit: number) =>
    Math.max(0, Math.min(from + length, limit) - Math.max(from, 0));
  const inside = overlap(rect.x, width, page.width) * overlap(rect.y, height, page.height);
  return inside < (width * height) / 2;
}

/**
 * 粘出来的外框中心放在哪里（页面坐标）；null 是原位。`samePage` 是粘到复制的那一页上：快捷键、菜单粘贴时每次往右下
 * 多挪 5 mm；别的页原位，原位的话一半以上在页外就放到视口中间。
 */
export function pasteCenter(
  record: Pick<ClipboardRecord, 'bounds' | 'pastes'>,
  samePage: boolean,
  page: Size,
  point: Point,
  mode: PasteMode,
): Point | null {
  if (mode === 'at') return point;
  if (mode === 'inPlace') return null;
  const { x, y, width, height } = record.bounds;
  if (samePage) {
    const step = PASTE_STEP_PT * (record.pastes + 1);
    return { x: x + width / 2 + step, y: y + height / 2 + step };
  }
  return mostlyOutside(record.bounds, page) ? point : null;
}

/** 系统剪贴板里不是自己复制的记号时，图片置不置得进；能置是 null。 */
function imageProblem(
  image: File | undefined,
  editor: DocumentEditor | null | undefined,
): string | null {
  if (!image) return t.clipboard.nothing;
  if (!editor?.pasteImage) return t.clipboard.unsupported;
  return image.size > MAX_IMAGE_FILE_BYTES
    ? format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) })
    : null;
}

/**
 * 粘贴：系统剪贴板里是自己最近一次复制的记号就粘引擎里那一份；是图片就当图片置入；别的什么也不做，状态栏说一声。
 */
export function pasteClipboard(
  store: EditorStore,
  documentId: string,
  editor: DocumentEditor | null | undefined,
  content: ClipboardContent,
  target: PasteTarget,
  mode: PasteMode,
): void {
  const state = store.getState();
  const doc = state.documents[documentId];
  const page = doc?.snapshot.pages[target.page];
  if (!page) return;
  // 这一页连添加都不行：引擎剪贴板里的、系统剪贴板里的图片都不粘
  const blocked = addBlockedByPage(doc, target.page);
  if (blocked !== null) {
    warn(store, blocked);
    return;
  }
  const record = state.clipboard;
  const own = record && content.token === record.token ? record : null;
  const image = content.images[0];
  // 做不了的（剪贴板里没有能粘的、不支持、图太大）先说清楚，不弹密码框
  const problem = own
    ? editor?.pasteObjects
      ? null
      : t.clipboard.unsupported
    : imageProblem(image, editor);
  if (problem !== null) {
    warn(store, problem);
    return;
  }
  // 整份文档不许修改：弹权限密码框，输对了接着粘这一份
  const again = () => pasteClipboard(store, documentId, editor, content, target, mode);
  if (!permitted(store, documentId, 'modify', again, { pages: [target.page] })) return;
  if (own) {
    const samePage =
      own.documentId === documentId && editor!.pageKey?.(target.page) === own.pageKey;
    const center = pasteCenter(own, samePage, page, target.point, mode);
    // 连着按几下，每一下都要比上一下多挪一点：不等引擎回话就记下
    if (samePage && mode === 'auto') state.setClipboard({ ...own, pastes: own.pastes + 1 });
    editor!.pasteObjects!(target.page, own.token, center, {
      done: ({ count }) => say(store, t.clipboard.pasted, count),
      failed: (message) => warn(store, message),
    });
    return;
  }
  editor!.pasteImage!(target.page, image!, target.point, {
    done: () => say(store, t.clipboard.pasted, 1),
    failed: (message) => warn(store, message),
  });
}
