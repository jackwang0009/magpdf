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
  it('状态栏的结果提示可以带色调：不写是平常的结果，写 warning 是要注意的结果，不沿用上一条的', () => {
    const store = createEditorStore();
    const message = () => store.getState().statusMessage;
    store.getState().setStatusMessage('已保存');
    expect(message()).toMatchObject({ text: '已保存' });
    expect('tone' in message()!).toBe(false);
    store.getState().setStatusMessage('有 2 个条码可能扫不出', 'warning');
    expect(message()).toMatchObject({ text: '有 2 个条码可能扫不出', tone: 'warning' });
    store.getState().setStatusMessage('已保存');
    expect('tone' in message()!).toBe(false);
    store.getState().setStatusMessage(null);
    expect(message()).toBeNull();
  });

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

describe('编辑器状态：页面的先后变了', () => {
  it('按页序号记的状态跟着换，删掉的页上的去掉；当前页删掉了停在原来的位置', () => {
    const { store } = setup();
    const state = () => store.getState().documents.doc!;
    const pages = state().snapshot.pages;
    const [a, b, c] = [
      pages[0]!.objects[0]!.id,
      pages[2]!.objects[0]!.id,
      pages[1]!.objects[0]!.id,
    ];
    // 隐藏的对象选不中：先隐藏，再选别的
    store.getState().setHidden('doc', [b], true);
    store.getState().setSelection('doc', [a, c]);
    store.getState().setOcrPage('doc', 2, { status: 'failed', language: 'mixed', message: 'x' });
    store.getState().setOcrScanPages('doc', [0, 2], true);
    store.getState().setOcrHighlight('doc', { query: 'no', focus: { page: 2, line: 1 } });
    store.getState().setPageSelection('doc', [0, 2]);
    store.getState().setCurrentPage('doc', 2);

    // 删掉第 1 页：第 2、3 页往前挪一位
    const moves = new Map([
      [1, 0],
      [2, 1],
    ]);
    store.getState().remapPages(
      'doc',
      [pages[1]!, pages[2]!].map((page, index) => ({ ...page, index })),
      (index) => moves.get(index) ?? null,
      (id) => (id === a ? null : `${id}*`),
    );
    expect(state().snapshot.pages.map((page) => page.index)).toEqual([0, 1]);
    expect(state().selection).toEqual([`${c}*`]);
    expect(state().hidden).toEqual([`${b}*`]);
    expect(Object.keys(state().ocr ?? {})).toEqual(['1']);
    expect(state().ocrAuto?.scanPages).toEqual([1]);
    expect(state().ocrHighlight?.focus).toEqual({ page: 1, line: 1 });
    expect(state().pageSelection).toEqual([1]);
    expect(state().currentPage).toBe(1);

    // 当前页（新的第 2 页）删掉了：停在第 2 个位置，超出时停在最后一页
    store.getState().remapPages(
      'doc',
      [{ ...state().snapshot.pages[0]!, index: 0 }],
      (index) => (index === 0 ? 0 : null),
      (id) => id,
    );
    expect(state().currentPage).toBe(0);
    expect(state().ocrHighlight?.focus).toBeNull();
    expect(state().ocrAuto?.scanPages).toEqual([]);
  });
});
