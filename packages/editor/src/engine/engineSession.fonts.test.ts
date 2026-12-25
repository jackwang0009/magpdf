import { ERROR_CODE, EVENT, FONT_DOCUMENT_MAX_PAGES, METHOD } from '@magpdf/protocol';
import type { FontDocumentParams, FontDocumentResult, RpcError } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { translationMatrix } from '../document/pageSpace';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakeObject, FakePage } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.restoreAllMocks();
});

const text = (id: number, font: string, extra: Partial<NonNullable<FakeObject['text']>> = {}) =>
  ({
    id,
    kind: 'text',
    bbox: [10, 10 + id, 100, 30 + id],
    text: { content: 'BL NO. 0042', font, size: 10, ...extra },
  }) satisfies FakeObject;

function page(pageId: number, objects: FakeObject[]): FakePage {
  return { pageId, width: 300, height: 440, rotate: 0, cropBox: [0, 0, 300, 440], objects };
}

/**
 * 四页，页面编号 20–23：
 * 第 1 页：Helvetica 两处（标准字体）、SimSun 一处（电脑上有，族名宋体）、Foo-Regular 一处（缺失）
 * 第 2 页：带子集前缀的 Arial-Bold（子集）；还有一个文本组件，不算
 * 第 3 页：嵌入了的 Georgia（已嵌入）、没有名字的字体（Type3，算已嵌入）
 * 第 4 页：没有文字
 */
function fourPages(): FakePage[] {
  return [
    page(20, [
      text(1, 'Helvetica'),
      text(2, 'Helvetica'),
      text(3, 'SimSun'),
      text(4, 'Foo-Regular'),
      { id: 5, kind: 'path', bbox: [0, 0, 300, 440], pickable: false },
    ]),
    page(21, [
      text(6, 'ABCDEF+Arial-Bold'),
      {
        id: 7,
        kind: 'text',
        bbox: [10, 100, 100, 120],
        comp: { type: 'text', params: { content: '组件', size: 12, extra: { font: 'Verdana' } } },
      },
    ]),
    page(22, [text(8, 'Georgia', { embedded: true }), text(9, '')]),
    page(23, [{ id: 10, kind: 'shading', bbox: [0, 0, 10, 10] }]),
  ];
}

async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('提单.pdf', fourPages());
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await flush();
  const editor = session.documentEditor('engine-1')!;
  /** 引擎对 `font.document` 的每一次应答（带着它查的时候文档的版本号） */
  const results: FontDocumentResult[] = [];
  const handle = engine.transport.handle;
  engine.transport.handle = (method, params) => {
    const outcome = handle(method, params);
    if (method === METHOD.FONT_DOCUMENT) results.push(outcome as FontDocumentResult);
    return outcome;
  };
  return { engine, store, session, editor, results };
}

/** 把第 1 页上的第 `id` 个对象（SimSun、Foo-Regular 那几个）挪一下，让修改排进队列 */
const nudge = (id: number) => [{ page: 0, ids: [`p0-${id}`], matrix: translationMatrix(5, 0) }];

