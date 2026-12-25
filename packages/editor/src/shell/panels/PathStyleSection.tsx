import { LINE_WIDTH_MAX_PT, LINE_WIDTH_MIN_PT } from '@magpdf/protocol';
import { useEffect, useState } from 'react';
import type { PathStylePatch, StyleInfo } from '../../document/documentEditor';
import { PLAIN_DASHES } from '../../document/shapes';
import type { PlainDash } from '../../document/shapes';
import { t } from '../../i18n';
import { editorStore, useEditorStore } from '../../store/editorStore';
import { useEditorHost } from '../editorHost';
import { lineWidthProblem } from '../ShapeOptions';
import { BlendModeRow, blendValues } from './BlendMode';
import { PropertySection } from './PropertySection';
import { PaintField, StyleNumberField } from './StyleFields';
import { common, readStylesOf } from './styleReads';

/**
 * 路径的外观：填充、描边（都可以换成“无”，不能两样都无）、线宽、线型、不透明度。选中几个路径时一起改，值不一样的
 * 显示空。引擎打开的文档向引擎读，改了先在面板上显示新值，引擎拒绝时在状态栏说原因、读回原来的。只能叠加内容的
 * 页上原有的路径改不了。模拟文档只能改填充色。
 */
export function PathStyleSection({
  ids,
  mockStyles,
  documentId,
  version,
  readOnly,
  readOnlyReason,
}: {
  /** 选中的路径 */
  readonly ids: readonly string[];
  /** 模拟文档里这几个路径的样子（引擎打开的文档不用） */
  readonly mockStyles: readonly StyleInfo[];
  readonly documentId: string;
  /** 文档版本：变了（改过、撤销了）重新读 */
  readonly version: number;
  readonly readOnly: boolean;
  /** 只读的原因（悬停和读屏） */
  readonly readOnlyReason?: string | undefined;
}) {
  const host = useEditorHost();
  const editor = host?.documentEditor(documentId) ?? null;
  /** 取消“无”时换回什么颜色：形状工具现在的颜色 */
  const settings = useEditorStore((s) => s.shapeSettings);
  const idsKey = ids.join(' ');
  const [loaded, setLoaded] = useState<readonly StyleInfo[] | null>(null);
  /** 引擎没改成时加一，重新读回原来的值 */
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!editor) return;
    let current = true;
    readStylesOf(editor, idsKey.split(' ')).then(
      (read) => {
        if (current) setLoaded(read);
      },
      (error: unknown) => console.error('读路径样式失败', error),
    );
    return () => {
      current = false;
    };
  }, [editor, idsKey, version, reload]);

  const styles = editor ? loaded : mockStyles;
  // 读回来之前不显示；一个颜色也没有的路径（只当剪切用的之类）和以前一样不显示
  if (!styles || styles.length !== ids.length || styles.every((s) => !s.fill && !s.stroke)) {
    return null;
  }

  const canPatch = !readOnly && Boolean(editor?.setPathStyle);
  const fixedReason = readOnly ? readOnlyReason : undefined;
  const failed = (message: string) => {
    editorStore.getState().setStatusMessage(message, 'warning');
    setReload((n) => n + 1);
  };
  /** 面板上先显示新值。 */
  const show = (targets: readonly string[], change: (style: StyleInfo) => StyleInfo) =>
    setLoaded(
      (current) =>
        current?.map((style, i) => (targets.includes(ids[i]!) ? change(style) : style)) ?? current,
    );
  const patch = (
    targets: readonly string[],
    change: PathStylePatch,
    next: (style: StyleInfo) => StyleInfo,
  ) => {
    if (!editor?.setPathStyle || targets.length === 0) return;
    show(targets, next);
    editor.setPathStyle(targets, change, { failed });
  };
  const setFill = (color: string) => {
    if (editor) {
      show(ids, (style) => ({ ...style, fill: color }));
      editor.setFill(ids, color, { failed });
    } else {
      editorStore.getState().setFill(documentId, ids, color);
    }
  };
  const setStroke = (color: string) =>
    patch(ids, { stroke: color }, (style) => ({
      ...style,
      stroke: color,
      lineWidth: style.lineWidth ?? 1,
      dash: style.dash ?? 'solid',
    }));

  const filled = ids.filter((_, i) => styles[i]!.fill);
  const stroked = ids.filter((_, i) => styles[i]!.stroke);
  const strokedStyles = styles.filter((style) => style.stroke);
  const fill = common(styles.map((style) => style.fill));
  const stroke = common(styles.map((style) => style.stroke));
  const lineWidth = common(strokedStyles.map((style) => style.lineWidth));
  const dash = common(strokedStyles.map((style) => style.dash));
  const opacity = common(styles.map((style) => style.opacity));
  const percent = opacity === undefined ? null : Math.round(opacity * 100);
  const blends = blendValues(styles, ids.length);
  /** 线宽、线型灰着的原因：只读的说只读的原因；一个描边也没有的先给描边选颜色 */
  const strokeDisabled = !canPatch || stroked.length === 0;
  const strokeReason = fixedReason ?? (stroked.length === 0 ? t.shapes.strokeFirst : undefined);

  return (
    <PropertySection title={t.properties.appearance}>
      <div className="mg-props-form mg-appearance-form">
        <label htmlFor="mg-fill">{t.properties.fill}</label>
        <PaintField
          id="mg-fill"
          label={t.properties.fill}
          noneLabel={t.shapes.noFill}
          value={fill ?? ''}
          none={fill === null}
          noneDisabled={stroked.length < ids.length}
          // 模拟文档只能改本来就有的填充色
          disabled={readOnly || (!editor && filled.length < ids.length)}
          disabledReason={fixedReason}
          onColor={setFill}
          {...(canPatch
            ? {
                onNone: () =>
                  patch(filled, { noFill: true }, (style) => ({ ...style, fill: null })),
                onRestore: () => setFill(settings.fillColor),
              }
            : {})}
        />
        <label htmlFor="mg-stroke">{t.properties.stroke}</label>
        <PaintField
          id="mg-stroke"
          label={t.properties.stroke}
          noneLabel={t.shapes.noStroke}
          value={stroke ?? ''}
          none={stroke === null}
          noneDisabled={filled.length < ids.length}
          disabled={!canPatch}
          disabledReason={fixedReason}
          onColor={setStroke}
          {...(canPatch
            ? {
                onNone: () =>
                  patch(stroked, { noStroke: true }, (style) => ({ ...style, stroke: null })),
                onRestore: () => setStroke(settings.strokeColor),
              }
            : {})}
        />
        <span className="mg-props-label">{t.shapes.lineWidth}</span>
        <StyleNumberField
          label={t.shapes.lineWidth}
          value={lineWidth ?? null}
          min={LINE_WIDTH_MIN_PT}
          max={LINE_WIDTH_MAX_PT}
          step={0.5}
          unit="pt"
          disabled={strokeDisabled}
          disabledReason={strokeReason}
          validate={lineWidthProblem}
          onCommit={(value) =>
            patch(stroked, { lineWidth: value }, (style) => ({ ...style, lineWidth: value }))
          }
        />
        <span className="mg-props-label">{t.shapes.dash}</span>
        <select
          className="mg-input"
          aria-label={t.shapes.dash}
          value={dash ?? ''}
          disabled={strokeDisabled}
          title={strokeDisabled ? strokeReason : undefined}
          onChange={(event) => {
            const next = event.target.value as PlainDash;
            patch(stroked, { dash: next }, (style) => ({ ...style, dash: next }));
          }}
        >
          {dash === undefined ? <option value="" /> : null}
          {PLAIN_DASHES.map((value) => (
            <option key={value} value={value}>
              {t.shapes.dashes[value]}
            </option>
          ))}
          {/* 文件里别的虚线：只在现在就是它时列出来，选别的才会改 */}
          {dash === 'custom' ? (
            <option value="custom" disabled>
              {t.shapes.dashes.custom}
            </option>
          ) : null}
        </select>
        <span className="mg-props-label">{t.shapes.opacity}</span>
        <StyleNumberField
          label={t.shapes.opacity}
          value={percent}
          min={0}
          max={100}
          step={5}
          unit="%"
          disabled={!canPatch}
          disabledReason={fixedReason}
          validate={opacityProblem}
          onCommit={(value) =>
            patch(ids, { opacity: value / 100 }, (style) => ({ ...style, opacity: value / 100 }))
          }
        />
        {blends ? (
          <BlendModeRow
            values={blends}
            disabled={readOnly || !editor?.setBlendMode}
            disabledReason={fixedReason}
            onChange={(blendMode) => {
              show(ids, (style) => ({ ...style, blendMode }));
              editor?.setBlendMode?.(ids, blendMode, { failed });
            }}
          />
        ) : null}
      </div>
      {readOnly ? null : <p className="mg-props-hint">{t.properties.colorNote}</p>}
    </PropertySection>
  );
}

function opacityProblem(value: number): string | null {
  return value >= 0 && value <= 100 ? null : t.shapes.opacityRange;
}
