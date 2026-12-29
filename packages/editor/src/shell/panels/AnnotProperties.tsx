/**
 * 选中批注、表单域时属性面板、信息面板说的话（《交互设计》2.8、5.3）：是什么、内容开头、在哪儿多大、能做什么。
 * 只有字，没有灰着的输入框。
 */
import { Icon } from '@magpdf/ui';
import { Fragment } from 'react';
import { annotKindName } from '../../document/annots';
import type { PageAnnot } from '../../document/annots';
import { unionRects } from '../../geometry';
import { format, t } from '../../i18n';
import { annotMoveBlocked } from '../../store/annots';
import type { SelectedAnnots } from '../../store/annots';
import { useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { lengthNumber } from '../../units';
import type { LengthUnit } from '../../units';
import { PanelFrame } from './PanelFrame';
import { PropertySection } from './PropertySection';
import { annotIcon } from './objectTypeIcons';

/** 位置和大小：几个时按合起来的外框。 */
export function annotBoxRows(
  annots: readonly PageAnnot[],
  unit: LengthUnit,
): readonly (readonly [string, string])[] {
  const box = unionRects(annots.map((annot) => annot.bbox));
  if (!box) return [];
  return [
    [t.options.x, lengthNumber(box.x, unit)],
    [t.options.y, lengthNumber(box.y, unit)],
    [t.options.w, lengthNumber(box.width, unit)],
    [t.options.h, lengthNumber(box.height, unit)],
  ];
}

/** 选中的全是表单域时叫“表单域”，里面有批注的叫“批注”。 */
function category(annots: readonly PageAnnot[]): string {
  return annots.every((annot) => annot.kind === 'widget')
    ? t.annots.kinds.widget
    : t.annots.category;
}

/** 内容开头那一行；表单域写的是名字。 */
function contentLine(annot: PageAnnot, text: string): string {
  return annot.kind === 'widget'
    ? format(t.annots.fieldName, { name: text })
    : format(t.annots.content, { text });
}

export function AnnotProperties({
  doc,
  selected,
}: {
  readonly doc: DocumentState;
  readonly selected: SelectedAnnots;
}) {
  const unit = useEditorStore((s) => s.settings.unit);
  const [first] = selected.annots;
  if (!first) return null;
  const single = selected.annots.length === 1;
  const name = single
    ? annotKindName(first)
    : format(t.annots.count, { n: selected.annots.length });
  // 挪不了、删不掉的原因：签过名的签名域、XFA 表单、只能看的页、作者不许修改
  const blocked = annotMoveBlocked(doc, selected);
  return (
    <PanelFrame className="mg-properties-panel">
      <div className="mg-props-head">
        <span className="mg-props-object-icon">
          <Icon name={annotIcon(first)} size={16} />
        </span>
        <div className="mg-props-identity">
          <h2 className="mg-props-name" title={name}>
            {name}
          </h2>
          <p className="mg-props-meta">
            {format(t.annots.meta, { category: category(selected.annots), n: selected.page + 1 })}
          </p>
        </div>
      </div>
      {blocked !== null ? (
        <p className="mg-props-readonly">
          <Icon name="lock" size={12} /> {blocked}
        </p>
      ) : null}
      {single && first.text !== undefined ? (
        <p className="mg-annot-text">{contentLine(first, first.text)}</p>
      ) : null}
      <PropertySection title={format(t.annots.positionSize, { unit })}>
        <dl className="mg-info-grid">
          {annotBoxRows(selected.annots, unit).map(([label, value]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </Fragment>
          ))}
        </dl>
      </PropertySection>
      <p className="mg-props-hint">{t.annots.hint}</p>
    </PanelFrame>
  );
}
