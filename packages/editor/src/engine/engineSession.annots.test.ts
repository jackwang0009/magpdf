// 会话里的批注和表单域：清单跟对象列表一起要、只有批注变了时只重取清单、老引擎没有方法时不再问、挪的距离换成
// 各种转向的页的用户空间、删和撤销、引擎拒绝时框回原处、权限限制。
import { ERROR_CODE, EVENT, METHOD } from '@magpdf/protocol';
import type { AnnotDeleteParams, AnnotListParams, AnnotMoveParams } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { format, t } from '../i18n';
import {
  requestAnnotDelete,
  requestAnnotMove,
  selectAnnots,
  selectedAnnots,
} from '../store/annots';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakeAnnot, FakePage, FakeProtection, UserBox } from './fakeEngine';

afterEach(() => {
  vi.restoreAllMocks();
});

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const FIXED = '签过名的签名域不能移动、删除';

const note = (id: number, rect: UserBox, extra: Partial<FakeAnnot> = {}): FakeAnnot => ({
  id,
  kind: 'text',
  rect,
  ...extra,
});

/** 一页：竖着放是 300 × 440，转 90°、270° 以后界面上是 440 × 300。 */
const page = (pageId: number, extra: Partial<FakePage> = {}): FakePage => ({
  pageId,
  width: 300,
  height: 440,
  rotate: 0,
  cropBox: [0, 0, 300, 440],
  objects: [],
  ...extra,
});

const turned = (pageId: number, rotate: 0 | 90 | 180 | 270, annots: FakeAnnot[]): FakePage =>
  page(pageId, {
    rotate,
    ...(rotate % 180 === 0 ? {} : { width: 440, height: 300 }),
    annots,
  });

/** 便签 0、回复它的便签 1、签过名的签名域 2、文本框 3。 */
const mixed = (): FakeAnnot[] => [
  note(0, [50, 300, 70, 320], { text: '请核对数量' }),
  note(1, [52, 302, 72, 322], { text: '已核对', replyTo: 0 }),
  { id: 2, kind: 'widget', field: 'signature', rect: [20, 20, 120, 60], fixed: FIXED },
  { id: 3, kind: 'widget', field: 'text', text: 'PO号', rect: [100, 100, 200, 120] },
];

async function attached(
  pages: readonly FakePage[] = [page(10, { annots: mixed() })],
  options: { protection?: FakeProtection; annotMethods?: boolean } = {},
) {
  const engine = new FakeEngine();
  engine.annotMethods = options.annotMethods ?? true;
  const store = createEditorStore();
  const info = engine.open('合同.pdf', pages, false, options.protection);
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
  const annots = (index = 0) => {
    const key = doc().snapshot.pages[index]!.key!;
    return doc().annotPages?.get(key)?.annots ?? [];
  };
  const box = (id: number, index = 0) => annots(index).find((annot) => annot.id === id)?.bbox;
  const select = (ids: number[], index = 0) =>
    selectAnnots(store, 'engine-1', { page: index, ids });
  const status = () => store.getState().statusMessage?.text;
  const sent = <T>(method: string) => engine.transport.sent<T>(method);
  return { engine, store, session, editor, doc, annots, box, select, status, sent };
}

