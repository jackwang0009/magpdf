import type { PageObject, PageSnapshot } from '../document/types';
import type { DocumentState } from './editorStore';
import { documentRestriction, isFrozenByPage, readOnlyReason } from './pageAccess';

/**
 * 图层面板里隐藏的对象（《交互设计》2.3）。记录（`DocumentState.hidden`）里可能还留着已经撤销掉、删掉了的
 * 编号，这里只算现在还在页面上的：打印对话框里的那行字、保存前的提醒数的都是它们。
 */
function hiddenEntries(doc: DocumentState): { page: PageSnapshot; object: PageObject }[] {
  if (!doc.hidden?.length) return [];
  const hidden = new Set(doc.hidden);
  return doc.snapshot.pages.flatMap((page) =>
    page.objects.filter((object) => hidden.has(object.id)).map((object) => ({ page, object })),
  );
}

/** 现在还在页面上的隐藏对象，按页、层级从下到上。 */
export function hiddenObjects(doc: DocumentState): PageObject[] {
  return hiddenEntries(doc).map((entry) => entry.object);
}

/** 每一页藏着几个对象，按页序号。 */
export function hiddenPerPage(doc: DocumentState): number[] {
  const counts = doc.snapshot.pages.map(() => 0);
  for (const { page } of hiddenEntries(doc)) counts[page.index] = (counts[page.index] ?? 0) + 1;
  return counts;
}

/** 保存之前要不要问：藏着的里面有没有上次选“照常保存”时还没藏着的。 */
export function needsHiddenQuestion(doc: DocumentState): boolean {
  const kept = new Set(doc.hiddenKept ?? []);
  return hiddenEntries(doc).some(({ object }) => !kept.has(object.id));
}

/** 隐藏的对象里删不掉的：为什么、有几个。 */
export interface UndeletableHidden {
  /**
   * `locked` 是锁定的（文件里本来锁着的、这次锁的），`frozen` 是只能添加内容的页上原有的，`readOnly` 是里面有在
   * 连添加都不行的页上的、或者整份文档不许修改
   */
  readonly reason: 'locked' | 'frozen' | 'readOnly';
  readonly count: number;
  /** `readOnly` 时引擎给的原因，或者权限限制那一句 */
  readonly detail?: string;
}

/** 按图层面板里删除的规则看隐藏的对象删不删得掉；全删得掉时是 null。有一个删不掉就都不删。 */
export function undeletableHidden(doc: DocumentState): UndeletableHidden | null {
  const restricted = documentRestriction(doc, 'modify');
  const entries = hiddenEntries(doc);
  if (restricted !== null && entries.length > 0) {
    return { reason: 'readOnly', count: entries.length, detail: restricted };
  }
  const locked = new Set(doc.locked ?? []);
  let lockedCount = 0;
  let frozenCount = 0;
  let detail: string | null = null;
  for (const { page, object } of entries) {
    if (object.locked || locked.has(object.id)) lockedCount++;
    else if (isFrozenByPage(page, object)) {
      frozenCount++;
      detail ??= readOnlyReason(page);
    }
  }
  if (lockedCount > 0) return { reason: 'locked', count: lockedCount };
  if (frozenCount === 0) return null;
  return detail === null
    ? { reason: 'frozen', count: frozenCount }
    : { reason: 'readOnly', count: frozenCount, detail };
}
