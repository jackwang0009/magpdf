import { Icon } from '@magpdf/ui';
import type { IconName } from '@magpdf/ui';
import { useContext } from 'react';
import type { ReactNode } from 'react';
import { checkComponent } from '../../document/components';
import {
  TEXT_INDENT_MAX,
  TEXT_INDENT_STEP_MM,
  TEXT_LINE_HEIGHT_MAX,
  TEXT_LINE_HEIGHT_MIN,
  TEXT_LINE_HEIGHT_STEP,
} from '../../document/textStyle';
import type { TextAlign } from '../../document/textStyle';
import { mmToPt, ptToMm } from '../../geometry';
import { format, t } from '../../i18n';
import { useEditorStore } from '../../store/editorStore';
import { keepsTextEditProps } from '../keepsTextEdit';
import { ShellContext } from '../shellContext';
import { FrozenLine } from './FrozenLine';
import { PanelFrame } from './PanelFrame';
import { StyleNumberField, StyleToggle } from './StyleFields';
import { useTextTarget } from './textTarget';
import { useComponentStyle } from './useComponentStyle';
import type { ComponentTarget } from './useComponentStyle';

/**
 * 段落面板（方案 8.5）：选中一个“文本”组件时改它的对齐、行距和首行缩进；文字工具开着、什么也没选时，改的是
 * 新建文字用的。原有文字的这几项暂时不能改。首行缩进界面上是 mm，参数里是 pt。
 */
export function ParagraphPanel() {
  const target = useTextTarget();
  switch (target.kind) {
    case 'component':
      return (
        <ComponentParagraph key={`${target.documentId}:${target.object.id}`} target={target} />
      );
    case 'text':
      return <TextObjectParagraph />;
    case 'newText':
      return <NewTextParagraph />;
    case 'multiple':
      return <Hint>{t.paragraph.multiple}</Hint>;
    case 'none':
      return <Hint>{t.paragraph.hint}</Hint>;
  }
}

function Hint({ children }: { readonly children: ReactNode }) {
  return (
    <PanelFrame className="mg-paragraph-panel">
      <p className="mg-empty">{children}</p>
    </PanelFrame>
  );
}

interface FrameProps {
  readonly caption: string;
  readonly children: ReactNode;
}

function Frame({ caption, children }: FrameProps) {
  return (
    <PanelFrame className="mg-paragraph-panel">
      <p className="mg-panel-caption">{caption}</p>
      {children}
    </PanelFrame>
  );
}

interface AlignChoice {
  readonly value: TextAlign;
  readonly icon: IconName;
  readonly label: string;
}

const ALIGNS: readonly AlignChoice[] = [
  { value: 'left', icon: 'textAlignLeft', label: t.paragraph.alignLeft },
  { value: 'center', icon: 'textAlignCenter', label: t.paragraph.alignCenter },
  { value: 'right', icon: 'textAlignRight', label: t.paragraph.alignRight },
];

interface ParagraphFormProps {
  /** 现在的对齐；原有文字读不出来，三个按钮都不亮 */
  readonly align: TextAlign | null;
  /** 现在的行距；原有文字读不出来，框是空的 */
  readonly lineHeight: number | null;
  /** 现在的首行缩进（pt）；原有文字读不出来，框是空的 */
  readonly indent: number | null;
  readonly disabled: boolean;
  readonly disabledReason?: string | undefined;
  /** 改的是新建文字的样式：新建文字的编辑框开着时点这里不算点到编辑框外面，行距实时生效 */
  readonly forNewText: boolean;
  readonly onFinish?: (() => void) | undefined;
  readonly validateLineHeight: (lineHeight: number) => string | null;
  /** 缩进（pt）能不能收 */
  readonly validateIndent: (indent: number) => string | null;
  readonly onAlign: (align: TextAlign) => void;
  readonly onLineHeight: (lineHeight: number) => void;
  /** 缩进（pt） */
  readonly onIndent: (indent: number) => void;
}

/** 缩进框里显示的 mm 数：去掉 pt 换算的尾数，框里写的和原来一样时不当成改过。 */
function indentMm(points: number): number {
  return Number(ptToMm(points).toFixed(4));
}

