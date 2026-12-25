import { Fragment, useEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { colorName, hexToRgb } from '../../document/colors';
import type { AppColor, PickedColorInfo } from '../../document/colors';
import { componentName } from '../../document/components';
import type { DocumentEditor } from '../../document/documentEditor';
import { groupLabel } from '../../document/objectLabel';
import { textStyleOf } from '../../document/textStyle';
import type { PageObject, PageSnapshot } from '../../document/types';
import { engineIds } from '../../engine/objectIds';
import { ptToMm } from '../../geometry';
import type { Rect } from '../../geometry';
import { format, t } from '../../i18n';
import { selectionFrame } from '../../store/arrange';
import { activeDocument, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { documentRestriction, readOnlyReason } from '../../store/pageAccess';
import { selectedObjects } from '../../store/paint';
import { lengthNumber, lengthWithUnit } from '../../units';
import type { LengthUnit } from '../../units';
import { cssPxPerPt } from '../../view/viewState';
import { overlayOnlyDetail } from '../DocumentBanner';
import { useEditorHost } from '../editorHost';
import { NumberSection } from './NumberSection';
import { PanelFrame } from './PanelFrame';
import { paperName } from './paperName';
import { useSelectionColors } from './useColorQueries';
import { usePanelVisible } from './usePanelVisible';
import type { PanelVisibility } from './usePanelVisible';

/** 指针停住这么久（ms）才取它下面的颜色。 */
export const CURSOR_COLOR_DELAY_MS = 200;

/**
 * 信息面板（方案 8.5）：光标坐标和光标下的颜色，原有文字的编号检查（{@link NumberSection}，后台查的结果），
 * 当前页的属性（{@link PageSection}），选中对象的底层信息。只读，不改文档；面板看不见时什么也不查。
 */
export function InfoPanel({ api }: { readonly api?: PanelVisibility }) {
  const visible = usePanelVisible(api);
  return <PanelFrame className="mg-info">{visible ? <Info /> : null}</PanelFrame>;
}

function Info() {
  const doc = useEditorStore(activeDocument);
  const host = useEditorHost();
  if (!doc) return <p className="mg-empty">{t.info.noDocument}</p>;
  const editor = host?.documentEditor(doc.snapshot.id);
  return (
    <>
      <CursorSection doc={doc} editor={editor} />
      <NumberSection doc={doc} editor={editor} />
      <PageSection doc={doc} />
      <ObjectSection doc={doc} editor={editor} />
    </>
  );
}

/** 一个键要取的东西：取到了、没取成。 */
type Loaded<T> = { readonly value: T } | { readonly failed: true };

/**
 * `key` 变了重新 `load`，停 `delay` ms 才开始（这期间又变了就不取了）；只认现在这个键的结果。`key` 为 null 时不取。
 * 还没有结果时是 null。
 */
function useLoaded<T>(key: string | null, load: () => Promise<T>, delay = 0): Loaded<T> | null {
  const [state, setState] = useState<{ readonly key: string; readonly result: Loaded<T> } | null>(
    null,
  );
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    if (key === null) return undefined;
    let live = true;
    const run = () => {
      latest.current().then(
        (value) => {
          if (live) setState({ key, result: { value } });
        },
        (error: unknown) => {
          console.error('信息面板读取失败', error);
          if (live) setState({ key, result: { failed: true } });
        },
      );
    };
    const timer = delay > 0 ? setTimeout(run, delay) : null;
    if (timer === null) run();
    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [key, delay]);
  return state !== null && state.key === key ? state.result : null;
}

/** 一组“名字 值”。 */
function Rows({ rows }: { readonly rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="mg-info-grid">
      {rows.map(([name, value]) => (
        <Fragment key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function Section({
  title,
  children,
  sectionRef,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly sectionRef?: Ref<HTMLElement>;
}) {
  return (
    <section ref={sectionRef} className="mg-info-section" aria-label={title}>
      <h3 className="mg-panel-caption">{title}</h3>
      {children}
    </section>
  );
}

/** 一个长度（pt）写成“12.30 mm · 34.87 pt”：第一个数按偏好设置的单位；单位就是 pt 时只写一个。 */
export function lengthText(pt: number, unit: LengthUnit = 'mm'): string {
  if (unit === 'pt') return lengthWithUnit(pt, unit);
  return format(t.info.length, { value: lengthNumber(pt, unit), unit, pt: pt.toFixed(2) });
}

/** 颜色的色彩空间和数值：RGB 写 0–255 和色值，别的照 {@link colorName}。 */
function colorText(color: AppColor): string {
  const rgb = color.original ? null : hexToRgb(color.hex);
  return rgb
    ? format(t.info.rgb, { values: rgb.join('/'), hex: color.hex.toUpperCase() })
    : colorName(color);
}

function Swatch({ color, note }: { readonly color: AppColor; readonly note?: string }) {
  return (
    <span className="mg-info-color">
      <span className="mg-colors-swatch" style={{ background: color.hex }} aria-hidden />
      <span>{note ? `${colorText(color)}（${note}）` : colorText(color)}</span>
    </span>
  );
}

/** 光标在页面上的位置（相对所在页左上角，页外相对当前页）和它下面的颜色。 */
function CursorSection({
  doc,
  editor,
}: {
  readonly doc: DocumentState;
  readonly editor: DocumentEditor | undefined;
}) {
  const pointer = useEditorStore((s) => s.pointer);
  const unit = useEditorStore((s) => s.settings.unit);
  const page = pointer ? doc.snapshot.pages[pointer.page] : undefined;
  const inside =
    pointer !== null &&
    page !== undefined &&
    pointer.x >= 0 &&
    pointer.y >= 0 &&
    pointer.x <= page.width &&
    pointer.y <= page.height;
  const scale = cssPxPerPt(doc.view.zoom) * (window.devicePixelRatio || 1);
  const key =
    inside && editor?.pickColor
      ? `${doc.snapshot.id}|${doc.snapshot.version}|${pointer.page}|${pointer.x}|${pointer.y}|${scale}`
      : null;
  const picked = useLoaded<PickedColorInfo>(
    key,
    () => editor!.pickColor!(pointer!.page, { x: pointer!.x, y: pointer!.y }, scale),
    CURSOR_COLOR_DELAY_MS,
  );
  let color: ReactNode = '—';
  if (picked && 'value' in picked) {
    const { color: seen, source } = picked.value;
    color = <Swatch color={seen} note={t.info.sources[source]} />;
  } else if (picked) {
    color = t.info.unreadable;
  }
  return (
    <Section title={t.info.cursor}>
      <Rows
        rows={[
          [t.info.page, pointer ? format(t.pages.row, { n: pointer.page + 1 }) : '—'],
          ['X', pointer ? lengthText(pointer.x, unit) : '—'],
          ['Y', pointer ? lengthText(pointer.y, unit) : '—'],
          [t.info.color, color],
        ]}
      />
    </Section>
  );
}

/** 页面尺寸（显示出来的宽 × 高）：按偏好设置的单位和 pt（单位就是 pt 时只写一遍）；对得上常用纸张时写名字。 */
function pageSizeText(page: PageSnapshot, unit: LengthUnit): string {
  const size =
    unit === 'pt'
      ? `${lengthNumber(page.width, unit)} × ${lengthWithUnit(page.height, unit)}`
      : format(t.info.pageSizeValue, {
          w: lengthNumber(page.width, unit),
          h: lengthNumber(page.height, unit),
          unit,
          wpt: page.width.toFixed(2),
          hpt: page.height.toFixed(2),
        });
  const paper = paperName(page.width, page.height);
  return paper === null ? size : format(t.info.pagePaper, { size, paper });
}

/** 可见区域（PDF 用户空间）：`[左, 下, 右, 上]`，mm。 */
function cropBoxText(box: readonly [number, number, number, number]): string {
  const [left, bottom, right, top] = box.map((value) => ptToMm(value).toFixed(2));
  return format(t.info.cropBoxValue, { left, bottom, right, top });
}

/** 已经滚过去的“页面属性”请求：面板重新挂载（切换工作区）时不再滚 */
let handledPageInfoRequest = 0;

/**
 * 当前页：第几页、多大、转了多少、可见区域、几个对象、能不能改（不能时写原因）。拿不到的行不写。画布右键的
 * “页面属性”滚到这里。
 */
function PageSection({ doc }: { readonly doc: DocumentState }) {
  const request = useEditorStore((s) => s.pageInfoRequest);
  const unit = useEditorStore((s) => s.settings.unit);
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (request <= handledPageInfoRequest) return;
    const element = section.current;
    const body = element?.closest('.mg-panel-body');
    if (!element || !body) return;
    handledPageInfoRequest = request;
    // 只滚面板自己（scrollIntoView 会连外面裁掉溢出的容器一起挪）
    body.scrollTop += element.getBoundingClientRect().top - body.getBoundingClientRect().top;
  }, [request]);

  const page = doc.snapshot.pages[doc.currentPage];
  if (!page) return null;

  const states = t.info.editableStates;
  // 页本身连添加都不行、整份文档不许修改的只能查看；只是改不了原有内容的能往上添加
  const blocked = readOnlyReason(page) ?? documentRestriction(doc, 'modify');
  // 引擎打开的页（有页面编号）没有结论时不能说可以修改
  const unchecked = page.key !== undefined && !doc.checkedPages?.has(page.key);
  const [editable, reason] =
    blocked !== null
      ? [states.viewOnly, blocked]
      : page.overlayOnly
        ? [states.addOnly, format(t.overlayOnly.onePage, { pages: page.index + 1 })]
        : [unchecked ? states.unchecked : states.full, null];
  // 识别文字层写上之后，扫描页就有文字层了
  const scan =
    page.scan === 'scan' && page.objects.some((object) => object.ocrText)
      ? 'scanWithText'
      : page.scan;

  const rows: (readonly [string, ReactNode])[] = [
    [
      t.info.pageNumber,
      format(t.info.pageOf, { n: page.index + 1, total: doc.snapshot.pages.length }),
    ],
    [t.info.pageSize, pageSizeText(page, unit)],
  ];
  if (page.rotate !== undefined) {
    rows.push([t.info.rotation, format(t.info.degrees, { n: page.rotate })]);
  }
  if (page.cropBox) rows.push([t.info.cropBox, cropBoxText(page.cropBox)]);
  rows.push([
    t.info.objects,
    page.unlisted ? t.info.objectsListing : format(t.info.objectCount, { n: page.objects.length }),
  ]);
  if (scan) rows.push([t.info.scanKind, t.info.scanKinds[scan]]);
  rows.push([t.info.editable, editable]);

  return (
    <Section title={t.info.pageSection} sectionRef={section}>
      <Rows rows={rows} />
      {reason !== null ? (
        <p className="mg-info-note" title={overlayOnlyDetail([page])}>
          {reason}
        </p>
      ) : null}
    </Section>
  );
}

function frameRows(rect: Rect, unit: LengthUnit): (readonly [string, ReactNode])[] {
  return [
    ['X', lengthText(rect.x, unit)],
    ['Y', lengthText(rect.y, unit)],
    [t.info.width, lengthText(rect.width, unit)],
    [t.info.height, lengthText(rect.height, unit)],
  ];
}

function ObjectSection({
  doc,
  editor,
}: {
  readonly doc: DocumentState;
  readonly editor: DocumentEditor | undefined;
}) {
  const unit = useEditorStore((s) => s.settings.unit);
  const objects = selectedObjects(doc.snapshot, doc.selection);
  const [first] = objects;
  if (!first) {
    return (
      <Section title={t.info.object}>
        <p className="mg-empty">{t.info.noSelection}</p>
      </Section>
    );
  }
  if (objects.length > 1) {
    const frame = selectionFrame(doc);
    return (
      <Section title={t.info.object}>
        <Rows
          rows={[
            [t.info.count, format(t.properties.multiSelection, { n: objects.length })],
            ...(frame && frame !== 'across' ? frameRows(frame.rect, unit) : []),
            // 整个编组一起设了不打印时，这里也说一声
            ...(objects.every(({ object }) => object.noPrint)
              ? [[t.info.printing, t.info.notPrinted] as const]
              : []),
          ]}
        />
        {frame === 'across' ? <p className="mg-info-note">{t.info.acrossPages}</p> : null}
      </Section>
    );
  }
  return (
    <Section title={t.info.object}>
      <ObjectDetails
        key={`${doc.snapshot.id}|${first.object.id}`}
        doc={doc}
        editor={editor}
        page={first.page}
        object={first.object}
      />
    </Section>
  );
}

/** 种类；组件写是哪种组件。 */
function kindText(object: PageObject): string {
  const type = t.objectTypes[object.type];
  if (object.component) return `${type} · ${componentName(object.component.kind)}`;
  return object.componentKind ? `${type} · ${t.componentKinds[object.componentKind]}` : type;
}

/** 在这一页上的叠放次序：从下往上数第几个；套打底图总在最下面，单说它不打印。 */
function stackingText(page: PageSnapshot, object: PageObject): string {
  if (object.backdrop) return t.info.stackingBackdrop;
  const at = page.objects.findIndex((entry) => entry.id === object.id);
  return format(t.info.stackingPosition, { n: at + 1, count: page.objects.length });
}

function ObjectDetails({
  doc,
  editor,
  page,
  object,
}: {
  readonly doc: DocumentState;
  readonly editor: DocumentEditor | undefined;
  readonly page: PageSnapshot;
  readonly object: PageObject;
}) {
  const unit = useEditorStore((s) => s.settings.unit);
  const version = doc.snapshot.version;
  const key = `${version}`;
  /** 原有的文字、路径才有得读：组件由参数决定，别的对象没有填充描边 */
  const plain = !object.component && (object.type === 'text' || object.type === 'path');
  const text = plain && object.type === 'text';
  const { colors } = useSelectionColors(
    doc.snapshot.id,
    editor,
    plain ? [object.id] : [],
    version,
    doc.colorEpoch ?? 0,
    true,
  );
  const detail = useLoaded(text && editor ? key : null, () => editor!.readText(object.id));
  const fontName = detail && 'value' in detail ? detail.value?.font : undefined;
  // 嵌入没嵌入在这一页的字体列表里按名字找
  const fonts = useLoaded(
    fontName !== undefined && editor?.documentFonts ? `${key}|${page.index}|${fontName}` : null,
    () => editor!.documentFonts!([page.index]),
  );

  const [engineId] = engineIds([object.id]);
  const rows: (readonly [string, ReactNode])[] = [
    [t.info.kind, kindText(object)],
    [t.info.id, engineId ?? object.id],
    ...frameRows(object.bbox, unit),
  ];

  if (text && detail) {
    if ('failed' in detail || !detail.value) {
      rows.push([t.info.font, t.info.unreadable]);
    } else {
      const { font, size } = detail.value;
      rows.push([t.info.font, font || t.fonts.unnamed]);
      rows.push([t.info.size, format(t.info.points, { n: Number(size.toFixed(2)) })]);
      if (fonts) {
        const states =
          'value' in fonts
            ? fonts.value
                .flatMap((entry) => entry.fonts)
                .filter((entry) => entry.name === font)
                .map((entry) => t.fonts.state[entry.state])
            : [];
        rows.push([
          t.info.embedded,
          states.length ? [...new Set(states)].join('、') : t.info.unreadable,
        ]);
      }
    }
  }
  if (object.component?.kind === 'text') {
    const style = textStyleOf(object.component.values);
    rows.push([t.info.font, style.font || t.info.autoFont]);
    rows.push([t.info.size, format(t.info.points, { n: style.size })]);
  }
  const info = colors?.[0];
  if (info) {
    const paint = (color: AppColor | null) => (color ? <Swatch color={color} /> : t.info.noPaint);
    rows.push([t.properties.fill, paint(info.fill)]);
    rows.push([t.properties.stroke, paint(info.stroke)]);
  }
  // 像素和分辨率只有置入的图片有；文件里原有的图片现有接口读不到
  if (object.image) {
    const { pixelWidth, pixelHeight, dpi } = object.image;
    rows.push([t.info.pixels, format(t.info.pixelSize, { w: pixelWidth, h: pixelHeight })]);
    rows.push([t.info.resolution, format(t.info.dpi, { n: Math.round(dpi) })]);
  }
  if (object.groups?.length) {
    rows.push([t.info.group, object.groups.map(groupLabel).join(' › ')]);
  }
  if (object.layer) rows.push([t.info.pdfLayer, object.layer]);
  rows.push([t.info.stacking, stackingText(page, object)]);
  if (object.noPrint) rows.push([t.info.printing, t.info.notPrinted]);
  return <Rows rows={rows} />;
}
