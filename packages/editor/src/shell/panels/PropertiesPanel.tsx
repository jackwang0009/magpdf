import type { ImageInfo } from '@magpdf/protocol';
import { Field, Icon } from '@magpdf/ui';
import { Fragment, useEffect, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import {
  CHECKBOX_LABEL_SIDES,
  CHECKBOX_STATES,
  checkComponent,
  DEFAULT_CHECKBOX_COLOR,
  DEFAULT_STAMP_BORDER,
  DEFAULT_STAMP_COLOR,
  QR_EC_LEVELS,
  resolveCheckbox,
  sizeLabel,
  STAMP_BORDERS,
  TEXT_STAMP_PRESETS,
} from '../../document/components';
import type { ComponentProblem, ComponentValues } from '../../document/components';
import { DATE_FORMATS, DEFAULT_DATE_FORMAT } from '../../document/dates';
import type { StyleInfo, TextInfo } from '../../document/documentEditor';
import { rectToRectMatrix, rotationMatrix } from '../../document/pageSpace';
import { imageKindOf } from '../../document/types';
import type { PageObject } from '../../document/types';
import { mmToPt, ptToMm } from '../../geometry';
import type { Rect } from '../../geometry';
import { format, t } from '../../i18n';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import { overlayOnlyDetail } from '../DocumentBanner';
import { useEditorHost } from '../editorHost';
import { MmField } from '../MmField';
import { objectTypeIcons } from './objectTypeIcons';
import { PanelFrame } from './PanelFrame';

const transformFields = [
  ['x', t.options.x],
  ['y', t.options.y],
  ['width', t.options.w],
  ['height', t.options.h],
] as const;

function PropertySection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="mg-property-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

/** 属性面板：单个对象显示变换与组件参数；多选显示数量；空选显示提示。 */
export function PropertiesPanel() {
  const doc = useEditorStore(activeDocument);
  const host = useEditorHost();
  if (!doc) return <Empty />;
  const objects = doc.snapshot.pages.flatMap((page) =>
    page.objects.filter((o) => doc.selection.includes(o.id)).map((o) => ({ page, o })),
  );
  if (objects.length === 0) {
    return (
      <PanelFrame className="mg-properties-panel">
        <p className="mg-empty">{t.properties.noSelection}</p>
      </PanelFrame>
    );
  }
  // 只能叠加内容的页上，原有对象的属性只读，面板顶部说明原因（《交互设计》5.3）；新加的组件照样能改
  const frozen = objects
    .filter(({ page, o }) => page.overlayOnly && !o.added)
    .map(({ page }) => page);
  const readOnly =
    frozen.length > 0 ? (
      <p className="mg-props-readonly" title={overlayOnlyDetail(frozen)}>
        <Icon name="lock" size={12} /> {t.overlayOnly.properties}
      </p>
    ) : null;
  if (objects.length > 1) {
    return (
      <PanelFrame className="mg-properties-panel">
        {readOnly}
        <p className="mg-empty">
          {t.properties.multiSelection.replace('{n}', String(objects.length))}
        </p>
      </PanelFrame>
    );
  }
  const entry = objects[0]!;
  const object = entry.o;
  const Parameters = object.component?.kind === 'checkbox' ? CheckboxFields : ComponentFields;
  const b = object.bbox;
  const documentId = doc.snapshot.id;
  const applyComponent = (values: Partial<ComponentValues>) => {
    const editor = host?.documentEditor(documentId);
    if (editor) editor.updateComponent(object.id, values);
    else editorStore.getState().updateComponent(documentId, object.id, values);
  };
  const imageEditor = host?.documentEditor(documentId);
  const setImageOpacity = imageEditor?.setImageOpacity
    ? (opacity: number) => imageEditor.setImageOpacity?.(object.id, opacity)
    : undefined;
  // 只能叠加内容的页上原有的对象不能动；组件的大小由参数（条高、字号）决定，拉伸会把条码、字形拉变形
  const frozenHere = Boolean(entry.page.overlayOnly && !object.added);
  const fixedSize = object.type === 'component';
  /** 把对象的外框改成 `next`（页面坐标，pt）：交给修改入口的是把原外框映到新外框的变换，撤销照常。 */
  const transformTo = (next: Rect) => {
    const editor = host?.documentEditor(documentId);
    if (editor) {
      editor.transformObjects([
        { page: entry.page.index, ids: [object.id], matrix: rectToRectMatrix(b, next) },
      ]);
    } else if (next.width === b.width && next.height === b.height) {
      editorStore.getState().moveObjects(documentId, [object.id], next.x - b.x, next.y - b.y);
    } else {
      editorStore.getState().resizeObjects(documentId, new Map([[object.id, next]]));
    }
  };
  return (
    <PanelFrame key={`${documentId}:${object.id}`} className="mg-properties-panel">
      <div className="mg-props-head">
        <span className="mg-props-object-icon">
          <Icon name={objectTypeIcons[object.type]} size={16} />
        </span>
        <div className="mg-props-identity">
          <h2 className="mg-props-name" title={object.name}>
            {object.name}
          </h2>
          <p className="mg-props-meta">
            {t.objectTypes[object.type]} · {format(t.layers.pageRow, { n: entry.page.index + 1 })}
          </p>
        </div>
      </div>
      {readOnly}
      {object.component ? (
        <Parameters
          // 参数变了（引擎重新生成之后、撤销之后）输入框跟着换成新的值
          key={JSON.stringify(object.component.values)}
          component={object.component}
          readOnly={frozenHere}
          apply={applyComponent}
        />
      ) : null}
      {object.type === 'text' ? (
        <TextFields
          // 文档版本变了（改了字、撤销了）重新读一遍
          key={`${object.id}|${doc.snapshot.version}`}
          object={object}
          readOnly={frozenHere}
          documentId={documentId}
        />
      ) : null}
      {object.image ? (
        <ImageFields
          key={`${object.image.kind}:${object.image.opacity ?? ''}`}
          image={object.image}
          readOnly={frozenHere}
          setOpacity={setImageOpacity}
        />
      ) : null}
      <PropertySection title={t.properties.transform}>
        <div className="mg-transform-grid">
          {transformFields.map(([axis, label]) => {
            const size = axis === 'width' || axis === 'height';
            return (
              <label key={axis} className="mg-transform-field">
                <span aria-hidden>{label}</span>
                <MmField
                  key={b[axis]}
                  label={label}
                  value={b[axis]}
                  positive={size}
                  disabled={frozenHere || (size && fixedSize)}
                  onCommit={(value) => {
                    const next = { ...b, [axis]: value };
                    if (object.image && axis === 'width' && b.width > 0) {
                      next.height *= value / b.width;
                    }
                    if (object.image && axis === 'height' && b.height > 0) {
                      next.width *= value / b.height;
                    }
                    transformTo(next);
                  }}
                />
              </label>
            );
          })}
          <label className="mg-transform-field mg-transform-angle">
            <span aria-hidden>{t.properties.rotation}</span>
            <RotateField
              disabled={frozenHere || !host?.documentEditor(documentId)}
              onCommit={(degrees) =>
                host?.documentEditor(documentId)?.transformObjects([
                  {
                    page: entry.page.index,
                    ids: [object.id],
                    matrix: rotationMatrix(
                      { x: b.x + b.width / 2, y: b.y + b.height / 2 },
                      degrees,
                    ),
                  },
                ])
              }
            />
          </label>
        </div>
        {fixedSize && !frozenHere ? (
          <p className="mg-props-hint">{t.properties.componentSizeHint}</p>
        ) : null}
      </PropertySection>
      {object.component || object.type === 'component' ? null : (
        <ColorFields
          // 文档版本变了（改了颜色、撤销了）重新读一遍
          key={`color|${object.id}|${doc.snapshot.version}`}
          object={object}
          readOnly={frozenHere}
          documentId={documentId}
        />
      )}
      {object.appearance?.kind === 'barcode' && !object.component ? (
        <PropertySection title={t.properties.componentParams}>
          <div className="mg-props-grid">
            <label>{t.properties.codeType}</label>
            <Field value="Code 128" />
            <label>{t.properties.content}</label>
            <Field value={object.appearance.content} mono />
            <label>{t.properties.moduleWidth}</label>
            <Field value="0.375" unit="mm" />
            <label>{t.properties.barHeight}</label>
            <Field value={ptToMm(object.appearance.barHeight).toFixed(2)} unit="mm" />
            <label>{t.properties.quietZone}</label>
            <span className="mg-props-note">{t.properties.quietZoneAuto}</span>
          </div>
          <p className="mg-check-line">
            <Icon name="check" size={12} /> {t.properties.readbackPassed}
          </p>
          <p className="mg-check-line">
            <Icon name="check" size={12} /> {t.properties.sizeChecksPassed}
          </p>
        </PropertySection>
      ) : null}
      {object.appearance?.kind === 'stamp' && !object.component ? (
        <PropertySection title={t.properties.componentParams}>
          <div className="mg-props-grid">
            <label>{t.properties.content}</label>
            <Field value={object.appearance.text} />
            <label>{t.properties.rotation}</label>
            <Field value={`${object.appearance.angle}°`} />
          </div>
        </PropertySection>
      ) : null}
    </PanelFrame>
  );
}

type ComponentFieldsProps = {
  readonly component: NonNullable<PageObject['component']>;
  readonly readOnly: boolean;
  readonly apply: (values: Partial<ComponentValues>) => void;
};

/**
 * 先检查置入组件的参数，再交给引擎重新生成。错误显示在同一节。
 */
function ComponentFields({ component, readOnly, apply }: ComponentFieldsProps) {
  const { kind, values } = component;
  const qr = kind === 'qr';
  const date = kind === 'date';
  const stamp = kind === 'textstamp';
  const multiline = qr || stamp;
  const initialSize = qr ? String(Number(ptToMm(values.size).toFixed(4))) : String(values.size);
  const initialColor = values.color ?? DEFAULT_STAMP_COLOR;
  const initialBorder = values.border ?? DEFAULT_STAMP_BORDER;
  const initialDateFormat = values.dateFormat ?? DEFAULT_DATE_FORMAT;
  const [content, setContent] = useState(values.content);
  const [size, setSize] = useState(initialSize);
  const [ecLevel, setEcLevel] = useState(values.ecLevel ?? 'M');
  const [color, setColor] = useState(initialColor);
  const [border, setBorder] = useState(initialBorder);
  const [dateFormat, setDateFormat] = useState(initialDateFormat);
  const [problem, setProblem] = useState<ComponentProblem | null>(null);
  const commit = (
    override: { content?: string; ecLevel?: string; border?: string; dateFormat?: string } = {},
  ) => {
    if (readOnly) return;
    const numericSize = Number(size);
    let nextSize = numericSize;
    if (qr) {
      nextSize = numericSize === Number(initialSize) ? values.size : mmToPt(numericSize);
    }
    const nextLevel = override.ecLevel ?? ecLevel;
    const nextColor = normalizeHex(color) ?? color;
    const nextBorder = override.border ?? border;
    const nextDateFormat = override.dateFormat ?? dateFormat;
    const next = {
      content: override.content ?? content,
      size: nextSize,
      ...(qr ? { ecLevel: nextLevel } : {}),
      ...(stamp ? { color: nextColor, border: nextBorder } : {}),
      ...(date ? { dateFormat: nextDateFormat } : {}),
    };
    const found = checkComponent(kind, next);
    setProblem(found);
    if (found) return;
    const changed: {
      content?: string;
      size?: number;
      ecLevel?: string;
      color?: string;
      border?: string;
      dateFormat?: string;
    } = {};
    if (next.content !== values.content) changed.content = next.content;
    if (next.size !== values.size) changed.size = next.size;
    if (qr && nextLevel !== (values.ecLevel ?? 'M')) changed.ecLevel = nextLevel;
    if (date && nextDateFormat !== initialDateFormat) changed.dateFormat = nextDateFormat;
    if (stamp) {
      setColor(nextColor);
      if (nextColor !== initialColor) changed.color = nextColor;
      if (nextBorder !== initialBorder) changed.border = nextBorder;
    }
    if (Object.keys(changed).length > 0) apply(changed);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (
      event.key === 'Enter' &&
      (event.currentTarget.tagName !== 'TEXTAREA' || event.ctrlKey || event.metaKey)
    ) {
      event.preventDefault();
      commit();
    }
    if (event.key === 'Escape') {
      setContent(values.content);
      setSize(initialSize);
      setEcLevel(values.ecLevel ?? 'M');
      setColor(initialColor);
      setBorder(initialBorder);
      setDateFormat(initialDateFormat);
      setProblem(null);
    }
  };
  const bad = (key: ComponentProblem['key']) => (problem?.key === key ? ' mg-bad' : '');
  return (
    <PropertySection title={t.properties.componentParams}>
      <div className={`mg-props-form${stamp ? ' mg-stamp-form' : ''}`}>
        {stamp ? (
          <>
            <label htmlFor="mg-stamp-preset">{t.textStamp.preset}</label>
            <select
              id="mg-stamp-preset"
              className="mg-input"
              value={TEXT_STAMP_PRESETS.find((preset) => preset.content === content)?.id ?? ''}
              disabled={readOnly}
              onChange={(event) => {
                const preset = TEXT_STAMP_PRESETS.find((entry) => entry.id === event.target.value);
                if (!preset) return;
                setContent(preset.content);
                commit({ content: preset.content });
              }}
            >
              <option value="" disabled>
                {t.textStamp.custom}
              </option>
              {TEXT_STAMP_PRESETS.map(({ id }) => (
                <option key={id} value={id}>
                  {t.textStamp.presets[id]}
                </option>
              ))}
            </select>
          </>
        ) : null}
        <label htmlFor="mg-comp-content">
          {date ? t.components.items.date : t.properties.content}
        </label>
        {multiline ? (
          <textarea
            id="mg-comp-content"
            className={`mg-input mg-component-content${bad('content')}`}
            value={content}
            disabled={readOnly}
            spellCheck={false}
            onChange={(event) => setContent(event.target.value)}
            onBlur={() => commit()}
            onKeyDown={onKeyDown}
          />
        ) : (
          <input
            id="mg-comp-content"
            className={`mg-input${kind === 'code128' ? ' mg-mono' : ''}${bad('content')}`}
            type={date ? 'date' : 'text'}
            min={date ? '0001-01-01' : undefined}
            max={date ? '9999-12-31' : undefined}
            value={content}
            disabled={readOnly}
            spellCheck={false}
            onChange={(event) => setContent(event.target.value)}
            onBlur={() => commit()}
            onKeyDown={onKeyDown}
          />
        )}
        {date ? (
          <>
            <label htmlFor="mg-comp-date-format">{t.properties.dateFormat}</label>
            <select
              id="mg-comp-date-format"
              className={`mg-input${bad('dateFormat')}`}
              value={dateFormat}
              disabled={readOnly}
              onChange={(event) => {
                const selected = event.target.value;
                setDateFormat(selected);
                commit({ dateFormat: selected });
              }}
            >
              {DATE_FORMATS.map((entry) => (
                <option key={entry}>{entry}</option>
              ))}
            </select>
          </>
        ) : null}
        <label htmlFor="mg-comp-size">{sizeLabel(kind)}</label>
        <span className="mg-props-number">
          <input
            id="mg-comp-size"
            className={`mg-input${bad('size')}`}
            type="number"
            step="any"
            value={size}
            disabled={readOnly}
            onChange={(event) => setSize(event.target.value)}
            onBlur={() => commit()}
            onKeyDown={onKeyDown}
          />
          <span className="mg-field-unit">{qr ? 'mm' : 'pt'}</span>
        </span>
        {qr ? (
          <>
            <label htmlFor="mg-comp-ec-level">{t.properties.ecLevel}</label>
            <select
              id="mg-comp-ec-level"
              className={`mg-input${bad('ecLevel')}`}
              value={ecLevel}
              disabled={readOnly}
              onChange={(event) => {
                const level = event.target.value;
                setEcLevel(level);
                commit({ ecLevel: level });
              }}
            >
              {QR_EC_LEVELS.map((level) => (
                <option key={level}>{level}</option>
              ))}
            </select>
          </>
        ) : null}
        {stamp ? (
          <>
            <label htmlFor="mg-stamp-color">{t.properties.colors}</label>
            <span className="mg-color-field">
              <span
                className="mg-color-swatch"
                style={{ background: normalizeHex(color) ?? initialColor }}
                aria-hidden
              />
              <input
                id="mg-stamp-color"
                className={`mg-input mg-mono${bad('color')}`}
                value={color}
                disabled={readOnly}
                spellCheck={false}
                onChange={(event) => setColor(event.target.value)}
                onBlur={() => commit()}
                onKeyDown={onKeyDown}
              />
            </span>
            <label htmlFor="mg-stamp-border">{t.textStamp.border}</label>
            <select
              id="mg-stamp-border"
              className={`mg-input${bad('border')}`}
              value={border}
              disabled={readOnly}
              onChange={(event) => {
                const style = event.target.value;
                setBorder(style);
                commit({ border: style });
              }}
            >
              {STAMP_BORDERS.map((style) => (
                <option key={style} value={style}>
                  {t.textStamp.borders[style]}
                </option>
              ))}
            </select>
          </>
        ) : null}
      </div>
      {problem ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {problem.message}
        </p>
      ) : (
        <p className="mg-props-hint">
          {multiline ? t.properties.multilineApplyHint : t.properties.applyHint}
        </p>
      )}
      {kind === 'text' || kind === 'code128' ? (
        <p className="mg-props-hint">
          {kind === 'text' ? t.properties.textNote : t.properties.barcodeNote}
        </p>
      ) : qr && !problem && values.size < mmToPt(0.3) ? (
        <p className="mg-props-hint">{t.properties.qrSizeHint}</p>
      ) : null}
    </PropertySection>
  );
}

