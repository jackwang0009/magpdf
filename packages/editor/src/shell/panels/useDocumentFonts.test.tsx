// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { DocumentFont } from '@magpdf/protocol';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor, PageFontList } from '../../document/documentEditor';
import { editorStore } from '../../store/editorStore';
import { FONT_RESCAN_DELAY_MS, useDocumentFonts } from './useDocumentFonts';
import type { DocumentFonts } from './useDocumentFonts';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const opened: string[] = [];

/** 开一份 `count` 页的文档 */
function open(id: string, count: number, version = 0) {
  opened.push(id);
  editorStore.getState().openDocument({
    id,
    name: `${id}.pdf`,
    dirty: false,
    version,
    pages: Array.from({ length: count }, (_, index) => ({
      index,
      width: 600,
      height: 800,
      objects: [],
    })),
  });
}

/** 改文档的版本号（引擎推来了变化） */
function bump(id: string, version: number) {
  act(() => {
    const doc = editorStore.getState().documents[id]!;
    editorStore.getState().updateSnapshot(id, { ...doc.snapshot, version });
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  for (const id of opened.splice(0)) editorStore.getState().closeDocument(id);
  vi.useRealTimers();
});

/** 一次问字体：记下问的页，由测试决定什么时候、怎么回答 */
interface Call {
  readonly pages: readonly number[];
  /** 不给结果就按页回每页一款字体 */
  resolve(result?: readonly PageFontList[]): void;
  reject(error: unknown): void;
}

function fakeEditor(label = 'Arial') {
  const calls: Call[] = [];
  const fontsOf = (page: number): readonly DocumentFont[] => [
    { name: `${label}-${page}`, state: 'system', family: label, uses: 1 },
  ];
  const editor = {
    documentFonts: (pages: readonly number[]) =>
      new Promise<readonly PageFontList[]>((resolve, reject) => {
        calls.push({
          pages,
          resolve: (result) =>
            resolve(result ?? pages.map((page) => ({ page, fonts: fontsOf(page) }))),
          reject,
        });
      }),
  } as unknown as DocumentEditor;
  return { editor, calls, fontsOf };
}

let latest: DocumentFonts | null = null;

function Probe(props: {
  readonly documentId: string | null;
  readonly editor: DocumentEditor | undefined;
  readonly active?: boolean;
}) {
  latest = useDocumentFonts(props.documentId, props.editor, props.active);
  return null;
}

function render(props: Parameters<typeof Probe>[0]) {
  container ??= document.createElement('div');
  if (!root) {
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => root!.render(<Probe {...props} />));
}

/** 让在途的承诺都走完 */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

/** 让（假的）时间走 `ms` 毫秒，把到点触发的更新处理掉 */
async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** 回答一次问，并等界面更新 */
async function answer(call: Call | undefined, result?: readonly PageFontList[]) {
  if (!call) throw new Error('还没有人问');
  await act(async () => {
    call.resolve(result);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

const rangeOf = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => from + index);

describe('字体扫描：分批', () => {
  beforeEach(() => {
    latest = null;
  });

  it('一批 20 页，一批回来了才问下一批；问完了是 done，进度走到总页数', async () => {
    open('doc', 45);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    expect(calls.map((call) => call.pages)).toEqual([rangeOf(0, 20)]);
    expect(latest).toMatchObject({ status: 'scanning', scanned: 0, total: 45 });

    await settle();
    // 第一批还没回来：不问第二批
    expect(calls).toHaveLength(1);

    await answer(calls[0]);
    expect(calls.map((call) => call.pages)).toEqual([rangeOf(0, 20), rangeOf(20, 40)]);
    expect(latest).toMatchObject({ status: 'scanning', scanned: 20 });
    expect(latest!.pages.size).toBe(20);

    await answer(calls[1]);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.pages).toEqual(rangeOf(40, 45));
    expect(latest).toMatchObject({ status: 'scanning', scanned: 40 });

    await answer(calls[2]);
    expect(calls).toHaveLength(3);
    expect(latest).toMatchObject({ status: 'done', scanned: 45, total: 45, error: null });
    expect(latest!.pages.size).toBe(45);
    expect(latest!.pages.get(44)).toEqual([
      { name: 'Arial-44', state: 'system', family: 'Arial', uses: 1 },
    ]);
  });

  it('从当前页所在的那一批开始，再往后，最后回头', async () => {
    open('doc', 100);
    editorStore.getState().setCurrentPage('doc', 45);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    for (let i = 0; i < 5; i++) {
      await answer(calls[i]);
    }
    expect(calls.map((call) => call.pages[0])).toEqual([40, 60, 80, 0, 20]);
    expect(latest?.status).toBe('done');
  });

  it('没有页的文档：不问，直接是 done', async () => {
    open('doc', 0);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    await settle();
    expect(calls).toEqual([]);
    expect(latest).toMatchObject({ status: 'done', total: 0, scanned: 0 });
  });

  it('没有文档、文档不是引擎打开的（没有 documentFonts）：返回 null，不问', async () => {
    open('doc', 3);
    const { editor, calls } = fakeEditor();
    render({ documentId: null, editor });
    expect(latest).toBeNull();
    render({ documentId: 'doc', editor: undefined });
    expect(latest).toBeNull();
    render({ documentId: 'doc', editor: {} as DocumentEditor });
    expect(latest).toBeNull();
    await settle();
    expect(calls).toEqual([]);
  });

  it('宿主每次给一个新的 editor 对象：不重新开始', async () => {
    open('doc', 3);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    render({ documentId: 'doc', editor: { ...editor } as DocumentEditor });
    render({ documentId: 'doc', editor: { ...editor } as DocumentEditor });
    expect(calls).toHaveLength(1);
    await answer(calls[0]);
    expect(latest?.status).toBe('done');
    expect(calls).toHaveLength(1);
  });
});

describe('字体扫描：文档变了', () => {
  it('版本变了：马上停下旧的一轮，等 500 ms 没再变才重新查；旧结果先留着，新的一批一批换上去，不闪成空', async () => {
    vi.useFakeTimers();
    open('doc', 25);
    const { editor, calls } = fakeEditor('Old');
    render({ documentId: 'doc', editor });
    await answer(calls[0]);
    await answer(calls[1]);
    expect(latest).toMatchObject({ status: 'done', scanned: 25 });
    expect(latest!.pages.get(3)![0]!.name).toBe('Old-3');

    // 文档变了：重新查要等 500 ms
    bump('doc', 1);
    await tick(FONT_RESCAN_DELAY_MS - 1);
    expect(calls).toHaveLength(2);
    expect(latest!.pages.size).toBe(25);

    // 又变了：重新计 500 ms
    bump('doc', 2);
    await tick(FONT_RESCAN_DELAY_MS - 1);
    expect(calls).toHaveLength(2);
    await tick(1);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.pages).toEqual(rangeOf(0, 20));

    // 重新查的时候：旧结果还在，进度从 0 起，状态是 scanning
    expect(latest).toMatchObject({ status: 'scanning', scanned: 0, total: 25 });
    expect(latest!.pages.size).toBe(25);
    expect(latest!.pages.get(3)![0]!.name).toBe('Old-3');

    // 新的一批回来：这一批换成新的，没查到的页还是旧的
    const fresh = (page: number): PageFontList => ({
      page,
      fonts: [{ name: 'New', state: 'embedded', uses: 2 }],
    });
    await answer(calls[2], rangeOf(0, 20).map(fresh));
    expect(latest!.pages.size).toBe(25);
    expect(latest!.pages.get(3)![0]!.name).toBe('New');
    expect(latest!.pages.get(22)![0]!.name).toBe('Old-22');

    await answer(calls[3], rangeOf(20, 25).map(fresh));
    expect(latest).toMatchObject({ status: 'done', scanned: 25 });
    expect(latest!.pages.get(22)![0]!.name).toBe('New');
  });

  it('版本变了的时候这一轮还在查：在途的结果不要了，也不再问下一批', async () => {
    vi.useFakeTimers();
    open('doc', 45);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    expect(calls).toHaveLength(1);

    bump('doc', 1);
    // 旧的那一批这时候才回来
    await answer(calls[0]);
    expect(calls).toHaveLength(1);
    expect(latest!.pages.size).toBe(0);

    await tick(FONT_RESCAN_DELAY_MS);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.pages).toEqual(rangeOf(0, 20));
  });

  it('页数变少了：重新查开始时超出页数的旧结果就去掉', async () => {
    vi.useFakeTimers();
    open('doc', 30);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    await answer(calls[0]);
    await answer(calls[1]);
    expect(latest!.pages.size).toBe(30);

    act(() => {
      const doc = editorStore.getState().documents.doc!;
      editorStore.getState().updateSnapshot('doc', {
        ...doc.snapshot,
        version: 1,
        pages: doc.snapshot.pages.slice(0, 10),
      });
    });
    await tick(FONT_RESCAN_DELAY_MS);
    expect(latest).toMatchObject({ status: 'scanning', total: 10 });
    expect([...latest!.pages.keys()].sort((a, b) => a - b)).toEqual(rangeOf(0, 10));
    expect(calls[2]!.pages).toEqual(rangeOf(0, 10));
  });

  it('重新查是从那时候的当前页开始的', async () => {
    vi.useFakeTimers();
    open('doc', 60);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    await answer(calls[0]);
    await answer(calls[1]);
    await answer(calls[2]);
    bump('doc', 1);
    act(() => editorStore.getState().setCurrentPage('doc', 50));
    await tick(FONT_RESCAN_DELAY_MS);
    expect(calls[3]!.pages[0]).toBe(40);
  });
});

