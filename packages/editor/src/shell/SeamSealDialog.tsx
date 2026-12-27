import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { canvasRegistry } from '../canvas/canvasController';
import { IMAGE_FILE_ACCEPT, imageFileData } from '../document/imageFile';
import { imageSizeOfBase64 } from '../document/imageSize';
import type { ImageSize } from '../document/imageSize';
import { seamStripColumns, seamStripIndex, seamStripRect } from '../document/seamGeometry';
import { describeError } from '../engine/transport';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { editorStore, useEditorStore } from '../store/editorStore';
import { addBlockedOnPages } from '../store/pageAccess';
import { useEditorHost } from './editorHost';
import type { StampEntry, StampSource } from './editorHost';
import { StampPasswordDialog } from './panels/StampPasswordDialog';
import { StampThumbnail, stampLabel } from './panels/StampThumbnail';
import { buildSeamRequest, defaultSeamFields, evaluateSeamForm, mmText } from './seamSeal';
import type { SeamFormFields, SeamPlan } from './seamSeal';
import { useModalDialog } from './useModalDialog';

/** 选好的印章：来自印章库或者一个图片文件。 */
interface Stamp {
  readonly source: 'library' | 'file';
  /** 印章库里的编号；从文件选的没有 */
  readonly id?: string;
  /** 文件名（印章库里是印章的名字），记在盖上去的对象上 */
  readonly name: string;
  /** PNG 或 JPEG 的 Base64 */
  readonly data: string;
  /** 缩略图、预览用的 data URL */
  readonly url: string;
  /** 从文件头读出的像素尺寸；读不出时为 null（预览按正方形画，高度的检查交给引擎） */
  readonly size: ImageSize | null;
}

function makeStamp(
  source: Stamp['source'],
  name: string,
  mime: string,
  data: string,
  id?: string,
): Stamp {
  const size = imageSizeOfBase64(data);
  const type = size ? (size.format === 'png' ? 'image/png' : 'image/jpeg') : mime || 'image/png';
  return {
    source,
    ...(id === undefined ? {} : { id }),
    name,
    data,
    url: `data:${type};base64,${data}`,
    size,
  };
}

/** 预览里小页面的最大尺寸（CSS 像素）。 */
const PREVIEW_MAX_WIDTH = 190;
const PREVIEW_MAX_HEIGHT = 230;

/**
 * 「骑缝章」对话框（《组件参数定义》4.11、《交互设计》6.10）：选一枚印章，选盖在哪些页、哪一边、多宽、在什么位置，
 * 预览第一页上的那一条。确定后印章按页数切成竖条、每页盖一条，是一步可以撤销的修改。
 * 对话框开着时盖的是现在这份文档；盖的时候不能关，盖不成就留着，把引擎说的原因写在底部，改了再试。
 */
