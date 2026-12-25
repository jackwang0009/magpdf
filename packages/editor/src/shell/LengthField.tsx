import { useEditorStore } from '../store/editorStore';
import { UNIT_DECIMALS, fromPt, toPt } from '../units';
import { NumberField } from './NumberField';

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
}

/**
 * 长度的 {@link NumberField}（选项栏、属性面板、自由变换栏的 X、Y、宽、高），收发的都是 pt，框里按偏好设置的单位。
 */
export function LengthField({ value, onCommit, ...rest }: LengthFieldProps) {
  const unit = useEditorStore((s) => s.settings.unit);
  return (
    <NumberField
      {...rest}
      value={value === null ? null : fromPt(value, unit)}
      unit={unit}
      lengthUnit={unit}
      decimals={UNIT_DECIMALS[unit]}
      onCommit={(number) => onCommit(toPt(number, unit))}
    />
  );
}
