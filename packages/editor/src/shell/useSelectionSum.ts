/**
 * 当前页上选中的几个数加起来：状态栏上的合计和两个面板里多选时的那一块（`panels/SelectionSumCard`）用同一份算法、
 * 同样的写法。记下是哪几个数（`setLastSum`）只在状态栏里做（状态栏一直在，面板可能关着）。
 */
import { useCallback, useMemo } from 'react';
import { parseAmount, sumAmounts, writeSum } from '../document/amounts';
import type { AmountSum, AmountTotal, MixedUnits } from '../document/amounts';
import { selectedGroup } from '../document/groups';
import type { PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { selectedAnnots } from '../store/annots';
import type { DocumentState } from '../store/editorStore';
import { copyDocumentText } from './copyText';
import { useEditorHost } from './editorHost';
import { useTextNames, useTextNamesCurrent } from './textNames';

/** 单位不一样时最多列几个 */
const MAX_LISTED_UNITS = 3;

/** 选中的是编组、批注，或者正在放组件时不求和。 */
export function sumOff(doc: DocumentState, placing: boolean): boolean {
  return (
    placing ||
    selectedAnnots(doc) !== null ||
    selectedGroup(doc.snapshot.pages, doc.selection)?.page === doc.currentPage
  );
}

export interface SelectionSumState {
  /** 认出的数不到两个时是 null */
  readonly sum: AmountSum | null;
  /** 手上的字是不是按现在的版本读的；不是时别露出 `sum`（那是旧的字加出来的） */
  readonly current: boolean;
  /** 认成数的那几个对象 */
  readonly ids: readonly string[];
  /** 把合计写进剪贴板（成功、失败写在状态栏上）；没有合计时什么也不做 */
  readonly copy: () => void;
}

/**
 * `page` 上选中的文字对象里写着数的那几个的合计。只算页面上原有的文字，不是数的（标题、编码、图片）不算。
 * `off` 见 {@link sumOff}。
 */
export function useSelectionSum(
  doc: DocumentState,
  page: PageSnapshot,
  off: boolean,
): SelectionSumState {
  const host = useEditorHost();
  const documentId = doc.snapshot.id;
  const editor = host?.documentEditor(documentId);
  const texts = useMemo(() => {
    const wanted = new Set(doc.selection);
    return page.objects.filter((object) => object.type === 'text' && wanted.has(object.id));
  }, [page, doc.selection]);
  // 只选了一个文字对象的时候不问引擎
  const active = !off && texts.length >= 2;
  const textOf = useTextNames(doc, page, editor, active);
  const current = useTextNamesCurrent(doc, page, editor, active);
  const found = useMemo(() => {
    if (!active) return [];
    return texts.flatMap((object) => {
      const amount = parseAmount(textOf(object) ?? '');
      return amount ? [{ id: object.id, amount }] : [];
    });
  }, [active, texts, textOf]);
  const sum = useMemo(() => sumAmounts(found.map(({ amount }) => amount)), [found]);
  const ids = useMemo(() => found.map(({ id }) => id), [found]);
  const copy = useCallback(() => {
    if (sum?.kind !== 'total') return;
    const text = writeSum(sum, sum.total);
    copyDocumentText(
      documentId,
      text,
      { objects: ids },
      { done: format(t.status.sumCopied, { sum: text }), failed: t.status.sumCopyFailed },
    );
  }, [sum, ids, documentId]);
  return { sum, current, ids, copy };
}

/** “合计 8,704.36” */
export function sumLine(sum: AmountTotal): string {
  return format(t.status.sum, { sum: writeSum(sum, sum.total) });
}

/** “3 个数 · 平均 2,901.45” */
export function countAndAverage(sum: AmountTotal): string {
  return [
    format(t.status.sumCount, { n: sum.count }),
    format(t.status.sumAverage, { avg: writeSum(sum, sum.average) }),
  ].join(' · ');
}

/** 单位不一样时的那一句：写出有哪几种（最多三种，没有单位的写“无单位”）。 */
export function mixedUnitsText(sum: MixedUnits): string {
  const listed = sum.units
    .slice(0, MAX_LISTED_UNITS)
    .map((unit) => unit || t.status.noUnit)
    .join('、');
  const units =
    sum.units.length > MAX_LISTED_UNITS ? format(t.status.moreUnits, { units: listed }) : listed;
  return format(t.status.sumMixedUnits, { units });
}