function ParagraphForm(props: ParagraphFormProps) {
  const { disabled, disabledReason, forNewText, onFinish } = props;
  return (
    <div className="mg-props-form mg-paragraph-form" {...keepsTextEditProps(forNewText)}>
      <span className="mg-props-label">{t.paragraph.align}</span>
      <div className="mg-style-buttons" role="group" aria-label={t.paragraph.align}>
        {ALIGNS.map((entry) => (
          <StyleToggle
            key={entry.value}
            label={entry.label}
            pressed={props.align === entry.value}
            disabled={disabled}
            {...(disabled && disabledReason ? { title: disabledReason } : {})}
            keepsTextEdit={forNewText}
            onToggle={() => {
              if (props.align !== entry.value) props.onAlign(entry.value);
            }}
          >
            <Icon name={entry.icon} size={14} />
          </StyleToggle>
        ))}
      </div>
      <span />
      <p className="mg-props-hint mg-style-note">{t.paragraph.alignNote}</p>
      <span className="mg-props-label">{t.paragraph.lineHeight}</span>
      <StyleNumberField
        label={t.paragraph.lineHeight}
        value={props.lineHeight}
        min={TEXT_LINE_HEIGHT_MIN}
        max={TEXT_LINE_HEIGHT_MAX}
        step={TEXT_LINE_HEIGHT_STEP}
        unit={t.paragraph.lineHeightUnit}
        disabled={disabled}
        disabledReason={disabledReason}
        live={forNewText}
        keepsTextEdit={forNewText}
        validate={props.validateLineHeight}
        onCommit={props.onLineHeight}
        {...(onFinish ? { onFinish } : {})}
      />
      <span className="mg-props-label">{t.paragraph.indent}</span>
      <StyleNumberField
        label={t.paragraph.indent}
        value={props.indent === null ? null : indentMm(props.indent)}
        min={0}
        max={indentMm(TEXT_INDENT_MAX)}
        step={TEXT_INDENT_STEP_MM}
        unit="mm"
        disabled={disabled}
        disabledReason={disabledReason}
        live={forNewText}
        keepsTextEdit={forNewText}
        validate={(mm) => props.validateIndent(mmToPt(mm))}
        onCommit={(mm) => props.onIndent(mmToPt(mm))}
        {...(onFinish ? { onFinish } : {})}
      />
    </div>
  );
}

/** 行距在不在范围里（新建文字的样式用；文本组件用参数定义里的检查）。 */
function checkLineHeightRange(lineHeight: number): string | null {
  const inRange =
    Number.isFinite(lineHeight) &&
    lineHeight >= TEXT_LINE_HEIGHT_MIN &&
    lineHeight <= TEXT_LINE_HEIGHT_MAX;
  return inRange
    ? null
    : format(t.paragraph.lineHeightRange, {
        min: TEXT_LINE_HEIGHT_MIN,
        max: TEXT_LINE_HEIGHT_MAX,
      });
}

/** 缩进在不在范围里（新建文字的样式用；文本组件用参数定义里的检查）。 */
function checkIndentRange(indent: number): string | null {
  return indent >= 0 && Math.fround(indent) <= Math.fround(TEXT_INDENT_MAX)
    ? null
    : format(t.paragraph.indentRange, { max: indentMm(TEXT_INDENT_MAX) });
}

/** 选中一个文本组件：改它的 `extra.align`、`extra.lineHeight`、`extra.indent`，每改一样一步撤销。 */
function ComponentParagraph({ target }: { readonly target: ComponentTarget }) {
  const { component, frozen, blockedReason, page } = target;
  const { shown, apply, failures } = useComponentStyle(target);
  return (
    <Frame caption={t.paragraph.caption.component}>
      {frozen ? <FrozenLine page={page} reason={blockedReason} /> : null}
      <ParagraphForm
        key={failures}
        align={shown.align}
        lineHeight={shown.lineHeight}
        disabled={frozen}
        disabledReason={frozen ? (blockedReason ?? t.overlayOnly.properties) : undefined}
        forNewText={false}
        validateLineHeight={(lineHeight) =>
          checkComponent('text', {
            ...component.values,
            extra: { ...component.values.extra, lineHeight },
          })?.message ?? null
        }
        indent={shown.indent}
        validateIndent={(indent) =>
          checkComponent('text', {
            ...component.values,
            extra: { ...component.values.extra, indent },
          })?.message ?? null
        }
        onAlign={(align) => apply({ align })}
        onLineHeight={(lineHeight) => apply({ lineHeight })}
        onIndent={(indent) => apply({ indent })}
      />
    </Frame>
  );
}

/** 选中一个原有文字：引擎不能改它的对齐、行距和缩进，控件置灰，说一句。 */
function TextObjectParagraph() {
  return (
    <Frame caption={t.paragraph.caption.text}>
      <ParagraphForm
        align={null}
        lineHeight={null}
        disabled
        disabledReason={t.paragraph.textObject}
        forNewText={false}
        validateLineHeight={checkLineHeightRange}
        indent={null}
        validateIndent={checkIndentRange}
        onAlign={() => undefined}
        onLineHeight={() => undefined}
        onIndent={() => undefined}
      />
      <p className="mg-props-hint">{t.paragraph.textObject}</p>
    </Frame>
  );
}

/** 文字工具开着、什么也没选：改新建文字的对齐、行距和缩进（新建文字的编辑框开着的话跟着变）。 */
function NewTextParagraph() {
  const align = useEditorStore((state) => state.textAlign);
  const lineHeight = useEditorStore((state) => state.textLineHeight);
  const indent = useEditorStore((state) => state.textIndent);
  const setTextStyle = useEditorStore((state) => state.setTextStyle);
  const commands = useContext(ShellContext);
  return (
    <Frame caption={t.paragraph.caption.newText}>
      <ParagraphForm
        align={align}
        lineHeight={lineHeight}
        disabled={false}
        forNewText
        onFinish={() => commands?.controller()?.focusTextEdit()}
        validateLineHeight={checkLineHeightRange}
        indent={indent}
        validateIndent={checkIndentRange}
        onAlign={(next) => setTextStyle({ align: next })}
        onLineHeight={(next) => setTextStyle({ lineHeight: next })}
        onIndent={(next) => setTextStyle({ indent: next })}
      />
      <p className="mg-props-hint">{t.character.newTextNote}</p>
    </Frame>
  );
}
