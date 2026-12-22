import { useEffect, useRef, useState } from 'react';
import {
  channelValues,
  channelsOf,
  colorFromValues,
  editableNamed,
  modeOf,
  namedSpaceName,
} from '../../document/colors';
import type { AppColor, Channel, ColorMode } from '../../document/colors';
import { format, t } from '../../i18n';
import { ColorInput, StyleNumberField } from './StyleFields';

export interface ColorValuesProps {
  /** 换了选区、换了填充/描边：改到一半的东西、选的模式不带过去 */
  readonly scope: string;
  /** 现在的颜色（几种颜色但都在一个色彩空间里时是第一个的；说不上来时是 null） */
  readonly color: AppColor | null;
  /** 几种颜色，或者没有颜色：数值框空着，改一个时空着的按 0（专色、ICC 的几个分量按第一个的） */
  readonly blank: boolean;
  /** 拖滑块的中途：色块跟着显示；松手以后是 null */
  readonly onPreview: (color: AppColor | null) => void;
  readonly onCommit: (color: AppColor) => void;
}

/**
 * 颜色的数值：按 RGB、CMYK、灰度（现在是专色、ICC 时还能按它自己的）改。换模式只换数值框的写法，改数值才改对象。
 * 滑块松手、数值框回车或离开时发一次（拖一下是一步撤销）。
 */
export function ColorValues({ scope, color, blank, onPreview, onCommit }: ColorValuesProps) {
  const [choice, setChoice] = useState<{ readonly scope: string; readonly mode: ColorMode } | null>(
    null,
  );
  const [draft, setDraft] = useState<{
    readonly scope: string;
    readonly values: readonly number[];
  } | null>(null);
  const colorMode = modeOf(color);
  // 现在不是文件里的色彩空间时，选过的“按它自己的”作废
  const mode: ColorMode =
    choice?.scope === scope && (choice.mode !== 'named' || colorMode === 'named')
      ? choice.mode
      : colorMode;
  const channels = channelsOf(mode, color);
  const current =
    color && (!blank || mode === 'named') ? channelValues(mode, color) : channels.map(() => 0);
  const dragged = draft?.scope === `${scope}|${mode}` ? draft.values : null;
  const wholeOnly = mode === 'named' && !editableNamed(color?.original?.named);

  const build = (index: number, value: number) => {
    const values = [...(dragged ?? current)];
    values[index] = value;
    return { values, color: colorFromValues(mode, values, color) };
  };
  const drag = (index: number, value: number) => {
    const next = build(index, value);
    setDraft({ scope: `${scope}|${mode}`, values: next.values });
    onPreview(next.color);
  };
  const commit = (index: number, value: number) => {
    const next = build(index, value);
    setDraft(null);
    onPreview(null);
    if (next.color) onCommit(next.color);
  };

  return (
    <div className="mg-colors-values">
      <label className="mg-colors-mode">
        <span className="mg-props-label">{t.colors.modeLabel}</span>
        <select
          className="mg-input"
          value={mode}
          onChange={(event) => {
            setDraft(null);
            onPreview(null);
            setChoice({ scope, mode: event.target.value as ColorMode });
          }}
        >
          {(['rgb', 'cmyk', 'gray'] as const).map((value) => (
            <option key={value} value={value}>
              {t.colors.modes[value]}
            </option>
          ))}
          {colorMode === 'named' && color ? (
            <option value="named">{namedSpaceName(color)}</option>
          ) : null}
        </select>
      </label>
      {wholeOnly && color ? (
        <p className="mg-props-hint">
          {format(t.colors.wholeOnly, { name: namedSpaceName(color) })}
        </p>
      ) : (
        channels.map((channel, i) => (
          <ChannelRow
            key={`${scope}|${mode}|${i}`}
            channel={channel}
            unit={mode === 'rgb' ? undefined : '%'}
            value={dragged ? (dragged[i] ?? null) : blank ? null : (current[i] ?? null)}
            onDrag={(value) => drag(i, value)}
            onCommit={(value) => commit(i, value)}
          />
        ))
      )}
      {mode === 'rgb' ? (
        <div className="mg-colors-hex">
          <span className="mg-props-label">{t.colors.hex}</span>
          <ColorInput
            key={scope}
            label={t.colors.hex}
            value={blank || !color ? '' : color.hex}
            onCommit={(hex) => onCommit({ hex })}
          />
        </div>
      ) : null}
    </div>
  );
}

/** 拖滑块时这些键是滑块自己的，不能让外壳当成挪对象、切换面板 */
const SLIDER_KEYS = [
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Tab',
  ' ',
];

function ChannelRow({
  channel,
  unit,
  value,
  onDrag,
  onCommit,
}: {
  readonly channel: Channel;
  readonly unit: string | undefined;
  readonly value: number | null;
  readonly onDrag: (value: number) => void;
  readonly onCommit: (value: number) => void;
}) {
  const slider = useRef<HTMLInputElement>(null);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  // React 的 onChange 在拖动中每一下都触发；松手只有浏览器自己的 change 事件
  useEffect(() => {
    const input = slider.current;
    if (!input) return undefined;
    const release = () => commitRef.current(Number(input.value));
    input.addEventListener('change', release);
    return () => input.removeEventListener('change', release);
  }, []);

  return (
    <div className="mg-colors-channel">
      <span className="mg-props-label" title={channel.label}>
        {channel.label}
      </span>
      <input
        ref={slider}
        type="range"
        aria-label={channel.label}
        min={0}
        max={channel.max}
        step={1}
        value={value ?? 0}
        onChange={(event) => onDrag(Number(event.target.value))}
        onKeyDown={(event) => {
          if (SLIDER_KEYS.includes(event.key)) event.stopPropagation();
        }}
      />
      <StyleNumberField
        label={channel.label}
        value={value}
        min={0}
        max={channel.max}
        step={1}
        {...(unit ? { unit } : {})}
        validate={(typed) =>
          Number.isFinite(typed) && typed >= 0 && typed <= channel.max
            ? null
            : format(t.colors.channelRange, { label: channel.label, max: channel.max })
        }
        onCommit={onCommit}
      />
    </div>
  );
}
