import { Checkbox, Icon, IconButton, VerticalSeparator } from '@magpdf/ui';
import type { ReactNode } from 'react';
import { t } from '../i18n';
import { alignReason, distributeReason } from '../store/arrange';
import { activeDocument, useEditorStore } from '../store/editorStore';
import type { DocumentState } from '../store/editorStore';
import type { CommandId } from '../tools/shortcuts';
import { toolLabel } from '../tools/tools';
import { EyedropperOptions } from './EyedropperOptions';
import { MmField } from './MmField';
import { NewTextFontPicker } from './NewTextFontPicker';
import { NumberField } from './NumberField';
import { RatioLock } from './RatioLock';
import { ShapeOptions } from './ShapeOptions';
import { useShellCommands } from './shellContext';
import { TextSizeField } from './TextSizeField';
import { TransformBar } from './TransformBar';
import { useSelectionBox } from './useSelectionBox';
import type { BoxAxis } from './useSelectionBox';

/**
 * 选项栏：与工具栏同一行（36px，方案 8.2），内容随工具变化。
 * 选择工具显示框选方式、对齐和分布、选区的 X、Y、W、H（mm，能改）；抓手、缩放显示缩放命令和比例；文字工具显示
 * 新建文字的字体和字号（和字符面板里新建文字的样式是同一份）；形状工具显示下一次画出来的样子；吸管显示吸到的颜色
 * 用到哪一样、上次吸到什么；其余工具给占位控件。自由变换中换成变换的那一套（《交互设计》2.2）。
 */
export function OptionsBar() {
  const commands = useShellCommands();
  const tool = useEditorStore((s) => s.activeTool);
  const doc = useEditorStore(activeDocument);
  const options = useEditorStore((s) => s.toolOptions);
  const setToolOptions = useEditorStore((s) => s.setToolOptions);
  const session = useEditorStore((s) => s.transform);

  if (session && session.documentId === doc?.snapshot.id) {
    return (
      <div className="mg-options" role="toolbar" aria-label={t.options.label}>
        <span className="mg-current-tool">{t.transform.bar}</span>
        <VerticalSeparator />
        <TransformBar session={session} />
      </div>
    );
  }

  return (
    <div className="mg-options" role="toolbar" aria-label={t.options.label}>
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
            icon="zoom"
            label={`${t.options.zoomIn}（Ctrl+=）`}
            onClick={() => commands.run('view.zoomIn')}
          />
          <IconButton
            icon="navigator"
            label={`${t.options.zoomOut}（Ctrl+-）`}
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
              onCommit={(percent) => commands.controller()?.zoomTo(percent / 100)}
            />
          </span>
          <IconButton
            icon="pages"
            label={t.options.fitPage}
            onClick={() => commands.run('view.fitPage')}
          />
          <span className="mg-hint">{t.options.zoomHint}</span>
        </>
      ) : null}
      {tool === 'text' ? (
        <>
          <NewTextFontPicker compact />
          <TextSizeField />
          <span className="mg-hint">{t.options.textToolHint}</span>
          <VerticalSeparator />
          <SelectionFields doc={doc} />
        </>
      ) : null}
      {tool === 'shape' ? (
        <>
          <ShapeOptions />
          <VerticalSeparator />
          <SelectionFields doc={doc} />
        </>
      ) : null}
      {tool === 'eyedropper' ? (
        <>
          <EyedropperOptions />
          <VerticalSeparator />
          <SelectionFields doc={doc} />
        </>
      ) : null}
      {tool !== 'select' &&
      tool !== 'direct-select' &&
      tool !== 'hand' &&
      tool !== 'zoom' &&
      tool !== 'text' &&
      tool !== 'shape' &&
      tool !== 'eyedropper' ? (
        <>
          <span className="mg-hint">{t.options.pendingToolHint}</span>
          <SelectionFields doc={doc} />
        </>
      ) : null}
    </div>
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
  ['object.distributeHorizontal', t.transform.distributeHorizontal],
  ['object.distributeVertical', t.transform.distributeVertical],
] as const;

/** 做不了时灰着、悬停写原因的按钮。 */
function ReasonButton({
  className,
  label,
  reason,
  onClick,
  children,
}: {
  readonly className: string;
  readonly label: string;
  readonly reason: string | null;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={className}
      aria-label={label}
      title={reason ? `${label}（${reason}）` : label}
      disabled={reason !== null}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** 六个对齐、两个分布（《用户手册》5.2“对齐和分布”）；对齐到选区还是页面在菜单里选。 */
function ArrangeButtons({ doc }: { readonly doc: DocumentState | undefined }) {
  const commands = useShellCommands();
  const alignTo = useEditorStore((s) => s.alignTo);
  const align = alignReason(doc, alignTo);
  const distribute = distributeReason(doc);
  const run = (command: CommandId) => () => commands.run(command);
  return (
    <span className="mg-option-field" role="group" aria-label={t.transform.alignMenu}>
      {ALIGN_BUTTONS.map(([command, icon, label]) => (
        <ReasonButton
          key={command}
          className="mg-ibtn"
          label={label}
          reason={align}
          onClick={run(command)}
        >
          <Icon name={icon} />
        </ReasonButton>
      ))}
      {DISTRIBUTE_BUTTONS.map(([command, label]) => (
        <ReasonButton
          key={command}
          className="mg-option-button"
          label={label}
          reason={distribute}
          onClick={run(command)}
        >
          {label}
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

/** 选区的 X、Y、W、H（mm，相对所在页的左上角），和属性面板同一套输入框；W、H 中间是等比的锁。 */
function SelectionFields({ doc }: { readonly doc: DocumentState | undefined }) {
  const box = useSelectionBox(doc);
  const field = ([axis, text, label]: readonly [BoxAxis, string, string]) => {
    const size = axis === 'width' || axis === 'height';
    const reason = size ? box.sizeReason : box.moveReason;
    return (
      <span key={axis} className="mg-option-field mg-option-number">
        <span aria-hidden>{text}</span>
        <MmField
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