/**
 * 置入的图片：原始像素和置入后的分辨率。印章和签名多一项不透明度（30%–100%），回车或离开输入框后生效。
 */
function ImageFields({
  image,
  readOnly,
  setOpacity,
}: {
  readonly image: ImageInfo;
  readonly readOnly: boolean;
  readonly setOpacity: ((opacity: number) => void) | undefined;
}) {
  const percent = image.opacity == null ? null : Math.round(image.opacity * 100);
  const [draft, setDraft] = useState(percent === null ? '' : String(percent));
  const [bad, setBad] = useState(false);
  const commit = () => {
    if (percent === null || readOnly || !setOpacity) return;
    const value = Number(draft);
    const valid = draft.trim() !== '' && value >= 30 && value <= 100;
    setBad(!valid);
    if (valid && value !== percent) setOpacity(value / 100);
  };
  return (
    <PropertySection title={t.components.items[imageKindOf(image)]}>
      <div className="mg-props-form mg-image-form">
        <span className="mg-props-label">{t.properties.imagePixels}</span>
        <Field value={`${image.pixelWidth} × ${image.pixelHeight}`} unit="px" />
        <span className="mg-props-label">{t.properties.imageDpi}</span>
        <Field value={image.dpi.toFixed(1)} unit="dpi" />
        {percent === null ? null : (
          <>
            <label htmlFor="mg-image-opacity">{t.properties.imageOpacity}</label>
            <span className="mg-props-number">
              <input
                id="mg-image-opacity"
                className={`mg-input${bad ? ' mg-bad' : ''}`}
                type="number"
                min={30}
                max={100}
                step={5}
                value={draft}
                disabled={readOnly || !setOpacity}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={commit}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commit();
                  } else if (event.key === 'Escape') {
                    setDraft(String(percent));
                    setBad(false);
                  }
                }}
              />
              <span className="mg-field-unit">%</span>
            </span>
          </>
        )}
      </div>
      {bad ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {t.properties.imageOpacityRange}
        </p>
      ) : null}
      {image.dpi < 149.95 ? (
        <p className="mg-check-line mg-bad">{t.properties.imageLowDpi}</p>
      ) : null}
    </PropertySection>
  );
}

