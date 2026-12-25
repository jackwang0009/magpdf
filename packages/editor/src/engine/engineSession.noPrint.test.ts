// 会话里的设为不打印、恢复打印：发给引擎的命令、对象列表里的样子和历史记录、复制和拆开出来的照样不打印、
// 打印对话框数页（没看过的页问引擎，不放进快照）。
import { METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { noPrintOffer, toggleNoPrint } from '../store/noPrint';
import { EngineSession } from './engineSession';
import { FakeEngine, fakeForm } from './fakeEngine';
import type { FakePage } from './fakeEngine';

afterEach(() => {
  vi.restoreAllMocks();
});

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const page = (pageId: number, extra: Partial<FakePage>): FakePage => ({
  pageId,
  width: 300,
  height: 440,
  rotate: 0,
  cropBox: [0, 0, 300, 440],
  objects: [],
  ...extra,
});

/**
 * 三页的文档。第 1 页：1 路径、2 内容组、3 路径；第 2 页只能添加内容，上面有原有的路径 4；第 3 页（打开时不取对象）
 * 上的 5 在文件里就设了不打印。
 */
async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('合同.pdf', [
    page(20, {
      objects: [
        { id: 1, kind: 'path', bbox: [10, 10, 60, 60] },
        fakeForm(2, [100, 380, 200, 420]),
        { id: 3, kind: 'path', bbox: [10, 100, 60, 160] },
      ],
    }),
    page(21, { objects: [{ id: 4, kind: 'path', bbox: [10, 10, 60, 60] }], overlayOnly: true }),
    page(22, {
      objects: [
        { id: 5, kind: 'path', bbox: [10, 10, 60, 60], noPrint: true },
        { id: 6, kind: 'path', bbox: [100, 10, 160, 60] },
      ],
    }),
  ]);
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
  const objects = (index: number) => doc().snapshot.pages[index]!.objects;
  const object = (id: string) =>
    doc()
      .snapshot.pages.flatMap((each) => each.objects)
      .find((each) => each.id === id)!;
  const status = () => store.getState().statusMessage?.text;
  const sent = () => engine.transport.sent(METHOD.EDIT_SET_META);
  const failed = vi.fn<(message: string) => void>();
  return { engine, store, editor, doc, objects, object, status, sent, failed };
}

describe('EngineSession：设为不打印', () => {
  it('界面上先改，再发 ids 和 noPrint；历史记“设为不打印”，撤销一步改回', async () => {
    const { engine, editor, doc, object, sent } = await attached();
    const release = engine.transport.hold(METHOD.EDIT_SET_META);
    editor.setMeta!({ ids: ['p0-1', 'p0-3'] }, { noPrint: true });
    expect(object('p0-1').noPrint).toBe(true);
    expect(object('p0-3').noPrint).toBe(true);
    await flush();
    expect(sent()).toEqual([{ docId: 1, baseVersion: 0, ids: [1, 3], noPrint: true }]);
    release();
    await flush();
    expect(object('p0-3').noPrint).toBe(true);
    expect(doc().history.at(-1)).toBe(t.history.noPrint);
    editor.undo();
    await flush();
    expect(object('p0-1').noPrint).toBeUndefined();
    expect(object('p0-3').noPrint).toBeUndefined();
  });

  it('恢复打印记“恢复打印”', async () => {
    const { editor, doc, object } = await attached();
    editor.setMeta!({ ids: ['p0-1'] }, { noPrint: true });
    await flush();
    editor.setMeta!({ ids: ['p0-1'] }, { noPrint: false });
    await flush();
    expect(object('p0-1').noPrint).toBeUndefined();
    expect(doc().history.at(-1)).toBe(t.history.restorePrint);
  });

  it('选了几页上的：每页发一条，本来就是这样的页不发；全是不打印的时候改回', async () => {
    const { store, editor, object, sent, status } = await attached();
    editor.setMeta!({ ids: ['p0-1'] }, { noPrint: true });
    await flush();
    // 第 3 页打开时没取对象，先看一眼
    store.getState().setCurrentPage('engine-1', 2);
    await flush();
    const ids = ['p0-1', 'p2-5', 'p2-6'];
    const doc = () => store.getState().documents['engine-1'];
    expect(noPrintOffer(doc(), ids, editor)).toEqual({ restore: false, blocked: null });
    toggleNoPrint(store, 'engine-1', ids, editor);
    await flush();
    // 第 1 页的已经是了，不发
    expect(sent().slice(1)).toEqual([{ docId: 1, baseVersion: 1, ids: [5, 6], noPrint: true }]);
    expect(object('p2-6').noPrint).toBe(true);
    expect(status()).toBe(format(t.noPrint.done, { n: 1 }));
    expect(noPrintOffer(doc(), ids, editor)).toEqual({ restore: true, blocked: null });
    toggleNoPrint(store, 'engine-1', ids, editor);
    await flush();
    expect(sent().slice(2)).toEqual([
      { docId: 1, baseVersion: 2, ids: [1], noPrint: false },
      { docId: 1, baseVersion: 3, ids: [5, 6], noPrint: false },
    ]);
    expect(object('p2-5').noPrint).toBeUndefined();
    expect(status()).toBe(format(t.noPrint.restored, { n: 3 }));
  });

  it('只能添加内容的页上原有的对象设不了：引擎不收、改回来；知道了以后这一项灰着说原因', async () => {
    const { store, editor, object, failed } = await attached();
    store.getState().setCurrentPage('engine-1', 1);
    await flush();
    // 这一页还没校验过：发过去引擎才知道它只能添加内容
    editor.setMeta!({ ids: ['p1-4'] }, { noPrint: true }, { failed });
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(object('p1-4').noPrint).toBeUndefined();
    const doc = store.getState().documents['engine-1'];
    expect(noPrintOffer(doc, ['p1-4'], editor).blocked).toBe(t.noPrint.overlayOnly);
  });

  it('复制出来的、拆开内容组出来的照样不打印', async () => {
    const { editor, objects, failed } = await attached();
    editor.setMeta!({ ids: ['p0-1', 'p0-2'] }, { noPrint: true });
    await flush();
    const duplicated = vi.fn();
    editor.duplicateObjects!(['p0-1'], { x: 10, y: 10 }, { done: duplicated, failed });
    await flush();
    expect(duplicated).toHaveBeenCalled();
    expect(objects(0).at(-1)!.noPrint).toBe(true);
    const exploded = vi.fn();
    editor.explodeForm!('p0-2', { done: exploded, failed });
    await flush();
    expect(exploded).toHaveBeenCalled();
    // 原来的内容组换成了里面的对象，全都不打印；路径 3 照旧
    const untouched = objects(0).filter((each) => !each.noPrint);
    expect(untouched.map((each) => each.id)).toEqual(['p0-3']);
    expect(failed).not.toHaveBeenCalled();
  });

  it('数一页有几个：看过的页数快照，没看过的问引擎、不放进快照', async () => {
    const { engine, editor, doc } = await attached();
    editor.setMeta!({ ids: ['p0-1', 'p0-3'] }, { noPrint: true });
    await flush();
    expect(await editor.countNoPrint!(0)).toBe(2);
    const listed = engine.transport.sent(METHOD.OBJ_LIST).length;
    expect(await editor.countNoPrint!(2)).toBe(1);
    expect(engine.transport.sent(METHOD.OBJ_LIST).slice(listed)).toEqual([
      { docId: 1, pageId: 22, offset: 0, limit: expect.any(Number) as number },
    ]);
    expect(doc().snapshot.pages[2]!.unlisted).toBe(true);
  });
});