export function SeamSealDialog({
  documentId,
  onClose,
}: {
  readonly documentId: string;
  readonly onClose: () => void;
}) {
  const host = useEditorHost();
  const doc = useEditorStore((s) => s.documents[documentId]);
  const library = host?.stampLibrary;
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const rangeInput = useRef<HTMLInputElement>(null);
  const ids = useId();
  const pageCount = doc?.snapshot.pages.length ?? 0;
  const [fields, setFields] = useState<SeamFormFields>(() =>
    defaultSeamFields(pageCount, doc?.pageSelection ?? []),
  );
  const [entries, setEntries] = useState<readonly StampEntry[] | null>(null);
  const [libraryProblem, setLibraryProblem] = useState<string | null>(null);
  const [stamp, setStamp] = useState<Stamp | null>(null);
  /** 正在从印章库里读的那一枚 */
  const [reading, setReading] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** 选印章是异步的（读文件、读印章库）：只认最后选的那一次 */
  const pickTurn = useRef(0);
  /** 点了设了密码的一枚，密码框开着：输对了才算选中 */
  const [unlocking, setUnlocking] = useState<StampEntry | null>(null);
  /** 打开密码框的那一枚：密码框关了之后焦点回到它 */
  const unlockOpener = useRef<HTMLElement | null>(null);

  // 正在盖的时候对话框不能关
  useModalDialog(dialog, busy);

  useEffect(() => {
    if (unlocking) return;
    unlockOpener.current?.focus();
    unlockOpener.current = null;
  }, [unlocking]);

  // 文档关了（引擎重启之后没能重新载入），没什么可盖的了
  const gone = doc === undefined;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  useEffect(() => {
    if (!library) return undefined;
    let current = true;
    void library.list().then(
      (items) => {
        if (current) setEntries(items.filter((entry) => entry.kind === 'seal'));
      },
      (error: unknown) => {
        if (current) {
          setLibraryProblem(format(t.seam.libraryFailed, { reason: describeError(error) }));
          setEntries([]);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [library]);

  const pageSizes =
    doc?.snapshot.pages.map((page) => ({
      width: page.width,
      height: page.height,
    })) ?? [];
  const image = stamp?.size
    ? { pixelWidth: stamp.size.width, pixelHeight: stamp.size.height }
    : null;
  const plan = evaluateSeamForm(fields, pageSizes, image);
  const editor = host?.documentEditor(documentId);
  const ready = plan.ok && stamp !== null && editor?.placeSeamSeal !== undefined && !busy;

  /** 改填的东西；上一次盖不成的原因跟着作废，也许已经改对了。 */
  const change = (patch: Partial<SeamFormFields>) => {
    setFields((before) => ({ ...before, ...patch }));
    setProblem(null);
  };

  function selectLibraryStamp(entry: StampEntry, source: StampSource) {
    setStamp(makeStamp('library', source.name, source.mime, source.data, entry.id));
  }

  async function pickFromLibrary(entry: StampEntry, opener: HTMLElement) {
    if (!library || busy) return;
    if (entry.protected) {
      // 已经选着的这一枚（输过密码，图还在手上）不用再问，只是别的在途读取作废
      if (stamp?.source === 'library' && stamp.id === entry.id) {
        pickTurn.current++;
        setReading(null);
      } else {
        unlockOpener.current = opener;
        setUnlocking(entry);
      }
      return;
    }
    const turn = ++pickTurn.current;
    setProblem(null);
    setReading(entry.id);
    try {
      const source = await library.read(entry.kind, entry.id);
      if (turn === pickTurn.current) selectLibraryStamp(entry, source);
    } catch (error) {
      if (turn === pickTurn.current) {
        setProblem(format(t.seam.readFailed, { reason: describeError(error) }));
      }
    } finally {
      if (turn === pickTurn.current) setReading(null);
    }
  }

  /** 密码框点了确定：输对了这一枚才算选中，在途的别的读取作废。密码不对等抛给密码框自己写。 */
  async function unlock(entry: StampEntry, password: string | undefined) {
    if (!library) return;
    const source = await library.read(entry.kind, entry.id, password);
    pickTurn.current++;
    setReading(null);
    setProblem(null);
    selectLibraryStamp(entry, source);
  }

  async function pickFromFile(file: File) {
    const turn = ++pickTurn.current;
    setProblem(null);
    setReading(null);
    try {
      const data = await imageFileData(file);
      if (turn === pickTurn.current) setStamp(makeStamp('file', file.name, file.type, data));
    } catch (error) {
      if (turn === pickTurn.current) setProblem(describeError(error));
    }
  }

  function stampIt() {
    if (!ready || !stamp || !editor?.placeSeamSeal) return;
    const request = buildSeamRequest(fields, plan, stamp);
    if (!request) return;
    // 要盖的页里有连添加都不行的：一页也不盖（缺一页就对不上缝），说是哪几页
    const state = editorStore.getState();
    const blocked = addBlockedOnPages(state.documents[documentId], request.pages);
    if (blocked !== null) {
      state.setStatusMessage(blocked, 'warning');
      setProblem(blocked);
      return;
    }
    setBusy(true);
    setProblem(null);
    editor.placeSeamSeal(request, {
      done: ({ pages }) => {
        const state = editorStore.getState();
        state.noteComponentUsed('seamseal');
        state.setStatusMessage(format(t.seam.done, { n: pages }));
        // 画布翻到（已经在的话就停在）第一个盖的页，那一页上的那一条由修改入口选中
        const first = request.pages[0];
        if (first !== undefined && state.documents[documentId]?.currentPage !== first) {
          state.setCurrentPage(documentId, first);
          canvasRegistry.get(documentId)?.scrollToPage(first);
        }
        onClose();
      },
      failed: (message) => {
        setBusy(false);
        setProblem(message);
      },
    });
  }

  const rangeProblem = plan.problems.range;
  const widthProblem = plan.problems.width;
  const topProblem = plan.problems.top;

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-template-dialog mg-seam-dialog"
      aria-label={t.seam.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">{t.seam.title}</header>
      {/* 不用浏览器自带的校验气泡：填得不对时用下面的中文提示 */}
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          stampIt();
        }}
      >
        <div className="mg-seam-body">
          <div className="mg-seam-settings">
            <div className="mg-seam-row" role="group" aria-labelledby={`${ids}-stamp`}>
              <span id={`${ids}-stamp`} className="mg-seam-caption">
                {t.seam.stamp}
              </span>
              <div className="mg-seam-control">
                {library ? (
                  entries === null ? (
                    <p className="mg-seam-note">{t.seam.libraryLoading}</p>
                  ) : entries.length === 0 ? (
                    <p className="mg-seam-note">{t.seam.libraryEmpty}</p>
                  ) : (
                    <ul className="mg-seam-library" aria-label={t.seam.libraryLabel}>
                      {entries.map((entry) => (
                        <li key={entry.id}>
                          <button
                            type="button"
                            className="mg-seam-stamp"
                            aria-pressed={
                              reading !== null
                                ? reading === entry.id
                                : stamp?.source === 'library' && stamp.id === entry.id
                            }
                            title={stampLabel(entry)}
                            aria-label={entry.protected ? stampLabel(entry) : undefined}
                            disabled={busy}
                            onClick={(event) => void pickFromLibrary(entry, event.currentTarget)}
                          >
                            <StampThumbnail entry={entry} className="mg-seam-stamp-thumb" />
                            <span className="mg-seam-stamp-name">{entry.name}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
                ) : null}
                {libraryProblem ? (
                  <p className="mg-seam-note mg-seam-bad" role="alert">
                    {libraryProblem}
                  </p>
                ) : null}
                <div className="mg-seam-file">
                  <button
                    type="button"
                    className="mg-seam-file-button mg-dialog-button"
                    disabled={busy}
                    onClick={() => fileInput.current?.click()}
                  >
                    {t.seam.chooseFile}
                  </button>
                  {stamp?.source === 'file' ? (
                    <>
                      <img
                        className="mg-seam-file-thumb"
                        src={stamp.url}
                        alt=""
                        draggable={false}
                      />
                      <span className="mg-seam-file-name" title={stamp.name}>
                        {stamp.name}
                      </span>
                    </>
                  ) : null}
                </div>
                <input
                  ref={fileInput}
                  hidden
                  type="file"
                  accept={IMAGE_FILE_ACCEPT}
                  aria-label={t.seam.chooseFile}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) void pickFromFile(file);
                  }}
                />
              </div>
            </div>

            <div className="mg-seam-row" role="radiogroup" aria-labelledby={`${ids}-range`}>
              <span id={`${ids}-range`} className="mg-seam-caption">
                {t.seam.pages}
              </span>
              <div className="mg-seam-control">
                <div className="mg-seam-choices">
                  <div className="mg-seam-choice">
                    <label>
                      <input
                        type="radio"
                        name={`${ids}-range`}
                        checked={fields.rangeMode === 'all'}
                        disabled={busy}
                        onChange={() => change({ rangeMode: 'all' })}
                      />
                      <span>{format(t.seam.rangeAll, { n: pageCount })}</span>
                    </label>
                  </div>
                  <div className="mg-seam-choice">
                    <label>
                      <input
                        type="radio"
                        name={`${ids}-range`}
                        checked={fields.rangeMode === 'custom'}
                        disabled={busy}
                        onChange={() => {
                          change({ rangeMode: 'custom' });
                          rangeInput.current?.focus();
                        }}
                      />
                      <span>{t.seam.rangeCustom}</span>
                    </label>
                    <input
                      ref={rangeInput}
                      type="text"
                      className="mg-seam-range"
                      aria-label={t.seam.rangeInput}
                      aria-invalid={fields.rangeMode === 'custom' && rangeProblem !== undefined}
                      placeholder={t.seam.rangePlaceholder}
                      value={fields.rangeText}
                      disabled={busy}
                      onClick={() => {
                        if (fields.rangeMode !== 'custom') change({ rangeMode: 'custom' });
                      }}
                      onChange={(event) =>
                        change({ rangeText: event.currentTarget.value, rangeMode: 'custom' })
                      }
                    />
                  </div>
                </div>
                {rangeProblem ? (
                  <p className="mg-seam-problem" role="alert">
                    {rangeProblem}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="mg-seam-row" role="radiogroup" aria-labelledby={`${ids}-edge`}>
              <span id={`${ids}-edge`} className="mg-seam-caption">
                {t.seam.edge}
              </span>
              <div className="mg-seam-control">
                {(['right', 'left'] as const).map((edge) => (
                  <label key={edge} className="mg-seam-option">
                    <input
                      type="radio"
                      name={`${ids}-edge`}
                      checked={fields.edge === edge}
                      disabled={busy}
                      onChange={() => change({ edge })}
                    />
                    <span>{edge === 'right' ? t.seam.edgeRight : t.seam.edgeLeft}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="mg-seam-row">
              <label htmlFor={`${ids}-width`} className="mg-seam-caption">
                {t.seam.width}
              </label>
              <div className="mg-seam-control">
                <input
                  id={`${ids}-width`}
                  type="number"
                  className="mg-seam-number"
                  step="any"
                  value={fields.width}
                  aria-invalid={widthProblem !== undefined}
                  disabled={busy}
                  onChange={(event) => change({ width: event.currentTarget.value })}
                />
                <span className="mg-seam-unit">mm</span>
                {widthProblem ? (
                  <p className="mg-seam-problem" role="alert">
                    {widthProblem}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="mg-seam-row" role="group" aria-labelledby={`${ids}-position`}>
              <span id={`${ids}-position`} className="mg-seam-caption">
                {t.seam.position}
              </span>
              <div className="mg-seam-control">
                <label className="mg-seam-option">
                  <input
                    type="checkbox"
                    checked={fields.centered}
                    disabled={busy}
                    onChange={(event) => change({ centered: event.currentTarget.checked })}
                  />
                  <span>{t.seam.centered}</span>
                </label>
                {fields.centered ? null : (
                  <label className="mg-seam-option">
                    <span>{t.seam.top}</span>
                    <input
                      type="number"
                      className="mg-seam-number"
                      aria-label={t.seam.top}
                      min={0}
                      step="any"
                      value={fields.top}
                      aria-invalid={topProblem !== undefined}
                      disabled={busy}
                      onChange={(event) => change({ top: event.currentTarget.value })}
                    />
                    <span className="mg-seam-unit">mm</span>
                  </label>
                )}
                {topProblem ? (
                  <p className="mg-seam-problem" role="alert">
                    {topProblem}
                  </p>
                ) : null}
                {plan.problems.fit ? (
                  <p className="mg-seam-problem" role="alert">
                    {plan.problems.fit}
                  </p>
                ) : null}
              </div>
            </div>
          </div>
          <SeamPreview fields={fields} plan={plan} stamp={stamp} pageSizes={pageSizes} />
        </div>
        {problem ? (
          <p className="mg-template-error" role="alert">
            {problem}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-template-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t.seam.cancel}
          </button>
          <button
            type="submit"
            className="mg-primary"
            disabled={!ready}
            title={stamp === null ? t.seam.needStamp : undefined}
          >
            {busy ? t.seam.stamping : t.seam.confirm}
          </button>
        </footer>
      </form>
      {/* 放在表单外面：密码框自己也是一张表单 */}
      {unlocking ? (
        <StampPasswordDialog
          mode="unlock"
          name={unlocking.name}
          onSubmit={(change) => unlock(unlocking, change.current)}
          onClose={() => setUnlocking(null)}
        />
      ) : null}
    </dialog>
  );
}

/**
 * 预览：一张按第一个要盖的页的宽高比画的小页面，在所选的边上按比例画出第一条的位置（有印章图片时画图片对应的
 * 那一条，没有就是灰色占位）；下面一行说共几页、每条多宽，太窄时变成提醒，窄到引擎不收时是错误。
 */
function SeamPreview({
  fields,
  plan,
  stamp,
  pageSizes,
}: {
  readonly fields: SeamFormFields;
  readonly plan: SeamPlan;
  readonly stamp: Stamp | null;
  readonly pageSizes: readonly { readonly width: number; readonly height: number }[];
}) {
  const firstPage = plan.pages?.[0] ?? 0;
  const page = pageSizes[firstPage] ?? pageSizes[0] ?? { width: 595.28, height: 841.89 };
  const scale = Math.min(PREVIEW_MAX_WIDTH / page.width, PREVIEW_MAX_HEIGHT / page.height);
  const pageStyle = { width: page.width * scale, height: page.height * scale };
  const count = plan.pages?.length ?? 0;

  let strip: ReactNode = null;
  if (plan.widthMm !== null && count >= 2) {
    // 没选印章，或者读不出尺寸：按正方形的灰色占位画
    const pixelWidth = stamp?.size?.width ?? count * 100;
    const pixelHeight = stamp?.size?.height ?? pixelWidth;
    const stampWidth = mmToPt(plan.widthMm);
    const stampHeight = (stampWidth * pixelHeight) / pixelWidth;
    const index = seamStripIndex(fields.edge, 0, count);
    const [from] = seamStripColumns(pixelWidth, count, index);
    const rect = seamStripRect(
      { edge: fields.edge, count, stampWidth, stampHeight, pixelWidth },
      index,
      page,
      fields.centered || plan.topMm === null ? null : mmToPt(plan.topMm),
    );
    strip = (
      <div
        className="mg-seam-strip"
        data-edge={fields.edge}
        style={{
          left: rect.x * scale,
          top: rect.y * scale,
          width: rect.width * scale,
          height: rect.height * scale,
        }}
      >
        {stamp ? (
          <img
            src={stamp.url}
            alt=""
            draggable={false}
            style={{
              width: stampWidth * scale,
              height: stampHeight * scale,
              marginLeft: -(stampWidth * scale * from) / pixelWidth,
            }}
          />
        ) : null}
      </div>
    );
  }

  const summary = plan.problems.strip
    ? { text: plan.problems.strip, tone: 'error' }
    : plan.stripMm !== null && count >= 2
      ? plan.narrow
        ? { text: format(t.seam.narrow, { w: mmText(plan.stripMm) }), tone: 'warning' }
        : { text: format(t.seam.summary, { n: count, w: mmText(plan.stripMm) }), tone: 'normal' }
      : null;

  return (
    <figure className="mg-seam-preview" aria-label={t.seam.preview}>
      <div className="mg-seam-page" style={pageStyle}>
        {strip}
      </div>
      <figcaption
        className={`mg-seam-summary${
          summary?.tone === 'error'
            ? ' mg-seam-bad'
            : summary?.tone === 'warning'
              ? ' mg-seam-warn'
              : ''
        }`}
        aria-live="polite"
      >
        {summary?.text ?? ''}
      </figcaption>
    </figure>
  );
}
