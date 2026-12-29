import { EVENT, METHOD } from '@magpdf/protocol';
import type { TextRange } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import { ocrDone, ocrLine } from '../document/ocrFixtures';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import type { FakeObject, FakePage } from '../engine/fakeEngine';
import type { Rect } from '../geometry';
import { createEditorStore } from './editorStore';
import { FIND_DEBOUNCE_MS, findRegistry, joinLine } from './findSession';
import type { FindSession } from './findSession';

function textObject(id: number, content: string, x: number, y: number): FakeObject {
  const lines = content.split('\n');
  const width = Math.max(...lines.map((line) => [...line].length)) * 6;
  return {
    id,
    kind: 'text',
    bbox: [x, y - (lines.length - 1) * 12, x + width, y + 12],
    text: { content, font: 'Helvetica', size: 10 },
  };
}

function page(pageId: number, objects: FakeObject[], rotate = 0): FakePage {
  // 转 90° 的页：纸是 440×300，显示出来是 300×440
  const turned = rotate % 180 !== 0;
  return {
    pageId,
    width: 300,
    height: 440,
    rotate,
    cropBox: turned ? [0, 0, 440, 300] : [0, 0, 300, 440],
    objects,
  };
}

/** 第 1 页两处 acme，第 2 页（转 90°）一处，第 3 页一处也没有，第 4 页两处。 */
function fourPages(): FakePage[] {
  return [
    page(20, [textObject(1, 'SHIPPER ACME', 20, 400), textObject(2, 'acme co', 20, 300)]),
    page(21, [textObject(3, 'Notify: Ａcme', 30, 40)], 90),
    page(22, [textObject(4, 'nothing here', 20, 400)]),
    page(23, [textObject(5, 'ACME', 20, 400), textObject(6, 'x acme x', 20, 200)]),
  ];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string): Promise<void> {
  // 按时间算：Windows 上定时器一格约 16 ms
  const end = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`没等到：${what}`);
    await sleep(5);
  }
}

const sessions: FindSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

async function opened(pages: FakePage[] = fourPages()) {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('清单.pdf', pages);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await sleep(10);
  const id = 'engine-1';
  const editor = session.documentEditor(id)!;
  const reveal = vi.fn();
  const find = findRegistry(store).ensure({
    store,
    documentId: id,
    editor,
    view: { reveal },
  });
  sessions.push(find);
  /** 打开查找条、输入查找词，等找完 */
  const search = async (query: string) => {
    store.getState().openFind(id);
    store.getState().setFindQuery(id, query);
    await sleep(FIND_DEBOUNCE_MS + 20);
    await until(() => find.status.active && find.status.done, `找完“${query}”`);
  };
  const settled = () => until(() => find.status.done, '重新找完');
  const current = () => `${find.status.at}/${find.status.total}`;
  /** 当前这一处在第几页、外框在哪（页面坐标，取整） */
  const focus = () => {
    const count = store.getState().documents[id]!.snapshot.pages.length;
    const marks = find.marks(Array.from({ length: count }, (_, i) => i));
    if (!marks?.focus) return null;
    const points = marks.focus.quads.flat();
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    return {
      page: marks.focus.page,
      box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(Math.round),
    };
  };
  const textPages = () =>
    engine.transport.sent<{ pageId: number }>(METHOD.TEXT_PAGE).map((p) => p.pageId);
  return {
    engine,
    store,
    session,
    id,
    editor,
    reveal,
    find,
    search,
    settled,
    current,
    focus,
    textPages,
  };
}

