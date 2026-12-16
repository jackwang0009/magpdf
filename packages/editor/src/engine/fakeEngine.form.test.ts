import { ERROR_CODE, EVENT, FORM_EXPLODE_MAX_OBJECTS, METHOD } from '@magpdf/protocol';
import type {
  DocChanged,
  EditExplodeFormParams,
  EditExplodeFormResult,
  EditResult,
  HistoryList,
  ObjectSummary,
  RpcError,
} from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { COMPONENT_DEFAULTS } from '../document/components';
import { FAKE_WARP_REASON, FakeEngine, fakeForm, fakeWarpingForm } from './fakeEngine';
import type { FakeChild, FakeObject, FakePage } from './fakeEngine';

/**
 * 两页。第 1 页（20）从下到上：1 路径、2 内容组、3 文字、4 拆开会走样的内容组、5 空的内容组、
 * 6 组件（也是个内容组）、7 识别出来的文字层；第 2 页（21）只能叠加内容，上面 8 是内容组。
 * 页面上最大的编号是 8，所以拆出来的对象从 9 排起。
 */
function pages(): FakePage[] {
  const empty: FakeObject = {
    id: 5,
    kind: 'form',
    bbox: [10, 300, 60, 340],
    form: { children: [] },
  };
  const component: FakeObject = {
    id: 6,
    kind: 'form',
    bbox: [10, 200, 110, 240],
    comp: { type: 'code128', params: COMPONENT_DEFAULTS.code128 },
    form: { children: [{ kind: 'path', bbox: [10, 200, 110, 240] }] },
  };
  const ocr: FakeObject = {
    id: 7,
    kind: 'form',
    bbox: [0, 0, 300, 440],
    pickable: false,
    ocrText: true,
    form: { children: [{ kind: 'text', bbox: [10, 10, 100, 30] }] },
  };
  return [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [
        { id: 1, kind: 'path', bbox: [10, 10, 60, 60] },
        fakeForm(2, [100, 380, 200, 420]),
        { id: 3, kind: 'text', bbox: [10, 100, 90, 120] },
        fakeWarpingForm(4, [210, 380, 290, 420]),
        empty,
        component,
        ocr,
      ],
    },
    {
      pageId: 21,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [fakeForm(8, [100, 380, 200, 420])],
      overlayOnly: true,
    },
  ];
}

function setup(documentPages: FakePage[] = pages()) {
  const engine = new FakeEngine();
  const docId = engine.open('合同.pdf', documentPages).docId;
  const events: DocChanged[] = [];
  engine.transport.onEvent((event) => {
    if (event.method === EVENT.DOC_CHANGED) events.push(event.params as DocChanged);
  });
  const call = <R>(method: string, params: object) => engine.transport.request<R>(method, params);
  const explode = (id: number, patch: Partial<EditExplodeFormParams> = {}) =>
    call<EditExplodeFormResult>(METHOD.EDIT_EXPLODE_FORM, {
      docId,
      baseVersion: engine.version(docId),
      id,
      ...patch,
    });
  const ids = (pageId: number) => engine.page(docId, pageId).objects.map((o) => o.id);
  const history = () => call<HistoryList>(METHOD.HISTORY_LIST, { docId });
  const undo = () => call<EditResult>(METHOD.HISTORY_UNDO, { docId });
  const redo = () => call<EditResult>(METHOD.HISTORY_REDO, { docId });
  const list = (pageId: number) =>
    call<ObjectSummary[]>(METHOD.OBJ_LIST, { docId, pageId, offset: 0 });
  return { engine, docId, events, call, explode, ids, history, undo, redo, list };
}

/** 请求被拒绝时的错误（没有拒绝就是测试失败）。 */
async function rejection(request: Promise<unknown>): Promise<RpcError> {
  try {
    await request;
  } catch (error) {
    return error as RpcError;
  }
  throw new Error('请求应当被拒绝');
}

