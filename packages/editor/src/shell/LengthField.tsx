import type { ReactNode } from 'react';
import { useEditorStore } from '../store/editorStore';
import { UNIT_DECIMALS, fromPt, toPt } from '../units';
import { NumberField } from './NumberField';
import type { ScrubPreview } from './NumberField';

export interface LengthFieldProps {
  /** 现在的值（pt），按偏好设置的单位显示；没有值时框是空的 */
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
  readonly onEnter?: () => void;
  readonly onEscape?: () => void;
  /** 写在框前面的名称，在它上面按住左右拖能改值 */
  readonly caption?: ReactNode;
  /** 给了时拖的时候实时改（收的是 pt） */
  readonly preview?: ScrubPreview | undefined;
}

/**
 * 长度的 {@link NumberField}（选项栏、属性面板、自由变换栏的 X、Y、宽、高），收发的都是 pt，框里按偏好设置的单位。
 */
export function LengthField({ value, onCommit, preview, ...rest }: LengthFieldProps) {
  const unit = useEditorStore((s) => s.settings.unit);
  return (
    <NumberField
      {...rest}
      value={value === null ? null : fromPt(value, unit)}
      unit={unit}
      lengthUnit={unit}
      decimals={UNIT_DECIMALS[unit]}
      // 拖名称：1 px 是 1 个单位，毫米是 0.5 mm
      step={unit === 'mm' ? 0.5 : 1}
      preview={
        preview && {
          move: (number) => preview.move(toPt(number, unit)),
          end: preview.end,
          cancel: preview.cancel,
        }
      }
      onCommit={(number) => onCommit(toPt(number, unit))}
    />
  );
}
