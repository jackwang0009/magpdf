import { Icon, VerticalSeparator } from '@magpdf/ui';
import { colorName, usableColor } from '../document/colors';
import type { OriginalColor, PaintRole } from '../document/colors';
import { shapePaint } from '../document/shapes';
import { format, t } from '../i18n';
import { editorStore, useEditorStore } from '../store/editorStore';
import { toolTooltip, v1Tools } from '../tools/tools';
import type { ToolId } from '../tools/tools';
import { comboLabel } from '../tools/userShortcuts';
import { useShellCommands } from './shellContext';

/**
 * 顶部横排工具栏（方案 8.2）：v1.0 的 7 个工具横排在菜单栏下方、
 * 与选项栏同一行（36px）里，工具之间用竖分隔线分组。
 * 是外壳的普通 flex 行，不再是 dockview 的浮动面板，不会盖住组件面板或画布。
 * 填充/描边色块不在这里，见下面的 ToolbarSwatches，放在那一行的行尾。
 */
export function Toolbar({ onPick }: { readonly onPick?: (tool: ToolId) => void }) {
  const activeTool = useEditorStore((s) => s.activeTool);
  const setTool = useEditorStore((s) => s.setTool);
  const shortcutMap = useEditorStore((s) => s.shortcutMap);
  const pick = (tool: ToolId) => {
    setTool(tool);
    onPick?.(tool);
  };
  const tooltip = (tool: ToolId) => {
    const combo = shortcutMap.comboFor(`tool.${tool}`);
    return toolTooltip(tool, combo && comboLabel(combo));
  };
  return (
    <div className="mg-toolbar" role="toolbar" aria-label={t.toolbar.label}>
      {v1Tools.map((spec) => (
        <div key={spec.id} className="mg-tool-slot">
          <button
            type="button"
            className={`mg-tool${activeTool === spec.id ? ' mg-on' : ''}`}
            // 第二行说做什么用；读屏只念名字和快捷键
            title={[tooltip(spec.id), t.toolHints[spec.id]].filter(Boolean).join('\n')}
            aria-label={tooltip(spec.id)}
            aria-pressed={activeTool === spec.id}
            onClick={() => pick(spec.id)}
          >
            <Icon name={spec.icon} size={18} />
          </button>
          {spec.hasVariants ? <span className="mg-tool-variant" aria-hidden /> : null}
          {spec.separatorAfter ? <VerticalSeparator /> : null}
        </div>
      ))}
    </div>
  );
}

/**
 * 色块的颜色叫什么：有原色（CMYK、灰度、专色）时写原色，只有 RGB 时写色值。别的文档的专色在现在这份文档里只当
 * 看到的颜色。
 */
function paintName(
  hex: string | null,
  original: OriginalColor | undefined,
  documentId: string | null,
): string {
  if (hex === null) return t.shapes.none;
  const color = original ? usableColor({ hex, original }, documentId) : { hex };
  return color.original ? colorName(color) : hex;
}

/**
 * 填充/描边色块：放在顶部那一行的行尾，显示形状工具现在用的颜色（“无”画一道斜线）。点一下打开颜色面板，改点的
 * 那一样。
 */
export function ToolbarSwatches() {
  const commands = useShellCommands();
  const settings = useEditorStore((s) => s.shapeSettings);
  const documentId = useEditorStore((s) => s.activeDocumentId);
  const { fill, stroke, fillOriginal, strokeOriginal } = shapePaint(settings);
  const names = {
    fill: paintName(fill, fillOriginal, documentId),
    stroke: paintName(stroke, strokeOriginal, documentId),
  };
  const label = format(t.toolbar.shapeColors, names);
  const open = (role: PaintRole) => {
    editorStore.getState().setPaintRole(role);
    commands.openPanel('swatches');
  };
  return (
    <div className="mg-swatches" role="group" aria-label={label} title={label}>
      <button
        type="button"
        className={`mg-swatch mg-swatch-fill${fill ? '' : ' mg-none'}`}
        style={fill ? { background: fill } : undefined}
        aria-label={format(t.toolbar.openFill, { color: names.fill })}
        title={format(t.toolbar.openFill, { color: names.fill })}
        onClick={() => open('fill')}
      />
      <button
        type="button"
        className={`mg-swatch mg-swatch-stroke${stroke ? '' : ' mg-none'}`}
        style={stroke ? { borderColor: stroke } : undefined}
        aria-label={format(t.toolbar.openStroke, { color: names.stroke })}
        title={format(t.toolbar.openStroke, { color: names.stroke })}
        onClick={() => open('stroke')}
      />
    </div>
  );
}
