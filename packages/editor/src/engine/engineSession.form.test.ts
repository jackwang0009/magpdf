import { ERROR_CODE, METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { format, t } from '../i18n';
import type { HostNotice } from '../shell/editorHost';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FAKE_WARP_REASON, FakeEngine, fakeForm, fakeWarpingForm } from './fakeEngine';
import type { FakePage } from './fakeEngine';

afterEach(() => {
  vi.restoreAllMocks();
});

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 接进一份三页的文档（300×440）。第 1 页从下到上：1 路径、2 内容组、3 文字、4 拆开会走样的内容组；
 * 第 2 页（引擎还没校验过，其实只能叠加内容）上有 5 内容组；第 3 页是空的。
 * 页面上最大的编号是 5，所以拆出来的对象从 6 排起。
 */
async function attached(options: { eventFirst?: boolean } = {}) {
  const engine = new FakeEngine();
  engine.eventFirst = options.eventFirst ?? true;
  const store = createEditorStore();
  const page = (pageId: number, extra: Partial<FakePage>): FakePage => ({
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects: [],
    ...extra,
  });
  const pages: FakePage[] = [
    page(20, {
      objects: [
        { id: 1, kind: 'path', bbox: [10, 10, 60, 60] },
        fakeForm(2, [100, 380, 200, 420]),
        { id: 3, kind: 'text', bbox: [10, 100, 90, 120] },
        fakeWarpingForm(4, [210, 380, 290, 420]),
      ],
    }),
    page(21, { objects: [fakeForm(5, [100, 380, 200, 420])], overlayOnly: true }),
    page(22, {}),
  ];
  const info = engine.open('合同.pdf', pages);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  const notices: HostNotice[] = [];
  session.onNotice((notice) => notices.push(notice));
  await session.attach();
  await flush();
  const editor = session.documentEditor('engine-1')!;
  const document = () => store.getState().documents['engine-1']!;
  const objects = (index: number) => document().snapshot.pages[index]!.objects;
  const ids = (index: number) => objects(index).map((o) => o.id);
  return { engine, info, store, session, editor, notices, document, objects, ids };
}

