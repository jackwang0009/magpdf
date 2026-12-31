import type { PageSnapshot } from '../../document/types';
import { t } from '../../i18n';
import { activeDocument, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { documentRestriction } from '../../store/pageAccess';
import {
  countAndAverage,
  mixedUnitsText,
  sumLine,
  sumOff,
  useSelectionSum,
} from '../useSelectionSum';

/**
 * 字符面板、属性面板里选了几个对象时的合计：当前页上认出两个以上的数时，大字写合计、小字写个数和平均，下面是
 * “复制合计”和一句怎么填进别的数；单位不一样时只写状态栏上的那一句。认出的数不到两个、选中的是编组或批注、正在放
 * 组件时什么也不出。算法、写法和状态栏是同一份（`useSelectionSum`）。
 */
export function SelectionSumCard() {
  const doc = useEditorStore(activeDocument);
  const placing = useEditorStore((state) => state.placing !== null);
  const page = doc?.snapshot.pages[doc.currentPage];
  return doc && page ? <Card doc={doc} page={page} off={sumOff(doc, placing)} /> : null;
}

function Card({
  doc,
  page,
  off,
}: {
  readonly doc: DocumentState;
  readonly page: PageSnapshot;
  readonly off: boolean;
}) {
  const { sum, current, copy } = useSelectionSum(doc, page, off);
  if (!sum) return null;
  // 版本变了、字还没读回来：旧的合计不露出来，地方照样占着，下面的东西不跳
  const className = current ? 'mg-sum-card' : 'mg-sum-card mg-sum-stale';
  if (sum.kind === 'mixedUnits') {
    return (
      <div className={className}>
        <p className="mg-props-hint">{mixedUnitsText(sum)}</p>
      </div>
    );
  }
  return (
    <div className={className}>
      <p className="mg-sum-total">{sumLine(sum)}</p>
      <p className="mg-sum-rest">{countAndAverage(sum)}</p>
      <button type="button" className="mg-props-action" onClick={copy}>
        {t.properties.sumCopy}
      </button>
      {/* 作者不许修改的文档哪儿也填不进去，不说这一句 */}
      {documentRestriction(doc, 'modify') === null ? (
        <p className="mg-props-hint">{t.properties.sumNext}</p>
      ) : null}
    </div>
  );
}
