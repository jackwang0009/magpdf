import { LINE_WIDTH_MAX_PT, LINE_WIDTH_MIN_PT } from '@magpdf/protocol';
import type { ShapeKind } from '@magpdf/protocol';
import { PLAIN_DASHES, SHAPE_KINDS, SHAPE_RADIUS_MAX_MM, shapePaint } from '../document/shapes';
import type { PlainDash } from '../document/shapes';
import { mmToPt, ptToMm } from '../geometry';
import { format, t } from '../i18n';
import { useEditorStore } from '../store/editorStore';
import { shapeCycleKey } from '../tools/userShortcuts';
import { PaintField, StyleNumberField } from './panels/StyleFields';

/**
 * 形状工具的选项栏：画哪种形状、填充、描边、粗细（pt）、线型、圆角半径（mm，只有圆角矩形）。改的是下一次画出来的
 * 样子，记住上次用的；已经画好的在属性面板里改。直线没有填充；填充和描边至少留一样。
 */
export function ShapeOptions() {
  const settings = useEditorStore((s) => s.shapeSettings);
  const set = useEditorStore((s) => s.setShapeSettings);
  const cycleKey = useEditorStore((s) => shapeCycleKey(s.shortcutMap));
  const paint = shapePaint(settings);
  const line = settings.shape === 'line';
  return (
    <>
      <select
        className="mg-input mg-shape-select"
        aria-label={t.shapes.kind}
        title={cycleKey ? format(t.shapes.kindHint, { key: cycleKey }) : undefined}
        value={settings.shape}
        onChange={(event) => set({ shape: event.target.value as ShapeKind })}
      >
        {SHAPE_KINDS.map((kind) => (
          <option key={kind} value={kind}>
            {t.shapes.kinds[kind]}
          </option>
        ))}
      </select>
      {line ? null : (
        <span className="mg-option-field mg-paint-field" title={t.properties.fill}>
          <span className="mg-option-label">{t.properties.fill}</span>
          <PaintField
            label={t.properties.fill}
            noneLabel={t.shapes.noFill}
            value={paint.fill ?? ''}
            none={paint.fill === null}
            noneDisabled={paint.stroke === null}
            onColor={(fillColor) => set({ fillColor, fillNone: false })}
            onNone={() => set({ fillNone: true })}
            onRestore={() => set({ fillNone: false })}
          />
        </span>
      )}
      <span className="mg-option-field mg-paint-field mg-stroke-field" title={t.properties.stroke}>
        <span className="mg-option-label">{t.properties.stroke}</span>
        <PaintField
          label={t.properties.stroke}
          noneLabel={t.shapes.noStroke}
          value={paint.stroke ?? ''}
          none={paint.stroke === null}
          noneDisabled={paint.fill === null}
          onColor={(strokeColor) => set({ strokeColor, strokeNone: false })}
          onNone={() => set({ strokeNone: true })}
          onRestore={() => set({ strokeNone: false })}
        />
      </span>
      <span
        className="mg-option-field mg-shape-number mg-line-width-field"
        title={t.shapes.thickness}
      >
        <span className="mg-option-label">{t.shapes.thickness}</span>
        <StyleNumberField
          label={t.shapes.thickness}
          value={settings.lineWidth}
          min={LINE_WIDTH_MIN_PT}
          max={LINE_WIDTH_MAX_PT}
          step={0.5}
          unit="pt"
          live
          validate={lineWidthProblem}
          onCommit={(lineWidth) => set({ lineWidth })}
        />
      </span>
      <span className="mg-option-field mg-dash-field" title={t.shapes.dash}>
        <span className="mg-option-label">{t.shapes.dash}</span>
        <select
          className="mg-input"
          aria-label={t.shapes.dash}
          value={settings.dash}
          onChange={(event) => set({ dash: event.target.value as PlainDash })}
        >
          {PLAIN_DASHES.map((dash) => (
            <option key={dash} value={dash}>
              {t.shapes.dashes[dash]}
            </option>
          ))}
        </select>
      </span>
      {settings.shape === 'roundRect' ? (
        <span className="mg-option-field mg-shape-number mg-radius-field" title={t.shapes.radius}>
          <span className="mg-option-label">
            <span className="mg-label-full">{t.shapes.radius}</span>
            <span className="mg-label-short" aria-hidden="true">
              {t.shapes.radiusShort}
            </span>
          </span>
          <StyleNumberField
            label={t.shapes.radius}
            value={Number(ptToMm(settings.radius).toFixed(2))}
            min={0}
            max={SHAPE_RADIUS_MAX_MM}
            step={0.5}
            unit="mm"
            live
            validate={radiusProblem}
            onCommit={(mm) => set({ radius: mmToPt(mm) })}
          />
        </span>
      ) : null}
    </>
  );
}

/** 线宽写得对不对：对返回 null（属性面板也用它）。 */
export function lineWidthProblem(value: number): string | null {
  return value >= LINE_WIDTH_MIN_PT && value <= LINE_WIDTH_MAX_PT
    ? null
    : format(t.shapes.lineWidthRange, { min: LINE_WIDTH_MIN_PT, max: LINE_WIDTH_MAX_PT });
}

function radiusProblem(value: number): string | null {
  return value >= 0 && value <= SHAPE_RADIUS_MAX_MM
    ? null
    : format(t.shapes.radiusRange, { max: SHAPE_RADIUS_MAX_MM });
}