describe('EngineSession：文档里的字体（font.document）', () => {
  it('页序号换成 pageId 问引擎，结果里的 pageId 换回页序号；五种状态都出得来', async () => {
    const { engine, editor } = await attached();
    const lists = await editor.documentFonts!([0, 1, 2, 3]);
    expect(engine.transport.sent<FontDocumentParams>(METHOD.FONT_DOCUMENT)).toEqual([
      { docId: 1, pageIds: [20, 21, 22, 23] },
    ]);
    expect(lists).toEqual([
      {
        page: 0,
        fonts: [
          { name: 'Foo-Regular', state: 'missing', uses: 1 },
          { name: 'Helvetica', state: 'standard', uses: 2 },
          { name: 'SimSun', state: 'system', family: '宋体', uses: 1 },
        ],
      },
      { page: 1, fonts: [{ name: 'Arial-Bold', state: 'subset', family: 'Arial', uses: 1 }] },
      {
        page: 2,
        fonts: [
          { name: '', state: 'embedded', uses: 1 },
          { name: 'Georgia', state: 'embedded', uses: 1 },
        ],
      },
      { page: 3, fonts: [] },
    ]);
    const states = new Set(lists.flatMap((list) => list.fonts.map((font) => font.state)));
    expect([...states].sort()).toEqual(['embedded', 'missing', 'standard', 'subset', 'system']);
  });

  it('只问要的页，顺序照给的：结果和 pages 一一对应', async () => {
    const { engine, editor } = await attached();
    const lists = await editor.documentFonts!([2, 0]);
    expect(engine.transport.sent<FontDocumentParams>(METHOD.FONT_DOCUMENT)).toEqual([
      { docId: 1, pageIds: [22, 20] },
    ]);
    expect(lists.map((list) => list.page)).toEqual([2, 0]);
  });

  it('页面重排过：页序号换的是现在这个位置上的页的 pageId，不是写死的顺序', async () => {
    const { engine, session, editor } = await attached();
    // 第 2 页（pageId 21）挪到最后：现在的页序是 20、22、23、21
    expect(await session.movePages('engine-1', [1], 3)).toBe(true);
    const lists = await editor.documentFonts!([1, 3]);
    expect(engine.transport.sent<FontDocumentParams>(METHOD.FONT_DOCUMENT)).toEqual([
      { docId: 1, pageIds: [22, 21] },
    ]);
    expect(lists).toEqual([
      {
        page: 1,
        fonts: [
          { name: '', state: 'embedded', uses: 1 },
          { name: 'Georgia', state: 'embedded', uses: 1 },
        ],
      },
      { page: 3, fonts: [{ name: 'Arial-Bold', state: 'subset', family: 'Arial', uses: 1 }] },
    ]);
  });

  it('不排进编辑队列：字体的应答还没回来，后面的修改照样发出去、做完', async () => {
    const { engine, editor } = await attached();
    const release = engine.transport.hold(METHOD.FONT_DOCUMENT);
    const asking = editor.documentFonts!([0]);
    await flush();
    expect(engine.transport.sent(METHOD.FONT_DOCUMENT)).toHaveLength(1);

    editor.transformObjects(nudge(3));
    await flush();
    // 字体的应答还扣着，修改已经发出去、做完了
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(1);
    expect(engine.version(1)).toBe(1);
    release();
    expect((await asking).map((list) => list.page)).toEqual([0]);
  });

  it('等这份文档排着的修改都有了结果再问：问的是改完的样子', async () => {
    const { engine, editor, results } = await attached();
    const release = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects(nudge(3));
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(1);

    let answered = false;
    const asking = editor.documentFonts!([0]).then(() => (answered = true));
    await flush();
    // 修改的应答还没回来：字体的请求还没发
    expect(engine.transport.sent(METHOD.FONT_DOCUMENT)).toEqual([]);
    expect(answered).toBe(false);

    release();
    await asking;
    const order = engine.transport.requests
      .map((request) => request.method)
      .filter((method) => method === METHOD.EDIT_TRANSFORM || method === METHOD.FONT_DOCUMENT);
    expect(order).toEqual([METHOD.EDIT_TRANSFORM, METHOD.FONT_DOCUMENT]);
    // 引擎查字体的时候，文档已经是改完之后的版本
    expect(results.map((result) => result.version)).toEqual([1]);
  });

  it('只等调用那一刻已经排着的修改：后来排进来的不用等', async () => {
    const { engine, editor } = await attached();
    const releaseFirst = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects(nudge(3));
    await flush();
    const asking = editor.documentFonts!([0]);
    // 第二条修改排在第一条后面
    editor.transformObjects(nudge(4));
    releaseFirst();
    // 第二条修改的应答一直扣着，字体照样问得到
    const releaseSecond = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    expect((await asking).map((list) => list.page)).toEqual([0]);
    releaseSecond();
    await flush();
    expect(engine.version(1)).toBe(2);
  });

  it('不产生历史记录，不改文档的版本，文档不变成已修改', async () => {
    const { engine, store, editor } = await attached();
    const before = store.getState().documents['engine-1']!.history;
    await editor.documentFonts!([0, 1]);
    await flush();
    expect(engine.version(1)).toBe(0);
    expect(store.getState().documents['engine-1']!.history).toEqual(before);
    expect(store.getState().documents['engine-1']!.snapshot.dirty).toBe(false);
  });

  it('重复的页序号只问一次；没有这一页、空的页序号列表：不问，结果是空的', async () => {
    const { engine, editor } = await attached();
    expect((await editor.documentFonts!([1, 1, 1])).map((list) => list.page)).toEqual([1]);
    expect(engine.transport.sent<FontDocumentParams>(METHOD.FONT_DOCUMENT)).toEqual([
      { docId: 1, pageIds: [21] },
    ]);
    expect(await editor.documentFonts!([])).toEqual([]);
    expect(await editor.documentFonts!([9, -1])).toEqual([]);
    expect(engine.transport.sent(METHOD.FONT_DOCUMENT)).toHaveLength(1);
  });

  it('等的时候文档关了：拒绝，说文档已经关闭，不再问引擎', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { engine, store, editor } = await attached();
    const release = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects(nudge(3));
    await flush();
    const rejected = expect(editor.documentFonts!([0])).rejects.toThrow(t.fonts.documentGone);
    store.getState().closeDocument('engine-1');
    release();
    await rejected;
    await flush();
    expect(engine.transport.sent(METHOD.FONT_DOCUMENT)).toEqual([]);
    // 那条还在路上的修改做完时会重新取页面对象，引擎里已经没有这份文档了：日志里只有这一种
    expect(logged.mock.calls.every(([message]) => message === '取页面对象失败')).toBe(true);
  });

  it('引擎正在重启（docId 作废了）：拒绝，错误码是引擎重启', async () => {
    const { engine, editor } = await attached();
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    await expect(editor.documentFonts!([0])).rejects.toEqual({
      code: ERROR_CODE.E_ENGINE_RESTARTED,
      message: t.fonts.engineRestarting,
    });
    expect(engine.transport.sent(METHOD.FONT_DOCUMENT)).toEqual([]);
  });

  it('排在前面的删页做完了才问：删掉的页不问，留下的页照常回，页序号按现在的算', async () => {
    const { engine, session, editor } = await attached();
    // 同一个时刻：删第 1 页排进队列，接着问第 1、2 页（pageId 20、21）。页面列表要等删页做完才变
    const deleting = session.deletePages('engine-1', [0]);
    const asking = editor.documentFonts!([0, 1]);
    await deleting;
    const lists = await asking;
    expect(engine.transport.sent<FontDocumentParams>(METHOD.FONT_DOCUMENT)).toEqual([
      { docId: 1, pageIds: [21] },
    ]);
    // 原来的第 2 页（pageId 21）现在是第 1 页
    expect(lists).toEqual([
      { page: 0, fonts: [{ name: 'Arial-Bold', state: 'subset', family: 'Arial', uses: 1 }] },
    ]);
  });

  it('要问的页都被排在前面的删页删光了：拒绝，不当成“没有字体”，也不问引擎', async () => {
    const { engine, session, editor } = await attached();
    const deleting = session.deletePages('engine-1', [0]);
    const rejected = expect(editor.documentFonts!([0])).rejects.toThrow(t.fonts.pagesGone);
    await deleting;
    await rejected;
    expect(engine.transport.sent(METHOD.FONT_DOCUMENT)).toEqual([]);
  });

  it('等的时候引擎重启又恢复了，页面的记录换新：等的那几页都不在了，拒绝，不当成“没有字体”', async () => {
    const { engine, editor } = await attached();
    const release = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects(nudge(3));
    await flush();
    const rejected = expect(editor.documentFonts!([0, 1])).rejects.toThrow(t.fonts.pagesGone);
    // 重启、恢复都在修改的应答回来之前：文档对上了新的 docId，页面的记录是新的
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const restored = engine.restart([{ name: '提单.pdf', pages: fourPages() }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    release();
    await rejected;
    expect(engine.transport.sent(METHOD.FONT_DOCUMENT)).toEqual([]);
  });

  it('引擎报错：原样拒绝，界面能看到原因', async () => {
    const { engine, editor } = await attached();
    const failure: RpcError = { code: ERROR_CODE.E_INTERNAL, message: '引擎读不出字体' };
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.FONT_DOCUMENT) throw failure;
      return handle(method, params);
    };
    await expect(editor.documentFonts!([0])).rejects.toEqual(failure);
  });
});

