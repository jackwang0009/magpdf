import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { evaluate } from '../document/expression';

export interface NumberFieldProps {
  readonly label: string;
  /** 现在的值，按框里的单位；没有值（没选中对象）时框是空的 */
  readonly value: number | null;
  readonly unit: string;
  /** 值怎么写；缺省两位小数 */
  readonly format?: (value: number) => string;
  readonly disabled?: boolean;
  /** 值必须大于 0（宽、高） */
  readonly positive?: boolean;
  /** 悬停时说的话，比如灰着的原因 */
  readonly title?: string | undefined;
  /** 改好的值。回车、离开输入框、按上下方向键时调；没变、写错了不调 */
  readonly onCommit: (value: number) => void;
  /** 写的看不懂、不合要求 */
  readonly onInvalid?: () => void;
  /** 框里没有改过时按回车、Esc（自由变换里是确定、取消） */
  readonly onEnter?: () => void;
  readonly onEscape?: () => void;
}

/** 两位小数；舍到零的极小负数不写成“-0.00”。 */
const twoDecimals = (value: number) => {
  const text = value.toFixed(2);
  return text === '-0.00' ? '0.00' : text;
};

/**
 * 数值输入框（选项栏和属性面板同一个）：可以写算式（`120+10`），回车或离开输入框时生效，Esc 恢复原值；上下方向键
 * 加减 1（按着 Shift 是 10）。没在改的时候显示现在的值。
 */
export function NumberField({
  label,
  value,
  unit,
  format = twoDecimals,
  disabled = false,
  positive = false,
  title,
  onCommit,
  onInvalid,
  onEnter,
  onEscape,
}: NumberFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = value === null ? '' : format(value);

  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    const next = evaluate(draft);
    if (next === null || (positive && next <= 0)) {
      onInvalid?.();
      return;
    }
    // 和显示的差不到半个最小单位算没改
    if (value !== null && Math.abs(next - Number(shown)) < 0.005) return;
    onCommit(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // 输入法选字时的回车、Esc 不算
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      if (draft === null) onEnter?.();
      else commit();
    } else if (event.key === 'Escape') {
      if (draft === null) onEscape?.();
      else setDraft(null);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const from = (draft === null ? null : evaluate(draft)) ?? value;
      if (from === null) return;
      const step = (event.shiftKey ? 10 : 1) * (event.key === 'ArrowUp' ? 1 : -1);
      if (positive && from + step <= 0) return;
      setDraft(null);
      onCommit(from + step);
    }
  };

  return (
    <span className="mg-mm-field" title={title}>
      <input
        className="mg-input"
        aria-label={label}
        value={draft ?? shown}
        disabled={disabled}
        inputMode="decimal"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
      <span className="mg-field-unit">{unit}</span>
    </span>
  );
}