describe('整篇文档里找页面上的字', () => {
  it('从视口所在页起往后取第一处，露出来，框换成页面坐标', async () => {
    const context = await opened();
    context.store.getState().setCurrentPage(context.id, 1);
    await context.search('acme');
    // 前面第 1 页有两处
    expect(context.current()).toBe('3/5');
    expect(context.find.status.searched).toBe(4);
    await until(() => context.reveal.mock.calls.length > 0, '露出来');
    const [pageIndex, rect] = context.reveal.mock.calls.at(-1)!;
    expect(pageIndex).toBe(1);
    // 转 90° 的页：用户空间横着的一行字，页面上竖着
    expect(rect.height).toBeGreaterThan(rect.width);
    expect(context.focus()).toMatchObject({ page: 1 });
    // 读字从视口所在页起
    expect(context.textPages()[0]).toBe(21);
  });

  it('一页里按引擎给的先后；下一处、上一处跨页绕圈', async () => {
    const context = await opened();
    await context.search('acme');
    expect(context.current()).toBe('1/5');
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      context.find.step(1);
      seen.push(context.find.status.at);
    }
    expect(seen).toEqual([2, 3, 4, 5, 1]);
    context.find.step(-1);
    expect(context.current()).toBe('5/5');
    context.find.step(-1);
    expect(context.current()).toBe('4/5');
    await until(() => context.reveal.mock.calls.at(-1)?.[0] === 3, '翻到第 4 页');
  });

  it('全部页面都标黄，只有当前这一处描边；第一处框在那个字上', async () => {
    const context = await opened();
    await context.search('acme');
    await until(
      () => context.find.marks([0, 1, 2, 3])!.fill.flatMap((f) => f.quads).length === 5,
      '框',
    );
    // SHIPPER ACME：每个字 6 pt，ACME 从第 8 个字起，页面坐标 y 从上往下
    expect(context.focus()).toEqual({ page: 0, box: [68, 28, 92, 40] });
  });

  it('跨行、空格、行尾连字符、内容组里的字', async () => {
    const context = await opened([
      page(20, [
        textObject(1, '收 货 人：王', 20, 400),
        textObject(2, 'the ship\u00ad\nment of goods', 20, 300),
        {
          id: 3,
          kind: 'form',
          bbox: [20, 100, 200, 140],
          form: { children: [textObject(9, 'INSIDE FORM', 30, 110)] },
        },
      ]),
    ]);
    await context.search('收货人');
    expect(context.current()).toBe('1/1');
    await context.search('shipment');
    expect(context.current()).toBe('1/1');
    await context.search('ship-ment');
    expect(context.current()).toBe('1/1');
    await context.search('inside form');
    expect(context.current()).toBe('1/1');
    // 跨两行的一处是两个框
    await context.search('shipment of');
    await until(() => context.focus() !== null, '框');
    expect(context.find.marks([0])!.focus!.quads).toHaveLength(2);
  });

  it('找不到就是零处；清空查找词就没在找', async () => {
    const context = await opened();
    await context.search('zebra');
    expect(context.find.status).toMatchObject({ active: true, total: 0, done: true });
    context.store.getState().setFindQuery(context.id, '');
    expect(context.find.status.active).toBe(false);
    expect(context.find.marks([0])).toBeNull();
  });

  it('停下 200 ms 才开始找；回车马上找', async () => {
    const context = await opened();
    context.store.getState().openFind(context.id);
    await sleep(20);
    context.store.getState().setFindQuery(context.id, 'acme');
    await sleep(FIND_DEBOUNCE_MS / 2);
    expect(context.find.status.active).toBe(false);
    context.find.step(1);
    expect(context.find.status.active).toBe(true);
    await until(() => context.find.status.done, '找完');
    // 回车是“马上找”，当前这一处还是第一处
    expect(context.current()).toBe('1/5');
  });

  it('换查找词用已经读到的字，不再问引擎', async () => {
    const context = await opened();
    await context.search('acme');
    const asked = context.textPages().length;
    expect(asked).toBe(4);
    await context.search('nothing');
    expect(context.current()).toBe('1/1');
    expect(context.textPages()).toHaveLength(asked);
  });

  it('关掉查找条去掉标记；再打开接着用原来的词', async () => {
    const context = await opened();
    await context.search('acme');
    context.store.getState().closeFind(context.id);
    expect(context.find.marks([0])).toBeNull();
    expect(context.find.status.active).toBe(false);
    context.store.getState().openFind(context.id);
    await until(() => context.find.status.done && context.find.status.active, '找完');
    expect(context.current()).toBe('1/5');
    expect(context.store.getState().documents[context.id]!.find!.query).toBe('acme');
  });

  it('查找条关了、文档关了就不再读', async () => {
    const context = await opened(
      Array.from({ length: 30 }, (_, i) => page(100 + i, [textObject(i + 1, 'acme', 20, 400)])),
    );
    const release = context.engine.transport.hold(METHOD.TEXT_PAGE);
    context.store.getState().openFind(context.id);
    await sleep(10);
    // 一次只挂两个请求
    expect(context.textPages()).toHaveLength(2);
    context.store.getState().closeFind(context.id);
    release();
    await sleep(50);
    expect(context.textPages()).toHaveLength(2);
    context.store.getState().openFind(context.id);
    context.store.getState().closeDocument(context.id);
    await sleep(20);
    expect(findRegistry(context.store).get(context.id)).toBeUndefined();
  });
});

