import { Checkbox, Icon, IconButton, VerticalSeparator } from '@magpdf/ui';
import type { FocusEvent, ReactNode, WheelEvent } from 'react';
import { format, t } from '../i18n';
import { alignReason, alignTarget, distributeReason } from '../store/arrange';
import { activeDocument, useEditorStore } from '../store/editorStore';
import type { DocumentState } from '../store/editorStore';
import { documentRestriction } from '../store/pageAccess';
import { annotOnlyReason, zoomBlocked } from '../store/unavailable';
import type { CommandId } from '../tools/shortcuts';
import { toolLabel } from '../tools/tools';
import { keyHint } from '../tools/userShortcuts';
import { useEditorHost } from './editorHost';
import { EyedropperOptions } from './EyedropperOptions';
import { LengthField } from './LengthField';
import { NewTextFontPicker } from './NewTextFontPicker';
import { NumberField } from './NumberField';
import { pageAbilities, selectedPages } from './pageActions';
import { StyleToggle } from './panels/StyleFields';
import { RatioLock } from './RatioLock';
import { ShapeOptions } from './ShapeOptions';
import { useShellCommands } from './shellContext';
import { TextSizeField } from './TextSizeField';
import { TransformBar } from './TransformBar';
import { useSelectionBox } from './useSelectionBox';
import type { BoxAxis } from './useSelectionBox';

/**
 * 选项栏：与工具栏同一行（36px，方案 8.2），内容随工具变化。
 * 选择工具显示框选方式、对齐（和对齐到哪）、分布、选区的 X、Y、W、H（按偏好设置的单位，能改）；抓手、缩放显示缩放
 * 命令和比例；文字工具显示新建文字的字体和字号（和字符面板里新建文字的样式是同一份）；形状工具显示下一次画出来的样子；
 * 吸管显示吸到的颜色用到哪一样、上次吸到什么；裁剪工具显示怎么用和“取消裁剪”。自由变换中换成变换的那一套（《交互设计》
 * 2.2）。
 * 选择工具以外的工具，X、Y、W、H 选中了对象才在行尾出现；操作提示只在没选中时写。窄窗口里怎么放得下见 shell.css。
 */
export function OptionsBar() {
  const commands = useShellCommands();
  const tool = useEditorStore((s) => s.activeTool);
  const doc = useEditorStore(activeDocument);
  const options = useEditorStore((s) => s.toolOptions);
  const setToolOptions = useEditorStore((s) => s.setToolOptions);
  const session = useEditorStore((s) => s.transform);
  const shortcutMap = useEditorStore((s) => s.shortcutMap);
  const zoomInReason = zoomBlocked(doc, 1);
  const zoomOutReason = zoomBlocked(doc, -1);
  const selected = (doc?.selection.length ?? 0) > 0;
  // 这几个工具没选中对象时，X、Y、W、H 只能灰着：整组不占地方
  const withBox = tool === 'text' || tool === 'shape' || tool === 'eyedropper' || tool === 'crop';
  const hint = (text: string) =>
    selected ? null : (
      <span className="mg-hint" title={text}>
        {text}
      </span>
    );

  if (session && session.documentId === doc?.snapshot.id) {
    return (
      <OptionsRow>
        <span className="mg-current-tool">{t.transform.bar}</span>
        <VerticalSeparator />
        <TransformBar session={session} />
      </OptionsRow>
    );
  }

  return (
    <OptionsRow>
      <span className="mg-current-tool">{toolLabel(tool)}</span>
      <VerticalSeparator />
      {tool === 'select' || tool === 'direct-select' ? (
        <>
          <Checkbox
            checked={options.marqueeMode === 'contain'}
            label={t.options.marqueeContain}
            onChange={(checked) =>
              setToolOptions({ marqueeMode: checked ? 'contain' : 'intersect' })
            }
          />
          <ArrangeButtons doc={doc} />
          <VerticalSeparator />
          <SelectionFields doc={doc} />
        </>
      ) : null}
      {tool === 'hand' || tool === 'zoom' ? (
        <>
          <IconButton
            icon="zoomIn"
            label={`${t.options.zoomIn}${keyHint(shortcutMap, 'view.zoomIn', t.shortcuts.inBrackets)}`}
            disabled={zoomInReason !== null}
            reason={zoomInReason}
            onClick={() => commands.run('view.zoomIn')}
          />
          <IconButton
            icon="zoomOut"
            label={`${t.options.zoomOut}${keyHint(shortcutMap, 'view.zoomOut', t.shortcuts.inBrackets)}`}
            disabled={zoomOutReason !== null}
            reason={zoomOutReason}
            onClick={() => commands.run('view.zoomOut')}
          />
          <span className="mg-option-field mg-option-number">
            <NumberField
              label={t.options.zoomLevel}
              value={doc ? doc.view.zoom * 100 : null}
              unit="%"
              format={(value) => String(Math.round(value))}
              positive
              disabled={!doc}
              title={doc ? undefined : t.unavailable.noDocument}
              onCommit={(percent) => commands.controller()?.zoomTo(percent / 100)}
            />
          </span>
          <IconButton
            icon="fitPage"
            label={t.options.fitPage}
            disabled={!doc}
            reason={doc ? null : t.unavailable.noDocument}
            onClick={() => commands.run('view.fitPage')}
          />
          {hint(t.options.zoomHint)}
        </>
      ) : null}
      {tool === 'text' ? (
        <>
          <NewTextFontPicker compact />
          <TextSizeField />
          {hint(t.options.textToolHint)}
        </>
      ) : null}
      {tool === 'shape' ? <ShapeOptions /> : null}
      {tool === 'eyedropper' ? (
        <>
          <EyedropperOptions />
          {hint(t.colors.eyedropperHint)}
        </>
      ) : null}
      {tool === 'crop' ? (
        <>
          <CropOptions doc={doc} />
          {hint(t.options.cropHint)}
        </>
      ) : null}
      {/* 放在行尾：选中、取消选中时前面的东西不跳 */}
      {withBox && selected ? (
        <>
          <VerticalSeparator />
          <SelectionFields doc={doc} />
        </>
      ) : null}
    </OptionsRow>
  );
}

