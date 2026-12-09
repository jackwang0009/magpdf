import { describe, expect, it } from 'vitest';
import { createMockDocument } from '../document/mockDocument';
import { createEditorStore } from './editorStore';

function setup() {
  const store = createEditorStore();
  const doc = createMockDocument({ id: 'doc', name: 'test.pdf', pageCount: 3, template: 'report' });
  store.getState().openDocument(doc);
  return { store, doc };
}

describe('编辑器状态', () => {
  it('打开文档后成为活动文档，重复打开不重复加入', () => {
    const { store, doc } = setup();
    expect(store.getState().documentOrder).toEqual(['doc']);
    expect(store.getState().activeDocumentId).toBe('doc');
    store.getState().openDocument(doc);
    expect(store.getState().documentOrder).toEqual(['doc']);
  });

  it('关闭活动文档后切到相邻文档', () => {
    const { store } = setup();
    store
      .getState()
      .openDocument(
        createMockDocument({ id: 'b', name: 'b.pdf', pageCount: 1, template: 'report' }),
      );
    store.getState().closeDocument('b');
    expect(store.getState().activeDocumentId).toBe('doc');
    store.getState().closeDocument('doc');
    expect(store.getState().activeDocumentId).toBeNull();
    expect(store.getState().documentOrder).toEqual([]);
  });

  it('移动对象：包围盒平移、版本号加一、标记未保存、记一条历史', () => {
    const { store } = setup();
    const object = store.getState().documents.doc!.snapshot.pages[0]!.objects[0]!;
    store.getState().setSelection('doc', [object.id]);
    store.getState().moveObjects('doc', [object.id], 10, 5);
    const next = store.getState().documents.doc!;
    expect(next.snapshot.pages[0]!.objects[0]!.bbox.x).toBeCloseTo(object.bbox.x + 10, 6);
    expect(next.snapshot.version).toBe(1);
    expect(next.snapshot.dirty).toBe(true);
    expect(next.history.length).toBeGreaterThan(1);
  });

  it('删除对象后从选区和页面里移除', () => {
    const { store } = setup();
    const object = store.getState().documents.doc!.snapshot.pages[0]!.objects[0]!;
    store.getState().setSelection('doc', [object.id, 'not-exist']);
    store.getState().deleteObjects('doc', [object.id]);
    const next = store.getState().documents.doc!;
    expect(next.snapshot.pages[0]!.objects.some((o) => o.id === object.id)).toBe(false);
    expect(next.selection).toEqual([]);
  });

  it('换快照：视图和历史不动，选区里已经不存在的对象去掉', () => {
    const { store, doc } = setup();
    const [first, second] = doc.pages[0]!.objects;
    store.getState().setView('doc', { zoom: 2, x: 5, y: 6 });
    store.getState().setSelection('doc', [first!.id, second!.id]);
    const before = store.getState().documents.doc!;

    // 第 1 页少了一个对象（比如引擎那边删掉了）
    const pages = doc.pages.map((page, i) =>
      i === 0 ? { ...page, objects: page.objects.filter((o) => o.id !== first!.id) } : page,
    );
    store.getState().updateSnapshot('doc', { ...doc, version: 7, pages });
    const next = store.getState().documents.doc!;
    expect(next.snapshot.version).toBe(7);
    expect(next.selection).toEqual([second!.id]);
    expect(next.view).toEqual({ zoom: 2, x: 5, y: 6 });
    expect(next.history).toBe(before.history);
    expect(store.getState().activeDocumentId).toBe('doc');

    // 选区没受影响时，选区数组还是原来那个（订阅它的地方不用白忙）
    const kept = next.selection;
    store.getState().updateSnapshot('doc', { ...next.snapshot, version: 8 });
    expect(store.getState().documents.doc!.selection).toBe(kept);

    // 没打开的文档：什么也不做
    store.getState().updateSnapshot('nope', { ...doc, id: 'nope' });
    expect(store.getState().documentOrder).toEqual(['doc']);
  });

  it('指针与帧统计只在变化时更新', () => {
    const { store } = setup();
    store.getState().setPointer({ page: 0, x: 1, y: 2 });
    expect(store.getState().pointer).toEqual({ page: 0, x: 1, y: 2 });
    store.getState().setPointer(null);
    expect(store.getState().pointer).toBeNull();
    store.getState().setFrameStats({
      samples: 1,
      intervalP50: 16,
      intervalP95: 17,
      intervalMax: 18,
      workP50: 1,
      workP95: 2,
      workMax: 3,
      longFrames: 1,
    });
    expect(store.getState().frameStats?.intervalP95).toBe(17);
  });
});

describe('编辑器状态：识别文字', () => {
  const lines = [
    {
      text: 'B/L NO. 123',
      quad: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 5 },
        { x: 0, y: 5 },
      ] as const,
      confidence: 0.9,
      lowConfidence: false,
    },
  ];

  it('按页记下识别状态；改过的页只把识别完的结果标成可能过时', () => {
    const { store } = setup();
    const state = store.getState();
    state.setOcrPage('doc', 0, {
      status: 'done',
      language: 'mixed',
      lines,
      elapsedMs: 900,
      stale: false,
    });
    state.setOcrPage('doc', 1, { status: 'running', language: 'english' });
    store.getState().markOcrStale('doc', [0, 1, 2]);
    const ocr = store.getState().documents['doc']!.ocr!;
    expect(ocr[0]).toMatchObject({ status: 'done', stale: true });
    expect(ocr[1]).toEqual({ status: 'running', language: 'english' });
    expect(ocr[2]).toBeUndefined();
    // 已经标过的不再换对象，订阅的人不会白白重画
    const before = store.getState().documents['doc'];
    store.getState().markOcrStale('doc', [0]);
    expect(store.getState().documents['doc']).toBe(before);
    store.getState().setOcrPage('doc', 0, null);
    expect(store.getState().documents['doc']!.ocr![0]).toBeUndefined();
  });

  it('查找高亮：设上、换掉、清掉', () => {
    const { store } = setup();
    store.getState().setOcrHighlight('doc', { query: 'no', focus: { page: 0, line: 0 } });
    expect(store.getState().documents['doc']!.ocrHighlight).toEqual({
      query: 'no',
      focus: { page: 0, line: 0 },
    });
    store.getState().setOcrHighlight('doc', null);
    expect(store.getState().documents['doc']!.ocrHighlight).toBeUndefined();
  });

  it('识别语言和 Ctrl+F 的请求', () => {
    const { store } = setup();
    expect(store.getState().ocrLanguage).toBe('mixed');
    store.getState().setOcrLanguage('english');
    store.getState().requestOcrFind();
    store.getState().requestOcrFind();
    expect(store.getState().ocrLanguage).toBe('english');
    expect(store.getState().ocrFindRequest).toBe(2);
  });
});