function CheckboxFields({ component: { values }, readOnly, apply }: ComponentFieldsProps) {
  const options = resolveCheckbox(values.checkbox);
  const mm = (points: number) => String(Number(ptToMm(points).toFixed(4)));
  const initial = {
    content: values.content,
    size: mm(values.size),
    lineWidth: mm(options.lineWidth),
    fontSize: String(options.fontSize),
    state: options.state,
    labelSide: options.labelSide,
    color: values.color ?? DEFAULT_CHECKBOX_COLOR,
  };
  const [draft, setDraft] = useState(initial);
  const [problem, setProblem] = useState<ComponentProblem | null>(null);
  const commit = (next = draft) => {
    if (readOnly) return;
    const points = (text: string, before: string, original: number) =>
      Number(text) === Number(before) ? original : mmToPt(Number(text));
    const size = points(next.size, initial.size, values.size);
    const color = normalizeHex(next.color) ?? next.color;
    const checkbox = {
      state: next.state,
      labelSide: next.labelSide,
      lineWidth: points(next.lineWidth, initial.lineWidth, options.lineWidth),
      fontSize: Number(next.fontSize),
    };
    const found = checkComponent('checkbox', { content: next.content, size, color, checkbox });
    setProblem(found);
    if (found) return;
    setDraft({ ...next, color });
    const changedOptions = {
      ...(checkbox.state !== options.state ? { state: checkbox.state } : {}),
      ...(checkbox.labelSide !== options.labelSide ? { labelSide: checkbox.labelSide } : {}),
      ...(checkbox.lineWidth !== options.lineWidth ? { lineWidth: checkbox.lineWidth } : {}),
      ...(checkbox.fontSize !== options.fontSize ? { fontSize: checkbox.fontSize } : {}),
    };
    const changed: Partial<ComponentValues> = {
      ...(next.content !== values.content ? { content: next.content } : {}),
      ...(size !== values.size ? { size } : {}),
      ...(color !== initial.color ? { color } : {}),
      ...(Object.keys(changedOptions).length > 0 ? { checkbox: changedOptions } : {}),
    };
    if (Object.keys(changed).length > 0) apply(changed);
  };
  const update = (field: keyof typeof initial, value: string, immediate = false) => {
    const next = { ...draft, [field]: value };
    setDraft(next);
    if (immediate) commit(next);
  };
  const showLabel = Boolean(draft.content.trim());
  const dimensions = [
    { field: 'size', key: 'size', id: 'mg-checkbox-size', label: t.checkbox.boxSize, unit: 'mm' },
    {
      field: 'lineWidth',
      key: 'checkbox.lineWidth',
      id: 'mg-checkbox-line-width',
      label: t.checkbox.lineWidth,
      unit: 'mm',
    },
    {
      field: 'fontSize',
      key: 'checkbox.fontSize',
      id: 'mg-checkbox-font-size',
      label: t.properties.fontSize,
      unit: 'pt',
    },
  ] as const;
  const bad = (key: ComponentProblem['key']) => (problem?.key === key ? ' mg-bad' : '');
  return (
    <PropertySection title={t.properties.componentParams}>
      <div
        className="mg-props-form"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) commit();
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
            event.preventDefault();
            commit();
          } else if (event.key === 'Escape') {
            setDraft(initial);
            setProblem(null);
          }
        }}
      >
        <label htmlFor="mg-checkbox-state">{t.checkbox.state}</label>
        <select
          id="mg-checkbox-state"
          className={`mg-input${bad('checkbox.state')}`}
          value={draft.state}
          disabled={readOnly}
          onChange={(event) => update('state', event.target.value, true)}
        >
          {CHECKBOX_STATES.map((state) => (
            <option key={state} value={state}>
              {t.checkbox.states[state]}
            </option>
          ))}
        </select>
        <label htmlFor="mg-checkbox-content">{t.checkbox.label}</label>
        <input
          id="mg-checkbox-content"
          className={`mg-input${bad('content')}`}
          value={draft.content}
          disabled={readOnly}
          onChange={(event) => update('content', event.target.value)}
        />
        {showLabel ? (
          <>
            <label htmlFor="mg-checkbox-label-side">{t.checkbox.labelSide}</label>
            <select
              id="mg-checkbox-label-side"
              className={`mg-input${bad('checkbox.labelSide')}`}
              value={draft.labelSide}
              disabled={readOnly}
              onChange={(event) => update('labelSide', event.target.value, true)}
            >
              {CHECKBOX_LABEL_SIDES.map((side) => (
                <option key={side} value={side}>
                  {t.checkbox.sides[side]}
                </option>
              ))}
            </select>
          </>
        ) : null}
        {dimensions
          .filter(({ field }) => field !== 'fontSize' || showLabel)
          .map(({ field, key, id, label, unit }) => (
            <Fragment key={id}>
              <label htmlFor={id}>{label}</label>
              <span className="mg-props-number">
                <input
                  id={id}
                  className={`mg-input${bad(key)}`}
                  type="number"
                  step="any"
                  value={draft[field]}
                  disabled={readOnly}
                  onChange={(event) => update(field, event.target.value)}
                />
                <span className="mg-field-unit">{unit}</span>
              </span>
            </Fragment>
          ))}
        <label htmlFor="mg-checkbox-color">{t.properties.colors}</label>
        <span className="mg-color-field">
          <span
            className="mg-color-swatch"
            style={{ background: normalizeHex(draft.color) ?? initial.color }}
            aria-hidden
          />
          <input
            id="mg-checkbox-color"
            className={`mg-input mg-mono${bad('color')}`}
            value={draft.color}
            disabled={readOnly}
            spellCheck={false}
            onChange={(event) => update('color', event.target.value)}
          />
        </span>
      </div>
      {problem ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {problem.message}
        </p>
      ) : (
        <p className="mg-props-hint">{t.checkbox.applyHint}</p>
      )}
    </PropertySection>
  );
}

