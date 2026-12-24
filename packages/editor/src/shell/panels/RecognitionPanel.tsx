import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Icon, IconButton } from '@magpdf/ui';
import { canvasRegistry } from '../../canvas/canvasController';
import { autoOcrDone, findOcrMatches, ocrText, quadBounds, sameLineRef } from '../../document/ocr';
import type {
  OcrAutoState,
  OcrLanguage,
  OcrLine,
  OcrLineRef,
  OcrPageState,
} from '../../document/ocr';
import { describeError } from '../../engine/transport';
import { format, t } from '../../i18n';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import {
  addBlockedReason,
  documentRestriction,
  guardNativeCopy,
  permitted,
} from '../../store/pageAccess';
import { deskewBlocked, pageTilt } from '../../store/tilt';
import { useEditorHost } from '../editorHost';
import { deskewPages, pageAbilities, turnPages } from '../pageActions';
import type { PageTarget } from '../pageActions';
import { PanelFrame, PanelSearch } from './PanelFrame';

const LANGUAGES: readonly OcrLanguage[] = ['mixed', 'english'];

/** 已经处理过的 Ctrl+F：面板重新挂载（切换工作区）时不再抢焦点 */
let handledFindRequest = 0;

/**
 * 识别面板（方案 6.2、8.5）：识别当前页的文字，在识别出的文字里查找，复制。
 * 识别出的行列在下面，点一行在画布上标出它；查找命中的行在画布上高亮，Enter、Shift+Enter 换一处。
 * 文档里有扫描页时显示后台自动识别的进度，可以暂停、继续。
 */
