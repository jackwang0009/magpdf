/**
 * 查找文档里的字（《交互设计》6.17）：每份文档一个会话，查找条开着时干活。
 *
 * - **查找条开没开、查找词** 记在 store 里（`DocumentState.find`），会话跟着它走；**结果**（哪几页命中、当前第几处、
 *   框在哪）记在会话里，有变化时通知查找条和画布。
 * - **文字** 一页一页问引擎（`text.page`），从视口所在页起往后，绕回开头；一次只挂一两个请求。读到的文字留着
 *   （文档开着期间），页面改过（修订号变了）的重新读，页增删、挪动以后全部重新读。
 * - **框**（`text.rects`）只在用得着时要：看得见的页、当前这一处、同一页上两种来源都有命中时。
 * - **识别结果** 照识别面板的查找并进来；和页面文字命中叠在一起的不另算。
 *
 * 命中按页记成数字数组，不给每一处建对象：几百页的文档搜一个常见的字母能有十几万处。
 */
import { ERROR_CODE, TEXT_RECTS_MAX } from '@magpdf/protocol';
import type { TextRange } from '@magpdf/protocol';
import type { DocumentEditor, PageTextRects } from '../document/documentEditor';
import { findPageMatches, ocrMatchQuads, quadBounds } from '../document/ocr';
import type { OcrMatch, OcrPageState } from '../document/ocr';
import { findInPage, pageNeedle, searchablePage } from '../document/textSearch';
import type { SearchablePage } from '../document/textSearch';
import type { PageSnapshot } from '../document/types';
import { isRpcError } from '../engine/transport';
import type { Point, Rect } from '../geometry';
import type { DocumentState, EditorStore, FindState } from './editorStore';

/** 查找词停下这么久才开始找 */
export const FIND_DEBOUNCE_MS = 200;
/** 找的时候一段最多占这么久就让界面喘口气；加上最后那一页，一段不超过约 8 ms */
export const FIND_SLICE_MS = 5;
/** 同时挂着几个请求：引擎还要画页面，别占满 */
export const FIND_REQUESTS = 2;

/** 查找条上要写的。 */
export interface FindStatus {
  /** 查找条开着、查找词里有字 */
  readonly active: boolean;
  /** 当前是第几处（从 1 起）；还没有是 0 */
  readonly at: number;
  /** 找到了几处 */
  readonly total: number;
  /** 找过了几页 */
  readonly searched: number;
  readonly pages: number;
  /** 每一页都找过了（两种来源的去重也做完了） */
  readonly done: boolean;
}

export const IDLE_FIND: FindStatus = {
  active: false,
  at: 0,
  total: 0,
  searched: 0,
  pages: 0,
  done: true,
};

/** 画布上要标的：看得见的各页上命中的各处，和当前那一处（页面坐标的四点框）。 */
export interface FindMarks {
  readonly fill: readonly {
    readonly page: number;
    readonly quads: readonly (readonly Point[])[];
  }[];
  readonly focus: { readonly page: number; readonly quads: readonly (readonly Point[])[] } | null;
}

/** 会话要画布做的事。 */
export interface FindView {
  /** 让第 `page` 页上的这一块露出来；`cover` 是查找条盖住的地方（画布容器里的 CSS 像素） */
  reveal(page: number, rect: Rect, cover: Rect | null): void;
}

export interface FindSessionOptions {
  readonly store: EditorStore;
  readonly documentId: string;
  /** 文档的修改入口；没有读页面文字的本事（模拟文档）时只在识别出的字里找 */
  readonly editor: DocumentEditor | undefined;
  readonly view: FindView;
  /** 量一段找了多久用（测试换成假的） */
  readonly now?: () => number;
}

/** 一页命中处的框：第 i 处是 `boxes` 里第 `starts[i]` 到 `starts[i + 1]` 个框，一个框四个数（页面坐标） */
interface PageRects {
  readonly starts: Uint32Array;
  readonly boxes: Float32Array;
}

interface PageFind {
  /** 页面的身份：引擎的页面编号，跟着页走 */
  readonly id: number | string;
  revision: number | undefined;
  width: number;
  height: number;
  /** 读到的文字；还没读到是 null */
  text: string | null;
  search: SearchablePage | null;
  /** 读文字时的文档版本 */
  version: number;
  /** 页面改过了，文字要重新读（读到之前命中的处数照旧） */
  stale: boolean;
  /** 读不到（引擎重启了之类）：页面再变之前不再问 */
  blocked: boolean;
  loading: boolean;
  /** 下面几项是按哪个查找词找的；还没找是 null */
  needle: string | null;
  /** 页面文字里命中的各段（`findInPage`） */
  ranges: Uint32Array;
  ocrState: OcrPageState | undefined;
  /** 识别结果里命中的各处（和识别面板的查找一样） */
  ocr: readonly OcrMatch[];
  /** 识别命中里另算的那几处（`ocr` 里的下标）；还要框才能比出来时是 null */
  kept: readonly number[] | null;
  rects: PageRects | null;
  rectsLoading: boolean;
  rectsFailed: boolean;
  /** 画布上要画的框，按需算一次 */
  quads: readonly (readonly Point[])[] | null;
}