/**
 * 选项栏这一条。窗口窄到放不下时（1280 以下）可以横着滚：鼠标滚轮上下滚当横着滚；焦点移到看不见的框时滚过去。
 */
function OptionsRow({ children }: { readonly children: ReactNode }) {
  const scrollSideways = (event: WheelEvent<HTMLDivElement>) => {
    const bar = event.currentTarget;
    // 按着 Ctrl 是缩放；横向滚轮、Shift + 滚轮浏览器自己就会横着滚
    if (event.ctrlKey || event.deltaX !== 0 || bar.scrollWidth <= bar.clientWidth) return;
    bar.scrollLeft += event.deltaY;
  };
  const reveal = (event: FocusEvent<HTMLDivElement>) => {
    const bar = event.currentTarget;
    if (bar.scrollWidth <= bar.clientWidth) return;
    event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  return (
    <div
      className="mg-options"
      role="toolbar"
      aria-label={t.options.label}
      onWheel={scrollSideways}
      onFocus={reveal}
    >
      {children}
    </div>
  );
}

/**
 * 裁剪工具：“取消裁剪”（和“页面”菜单里的是同一条命令：页面面板里选中的页，没选过就是当前页）。
 * 知道没有裁过的页上按钮是灰的；别的页引擎没说裁没裁过，点了才知道。
 */
function CropOptions({ doc }: { readonly doc: DocumentState | undefined }) {
  const commands = useShellCommands();
  const host = useEditorHost();
  const pages = doc ? selectedPages(doc) : [];
  const uncropped = pages.every((index) => doc?.snapshot.pages[index]?.uncropped);
  // 作者不许调整页面时灰着、悬停写原因
  const restricted = documentRestriction(doc, 'assemble');
  const blocked =
    !pageAbilities(host, doc?.snapshot.id).resetCrop || uncropped || restricted !== null;
  return (
    <button
      type="button"
      className="mg-option-button"
      disabled={blocked}
      title={restricted ?? undefined}
      onClick={() => commands.run('page.resetCrop')}
    >
      {pages.length > 1
        ? format(t.pages.resetCropSome, { n: pages.length })
        : t.menuItems.resetCrop}
    </button>
  );
}

const ALIGN_BUTTONS = [
  ['object.alignLeft', 'alignLeft', t.options.alignLeft],
  ['object.alignCenter', 'alignCenter', t.options.alignCenter],
  ['object.alignRight', 'alignRight', t.options.alignRight],
  ['object.alignTop', 'alignTop', t.options.alignTop],
  ['object.alignMiddle', 'alignMiddle', t.options.alignMiddle],
  ['object.alignBottom', 'alignBottom', t.options.alignBottom],
] as const;

const DISTRIBUTE_BUTTONS = [
  ['object.distributeHorizontal', 'distributeHorizontal', t.transform.distributeHorizontal],
  ['object.distributeVertical', 'distributeVertical', t.transform.distributeVertical],
] as const;

const ALIGN_TARGETS = [
  [
    'selection',
    'object.alignToSelection',
    t.transform.alignToSelection,
    t.transform.alignToSelectionShort,
    t.transform.alignToSelectionHint,
  ],
  [
    'page',
    'object.alignToPage',
    t.transform.alignToPage,
    t.transform.alignToPageShort,
    t.transform.alignToPageHint,
  ],
] as const;

/** 做不了时灰着、悬停写原因的按钮；做得了、要多说一句时写在 `note`。 */
function ReasonButton({
  className,
  label,
  reason,
  note,
  onClick,
  children,
}: {
  readonly className: string;
  readonly label: string;
  readonly reason: string | null;
  readonly note?: string | null;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  const remark = reason ?? note;
  return (
    <button
      type="button"
      className={className}
      aria-label={label}
      title={remark ? `${label}（${remark}）` : label}
      disabled={reason !== null}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/**
 * 六个对齐、对齐到选区还是页面（和菜单里的两项是同一个设置）、两个分布（《用户手册》5.2“对齐和分布”）。
 * 开关写的是设置，不跟着选中几个变；只选中一个时按页面对齐，写在按钮的悬停说明里。
 */
function ArrangeButtons({ doc }: { readonly doc: DocumentState | undefined }) {
  const commands = useShellCommands();
  const alignTo = useEditorStore((s) => s.alignTo);
  // 选中的是批注、表单域：对齐、分布做不了
  const annotOnly = annotOnlyReason(doc);
  const align = annotOnly ?? alignReason(doc, alignTo);
  const distribute = annotOnly ?? distributeReason(doc);
  const single =
    doc && align === null && alignTarget(doc, alignTo) !== alignTo ? t.transform.alignSingle : null;
  const run = (command: CommandId) => () => commands.run(command);
  return (
    <span className="mg-option-field" role="group" aria-label={t.transform.alignMenu}>
      {ALIGN_BUTTONS.map(([command, icon, label]) => (
        <ReasonButton
          key={command}
          className="mg-ibtn"
          label={label}
          reason={align}
          note={single}
          onClick={run(command)}
        >
          <Icon name={icon} />
        </ReasonButton>
      ))}
      <span className="mg-option-field mg-align-to" role="group" aria-label={t.transform.alignTo}>
        <span className="mg-option-label" aria-hidden>
          {t.transform.alignTo}
        </span>
        {ALIGN_TARGETS.map(([target, command, label, short, hint]) => (
          <StyleToggle
            key={target}
            label={label}
            title={hint}
            pressed={alignTo === target}
            className="mg-role-button"
            onToggle={run(command)}
          >
            {short}
          </StyleToggle>
        ))}
      </span>
      {DISTRIBUTE_BUTTONS.map(([command, icon, label]) => (
        <ReasonButton
          key={command}
          className="mg-option-button mg-distribute"
          label={label}
          reason={distribute}
          onClick={run(command)}
        >
          <span className="mg-label-full">{label}</span>
          <span className="mg-label-short">
            <Icon name={icon} />
          </span>
        </ReasonButton>
      ))}
    </span>
  );
}

const BOX_FIELDS = [
  ['x', t.options.x, t.options.selectionX],
  ['y', t.options.y, t.options.selectionY],
  ['width', t.options.w, t.options.selectionW],
  ['height', t.options.h, t.options.selectionH],
] as const;

/** 选区的 X、Y、W、H（按偏好设置的单位，相对所在页的左上角），和属性面板同一套输入框；W、H 中间是等比的锁。 */
function SelectionFields({ doc }: { readonly doc: DocumentState | undefined }) {
  const box = useSelectionBox(doc);
  const field = ([axis, text, label]: readonly [BoxAxis, string, string]) => {
    const size = axis === 'width' || axis === 'height';
    const reason = size ? box.sizeReason : box.moveReason;
    return (
      <span key={axis} className="mg-option-field mg-option-number">
        <LengthField
          caption={text}
          label={label}
          value={box.rect ? box.rect[axis] : null}
          positive={size}
          disabled={reason !== undefined}
          title={reason}
          onCommit={(value) => box.change(axis, value)}
        />
      </span>
    );
  };
  return (
    <div className="mg-fields">
      {BOX_FIELDS.slice(0, 3).map(field)}
      <RatioLock locked={box.ratio} fixed={box.ratioFixed} onChange={box.setRatio} />
      {BOX_FIELDS.slice(3).map(field)}
    </div>
  );
}