describe('假引擎：拆开内容组', () => {
  it('内容组换成里面的对象，还在原来的层级位置；编号接着最大的往下排，从下到上', async () => {
    const { explode, ids, list } = setup();
    const result = await explode(2);
    expect(result.ids).toEqual([9, 10, 11]);
    // 路径在内容组下面、文字在上面，拆开之后相对先后不变
    expect(ids(20)).toEqual([1, 9, 10, 11, 3, 4, 5, 6, 7]);
    const listed = await list(20);
    expect(listed.map((o) => [o.id, o.kind, o.z])).toEqual([
      [1, 'path', 0],
      [9, 'path', 1],
      [10, 'path', 2],
      [11, 'text', 3],
      [3, 'text', 4],
      [4, 'form', 5],
      [5, 'form', 6],
      [6, 'form', 7],
      [7, 'form', 8],
    ]);
  });

  it('拆出来的对象位置、颜色、文字和里面原来的一样；内容组自己不在了', async () => {
    const { explode, engine, docId } = setup();
    const form = engine.page(docId, 20).objects[1]!;
    const children = form.form!.children;
    await explode(2);
    const exploded = engine.page(docId, 20).objects.slice(1, 4);
    exploded.forEach((object, i) => {
      const { id: _id, ...rest } = object;
      expect(rest).toEqual(children[i]);
    });
    expect(engine.page(docId, 20).objects.some((o) => o.id === 2)).toBe(false);
  });

  it('一条命令、一步历史，叫“拆开内容组”；版本号加 1，推送一条只带这一页的 doc.changed', async () => {
    const { explode, history, events, engine, docId } = setup();
    await explode(2);
    expect(engine.version(docId)).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]!.version).toBe(1);
    expect(events[0]!.changes.map((change) => change.pageId)).toEqual([20]);
    const list = await history();
    expect(list.entries.map((entry) => entry.label)).toEqual(['拆开内容组']);
    expect(list.current).toBe(1);
  });

  it('撤销：拆出来的对象拿走，内容组带着原来的编号放回原位；重做：同一批编号又回来', async () => {
    const { explode, undo, redo, ids, history } = setup();
    const { ids: exploded } = await explode(2);
    await undo();
    expect(ids(20)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect((await history()).current).toBe(0);
    await redo();
    expect(ids(20)).toEqual([1, ...exploded, 3, 4, 5, 6, 7]);
    expect((await history()).current).toBe(1);
  });

  it('撤销之后拆别的内容组：不重用撤销掉的编号', async () => {
    const { explode, undo, ids } = setup();
    const first = await explode(2);
    await undo();
    const second = await explode(2);
    expect(first.ids).toEqual([9, 10, 11]);
    expect(second.ids).toEqual([12, 13, 14]);
    expect(ids(20).slice(1, 4)).toEqual([12, 13, 14]);
  });

  it('里面有内容组时一次只拆一层：里面的内容组留在页面上，还能接着拆', async () => {
    const inner = fakeForm(0, [120, 390, 160, 410]);
    const { id: _id, ...innerChild } = inner;
    const children: FakeChild[] = [{ kind: 'path', bbox: [100, 380, 200, 420] }, innerChild];
    const outer: FakeObject = {
      id: 1,
      kind: 'form',
      bbox: [100, 380, 200, 420],
      form: { children },
    };
    const { explode, ids, engine, docId } = setup([
      {
        pageId: 20,
        width: 300,
        height: 440,
        rotate: 0,
        cropBox: [0, 0, 300, 440],
        objects: [outer],
      },
    ]);
    const first = await explode(1);
    expect(first.ids).toEqual([2, 3]);
    expect(engine.page(docId, 20).objects[1]!.kind).toBe('form');
    const second = await explode(3);
    expect(second.ids).toEqual([4, 5, 6]);
    expect(ids(20)).toEqual([2, 4, 5, 6]);
  });

  it('别处的同一个内容组不受影响', async () => {
    const { explode, ids } = setup([
      {
        pageId: 20,
        width: 300,
        height: 440,
        rotate: 0,
        cropBox: [0, 0, 300, 440],
        objects: [fakeForm(1), fakeForm(2, [100, 200, 200, 260])],
      },
    ]);
    await explode(1);
    expect(ids(20)).toEqual([3, 4, 5, 2]);
  });

  it('对象列表里识别出来的文字层报 ocrText', async () => {
    const { list } = setup();
    const listed = await list(20);
    expect(listed.filter((o) => o.ocrText).map((o) => o.id)).toEqual([7]);
  });
});

