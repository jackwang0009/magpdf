// 会话里的编组、取消编组、改名、锁定：发给引擎的命令、对象列表回来以后的样子、引擎不收时改回来。
import { METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
