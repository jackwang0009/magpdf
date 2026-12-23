import type { KeyboardEvent } from 'react';
import { mmToPt, ptToMm } from '../geometry';
import { NumberField } from './NumberField';

export interface MmFieldProps {
  /** 现在的值（pt），显示成 mm、两位小数；没有值时框是空的 */
  readonly value: number | null;
  readonly label: string;
  readonly disabled?: boolean;
  /** 值必须大于 0（宽、高） */
  readonly positive?: boolean;
  /** 悬停时说的话，比如灰着的原因 */
  readonly title?: string | undefined;
  /** 改好的值（pt）。回车或离开输入框时调；没变、写错了不调 */
  readonly onCommit: (pt: number) => void;
  readonly onInvalid?: () => void;
}

/** 以 mm 为单位的 {@link NumberField}（选项栏和属性面板的 X、Y、宽、高），收发的都是 pt。 */
export function MmField({ value, onCommit, ...rest }: MmFieldProps) {
  return (
    <NumberField
      {...rest}
      value={value === null ? null : ptToMm(value)}
      unit="mm"
      onCommit={(mm) => onCommit(mmToPt(mm))}
    />
  );
}

/**
 * 带 mm 单位的输入框本身，写的字由调用方管着。裁剪图片的四格直接用它：每打一个字框就跟着动，打的字原样
 * 留着（《交互设计》6.14）。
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
