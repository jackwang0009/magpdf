import { VerticalSeparator } from '@magpdf/ui';
import { colorName, usableColor } from '../document/colors';
import { t } from '../i18n';
import { useEditorStore } from '../store/editorStore';
import { StyleToggle } from './panels/StyleFields';

/**
 * 吸管的选项栏：吸到的颜色用到填充还是描边（和颜色面板的两个色块是同一个开关），上次吸到的颜色，一句怎么用。
 */
export function EyedropperOptions() {
  const role = useEditorStore((s) => s.paintRole);
  const setRole = useEditorStore((s) => s.setPaintRole);
  const last = useEditorStore((s) => s.lastPicked);
  const documentId = useEditorStore((s) => s.activeDocumentId);
  // 别的文档里吸的专色，在这份文档里只当看到的颜色
  const picked = last ? usableColor(last, documentId) : null;
  return (
    <>
      <span className="mg-option-field" role="group" aria-label={t.colors.roleLabel}>
        <span>{t.colors.applyTo}</span>
        {(['fill', 'stroke'] as const).map((side) => (
          <StyleToggle
            key={side}
            label={t.properties[side]}
            pressed={role === side}
            className="mg-role-button"
            onToggle={() => setRole(side)}
          >
            {t.properties[side]}
          </StyleToggle>
        ))}
      </span>
      <VerticalSeparator />
      <span className="mg-option-field">
        <span>{t.colors.lastPicked}</span>
        {picked ? (
          <>
            <span className="mg-colors-swatch" style={{ background: picked.hex }} aria-hidden />
            <span className="mg-picked-name">{colorName(picked)}</span>
          </>
        ) : (
          <span className="mg-picked-name">{t.colors.notPicked}</span>
        )}
      </span>
      <span className="mg-hint">{t.colors.eyedropperHint}</span>
    </>
  );
}