describe('文档改了以后结果跟着变', () => {
  it('删掉前面一处：当前这一处还是原来那一处，不滚动', async () => {
    const context = await opened();
    await context.search('acme');
    context.find.step(1);
    context.find.step(1);
    expect(context.current()).toBe('3/5');
    await until(() => context.reveal.mock.calls.at(-1)?.[0] === 1, '翻到第 2 页');
    const revealed = context.reveal.mock.calls.length;
    const before = context.textPages().length;
    context.editor.deleteObjects(['p0-1']);
    await until(() => context.find.status.total === 4 && context.find.status.done, '重新找');
    expect(context.current()).toBe('2/4');
    expect(context.focus()?.page).toBe(1);
    expect(context.reveal.mock.calls.length).toBe(revealed);
    // 只重新读改过的那一页
    expect(context.textPages().slice(before)).toEqual([20]);
    context.editor.undo();
    await until(() => context.find.status.total === 5 && context.find.status.done, '撤销以后');
    expect(context.current()).toBe('3/5');
  });

  it('删掉当前这一处：取它后面最近的一处', async () => {
    const context = await opened();
    await context.search('acme');
    context.find.step(1);
    context.find.step(1);
    context.find.step(1);
    expect(context.current()).toBe('4/5');
    // 第 4 页第一处
    context.editor.deleteObjects(['p3-5']);
    await until(() => context.find.status.total === 4 && context.find.status.done, '重新找');
    expect(context.current()).toBe('4/4');
    await until(() => context.focus() !== null, '框');
    expect(context.focus()!.page).toBe(3);
  });

  it('删掉当前这一页：取后面最近的一处', async () => {
    const context = await opened();
    await context.search('acme');
    context.find.step(1);
    context.find.step(1);
    expect(context.current()).toBe('3/5');
    await context.session.deletePages(context.id, [1]);
    await until(() => context.find.status.pages === 3 && context.find.status.done, '重新找');
    expect(context.current()).toBe('3/4');
    await until(() => context.focus() !== null, '框');
    expect(context.focus()!.page).toBe(2);
  });

  it('挪页以后当前这一处跟着页走', async () => {
    const context = await opened();
    await context.search('acme');
    context.find.step(1);
    context.find.step(1);
    expect(context.current()).toBe('3/5');
    // 第 2 页挪到最后
    expect(await context.session.movePages(context.id, [1], 3)).toBe(true);
    await until(() => context.find.status.done && context.find.status.at === 5, '重新找');
    await until(() => context.focus() !== null, '框');
    expect(context.focus()!.page).toBe(3);
  });

  it('框的版本和字的版本对不上：这一页重新读', async () => {
    const context = await opened();
    // 头两页的字按现在的版本读、应答晚到；中间版本往前走了，框就对不上
    const release = context.engine.transport.hold(METHOD.TEXT_PAGE);
    context.store.getState().openFind(context.id);
    context.store.getState().setFindQuery(context.id, 'acme');
    await until(() => context.textPages().length === 2, '问了两页');
    context.engine.advanceVersionSilently(1);
    release();
    await until(() => context.find.status.done && context.focus() !== null, '框');
    expect(context.current()).toBe('1/5');
    // 第 1 页重新读了一遍
    expect(context.textPages().filter((id) => id === 20)).toHaveLength(2);
  });

  it('裁到看不见的字不算，取消裁剪又算上', async () => {
    const context = await opened();
    await context.search('acme');
    expect(context.current()).toBe('1/5');
    // 第 4 页只留上面一截：下面那行“x acme x”到了可见区域以外
    context.editor.cropPage!(3, { x: 0, y: 0, width: 300, height: 140 });
    await until(() => context.find.status.total === 4 && context.find.status.done, '裁剪以后');
    await context.session.resetCropBox(context.id, [3]);
    await until(() => context.find.status.total === 5 && context.find.status.done, '取消裁剪以后');
  });

  it('引擎重启以后重新读', async () => {
    const context = await opened();
    await context.search('acme');
    const before = context.textPages().length;
    context.engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const restored = context.engine.restart([{ name: '清单.pdf', pages: fourPages() }]);
    context.engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await until(() => context.textPages().length >= before + 4 && context.find.status.done, '重读');
    expect(context.current()).toBe('1/5');
  });
});