/** 当前这一处。 */
interface Current {
  id: number | string;
  kind: 'pdf' | 'ocr';
  /** 页面文字：这一页第几处；识别结果：`ocr` 里第几个 */
  index: number;
  /** 页面文字里从第几个字开始 */
  from: number;
  /** 框（页面坐标）；还没拿到是 null */
  box: Rect | null;
  /** 认这一处时这一页的文字 */
  text: string | null;
  /** 这一页重新读过了：要重新认出是哪一处 */
  moved: boolean;
}

const NO_RANGES = new Uint32Array(0);

export class FindSession {
  readonly documentId: string;
  readonly editor: DocumentEditor | undefined;
  private readonly store: EditorStore;
  private readonly view: FindView;
  private readonly now: () => number;
  private readonly registry: FindRegistry;
  private readonly unsubscribe: () => void;

  private pages: PageFind[] = [];
  private version = 0;
  private open = false;
  /** 输入框里现在的字、按它在找的字、归一后的样子 */
  private typed = '';
  private query = '';
  private needle = '';
  /** 从哪一页起找（开始找时视口所在的页） */
  private origin = 0;
  /** 还没按现在的查找词找过的页，按找的先后 */
  private queue: PageFind[] = [];
  private current: Current | null = null;
  /** 换了查找词之后还没定下当前这一处：定下来时要露出来 */
  private seeking = false;
  private revealPending = false;
  private visible: readonly number[] = [];
  private cover: (() => Rect | null) | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private slice: ReturnType<typeof setTimeout> | null = null;
  private inFlight = 0;
  private pumpQueued = false;
  private disposed = false;
  private handledFocus = 0;
  private statusValue: FindStatus = IDLE_FIND;

  constructor(options: FindSessionOptions, registry: FindRegistry) {
    this.store = options.store;
    this.documentId = options.documentId;
    this.editor = options.editor;
    this.view = options.view;
    this.now = options.now ?? (() => performance.now());
    this.registry = registry;
    const doc = this.doc;
    this.pages = doc ? doc.snapshot.pages.map((page, index) => this.newPage(page, index)) : [];
    this.version = doc?.snapshot.version ?? 0;
    this.unsubscribe = this.store.subscribe((state, previous) => {
      const next = state.documents[this.documentId];
      if (!next) {
        this.dispose();
        return;
      }
      const before = previous.documents[this.documentId];
      if (next === before) return;
      // 页面先对上，再看识别结果（页挪了位置时两样一起换）
      if (next.snapshot !== before?.snapshot) this.syncPages(next);
      if (next.ocr !== before?.ocr) this.syncOcr(next);
      if (next.find !== before?.find) this.onIntent(next.find);
    });
    this.onIntent(doc?.find);
  }

  get status(): FindStatus {
    return this.statusValue;
  }

  /** 查找条里的焦点请求处理过没有：每一次只抢一回焦点（切换工作区重新挂载时不抢） */
  takeFocus(request: number): boolean {
    if (request <= this.handledFocus) return false;
    this.handledFocus = request;
    return true;
  }

  /** 查找条盖住画布的地方（画布容器里的 CSS 像素），露出命中处时现量、别压在它下面 */
  setCover(measure: (() => Rect | null) | null): void {
    this.cover = measure;
  }

  /** 下一处（1）、上一处（-1），到头从另一头接着来。刚改过查找词、还没开始找时马上找。 */
  step(direction: 1 | -1): void {
    if (this.debounce !== null) {
      this.apply(this.typed);
      return;
    }
    const count = this.pages.length;
    if (!this.open || !this.needle || count === 0) return;
    let index: number;
    let position: number;
    const current = this.current;
    const at = current ? this.indexOfId(current.id) : -1;
    if (current && at >= 0) {
      index = at;
      position = this.positionOf(this.pages[at]!, current) + direction;
    } else {
      index = Math.min(this.origin, count - 1);
      position = direction > 0 ? 0 : this.countAt(index) - 1;
    }
    for (let hop = 0; hop <= count; hop++) {
      if (position >= 0 && position < this.countAt(index)) {
        this.setCurrent(index, position);
        this.seeking = false;
        this.revealPending = true;
        this.maybeReveal();
        this.publish();
        this.pump();
        return;
      }
      index = (index + direction + count) % count;
      position = direction > 0 ? 0 : this.countAt(index) - 1;
    }
  }

