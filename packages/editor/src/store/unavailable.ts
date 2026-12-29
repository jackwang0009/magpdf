/**
 * 菜单、右键菜单里灰着的项为什么做不了（《交互设计》10“灰着的命令”）：能做是 null，做不了是写给用户看的原因。有归处
 * 的判断（编组、拆开内容组、裁剪替换图片、导出、全选……）写在各自的文件里，这里只放没有归处的。
 */
import { hasBackdrop } from '../document/fieldOrder';
import { guideKey } from '../document/guides';
import { t } from '../i18n';
import { canZoom } from '../view/viewState';
import { selectedAnnots } from './annots';
import type { DocumentState } from './editorStore';
import { hasLockedObject } from './grouping';
import { documentRestriction, readOnlyReason } from './pageAccess';

/**
 * `copyBlocked` 这几个什么也没选时给空串（状态栏靠它不说话），写在菜单项上要说一句“先选中对象”。
 */
export function orSelectFirst(reason: string | null): string | null {
  return reason === '' ? t.unavailable.selectFirst : reason;
}

/** 选中的是批注、表单域时，只对对象有意义的命令（编组、对齐、剪切、复制……）为什么做不了；别的时候是 null。 */
export function annotOnlyReason(doc: DocumentState | undefined): string | null {
  return selectedAnnots(doc) ? t.annots.objectsOnly : null;
}

/** 模拟文档、宿主没有这个本事（用户见不到）时的通用一句；做得了是 null。 */
export function unsupportedUnless(able: boolean): string | null {
  return able ? null : t.unavailable.document;
}

/** 菜单每次 store 变化（鼠标一动）都来问层级四项，选中几千个对象时按文档状态记着、不重算 */
const reorderReasons = new WeakMap<DocumentState, string | null>();

/**
 * 调整层级四项（置顶、上移、下移、置底）为什么做不了：菜单栏“对象”和画布右键菜单都用这一份，和
 * `canvasController.reorderSelection` 做不做一致。
 */
export function reorderBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
): string | null {
  const restricted = documentRestriction(doc, 'modify');
  if (restricted !== null) return restricted;
  if (!doc || ids.length === 0) return t.unavailable.selectFirst;
  if (ids !== doc.selection) return reorderReason(doc, ids);
  let reason = reorderReasons.get(doc);
  if (reason === undefined) {
    reason = reorderReason(doc, ids);
    reorderReasons.set(doc, reason);
  }
  return reason;
}

function reorderReason(doc: DocumentState, ids: readonly string[]): string | null {
  const selected = new Set(ids);
  // 页的原因先说：解了锁也调不了。只能添加内容的页上新加的对象也不行
  const frozen = doc.snapshot.pages.find(
    (page) => page.overlayOnly && page.objects.some((object) => selected.has(object.id)),
  );
  if (frozen) return readOnlyReason(frozen) ?? t.unavailable.reorderOverlayOnly;
  return hasLockedObject(doc, ids) ? t.grouping.locked : null;
}

/** 放大（`direction` 1）、缩小（-1）为什么做不了。 */
export function zoomBlocked(doc: DocumentState | undefined, direction: 1 | -1): string | null {
  if (!doc) return t.unavailable.noDocument;
  if (canZoom(doc.view.zoom, direction)) return null;
  return direction > 0 ? t.unavailable.maxZoom : t.unavailable.minZoom;
}

/** “清除参考线”为什么做不了：现在的文档里一条参考线也没有。 */
export function clearGuidesBlocked(doc: DocumentState | undefined): string | null {
  const any = doc?.snapshot.pages.some((page) => doc.guides?.has(guideKey(page)));
  return any ? null : t.unavailable.noGuides;
}

/** “显示填写顺序”为什么做不了：只有套打的文档（有底图）有填写顺序；开着的时候底图被删了也得能关掉。 */
export function tabOrderBlocked(doc: DocumentState | undefined): string | null {
  return doc?.tabOrder || doc?.snapshot.pages.some(hasBackdrop) ? null : t.unavailable.noTabOrder;
}

/** 画布右键“隐藏”为什么做不了：什么也没选，或者选中的本来就都藏起来了。 */
export function hideBlocked(doc: DocumentState, ids: readonly string[]): string | null {
  if (ids.length === 0) return t.unavailable.selectFirst;
  const hidden = new Set(doc.hidden);
  return ids.every((id) => hidden.has(id)) ? t.unavailable.alreadyHidden : null;
}

/** 画布右键“锁定”为什么做不了：`states` 是选中对象每一把锁现在的样子（见 `grouping.lockState`）。 */
export function lockBlocked(states: readonly { readonly locked: boolean }[]): string | null {
  if (states.length === 0) return t.unavailable.selectFirst;
  return states.every((state) => state.locked) ? t.unavailable.alreadyLocked : null;
}

/** 页面面板“删除页面”为什么做不了：`chosen` 是要删的页数，`count` 是一共几页。 */
export function deletePagesBlocked(able: boolean, chosen: number, count: number): string | null {
  return unsupportedUnless(able) ?? (chosen >= count ? t.unavailable.keepOnePage : null);
}