describe('每份文档各记各的', () => {
  it('两份文档两个查找词，关掉一份不影响另一份', async () => {
    const context = await opened();
    await context.search('acme');
    const { store } = context;
    const other = store.getState().documents[context.id]!.snapshot;
    store.getState().openDocument({ ...other, id: 'mock', name: '另一份' });
    store.getState().openFind('mock');
    store.getState().setFindQuery('mock', 'xyz');
    store.getState().activateDocument(context.id);
    expect(store.getState().documents[context.id]!.find!.query).toBe('acme');
    expect(store.getState().documents['mock']!.find!.query).toBe('xyz');
    store.getState().closeDocument('mock');
    expect(context.current()).toBe('1/5');
  });
});

/** 只有页面列表的文档（不接引擎）。 */
function mockDocument(store: ReturnType<typeof createEditorStore>, id: string, count: number) {
  store.getState().openDocument({
    id,
    name: `${id}.pdf`,
    dirty: false,
    version: 1,
    pages: Array.from({ length: count }, (_, index) => ({
      index,
      key: index + 1,
      width: 600,
      height: 800,
      objects: [],
      revision: index + 1,
    })),
  });
}

/** 一行一行、每个字 10 pt 宽、14 pt 高、行距 90 pt 的页面文字：框按行算。 */
function linedRects(text: string, { from, to }: TextRange): Rect[] {
  const chars = [...text];
  const rects: Rect[] = [];
  let line = 0;
  let column = 0;
  let first = -1;
  for (let i = 0; i <= chars.length; i++) {
    const inside = i >= from && i < to && chars[i] !== '\n' && i < chars.length;
    if (inside && first < 0) first = column;
    if (!inside && first >= 0) {
      rects.push({
        x: 10 + first * 10,
        y: 10 + line * 90,
        width: (column - first) * 10,
        height: 14,
      });
      first = -1;
    }
    if (chars[i] === '\n') {
      line++;
      column = 0;
    } else column++;
  }
  return rects;
}

function textEditor(texts: readonly string[]) {
  const asked: number[][] = [];
  const editor = {
    pageText: (page: number) => Promise.resolve({ version: 1, text: texts[page] ?? '' }),
    textRects: (page: number, ranges: readonly TextRange[]) => {
      asked.push([page, ranges.length]);
      return Promise.resolve({
        version: 1,
        rects: ranges.map((range) => linedRects(texts[page] ?? '', range)),
      });
    },
  } as unknown as DocumentEditor;
  return { editor, asked };
}

