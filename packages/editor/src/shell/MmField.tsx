import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { mmToPt, ptToMm } from '../geometry';

export interface MmFieldProps {
  /** 现在的值（pt），显示成 mm、两位小数 */
  readonly value: number;
  readonly label: string;
  readonly disabled?: boolean;
  /** 值必须大于 0（宽、高） */
  readonly positive?: boolean;
  /** 改好的值（pt）。回车或离开输入框时调；没变、写错了不调 */
  readonly onCommit: (pt: number) => void;
}

/**
 * 以 mm 为单位的数值输入框（属性面板的 X、Y、宽、高）。回车或离开输入框时生效，Esc 恢复原值；
 * 写的不是数（或者要求大于 0 而不是）就恢复原值。外面的值变了（引擎改完、撤销）输入框跟着换：
 * 调用方用 `key` 带上值。
 */
export function MmField({
  value,
  label,
  disabled = false,
  positive = false,
  onCommit,
}: MmFieldProps) {
  const shown = ptToMm(value).toFixed(2);
  const [draft, setDraft] = useState(shown);
  const commit = () => {
    const mm = Number(draft);
    if (draft.trim() === '' || !Number.isFinite(mm) || (positive && mm <= 0)) {
      setDraft(shown);
      return;
    }
    // 显示的是两位小数：差不到半个最小单位算没改
    if (Math.abs(mm - Number(shown)) < 0.005) return;
    onCommit(mmToPt(mm));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') commit();
    if (event.key === 'Escape') setDraft(shown);
  };
  return (
    <MmInput
      label={label}
      text={draft}
      disabled={disabled}
      onText={setDraft}
      onBlur={commit}
      onKeyDown={onKeyDown}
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