export function RecognitionPanel() {
  const host = useEditorHost();
  const doc = useEditorStore(activeDocument);
  const language = useEditorStore((s) => s.ocrLanguage);
  const findRequest = useEditorStore((s) => s.ocrFindRequest);
  const findInput = useRef<HTMLSpanElement>(null);
  const [query, setQuery] = useState(doc?.ocrHighlight?.query ?? '');
  // 正在写文字层的页（`文档 id:页序号`），写完之前按钮不让再点
  const [writing, setWriting] = useState<string | null>(null);

  // 换了文档：查找框换成那份文档的查找词
  const documentId = doc?.snapshot.id ?? null;
  useEffect(() => {
    setQuery(
      documentId ? (editorStore.getState().documents[documentId]?.ocrHighlight?.query ?? '') : '',
    );
  }, [documentId]);

  // Ctrl+F：光标放进查找框
  useEffect(() => {
    if (findRequest <= handledFindRequest) return;
    const input = findInput.current?.querySelector('input');
    if (!input) return;
    handledFindRequest = findRequest;
    input.focus();
    input.select();
  }, [findRequest, documentId]);

  const matches = useMemo(() => findOcrMatches(doc?.ocr, query), [doc?.ocr, query]);

  if (!doc) {
    return (
      <PanelFrame>
        <p className="mg-empty">{t.ocr.noDocument}</p>
      </PanelFrame>
    );
  }
  const id = doc.snapshot.id;
  const canRecognize = Boolean(host?.recognizePage && host.documentEditor(id));
  const canWriteLayer = Boolean(host?.applyOcrLayer && host.documentEditor(id));
  const page = doc.currentPage;
  const state = doc.ocr?.[page];
  const hasLayer = doc.snapshot.pages[page]?.objects.some((object) => object.ocrText) ?? false;
  // 这一页连添加都不行时文字写不进文件：按钮灰着，下面说原因
  const layerBlocked = addBlockedReason(doc, page);
  const writingKey = `${id}:${page}`;
  const focus = doc.ocrHighlight?.focus ?? null;
  const focusAt = matches.findIndex((ref) => sameLineRef(ref, focus));

  const reveal = (ref: OcrLineRef | null, nextQuery: string) => {
    const store = editorStore.getState();
    if (!ref && nextQuery.length === 0) {
      store.setOcrHighlight(id, null);
      return;
    }
    store.setOcrHighlight(id, { query: nextQuery, focus: ref });
    if (!ref) return;
    const line = lineAt(store.documents[id]?.ocr?.[ref.page], ref.line);
    if (line) canvasRegistry.get(id)?.revealPageRect(ref.page, quadBounds(line.quad));
  };

  const search = (value: string) => {
    setQuery(value);
    const found = findOcrMatches(doc.ocr, value);
    // 从当前页起找第一处
    reveal(found.find((ref) => ref.page >= page) ?? found[0] ?? null, value);
  };

  const step = (direction: 1 | -1) => {
    if (matches.length === 0) return;
    const from = focusAt < 0 ? (direction === 1 ? -1 : 0) : focusAt;
    const next = (from + direction + matches.length) % matches.length;
    reveal(matches[next]!, query);
  };

  const recognize = () => {
    if (!host?.recognizePage) return;
    void host.recognizePage(id, page, language);
  };

  const writeLayer = () => {
    if (!host?.applyOcrLayer) return;
    setWriting(writingKey);
    void host.applyOcrLayer(id, page).finally(() => setWriting(null));
  };

  const copy = (lines: readonly OcrLine[]) => {
    // 识别出来的文字也是这份文档的内容：不许复制的先要权限密码，输对了接着复制这几行
    if (!permitted(editorStore, id, 'copy', () => copy(lines), { pages: [page] })) return;
    const store = editorStore.getState();
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard) {
      store.setStatusMessage(format(t.ocr.copyFailed, { reason: t.ocr.noClipboard }));
      return;
    }
    clipboard
      .writeText(ocrText(lines))
      .then(() => store.setStatusMessage(format(t.ocr.copied, { count: lines.length })))
      .catch((error: unknown) =>
        store.setStatusMessage(format(t.ocr.copyFailed, { reason: describeError(error) })),
      );
  };

  const lines = state?.status === 'done' ? state.lines : [];
  const onListKey = (event: ReactKeyboardEvent<HTMLOListElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && focus) {
      const line = lineAt(doc.ocr?.[focus.page], focus.line);
      if (line) {
        event.preventDefault();
        copy([line]);
      }
    }
  };

  return (
    <PanelFrame className="mg-ocr-panel">
      <div className="mg-ocr-controls">
        <label className="mg-ocr-language">
          <span>{t.ocr.language}</span>
          <select
            className="mg-input"
            value={language}
            onChange={(event) =>
              editorStore.getState().setOcrLanguage(event.target.value as OcrLanguage)
            }
          >
            {LANGUAGES.map((value) => (
              <option key={value} value={value}>
                {t.ocr.languages[value]}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="mg-ocr-button mg-ocr-primary"
          disabled={!canRecognize || state?.status === 'running'}
          onClick={recognize}
        >
          <Icon name="scan" size={14} />
          {state?.status === 'running' ? t.ocr.recognizing : t.ocr.recognize}
        </button>
      </div>
      {canRecognize ? (
        <p
          className={`mg-ocr-status${state?.status === 'failed' ? ' mg-ocr-error' : ''}`}
          role="status"
        >
          {statusText(page, state)}
        </p>
      ) : (
        <p className="mg-empty">{t.ocr.unavailable}</p>
      )}
      {state?.status === 'done' && state.stale ? (
        <p className="mg-ocr-stale">{t.ocr.stale}</p>
      ) : null}
      <TiltBar doc={doc} page={page} />
      {canRecognize && doc.ocrAuto && doc.ocrAuto.scanPages.length > 0 ? (
        <AutoProgress id={id} auto={doc.ocrAuto} pages={doc.ocr} />
      ) : null}
      <div
        className="mg-ocr-find"
        onKeyDown={(event) => {
          // 查找框里 Enter 换下一处，Shift+Enter 换上一处
          if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
        }}
      >
        <span ref={findInput} className="mg-ocr-find-input">
          <PanelSearch placeholder={t.ocr.find} value={query} onChange={search} />
        </span>
        <span className="mg-ocr-find-count" aria-live="polite">
          {query
            ? matches.length > 0
              ? format(t.ocr.findCount, {
                  at: focusAt < 0 ? 0 : focusAt + 1,
                  total: matches.length,
                })
              : t.ocr.noMatches
            : null}
        </span>
        <IconButton
          icon="caretRight"
          small
          className="mg-ocr-previous"
          label={t.ocr.previous}
          disabled={matches.length === 0}
          onClick={() => step(-1)}
        />
        <IconButton
          icon="caretRight"
          small
          className="mg-ocr-next"
          label={t.ocr.next}
          disabled={matches.length === 0}
          onClick={() => step(1)}
        />
      </div>
      {lines.length > 0 ? (
        <>
          <ol
            className="mg-ocr-lines"
            onKeyDown={onListKey}
            onCopy={(event) => guardNativeCopy(editorStore, id, event)}
          >
            {lines.map((line, index) => {
              const ref = { page, line: index };
              const on = sameLineRef(ref, focus);
              const hit = matches.some((match) => sameLineRef(match, ref));
              return (
                <li
                  key={index}
                  className={`mg-ocr-line${on ? ' mg-on' : ''}${hit ? ' mg-hit' : ''}`}
                >
                  <button
                    type="button"
                    className="mg-ocr-line-text"
                    aria-current={on}
                    title={line.lowConfidence ? t.ocr.lowConfidence : undefined}
                    onClick={() => reveal(ref, query)}
                  >
                    {line.lowConfidence ? (
                      <span className="mg-ocr-low" role="img" aria-label={t.ocr.lowConfidence} />
                    ) : null}
                    <span className="mg-ocr-line-label">{line.text}</span>
                  </button>
                  <button
                    type="button"
                    className="mg-ocr-line-copy"
                    title={t.ocr.copyLineTitle}
                    onClick={() => copy([line])}
                  >
                    {t.ocr.copyLine}
                  </button>
                </li>
              );
            })}
          </ol>
          <button type="button" className="mg-ocr-button" onClick={() => copy(lines)}>
            {t.ocr.copyPage}
          </button>
          {canWriteLayer ? (
            <div className="mg-ocr-layer">
              <button
                type="button"
                className="mg-ocr-button"
                disabled={writing !== null || layerBlocked !== null}
                title={layerBlocked ?? undefined}
                onClick={writeLayer}
              >
                {writing === writingKey
                  ? t.ocr.writingLayer
                  : hasLayer
                    ? t.ocr.updateLayer
                    : t.ocr.writeLayer}
              </button>
              <p className="mg-ocr-hint">
                {layerBlocked ?? (hasLayer ? t.ocr.layerPresent : t.ocr.layerHint)}
              </p>
            </div>
          ) : null}
        </>
      ) : null}
      <p className="mg-ocr-hint">{t.ocr.hint}</p>
      {host?.clearOcrCache ? (
        <button type="button" className="mg-ocr-button" onClick={() => void host.clearOcrCache?.()}>
          {t.ocr.clearCache}
        </button>
      ) : null}
    </PanelFrame>
  );
}

/** 当前页认出放倒了、放歪了：说一句，给「转正」或「纠偏」（《交互设计》5.6）。放倒了只说放倒 */
function TiltBar({ doc, page }: { doc: DocumentState; page: number }) {
  const host = useEditorHost();
  const id = doc.snapshot.id;
  const tilt = pageTilt(doc.ocr?.[page]);
  if (!tilt) return null;
  const can = pageAbilities(host, id);
  const target: PageTarget = {
    host,
    documentId: id,
    scrollToPage: (index) => canvasRegistry.get(id)?.scrollToPage(index),
  };
  const turned = 'turn' in tilt;
  if (!(turned ? can.turn : can.deskew)) return null;
  const blocked = turned ? documentRestriction(doc, 'assemble') : deskewBlocked(doc, [page]);
  return (
    <div className="mg-ocr-tilt">
      <span>
        {turned
          ? tilt.turn === 180
            ? t.tilt.upsideDown
            : t.tilt.sideways
          : format(t.tilt.skewed, { angle: Math.abs(tilt.skew).toFixed(1) })}
      </span>
      <button
        type="button"
        className="mg-option-button"
        disabled={blocked !== null}
        title={blocked ?? undefined}
        onClick={() => (turned ? turnPages(target, [page]) : deskewPages(target, [page]))}
      >
        {turned ? t.tilt.turn : t.tilt.deskew}
      </button>
    </div>
  );
}

/** 后台自动识别的进度；还有页没识别时可以暂停、继续。 */
function AutoProgress({
  id,
  auto,
  pages,
}: {
  id: string;
  auto: OcrAutoState;
  pages: Readonly<Record<number, OcrPageState>> | undefined;
}) {
  const total = auto.scanPages.length;
  const done = autoOcrDone(auto, pages);
  const finished = auto.checked && done >= total;
  return (
    <div className="mg-ocr-auto">
      <span className="mg-ocr-auto-text" aria-live="polite">
        {finished
          ? format(t.ocr.autoDone, { total })
          : format(auto.paused ? t.ocr.autoPaused : t.ocr.autoRunning, { done, total })}
      </span>
      {finished ? null : (
        <button
          type="button"
          className="mg-ocr-button"
          onClick={() => editorStore.getState().setOcrAutoPaused(id, !auto.paused)}
        >
          {auto.paused ? t.ocr.resumeAuto : t.ocr.pauseAuto}
        </button>
      )}
    </div>
  );
}

function lineAt(state: OcrPageState | undefined, index: number): OcrLine | undefined {
  return state?.status === 'done' ? state.lines[index] : undefined;
}

function statusText(page: number, state: OcrPageState | undefined): string {
  const n = page + 1;
  switch (state?.status) {
    case 'running':
      return format(t.ocr.running, { n });
    case 'done':
      return state.lines.length === 0
        ? format(t.ocr.doneEmpty, { n })
        : state.cached
          ? format(t.ocr.doneCached, { n, count: state.lines.length })
          : format(t.ocr.done, {
              n,
              count: state.lines.length,
              seconds: (state.elapsedMs / 1000).toFixed(1),
            });
    case 'failed':
      return format(t.ocr.failed, { n, reason: state.message });
    default:
      return format(t.ocr.notRecognized, { n });
  }
}