function mockFind(texts: readonly string[] | null, count = texts?.length ?? 2) {
  const store = createEditorStore();
  mockDocument(store, 'mock', count);
  const text = texts ? textEditor(texts) : null;
  const reveal = vi.fn();
  const find = findRegistry(store).ensure({
    store,
    documentId: 'mock',
    editor: text?.editor,
    view: { reveal },
  });
  sessions.push(find);
  const search = async (query: string) => {
    store.getState().openFind('mock');
    store.getState().setFindQuery('mock', query);
    find.step(1);
    await until(() => find.status.active && find.status.done, `找完“${query}”`);
  };
  const current = () => `${find.status.at}/${find.status.total}`;
  /** 当前这一处第一个框的左上角 */
  const focusAt = () => {
    const corner = find.marks([0, 1, 2])?.focus?.quads[0]?.[0];
    return corner ? [Math.round(corner.x), Math.round(corner.y)] : null;
  };
  return { store, find, reveal, search, current, focusAt, asked: text?.asked ?? [] };
}

describe('识别出的字并进来', () => {
  it('和页面文字叠在一起的只算一处；同一页里页面文字在前', async () => {
    const context = mockFind(['ACME ltd\nfoo'], 1);
    // 识别结果：第一行和页面文字重合，第二处只在图里
    context.store
      .getState()
      .setOcrPage(
        'mock',
        0,
        ocrDone([ocrLine('ACME ltd', { x: 10, y: 10 }), ocrLine('scan ACME', { x: 10, y: 300 })]),
      );
    await context.search('acme');
    expect(context.current()).toBe('1/2');
    expect(context.focusAt()).toEqual([10, 10]);
    context.find.step(1);
    expect(context.current()).toBe('2/2');
    expect(context.focusAt()).toEqual([60, 300]);
    const marks = context.find.marks([0])!;
    expect(marks.fill.flatMap((f) => f.quads)).toHaveLength(2);
    context.find.step(1);
    expect(context.current()).toBe('1/2');
  });

  it('折行的页面命中一个框一个框地比：夹在两截中间的识别命中不吞掉', async () => {
    // 页面文字的一处分在第 1 行右边和第 2 行左边，两截合起来的外框盖住了中间
    const context = mockFind(['xxxxxxxx ACME\nCO'], 1);
    context.store.getState().setOcrPage('mock', 0, ocrDone([ocrLine('ACMECO', { x: 50, y: 55 })]));
    await context.search('acmeco');
    expect(context.current()).toBe('1/2');
    expect(context.find.marks([0])!.fill.flatMap((f) => f.quads)).toHaveLength(3);
  });

  it('叠得不到一半的两处都算', async () => {
    const context = mockFind(['ACME'], 1);
    context.store
      .getState()
      .setOcrPage('mock', 0, ocrDone([ocrLine('ACME', { x: 10 + 25, y: 10 })]));
    await context.search('acme');
    expect(context.current()).toBe('1/2');
  });

  it('查着的时候识别完一页，结果跟着加；当前这一处不变、不滚动', async () => {
    const context = mockFind(['nothing', 'the ACME']);
    await context.search('acme');
    expect(context.current()).toBe('1/1');
    await until(() => context.reveal.mock.calls.length === 1, '露出来');
    context.store.getState().setOcrPage('mock', 0, ocrDone([ocrLine('ACME', { x: 100, y: 100 })]));
    expect(context.current()).toBe('2/2');
    expect(context.reveal).toHaveBeenCalledTimes(1);
    context.find.step(-1);
    expect(context.current()).toBe('1/2');
    await until(() => context.reveal.mock.calls.length === 2, '翻回去');
    expect(context.reveal.mock.calls[1]).toEqual([
      0,
      { x: 100, y: 100, width: 40, height: 14 },
      null,
    ]);
  });

  it('只有识别结果的页不用问框', async () => {
    const context = mockFind(['', '']);
    context.store.getState().setOcrPage('mock', 1, ocrDone([ocrLine('ACME')]));
    await context.search('acme');
    expect(context.current()).toBe('1/1');
    await until(() => context.reveal.mock.calls.length === 1, '露出来');
    expect(context.reveal.mock.calls[0]![0]).toBe(1);
    expect(context.asked).toEqual([]);
  });

  it('读不了页面文字的文档（模拟文档）只在识别结果里找', async () => {
    const context = mockFind(null);
    context.store.getState().setOcrPage('mock', 0, ocrDone([ocrLine('收 货 人')]));
    await context.search('收货人');
    expect(context.current()).toBe('1/1');
    expect(context.find.status.searched).toBe(2);
  });
});

