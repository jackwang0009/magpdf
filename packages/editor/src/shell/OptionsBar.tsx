import { Checkbox, Field, IconButton, VerticalSeparator } from '@magpdf/ui';
import { ptToMm } from '../geometry';
import { t } from '../i18n';
import { activeDocument, useEditorStore } from '../store/editorStore';
import type { DocumentState } from '../store/editorStore';
import { toolLabel } from '../tools/tools';
import { EyedropperOptions } from './EyedropperOptions';
import { NewTextFontPicker } from './NewTextFontPicker';
import { ShapeOptions } from './ShapeOptions';
import { useShellCommands } from './shellContext';
import { TextSizeField } from './TextSizeField';

function mm(value: number): string {
  return ptToMm(value).toFixed(2);
}

/**
 * 选项栏：与工具栏同一行（36px，方案 8.2），内容随工具变化。
 * 选择工具显示对齐、X/Y/W/H（mm）；抓手/缩放显示缩放命令；文字工具显示新建文字的字体和字号（和字符面板里
 * 新建文字的样式是同一份）；形状工具显示下一次画出来的样子；吸管显示吸到的颜色用到哪一样、上次吸到什么；其余
 * 工具给占位控件。
 */
export function OptionsBar() {
  const commands = useShellCommands();
  const tool = useEditorStore((s) => s.activeTool);
  const doc = useEditorStore(activeDocument);
  const selection = doc?.selection ?? [];
  const options = useEditorStore((s) => s.toolOptions);
  const setToolOptions = useEditorStore((s) => s.setToolOptions);

  return (
    <div className="mg-options" role="toolbar" aria-label={t.options.label}>
      <span className="mg-current-tool">{toolLabel(tool)}</span>
      <VerticalSeparator />
      {tool === 'select' || tool === 'direct-select' ? (
        <>
          <Checkbox
            checked={options.marqueeMode === 'contain'}
            label={t.options.showTransformControls}
            onChange={(checked) =>
              setToolOptions({ marqueeMode: checked ? 'contain' : 'intersect' })
            }
          />
          <IconButton
            icon="alignLeft"
            label={t.options.alignLeft}
            disabled={selection.length < 2}
          />
          <IconButton
            icon="alignCenter"
            label={t.options.alignCenter}
            disabled={selection.length < 2}
          />
          <IconButton
            icon="alignRight"
            label={t.options.alignRight}
            disabled={selection.length < 2}
          />
          <IconButton icon="alignTop" label={t.options.alignTop} disabled={selection.length < 2} />
          <IconButton
            icon="alignMiddle"
            label={t.options.alignMiddle}
            disabled={selection.length < 2}
          />
          <IconButton
            icon="alignBottom"
            label={t.options.alignBottom}
            disabled={selection.length < 2}
          />
          <VerticalSeparator />
          <TransformFields doc={doc} />
        </>
      ) : null}
      {tool === 'hand' || tool === 'zoom' ? (
        <>
          <Checkbox checked={false} label={t.options.scrollAllWindows} onChange={() => undefined} />
          <VerticalSeparator />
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
          <Field value={doc ? `${Math.round(doc.view.zoom * 100)}%` : '100%'} unit="" />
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
          <TransformFields doc={doc} />
        </>
      ) : null}
      {tool === 'shape' ? (
        <>
          <ShapeOptions />
          <VerticalSeparator />
          <TransformFields doc={doc} />
        </>
      ) : null}
      {tool === 'eyedropper' ? (
        <>
          <EyedropperOptions />
          <VerticalSeparator />
          <TransformFields doc={doc} />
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
          <TransformFields doc={doc} />
        </>
      ) : null}
    </div>
  );
}

/** X/Y/W/H 数值框：跟着选区变化，坐标相对当前页左上角，单位 mm（只读，P0） */
function TransformFields({ doc }: { readonly doc: DocumentState | undefined }) {
  const box = doc ? selectionBounds(doc) : null;
  const values = box ?? { x: 0, y: 0, width: 0, height: 0 };
  return (
    <div className="mg-fields">
      <Field value={mm(values.x)} unit="mm" label={`${t.options.x}`} />
      <Field value={mm(values.y)} unit="mm" label={`${t.options.y}`} />
      <Field value={mm(values.width)} unit="mm" label={`${t.options.w}`} />
      <Field value={mm(values.height)} unit="mm" label={`${t.options.h}`} />
    </div>
  );
}

function selectionBounds(doc: DocumentState) {
  if (doc.selection.length === 0) return null;
  const page = doc.snapshot.pages[doc.currentPage];
  if (!page) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  // 选中一个大编组时有几千个
  const selected = new Set(doc.selection);
  for (const object of page.objects) {
    if (!selected.has(object.id)) continue;
    minX = Math.min(minX, object.bbox.x);
    minY = Math.min(minY, object.bbox.y);
    maxX = Math.max(maxX, object.bbox.x + object.bbox.width);
    maxY = Math.max(maxY, object.bbox.y + object.bbox.height);
  }
  if (minX === Infinity) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
