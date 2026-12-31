import { Icon } from '@magpdf/ui';
import { useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { TEXT_SIZE_MAX, TEXT_SIZE_MIN, checkComponent } from '../../document/components';
import type { DocumentEditor, TextFontChange, TextInfo } from '../../document/documentEditor';
import {
  findSystemFont,
  matchPdfFont,
  stripSubsetPrefix,
  styleAfterFontChange,
} from '../../document/fontMatch';
import { mockStyle } from '../../document/mockStyle';
import { TEXT_TRACKING_MAX, TEXT_TRACKING_MIN, TEXT_TRACKING_STEP } from '../../document/textStyle';
import { format, t } from '../../i18n';
import { editorStore, useEditorStore } from '../../store/editorStore';
import { useEditorHost } from '../editorHost';
import { FontPicker } from '../FontPicker';
import { keepsTextEditProps } from '../keepsTextEdit';
import { ShellContext } from '../shellContext';
import { useSystemFonts } from '../useSystemFonts';
import type { SystemFonts } from '../useSystemFonts';
import { FillSum } from './FillSum';
import { FrozenLine } from './FrozenLine';
import { PanelFrame } from './PanelFrame';
import { SelectionSumCard } from './SelectionSumCard';
import { ColorInput, StyleNumberField, StyleToggle } from './StyleFields';
import { useTextTarget } from './textTarget';
import type { TextTarget } from './textTarget';
import { substitutedText, useComponentStyle } from './useComponentStyle';
import type { ComponentTarget } from './useComponentStyle';
import { useTextContent } from './useTextContent';

type TextObjectTarget = Extract<TextTarget, { kind: 'text' }>;

/**
 * 字符面板（方案 8.5）：选中一个“文本”组件或一个原有文字时，改它的字体、粗体斜体、字号、颜色；
 * 原有文字最上面还有一栏“内容”，和属性面板里的那一栏一样（属性面板关着也能改值）。
 * 选了几个对象时写几个、几个数的合计，最后说一句要改请只选一个。
 * 文字工具开着、什么也没选时，改的是新建文字用的样式。字距只有文本组件和新建文字能改，原有文字的灰着。
 * 每改一样发一次命令（一步撤销）；引擎不收时控件退回原来的值，原因写在状态栏上。
 */
export function CharacterPanel() {
  const target = useTextTarget();
  switch (target.kind) {
    case 'component':
      return (
        <ComponentCharacter key={`${target.documentId}:${target.object.id}`} target={target} />
      );
    case 'text':
      return (
        <TextObjectCharacter key={`${target.documentId}:${target.object.id}`} target={target} />
      );
    case 'newText':
      return <NewTextCharacter />;
    case 'multiple':
      return <MultipleCharacter count={target.count} />;
    case 'none':
      return <Hint>{t.character.hint}</Hint>;
  }
}

function Hint({ children }: { readonly children: ReactNode }) {
  return (
    <PanelFrame className="mg-character-panel">
      <p className="mg-empty">{children}</p>
    </PanelFrame>
  );
}

/** 选了几个对象：几个、里面几个数的合计（认得出时），最后说要改请只选一个。 */
function MultipleCharacter({ count }: { readonly count: number }) {
  return (
    <PanelFrame className="mg-character-panel">
      <p className="mg-empty">{format(t.properties.multiSelection, { n: count })}</p>
      <SelectionSumCard />
      <p className="mg-props-hint mg-multi-note">{t.character.multiple}</p>
    </PanelFrame>
  );
}

// ---- 表单：三种情形共用的外观 ----

interface CharacterFormProps {
  readonly fonts: SystemFonts;
  /** 字体下拉现在的值：族名，空字符串是“自动”，对不上系统字体的 PDF 字体名原样放在这里 */
  readonly font: string;
  readonly allowAuto: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  /** 这款字体有没有粗体、斜体；不知道的当作有（引擎会告诉用户） */
  readonly canBold: boolean;
  readonly canItalic: boolean;
  /** 粗体、斜体不能点而又不是“这款字体没有”时的原因（原有文字对不上系统字体） */
  readonly styleLocked?: string | undefined;
  readonly size: number;
  readonly validateSize: (size: number) => string | null;
  /** 字距（字号的千分之一）；原有文字读不出来，框是空的 */
  readonly tracking: number | null;
  /** 字距不能改的原因（原有文字）：框灰着，下面写这句话 */
  readonly trackingNote?: string | undefined;
  readonly validateTracking: (tracking: number) => string | null;
  /** `#rrggbb`；没有填充色时是空字符串 */
  readonly color: string;
  readonly colorDisabled?: boolean | undefined;
  /** 颜色单独灰着时的原因 */
  readonly colorNoteTitle?: string | undefined;
  /** 整块置灰（不能改） */
  readonly disabled: boolean;
  readonly disabledReason?: string | undefined;
  /** 改的是新建文字的样式：新建文字的编辑框开着时点这里不算点到编辑框外面，字号实时生效 */
  readonly forNewText: boolean;
  readonly onFinish?: (() => void) | undefined;
  /** 字体下面的一行说明 */
  readonly fontNote?: ReactNode;
  /** 排在字体前面的几行（原有文字的“内容”） */
  readonly lead?: ReactNode;
  readonly onFont: (family: string) => void;
  readonly onBold: () => void;
  readonly onItalic: () => void;
  readonly onSize: (size: number) => void;
  readonly onTracking: (tracking: number) => void;
  readonly onColor: (color: string) => void;
}

function CharacterForm(props: CharacterFormProps) {
  const { disabled, disabledReason, forNewText, onFinish } = props;
  const keep = keepsTextEditProps(forNewText);
  /** 粗体、斜体按钮：亮着的总能点（关掉），没亮的要这款字体有才能点；点不了时 `title` 说原因 */
  const styleButton = (pressed: boolean, available: boolean, noStyle: string) => {
    const locked = disabled || (!pressed && !available);
    const title = disabled ? disabledReason : locked ? (props.styleLocked ?? noStyle) : undefined;
    return { locked, title };
  };
  const bold = styleButton(props.bold, props.canBold, t.character.noBold);
  const italic = styleButton(props.italic, props.canItalic, t.character.noItalic);
  return (
    <div className="mg-props-form mg-character-form" {...keep}>
      {props.lead}
      <span className="mg-props-label">{t.character.font}</span>
      <div className="mg-style-field">
        <FontPicker
          value={props.font}
          fonts={props.fonts}
          allowAuto={props.allowAuto}
          disabled={disabled}
          {...(disabledReason ? { disabledReason } : {})}
          keepsTextEdit={forNewText}
          {...(onFinish ? { onFinish } : {})}
          onChange={props.onFont}
        />
        {props.fontNote}
      </div>
      <span className="mg-props-label">{t.character.style}</span>
      <div className="mg-style-buttons">
        <StyleToggle
          label={t.character.bold}
          className="mg-style-bold"
          pressed={props.bold}
          disabled={bold.locked}
          {...(bold.title ? { title: bold.title } : {})}
          keepsTextEdit={forNewText}
          onToggle={props.onBold}
        >
          B
        </StyleToggle>
        <StyleToggle
          label={t.character.italic}
          className="mg-style-italic"
          pressed={props.italic}
          disabled={italic.locked}
          {...(italic.title ? { title: italic.title } : {})}
          keepsTextEdit={forNewText}
          onToggle={props.onItalic}
        >
          I
        </StyleToggle>
      </div>
      {props.styleLocked && !disabled ? (
        <>
          <span />
          <p className="mg-props-hint mg-style-note">{props.styleLocked}</p>
        </>
      ) : null}
      <span className="mg-props-label">{t.character.size}</span>
      <StyleNumberField
        label={t.character.size}
        value={props.size}
        min={TEXT_SIZE_MIN}
        max={TEXT_SIZE_MAX}
        step={1}
        unit="pt"
        disabled={disabled}
        disabledReason={disabledReason}
        live={forNewText}
        keepsTextEdit={forNewText}
        validate={props.validateSize}
        onCommit={props.onSize}
        {...(onFinish ? { onFinish } : {})}
      />
      <span className="mg-props-label">{t.character.tracking}</span>
      <StyleNumberField
        label={t.character.tracking}
        value={props.tracking}
        min={TEXT_TRACKING_MIN}
        max={TEXT_TRACKING_MAX}
        step={TEXT_TRACKING_STEP}
        unit={t.character.trackingUnit}
        disabled={disabled || props.trackingNote !== undefined}
        disabledReason={disabled ? disabledReason : props.trackingNote}
        live={forNewText}
        keepsTextEdit={forNewText}
        validate={props.validateTracking}
        onCommit={props.onTracking}
        {...(onFinish ? { onFinish } : {})}
      />
      {props.trackingNote ? (
        <>
          <span />
          <p className="mg-props-hint mg-tracking-note">{props.trackingNote}</p>
        </>
      ) : null}
      <span className="mg-props-label">{t.character.color}</span>
      <ColorInput
        label={t.character.color}
        value={props.color}
        disabled={disabled || props.colorDisabled === true}
        disabledReason={disabled ? disabledReason : props.colorNoteTitle}
        keepsTextEdit={forNewText}
        onCommit={props.onColor}
        {...(onFinish ? { onFinish } : {})}
      />
    </div>
  );
}

/** 字号的范围说明（新建文字的样式、原有文字用；文本组件用参数定义里的检查）。 */
function checkSizeRange(size: number): string | null {
  return Number.isFinite(size) && size >= TEXT_SIZE_MIN && size <= TEXT_SIZE_MAX
    ? null
    : format(t.character.sizeRange, { min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX });
}

/** 字距的范围说明（新建文字的样式用；文本组件用参数定义里的检查）。 */
function checkTrackingRange(tracking: number): string | null {
  return Number.isInteger(tracking) &&
    tracking >= TEXT_TRACKING_MIN &&
    tracking <= TEXT_TRACKING_MAX
    ? null
    : format(t.character.trackingRange, { min: TEXT_TRACKING_MIN, max: TEXT_TRACKING_MAX });
}

// ---- (a) 选中一个“文本”组件 ----

function ComponentCharacter({ target }: { readonly target: ComponentTarget }) {
  const { component, frozen, blockedReason, page } = target;
  const fonts = useSystemFonts();
  const { shown, apply, failures } = useComponentStyle(target);
  const known = findSystemFont(shown.font, fonts.fonts);
  const chooseFont = (family: string) => {
    const next = styleAfterFontChange(findSystemFont(family, fonts.fonts), shown);
    apply({
      font: family,
      ...(next.bold !== shown.bold ? { bold: next.bold } : {}),
      ...(next.italic !== shown.italic ? { italic: next.italic } : {}),
    });
  };

  const substituted = component.substituted;
  return (
    <PanelFrame className="mg-character-panel">
      <p className="mg-panel-caption">{t.character.caption.component}</p>
      {frozen ? <FrozenLine page={page} reason={blockedReason} /> : null}
      <CharacterForm
        key={failures}
        fonts={fonts}
        font={shown.font}
        allowAuto
        bold={shown.bold}
        italic={shown.italic}
        canBold={!known || known.bold}
        canItalic={!known || known.italic}
        size={shown.size}
        validateSize={(size) =>
          checkComponent('text', { ...component.values, size })?.message ?? null
        }
        tracking={shown.tracking}
        validateTracking={(tracking) =>
          checkComponent('text', {
            ...component.values,
            extra: { ...component.values.extra, tracking },
          })?.message ?? null
        }
        color={shown.color}
        disabled={frozen}
        disabledReason={frozen ? (blockedReason ?? t.overlayOnly.properties) : undefined}
        forNewText={false}
        fontNote={
          substituted ? (
            <p className="mg-props-hint mg-font-substituted" role="status">
              {substitutedText(component.values, substituted)}
            </p>
          ) : null
        }
        onFont={chooseFont}
        onBold={() => apply({ bold: !shown.bold })}
        onItalic={() => apply({ italic: !shown.italic })}
        onSize={(size) => apply({ size })}
        onTracking={(tracking) => apply({ tracking })}
        onColor={(color) => apply({ color })}
      />
    </PanelFrame>
  );
}

// ---- (b) 选中一个原有文字 ----

/** 模拟文档里文字对象的文字详情：字体名按引擎读出来的那样写（粗体、斜体带在名字后面）。 */
function mockTextInfo(look: {
  readonly text: string;
  readonly fontSize: number;
  readonly font?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
}): TextInfo {
  const suffix = `${look.bold ? 'Bold' : ''}${look.italic ? 'Italic' : ''}`;
  return {
    content: look.text,
    font: look.font ? (suffix ? `${look.font}-${suffix}` : look.font) : '',
    size: look.fontSize,
    editable: true,
  };
}

type TextRead =
  | { readonly state: 'loading' }
  | { readonly state: 'failed' }
  | { readonly state: 'loaded'; readonly info: TextInfo | null };

/** 改了还没回来的：字体（连同粗体斜体）、字号、颜色。 */
interface TextPending {
  readonly version: number;
  readonly font?: { readonly family: string; readonly bold: boolean; readonly italic: boolean };
  readonly size?: number;
  readonly color?: string;
}

function TextObjectCharacter({ target }: { readonly target: TextObjectTarget }) {
  const { documentId, version, object, frozen, blockedReason, page } = target;
  const host = useEditorHost();
  const editor = host?.documentEditor(documentId) ?? null;
  const fonts = useSystemFonts();
  const look = object.appearance?.kind === 'text' ? object.appearance : null;
  const [read, setRead] = useState<TextRead>({ state: 'loading' });
  const [fill, setFill] = useState<string | null>(null);
  const [pending, setPending] = useState<TextPending | null>(null);
  const [failures, setFailures] = useState(0);

  // 引擎打开的文档向引擎读文字和颜色；文档版本变了（改了字体、撤销了）再读一遍，读到之前先留着旧的
  useEffect(() => {
    if (!editor) return undefined;
    let current = true;
    editor.readText(object.id).then(
      (info) => {
        if (current) setRead({ state: 'loaded', info });
      },
      (error: unknown) => {
        console.error('读文字失败', error);
        if (current) setRead({ state: 'failed' });
      },
    );
    editor.readStyle(object.id).then(
      (style) => {
        if (current) setFill(style.fill);
      },
      (error: unknown) => console.error('读颜色失败', error),
    );
    return () => {
      current = false;
    };
  }, [editor, object.id, version]);

  const loaded: TextRead = editor
    ? read
    : { state: 'loaded', info: look ? mockTextInfo(look) : null };
  const fillNow = editor ? fill : (mockStyle(object).fill ?? null);

  if (loaded.state === 'loading' || loaded.state === 'failed') {
    return (
      <PanelFrame className="mg-character-panel">
        <p className="mg-panel-caption">{t.character.caption.text}</p>
        <p className="mg-props-hint">
          {loaded.state === 'loading' ? t.properties.textLoading : t.properties.textUnreadable}
        </p>
      </PanelFrame>
    );
  }
  const info = loaded.info;
  if (!info) return <Hint>{t.character.hint}</Hint>;

  const alive = pending?.version === version ? pending : null;
  const match = matchPdfFont(info.font, fonts.fonts);
  /** 字体现在是什么：改了还没回来的，或者 PDF 里的字体名对上的系统字体（对不上的原样显示名字） */
  const current = alive?.font
    ? {
        shown: alive.font.family,
        font: findSystemFont(alive.font.family, fonts.fonts) ?? null,
        bold: alive.font.bold,
        italic: alive.font.italic,
      }
    : match
      ? { shown: match.font.family, font: match.font, bold: match.bold, italic: match.italic }
      : { shown: stripSubsetPrefix(info.font), font: null, bold: false, italic: false };
  const size = alive?.size ?? info.size;
  const color = alive?.color ?? fillNow ?? '';

  const locked =
    frozen || target.locked || !info.editable || (editor !== null && !editor.setTextFont);
  /** 不能改的原因：这一页只能叠加内容（或连添加都不行）、对象锁定着，或者引擎说这段文字不能编辑 */
  const reason = frozen
    ? (blockedReason ?? t.overlayOnly.properties)
    : target.locked
      ? t.grouping.lockedProperties
      : info.reason;

  /** 文字改不改得了：和换字体不是一回事，引擎不会换字体时文字照样能改 */
  const contentLocked = frozen || target.locked || !info.editable;

  const changeFont = (change: TextFontChange) => {
    if (locked) return;
    if (!editor) {
      editorStore.getState().setTextObjectFont(documentId, object.id, change);
      return;
    }
    setPending({
      ...(alive ?? { version }),
      version,
      ...(change.font ? { font: change.font } : {}),
      ...(change.size !== undefined ? { size: change.size } : {}),
    });
    editor.setTextFont?.(object.id, change, {
      done: (result) => {
        // 引擎说它现在读出来是什么，就显示什么
        setPending(null);
        setRead({ state: 'loaded', info: { ...info, font: result.font, size: result.size } });
      },
      failed: (message) => {
        setPending(null);
        setFailures((count) => count + 1);
        editorStore.getState().setStatusMessage(message, 'warning');
      },
    });
  };
  const chooseFont = (family: string) => {
    const next = styleAfterFontChange(findSystemFont(family, fonts.fonts), current);
    changeFont({ font: { family, bold: next.bold, italic: next.italic } });
  };
  /** 点粗体、斜体：当前字体对得上系统字体才能点（不然不知道换成哪一款） */
  const toggle = (style: 'bold' | 'italic') => {
    if (!current.font) return;
    changeFont({
      font: {
        family: current.font.family,
        bold: style === 'bold' ? !current.bold : current.bold,
        italic: style === 'italic' ? !current.italic : current.italic,
      },
    });
  };
  const changeColor = (next: string) => {
    if (locked) return;
    if (editor) {
      setPending({ ...(alive ?? { version }), version, color: next });
      editor.setFill([object.id], next);
    } else {
      editorStore.getState().setFill(documentId, [object.id], next);
    }
  };

  return (
    <PanelFrame className="mg-character-panel">
      <p className="mg-panel-caption">{t.character.caption.text}</p>
      {frozen ? <FrozenLine page={page} reason={blockedReason} /> : null}
      <CharacterForm
        key={failures}
        fonts={fonts}
        font={current.shown}
        allowAuto={false}
        bold={current.bold}
        italic={current.italic}
        canBold={current.font?.bold ?? false}
        canItalic={current.font?.italic ?? false}
        styleLocked={current.font || locked ? undefined : t.character.styleUnknown}
        size={size}
        validateSize={checkSizeRange}
        tracking={null}
        // 整块都改不了时（锁定、引擎说不能编辑），下面已经写了原因，不用再单说字距
        trackingNote={locked ? undefined : t.character.trackingTextObject}
        validateTracking={checkTrackingRange}
        color={color}
        colorDisabled={fillNow === null && alive?.color === undefined}
        colorNoteTitle={t.character.noFillColor}
        disabled={locked}
        disabledReason={reason}
        forNewText={false}
        lead={
          <ContentRow
            documentId={documentId}
            objectId={object.id}
            editor={editor}
            original={info.content}
            locked={contentLocked}
            reason={reason}
          />
        }
        onFont={chooseFont}
        onBold={() => toggle('bold')}
        onItalic={() => toggle('italic')}
        onSize={(next) => changeFont({ size: next })}
        onTracking={() => undefined}
        onColor={changeColor}
      />
      {reason && locked && !frozen ? <p className="mg-props-hint">{reason}</p> : null}
    </PanelFrame>
  );
}

/**
 * 原有文字的“内容”一栏：回车或离开输入框时生效，和属性面板里的那一栏是同一套。灰着时鼠标停上去说原因
 * （整块灰着的原因写在面板里，这里再说一遍）。
 */
function ContentRow({
  documentId,
  objectId,
  editor,
  original,
  locked,
  reason,
}: {
  readonly documentId: string;
  readonly objectId: string;
  readonly editor: DocumentEditor | null;
  readonly original: string;
  readonly locked: boolean;
  readonly reason: string | null | undefined;
}) {
  const { input, empty, replace } = useTextContent({
    documentId,
    objectId,
    editor,
    original,
    locked,
  });
  return (
    <>
      <label className="mg-props-label" htmlFor="mg-character-content">
        {t.properties.content}
      </label>
      <input
        id="mg-character-content"
        className={`mg-input${empty ? ' mg-bad' : ''}`}
        title={locked ? (reason ?? undefined) : t.properties.applyHint}
        {...input}
      />
      {empty ? (
        <>
          <span />
          <p className="mg-check-line mg-bad" role="alert">
            <Icon name="close" size={12} /> {t.properties.textEmpty}
          </p>
        </>
      ) : null}
      <FillSum
        documentId={documentId}
        objectId={objectId}
        current={original}
        locked={locked}
        onFill={replace}
      />
    </>
  );
}

// ---- (c) 文字工具开着、什么也没选：新建文字的样式 ----

function NewTextCharacter() {
  const font = useEditorStore((state) => state.textFont);
  const bold = useEditorStore((state) => state.textBold);
  const italic = useEditorStore((state) => state.textItalic);
  const size = useEditorStore((state) => state.textSize);
  const color = useEditorStore((state) => state.textColor);
  const tracking = useEditorStore((state) => state.textTracking);
  const setTextStyle = useEditorStore((state) => state.setTextStyle);
  const setTextSize = useEditorStore((state) => state.setTextSize);
  const fonts = useSystemFonts();
  const commands = useContext(ShellContext);
  const known = findSystemFont(font, fonts.fonts);
  return (
    <PanelFrame className="mg-character-panel">
      <p className="mg-panel-caption">{t.character.caption.newText}</p>
      <CharacterForm
        fonts={fonts}
        font={font}
        allowAuto
        bold={bold}
        italic={italic}
        canBold={!known || known.bold}
        canItalic={!known || known.italic}
        size={size}
        validateSize={checkSizeRange}
        tracking={tracking}
        validateTracking={checkTrackingRange}
        color={color}
        disabled={false}
        forNewText
        onFinish={() => commands?.controller()?.focusTextEdit()}
        onFont={(family) =>
          setTextStyle({
            font: family,
            ...styleAfterFontChange(findSystemFont(family, fonts.fonts), { bold, italic }),
          })
        }
        onBold={() => setTextStyle({ bold: !bold })}
        onItalic={() => setTextStyle({ italic: !italic })}
        onSize={setTextSize}
        onTracking={(next) => setTextStyle({ tracking: next })}
        onColor={(next) => setTextStyle({ color: next })}
      />
      <p className="mg-props-hint">{t.character.newTextNote}</p>
    </PanelFrame>
  );
}
