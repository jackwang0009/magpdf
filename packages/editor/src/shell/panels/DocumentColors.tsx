import { useMemo } from 'react';
import {
  colorKey,
  colorName,
  inkNames,
  isSpot,
  mergeColors,
  tintText,
} from '../../document/colors';
import type { AppColor, UsedColorInfo } from '../../document/colors';
import type { DocumentEditor } from '../../document/documentEditor';
import { format, t } from '../../i18n';
import { PropertySection } from './PropertySection';
import { COLOR_FIRST_PAGES, useDocumentColors } from './useDocumentColors';

/**
 * 文档里的颜色（颜色面板的下半部分）：专色排在前面，一行一个写出名字和浓度；别的排成小色格；用得多的在前。点一下
 * 就用。页数多时先收集前面一部分，下面有“收集其余页”。
 */
export function DocumentColorsSection({
  documentId,
  editor,
  active,
  disabledReason,
  onPick,
}: {
  readonly documentId: string | null;
  readonly editor: DocumentEditor | undefined;
  readonly active: boolean;
  /** 选中的对象改不了颜色、色块要灰着时的原因（悬停写它） */
  readonly disabledReason?: string | undefined;
  readonly onPick: (color: AppColor) => void;
}) {
  const colors = useDocumentColors(documentId, editor, active);
  const pages = colors?.pages;
  const list = useMemo(() => (pages ? mergeColors(pages) : []), [pages]);
  if (!documentId || !colors) {
    return (
      <PropertySection title={t.colors.documentColors}>
        <p className="mg-empty">{documentId ? t.colors.documentUnsupported : t.documents.none}</p>
      </PropertySection>
    );
  }

  const spots = list.filter((used) => isSpot(used.color));
  const others = list.filter((used) => !isSpot(used.color));
  const title = (used: UsedColorInfo) =>
    format(t.colors.swatch, { name: colorName(used.color), n: used.count });
  const swatch = (color: AppColor) => (
    <span className="mg-colors-swatch" style={{ background: color.hex }} aria-hidden />
  );

  return (
    <PropertySection title={t.colors.documentColors}>
      {colors.status === 'scanning' ? (
        <p className="mg-colors-progress" role="status">
          {format(t.colors.scanning, { done: colors.scanned, total: colors.total })}
        </p>
      ) : null}
      {colors.status === 'failed' ? (
        <div className="mg-colors-failed" role="alert">
          <span title={colors.error ?? undefined}>{t.colors.scanFailed}</span>
          <button type="button" className="mg-colors-button" onClick={colors.retry}>
            {t.colors.retry}
          </button>
        </div>
      ) : null}
      {colors.status === 'done' && list.length === 0 ? (
        <p className="mg-empty">{t.colors.documentEmpty}</p>
      ) : null}
      {spots.length > 0 ? (
        <ul className="mg-colors-spots" aria-label={t.colors.spotList}>
          {spots.map((used) => (
            <li key={colorKey(used.color)}>
              <button
                type="button"
                className="mg-colors-spot"
                aria-label={title(used)}
                title={disabledReason ?? title(used)}
                disabled={disabledReason !== undefined}
                onClick={() => onPick(used.color)}
              >
                {swatch(used.color)}
                <span className="mg-colors-spot-name">{inkNames(used.color)}</span>
                <span className="mg-colors-spot-tint">{tintText(used.color)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {others.length > 0 ? (
        <div className="mg-colors-grid" role="group" aria-label={t.colors.gridList}>
          {others.map((used) => (
            <button
              // 按颜色认格子：重新收集后顺序变了，焦点跟着颜色走
              key={colorKey(used.color)}
              type="button"
              className="mg-colors-cell"
              aria-label={title(used)}
              title={disabledReason ?? title(used)}
              disabled={disabledReason !== undefined}
              onClick={() => onPick(used.color)}
            >
              {swatch(used.color)}
            </button>
          ))}
        </div>
      ) : null}
      {colors.partial ? (
        <div className="mg-colors-partial">
          <p className="mg-props-hint">{format(t.colors.partial, { n: COLOR_FIRST_PAGES })}</p>
          <button type="button" className="mg-colors-button" onClick={colors.collectRest}>
            {t.colors.scanRest}
          </button>
        </div>
      ) : null}
    </PropertySection>
  );
}