describe('假引擎：拆开内容组被拒绝', () => {
  /** 拒绝之后文档什么都没变：对象、版本号、历史记录、推送 */
  async function untouched(
    setupResult: ReturnType<typeof setup>,
    request: Promise<unknown>,
  ): Promise<RpcError> {
    const { ids, events, engine, docId, history } = setupResult;
    const before = [ids(20), ids(21)];
    const error = await rejection(request);
    expect([ids(20), ids(21)]).toEqual(before);
    expect(engine.version(docId)).toBe(0);
    expect(events).toEqual([]);
    expect((await history()).entries).toEqual([]);
    return error;
  }

  it('对象不存在：3002', async () => {
    const s = setup();
    const error = await untouched(s, s.explode(99));
    expect(error.code).toBe(ERROR_CODE.E_OBJECT_NOT_FOUND);
  });

  it('版本号不对：3001', async () => {
    const s = setup();
    const error = await untouched(s, s.explode(2, { baseVersion: 5 }));
    expect(error.code).toBe(ERROR_CODE.E_VERSION_CONFLICT);
  });

  it('这一页只能添加内容：3004', async () => {
    const s = setup();
    const error = await untouched(s, s.explode(8));
    expect(error.code).toBe(ERROR_CODE.E_PAGE_OVERLAY_ONLY);
  });

  it('对象不是内容组：3005，“这个对象不是内容组”', async () => {
    const s = setup();
    const error = await untouched(s, s.explode(1));
    expect(error).toEqual({ code: ERROR_CODE.E_INVALID_ARGUMENT, message: '这个对象不是内容组' });
  });

  it('是组件：4004，让用户去属性面板改参数', async () => {
    const s = setup();
    const error = await untouched(s, s.explode(6));
    expect(error).toEqual({
      code: ERROR_CODE.E_FORM_NOT_EXPLODABLE,
      message: '这是一个组件，请在属性面板里改它的参数',
    });
  });

  it('是识别出来的文字层：4004', async () => {
    const s = setup();
    const error = await untouched(s, s.explode(7));
    expect(error).toEqual({
      code: ERROR_CODE.E_FORM_NOT_EXPLODABLE,
      message: '识别出来的文字层不能拆开',
    });
  });

  it('里面一个对象也没有：4004', async () => {
    const s = setup();
    const error = await untouched(s, s.explode(5));
    expect(error).toEqual({
      code: ERROR_CODE.E_FORM_NOT_EXPLODABLE,
      message: '这个内容组是空的',
    });
  });

  it(`里面的对象超过 ${FORM_EXPLODE_MAX_OBJECTS} 个：4004，说出有多少个`, async () => {
    const many = FORM_EXPLODE_MAX_OBJECTS + 1;
    const children: FakeChild[] = Array.from({ length: many }, () => ({
      kind: 'path' as const,
      bbox: [0, 0, 1, 1] as [number, number, number, number],
    }));
    const s = setup([
      {
        pageId: 20,
        width: 300,
        height: 440,
        rotate: 0,
        cropBox: [0, 0, 300, 440],
        objects: [{ id: 1, kind: 'form', bbox: [0, 0, 1, 1], form: { children } }],
      },
    ]);
    const error = await rejection(s.explode(1));
    expect(error).toEqual({
      code: ERROR_CODE.E_FORM_NOT_EXPLODABLE,
      message: `这个内容组里有 ${many} 个对象，太多了，不能拆开`,
    });
    expect(s.ids(20)).toEqual([1]);
  });

  it('拆开会走样：4004，原因跟在话后面', async () => {
    const s = setup();
    const error = await untouched(s, s.explode(4));
    expect(error).toEqual({
      code: ERROR_CODE.E_FORM_NOT_EXPLODABLE,
      message: `拆开后外观会变，不能拆开这个内容组（${FAKE_WARP_REASON}）`,
    });
  });
});