  /** 画布每画一帧来问一次：`placed` 是看得见的页。没在找时是 null。 */
  marks(placed: readonly number[]): FindMarks | null {
    if (!this.open || !this.needle) return null;
    this.visible = placed;
    if (placed.some((index) => this.needsRects(this.pages[index]))) this.pumpSoon();
    const fill = placed.flatMap((index) => {
      const page = this.pages[index];
      if (!page || page.needle !== this.needle) return [];
      return [{ page: index, quads: this.quadsOf(page) }];
    });
    return { fill, focus: this.focusMarks(placed) };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimers();
    this.unsubscribe();
    this.registry.remove(this.documentId);
  }

  // ---------- 跟着 store 走 ----------

  private get doc(): DocumentState | undefined {
    return this.store.getState().documents[this.documentId];
  }

  private onIntent(find: FindState | undefined): void {
    const query = find?.query ?? '';
    if (!find?.open) {
      if (this.open) this.stop();
      return;
    }
    if (!this.open) {
      this.open = true;
      this.apply(query);
      return;
    }
    if (query === this.typed) return;
    this.typed = query;
    this.clearDebounce();
    const needle = pageNeedle(query);
    // 只是大小写、空格变了：结果一样
    if (needle === this.needle) {
      this.query = query;
      return;
    }
    if (needle === '') {
      this.apply(query);
      return;
    }
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.apply(query);
    }, FIND_DEBOUNCE_MS);
  }

  private stop(): void {
    this.open = false;
    this.clearTimers();
    this.needle = '';
    this.current = null;
    this.seeking = false;
    this.revealPending = false;
    this.queue = [];
    this.pages.forEach(clearMatches);
    this.publish();
  }

  /** 按这个查找词从头找：视口所在页起往后的第一处当当前这一处。读过的页马上找（分段），没读到的接着读。 */
  private apply(query: string): void {
    this.clearDebounce();
    this.typed = query;
    this.query = query;
    this.needle = pageNeedle(query);
    this.current = null;
    this.revealPending = false;
    this.seeking = this.needle !== '';
    this.origin = this.doc?.currentPage ?? 0;
    for (const page of this.pages) {
      clearMatches(page);
      page.blocked = false;
    }
    this.queue = this.needle
      ? this.ordered().filter((page) => page.text !== null && !page.stale)
      : [];
    this.runSlice();
  }

  private newPage(page: PageSnapshot, index: number): PageFind {
    const readable = Boolean(this.editor?.pageText);
    return {
      id: page.key ?? `#${index}`,
      revision: page.revision,
      width: page.width,
      height: page.height,
      text: readable ? null : '',
      search: readable ? null : searchablePage(''),
      version: -1,
      stale: false,
      blocked: false,
      loading: false,
      needle: null,
      ranges: NO_RANGES,
      ocrState: undefined,
      ocr: [],
      kept: [],
      rects: null,
      rectsLoading: false,
      rectsFailed: false,
      quads: null,
    };
  }

  private syncPages(doc: DocumentState): void {
    const { snapshot } = doc;
    // 版本倒退：引擎重启过，全部重新读
    const restarted = snapshot.version < this.version;
    this.version = snapshot.version;
    const ids = snapshot.pages.map((page, index) => page.key ?? `#${index}`);
    const reordered =
      ids.length !== this.pages.length || ids.some((id, index) => id !== this.pages[index]!.id);
    if (reordered) {
      const known = new Map(this.pages.map((page) => [page.id, page]));
      const lostAt = this.current ? this.indexOfId(this.current.id) : -1;
      this.pages = snapshot.pages.map((page, index) => {
        const old = known.get(ids[index]!);
        if (!old) return this.newPage(page, index);
        // 页增删、挪动：全部重新读
        this.invalidate(old);
        old.revision = page.revision;
        old.width = page.width;
        old.height = page.height;
        return old;
      });
      // 排着的按新的页序重新排；不用读的新页（模拟文档）也排进去
      this.queue = this.needle
        ? this.ordered().filter((page) => page.needle === null && page.text !== null && !page.stale)
        : [];
      // 当前这一处所在的页删掉了：取它后面最近的一处
      if (this.current && !ids.includes(this.current.id)) {
        this.current = null;
        this.chooseFrom(Math.max(0, lostAt));
      }
    } else {
      snapshot.pages.forEach((page, index) => {
        const entry = this.pages[index]!;
        const changed =
          restarted ||
          page.revision !== entry.revision ||
          page.width !== entry.width ||
          page.height !== entry.height;
        if (!changed) return;
        this.invalidate(entry);
        entry.revision = page.revision;
        entry.width = page.width;
        entry.height = page.height;
      });
    }
    this.afterChange();
  }

  /** 页面改过：文字、框作废，读到新的之前命中的处数照旧。 */
  private invalidate(page: PageFind): void {
    if (!this.editor?.pageText) return;
    page.stale = true;
    page.blocked = false;
    page.rects = null;
    page.rectsFailed = false;
    page.quads = null;
    if (this.current?.id === page.id) this.current.moved = true;
  }

  private syncOcr(doc: DocumentState): void {
    let changed = false;
    this.pages.forEach((page, index) => {
      const state = doc.ocr?.[index];
      if (state === page.ocrState) return;
      page.ocrState = state;
      if (!this.needle || page.needle !== this.needle) return;
      page.ocr = findPageMatches(index, state, this.query);
      page.kept = this.keptOf(page);
      page.quads = null;
      changed = true;
    });
    if (changed) this.afterChange();
  }

  private afterChange(): void {
    if (!this.open) return;
    if (this.queue.length > 0 && this.slice === null) this.runSlice();
    else {
      this.settle();
      this.publish();
      this.pump();
    }
  }

  // ---------- 找 ----------

  /** 从找起的那一页往后、绕回开头的页。 */
  private ordered(): PageFind[] {
    const from = Math.min(this.origin, Math.max(0, this.pages.length - 1));
    return [...this.pages.slice(from), ...this.pages.slice(0, from)];
  }

  /** 找一段（不超过 {@link FIND_SLICE_MS}），没找完的下一轮接着。 */
  private runSlice(): void {
    if (this.slice !== null) clearTimeout(this.slice);
    this.slice = null;
    const started = this.now();
    let done = 0;
    while (done < this.queue.length) {
      this.matchPage(this.queue[done++]!);
      if (this.now() - started >= FIND_SLICE_MS) break;
    }
    this.queue = this.queue.slice(done);
    this.settle();
    this.maybeReveal();
    this.publish();
    if (this.queue.length > 0) this.slice = setTimeout(() => this.runSlice(), 0);
    this.pump();
  }

  private matchPage(page: PageFind): void {
    const index = this.pages.indexOf(page);
    // 过期的字不找：读到新的时候再找
    if (index < 0 || !this.needle || page.stale || page.text === null || page.search === null) {
      return;
    }
    page.ranges = findInPage(page.text, page.search, this.needle);
    page.ocrState = this.doc?.ocr?.[index];
    page.ocr = findPageMatches(index, page.ocrState, this.query);
    page.needle = this.needle;
    page.rects = null;
    page.rectsFailed = false;
    page.quads = null;
    page.kept = this.keptOf(page);
  }

  /** 识别命中里另算的：有一边没有命中就不用比；两边都有时要框才能比。 */
  private keptOf(page: PageFind): readonly number[] | null {
    const all = page.ocr.map((_, index) => index);
    if (page.ranges.length === 0 || page.ocr.length === 0 || page.rectsFailed) return all;
    return page.rects && page.ocrState?.status === 'done'
      ? notOverlapping(page.rects, page.ocr, page.ocrState)
      : null;
  }

  private countOf(page: PageFind): number {
    return page.ranges.length / 2 + (page.kept?.length ?? 0);
  }

  private countAt(index: number): number {
    const page = this.pages[index];
    return page && page.needle === this.needle ? this.countOf(page) : 0;
  }

  private indexOfId(id: number | string): number {
    return this.pages.findIndex((page) => page.id === id);
  }

  // ---------- 当前这一处 ----------

  /** 结果变了以后：还没定当前这一处的定一个；原来那一处所在页重新读过的认回来。 */
  private settle(): void {
    if (!this.needle) return;
    const current = this.current;
    if (!current) {
      this.pick();
      return;
    }
    const index = this.indexOfId(current.id);
    const page = this.pages[index];
    if (!page || page.needle !== this.needle || page.stale) return;
    if (current.moved) this.relocate(index, page);
    else if (current.kind === 'pdf') {
      if (current.index >= page.ranges.length / 2) this.relocate(index, page);
    } else if (current.index >= page.ocr.length || page.kept?.includes(current.index) === false) {
      this.relocate(index, page);
    }
  }

  /** 视口所在页起往后的第一处，没有就绕回开头；前面还有没找过的页时先等着。 */
  private pick(): void {
    const count = this.pages.length;
    for (let step = 0; step < count; step++) {
      const index = (Math.min(this.origin, count - 1) + step) % count;
      if (this.pages[index]!.needle !== this.needle) return;
      if (this.countAt(index) > 0) {
        this.setCurrent(index, 0);
        // 改文档引起的重选不滚动
        if (this.seeking) this.revealPending = true;
        this.seeking = false;
        return;
      }
    }
  }

  /** 第 `start` 页起往后（绕回）第一页上的第一处。 */
  private chooseFrom(start: number): void {
    const count = this.pages.length;
    for (let step = 0; step < count; step++) {
      const index = (start + step) % count;
      if (this.countAt(index) > 0) {
        this.setCurrent(index, 0);
        return;
      }
    }
    this.current = null;
  }

  /** 这一页重新读过了：认出原来那一处；它没了就取后面最近的一处。 */
  private relocate(index: number, page: PageFind): void {
    const old = this.current!;
    const pdf = page.ranges.length / 2;
    if (old.kind === 'ocr') {
      if (page.kept === null) return;
      const at = page.kept.indexOf(old.index);
      if (at >= 0) {
        this.setCurrent(index, pdf + at);
        return;
      }
    } else if (old.text === page.text && old.index < pdf) {
      // 文字没变：还是第几处
      this.setCurrent(index, old.index);
      return;
    }
    if (old.box && pdf > 0) {
      // 框叠得上原来那一处的（要框：`nextJob` 先要它）
      if (!page.rects && !page.rectsFailed) return;
      const at = page.rects ? overlapping(page.rects, old.box) : -1;
      if (at >= 0) {
        this.setCurrent(index, at);
        return;
      }
    }
    for (let i = 0; i < pdf; i++) {
      if (page.ranges[i * 2]! >= old.from) {
        this.setCurrent(index, i);
        return;
      }
    }
    this.chooseFrom(index + 1);
  }

  private setCurrent(index: number, position: number): void {
    const page = this.pages[index]!;
    const pdf = page.ranges.length / 2;
    const kind = position < pdf ? 'pdf' : 'ocr';
    const item = kind === 'pdf' ? position : page.kept![position - pdf]!;
    this.current = {
      id: page.id,
      kind,
      index: item,
      from: kind === 'pdf' ? page.ranges[item * 2]! : -1,
      box: boxOf(page, kind, item),
      text: page.text,
      moved: false,
    };
  }

  private positionOf(page: PageFind, current: Current): number {
    const pdf = page.ranges.length / 2;
    if (current.kind === 'pdf') return Math.min(current.index, Math.max(0, pdf - 1));
    return pdf + Math.max(0, page.kept?.indexOf(current.index) ?? 0);
  }

  private maybeReveal(): void {
    const current = this.current;
    if (!this.revealPending || !current) return;
    const index = this.indexOfId(current.id);
    const page = this.pages[index];
    if (!page || page.needle !== this.needle || page.stale) return;
    let box = current.box ?? boxOf(page, current.kind, current.index);
    if (!box) {
      if (current.kind === 'pdf' && !page.rects && !page.rectsFailed) return;
      // 这一处没有画出来的框：露出这一页
      box = { x: 0, y: 0, width: page.width, height: page.height };
    } else current.box = box;
    this.revealPending = false;
    this.view.reveal(index, box, this.cover?.() ?? null);
  }

  // ---------- 问引擎 ----------

  private pumpSoon(): void {
    if (this.pumpQueued) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      this.pump();
    });
  }

  private pump(): void {
    if (!this.open || this.disposed) return;
    while (this.inFlight < FIND_REQUESTS) {
      const job = this.nextJob();
      if (!job) return;
      void job();
    }
  }

  /** 下一个要发的请求：当前这一处的框、看得见页的框、还没读的文字、去重要的框。 */
  private nextJob(): (() => Promise<void>) | null {
    const current = this.current;
    if (current && (this.revealPending || current.moved)) {
      const page = this.pages[this.indexOfId(current.id)];
      if (this.needsRects(page)) return () => this.readRects(page);
    }
    for (const index of this.visible) {
      const page = this.pages[index];
      if (this.needsRects(page)) return () => this.readRects(page);
    }
    if (this.editor?.pageText) {
      const unread = this.ordered().find(
        (page) => (page.text === null || page.stale) && !page.loading && !page.blocked,
      );
      if (unread) return () => this.readText(unread);
    }
    const both = this.pages.find((page) => page.kept === null && this.needsRects(page));
    return both ? () => this.readRects(both) : null;
  }

  private needsRects(page: PageFind | undefined): page is PageFind {
    return Boolean(
      page &&
      this.needle &&
      page.needle === this.needle &&
      page.ranges.length > 0 &&
      !page.rects &&
      !page.rectsLoading &&
      !page.rectsFailed &&
      !page.stale,
    );
  }

  private async readText(page: PageFind): Promise<void> {
    const index = this.pages.indexOf(page);
    const read = this.editor?.pageText;
    if (index < 0 || !read) return;
    const revision = page.revision;
    page.loading = true;
    this.inFlight++;
    try {
      const result = await read.call(this.editor, index);
      // 读的工夫里这一页又改过：这份不要，下一轮再读
      if (this.disposed || !this.pages.includes(page) || page.revision !== revision) return;
      this.setText(page, result?.text ?? '', result?.version ?? -1);
    } catch (error) {
      if (this.disposed || !this.pages.includes(page) || page.revision !== revision) return;
      page.blocked = true;
      // 引擎重启中：恢复以后页面换新的修订号，到时候再读
      if (!isRestarting(error)) {
        console.warn('读页面文字失败', error);
        this.setText(page, '', -1);
      }
    } finally {
      page.loading = false;
      this.inFlight--;
      this.afterRequest();
    }
  }

  private setText(page: PageFind, text: string, version: number): void {
    page.text = text;
    page.search = searchablePage(text);
    page.version = version;
    page.stale = false;
    if (!this.needle) return;
    this.matchPage(page);
    const queued = this.queue.indexOf(page);
    if (queued >= 0) this.queue.splice(queued, 1);
  }

  private async readRects(page: PageFind): Promise<void> {
    const read = this.editor?.textRects;
    if (!read) {
      page.rectsFailed = true;
      page.kept = this.keptOf(page);
      return;
    }
    const { ranges, version } = page;
    /** 这一页的命中还是问的那一份（没换查找词、没重新读） */
    const same = () =>
      !this.disposed && this.pages.includes(page) && page.ranges === ranges && !page.stale;
    page.rectsLoading = true;
    this.inFlight++;
    try {
      const rects: (readonly Rect[])[] = [];
      for (let start = 0; start < ranges.length; start += TEXT_RECTS_MAX * 2) {
        const batch: TextRange[] = [];
        for (let i = start; i < Math.min(ranges.length, start + TEXT_RECTS_MAX * 2); i += 2) {
          batch.push({ from: ranges[i]!, to: ranges[i + 1]! });
        }
        const result: PageTextRects | null = await read.call(
          this.editor,
          this.pages.indexOf(page),
          batch,
        );
        if (!same()) return;
        if (!result) {
          page.rectsFailed = true;
          return;
        }
        // 版本对不上：读文字之后文档改过，这一页重新读
        if (result.version !== version) {
          this.invalidate(page);
          return;
        }
        rects.push(...result.rects);
      }
      page.rects = packRects(rects);
      page.quads = null;
      const current = this.current;
      if (current?.id === page.id && !current.moved) {
        current.box = boxOf(page, current.kind, current.index) ?? current.box;
      }
    } catch (error) {
      if (same()) {
        page.rectsFailed = true;
        if (!isRestarting(error)) console.warn('读文字的框失败', error);
      }
    } finally {
      page.rectsLoading = false;
      this.inFlight--;
      if (page.kept === null && !page.stale) page.kept = this.keptOf(page);
      this.afterRequest();
    }
  }

  private afterRequest(): void {
    if (this.disposed || !this.open) return;
    this.settle();
    this.maybeReveal();
    this.publish();
    this.pump();
  }

  // ---------- 通知和画 ----------

  private publish(): void {
    const next = this.computeStatus();
    if (next.done) this.seeking = false;
    if (!sameStatus(next, this.statusValue)) this.statusValue = next;
    this.registry.notify(this.documentId);
  }

  private computeStatus(): FindStatus {
    if (!this.open || !this.needle) return { ...IDLE_FIND, pages: this.pages.length };
    const current = this.current;
    let at = 0;
    let total = 0;
    let searched = 0;
    let done = true;
    for (const page of this.pages) {
      if (page.needle !== this.needle) {
        done = false;
        continue;
      }
      searched++;
      if (page.stale || page.kept === null) done = false;
      if (current?.id === page.id && this.countOf(page) > 0) {
        at = total + this.positionOf(page, current) + 1;
      }
      total += this.countOf(page);
    }
    return { active: true, at, total, searched, pages: this.pages.length, done };
  }

  private quadsOf(page: PageFind): readonly (readonly Point[])[] {
    if (page.quads) return page.quads;
    const quads: (readonly Point[])[] = [];
    if (page.rects) {
      const { boxes } = page.rects;
      for (let i = 0; i < boxes.length; i += 4) quads.push(corners(rectAt(boxes, i)));
    }
    const state = page.ocrState;
    if (state?.status === 'done') {
      for (const nth of page.kept ?? []) quads.push(...ocrMatchQuads(state, page.ocr[nth]!));
    }
    page.quads = quads;
    return quads;
  }

  private focusMarks(placed: readonly number[]): FindMarks['focus'] {
    const current = this.current;
    if (!current) return null;
    const index = this.indexOfId(current.id);
    const page = this.pages[index];
    if (!page || page.needle !== this.needle || !placed.includes(index)) return null;
    if (current.kind === 'ocr') {
      const state = page.ocrState;
      const match = page.ocr[current.index];
      if (state?.status !== 'done' || !match) return null;
      return { page: index, quads: ocrMatchQuads(state, match) };
    }
    const rects = page.rects;
    if (!rects || current.index >= rects.starts.length - 1) return null;
    const boxes: Rect[] = [];
    for (let i = rects.starts[current.index]!; i < rects.starts[current.index + 1]!; i++) {
      boxes.push(rectAt(rects.boxes, i * 4));
    }
    return { page: index, quads: joinLine(boxes).map(corners) };
  }

  private clearDebounce(): void {
    if (this.debounce !== null) clearTimeout(this.debounce);
    this.debounce = null;
  }

  private clearTimers(): void {
    this.clearDebounce();
    if (this.slice !== null) clearTimeout(this.slice);
    this.slice = null;
  }
}

