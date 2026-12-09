import { describe, expect, it } from 'vitest';
import { ThumbnailLoader } from './thumbnails';
import type { ThumbnailKey } from './thumbnails';

interface Call {
  readonly page: number;
  readonly resolve: (url: string | null) => void;
}

function fakeFetch() {
  const calls: Call[] = [];
  const fetch = (_documentId: string, page: number) =>
    new Promise<string | null>((resolve) => calls.push({ page, resolve }));
  return { calls, fetch };
}

function key(page: number, revision = 0): ThumbnailKey {
  return { documentId: 'doc', page, revision, width: 96, height: 128 };
}

async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe('ThumbnailLoader', () => {
  it('同时最多 limit 个在路上；排着的后要的先取；取回来的缓存，通知订阅者', async () => {
    const { calls, fetch } = fakeFetch();
    const loader = new ThumbnailLoader(fetch, 2);
    let notified = 0;
    loader.subscribe(() => notified++);
    for (const page of [0, 1, 2, 3]) loader.want(key(page));
    expect(calls.map((c) => c.page)).toEqual([0, 1]);

    calls[0]!.resolve('url-0');
    await settle();
    expect(loader.get(key(0))).toBe('url-0');
    expect(notified).toBe(1);
    // 空出一个位置，排着的里面最后要的先取
    expect(calls.map((c) => c.page)).toEqual([0, 1, 3]);

    // 缓存里有的不再取
    loader.want(key(0));
    expect(calls).toHaveLength(3);
  });

  it('滚出去的行不要了就不取；几行要同一张时都不要了才不取', async () => {
    const { calls, fetch } = fakeFetch();
    const loader = new ThumbnailLoader(fetch, 1);
    loader.want(key(0));
    const releaseA = loader.want(key(1));
    const releaseB = loader.want(key(1));
    const release2 = loader.want(key(2));
    release2();
    releaseA();
    calls[0]!.resolve('url-0');
    await settle();
    expect(calls.map((c) => c.page)).toEqual([0, 1]);
    releaseB();
  });

  it('页面改了、新的还没取回来时先给上一张；没画出来的不缓存', async () => {
    const { calls, fetch } = fakeFetch();
    const loader = new ThumbnailLoader(fetch);
    loader.want(key(0, 1));
    calls[0]!.resolve('old');
    await settle();
    loader.want(key(0, 2));
    expect(loader.get(key(0, 2))).toBe('old');
    calls[1]!.resolve(null);
    await settle();
    expect(loader.get(key(0, 2))).toBe('old');
    loader.want(key(0, 2));
    expect(calls).toHaveLength(3);
    calls[2]!.resolve('new');
    await settle();
    expect(loader.get(key(0, 2))).toBe('new');
    expect(loader.get(key(1))).toBeUndefined();
  });

  it('最多留 capacity 张，最久没用的先丢', async () => {
    const { calls, fetch } = fakeFetch();
    const loader = new ThumbnailLoader(fetch, 5, 2);
    for (const page of [0, 1]) loader.want(key(page));
    calls[0]!.resolve('url-0');
    calls[1]!.resolve('url-1');
    await settle();
    loader.want(key(0));
    loader.want(key(2));
    calls[2]!.resolve('url-2');
    await settle();
    expect(loader.get(key(1))).toBeUndefined();
    expect(loader.get(key(0))).toBe('url-0');
    expect(loader.get(key(2))).toBe('url-2');
  });
});
