import { FIELD_NAME_MAX_CHARS } from '@magpdf/protocol';
import type { ImageInfo } from '@magpdf/protocol';
import { Field, Icon } from '@magpdf/ui';
import { Fragment, useContext, useEffect, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { canvasRegistry } from '../../canvas/canvasController';
import { normalizeHex } from '../../document/componentParams';
import type { ComponentValues } from '../../document/components';
import type { StyleInfo, TextInfo } from '../../document/documentEditor';
import { evaluate } from '../../document/expression';
import { fieldsInOrder, hasBackdrop, isField } from '../../document/fieldOrder';
import { mockStyle } from '../../document/mockStyle';
import { layerLabel } from '../../document/objectLabel';
import { overflowText } from '../../document/textBox';
import { imageKindOf } from '../../document/types';
import type { PageObject, PageSnapshot } from '../../document/types';
import { ptToMm } from '../../geometry';
import { format, t } from '../../i18n';
import { turnReason, turnSelection } from '../../store/arrange';
import { planRelease, releaseClip } from '../../store/clipEdit';
import { selectedAnnots } from '../../store/annots';
import { canReadBarcode } from '../../store/barcodeReads';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { explodeBlocked, explodeForm } from '../../store/formExplode';
import { hasLockedObject } from '../../store/grouping';
import {
  exportOriginalBlocked,
  exportOriginalNote,
  originalsAvailable,
} from '../../store/exportOriginal';
import { editImageBlocked, isImageObject } from '../../store/imageEdit';
import {
  guardNativeCopy,
  isFrozenObject,
  tooNewReason,
  unmodifiableReason,
} from '../../store/pageAccess';
import { regenerateComponent } from '../../store/regenerate';
import { commandTitle } from '../commandHint';
import { overlayOnlyDetail } from '../DocumentBanner';
import { useEditorHost } from '../editorHost';
import { useTextNames } from '../textNames';
import { LengthField } from '../LengthField';
import { useScrub } from '../useScrub';
import { RatioLock } from '../RatioLock';
import { useSelectionBox } from '../useSelectionBox';
import { BarcodeChecks, FoundBarcodes } from './BarcodeSection';
import { ComponentParamsForm } from './ComponentParamsForm';
import { AnnotProperties } from './AnnotProperties';
import { objectTypeIcons } from './objectTypeIcons';
import { BlendModeSection } from './BlendMode';
import { CurrentPage } from './CurrentPage';
import { PathStyleSection } from './PathStyleSection';
import { ShellContext } from '../shellContext';
import { isSeamPart } from '../../document/objectLabel';
import { PanelFrame } from './PanelFrame';
import { PropertySection } from './PropertySection';
import { usePanelVisible } from './usePanelVisible';
import type { PanelVisibility } from './usePanelVisible';

const transformFields = [
  ['x', t.options.x],
  ['y', t.options.y],
  ['width', t.options.w],
  ['height', t.options.h],
] as const;

/** 属性面板：单个对象显示变换与组件参数；多选显示数量；空选显示提示。 */
export function PropertiesPanel({ api }: { readonly api?: PanelVisibility }) {
  const visible = usePanelVisible(api);
  const doc = useEditorStore(activeDocument);
  const host = useEditorHost();
  if (!doc) return <Empty />;
  // 批注、表单域和对象不混选
  const annots = selectedAnnots(doc);
  if (annots) return <AnnotProperties doc={doc} selected={annots} />;
  // 选中一个大编组时有几千个
  const wanted = new Set(doc.selection);
  const objects = doc.snapshot.pages.flatMap((page) =>
    page.objects.filter((o) => wanted.has(o.id)).map((o) => ({ page, o })),
  );
  if (objects.length === 0) {
    return (
      <PanelFrame className="mg-properties-panel">
        <p className="mg-empty">{t.properties.noSelection}</p>
        <CurrentPage doc={doc} />
      </PanelFrame>
    );
  }
  // 只能叠加内容的页上，原有对象的属性只读，面板顶部说明原因（《交互设计》5.3）；新加的组件照样能改。
  // 连添加都不行的页上全部只读，说引擎给的原因；作者不许修改的文档同样全部只读
  const frozen = objects
    .filter(({ page, o }) => isFrozenObject(doc, page, o))
    .map(({ page }) => page);
  const blockedReason = frozen
    .map((page) => unmodifiableReason(doc, page))
    .find((reason) => reason !== null);
  // 锁定的（组里单独锁了一个、撤销又锁上了的）位置、大小、外观改不了；组件参数、字段名称照常能改
  const locked = hasLockedObject(
    doc,
    objects.map(({ o }) => o.id),
  );
  /** 面板顶上写的只读原因 */
  const readOnlyText =
    frozen.length > 0
      ? (blockedReason ?? t.overlayOnly.properties)
      : locked
        ? t.grouping.lockedProperties
        : undefined;
  const readOnly = readOnlyText ? (
    <p
      className="mg-props-readonly"
      title={frozen.length > 0 && !blockedReason ? overlayOnlyDetail(frozen) : undefined}
    >
      <Icon name="lock" size={12} /> {readOnlyText}
    </p>
  ) : null;
  // 选中的全是路径（不是组件）时能改外观；几个一起改，里面有别的对象时引擎整条不收，这里就不给改
  const appearance = objects.every(({ o }) => o.type === 'path' && !o.component) ? (
    <PathStyleSection
      // 换了选区重新读
      key={`${doc.snapshot.id}|${objects.map(({ o }) => o.id).join(' ')}`}
      ids={objects.map(({ o }) => o.id)}
      mockStyles={objects.map(({ o }) => mockStyle(o))}
      documentId={doc.snapshot.id}
      version={doc.snapshot.version}
      readOnly={frozen.length > 0 || locked}
      readOnlyReason={readOnlyText}
    />
  ) : null;
  // 不全是路径、又都能有混合模式的（文字、图像、内容组）：单独一节
  const blend =
    !appearance && objects.every(({ o }) => blendable(o)) ? (
      <BlendModeSection
        key={`blend|${doc.snapshot.id}|${objects.map(({ o }) => o.id).join(' ')}`}
        ids={objects.map(({ o }) => o.id)}
        documentId={doc.snapshot.id}
        version={doc.snapshot.version}
        readOnlyReason={readOnlyText}
      />
    ) : null;
  // 被别的形状剪切着的（裁剪过的图用裁剪那一套，不在这里说）：多一行“剪切”，能在这里去掉
  const shapeClipped = objects.filter(({ o }) => o.clipped && !o.cropped).map(({ o }) => o.id);
  const clip = shapeClipped.length > 0 ? <ClipSection doc={doc} ids={shapeClipped} /> : null;
  const transform = (
    <TransformSection
      doc={doc}
      component={objects.some(({ o }) => o.type === 'component')}
      explained={readOnly !== null}
    />
  );
  if (objects.length > 1) {
    return (
      <PanelFrame className="mg-properties-panel">
        {readOnly}
        <p className="mg-empty">
          {t.properties.multiSelection.replace('{n}', String(objects.length))}
        </p>
        {transform}
        {clip}
        {appearance}
        {blend}
      </PanelFrame>
    );
  }
  const entry = objects[0]!;
  const object = entry.o;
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
  // 只能叠加内容的页上原有的对象不能动，连添加都不行的页上哪个都不能动
  const frozenHere = isFrozenObject(doc, entry.page, object);
  const stuck = frozenHere || locked;
  // 更新版本的软件做的组件：参数全部只读，别的（变换、字段名称、顺序）照常
  const outdated = tooNewReason(object);
  return (
    <PanelFrame key={`${documentId}:${object.id}`} className="mg-properties-panel">
      <ObjectHead doc={doc} page={entry.page} object={object} visible={visible} />
      {readOnly}
      {object.component?.box?.overflow ? (
        <p className="mg-check-line mg-bad">{overflowText(object)}</p>
      ) : null}
      {object.type === 'form' && !object.ocrText ? (
        <FormFields doc={doc} objectId={object.id} />
      ) : null}
      {/* 放在组件参数上面：参数很长（有框的文本十几项），名称和顺序排在后面要滚下去才看得见 */}
      {isField(object) && hasBackdrop(entry.page) ? (
        <FieldSection
          // 名称变了（改完、撤销）输入框跟着换
          key={object.component?.field?.name ?? ''}
          page={entry.page}
          object={object}
          documentId={documentId}
          readOnly={frozenHere}
        />
      ) : null}
      {outdated !== null ? (
        <p className="mg-props-readonly mg-comp-outdated">
          <Icon name="lock" size={12} /> {outdated}
        </p>
      ) : null}
      {object.component?.modified && outdated === null ? (
        <div className="mg-comp-modified">
          <p className="mg-props-hint">{t.properties.modifiedNote}</p>
          <button
            type="button"
            className="mg-props-action"
            // 改不了参数的（整份不许修改、所在的页不让改）也重新生成不了，原因和面板顶上写的一样
            disabled={frozenHere}
            title={frozenHere ? (blockedReason ?? t.overlayOnly.properties) : undefined}
            onClick={() => regenerateComponent(editorStore, documentId, object.id, imageEditor)}
          >
            {t.properties.regenerate}
          </button>
        </div>
      ) : null}
      {object.component ? (
        <ComponentParamsForm
          // 参数变了（引擎重新生成之后、撤销之后）输入框跟着换成新的值
          key={JSON.stringify(object.component.values)}
          component={object.component}
          readOnly={frozenHere || outdated !== null}
          apply={applyComponent}
        />
      ) : null}
      {object.component && canReadBarcode(object) && imageEditor?.readBarcode ? (
        <BarcodeChecks doc={doc} objectId={object.id} />
      ) : null}
      {object.type === 'text' ? (
        <TextFields
          // 文档版本变了（改了字、撤销了）重新读一遍
          key={`${object.id}|${doc.snapshot.version}`}
          object={object}
          readOnly={stuck}
          documentId={documentId}
        />
      ) : null}
      {object.image || isImageObject(object) ? (
        <ImageSection
          key={`${object.image?.kind ?? ''}:${object.image?.opacity ?? ''}`}
          object={object}
          readOnly={stuck}
          setOpacity={setImageOpacity}
          editBlocked={editImageBlocked(doc, [object.id], imageEditor)}
          originalBlocked={exportOriginalBlocked(
            doc,
            [object.id],
            originalsAvailable(host, imageEditor),
          )}
        />
      ) : null}
      {clip}
      {transform}
      {object.component ? null : <FoundBarcodes doc={doc} objectId={object.id} />}
      {appearance}
      {object.component || object.type === 'component' || object.type === 'path' ? null : (
        <ColorFields
          // 文档版本变了（改了颜色、撤销了）重新读一遍
          key={`color|${object.id}|${doc.snapshot.version}`}
          object={object}
          readOnly={stuck}
          documentId={documentId}
        />
      )}
      {blend}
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

/** 单个对象时面板最上面：种类图标、名字（和图层面板里一样，文字对象是它的内容）、种类和页码。 */
function ObjectHead({
  doc,
  page,
  object,
  visible,
}: {
  readonly doc: DocumentState;
  readonly page: PageSnapshot;
  readonly object: PageObject;
  readonly visible: boolean;
}) {
  const host = useEditorHost();
  const textOf = useTextNames(doc, page, host?.documentEditor(doc.snapshot.id), visible);
  const name = layerLabel(object, textOf(object));
  return (
    <div className="mg-props-head">
      <span className="mg-props-object-icon">
        <Icon name={objectTypeIcons[object.type]} size={16} />
      </span>
      <div className="mg-props-identity">
        <h2 className="mg-props-name" title={name}>
          {name}
        </h2>
        <p className="mg-props-meta">
          {t.objectTypes[object.type]} · {format(t.layers.pageRow, { n: page.index + 1 })}
        </p>
      </div>
    </div>
  );
}

/**
 * 变换：选区的 X、Y、宽、高（和选项栏同一套输入框，多选时按整个选区的框算）、宽高等比的锁、绕中心再转多少度。
 * `component`：选区里有模拟文档的组件，大小由参数决定；`explained`：面板顶上已经写了锁定、只读的原因。
 */
function TransformSection({
  doc,
  component,
  explained,
}: {
  readonly doc: DocumentState;
  readonly component: boolean;
  readonly explained: boolean;
}) {
  const host = useEditorHost();
  const box = useSelectionBox(doc);
  const inSession = useEditorStore((s) => s.transform?.documentId === doc.snapshot.id);
  const documentId = doc.snapshot.id;
  const editor = host?.documentEditor(documentId);
  const unit = useEditorStore((s) => s.settings.unit);
  const turn = inSession ? t.transform.inSession : turnReason(doc, Boolean(editor));
  // 锁定、只读的原因面板顶上写过了，这里只写别的
  const note = explained
    ? undefined
    : (box.moveReason ?? (component ? t.properties.componentSizeHint : undefined));
  return (
    <PropertySection title={format(t.properties.transform, { unit })}>
      <div className="mg-transform-grid">
        {transformFields.map(([axis, label]) => {
          const size = axis === 'width' || axis === 'height';
          const reason = size ? box.sizeReason : box.moveReason;
          return (
            <Fragment key={axis}>
              <label className="mg-transform-field">
                <LengthField
                  caption={label}
                  label={label}
                  value={box.rect ? box.rect[axis] : null}
                  positive={size}
                  disabled={reason !== undefined}
                  title={reason}
                  onCommit={(value) => box.change(axis, value)}
                />
              </label>
              {axis === 'y' ? <span /> : null}
            </Fragment>
          );
        })}
        <RatioLock locked={box.ratio} fixed={box.ratioFixed} onChange={box.setRatio} />
        <label className="mg-transform-field mg-transform-angle">
          <RotateField
            caption={t.properties.rotation}
            disabled={turn !== null}
            title={turn ?? t.properties.rotateHint}
            onCommit={(degrees) => {
              // 正在编辑的文字先交掉，和别的修改一样
              canvasRegistry.get(documentId)?.commitTextEdit();
              turnSelection(editorStore, documentId, degrees, editor);
            }}
          />
        </label>
      </div>
      {note ? <p className="mg-props-hint">{note}</p> : null}
    </PropertySection>
  );
}

/**
 * 套打页上的字段（方案 10.6）：名称（回车或离开输入框生效，Esc 放弃），这一页里填写顺序排第几个。
 * 只能叠加内容的页上原有的组件改不了。
 */
function FieldSection({
  page,
  object,
  documentId,
  readOnly,
}: {
  readonly page: PageSnapshot;
  readonly object: PageObject;
  readonly documentId: string;
  readonly readOnly: boolean;
}) {
  const host = useEditorHost();
  const name = object.component?.field?.name ?? '';
  const [draft, setDraft] = useState(name);
  const fields = fieldsInOrder(page.objects);
  const commit = () => {
    const next = draft.replace(/\p{Cc}/gu, '').trim();
    setDraft(next);
    if (next === name || readOnly) return;
    const editor = host?.documentEditor(documentId);
    if (editor) editor.setField?.(object.id, next);
    else editorStore.getState().setFieldName(documentId, object.id, next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') commit();
    if (event.key === 'Escape') setDraft(name);
  };
  return (
    <PropertySection title={t.field.section}>
      <div className="mg-props-form mg-params-form">
        <label htmlFor="mg-field-name">{t.field.name}</label>
        <input
          id="mg-field-name"
          className="mg-input"
          maxLength={FIELD_NAME_MAX_CHARS}
          value={draft}
          disabled={readOnly}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
        />
        <span className="mg-props-label">{t.field.tabOrder}</span>
        <span className="mg-props-note">
          {format(t.field.position, {
            n: fields.findIndex((entry) => entry.id === object.id) + 1,
            count: fields.length,
          })}
        </span>
      </div>
    </PropertySection>
  );
}

/**
 * 内容组（Form XObject）：引擎改不了里面的对象，只能拆开，拆出来的对象和别的对象一样改。按钮在只能叠加内容的页上、
 * 模拟文档里是灰的；点了之后的进度、结果和拒绝的原因在状态栏上。
 */
function FormFields({ doc, objectId }: { readonly doc: DocumentState; readonly objectId: string }) {
  const host = useEditorHost();
  const documentId = doc.snapshot.id;
  const editor = host?.documentEditor(documentId);
  const reason = explodeBlocked(doc, [objectId], editor);
  return (
    <PropertySection title={t.objectTypes.form}>
      <button
        type="button"
        className="mg-props-action"
        disabled={reason !== null}
        title={commandTitle('object.explodeForm', reason)}
        onClick={() => {
          // 正在编辑的文字先交掉，和别的修改一样
          canvasRegistry.get(documentId)?.commitTextEdit();
          explodeForm(editorStore, documentId, objectId, editor);
        }}
      >
        {t.menuItems.explodeForm}
      </button>
      <p className="mg-props-hint">{t.form.explodeHint}</p>
    </PropertySection>
  );
}

/**
 * 剪切：`ids`（选中的里被形状剪切着的那些）只露出一部分，位置和大小按露出来的部分算。“去掉剪切”把藏着的部分
 * 露出来；不能做时灰着，悬停写原因。
 */
function ClipSection({
  doc,
  ids,
}: {
  readonly doc: DocumentState;
  readonly ids: readonly string[];
}) {
  const host = useEditorHost();
  const documentId = doc.snapshot.id;
  const editor = host?.documentEditor(documentId);
  const plan = planRelease(doc, ids, editor);
  return (
    <PropertySection title={t.clip.row}>
      <p className="mg-props-hint">{t.clip.partial}</p>
      <div className="mg-props-actions">
        <button
          type="button"
          className="mg-props-action"
          disabled={!plan.ok}
          title={commandTitle('object.releaseClip', plan.ok ? null : plan.reason)}
          onClick={() => {
            // 正在编辑的文字先交掉，和别的修改一样
            canvasRegistry.get(documentId)?.commitTextEdit();
            releaseClip(editorStore, documentId, ids, editor);
          }}
        >
          {t.menuItems.releaseClip}
        </button>
      </div>
    </PropertySection>
  );
}

/**
 * 图片这一组。置入的图片有文件名、原始像素和置入后的分辨率（印章和签名多一项不透明度，30%–100%，回车或离开输入框后
 * 生效）；文件里原有的图片没有这些。下面是“裁剪图片…”“替换图片…”“导出原图…”（套打底图没有），裁过的写“已裁剪”。
 */
function ImageSection({
  object,
  readOnly,
  setOpacity,
  editBlocked,
  originalBlocked,
}: {
  readonly object: PageObject;
  readonly readOnly: boolean;
  readonly setOpacity: ((opacity: number) => void) | undefined;
  /** 这张图现在不能裁剪、替换的原因；能做是 null */
  readonly editBlocked: string | null;
  /** 现在不能导出原图的原因；能导出时是 null */
  readonly originalBlocked: string | null;
}) {
  // 测试里单独画属性面板时没有外壳，按钮是灰的
  const commands = useContext(ShellContext);
  const image: ImageInfo | undefined = object.image;
  const percent = image?.opacity == null ? null : Math.round(image.opacity * 100);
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
    <PropertySection title={t.components.items[image ? imageKindOf(image) : 'image']}>
      {image ? (
        <div className="mg-props-form mg-image-form">
          {image.name ? (
            <>
              <span className="mg-props-label">{t.imageEdit.fileName}</span>
              <span className="mg-props-note" title={image.name}>
                {image.name}
              </span>
            </>
          ) : null}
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
      ) : null}
      {bad ? (
        <p className="mg-check-line mg-bad" role="alert">
          <Icon name="close" size={12} /> {t.properties.imageOpacityRange}
        </p>
      ) : null}
      {image && image.dpi < 149.95 ? (
        <p className="mg-check-line mg-bad">{t.properties.imageLowDpi}</p>
      ) : null}
      {isImageObject(object) ? (
        <>
          {object.cropped ? <p className="mg-props-hint">{t.imageEdit.cropped}</p> : null}
          <div className="mg-props-actions">
            <button
              type="button"
              className="mg-props-action"
              disabled={editBlocked !== null || !commands}
              title={commandTitle('object.cropImage', editBlocked)}
              onClick={() => commands?.run('object.cropImage')}
            >
              {t.menuItems.cropImage}
            </button>
            <button
              type="button"
              className="mg-props-action"
              disabled={editBlocked !== null || !commands}
              title={commandTitle('object.replaceImage', editBlocked)}
              onClick={() => commands?.run('object.replaceImage')}
            >
              {t.menuItems.replaceImage}
            </button>
          </div>
          {/* 另起一行：面板窄时三个按钮排不下 */}
          <div className="mg-props-actions">
            <button
              type="button"
              className="mg-props-action"
              disabled={originalBlocked !== null || !commands}
              title={commandTitle(
                'object.exportOriginal',
                originalBlocked ?? exportOriginalNote(object),
              )}
              onClick={() => commands?.run('object.exportOriginal')}
            >
              {t.menuItems.exportOriginal}
            </button>
          </div>
          {isSeamPart(object) ? <p className="mg-props-hint">{t.imageEdit.seamPart}</p> : null}
        </>
      ) : null}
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
    // 输入法选字时的回车、Esc 是输入法的：不提交，也不放弃
    if (event.nativeEvent.isComposing) return;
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
          // 不许复制的文档：输入框里原有的文字也不让复制、剪切
          onCopy={(event) => guardNativeCopy(editorStore, documentId, event)}
          onCut={(event) => guardNativeCopy(editorStore, documentId, event)}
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
  caption,
  disabled,
  title,
  onCommit,
}: {
  readonly caption: string;
  readonly disabled: boolean;
  readonly title: string;
  readonly onCommit: (degrees: number) => void;
}) {
  const [text, setText] = useState('');
  const turn = (degrees: number | null) => {
    setText('');
    if (degrees === null || degrees % 360 === 0) return;
    onCommit(degrees);
  };
  const commit = () => turn(evaluate(text));
  const scrub = useScrub({
    value: evaluate(text) ?? 0,
    step: 1,
    decimals: 2,
    disabled,
    onScrub: (degrees) => setText(String(degrees)),
    onRelease: turn,
    onCancel: () => setText(''),
  });
  const field = (
    <span className="mg-mm-field" title={title}>
      <input
        className="mg-input"
        aria-label={t.properties.rotation}
        value={text}
        placeholder="0"
        inputMode="decimal"
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') commit();
          if (event.key === 'Escape') setText('');
        }}
        onBlur={() => setText('')}
      />
      <span className="mg-field-unit">°</span>
    </span>
  );
  return (
    <>
      <span aria-hidden {...scrub}>
        {caption}
      </span>
      {field}
    </>
  );
}

/** 可能有混合模式的对象：路径、文字、图像、内容组（组件、底图没有）。有没有最后看引擎给不给。 */
function blendable(object: PageObject): boolean {
  if (object.component || object.backdrop) return false;
  return ['path', 'text', 'image', 'form'].includes(object.type);
}

/**
 * 文字等的颜色（路径另有 {@link PathStyleSection}）：填充色能改（回车或离开输入框生效），描边色只显示。不填充也不
 * 描边的对象（图像等）不显示这一节。引擎打开的文档向引擎读，模拟文档用外观里的颜色。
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
