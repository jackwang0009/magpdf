import { useId, useRef, useState } from 'react';
import type { OverlayBase, OverlayBasePage } from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import type { Point } from '../geometry';
import { format, t } from '../i18n';
import type { OverlayHost } from './editorHost';
import {
  CROP_SIDES,
  checkCut,
  cropState,
  defaultCorrection,
  editCropText,
  mmText,
  parseInset,
  resultText,
} from './overlayCut';
import type { Correction, CropInsets, CropSide, CropState, Problem } from './overlayCut';
import { OverlayStage } from './OverlayStage';
import type { StageMode, StageZoom } from './OverlayStage';
import { PagePager } from './PagePager';
import { useModalDialog } from './useModalDialog';

const ZOOMS: readonly StageZoom[] = [1, 2, 4];

/**
 * “新建套打模板”（方案 10.6、《交互设计》6.7）：系统对话框里选好空白单据之后，在左边裁掉单据以外的部分、
 * 量两点，在右边定尺寸怎么校正，然后做出带底图的新文档。底图只在屏幕上显示、不打印。
 */
export function OverlayDialog({
  overlay,
  base,
  onCreated,
  onClose,
}: {
  readonly overlay: OverlayHost;
  /** 打开对话框前选好的文件 */
  readonly base: OverlayBase;
  /** 新文档建好并打开了 */
  readonly onCreated: () => void;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const ids = useId();

  const [file, setFile] = useState<{ readonly name: string; readonly page: OverlayBasePage }>({
    name: base.name,
    page: base.first,
  });
  const [mode, setMode] = useState<StageMode>('crop');
  const [zoom, setZoom] = useState<StageZoom>(1);
  const [crop, setCrop] = useState<CropState>(() => cropState());
  const [points, setPoints] = useState<readonly Point[]>([]);
  const [correction, setCorrection] = useState<Correction>(() => defaultCorrection(base.first));
  const [actualText, setActualText] = useState('');
  const [widthText, setWidthText] = useState('');
  /** 正在读的另一页（从 0 数） */
  const [pendingPage, setPendingPage] = useState<number | null>(null);
  /** 系统的选文件对话框开着 */
  const [picking, setPicking] = useState(false);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [createProblem, setCreateProblem] = useState<string | null>(null);
  /** 换页、换文件是异步的：只认最后一次的结果 */
  const turn = useRef(0);

  // 正在新建时对话框不能关
  useModalDialog(dialog, busy);

  const source = file.page;
  const page = { width: source.pageWidth, height: source.pageHeight };
  const check = checkCut({
    pageIndex: source.page,
    page,
    crop,
    points,
    correction,
    actualText,
    widthText,
  });
  const loading = pendingPage !== null || picking;
  const ready = check.cut !== null && !loading && !busy;

  /** 换了页、换了文件：裁剪和两个点是在原来那一页上定的，清掉。 */
  function clearMarks() {
    setCrop(cropState());
    setPoints([]);
  }

  function changePage(index: number) {
    const mine = ++turn.current;
    setPendingPage(index);
    setLoadProblem(null);
    overlay.basePage(index).then(
      (next) => {
        if (mine !== turn.current) return;
        setFile((old) => ({ ...old, page: next }));
        clearMarks();
        setCreateProblem(null);
        setPendingPage(null);
      },
      (error: unknown) => {
        if (mine !== turn.current) return;
        setLoadProblem(format(t.overlayDialog.pageFailed, { reason: describeError(error) }));
        setPendingPage(null);
      },
    );
  }

  function pickAnother() {
    const mine = ++turn.current;
    setPendingPage(null);
    setPicking(true);
    setLoadProblem(null);
    overlay.pickBase().then(
      (next) => {
        if (mine !== turn.current) return;
        setPicking(false);
        // 取消了：接着用原来的文件
        if (!next) return;
        setFile({ name: next.name, page: next.first });
        clearMarks();
        setMode('crop');
        setZoom(1);
        setCorrection(defaultCorrection(next.first));
        setActualText('');
        setWidthText('');
        setCreateProblem(null);
      },
      (error: unknown) => {
        if (mine !== turn.current) return;
        setPicking(false);
        setLoadProblem(describeError(error));
      },
    );
  }

  /** 左边换成“量两点”时，右边跟着按两点校正。 */
  function chooseMode(next: StageMode) {
    setMode(next);
    if (next === 'measure') setCorrection('points');
  }

  /** 按两点校正时，左边跟着换成“量两点”。 */
  function chooseCorrection(next: Correction) {
    setCorrection(next);
    if (next === 'points') setMode('measure');
  }

  function create() {
    if (!ready || !check.cut) return;
    setBusy(true);
    setCreateProblem(null);
    overlay.create(check.cut).then(onCreated, (error: unknown) => {
      setCreateProblem(format(t.overlayDialog.createFailed, { reason: describeError(error) }));
      setBusy(false);
    });
  }

  /** 四边裁掉多少的一格。 */
  function cropField(side: CropSide) {
    return (
      <label key={side} className="mg-overlay-crop-field">
        <span>{t.cropBox.sides[side]}</span>
        <input
          type="text"
          inputMode="decimal"
          className="mg-overlay-number"
          data-side={side}
          aria-label={format(t.cropBox.sideName, { side: t.cropBox.sides[side] })}
          value={crop.texts[side]}
          disabled={busy}
          onChange={(event) => setCrop(editCropText(crop, side, event.currentTarget.value, page))}
          onBlur={() => normalize(side)}
          onKeyDown={(event) => {
            // 在裁剪的格子里按回车是定下这个数，不是新建
            if (event.key === 'Enter') {
              event.preventDefault();
              normalize(side);
            }
          }}
        />
      </label>
    );
  }

  /** 写对了的数换成一位小数的写法。 */
  function normalize(side: CropSide) {
    setCrop((now) =>
      parseInset(now.texts[side]) === now.insets[side]
        ? { ...now, texts: { ...now.texts, [side]: mmText(now.insets[side]) } }
        : now,
    );
  }

  const reason = (problem: Problem | null) =>
    problem ? (
      <p
        className={problem.missing ? 'mg-overlay-note' : 'mg-overlay-error'}
        {...(problem.missing ? {} : { role: 'alert' })}
      >
        {problem.text}
      </p>
    ) : null;

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-overlay-dialog"
      aria-label={t.overlayDialog.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">{t.overlayDialog.title}</header>
      {/* 不用浏览器自带的校验气泡 */}
      <form
        className="mg-overlay-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          create();
        }}
      >
        <div className="mg-overlay-body">
          <section className="mg-overlay-source">
            <div className="mg-overlay-row">
              <div className="mg-overlay-row" role="radiogroup" aria-label={t.overlayDialog.mode}>
                {(['crop', 'measure'] as const).map((value) => (
                  <label key={value} className="mg-overlay-option">
                    <input
                      type="radio"
                      name={`${ids}-mode`}
                      checked={mode === value}
                      disabled={busy}
                      onChange={() => chooseMode(value)}
                    />
                    <span>
                      {value === 'crop' ? t.overlayDialog.modeCrop : t.overlayDialog.modeMeasure}
                    </span>
                  </label>
                ))}
              </div>
              <div
                className="mg-overlay-row mg-overlay-zoom"
                role="radiogroup"
                aria-label={t.overlayDialog.zoom}
              >
                {ZOOMS.map((value) => (
                  <label key={value} className="mg-overlay-option">
                    <input
                      type="radio"
                      name={`${ids}-zoom`}
                      checked={zoom === value}
                      onChange={() => setZoom(value)}
                    />
                    <span>
                      {value === 1
                        ? t.overlayDialog.zoomFit
                        : format(t.overlayDialog.zoomTimes, { n: value })}
                    </span>
                  </label>
                ))}
              </div>
            </div>
            {source.pageCount > 1 ? (
              <PagePager
                page={pendingPage ?? source.page}
                count={source.pageCount}
                disabled={busy || picking}
                onChange={changePage}
                prefix="mg-overlay"
                labels={{
                  previous: t.overlayDialog.previousPage,
                  next: t.overlayDialog.nextPage,
                  atFirst: t.overlayDialog.atFirstPage,
                  atLast: t.overlayDialog.atLastPage,
                  page: t.overlayDialog.page,
                  total: t.overlayDialog.pageCount,
                }}
              />
            ) : null}
            <div className="mg-overlay-stage-area" aria-busy={loading}>
              <OverlayStage
                source={source}
                mode={mode}
                zoom={zoom}
                insets={crop.insets}
                onInsets={(insets: CropInsets) => setCrop(cropState(insets))}
                points={points}
                onPoints={setPoints}
                disabled={busy || loading}
              />
              {pendingPage !== null ? (
                <p className="mg-overlay-note" role="status">
                  {t.overlayDialog.loadingPage}
                </p>
              ) : null}
              {loadProblem ? (
                <p className="mg-overlay-error" role="alert">
                  {loadProblem}
                </p>
              ) : null}
            </div>
          </section>

          <section className="mg-overlay-controls">
            <div className="mg-overlay-file">
              <span className="mg-overlay-caption">{t.overlayDialog.file}</span>
              <span className="mg-overlay-file-name" title={file.name}>
                {file.name}
              </span>
              <button type="button" disabled={busy || picking} onClick={pickAnother}>
                {t.overlayDialog.changeFile}
              </button>
            </div>

            <fieldset className="mg-overlay-group" disabled={busy}>
              <legend>{t.overlayDialog.crop}</legend>
              <div className="mg-overlay-crop">
                {CROP_SIDES.map(cropField)}
                <span className="mg-overlay-unit">mm</span>
              </div>
              <button
                type="button"
                className="mg-overlay-reset mg-dialog-button"
                onClick={() => setCrop(cropState())}
              >
                {t.overlayDialog.resetCrop}
              </button>
              {reason(check.problems.crop)}
            </fieldset>

            <fieldset className="mg-overlay-group" disabled={busy}>
              <legend>{t.overlayDialog.correction}</legend>
              {source.sizeGuessed ? (
                <p className="mg-overlay-warning">{t.overlayDialog.sizeGuessed}</p>
              ) : null}
              <label className="mg-overlay-option">
                <input
                  type="radio"
                  name={`${ids}-correction`}
                  checked={correction === 'none'}
                  onChange={() => chooseCorrection('none')}
                />
                <span>{t.overlayDialog.correctionNone}</span>
              </label>
              <label className="mg-overlay-option">
                <input
                  type="radio"
                  name={`${ids}-correction`}
                  checked={correction === 'points'}
                  onChange={() => chooseCorrection('points')}
                />
                <span>{t.overlayDialog.correctionPoints}</span>
              </label>
              <div className="mg-overlay-detail">
                {check.measuredMm !== null ? (
                  <p className="mg-overlay-measured">
                    {format(t.overlayDialog.measured, { mm: mmText(check.measuredMm) })}
                  </p>
                ) : null}
                <label className="mg-overlay-field">
                  <span>{t.overlayDialog.actual}</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className="mg-overlay-number mg-overlay-actual"
                    aria-label={t.overlayDialog.actualName}
                    value={actualText}
                    onClick={() => chooseCorrection('points')}
                    onChange={(event) => {
                      setActualText(event.currentTarget.value);
                      chooseCorrection('points');
                    }}
                  />
                  <span className="mg-overlay-unit">mm</span>
                </label>
                {correction === 'points' ? reason(check.problems.correction) : null}
              </div>
              <label className="mg-overlay-option">
                <input
                  type="radio"
                  name={`${ids}-correction`}
                  checked={correction === 'width'}
                  onChange={() => chooseCorrection('width')}
                />
                <span>{t.overlayDialog.correctionWidth}</span>
              </label>
              <div className="mg-overlay-detail">
                <label className="mg-overlay-field">
                  <span>{t.overlayDialog.widthLabel}</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className="mg-overlay-number mg-overlay-width"
                    aria-label={t.overlayDialog.widthName}
                    value={widthText}
                    onClick={() => chooseCorrection('width')}
                    onChange={(event) => {
                      setWidthText(event.currentTarget.value);
                      chooseCorrection('width');
                    }}
                  />
                  <span className="mg-overlay-unit">mm</span>
                </label>
                {correction === 'width' ? reason(check.problems.correction) : null}
              </div>
            </fieldset>

            <div className="mg-overlay-result">
              <p aria-live="polite">{resultText(check)}</p>
              {reason(check.problems.size)}
            </div>
          </section>
        </div>

        <p className="mg-overlay-footnote">{t.overlayDialog.note}</p>
        {createProblem ? (
          <p className="mg-overlay-error mg-overlay-create-error" role="alert">
            {createProblem}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-overlay-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t.overlayDialog.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={!ready}>
            {busy ? t.overlayDialog.creating : t.overlayDialog.create}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
