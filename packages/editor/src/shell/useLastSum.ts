import { useMemo } from 'react';
import { parseAmount, sumAmounts } from '../document/amounts';
import type { Amount, AmountTotal, SumSource } from '../document/amounts';
import type { PageSnapshot } from '../document/types';
import { useEditorStore } from '../store/editorStore';
import { useEditorHost } from './editorHost';
import { nameKey, pageKey, useTextNames, useTextNamesCurrent } from './textNames';
import type { TextNameOf } from './textNames';

/**
 * 状态栏记下的那几个数（`DocumentState.lastSum`）现在的合计：按它们现在的字现算，改了哪个、撤销了，合计跟着变。
 * 记的那一页不在了、少了一个对象、有一个不是数了、单位变得不一样了，都是没有（null）：不拿剩下的几个凑一个合计。
 * `target`（要填的那个对象）自己就在这几个数里时也是没有。记着加数、那一页的字还没读回来（版本变了的那一小会儿）
 * 时是 undefined：也不出合计，但还说不准有没有。
 */
export function useLastSum(documentId: string, target: string): AmountTotal | null | undefined {
  const doc = useEditorStore((state) => state.documents[documentId]);
  const source = doc?.lastSum;
  // 没记着时哪一页也对不上
  const page = doc?.snapshot.pages.find((each) => pageKey(each) === source?.page);
  const editor = useEditorHost()?.documentEditor(documentId);
  const textOf = useTextNames(doc, page, editor, true);
  const current = useTextNamesCurrent(doc, page, editor, true);
  return useMemo(() => {
    if (!source || !page) return null;
    if (current) return totalOf(source, page, textOf, target);
    // 一个文字对象也没有的页不会去读字，别让它一直算“还没读回来”
    return page.objects.some((object) => object.type === 'text') ? undefined : null;
  }, [source, page, current, textOf, target]);
}

/** `source` 那几个对象现在的字加起来；加不出、或者 `target` 是其中一个时是 null。 */
function totalOf(
  source: SumSource,
  page: PageSnapshot,
  textOf: TextNameOf,
  target: string,
): AmountTotal | null {
  const objects = new Map(page.objects.map((object) => [nameKey(object.id), object]));
  const amounts: Amount[] = [];
  for (const id of source.ids) {
    const object = objects.get(nameKey(id));
    // 把合计填进自己的一个加数没有意义（填完合计又变了）
    if (!object || object.id === target) return null;
    const amount = parseAmount(textOf(object) ?? '');
    if (!amount) return null;
    amounts.push(amount);
  }
  const sum = sumAmounts(amounts);
  return sum?.kind === 'total' ? sum : null;
}
