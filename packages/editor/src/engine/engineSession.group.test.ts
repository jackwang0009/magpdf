// 会话里的编组、取消编组、改名、锁定：发给引擎的命令、对象列表回来以后的样子、引擎不收时改回来。
import { METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakePage } from './fakeEngine';

afterEach(() => {
  vi.restoreAllMocks();
});

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const page = (pageId: number, ids: readonly number[]): FakePage => ({
  pageId,
  width: 300,
  height: 440,
  rotate: 0,
  cropBox: [0, 0, 300, 440],
  objects: ids.map((id) => ({ id, kind: 'path', bbox: [id * 10, 10, id * 10 + 8, 30] })),
});

/** 第 1 页对象 1、2、3，第 2 页对象 4、5。 */
async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('提单.pdf', [page(20, [1, 2, 3]), page(21, [4, 5])]);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await flush();
  const editor = session.documentEditor('engine-1')!;
  const doc = () => store.getState().documents['engine-1']!;
  const object = (id: string) =>
    doc()
      .snapshot.pages.flatMap((each) => each.objects)
      .find((each) => each.id === id)!;
  const failed = vi.fn<(message: string) => void>();
  return { engine, store, editor, doc, object, failed };
}

describe('EngineSession：编组', () => {
  it('编组后对象带上组，回调给新组的编号，能撤销', async () => {
    const { engine, editor, object, failed } = await attached();
    const done = vi.fn<(result: { group: string }) => void>();
    editor.groupObjects!(['p0-1', 'p0-3'], { done, failed });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_GROUP)).toEqual([
      { docId: 1, baseVersion: 0, ids: [1, 3] },
    ]);
    const group = done.mock.calls[0]![0].group;
    expect(object('p0-1').groups).toEqual([{ id: group }]);
    expect(object('p0-3').groups).toEqual([{ id: group }]);
    expect(object('p0-2').groups).toBeUndefined();
    editor.undo();
    await flush();
    expect(object('p0-1').groups).toBeUndefined();
    expect(failed).not.toHaveBeenCalled();
  });

  it('几页上的组取消编组时一页发一条', async () => {
    const { engine, editor, object, failed } = await attached();
    editor.groupObjects!(['p0-1', 'p0-2'], { failed });
    await flush();
    editor.groupObjects!(['p1-4', 'p1-5'], { failed });
    await flush();
    const done = vi.fn();
    editor.ungroupObjects!(['p0-1', 'p1-4'], { done, failed });
    await flush();
    expect(engine.transport.sent<{ ids: number[] }>(METHOD.EDIT_UNGROUP).map((p) => p.ids)).toEqual(
      [[1], [4]],
    );
    expect(done).toHaveBeenCalledTimes(1);
    for (const id of ['p0-1', 'p0-2', 'p1-4', 'p1-5']) expect(object(id).groups).toBeUndefined();
    expect(failed).not.toHaveBeenCalled();
  });

  it('引擎拒绝时说明原因', async () => {
    const { editor, failed } = await attached();
    editor.ungroupObjects!(['p0-1'], { failed });
    await flush();
    expect(failed).toHaveBeenCalledWith('选中的对象不在编组里');
  });
});

describe('EngineSession：改名、锁定', () => {
  it('锁定先在界面上改，再发给引擎；组按页编号和组编号给', async () => {
    const { engine, editor, object, failed } = await attached();
    editor.groupObjects!(['p0-1', 'p0-2'], { failed });
    await flush();
    const group = object('p0-1').groups![0]!.id;
    const release = engine.transport.hold(METHOD.EDIT_SET_META);
    editor.setMeta!({ group: { page: 0, id: group } }, { locked: true });
    expect(object('p0-2').locked).toBe(true);
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_META)).toEqual([
      { docId: 1, baseVersion: 1, group: { pageId: 20, id: group }, locked: true },
    ]);
    release();
    await flush();
    expect(object('p0-1').groups).toEqual([{ id: group, locked: true }]);
    expect(object('p0-2').locked).toBe(true);
  });

  it('改名写进对象，空名字去掉', async () => {
    const { editor, object, doc } = await attached();
    editor.setMeta!({ ids: ['p0-2'] }, { name: '二维码框' });
    await flush();
    expect(object('p0-2').customName).toBe('二维码框');
    expect(doc().snapshot.dirty).toBe(true);
    editor.setMeta!({ ids: ['p0-2'] }, { name: '' });
    await flush();
    expect(object('p0-2').customName).toBeUndefined();
  });

  it('引擎不收时改回原样并说明原因', async () => {
    const { engine, editor, object, failed } = await attached();
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.EDIT_SET_META) throw { code: 3003, message: '对象锁定着' };
      return handle(method, params);
    };
    editor.setMeta!({ ids: ['p0-1'] }, { locked: true }, { failed });
    expect(object('p0-1').locked).toBe(true);
    await flush();
    expect(object('p0-1').locked).toBeUndefined();
    expect(failed).toHaveBeenCalledTimes(1);
  });
});