/**
 * 文字对象的文字（方案 5.2）：引擎打开的文档向引擎读，模拟文档用外观里的文字。回车或离开输入框时
 * 文字变了才交给引擎；字体由引擎按三级回退挑，换了字体时状态栏会说。
 */
function TextFields({
  object,
  readOnly,
  documentId,
}: {
  readonly object: PageObject;
  readonly readOnly: boolean;
  readonly documentId: string;
}) {
  const host = useEditorHost();
  const editor = host?.documentEditor(documentId) ?? null;
  const mock = object.appearance?.kind === 'text' ? object.appearance : null;
  const [info, setInfo] = useState<TextInfo | null | 'loading' | 'failed'>(() =>
    editor
      ? 'loading'
      : mock
        ? { content: mock.text, font: '', size: mock.fontSize, editable: true }
        : null,
  );
  const [content, setContent] = useState(typeof info === 'object' ? (info?.content ?? '') : '');
  const [empty, setEmpty] = useState(false);
  /** 已经交出去的文字：回车之后再离开输入框不再发一遍 */
  const [sent, setSent] = useState<string | null>(null);
  useEffect(() => {
    if (!editor) return;
    let current = true;
    editor.readText(object.id).then(
      (read) => {
        if (!current) return;
        setInfo(read);
        setContent(read?.content ?? '');
      },
      (error: unknown) => {
        console.error('读文字失败', error);
        if (current) setInfo('failed');
      },
    );
    return () => {
      current = false;
    };
  }, [editor, object.id]);
  if (info === null) return null;
  if (info === 'loading' || info === 'failed') {
    return (
      <PropertySection title={t.properties.text}>
        <p className="mg-props-hint">
          {info === 'loading' ? t.properties.textLoading : t.properties.textUnreadable}
        </p>
      </PropertySection>
    );
  }
  const locked = readOnly || !info.editable;
  const commit = () => {
    if (locked || content === info.content || content === sent) return;
    if (content.length === 0) {
      setEmpty(true);
      return;
    }
    setEmpty(false);
    setSent(content);
    if (editor) editor.setText(object.id, content);
    else editorStore.getState().setText(documentId, object.id, content);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') commit();
    if (event.key === 'Escape') {
      setContent(info.content);
      setEmpty(false);
    }
  };
  return (
    <PropertySection title={t.properties.text}>
      <div className="mg-props-form">
        <label htmlFor="mg-text-content">{t.properties.content}</label>
        <input
          id="mg-text-content"
          className={`mg-input${empty ? ' mg-bad' : ''}`}
          value={content}
          disabled={locked}
          spellCheck={false}
          onChange={(event) => setContent(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
        />
        <label>{t.properties.font}</label>
        <span className="mg-props-note">{info.font || '—'}</span>
        <label>{t.properties.fontSize}</label>
        <span className="mg-props-note">{`${Number(info.size.toFixed(2))} pt`}</span>
      </div>
      {empty ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {t.properties.textEmpty}
        </p>
      ) : info.reason ? (
        <p className="mg-props-hint">{info.reason}</p>
      ) : locked ? null : (
        <>
          <p className="mg-props-hint">{t.properties.applyHint}</p>
          <p className="mg-props-hint">{t.properties.textEditNote}</p>
        </>
      )}
    </PropertySection>
  );
}

/**
 * 旋转：不是“现在转了多少度”（路径的坐标直接写在内容里，说不清），而是“再转多少度”。输入角度回车，
 * 绕对象中心转过去（顺时针为正，和画布上旋转时标的一样），然后清空。写得不对的、0 度的不发。
 */
function RotateField({
  disabled,
  onCommit,
}: {
  readonly disabled: boolean;
  readonly onCommit: (degrees: number) => void;
}) {
  const [text, setText] = useState('');
  const commit = () => {
    const degrees = Number(text.replace(/[°\s]/g, ''));
    setText('');
    if (text.trim() === '' || !Number.isFinite(degrees) || degrees % 360 === 0) return;
    onCommit(degrees);
  };
  return (
    <span className="mg-mm-field" title={t.properties.rotateHint}>
      <input
        className="mg-input"
        aria-label={t.properties.rotation}
        value={text}
        placeholder="0"
        inputMode="decimal"
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
          if (event.key === 'Escape') setText('');
        }}
        onBlur={() => setText('')}
      />
      <span className="mg-field-unit">°</span>
    </span>
  );
}

