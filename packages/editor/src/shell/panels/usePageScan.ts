import { useEffect, useRef, useState } from 'react';
import { scanBatches } from '../../document/fontList';
import { describeError } from '../../engine/transport';
import { editorStore, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';

/** 文档变了之后，等这么久没再变才重新查一遍（连着改的时候不是每改一下就查一遍） */
export const RESCAN_DELAY_MS = 500;

export type ScanStatus = 'scanning' | 'done' | 'failed';

/** 一份文档按页查的结果（字体、颜色面板） */
export interface PageScan<T> {
  readonly status: ScanStatus;
  /** 查到的页（页序号）和那一页的结果。重新查的时候旧的先留着，新的一批一批换上去 */
  readonly pages: ReadonlyMap<number, T>;
  /** 这一轮已经查了几页（没变、不用再问的也算） */
  readonly scanned: number;
  /** 这一轮要查几页 */
  readonly total: number;
  /** 没查成的原因（`status` 是 `failed` 时） */
  readonly error: string | null;
  /** 马上重新查一轮（没查成之后，或者要查的页变多了） */
  readonly retry: () => void;
}

export interface PageScanOptions<E extends { readonly page: number }, T> {
  /** 问这几页（页序号）；没有时（文档不是引擎打开的）不查，返回 null */
  readonly ask: ((pages: readonly number[]) => Promise<readonly E[]>) | undefined;
  readonly read: (entry: E) => T;
  /** 这一轮要查哪几批页。缺省是整份文档，从当前页所在的那一批开始 */
  readonly plan?: (total: number, currentPage: number) => number[][];
  /**
   * 一页现在的样子：和上次问时一样就不用再问，结果照旧。不给时每一轮都重新问。页面挪了位置、改了内容要换一个
   * 样子（页面的修订号就是这样）。
   */
  readonly stampOf?: (document: DocumentState, page: number) => string;
  /** 换了它，旧结果作废、马上从头查（颜色编号作废了之类） */
  readonly epoch?: number;
  /** 除了文档版本，它变了也要再查一轮（和版本变了一样，等一会儿再查） */
  readonly trigger?: string;
}

interface ScanState<T> {
  readonly documentId: string;
  /** 这一轮是按文档的哪一版查的 */
  readonly version: number | undefined;
  readonly epoch: number;
  readonly trigger: string;
  readonly attempt: number;
  readonly status: ScanStatus;
  readonly pages: ReadonlyMap<number, T>;
  /** 各页的结果是按什么样子问来的（`stampOf`） */
  readonly stamps: ReadonlyMap<number, string>;
  readonly scanned: number;
  readonly total: number;
  readonly error: string | null;
}

const NO_PAGES: ReadonlyMap<number, never> = new Map<number, never>();

/** 上一次跑效果时的各项：只有版本（和 `trigger`）变了才算“文档又变了”，要等一会儿再重新查 */
interface RunKey {
  readonly documentId: string | null;
  readonly supported: boolean;
  readonly active: boolean;
  readonly attempt: number;
  readonly version: number | undefined;
  readonly epoch: number;
  readonly trigger: string;
}

/**
 * 按页查一份文档（字体、颜色面板用）：一轮把要查的页问一遍，一批一批地问，一批回来再问下一批，从当前页所在的那一批
 * 开始、再往后、再回头，先让用户看到眼前这几页的。
 *
 * - 没有文档、没给 `ask` 时返回 null。
 * - `active` 为 false（面板的标签页被盖住了）时不查，手里的一轮停下；回来了，文档变过或者上一轮没查完就再查一轮，
 *   没变过就不查。
 * - 文档的版本（或 `trigger`）变了：马上停下旧的一轮（在途的结果不要了），等 {@link RESCAN_DELAY_MS} 没再变才重新
 *   查一轮。重新查的时候旧结果先留着，新的一批一批换上去，不闪成空的；页数少了的话，超出的旧结果在这一轮开始时
 *   去掉。给了 `stampOf` 时只问样子变了的页。
 * - 换文档、换 `epoch`、面板卸载：旧的一轮停下，在途的结果丢掉，旧结果不留着。
 * - 某一批没查成：停下，`status` 是 `failed`，`retry()` 重新查一轮。
 */
export function usePageScan<E extends { readonly page: number }, T>(
  documentId: string | null,
  options: PageScanOptions<E, T>,
  active = true,
): PageScan<T> | null {
  const { ask, epoch = 0, trigger = '' } = options;
  const [state, setState] = useState<ScanState<T> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const version = useEditorStore((s) =>
    documentId ? s.documents[documentId]?.snapshot.version : undefined,
  );
  const supported = Boolean(documentId && ask);
  // 调用的人每次可能给新的函数（宿主换了 editor 对象），效果不跟着它转，问的时候用最新的
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const stateRef = useRef(state);
  stateRef.current = state;
  const lastRun = useRef<RunKey | null>(null);

  useEffect(() => {
    const previous = lastRun.current;
    lastRun.current = { documentId, supported, active, attempt, version, epoch, trigger };
    if (!documentId || !supported || !active) return undefined;

    // 面板刚被盖住又露出来，文档没变、上一轮也查完了：不必再查
    const settled = stateRef.current;
    if (
      settled &&
      settled.documentId === documentId &&
      settled.status === 'done' &&
      settled.version === version &&
      settled.epoch === epoch &&
      settled.trigger === trigger &&
      settled.attempt === attempt
    ) {
      return undefined;
    }
    // 只有版本、trigger 变了（其它都和上次一样）才等一会儿，别的情况（打开面板、换文档、重试）马上查
    const changedLater =
      previous !== null &&
      previous.documentId === documentId &&
      previous.supported &&
      previous.active &&
      previous.attempt === attempt &&
      previous.epoch === epoch &&
      (previous.version !== version || previous.trigger !== trigger);

    let cancelled = false;
    /** 改这一份文档的状态；已经换成别的文档的就不管了 */
    const update = (change: (before: ScanState<T>) => ScanState<T>) =>
      setState((before) => (before && before.documentId === documentId ? change(before) : before));

    const scan = async () => {
      const document = editorStore.getState().documents[documentId];
      if (!document) return;
      const total = document.snapshot.pages.length;
      const { plan = scanBatches, stampOf } = optionsRef.current;
      const batches = plan(total, document.currentPage);
      const planned = new Set(batches.flat());
      // 问之前记下各页的样子：问的时候又改了的，下一轮再问
      const stamps = new Map(
        stampOf ? [...planned].map((page) => [page, stampOf(document, page)]) : [],
      );
      const latest = stateRef.current;
      const before =
        latest && latest.documentId === documentId && latest.epoch === epoch ? latest : null;
      // 开一轮：旧结果留着（页数少了的话超出的去掉；不在这一轮里、又已经变了的也去掉），进度从 0 起
      const kept = new Map<number, T>();
      const keptStamps = new Map<number, string>();
      for (const [page, value] of before?.pages ?? []) {
        if (page >= total) continue;
        const stamp = before?.stamps.get(page);
        if (!planned.has(page) && stampOf && stamp !== stampOf(document, page)) continue;
        kept.set(page, value);
        if (stamp !== undefined) keptStamps.set(page, stamp);
      }
      setState({
        documentId,
        version,
        epoch,
        trigger,
        attempt,
        status: 'scanning',
        pages: kept,
        stamps: keptStamps,
        scanned: 0,
        total: planned.size,
        error: null,
      });
      let scanned = 0;
      for (const batch of batches) {
        const stale = batch.filter((page) => !stampOf || keptStamps.get(page) !== stamps.get(page));
        let result: readonly E[] = [];
        if (stale.length > 0) {
          try {
            const current = optionsRef.current.ask;
            if (!current) throw new Error('宿主不能查');
            result = await current(stale);
          } catch (error) {
            if (cancelled) return;
            update((now) => ({ ...now, status: 'failed', error: describeError(error) }));
            return;
          }
          if (cancelled) return;
        }
        scanned += batch.length;
        const covered = scanned;
        const read = optionsRef.current.read;
        update((now) => {
          const pages = new Map(now.pages);
          const nowStamps = new Map(now.stamps);
          for (const index of stale) {
            pages.delete(index);
            const stamp = stamps.get(index);
            if (stamp !== undefined) nowStamps.set(index, stamp);
          }
          for (const entry of result) pages.set(entry.page, read(entry));
          return { ...now, pages, stamps: nowStamps, scanned: covered };
        });
      }
      if (cancelled) return;
      update((now) => ({ ...now, status: 'done', scanned: now.total }));
    };

    if (!changedLater) {
      void scan();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(() => void scan(), RESCAN_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [documentId, supported, active, attempt, version, epoch, trigger]);

  if (!documentId || !supported) return null;
  // 刚换了文档、这一轮的状态还没记下来时：还没查到什么，进度从 0 起
  const current = state && state.documentId === documentId && state.epoch === epoch ? state : null;
  const planned = () => {
    const document = editorStore.getState().documents[documentId];
    if (!document) return 0;
    const plan = options.plan ?? scanBatches;
    return plan(document.snapshot.pages.length, document.currentPage).flat().length;
  };
  return {
    status: current?.status ?? 'scanning',
    pages: current?.pages ?? NO_PAGES,
    scanned: current?.scanned ?? 0,
    total: current?.total ?? planned(),
    error: current?.error ?? null,
    retry: () => setAttempt((count) => count + 1),
  };
}
