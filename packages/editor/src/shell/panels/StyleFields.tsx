import { Icon } from '@magpdf/ui';
import { useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { normalizeHex } from '../../document/componentParams';
import { t } from '../../i18n';
import { keepsTextEditProps } from '../keepsTextEdit';

/*
 * 字符面板、段落面板、形状工具的选项栏、路径外观用的几个小控件：数值框、颜色框（可带“无”）、开关按钮。
 * 改已有文字的时候，回车或者离开输入框才生效；改新建文字的样式（`live`）写的数在范围里就立刻生效。
 * `keepsTextEdit` 为真时，控件在新建文字的编辑框开着时也能用，不会让编辑框交掉写了一半的字。
 */

/** 写的文字是不是一个数；不是（包括空的）是 NaN。 */
function parseNumber(text: string): number {
  return text.trim() === '' ? Number.NaN : Number(text);
}

/** 输入框里显示的数：去掉浮点误差（1.2 + 0.1 不要显示成 1.2999999999999998）。 */
function numberText(value: number): string {
  return String(Number(value.toFixed(4)));
}

export interface StyleNumberFieldProps {
  /** 无障碍名称，也是标红时的上下文 */
  readonly label: string;
  /** 现在的值；还没有值（原有文字的行距）时是 null，框是空的 */
  readonly value: number | null;
  readonly min: number;
  readonly max: number;
  /** 上下键一次走多少 */
  readonly step: number;
  /** 输入框后面的单位 */
  readonly unit?: string;
  readonly disabled?: boolean;
  /** 灰着的原因（悬停和读屏） */
  readonly disabledReason?: string | undefined;
  /** 写的数在范围里就立刻生效（新建文字的样式）；否则回车或离开输入框时才生效 */
  readonly live?: boolean;
  readonly keepsTextEdit?: boolean;
  /** 这个数能不能收：能收返回 null，不能收返回原因（NaN 是写的不是数） */
  readonly validate: (value: number) => string | null;
  readonly onCommit: (value: number) => void;
  /** 回车、Esc 之后（新建文字时把焦点还给编辑框） */
  readonly onFinish?: () => void;
}

/**
 * 带单位的数值框。写得不对的框标红、下面写原因，不收；Esc 放弃正在写的。上下键加减一步，立刻生效。
 */
export function StyleNumberField({
  label,
  value,
  min,
  max,
  step,
  unit,
  disabled = false,
  disabledReason,
  live = false,
  keepsTextEdit = false,
  validate,
  onCommit,
  onFinish,
}: StyleNumberFieldProps) {
  /** 正在输入的文字；null 表示没在输入，显示 `value` */
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (value === null ? '' : numberText(value));
  const error = draft === null ? null : validate(parseNumber(draft));

  const commit = () => {
    if (draft === null) return;
    const number = parseNumber(draft);
    // 写得不对：标红留着，用户接着改，或者 Esc 放弃
    if (validate(number) !== null) return;
    setDraft(null);
    if (number !== value) onCommit(number);
  };
  const stepBy = (direction: 1 | -1) => {
    const typed = parseNumber(shown);
    const base = Number.isFinite(typed) ? typed : (value ?? min);
    const next = Math.min(max, Math.max(min, Number((base + direction * step).toFixed(4))));
    setDraft(null);
    if (next !== value) onCommit(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // 输入法选字时的回车、Esc 是输入法的
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
      if (live) onFinish?.();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setDraft(null);
      if (live) onFinish?.();
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      stepBy(event.key === 'ArrowUp' ? 1 : -1);
    }
  };

  return (
    <div className="mg-style-field" {...keepsTextEditProps(keepsTextEdit)}>
      <span className="mg-props-number">
        <input
          className={`mg-input${error ? ' mg-bad' : ''}`}
          aria-label={label}
          aria-invalid={error ? true : undefined}
          title={error ?? (disabled ? disabledReason : undefined)}
          value={shown}
          inputMode="decimal"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text);
            const number = parseNumber(text);
            if (live && validate(number) === null && number !== value) onCommit(number);
          }}
          // 新建文字的样式：写的数早就生效了，离开时只是丢掉没写完的；改已有文字的，离开时才生效
          onBlur={() => (live ? setDraft(null) : commit())}
          onKeyDown={onKeyDown}
        />
        {unit ? <span className="mg-field-unit">{unit}</span> : null}
      </span>
      {error ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {error}
        </p>
      ) : null}
    </div>
  );
}