function clearMatches(page: PageFind): void {
  page.needle = null;
  page.ranges = NO_RANGES;
  page.ocr = [];
  page.kept = [];
  page.rects = null;
  page.rectsFailed = false;
  page.quads = null;
}

function sameStatus(a: FindStatus, b: FindStatus): boolean {
  return (
    a.active === b.active &&
    a.at === b.at &&
    a.total === b.total &&
    a.searched === b.searched &&
    a.pages === b.pages &&
    a.done === b.done
  );
}

function isRestarting(error: unknown): boolean {
  return isRpcError(error) && error.code === ERROR_CODE.E_ENGINE_RESTARTED;
}

function packRects(rects: readonly (readonly Rect[])[]): PageRects {
  const starts = new Uint32Array(rects.length + 1);
  rects.forEach((list, i) => (starts[i + 1] = starts[i]! + list.length));
  const boxes = new Float32Array(starts[rects.length]! * 4);
  let at = 0;
  for (const list of rects) {
    for (const { x, y, width, height } of list) {
      boxes[at++] = x;
      boxes[at++] = y;
      boxes[at++] = width;
      boxes[at++] = height;
    }
  }
  return { starts, boxes };
}

/** `boxes` 里从第 `at` 个数起的那个框。 */
function rectAt(boxes: Float32Array, at: number): Rect {
  return { x: boxes[at]!, y: boxes[at + 1]!, width: boxes[at + 2]!, height: boxes[at + 3]! };
}

