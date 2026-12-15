import { useEffect, useRef, useState } from 'react';
import type { DocumentFont } from '@magpdf/protocol';
import type { DocumentEditor, PageFontList } from '../../document/documentEditor';
import { scanBatches } from '../../document/fontList';
import { describeError } from '../../engine/transport';
import { editorStore, useEditorStore } from '../../store/editorStore';

/** 文档变了之后，等这么久没再变才重新查一遍（连着改的时候不是每改一下就查一遍） */
export const FONT_RESCAN_DELAY_MS = 500;

export type FontScanStatus = 'scanning' | 'done' | 'failed';

/** 一份文档的字体扫描结果 */
export interface DocumentFonts {
  readonly status: FontScanStatus;
  /** 查到的页（页序号）和那一页用到的字体。重新查的时候旧的先留着，新的一批一批换上去 */
  readonly pages: ReadonlyMap<number, readonly DocumentFont[]>;
  /** 这一轮已经查了几页 */
  readonly scanned: number;
  /** 这一轮要查几页（文档的页数） */
  readonly total: number;
  /** 没查成的原因（`status` 是 `failed` 时） */
  readonly error: string | null;
  /** 没查成之后重新查一轮 */
  readonly retry: () => void;
}

interface ScanState {
  readonly documentId: string;
  /** 这一轮是按文档的哪一版查的 */
  readonly version: number | undefined;
  readonly status: FontScanStatus;
  readonly pages: ReadonlyMap<number, readonly DocumentFont[]>;
  readonly scanned: number;
  readonly total: number;
  readonly error: string | null;
}

const NO_PAGES: ReadonlyMap<number, readonly DocumentFont[]> = new Map();

/** 上一次跑效果时的各项：只有文档的版本变了才算“文档又变了”，要等一会儿再重新查 */
interface RunKey {
  readonly documentId: string | null;
  readonly supported: boolean;
  readonly active: boolean;
  readonly attempt: number;
  readonly version: number | undefined;
}

/**
 * 查一份文档里用到的字体（字体面板用）：一轮就是把文档的每一页都问一遍，一批 20 页，一批回来再问下一批，
 * 从当前页所在的那一批开始、再往后、再回头，先让用户看到眼前这几页的。
 *
 * - 没有文档、文档不是引擎打开的（宿主没给 `documentFonts`）时返回 null。
 * - `active` 为 false（面板的标签页被盖住了）时不查，手里的一轮停下；回来了，文档变过或者上一轮没查完就从头查
 *   一轮，没变过就不查。
 * - 文档的版本变了：马上停下旧的一轮（在途的结果不要了），等 {@link FONT_RESCAN_DELAY_MS} 没再变才重新查一轮。
 *   重新查的时候旧结果先留着，新的一批一批换上去，不闪成空的；页数少了的话，超出的旧结果在这一轮开始时去掉。
 * - 换文档、面板卸载：旧的一轮停下，在途的结果丢掉，不会记到别的文档上。
 * - 某一批没查成：停下，`status` 是 `failed`，`retry()` 重新查一轮。
 */
export function useDocumentFonts(
  documentId: string | null,
  editor: DocumentEditor | undefined,
  active = true,
): DocumentFonts | null {
  const [state, setState] = useState<ScanState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const version = useEditorStore((s) =>
    documentId ? s.documents[documentId]?.snapshot.version : undefined,
  );
  const supported = Boolean(documentId && editor?.documentFonts);
  // 宿主每次可能给一个新的 editor 对象，效果不跟着它转，问的时候用最新的
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const stateRef = useRef(state);
  stateRef.current = state;
  const lastRun = useRef<RunKey | null>(null);

  useEffect(() => {
    const previous = lastRun.current;
    lastRun.current = { documentId, supported, active, attempt, version };
    if (!documentId || !supported || !active) return undefined;

    // 面板刚被盖住又露出来，文档没变、上一轮也查完了：不必再查
    const settled = stateRef.current;
    if (
      settled &&
      settled.documentId === documentId &&
      settled.status === 'done' &&
      settled.version === version
    ) {
      return undefined;
    }
    // 只有版本变了（其它都和上次一样）才等一会儿，别的情况（打开面板、换文档、重试）马上查
    const versionChanged =
      previous !== null &&
      previous.documentId === documentId &&
      previous.supported &&
      previous.active &&
      previous.attempt === attempt &&
      previous.version !== version;

    let cancelled = false;
    /** 改这一份文档的状态；已经换成别的文档的就不管了 */
    const update = (change: (before: ScanState) => ScanState) =>
      setState((before) => (before && before.documentId === documentId ? change(before) : before));

    const scan = async () => {
      const document = editorStore.getState().documents[documentId];
      if (!document) return;
      const total = document.snapshot.pages.length;
      const batches = scanBatches(total, document.currentPage);
      // 开一轮：旧结果留着（页数少了的话超出的去掉），进度从 0 起
      setState((before) => {
        const kept = new Map<number, readonly DocumentFont[]>();
        if (before && before.documentId === documentId) {
          for (const [page, fonts] of before.pages) if (page < total) kept.set(page, fonts);
        }
        return {
          documentId,
          version,
          status: 'scanning',
          pages: kept,
          scanned: 0,
          total,
          error: null,
        };
      });
      let scanned = 0;
      for (const batch of batches) {
        const current = editorRef.current;
        let result: readonly PageFontList[];
        try {
          if (!current?.documentFonts) throw new Error('宿主不能查字体');
          result = await current.documentFonts(batch);
        } catch (error) {
          if (cancelled) return;
          update((before) => ({ ...before, status: 'failed', error: describeError(error) }));
          return;
        }
        if (cancelled) return;
        scanned += batch.length;
        const covered = scanned;
        update((before) => {
          const pages = new Map(before.pages);
          for (const index of batch) pages.delete(index);
          for (const entry of result) pages.set(entry.page, entry.fonts);
          return { ...before, pages, scanned: covered };
        });
      }
      if (cancelled) return;
      update((before) => ({ ...before, status: 'done', scanned: total }));
    };

    if (!versionChanged) {
      void scan();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(() => void scan(), FONT_RESCAN_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [documentId, supported, active, attempt, version]);

  if (!documentId || !supported) return null;
  // 刚换了文档、这一轮的状态还没记下来时：还没查到什么，进度从 0 起
  const current = state && state.documentId === documentId ? state : null;
  const pageCount = editorStore.getState().documents[documentId]?.snapshot.pages.length ?? 0;
  return {
    status: current?.status ?? 'scanning',
    pages: current?.pages ?? NO_PAGES,
    scanned: current?.scanned ?? 0,
    total: current?.total ?? pageCount,
    error: current?.error ?? null,
    retry: () => setAttempt((count) => count + 1),
  };
}