describe('描当前这一处：同一行上挨着的框并成一个', () => {
  it('左右相接、重叠的并起来，隔得远的、下一行的另算', () => {
    expect(
      joinLine([
        { x: 31, y: 11, width: 20, height: 12 },
        { x: 10, y: 10, width: 20, height: 14 },
        { x: 50, y: 10, width: 10, height: 14 },
        // 减号那样很矮的框
        { x: 62, y: 16, width: 6, height: 2 },
        { x: 200, y: 10, width: 10, height: 14 },
        { x: 10, y: 40, width: 30, height: 14 },
      ]),
    ).toEqual([
      { x: 10, y: 10, width: 58, height: 14 },
      { x: 10, y: 40, width: 30, height: 14 },
      { x: 200, y: 10, width: 10, height: 14 },
    ]);
  });

  it('引擎按文字对象给好几个框：当前这一处并成一个描，标黄照旧一个个填', async () => {
    const store = createEditorStore();
    mockDocument(store, 'mock', 1);
    const editor = {
      pageText: () => Promise.resolve({ version: 1, text: 'ACME' }),
      textRects: () =>
        Promise.resolve({
          version: 1,
          rects: [
            [
              { x: 10, y: 10, width: 20, height: 14 },
              { x: 31, y: 10, width: 19, height: 14 },
            ],
          ],
        }),
    } as unknown as DocumentEditor;
    const find = findRegistry(store).ensure({
      store,
      documentId: 'mock',
      editor,
      view: { reveal: () => undefined },
    });
    sessions.push(find);
    store.getState().openFind('mock');
    store.getState().setFindQuery('mock', 'acme');
    find.step(1);
    await until(() => find.marks([0])?.focus?.quads.length === 1, '描边');
    const marks = find.marks([0])!;
    expect(marks.focus!.quads[0]).toEqual([
      { x: 10, y: 10 },
      { x: 50, y: 10 },
      { x: 50, y: 24 },
      { x: 10, y: 24 },
    ]);
    expect(marks.fill.flatMap((f) => f.quads)).toHaveLength(2);
  });
});

describe('分段找', () => {
  it('一段找到时间就让出来（假的时钟：找一页算 1 ms）', async () => {
    const store = createEditorStore();
    mockDocument(store, 'slow', 40);
    const texts = Array.from({ length: 40 }, () => 'acme');
    let clock = 0;
    const find = findRegistry(store).ensure({
      store,
      documentId: 'slow',
      editor: textEditor(texts).editor,
      view: { reveal: () => undefined },
      now: () => clock++,
    });
    sessions.push(find);
    store.getState().openFind('slow');
    await until(() => find.status.pages === 40, '开着');
    await sleep(20);
    store.getState().setFindQuery('slow', 'acme');
    const searched: number[] = [];
    const off = findRegistry(store).subscribe('slow', () => searched.push(find.status.searched));
    find.step(1);
    await until(() => find.status.done, '找完');
    off();
    // 每段 5 页（开头、每找一页各读一次钟），段和段之间让出来；中间问框回来的通知数目不变
    expect([...new Set(searched)].slice(0, 3)).toEqual([5, 10, 15]);
    expect(find.status.total).toBe(40);
  });
});