describe('EngineSession：批注清单', () => {
  it('跟这一页的对象列表一起要，框换成页面坐标', async () => {
    const { annots, box, sent } = await attached();
    expect(sent<AnnotListParams>(METHOD.ANNOT_LIST)).toEqual([{ docId: 1, pageId: 10 }]);
    expect(annots().map((annot) => annot.id)).toEqual([0, 1, 2, 3]);
    // PDF 用户空间左下是原点，页面坐标左上是原点
    expect(box(0)).toEqual({ x: 50, y: 120, width: 20, height: 20 });
  });

  it('没有批注的页不记清单', async () => {
    const { doc } = await attached([page(10)]);
    expect(doc().annotPages).toBeUndefined();
  });

  it('只有批注变了时只重取清单，对象列表不重取', async () => {
    const { editor, sent, box } = await attached();
    const lists = sent(METHOD.OBJ_LIST).length;
    const annotLists = sent(METHOD.ANNOT_LIST).length;
    editor.moveAnnots!(0, [0], { x: 10, y: 5 });
    await flush();
    expect(sent(METHOD.OBJ_LIST)).toHaveLength(lists);
    expect(sent(METHOD.ANNOT_LIST)).toHaveLength(annotLists + 1);
    expect(box(0)).toEqual({ x: 60, y: 125, width: 20, height: 20 });
  });

  it('页面内容没变：识别过的结果不算过期', async () => {
    const { editor, store, doc } = await attached();
    store.getState().setOcrPage('engine-1', 0, {
      status: 'done',
      language: 'mixed',
      lines: [],
      blocks: [],
      stamps: [],
      elapsedMs: 1,
      stale: false,
    });
    editor.moveAnnots!(0, [0], { x: 10, y: 5 });
    await flush();
    editor.undo();
    await flush();
    const result = doc().ocr?.[0];
    expect(result).toMatchObject({ status: 'done', stale: false });
  });

  it('引擎没有这个方法：当页面上没有批注，不再问', async () => {
    const pages = [0, 1, 2, 3, 4, 5].map((index) =>
      page(10 + index, { annots: [note(0, [1, 1, 9, 9])] }),
    );
    const { doc, store, sent } = await attached(pages, { annotMethods: false });
    expect(doc().annotPages).toBeUndefined();
    const asked = sent(METHOD.ANNOT_LIST).length;
    store.getState().setCurrentPage('engine-1', 5);
    await flush();
    expect(sent(METHOD.ANNOT_LIST)).toHaveLength(asked);
  });
});

describe('EngineSession：挪批注', () => {
  it.each([
    // 页面坐标里往右 10、往下 20，各种转向的页上在用户空间里是多少
    [0, [10, -20]],
    [90, [20, 10]],
    [180, [-10, 20]],
    [270, [-20, -10]],
  ] as const)('转 %i° 的页：位移换成用户空间，框停在拖到的地方', async (rotate, delta) => {
    const { editor, box, sent } = await attached([turned(10, rotate, [note(0, [50, 60, 90, 80])])]);
    const before = box(0)!;
    editor.moveAnnots!(0, [0], { x: 10, y: 20 });
    // 先改界面上的框
    expect(box(0)).toEqual({ ...before, x: before.x + 10, y: before.y + 20 });
    await flush();
    expect(sent<AnnotMoveParams>(METHOD.ANNOT_MOVE)).toEqual([
      { docId: 1, baseVersion: 0, pageId: 10, ids: [0], delta },
    ]);
    // 引擎挪完重取的框和预期的一样
    expect(box(0)).toEqual({ ...before, x: before.x + 10, y: before.y + 20 });
  });

  it('做成了状态栏说挪到了哪里', async () => {
    const { store, editor, select, status } = await attached();
    select([3]);
    requestAnnotMove(store, 'engine-1', { page: 0, ids: [3] }, { x: 1, y: 0 }, editor);
    await flush();
    expect(status()).toBe(
      format(t.annots.movedTo, { what: '表单域（文本框）', x: '35.63', y: '112.89', unit: 'mm' }),
    );
  });

  it('签过名的签名域：不发给引擎，状态栏说原因', async () => {
    const { store, editor, select, status, sent, box } = await attached();
    select([2]);
    // 选上时就说了
    expect(status()).toBe(FIXED);
    store.getState().setStatusMessage(null);
    const before = box(2);
    requestAnnotMove(store, 'engine-1', { page: 0, ids: [2] }, { x: 5, y: 5 }, editor);
    await flush();
    expect(status()).toBe(FIXED);
    expect(box(2)).toEqual(before);
    expect(sent(METHOD.ANNOT_MOVE)).toEqual([]);
  });

  it('引擎拒绝（4005）：框回到原处，状态栏显示引擎给的那句话', async () => {
    const { engine, store, editor, box, status } = await attached();
    const before = box(0);
    const message = '这个批注不能动';
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.ANNOT_MOVE) throw { code: ERROR_CODE.E_ANNOT_FIXED, message };
      return handle(method, params);
    };
    editor.moveAnnots!(
      0,
      [0],
      { x: 30, y: 0 },
      {
        failed: (text) => store.getState().setStatusMessage(text, 'warning'),
      },
    );
    expect(box(0)!.x).toBe(before!.x + 30);
    await flush();
    expect(box(0)).toEqual(before);
    expect(status()).toBe(message);
  });

  it('只能叠加内容的页上照样能挪', async () => {
    const { store, editor, select, box } = await attached([
      page(10, { annots: mixed(), overlayOnly: true }),
    ]);
    select([0]);
    const before = box(0)!;
    requestAnnotMove(store, 'engine-1', { page: 0, ids: [0] }, { x: 4, y: 0 }, editor);
    await flush();
    expect(box(0)!.x).toBe(before.x + 4);
  });

  it('作者不许修改：挪不动，状态栏说原因；删除弹权限密码框', async () => {
    const protection = {
      permissions: { print: 'full', modify: false, copy: true, assemble: false },
      ownerPassword: '123',
    } as const;
    const { store, editor, select, status, sent } = await attached(undefined, { protection });
    select([0]);
    requestAnnotMove(store, 'engine-1', { page: 0, ids: [0] }, { x: 4, y: 0 }, editor);
    expect(status()).toBe(t.permission.modify);
    requestAnnotDelete(store, 'engine-1', { page: 0, ids: [0] }, editor);
    expect(store.getState().permissionRequest).toMatchObject({ need: 'modify' });
    await flush();
    expect(sent(METHOD.ANNOT_MOVE)).toEqual([]);
    expect(sent(METHOD.ANNOT_DELETE)).toEqual([]);
  });
});

