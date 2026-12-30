import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ERROR_CODE } from '@magpdf/protocol';
import type { ImageCropInfo } from '@magpdf/protocol';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import { describeError, isRpcError } from '../engine/transport';
import { format, t } from '../i18n';
import { holdsBrowserShortcut } from './browserShortcuts';
import { CropStage, fitScale, STAGE_MARGIN, useViewSize } from './CropStage';
import {
  cropStart,
  fractionsOf,
  imageCropProblem,
  isWholeImage,
  sameCrop,
  visibleMm,
} from './imageCrop';
import type { CropStart } from './imageCrop';
import { MmInput } from './MmField';
import { CROP_SIDES, cropState, editCropText, mmText } from './overlayCut';
import type { CropSide, CropState, PageSize } from './overlayCut';
import { useModalDialog } from './useModalDialog';

type Loaded =
  | { readonly state: 'loading' }
  /** `refused`：是引擎说做不了（那句话写给用户看），不是读图出了错 */
  | { readonly state: 'failed'; readonly reason: string; readonly refused: boolean }
  | {
      readonly state: 'ready';
      readonly info: ImageCropInfo;
      /** 整张图在页面上的大小（pt），裁剪换算里的“页面” */
      readonly size: PageSize;
      readonly start: CropStart;
    };

/** 读图没成时写的话。引擎说做不了的（参数错误），那句话本来就是写给用户看的，原样写；别的前面交代是读图没成。 */
function loadFailure(error: unknown): { reason: string; refused: boolean } {
  if (isRpcError(error) && error.code === ERROR_CODE.E_INVALID_ARGUMENT) {
    return { reason: error.message, refused: true };
  }
  return {
    reason: format(t.imageCrop.loadFailed, { reason: describeError(error) }),
    refused: false,
  };
}

/** 回车就是“确定”：在格子里、框的手柄上、对话框本身上都算；在别的按钮上还是按那个按钮。 */
function confirmsOnEnter(event: ReactKeyboardEvent): boolean {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return false;
  const target = event.target;
  return !(target instanceof HTMLButtonElement) || target.dataset.handle !== undefined;
}

/**
 * “裁剪图片”（《交互设计》6.14）：左边整张图（连已经裁掉的部分，正着看），上面一个八个手柄的框，框外盖暗；右边四格
 * 毫米。打开时向引擎读图，确定后裁剪，做成了才关。裁掉的部分还在文件里，下次打开还能改、能恢复。
 */