describe('字体扫描：换文档、卸载', () => {
  it('换文档：在途的结果丢掉，不会记到新文档上；新文档从头查', async () => {
    open('a', 30);
    open('b', 5);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'a', editor });
    expect(calls).toHaveLength(1);

    render({ documentId: 'b', editor });
    // 新文档的第一次渲染就是“查了 0 页”，不带着旧文档的结果
    expect(latest).toMatchObject({ status: 'scanning', scanned: 0, total: 5 });
    expect(latest!.pages.size).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.pages).toEqual(rangeOf(0, 5));

    // 旧文档那一批这时候才回来
    await answer(calls[0], [{ page: 0, fonts: [{ name: 'FromA', state: 'missing', uses: 1 }] }]);
    expect(latest!.pages.size).toBe(0);
    expect(calls).toHaveLength(2);

    await answer(calls[1]);
    expect(latest).toMatchObject({ status: 'done', total: 5, scanned: 5 });
    expect([...latest!.pages.values()].flat().some((font) => font.name === 'FromA')).toBe(false);
  });

  it('换回旧文档：旧文档的结果不留着，重新查', async () => {
    open('a', 3);
    open('b', 3);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'a', editor });
    await answer(calls[0]);
    render({ documentId: 'b', editor });
    await answer(calls[1]);
    render({ documentId: 'a', editor });
    expect(latest!.pages.size).toBe(0);
    expect(calls).toHaveLength(3);
  });

  it('卸载：在途的结果不处理，不再问下一批', async () => {
    open('doc', 45);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    act(() => root!.unmount());
    root = null;
    await act(async () => {
      calls[0]!.resolve();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
  });
});

