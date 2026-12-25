import type { KeyboardEvent } from 'react';

/**
 * 带 mm 单位的输入框本身，写的字由调用方管着。裁剪图片的四格直接用它：每打一个字框就跟着动，打的字原样
 * 留着（《交互设计》6.14）。裁剪图片照旧按 mm，不跟偏好设置的单位。
 */
export function MmInput({
  label,
  text,
  disabled = false,
  invalid = false,
  onText,
  onBlur,
  onKeyDown,
}: {
  readonly label: string;
  readonly text: string;
  readonly disabled?: boolean;
  /** 写的数不行：标红 */
  readonly invalid?: boolean;
  readonly onText: (text: string) => void;
  readonly onBlur?: () => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <span className="mg-mm-field">
      <input
        className={invalid ? 'mg-input mg-bad' : 'mg-input'}
        aria-label={label}
        aria-invalid={invalid || undefined}
        value={text}
        disabled={disabled}
        inputMode="decimal"
        onChange={(event) => onText(event.target.value)}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />
      <span className="mg-field-unit">mm</span>
    </span>
  );
}
