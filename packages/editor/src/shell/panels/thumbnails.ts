/** 宿主画缩略图的方法（{@link EditorHost.pageThumbnail}）。 */
export type ThumbnailFetch = (
  documentId: string,
  page: number,
  width: number,
  height: number,
) => Promise<string | null>;

/** 一张缩略图：哪份文档的哪一页、页面的修订号（页面改了就换）、框的像素尺寸。 */
export interface ThumbnailKey {
  readonly documentId: string;
  readonly page: number;
  readonly revision: number;
  readonly width: number;
  readonly height: number;
}

function pageKeyOf(key: ThumbnailKey): string {
  return `${key.documentId}\n${key.page}\n${key.width}x${key.height}`;
}

function keyOf(key: ThumbnailKey): string {
  return `${pageKeyOf(key)}\n${key.revision}`;
}

/**
 * 页面面板的缩略图：取回来的按 {@link ThumbnailKey} 缓存，最多留 `capacity` 张，最久没用的先丢。
 * 同时最多 `limit` 个请求在路上；排着的后要的先取，滚动的时候眼前这几页先出来；行滚出去了就不要了。
 *
 * 页面改了（修订号变了）、新的那张还没取回来的时候，{@link get} 先给这一页上一张：缩略图不闪一下空白。
 * 没画出来的不缓存，那一行下次出现时再要。
 */
export class ThumbnailLoader {
  /** 取回来的，最近用过的在后面；`page` 是不带修订号的那个键 */
  private readonly cache = new Map<string, { readonly url: string; readonly page: string }>();
  /** 每一页（不管修订号）最近取回的那张在 `cache` 里的键 */
  private readonly latest = new Map<string, string>();
  /** 排着的，后加的在后面；`wanted` 是有几行在等它 */
  private readonly waiting = new Map<string, { key: ThumbnailKey; wanted: number }>();
  private readonly loading = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly fetch: ThumbnailFetch,
    private readonly limit = 3,
    private readonly capacity = 300,
  ) {}

  /** 这一页的缩略图（data URL）：正好这个修订号的，没有就先给上一张；都没有是 undefined。 */
  get(key: ThumbnailKey): string | undefined {
    const exact = this.cache.get(keyOf(key));
    if (exact) return exact.url;
    const previous = this.latest.get(pageKeyOf(key));
    return previous === undefined ? undefined : this.cache.get(previous)?.url;
  }

  /** 有一行要这张缩略图。返回“不要了”（行滚出去、页面又改了）。 */
  want(key: ThumbnailKey): () => void {
    const id = keyOf(key);
    const cached = this.cache.get(id);
    if (cached) {
      // 用到了：挪到最后，最晚丢
      this.cache.delete(id);
      this.cache.set(id, cached);
      return () => undefined;
    }
    if (!this.loading.has(id)) {
      const entry = this.waiting.get(id);
      this.waiting.delete(id);
      this.waiting.set(id, { key, wanted: (entry?.wanted ?? 0) + 1 });
      this.pump();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = this.waiting.get(id);
      if (!entry) return;
      if (entry.wanted <= 1) this.waiting.delete(id);
      else this.waiting.set(id, { ...entry, wanted: entry.wanted - 1 });
    };
  }

  /** 有缩略图取回来了就通知。返回取消订阅的函数。 */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private pump(): void {
    while (this.loading.size < this.limit && this.waiting.size > 0) {
      const id = [...this.waiting.keys()].pop()!;
      const { key } = this.waiting.get(id)!;
      this.waiting.delete(id);
      this.loading.add(id);
      void this.fetch(key.documentId, key.page, key.width, key.height)
        .catch(() => null)
        .then((url) => {
          this.loading.delete(id);
          if (url) {
            this.remember(id, pageKeyOf(key), url);
            for (const listener of [...this.listeners]) listener();
          }
          this.pump();
        });
    }
  }

  private remember(id: string, page: string, url: string): void {
    this.cache.delete(id);
    this.cache.set(id, { url, page });
    this.latest.set(page, id);
    while (this.cache.size > this.capacity) {
      const [oldest, entry] = this.cache.entries().next().value!;
      this.cache.delete(oldest);
      if (this.latest.get(entry.page) === oldest) this.latest.delete(entry.page);
    }
  }
}
