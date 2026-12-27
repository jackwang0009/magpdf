/**
 * 偏好设置“常规”那一页（《交互设计》6.8）：单位、启动页开关，界面颜色 5 档（方案 8.3），一个色块一档；界面字号
 * 两档。颜色、字号点了马上整个界面换过来看，点“确定”才存；单位、启动页点“确定”才换。
 */
import { fontSizeNames, themeNames, themes } from '@magpdf/ui';
import type { FontSizeName, ThemeName } from '@magpdf/ui';
import { t } from '../i18n';
import { LENGTH_UNITS } from '../units';
import type { LengthUnit } from '../units';

export function GeneralSettings({
  theme,
  fontSize,
  unit,
  startPage,
  disabled,
  onChange,
  onFontSizeChange,
  onUnitChange,
  onStartPageChange,
}: {
  readonly theme: ThemeName;
  readonly fontSize: FontSizeName;
  readonly unit: LengthUnit;
  readonly startPage: boolean;
  readonly disabled: boolean;
  readonly onChange: (theme: ThemeName) => void;
  readonly onFontSizeChange: (size: FontSizeName) => void;
  readonly onUnitChange: (unit: LengthUnit) => void;
  readonly onStartPageChange: (startPage: boolean) => void;
}) {
  return (
    <>
      <label className="mg-preferences-row">
        <span>{t.preferences.unit}</span>
        <select
          className="mg-preferences-wide"
          value={unit}
          disabled={disabled}
          onChange={(event) => onUnitChange(event.currentTarget.value as LengthUnit)}
        >
          {LENGTH_UNITS.map((name) => (
            <option key={name} value={name}>
              {t.preferences.units[name]}
            </option>
          ))}
        </select>
      </label>
      <label className="mg-preferences-check">
        <input
          type="checkbox"
          checked={startPage}
          disabled={disabled}
          onChange={(event) => onStartPageChange(event.currentTarget.checked)}
        />
        <span>{t.preferences.startPage}</span>
      </label>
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
      <fieldset className="mg-preferences-sizes" disabled={disabled}>
        <legend>{t.preferences.fontSize}</legend>
        {fontSizeNames.map((name) => (
          <label key={name}>
            <input
              type="radio"
              name="mg-font-size"
              value={name}
              checked={fontSize === name}
              onChange={() => onFontSizeChange(name)}
            />
            <span>{t.preferences.fontSizes[name]}</span>
          </label>
        ))}
      </fieldset>
      <p className="mg-preferences-hint">{t.preferences.themeHint}</p>
    </>
  );
}