describe('假引擎：font.document 的参数检查和状态规则', () => {
  async function ask(params: FontDocumentParams): Promise<FontDocumentResult> {
    const { engine } = await attached();
    return engine.transport.request<FontDocumentResult>(METHOD.FONT_DOCUMENT, params);
  }

  const invalidWith = (detail: string) => ({
    code: ERROR_CODE.E_INVALID_ARGUMENT,
    data: { detail: expect.stringContaining(detail) as unknown },
  });

  it('pageIds 空的、多于 100 个、有重复：参数不合法（3005）', async () => {
    expect(ERROR_CODE.E_INVALID_ARGUMENT).toBe(3005);
    expect(FONT_DOCUMENT_MAX_PAGES).toBe(100);
    await expect(ask({ docId: 1, pageIds: [] })).rejects.toMatchObject(invalidWith('空'));
    const many = Array.from({ length: FONT_DOCUMENT_MAX_PAGES + 1 }, (_, i) => 20 + i);
    await expect(ask({ docId: 1, pageIds: many })).rejects.toMatchObject(invalidWith('100'));
    await expect(ask({ docId: 1, pageIds: [20, 21, 20] })).rejects.toMatchObject(
      invalidWith('重复'),
    );
  });

  it('不存在的页、不存在的文档：和别的命令一样报错', async () => {
    await expect(ask({ docId: 1, pageIds: [20, 77] })).rejects.toMatchObject({
      code: ERROR_CODE.E_INVALID_ARGUMENT,
    });
    await expect(ask({ docId: 42, pageIds: [20] })).rejects.toMatchObject({
      code: ERROR_CODE.E_INVALID_ARGUMENT,
    });
  });

  it('结果和 pageIds 一一对应、顺序相同，带文档的版本号；一页里按名字的码点顺序排', async () => {
    const { engine } = await attached();
    engine.page(1, 20).objects.push(text(11, 'Zebra'), text(12, 'Arial'), text(13, '宋体'));
    const result = await engine.transport.request<FontDocumentResult>(METHOD.FONT_DOCUMENT, {
      docId: 1,
      pageIds: [23, 20],
    } satisfies FontDocumentParams);
    expect(result.version).toBe(0);
    expect(result.pages.map((entry) => entry.pageId)).toEqual([23, 20]);
    expect(result.pages[0]!.fonts).toEqual([]);
    expect(result.pages[1]!.fonts.map((font) => font.name)).toEqual([
      'Arial',
      'Foo-Regular',
      'Helvetica',
      'SimSun',
      'Zebra',
      '宋体',
    ]);
  });

  it('同一个名字不同状态是两项；同一款（名字和状态都相同）只出一项，uses 是文字对象个数', async () => {
    const { engine } = await attached();
    engine
      .page(1, 23)
      .objects.push(
        text(11, 'SimSun'),
        text(12, 'SimSun', { embedded: true }),
        text(13, 'SimSun'),
        text(14, 'ABCDEF+SimSun'),
      );
    const result = await engine.transport.request<FontDocumentResult>(METHOD.FONT_DOCUMENT, {
      docId: 1,
      pageIds: [23],
    } satisfies FontDocumentParams);
    expect(result.pages[0]!.fonts).toEqual([
      { name: 'SimSun', state: 'embedded', family: '宋体', uses: 1 },
      { name: 'SimSun', state: 'subset', family: '宋体', uses: 1 },
      { name: 'SimSun', state: 'system', family: '宋体', uses: 2 },
    ]);
  });

  it('标准字体各族、带 -Bold 的系统字体、对不上的名字', async () => {
    const { engine } = await attached();
    engine
      .page(1, 23)
      .objects.push(
        text(11, 'Times-Roman'),
        text(12, 'Courier-Bold'),
        text(13, 'Symbol'),
        text(14, 'ZapfDingbats'),
        text(15, 'Arial-Bold'),
        text(16, 'Mystery'),
      );
    const result = await engine.transport.request<FontDocumentResult>(METHOD.FONT_DOCUMENT, {
      docId: 1,
      pageIds: [23],
    } satisfies FontDocumentParams);
    const stateOf = (name: string) => result.pages[0]!.fonts.find((f) => f.name === name)?.state;
    expect(['Times-Roman', 'Courier-Bold', 'Symbol', 'ZapfDingbats'].map(stateOf)).toEqual([
      'standard',
      'standard',
      'standard',
      'standard',
    ]);
    expect(stateOf('Arial-Bold')).toBe('system');
    expect(stateOf('Mystery')).toBe('missing');
  });

  it('文字的字体变了再问，结果是现在的样子（不缓存）', async () => {
    const { engine, editor } = await attached();
    engine.page(1, 20).objects.find((o) => o.id === 4)!.text!.font = 'Arial';
    const [first] = await editor.documentFonts!([0]);
    expect(first!.fonts.map((font) => `${font.state}:${font.name}`)).toEqual([
      'system:Arial',
      'standard:Helvetica',
      'system:SimSun',
    ]);
  });
});