export interface ColorInputProps {
  readonly label: string;
  readonly id?: string;
  /** `#rrggbb`；读不到（没有填充色）时是空字符串 */
  readonly value: string;
  readonly disabled?: boolean;
  /** 灰着的原因（悬停和读屏） */
  readonly disabledReason?: string | undefined;
  readonly keepsTextEdit?: boolean;
  readonly onCommit: (color: string) => void;
  readonly onFinish?: () => void;
}

/** 色块加 `#RRGGBB` 输入框（和属性面板里填充色那一行一样）：回车或离开输入框生效，写得不对的标红不收，Esc 放弃。 */
export function ColorInput({
  label,
  id,
  value,
  disabled = false,
  disabledReason,
  keepsTextEdit = false,
  onCommit,
  onFinish,
}: ColorInputProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? value;
  const typed = normalizeHex(shown);
  const bad = draft !== null && typed === null;

  const commit = () => {
    if (draft === null || typed === null) return;
    setDraft(null);
    if (typed !== normalizeHex(value)) onCommit(typed);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
      onFinish?.();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setDraft(null);
      onFinish?.();
    }
  };

  return (
    <div className="mg-style-field" {...keepsTextEditProps(keepsTextEdit)}>
      <span className="mg-color-field">
        <span
          className="mg-color-swatch"
          style={{ background: typed ?? normalizeHex(value) ?? 'transparent' }}
          aria-hidden
        />
        <input
          id={id}
          className={`mg-input mg-mono${bad ? ' mg-bad' : ''}`}
          aria-label={label}
          aria-invalid={bad ? true : undefined}
          title={bad ? t.properties.colorInvalid : disabled ? disabledReason : undefined}
          value={shown}
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
        />
      </span>
      {bad ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {t.properties.colorInvalid}
        </p>
      ) : null}
    </div>
  );
}

export interface PaintFieldProps {
  /** “填充”“描边” */
  readonly label: string;
  /** “无填充”“无描边” */
  readonly noneLabel: string;
  readonly id?: string;
  /** `#rrggbb`；“无”或者几个对象不一样时是空字符串 */
  readonly value: string;
  /** “无”按下着 */
  readonly none: boolean;
  /** 再去掉这一样，填充、描边就都没了 */
  readonly noneDisabled: boolean;
  readonly disabled?: boolean;
  readonly disabledReason?: string | undefined;
  /** 填了一个颜色（取消“无”时给的也走这里） */
  readonly onColor: (color: string) => void;
  /** 按下“无”；不给时没有“无”按钮 */
  readonly onNone?: () => void;
  /** 再按一下“无”：换回颜色 */
  readonly onRestore?: () => void;
}

/** 填充、描边一行：颜色框加“无”按钮。 */
export function PaintField({
  label,
  noneLabel,
  id,
  value,
  none,
  noneDisabled,
  disabled = false,
  disabledReason,
  onColor,
  onNone,
  onRestore,
}: PaintFieldProps) {
  const reason = disabled ? disabledReason : !none && noneDisabled ? t.shapes.needPaint : undefined;
  return (
    <div className="mg-paint">
      <ColorInput
        label={label}
        {...(id ? { id } : {})}
        value={value}
        disabled={disabled}
        disabledReason={disabledReason}
        onCommit={onColor}
      />
      {onNone ? (
        <StyleToggle
          label={noneLabel}
          pressed={none}
          disabled={disabled || (!none && noneDisabled)}
          {...(reason ? { title: reason } : {})}
          onToggle={none ? (onRestore ?? onNone) : onNone}
        >
          {t.shapes.none}
        </StyleToggle>
      ) : null}
    </div>
  );
}

export interface StyleToggleProps {
  readonly label: string;
  readonly pressed: boolean;
  readonly disabled?: boolean;
  /** 悬停时的说明，缺省是 `label` */
  readonly title?: string;
  readonly keepsTextEdit?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
  readonly onToggle: () => void;
}

/** 开关按钮（粗体、斜体、对齐）：按下去是开着。置灰时说明原因放在 `title` 里。 */
export function StyleToggle({
  label,
  pressed,
  disabled = false,
  title,
  keepsTextEdit = false,
  className,
  children,
  onToggle,
}: StyleToggleProps) {
  return (
    <button
      type="button"
      className={className ? `mg-style-button ${className}` : 'mg-style-button'}
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      disabled={disabled}
      onClick={onToggle}
      {...keepsTextEditProps(keepsTextEdit)}
    >
      {children}
    </button>
  );
}
