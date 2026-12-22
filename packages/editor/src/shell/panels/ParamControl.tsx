/**
 * 按参数定义画一个控件：下拉框、勾选框、多行文字框、文字框、日期框，还有预设下拉。属性面板的组件参数区
 * （`ComponentParamsForm`）和“填写”页（`FillPanel`）用同一套。数值、颜色、字体参数只有属性面板有，不在这里。
 */
import type { ParamDef } from '@magpdf/protocol';
import type { HTMLAttributes } from 'react';
import { t } from '../../i18n';

/** 直接交给控件的属性：焦点事件、`aria-*`、`data-*`。 */
export type ControlAttributes = HTMLAttributes<HTMLElement> & {
  readonly [key: `data-${string}`]: string | undefined;
};

export function ParamControl({
  param,
  id,
  value,
  bad = '',
  disabled = false,
  readOnly = false,
  rows,
  attributes,
  onChange,
}: {
  readonly param: ParamDef;
  readonly id: string;
  readonly value: string;
  /** 标红时是 ` mg-bad` */
  readonly bad?: string;
  readonly disabled?: boolean;
  /** 文字框、日期框只读（还能聚焦、能选中复制）；下拉框、勾选框没有只读，当禁用 */
  readonly readOnly?: boolean;
  /** 多行文字框的行数 */
  readonly rows?: number;
  readonly attributes?: ControlAttributes;
  /** `immediate`：下拉框、勾选框选了就生效 */
  readonly onChange: (value: string, immediate: boolean) => void;
}) {
  const common = { ...attributes, id, title: param.help };
  switch (param.type) {
    case 'enum':
      return (
        <select
          {...common}
          className={`mg-input${bad}`}
          value={value}
          disabled={disabled || readOnly}
          onChange={(event) => onChange(event.target.value, true)}
        >
          {(param.options ?? []).map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      );
    case 'bool':
      return (
        <input
          {...common}
          type="checkbox"
          className={bad.trim()}
          checked={value === 'true'}
          disabled={disabled || readOnly}
          onChange={(event) => onChange(String(event.target.checked), true)}
        />
      );
    case 'text':
      return (
        <textarea
          {...common}
          className={`mg-input mg-component-content${bad}`}
          value={value}
          rows={rows}
          spellCheck={false}
          disabled={disabled}
          readOnly={readOnly}
          onChange={(event) => onChange(event.target.value, false)}
        />
      );
    default:
      return (
        <input
          {...common}
          className={`mg-input${param.charset === 'ascii' ? ' mg-mono' : ''}${bad}`}
          type={param.type === 'date' ? 'date' : 'text'}
          min={param.type === 'date' ? '0001-01-01' : undefined}
          max={param.type === 'date' ? '9999-12-31' : undefined}
          value={value}
          spellCheck={false}
          disabled={disabled}
          readOnly={readOnly}
          onChange={(event) => onChange(event.target.value, false)}
        />
      );
  }
}

/** 常用值下拉（格式、前缀文字这类参数有）：选了就换上并生效；现在的值不在里面时显示“自定义”。 */
export function ParamPresets({
  param,
  id,
  value,
  disabled,
  tabIndex,
  onChoose,
}: {
  readonly param: ParamDef;
  readonly id: string;
  readonly value: string | undefined;
  readonly disabled: boolean;
  readonly tabIndex?: number;
  readonly onChoose: (value: string) => void;
}) {
  const presets = param.presets ?? [];
  return (
    <select
      id={id}
      className="mg-input"
      value={presets.find((preset) => preset.value === value)?.value ?? ''}
      disabled={disabled}
      tabIndex={tabIndex}
      onChange={(event) => {
        if (event.target.value) onChoose(event.target.value);
      }}
    >
      <option value="" disabled>
        {t.properties.custom}
      </option>
      {presets.map((preset) => (
        <option key={preset.value} value={preset.value}>
          {preset.label}
        </option>
      ))}
    </select>
  );
}