describe('EngineSession：改字之前问会换哪些字的字体（text.checkText）', () => {
  it('对象编号换成引擎的；字体名写系统里的名字；文档不改', async () => {
    const { engine, editor, store } = await attached();
    const before = store.getState().documents['engine-1']!.snapshot.version;
    const result = await editor.checkText!('p0-1', '柒 AB', 'object');
    expect(engine.transport.sent(METHOD.TEXT_CHECK_TEXT)).toEqual([
      { docId: 1, id: 1, text: '柒 AB' },
    ]);
    expect(result).toEqual({ substituted: '柒', font: '黑体' });
    expect(await editor.checkText!('p0-1', 'ABC', 'line')).toEqual({ substituted: '', font: '' });
    expect(engine.transport.sent(METHOD.TEXT_CHECK_TEXT)).toHaveLength(2);
    expect(store.getState().documents['engine-1']!.snapshot.version).toBe(before);
  });

  it('改不了时带回原因；老引擎没有这个方法：null，之后不再问', async () => {
    const { engine, editor } = await attached();
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.TEXT_CHECK_TEXT) return { blocked: '这段文字从右往左排，改不了' };
      return handle(method, params);
    };
    expect(await editor.checkText!('p0-1', '甲', 'object')).toEqual({
      substituted: '',
      font: '',
      blocked: '这段文字从右往左排，改不了',
    });
    engine.transport.handle = (method, params) => {
      if (method === METHOD.TEXT_CHECK_TEXT) {
        throw { code: 1001, message: '消息格式错误', data: { detail: `未知方法 ${method}` } };
      }
      return handle(method, params);
    };
    expect(await editor.checkText!('p0-1', '甲', 'object')).toBeNull();
    expect(await editor.checkText!('p0-1', '甲', 'object')).toBeNull();
    expect(engine.transport.sent(METHOD.TEXT_CHECK_TEXT)).toHaveLength(2);
  });
});