describe('字体扫描：失败和重试', () => {
  it('某一批失败了：停下，状态是 failed，带着原因；已经查到的先留着', async () => {
    open('doc', 45);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    await answer(calls[0]);
    await act(async () => {
      calls[1]!.reject({ code: 9001, message: '引擎出错了' });
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(latest).toMatchObject({ status: 'failed', error: '引擎出错了', scanned: 20 });
    expect(latest!.pages.size).toBe(20);
    // 停下了，不再往下问
    expect(calls).toHaveLength(2);
  });

  it('重试：重新查一轮，不用等；查成了就是 done，没有错误', async () => {
    open('doc', 25);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    await act(async () => {
      calls[0]!.reject(new Error('读不出来'));
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(latest).toMatchObject({ status: 'failed', error: '读不出来' });

    act(() => latest!.retry());
    expect(calls).toHaveLength(2);
    expect(calls[1]!.pages).toEqual(rangeOf(0, 20));
    expect(latest).toMatchObject({ status: 'scanning', error: null, scanned: 0 });

    await answer(calls[1]);
    await answer(calls[2]);
    expect(latest).toMatchObject({ status: 'done', scanned: 25, error: null });
    expect(latest!.pages.size).toBe(25);
  });

  it('失败之后文档又变了：自动重新查', async () => {
    vi.useFakeTimers();
    open('doc', 5);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor });
    await act(async () => {
      calls[0]!.reject(new Error('读不出来'));
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(latest?.status).toBe('failed');
    bump('doc', 1);
    await tick(FONT_RESCAN_DELAY_MS);
    expect(calls).toHaveLength(2);
    expect(latest).toMatchObject({ status: 'scanning', error: null });
  });
});

describe('字体扫描：面板被盖住', () => {
  it('active 是 false 时不查；变成 true 才开始', async () => {
    open('doc', 5);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor, active: false });
    await settle();
    expect(calls).toEqual([]);
    expect(latest).toMatchObject({ status: 'scanning', scanned: 0 });

    render({ documentId: 'doc', editor, active: true });
    expect(calls).toHaveLength(1);
  });

  it('查的过程中被盖住：这一轮停下，在途的结果不要；露出来了从头再查', async () => {
    open('doc', 45);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor, active: true });
    render({ documentId: 'doc', editor, active: false });
    await answer(calls[0]);
    expect(calls).toHaveLength(1);
    expect(latest!.pages.size).toBe(0);

    render({ documentId: 'doc', editor, active: true });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.pages).toEqual(rangeOf(0, 20));
  });

  it('查完了之后盖住又露出来，文档没变：不用再查；变过了才再查', async () => {
    open('doc', 5);
    const { editor, calls } = fakeEditor();
    render({ documentId: 'doc', editor, active: true });
    await answer(calls[0]);
    expect(latest?.status).toBe('done');

    render({ documentId: 'doc', editor, active: false });
    render({ documentId: 'doc', editor, active: true });
    expect(calls).toHaveLength(1);
    expect(latest?.status).toBe('done');

    render({ documentId: 'doc', editor, active: false });
    bump('doc', 1);
    render({ documentId: 'doc', editor, active: true });
    // 盖住期间变的：露出来就查，不用再等
    expect(calls).toHaveLength(2);
  });
});