export function ImageCropDialog({
  editor,
  objectId,
  clippedByShape = false,
  onClose,
}: {
  /** 这张图所在文档的修改入口 */
  readonly editor: DocumentEditor;
  readonly objectId: string;
  /** 图被别的形状剪切着（不是裁剪过的）：引擎说不能裁剪时，接着说先去掉剪切 */
  readonly clippedByShape?: boolean;
  readonly onClose: () => void;
}) {
  // 用打开时的那一个修改入口：外壳重画时换了对象也不重新读图
  const [entry] = useState(() => editor);
  const dialog = useRef<HTMLDialogElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const ids = useId();
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [crop, setCrop] = useState<CropState>(() => cropState());
  const [busy, setBusy] = useState(false);
  /** 上一次点“裁剪”没成的原因；改了框就收起来 */
  const [failure, setFailure] = useState<string | null>(null);
  // 正在裁剪时对话框不能关
  useModalDialog(dialog, busy);
  // 关掉以后焦点回到画布：浏览器会把它还给打开对话框的按钮，留在那儿的话按回车又开一遍。要写在 useModalDialog
  // 后面，等它关掉对话框之后才做
  useEffect(
    () => () => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    },
    [],
  );
  const viewSize = useViewSize(view);

  useEffect(() => {
    let current = true;
    const reading = entry.readImageCrop?.(objectId) ?? Promise.reject(new Error(t.host.cannotEdit));
    reading.then(
      (info) => {
        if (!current) return;
        const size = { width: info.sizePt[0], height: info.sizePt[1] };
        const start = cropStart(info.rect, size);
        setLoaded({ state: 'ready', info, size, start });
        setCrop(cropState(start.insets));
      },
      (error: unknown) => {
        if (current) setLoaded({ state: 'failed', ...loadFailure(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [entry, objectId]);

  // 读到图以后光标放进第一格
  const ready = loaded.state === 'ready';
  useEffect(() => {
    if (ready) dialog.current?.querySelector<HTMLInputElement>('input')?.focus();
  }, [ready]);

  const problem = ready ? imageCropProblem(crop, loaded.start, loaded.size) : null;
  /** 现在框里是哪一块；还没读到、有不对的地方时为 null */
  const rect = ready && !problem ? fractionsOf(loaded.start, crop.insets, loaded.size) : null;
  const changed = ready && rect !== null && !sameCrop(rect, loaded.start.rect);
  const canCrop = changed && !busy;
  /** “裁剪”灰着时停上去说的原因；正在裁的时候按钮上自己写着 */
  const whyNot = busy
    ? undefined
    : loaded.state === 'loading'
      ? t.imageCrop.loading
      : loaded.state === 'failed'
        ? loaded.reason
        : problem
          ? problem.text
          : changed
            ? undefined
            : t.imageCrop.unchanged;

  /** 框变了：上一次没裁成的原因不再适用。 */
  function change(next: (now: CropState) => CropState) {
    setFailure(null);
    setCrop(next);
  }

  function confirm() {
    if (!canCrop || rect === null) return;
    setBusy(true);
    setFailure(null);
    const feedback: EditFeedback = {
      done: onClose,
      failed: (message) => {
        setFailure(message);
        setBusy(false);
      },
    };
    if (entry.cropImage) {
      entry.cropImage(objectId, isWholeImage(rect) ? null : rect, feedback);
    } else {
      feedback.failed(t.host.cannotEdit);
    }
  }

  const help = `${ids}-help`;
  const keys = `${ids}-keys`;

  function picture() {
    if (loaded.state !== 'ready') {
      return loaded.state === 'loading' ? (
        <p className="mg-image-crop-message" role="status">
          {t.imageCrop.loading}
        </p>
      ) : (
        <p className="mg-image-crop-message mg-image-crop-failed" role="alert">
          {loaded.refused && clippedByShape
            ? `${loaded.reason}。${t.clip.cropFirst}`
            : loaded.reason}
        </p>
      );
    }
    const scale = fitScale(viewSize, loaded.size);
    return (
      <div className="mg-overlay-scroll">
        <div className="mg-overlay-pad" style={{ padding: STAGE_MARGIN }}>
          <CropStage
            stageRef={stage}
            page={loaded.size}
            width={loaded.size.width * scale}
            height={loaded.size.height * scale}
            src={`data:image/png;base64,${loaded.info.png}`}
            insets={crop.insets}
            onInsets={(insets) => change(() => cropState(insets))}
            disabled={busy}
            mode="crop"
            label={t.imageCrop.stage}
            describedBy={help}
            keysId={keys}
            tabIndex={-1}
          />
        </div>
      </div>
    );
  }

  function field(side: CropSide, size: PageSize) {
    return (
      <label key={side} className="mg-image-crop-field">
        <span>{t.cropBox.sides[side]}</span>
        <MmInput
          label={format(t.cropBox.sideName, { side: t.cropBox.sides[side] })}
          text={crop.texts[side]}
          disabled={busy}
          invalid={problem?.sides.includes(side) ?? false}
          onText={(text) => change((now) => editCropText(now, side, text, size))}
        />
      </label>
    );
  }

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-overlay-dialog mg-image-crop-dialog"
      aria-label={t.imageCrop.title}
      onKeyDown={(event) => {
        if (holdsBrowserShortcut(event)) event.preventDefault();
        event.stopPropagation();
        if (confirmsOnEnter(event)) {
          event.preventDefault();
          confirm();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">{t.imageCrop.title}</header>
      {/* 不用浏览器自带的校验气泡 */}
      <form
        className="mg-overlay-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          confirm();
        }}
      >
        <div className="mg-overlay-body">
          <section className="mg-overlay-source" aria-busy={loaded.state === 'loading'}>
            <div ref={view} className="mg-overlay-view">
              {picture()}
            </div>
            <p id={help} className="mg-overlay-hint">
              {t.imageCrop.stageHint}
            </p>
            <p id={keys} hidden>
              {t.cropBox.arrowKeys}
            </p>
          </section>

          <section className="mg-overlay-controls">
            {loaded.state === 'ready' ? (
              <fieldset className="mg-overlay-group" disabled={busy}>
                <legend>{t.imageCrop.insets}</legend>
                <div className="mg-image-crop-fields">
                  {CROP_SIDES.map((side) => field(side, loaded.size))}
                </div>
                <p className="mg-image-crop-size" aria-live="polite">
                  {rect
                    ? format(t.imageCrop.result, {
                        w: mmText(visibleMm(rect, loaded.size).width),
                        h: mmText(visibleMm(rect, loaded.size).height),
                      })
                    : t.imageCrop.resultUnknown}
                </p>
                {problem ? (
                  <p className="mg-overlay-error" role="alert">
                    {problem.text}
                  </p>
                ) : null}
                <button
                  type="button"
                  className="mg-overlay-reset mg-dialog-button"
                  onClick={() => change(() => cropState())}
                >
                  {t.imageCrop.restore}
                </button>
              </fieldset>
            ) : null}
            <p className="mg-overlay-note">{t.imageCrop.note}</p>
          </section>
        </div>

        {failure ? (
          <p className="mg-overlay-error mg-overlay-create-error" role="alert">
            {failure}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-overlay-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t.imageCrop.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={!canCrop} title={whyNot}>
            {busy ? t.imageCrop.cropping : t.imageCrop.crop}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