/** 模拟文档的颜色：方块的填充和描边，文字、文字条的颜色。 */
function mockStyle(object: PageObject): StyleInfo {
  const look = object.appearance;
  if (look?.kind === 'rect') return { fill: look.fill ?? null, stroke: look.stroke ?? null };
  if (look?.kind === 'text' || look?.kind === 'textBars') return { fill: look.color, stroke: null };
  return { fill: null, stroke: null };
}

/** `#rrggbb` 或 `rrggbb`（大小写都行）规整成 `#rrggbb`；写得不对时为 null。 */
function normalizeHex(text: string): string | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(text.trim());
  return match ? `#${match[1]!.toLowerCase()}` : null;
}

/**
 * 颜色：填充色能改（回车或离开输入框生效），描边色只显示。不填充也不描边的对象（图像等）不显示这一节。
 * 引擎打开的文档向引擎读，模拟文档用外观里的颜色。
 */
function ColorFields({
  object,
  readOnly,
  documentId,
}: {
  readonly object: PageObject;
  readonly readOnly: boolean;
  readonly documentId: string;
}) {
  const host = useEditorHost();
  const editor = host?.documentEditor(documentId) ?? null;
  const [style, setStyle] = useState<StyleInfo | null>(() => (editor ? null : mockStyle(object)));
  const [fill, setFill] = useState(style?.fill ?? '');
  const [bad, setBad] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  useEffect(() => {
    if (!editor) return;
    let current = true;
    editor.readStyle(object.id).then(
      (read) => {
        if (!current) return;
        setStyle(read);
        setFill(read.fill ?? '');
      },
      (error: unknown) => console.error('读颜色失败', error),
    );
    return () => {
      current = false;
    };
  }, [editor, object.id]);
  if (!style || (!style.fill && !style.stroke)) return null;
  const commit = () => {
    if (readOnly || !style.fill) return;
    const color = normalizeHex(fill);
    if (!color) {
      setBad(true);
      return;
    }
    setBad(false);
    setFill(color);
    if (color === style.fill.toLowerCase() || color === sent) return;
    setSent(color);
    if (editor) editor.setFill([object.id], color);
    else editorStore.getState().setFill(documentId, [object.id], color);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') commit();
    if (event.key === 'Escape') {
      setFill(style.fill ?? '');
      setBad(false);
    }
  };
  return (
    <PropertySection title={t.properties.colors}>
      <div className="mg-props-form">
        {style.fill ? (
          <>
            <label htmlFor="mg-fill">{t.properties.fill}</label>
            <span className="mg-color-field">
              <span
                className="mg-color-swatch"
                style={{ background: normalizeHex(fill) ?? style.fill }}
                aria-hidden
              />
              <input
                id="mg-fill"
                className={`mg-input mg-mono${bad ? ' mg-bad' : ''}`}
                value={fill}
                disabled={readOnly}
                spellCheck={false}
                onChange={(event) => setFill(event.target.value)}
                onBlur={commit}
                onKeyDown={onKeyDown}
              />
            </span>
          </>
        ) : null}
        {style.stroke ? (
          <>
            <label>{t.properties.stroke}</label>
            <span className="mg-color-field mg-color-readonly">
              <span className="mg-color-swatch" style={{ background: style.stroke }} aria-hidden />
              <span className="mg-props-note mg-mono">{style.stroke}</span>
            </span>
          </>
        ) : null}
      </div>
      {bad ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {t.properties.colorInvalid}
        </p>
      ) : style.fill && !readOnly ? (
        <p className="mg-props-hint">{t.properties.colorNote}</p>
      ) : null}
    </PropertySection>
  );
}

function Empty() {
  return (
    <PanelFrame className="mg-properties-panel">
      <p className="mg-empty">{t.documents.none}</p>
    </PanelFrame>
  );
}
