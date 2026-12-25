import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { colorName, sameColor, usableColor } from '../../document/colors';
import type { AppColor, ObjectColorInfo, PaintRole } from '../../document/colors';
import { mockStyle } from '../../document/mockStyle';
import { shapeColor, shapePaint } from '../../document/shapes';
import { textStyleOf } from '../../document/textStyle';
import type { PageObject } from '../../document/types';
import { format, t } from '../../i18n';
import { editorStore, useEditorStore } from '../../store/editorStore';
import { tooNewReason } from '../../store/pageAccess';
import { applyColor, paintTarget, selectedObjects } from '../../store/paint';
import { useEditorHost } from '../editorHost';
import { ColorValues } from './ColorValues';
import { DocumentColorsSection } from './DocumentColors';
import { PanelFrame } from './PanelFrame';
import { StyleToggle } from './StyleFields';
import { useRenderedColor, useSelectionColors } from './useColorQueries';
import { usePanelVisible } from './usePanelVisible';
import type { PanelVisibility } from './usePanelVisible';

/** 一个色块现在是什么样。 */
type Chip =
  | { readonly kind: 'color'; readonly color: AppColor }
  /** 不填充、不描边 */
  | { readonly kind: 'none' }
  /** 几个对象不一样；`sample` 是它们都写在同一个色彩空间里时第一个的颜色（沿用它的改法） */
  | { readonly kind: 'mixed'; readonly sample: AppColor | null }
  | { readonly kind: 'loading' }
  /** 这一样没有颜色可看（选的是图片之类） */
  | { readonly kind: 'unavailable' };

const NO_SELECTION: readonly string[] = [];

/** 写在哪个色彩空间里（专色、ICC 分编号） */
const spaceOf = (color: AppColor) =>
  `${color.original?.color.space ?? 'rgb'}|${color.original?.color.id ?? ''}`;

function chipOf(colors: readonly (AppColor | null)[]): Chip {
  const [first] = colors;
  if (first === undefined) return { kind: 'unavailable' };
  const painted = colors.flatMap((color) => color ?? []);
  const [sample] = painted;
  if (!sample) return { kind: 'none' };
  if (first && colors.every((color) => color !== null && sameColor(color, first))) {
    return { kind: 'color', color: first };
  }
  const sameSpace = painted.every((color) => spaceOf(color) === spaceOf(sample));
  return { kind: 'mixed', sample: sameSpace ? sample : null };
}

/** 模拟文档对象的颜色。 */
function mockColors(object: PageObject): ObjectColorInfo {
  const style = mockStyle(object);
  return {
    id: object.id,
    fill: style.fill ? { hex: style.fill } : null,
    stroke: style.stroke ? { hex: style.stroke } : null,
  };
}

function chipName(chip: Chip): string {
  if (chip.kind === 'color') return colorName(chip.color);
  if (chip.kind === 'none') return t.shapes.none;
  if (chip.kind === 'mixed') return t.colors.chipMixed;
  return chip.kind === 'loading' ? t.colors.loading : '—';
}

/** 焦点在按钮上时 Tab、空格是按钮自己的：不往外传，外壳就不会拿去切换面板、临时抓手 */
function keepButtonKeys(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.target instanceof HTMLButtonElement && (event.key === 'Tab' || event.key === ' ')) {
    event.stopPropagation();
  }
}

function status(text: string, tone?: 'warning'): void {
  editorStore.getState().setStatusMessage(text, tone);
}

/**
 * 颜色面板（方案 8.5，面板编号还是 `swatches`）：
 *
 * - 填充、描边两个色块，点哪个就改哪个（和吸管、选项栏是同一个开关）。有选中的对象时是它们的颜色，没有时是形状工具
 *   现在的颜色。文字和“文本”组件只有填充色。
 * - 数值：RGB、CMYK、灰度，现在是专色、ICC 时还能按它自己的改。换模式只换写法，改数值才改对象。
 * - 文档里的颜色：面板看得见时收集，点一下就用。
 */