describe('EngineSession：删批注、撤销', () => {
  it('回复跟着删；撤销以后批注回来，还选中着', async () => {
    const { store, editor, doc, annots, select, status, sent } = await attached();
    select([0]);
    requestAnnotDelete(store, 'engine-1', { page: 0, ids: [0] }, editor);
    // 界面上先去掉
    expect(annots().map((annot) => annot.id)).toEqual([1, 2, 3]);
    await flush();
    expect(sent<AnnotDeleteParams>(METHOD.ANNOT_DELETE)).toEqual([
      { docId: 1, baseVersion: 0, pageId: 10, ids: [0] },
    ]);
    expect(annots().map((annot) => annot.id)).toEqual([2, 3]);
    expect(selectedAnnots(doc())).toBeNull();
    expect(status()).toBe(format(t.annots.deleted, { what: '便签' }));
    expect(doc().history.at(-1)).toBe('删除批注');

    editor.undo();
    await flush();
    expect(annots().map((annot) => annot.id)).toEqual([0, 1, 2, 3]);
    expect(selectedAnnots(doc())?.annots.map((annot) => annot.id)).toEqual([0]);

    editor.redo();
    await flush();
    expect(annots().map((annot) => annot.id)).toEqual([2, 3]);
    expect(selectedAnnots(doc())).toBeNull();
  });

  it('选中的两个一起删，记一步', async () => {
    const { store, editor, doc, select, sent, annots } = await attached();
    select([0, 3]);
    requestAnnotDelete(store, 'engine-1', { page: 0, ids: [0, 3] }, editor);
    await flush();
    expect(sent(METHOD.ANNOT_DELETE)).toHaveLength(1);
    expect(annots().map((annot) => annot.id)).toEqual([2]);
    expect(doc().history.at(-1)).toBe('删除 2 个批注和表单域');
  });

  it('引擎换掉了：清单和选择一起丢掉，重新取', async () => {
    const { engine, doc, select, sent, annots } = await attached();
    select([0]);
    expect(doc().annotSelection).toBeDefined();
    const asked = sent(METHOD.ANNOT_LIST).length;
    const restored = engine.restart([{ name: '合同.pdf', pages: [page(10, { annots: mixed() })] }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    expect(doc().annotSelection).toBeUndefined();
    expect(sent(METHOD.ANNOT_LIST).length).toBeGreaterThan(asked);
    expect(annots()).toHaveLength(4);
  });
});
