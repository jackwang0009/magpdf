/**
 * 偏好设置“常规”那一页（《交互设计》6.8）：界面灰度 4 档（方案 8.3），一个色块一档。点了马上整个界面换过来看，
 * 点“确定”才存。
 */
import { themeNames, themes } from '@magpdf/ui';
import type { ThemeName } from '@magpdf/ui';
import { t } from '../i18n';

export function GeneralSettings({
  theme,
  disabled,
  onChange,
}: {
  readonly theme: ThemeName;
  readonly disabled: boolean;
  readonly onChange: (theme: ThemeName) => void;
}) {
  return (
    <>
      <fieldset className="mg-preferences-themes" disabled={disabled}>
        <legend>{t.preferences.theme}</legend>
        {themeNames.map((name) => (
          <label key={name}>
            <input
              type="radio"
              name="mg-theme"
              value={name}
              checked={theme === name}
              onChange={() => onChange(name)}
            />
            <span
              className="mg-preferences-swatch"
              style={{ background: themes[name].panel }}
              aria-hidden
            />
            <span>{t.preferences.themes[name]}</span>
          </label>
        ))}
      </fieldset>
      <p className="mg-preferences-hint">{t.preferences.themeHint}</p>
    </>
  );
}