describe('EngineSession：拆开内容组', () => {
  it('发 edit.explodeForm：对象 id 换成引擎的编号；拆出来的对象列出来之后全部选中，done 得到个数', async () => {
    const { engine, editor, document, ids } = await attached();
    const done = vi.fn();
    const failed = vi.fn();
    editor.explodeForm!('p0-2', { done, failed });
    await flush();

    expect(engine.transport.sent(METHOD.EDIT_EXPLODE_FORM)).toEqual([
      { docId: 1, baseVersion: 0, id: 2 },
    ]);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith({ count: 3 });
    expect(failed).not.toHaveBeenCalled();
    // 内容组不在了，里面的对象在原来的层级位置
    expect(ids(0)).toEqual(['p0-1', 'p0-6', 'p0-7', 'p0-8', 'p0-3', 'p0-4']);
    expect(document().selection).toEqual(['p0-6', 'p0-7', 'p0-8']);
    expect(document().snapshot.dirty).toBe(true);
  });

  it('应答比 doc.changed 先到：对象还没列出来时记着，列出来之后一样全部选中', async () => {
    const { editor, document, ids } = await attached({ eventFirst: false });
    const done = vi.fn();
    editor.explodeForm!('p0-2', { done, failed: vi.fn() });
    await flush();
    expect(done).toHaveBeenCalledWith({ count: 3 });
    expect(ids(0)).toEqual(['p0-1', 'p0-6', 'p0-7', 'p0-8', 'p0-3', 'p0-4']);
    expect(document().selection).toEqual(['p0-6', 'p0-7', 'p0-8']);
  });

  it('原来选着内容组：拆开之后选区换成拆出来的对象，不留已经不在的内容组', async () => {
    const { store, editor, document } = await attached();
    store.getState().setSelection('engine-1', ['p0-2']);
    editor.explodeForm!('p0-2');
    await flush();
    expect(document().selection).toEqual(['p0-6', 'p0-7', 'p0-8']);
  });

  for (const eventFirst of [true, false]) {
    const order = eventFirst ? 'doc.changed 先到' : '应答先到';
    it(`新的对象列表还没回来时内容组已经去掉，不能再拆一次（${order}）`, async () => {
      const { engine, store, editor, document, ids } = await attached({ eventFirst });
      store.getState().setSelection('engine-1', ['p0-2']);
      const release = engine.transport.hold(METHOD.OBJ_LIST);
      let left: string[] = [];
      editor.explodeForm!('p0-2', { done: () => (left = ids(0)), failed: vi.fn() });
      await flush();
      // 报“已拆开”的那一刻就不在了
      expect(left).toEqual(['p0-1', 'p0-3', 'p0-4']);
      expect(document().selection).toEqual([]);
      release();
      await flush();
      expect(ids(0)).toEqual(['p0-1', 'p0-6', 'p0-7', 'p0-8', 'p0-3', 'p0-4']);
      expect(document().selection).toEqual(['p0-6', 'p0-7', 'p0-8']);
    });
  }

  it('历史记录里这一步叫“拆开内容组”；撤销之后内容组带着原来的 id 回来，重做又拆开', async () => {
    const { editor, document, ids } = await attached();
    editor.explodeForm!('p0-2');
    await flush();
    expect(document().history).toEqual([t.history.opened, '拆开内容组']);
    expect(document().historyAt).toBe(1);

    editor.undo();
    await flush();
    expect(ids(0)).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4']);
    expect(document().history).toEqual([t.history.opened, '拆开内容组']);
    expect(document().historyAt).toBe(0);

    editor.redo();
    await flush();
    expect(ids(0)).toEqual(['p0-1', 'p0-6', 'p0-7', 'p0-8', 'p0-3', 'p0-4']);
    expect(document().historyAt).toBe(1);
  });

  it('排在前面的修改后面发：带的是前一条之后的版本号', async () => {
    const { engine, editor } = await attached();
    editor.deleteObjects(['p0-1']);
    editor.explodeForm!('p0-2');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_EXPLODE_FORM)).toEqual([
      { docId: 1, baseVersion: 1, id: 2 },
    ]);
  });

  it('引擎拒绝（4004）：原因原样交给 failed，不弹框，对象和选区都不动', async () => {
    const { engine, store, editor, document, ids, notices } = await attached();
    store.getState().setSelection('engine-1', ['p0-4']);
    const done = vi.fn();
    const failed = vi.fn();
    editor.explodeForm!('p0-4', { done, failed });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_EXPLODE_FORM)).toHaveLength(1);
    expect(done).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith(
      `拆开后外观会变，不能拆开这个内容组（${FAKE_WARP_REASON}）`,
    );
    expect(notices).toEqual([]);
    expect(ids(0)).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4']);
    expect(document().selection).toEqual(['p0-4']);
    expect(document().history).toEqual([t.history.opened]);
  });

  it('对象不是内容组、是组件、是文字层：引擎说的话照样原样交给 failed', async () => {
    const { engine, editor } = await attached();
    const original = engine.transport.handle;
    let thrown: unknown;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.EDIT_EXPLODE_FORM) throw thrown;
      return original(method, params);
    };
    const refuse = async (error: unknown) => {
      thrown = error;
      const failed = vi.fn();
      editor.explodeForm!('p0-2', { failed });
      await flush();
      expect(failed).toHaveBeenCalledTimes(1);
      return failed.mock.calls[0]![0] as string;
    };
    const reasons = [
      [ERROR_CODE.E_FORM_NOT_EXPLODABLE, '这是一个组件，请在属性面板里改它的参数'],
      [ERROR_CODE.E_FORM_NOT_EXPLODABLE, '识别出来的文字层不能拆开'],
      [ERROR_CODE.E_FORM_NOT_EXPLODABLE, '这个内容组是空的'],
      [ERROR_CODE.E_FORM_NOT_EXPLODABLE, '这个内容组里有 5001 个对象，太多了，不能拆开'],
      [ERROR_CODE.E_INVALID_ARGUMENT, '这个对象不是内容组'],
      [ERROR_CODE.E_OBJECT_NOT_FOUND, '对象不存在'],
    ] as const;
    for (const [code, message] of reasons) expect(await refuse({ code, message })).toBe(message);
  });

  it('没给回调时被拒绝：由宿主弹框，写的是引擎说的原因', async () => {
    // 修改命令失败时会往控制台记一笔，这里不让它混进测试输出
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { editor, notices } = await attached();
    editor.explodeForm!('p0-4');
    await flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'error',
      message: format(t.host.editFailed, {
        reason: `拆开后外观会变，不能拆开这个内容组（${FAKE_WARP_REASON}）`,
      }),
    });
  });

  it('界面已经知道这一页只能添加内容：不发命令，说这一页只能添加内容', async () => {
    const { engine, editor, info } = await attached();
    engine.finishBackgroundCheck(info.docId, 21);
    await flush();
    const failed = vi.fn();
    editor.explodeForm!('p1-5', { failed });
    await flush();
    expect(failed).toHaveBeenCalledWith(t.form.overlayOnly);
    expect(engine.transport.sent(METHOD.EDIT_EXPLODE_FORM)).toEqual([]);
  });

  it('界面还不知道、引擎拒绝（3004）：换成这一页只能添加内容的说法，并请引擎校验这一页，提示条跟着出来', async () => {
    // 校验的结论晚一步到：拒绝回来的时候界面还不知道
    const { engine, store, editor, notices } = await attached({ eventFirst: false });
    const failed = vi.fn();
    editor.explodeForm!('p1-5', { failed });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_EXPLODE_FORM)).toHaveLength(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith(t.form.overlayOnly);
    expect(notices).toEqual([]);
    expect(engine.transport.sent(METHOD.FIDELITY_CHECK)).toEqual([{ docId: 1, pageIds: [21] }]);
    expect(store.getState().documents['engine-1']!.snapshot.pages[1]!.overlayOnly).toBeDefined();
  });

  it('界面已经收到校验结论、引擎才拒绝：同样的说法，不再多问一次', async () => {
    const { engine, store, editor } = await attached({ eventFirst: true });
    const failed = vi.fn();
    editor.explodeForm!('p1-5', { failed });
    await flush();
    expect(failed).toHaveBeenCalledWith(t.form.overlayOnly);
    expect(engine.transport.sent(METHOD.FIDELITY_CHECK)).toEqual([]);
    expect(store.getState().documents['engine-1']!.snapshot.pages[1]!.overlayOnly).toBeDefined();
  });

  it('对象 id 对不上引擎的对象、页不在了：不发命令，说这个对象现在改不了', async () => {
    const { engine, editor } = await attached();
    const failed = vi.fn();
    editor.explodeForm!('没有这个对象', { failed });
    editor.explodeForm!('p9-1', { failed });
    await flush();
    expect(failed).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenNthCalledWith(1, t.host.cannotEdit);
    expect(failed).toHaveBeenNthCalledWith(2, t.host.cannotEdit);
    expect(engine.transport.sent(METHOD.EDIT_EXPLODE_FORM)).toEqual([]);
  });

  it('拆出来的对象还没列出来时页挪了位置：选中的还是那一页上的，id 跟着页序号换', async () => {
    const { engine, editor, session, document } = await attached();
    // 拆开的应答回来了，这一页新的对象列表还在路上
    const release = engine.transport.hold(METHOD.OBJ_LIST);
    editor.explodeForm!('p0-2');
    await flush();
    expect(document().selection).toEqual([]);
    // 第 3 页挪到最前面：原来的第 1 页成了第 2 页
    expect(await session.movePages('engine-1', [2], 0)).toBe(true);
    await flush();
    release();
    await flush();
    expect(document().snapshot.pages[1]!.objects.map((o) => o.id)).toEqual([
      'p1-1',
      'p1-6',
      'p1-7',
      'p1-8',
      'p1-3',
      'p1-4',
    ]);
    expect(document().selection).toEqual(['p1-6', 'p1-7', 'p1-8']);
  });
});