describe('EngineSession：拖进、拖出编组', () => {
  /** 第 1 页的对象 1、2 编成一组，返回组编号。 */
  async function grouped() {
    const session = await attached();
    session.editor.groupObjects!(['p0-1', 'p0-2'], { failed: session.failed });
    await flush();
    const group = session.object('p0-1').groups![0]!.id;
    const ids = () => session.doc().snapshot.pages[0]!.objects.map((each) => each.id);
    return { ...session, group, ids };
  }

  it('发 edit.regroup，组和层次随对象列表回来；撤销放回去', async () => {
    const { engine, editor, object, failed, group, ids } = await grouped();
    const done = vi.fn();
    editor.regroup!({ ids: ['p0-3'], from: null, into: group, index: 1 }, { done, failed });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_REGROUP)).toEqual([
      { docId: 1, baseVersion: 1, ids: [3], from: null, into: group, index: 1 },
    ]);
    expect(done).toHaveBeenCalledTimes(1);
    expect(object('p0-3').groups).toEqual([{ id: group }]);
    expect(ids()).toEqual(['p0-1', 'p0-3', 'p0-2']);
    editor.undo();
    await flush();
    expect(object('p0-3').groups).toBeUndefined();
    expect(ids()).toEqual(['p0-1', 'p0-2', 'p0-3']);
    expect(failed).not.toHaveBeenCalled();
  });

  it('进到组里时把选中的对象拿出去：列表回来后退到它现在在的那一层（应答早到晚到都一样）', async () => {
    for (const eventFirst of [false, true]) {
      const { engine, store, editor, doc, failed, group } = await grouped();
      engine.eventFirst = eventFirst;
      store.getState().setGroupScope('engine-1', { page: 0, ids: [group] });
      store.getState().setSelection('engine-1', ['p0-2']);
      editor.regroup!({ ids: ['p0-2'], from: group, into: null, index: 2 }, { failed });
      await flush();
      expect(doc().groupScope).toBeUndefined();
      expect(doc().selection).toEqual(['p0-2']);
    }
  });

  it('退到上一层的组里', async () => {
    const { store, editor, doc, failed, group } = await grouped();
    editor.groupObjects!(['p0-1', 'p0-2', 'p0-3'], { failed });
    await flush();
    const outer = doc().snapshot.pages[0]!.objects[0]!.groups![0]!.id;
    store.getState().setGroupScope('engine-1', { page: 0, ids: [outer, group] });
    store.getState().setSelection('engine-1', ['p0-2']);
    editor.regroup!({ ids: ['p0-2'], from: group, into: outer, index: 2 }, { failed });
    await flush();
    expect(doc().groupScope).toEqual({ page: 0, ids: [outer] });
    expect(failed).not.toHaveBeenCalled();
  });

  it('引擎不收时说明原因，什么也不改', async () => {
    const { editor, object, doc, failed, group } = await grouped();
    editor.groupObjects!(['p0-1', 'p0-2', 'p0-3'], { failed });
    await flush();
    const version = doc().snapshot.version;
    // 拖走里面的小组要带全
    editor.regroup!({ ids: ['p0-1'], from: null, into: null, index: 0 }, { failed });
    await flush();
    expect(failed).toHaveBeenLastCalledWith('编组里的对象要一起选上');
    editor.regroup!({ ids: ['p0-3'], from: group, into: null, index: 0 }, { failed });
    await flush();
    expect(failed).toHaveBeenLastCalledWith('这些对象不在这一组里');
    expect(doc().snapshot.version).toBe(version);
    expect(object('p0-1').groups).toHaveLength(2);
  });

  it('老引擎没有这个方法：状态栏说一声，之后不再给拖进拖出', async () => {
    const { engine, store, editor, failed, group } = await grouped();
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.EDIT_REGROUP) {
        throw { code: 1001, message: '消息格式错误', data: { detail: `未知方法 ${method}` } };
      }
      return handle(method, params);
    };
    expect(editor.canRegroup!()).toBe(true);
    editor.regroup!({ ids: ['p0-3'], from: null, into: group, index: 1 }, { failed });
    await flush();
    expect(editor.canRegroup!()).toBe(false);
    expect(store.getState().statusMessage?.text).toBe(t.grouping.regroupUnavailable);
    expect(failed).not.toHaveBeenCalled();
  });
});