export function ColorPanel({ api }: { readonly api?: PanelVisibility }) {
  const host = useEditorHost();
  const documentId = useEditorStore((state) =>
    state.activeDocumentId && state.documents[state.activeDocumentId]
      ? state.activeDocumentId
      : null,
  );
  const visible = usePanelVisible(api);
  const editor = documentId ? host?.documentEditor(documentId) : undefined;
  const snapshot = useEditorStore((s) =>
    documentId ? s.documents[documentId]?.snapshot : undefined,
  );
  const selection = useEditorStore(
    (s) => (documentId ? s.documents[documentId]?.selection : undefined) ?? NO_SELECTION,
  );
  /** 只在这次打开锁着的对象 */
  const sessionLocked = useEditorStore((s) =>
    documentId ? s.documents[documentId]?.locked : undefined,
  );
  const epoch = useEditorStore((s) =>
    documentId ? (s.documents[documentId]?.colorEpoch ?? 0) : 0,
  );
  /** 整份文档的权限：作者不许修改时原有对象的颜色也改不了 */
  const permissions = useEditorStore((s) =>
    documentId ? s.documents[documentId]?.permissions : undefined,
  );
  const settings = useEditorStore((s) => s.shapeSettings);
  const paintRole = useEditorStore((s) => s.paintRole);
  /** 拖滑块中途的颜色 */
  const [preview, setPreview] = useState<{ scope: string; color: AppColor } | null>(null);

  const objects = snapshot ? selectedObjects(snapshot, selection) : [];
  const shapeTool = objects.length === 0;
  const component =
    objects.length === 1 && objects[0]!.object.component?.kind === 'text'
      ? objects[0]!.object
      : null;
  /** 更新版本的软件做的“文本”组件：改颜色的控件灰着、悬停写原因 */
  const outdated = component !== null && tooNewReason(component) !== null;
  const paintable = component
    ? []
    : objects.flatMap(({ object }) =>
        !object.component && (object.type === 'path' || object.type === 'text') ? [object] : [],
      );
  const reading = useSelectionColors(
    documentId,
    editor,
    paintable.map((object) => object.id),
    snapshot?.version,
    epoch,
    visible,
  );
  const read = editor?.objectColors ? reading.colors : paintable.map(mockColors);

  // 文字、“文本”组件只有填充色
  const textOnly =
    component !== null ||
    (paintable.length > 0 &&
      paintable.length === objects.length &&
      paintable.every((object) => object.type === 'text'));
  const line = shapeTool && settings.shape === 'line';

  /** 形状工具现在的颜色；别的文档的专色在这份文档里只剩看到的颜色 */
  const shapeSwatch = (side: PaintRole) => usableColor(shapeColor(settings, side), documentId);
  let fill: Chip;
  let stroke: Chip;
  if (shapeTool) {
    const paint = shapePaint(settings);
    fill = paint.fill === null ? { kind: 'none' } : chipOf([shapeSwatch('fill')]);
    stroke = paint.stroke === null ? { kind: 'none' } : chipOf([shapeSwatch('stroke')]);
  } else if (component) {
    fill = chipOf([{ hex: textStyleOf(component.component!.values).color }]);
    stroke = { kind: 'unavailable' };
  } else if (!read && paintable.length > 0) {
    fill = stroke = { kind: 'loading' };
  } else {
    fill = chipOf((read ?? []).map((info) => info.fill));
    const paths = new Set(paintable.filter((o) => o.type === 'path').map((o) => o.id));
    stroke = chipOf((read ?? []).flatMap((info) => (paths.has(info.id) ? [info.stroke] : [])));
  }

  const role: PaintRole = textOnly ? 'fill' : line ? 'stroke' : paintRole;
  const current = role === 'fill' ? fill : stroke;
  const target = paintTarget(snapshot, selection, sessionLocked, permissions);
  const blocked =
    target.kind === 'refused'
      ? target.reason
      : target.kind === 'objects' && role === 'stroke' && target.texts.length > 0
        ? t.colors.refused.stroke
        : null;
  const scope = `${documentId ?? ''}|${selection.join(' ')}|${role}`;
  const editable = !blocked && current.kind !== 'loading' && current.kind !== 'unavailable';
  const rendered = useRenderedColor(editor, preview?.scope === scope ? preview.color : null);

  const base =
    current.kind === 'color' ? current.color : current.kind === 'mixed' ? current.sample : null;

  /** 形状工具记下的看到的颜色是公式估的时，问引擎要一个准的换上 */
  const renderShapeColor = (color: AppColor, painted: PaintRole) => {
    if (!color.original || !editor?.showColor) return;
    editor.showColor(color).then(
      (hex) => {
        const now = editorStore.getState().shapeSettings;
        if (!sameColor(shapeColor(now, painted), color)) return;
        editorStore
          .getState()
          .setShapeSettings(
            painted === 'fill'
              ? { fillColor: hex, fillOriginal: color.original! }
              : { strokeColor: hex, strokeOriginal: color.original! },
          );
      },
      () => undefined,
    );
  };

  /** 把颜色用到现在改的那一样上 */
  const commit = (color: AppColor) => {
    let failed = false;
    applyColor({
      store: editorStore,
      documentId,
      editor,
      selection,
      role,
      color,
      done: (result) => {
        if (result.textAsRgb) status(t.colors.textSavedRgb);
      },
      failed: (reason) => {
        failed = true;
        status(format(t.colors.notApplied, { reason }), 'warning');
        reading.reload();
      },
    });
    if (failed) return;
    if (shapeTool) {
      renderShapeColor(color, role);
    } else if (!component) {
      // 先显示新颜色，引擎改完版本一变就读回来（文字收到的是看到的颜色）
      const texts = new Set(paintable.filter((o) => o.type === 'text').map((o) => o.id));
      reading.show((info) => ({
        ...info,
        [role]: texts.has(info.id) ? { hex: color.hex } : color,
      }));
    }
  };

  // “无”：只有路径和形状工具有，规矩和属性面板一样（不能两样都无，直线没有填充）
  const canNone =
    shapeTool ||
    (!blocked &&
      target.kind === 'objects' &&
      target.texts.length === 0 &&
      Boolean(editor?.setPathStyle) &&
      read !== null);
  const other = role === 'fill' ? stroke : fill;
  const nonePressed = current.kind === 'none';
  const lacking = (side: PaintRole) =>
    (read ?? []).some((info) => (side === 'fill' ? info.fill : info.stroke) === null);
  const noneDisabled = shapeTool
    ? line || (!nonePressed && other.kind === 'none')
    : !nonePressed && lacking(role === 'fill' ? 'stroke' : 'fill');
  const toggleNone = () => {
    if (shapeTool) {
      editorStore
        .getState()
        .setShapeSettings(
          role === 'fill' ? { fillNone: !nonePressed } : { strokeNone: !nonePressed },
        );
      return;
    }
    // 再按一下：换回形状工具现在的颜色
    if (nonePressed) {
      commit(shapeSwatch(role));
      return;
    }
    const targets = (read ?? []).flatMap((info) =>
      (role === 'fill' ? info.fill : info.stroke) ? [info.id] : [],
    );
    reading.show((info) => ({ ...info, [role]: null }));
    editor!.setPathStyle!(targets, role === 'fill' ? { noFill: true } : { noStroke: true }, {
      failed: (reason) => {
        status(format(t.colors.notApplied, { reason }), 'warning');
        reading.reload();
      },
    });
  };

  const chip = (side: PaintRole, state: Chip) => {
    const shown =
      side === role && rendered ? rendered.hex : state.kind === 'color' ? state.color.hex : null;
    const label = format(t.colors.chip, {
      role: t.properties[side],
      color: side === role && preview?.scope === scope ? colorName(preview.color) : chipName(state),
    });
    const disabled = (line && side === 'fill') || (textOnly && side === 'stroke');
    return (
      <button
        type="button"
        className={`mg-colors-chip mg-colors-chip-${side}`}
        aria-pressed={side === role}
        aria-label={label}
        title={outdated && blocked ? blocked : label}
        disabled={disabled}
        onClick={() => editorStore.getState().setPaintRole(side)}
      >
        <span
          className={`mg-colors-paint${state.kind === 'none' && !shown ? ' mg-none' : ''}${
            !shown && state.kind !== 'none' ? ' mg-blank' : ''
          }`}
          style={
            shown ? (side === 'fill' ? { background: shown } : { borderColor: shown }) : undefined
          }
          aria-hidden
        />
        <span className="mg-colors-chip-label">{t.properties[side]}</span>
      </button>
    );
  };

  const shownName =
    preview?.scope === scope
      ? colorName(preview.color)
      : current.kind === 'color'
        ? colorName(current.color)
        : chipName(current);

  return (
    <PanelFrame className="mg-colors-panel" onKeyDown={keepButtonKeys}>
      <div className="mg-colors-head">
        <div className="mg-colors-chips" role="group" aria-label={t.colors.roleLabel}>
          {chip('fill', fill)}
          {textOnly ? null : chip('stroke', stroke)}
        </div>
        <div className="mg-colors-about">
          <span className="mg-colors-target">
            {shapeTool
              ? t.colors.targetShapeTool
              : format(t.colors.targetSelection, { n: objects.length })}
          </span>
          <span className="mg-colors-name">{shownName}</span>
        </div>
        {canNone ? (
          <StyleToggle
            label={role === 'fill' ? t.shapes.noFill : t.shapes.noStroke}
            pressed={nonePressed}
            disabled={noneDisabled}
            {...(noneDisabled ? { title: t.shapes.needPaint } : {})}
            onToggle={toggleNone}
          >
            {t.shapes.none}
          </StyleToggle>
        ) : null}
      </div>
      {blocked ? <p className="mg-props-hint mg-colors-blocked">{blocked}</p> : null}
      {textOnly ? <p className="mg-props-hint">{t.colors.textOnly}</p> : null}
      {editable && current.kind === 'mixed' ? (
        <p className="mg-props-hint">{t.colors.mixedHint}</p>
      ) : null}
      {editable ? (
        <ColorValues
          scope={scope}
          color={base}
          blank={current.kind !== 'color'}
          onPreview={(color) => setPreview(color ? { scope, color } : null)}
          onCommit={(color) => {
            // 问到过引擎看到的样子就用它
            const known =
              rendered?.known && preview && sameColor(preview.color, color) ? rendered.hex : null;
            commit(known ? { ...color, hex: known } : color);
          }}
        />
      ) : null}
      <DocumentColorsSection
        documentId={documentId}
        editor={editor}
        active={visible}
        disabledReason={outdated ? (blocked ?? undefined) : undefined}
        onPick={commit}
      />
    </PanelFrame>
  );
}
