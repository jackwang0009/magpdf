// @vitest-environment node
// 查找在几百页的文档上用多少内存、多快（《交互设计》6.17）。写成 .mjs：编辑器包的类型里没有 Node 的接口。
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { createEditorStore } from './editorStore';
import { findRegistry } from './findSession';

const PAGES = 500;

/** GitHub 的机器慢，时间的断言会误报（出第一处的 300 ms 里停顿就占了 200 ms）：那里只量、只查内存。 */
const TIMED = !process.env.CI;

/** 开着 `--expose_gc` 拿一个能强制回收的 `gc`。 */
function collector() {
  setFlagsFromString('--expose_gc');
  return runInNewContext('gc');
}

/** 堆和数组缓冲区一共用了多少字节。 */
function used() {
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
}

/** 一页 3000 个字（中英混排，50 多行）。每次调用都是新的字符串。 */
function longPage(seed) {
  const words = ['shipper', 'consignee', 'freight', 'the', 'vessel', 'seal', '收货人', '箱号'];
  let state = seed + 1;
  let text = '';
  while (text.length < 3000) {
    let line = `${seed}`;
    while (line.length < 58) {
      state = (state * 75 + 74) % 65537;
      line += ` ${words[state % words.length]}`;
    }
    text += `${line}\n`;
  }
  return text.slice(0, 3000);
}

async function until(condition, what) {
  const end = Date.now() + 60_000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`没等到：${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('几百页的文档', () => {
  it('500 页、每页 3000 字：内存不超过 30 MB，换查找词 300 ms 内出第一处，找的时候分段', async () => {
    const gc = collector();
    const store = createEditorStore();
    store.getState().openDocument({
      id: 'big',
      name: 'big.pdf',
      dirty: false,
      version: 1,
      pages: Array.from({ length: PAGES }, (_, index) => ({
        index,
        key: index + 1,
        width: 600,
        height: 800,
        objects: [],
        revision: index + 1,
      })),
    });
    let reads = 0;
    const editor = {
      pageText: (page) => {
        reads++;
        return Promise.resolve({ version: 1, text: longPage(page) });
      },
      textRects: (_page, ranges) =>
        Promise.resolve({
          version: 1,
          rects: ranges.map(({ from, to }) => [
            {
              x: (from % 60) * 8,
              y: Math.floor(from / 60) * 14,
              width: (to - from) * 8,
              height: 12,
            },
          ]),
        }),
    };
    gc();
    const before = used();
    const find = findRegistry(store).ensure({
      store,
      documentId: 'big',
      editor,
      view: { reveal: () => undefined },
    });
    store.getState().openFind('big');
    store.getState().setFindQuery('big', 'e');
    find.step(1);
    await until(() => find.status.done && find.status.searched === PAGES, '读完、找完');
    expect(reads).toBe(PAGES);
    // “e”这样的词十几万处
    expect(find.status.total).toBeGreaterThan(100_000);
    gc();
    const memory = used() - before;

    // 字都读到了：换一个词，量到出第一处、到找完的时间，和最长的一段占了多久
    const gaps = [];
    let last = performance.now();
    let beating = true;
    const beat = () => {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
      if (beating) setImmediate(beat);
    };
    setImmediate(beat);
    const timings = [];
    for (const query of ['the', '收货人', 'ｓｈｉｐｐｅｒ']) {
      // 先清掉上一个词的结果（空的查找词马上生效），不然“有当前这一处”等到的还是上一个词的
      store.getState().setFindQuery('big', '');
      const started = performance.now();
      store.getState().setFindQuery('big', query);
      await until(() => find.status.at > 0, `“${query}”的第一处`);
      const first = performance.now() - started;
      await until(() => find.status.done, `“${query}”找完`);
      timings.push(`${query} ${first.toFixed(0)}/${(performance.now() - started).toFixed(0)} ms`);
      expect(find.status.total).toBeGreaterThan(1000);
      if (TIMED) expect(first).toBeLessThan(300);
    }
    beating = false;
    const longest = gaps.reduce((most, gap) => Math.max(most, gap), 0);
    console.log(
      `查找 500 页 × 3000 字：内存 ${(memory / 1024 / 1024).toFixed(1)} MB；换词后出第一处/找完 ` +
        `${timings.join('、')}（含停顿 200 ms）；占着不放最长 ${longest.toFixed(1)} ms`,
    );
    expect(memory).toBeLessThan(30 * 1024 * 1024);
    // 一段实测 8 ms 上下；给回收内存留余量（不分段的话找完要 80 ms 左右）
    if (TIMED) expect(longest).toBeLessThan(50);
    find.dispose();
  }, 120_000);
});