function corners({ x, y, width, height }: Rect): Point[] {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

/**
 * 描当前这一处用：同一行上挨着的框并成一个。引擎按文字对象给框，一行里常常好几个（中英混排一段一个对象），逐个描就
 * 成了一串小格子。上下基本对齐（竖着叠住矮的那个高度一半以上）、左右相接或重叠（空隙不超过高的那个高度的一半）的算
 * 挨着。
 */
export function joinLine(boxes: readonly Rect[]): Rect[] {
  const joined: Rect[] = [];
  // 从左往右并：后来的框左边不在前面那些的左边
  for (const box of [...boxes].sort((a, b) => a.x - b.x)) {
    const at = joined.findIndex((other) => {
      const overlap =
        Math.min(other.y + other.height, box.y + box.height) - Math.max(other.y, box.y);
      return (
        overlap > 0.5 * Math.min(other.height, box.height) &&
        box.x - (other.x + other.width) <= 0.5 * Math.max(other.height, box.height)
      );
    });
    const other = joined[at];
    if (!other) {
      joined.push(box);
      continue;
    }
    const x = Math.min(other.x, box.x);
    const y = Math.min(other.y, box.y);
    joined[at] = {
      x,
      y,
      width: Math.max(other.x + other.width, box.x + box.width) - x,
      height: Math.max(other.y + other.height, box.y + box.height) - y,
    };
  }
  return joined;
}

/** 一处命中的外框；没有框是 null。 */
function boxOf(page: PageFind, kind: Current['kind'], index: number): Rect | null {
  if (kind === 'ocr') {
    const state = page.ocrState;
    const match = page.ocr[index];
    if (state?.status !== 'done' || !match) return null;
    const quads = ocrMatchQuads(state, match);
    return quads.length > 0 ? quadBounds(quads.flat()) : null;
  }
  return page.rects ? matchBox(page.rects, index) : null;
}

function matchBox({ starts, boxes }: PageRects, index: number): Rect | null {
  const from = starts[index];
  const to = starts[index + 1];
  if (from === undefined || to === undefined || from === to) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (let i = from * 4; i < to * 4; i += 4) {
    left = Math.min(left, boxes[i]!);
    top = Math.min(top, boxes[i + 1]!);
    right = Math.max(right, boxes[i]! + boxes[i + 2]!);
    bottom = Math.max(bottom, boxes[i + 1]! + boxes[i + 3]!);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const area = (r: Rect) => r.width * r.height;

function intersection(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/** 和 `box` 叠得超过较小那个面积一半的命中里叠得最多的一处；没有是 -1。 */
function overlapping(rects: PageRects, box: Rect): number {
  let best = -1;
  let most = 0.5;
  for (let i = 0; i < rects.starts.length - 1; i++) {
    const other = matchBox(rects, i);
    if (!other) continue;
    const share = intersection(box, other) / Math.max(1e-6, Math.min(area(box), area(other)));
    if (share > most) {
      most = share;
      best = i;
    }
  }
  return best;
}

/**
 * 识别命中里不和页面文字命中叠在一起的那几处（下标）：识别命中的某个框和页面文字命中的某个框叠得超过较小那个面积一半
 * 的算同一处（识别出的字写成了文字层、或者页面本来就有字），只留页面文字的那一处。一个框一个框地比：折行的命中外框
 * 很大，按外框比会吞掉夹在中间不相干的识别命中。页面文字的框按上边排好，每个识别框只和上下对得上的比。
 */
function notOverlapping(
  rects: PageRects,
  matches: readonly OcrMatch[],
  state: Extract<OcrPageState, { status: 'done' }>,
): number[] {
  const boxes: Rect[] = [];
  let tallest = 0;
  for (let i = 0; i < rects.boxes.length; i += 4) {
    const box = rectAt(rects.boxes, i);
    boxes.push(box);
    tallest = Math.max(tallest, box.height);
  }
  boxes.sort((a, b) => a.y - b.y);
  /** `boxes` 里第一个上边不小于 `top` 的位置 */
  const firstAt = (top: number) => {
    let low = 0;
    let high = boxes.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (boxes[middle]!.y < top) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const covered = (box: Rect) => {
    for (let i = firstAt(box.y - tallest); i < boxes.length; i++) {
      const other = boxes[i]!;
      if (other.y >= box.y + box.height) break;
      if (intersection(box, other) > 0.5 * Math.min(area(box), area(other))) return true;
    }
    return false;
  };
  return matches.flatMap((match, nth) =>
    ocrMatchQuads(state, match).some((quad) => covered(quadBounds(quad))) ? [] : [nth],
  );
}

// ---------- 各份文档的会话 ----------

/** 一个编辑器里各份文档的查找会话。文档关了会话自己去掉。 */
export class FindRegistry {
  private readonly sessions = new Map<string, FindSession>();
  private readonly listeners = new Map<string, Set<() => void>>();

  get(documentId: string): FindSession | undefined {
    return this.sessions.get(documentId);
  }

  /** 这份文档的查找会话；没有就开一个（修改入口换过也重开）。 */
  ensure(options: FindSessionOptions): FindSession {
    const known = this.sessions.get(options.documentId);
    if (known && known.editor === options.editor) return known;
    known?.dispose();
    const session = new FindSession(options, this);
    this.sessions.set(options.documentId, session);
    this.notify(options.documentId);
    return session;
  }

  /** 这份文档的查找有变化（结果、会话开了关了）时叫 `listener`。 */
  subscribe(documentId: string, listener: () => void): () => void {
    let set = this.listeners.get(documentId);
    if (!set) this.listeners.set(documentId, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  notify(documentId: string): void {
    for (const listener of this.listeners.get(documentId) ?? []) listener();
  }

  remove(documentId: string): void {
    this.sessions.delete(documentId);
    this.notify(documentId);
  }
}

const registries = new WeakMap<EditorStore, FindRegistry>();

export function findRegistry(store: EditorStore): FindRegistry {
  let registry = registries.get(store);
  if (!registry) registries.set(store, (registry = new FindRegistry()));
  return registry;
}
