/**
 * 选中的对象能做哪些变换（《用户手册》5.2）：菜单、选项栏、右键菜单、画布都问这里。选区里有一个做不了，整个动作就
 * 不做（不做一半）。引擎按同样的规矩拒绝，界面是第一道。
 */
import { isZintBarcode } from '../document/barcodes';
import { lookupObject } from '../document/groups';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import type { DocumentState } from './editorStore';
import { isFrozenObject, unmodifiableReason } from './pageAccess';

function isBarcode(object: PageObject): boolean {
  const kind = object.component?.kind;
  return kind !== undefined && (kind === 'code128' || kind === 'qr' || isZintBarcode(kind));
}

interface Reasons {
  /** 移动、缩放做不了的原因 */
  readonly move: string | null;
  /** 翻转、斜切另外做不了的原因（不含移动的）：条码翻了、斜了扫不出来 */
  readonly distort: string | null;
  /** 宽、高只能一起按比例改的原因：转过的条码单向拉长就斜了 */
  readonly uniform: string | null;
}

/**
 * 按选区列表和快照缓存：菜单的几项每次 store 变化（指针动一下也算）都要问，选中几千个对象时一遍遍查太慢。
 */
const cache = new WeakMap<
  readonly string[],
  {
    readonly snapshot: DocumentState['snapshot'];
    readonly locked: unknown;
    readonly permissions: unknown;
    readonly value: Reasons;
  }
>();

function reasons(doc: DocumentState, ids: readonly string[]): Reasons {
  const cached = cache.get(ids);
  if (
    cached?.snapshot === doc.snapshot &&
    cached.locked === doc.locked &&
    cached.permissions === doc.permissions
  ) {
    return cached.value;
  }
  const session = new Set(doc.locked ?? []);
  let move: string | null = null;
  let distort: string | null = null;
  let uniform: string | null = null;
  for (const id of ids) {
    const found = lookupObject(doc.snapshot.pages, id);
    if (!found) continue;
    const { object, page } = found;
    if (object.locked || session.has(id)) move ??= t.transform.locked;
    else if (isFrozenObject(doc, page, object)) {
      move ??= unmodifiableReason(doc, page) ?? t.transform.overlayOnly;
    }
    if (isBarcode(object)) {
      distort ??= t.transform.barcodeNoDistort;
      if (object.tilted) uniform ??= t.transform.tiltedBarcode;
    }
  }
  const value = { move, distort, uniform };
  const { snapshot, locked, permissions } = doc;
  cache.set(ids, { snapshot, locked, permissions, value });
  return value;
}

/** 移动、缩放为什么做不了（锁定的、只能添加内容的页上原有的、整份文档不许修改）；能做是 null。 */
export function moveReason(doc: DocumentState, ids: readonly string[]): string | null {
  return reasons(doc, ids).move;
}

/** 旋转为什么做不了：没有引擎（模拟文档）时对象只有横平竖直的框，转不了。 */
export function rotateReason(
  doc: DocumentState,
  ids: readonly string[],
  engine: boolean,
): string | null {
  return engine ? reasons(doc, ids).move : t.transform.needsEngine;
}

/** 翻转、斜切为什么做不了；能做是 null。 */
export function distortReason(
  doc: DocumentState,
  ids: readonly string[],
  engine: boolean,
): string | null {
  if (!engine) return t.transform.needsEngine;
  const { move, distort } = reasons(doc, ids);
  return move ?? distort;
}

/** 宽、高为什么只能一起按比例改（选区里有转过的条码）；能分开改是 null。 */
export function uniformReason(doc: DocumentState, ids: readonly string[]): string | null {
  return reasons(doc, ids).uniform;
}
