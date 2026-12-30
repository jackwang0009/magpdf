import { ERROR_CODE, EVENT, METHOD, OBJ_LIST_MAX } from '@magpdf/protocol';
import type {
  BatchCheckResult,
  CheckedBarcode,
  DocChanged,
  DocInfo,
  EditResult,
  EditSetTextResult,
  EditTransformEachParams,
  EditTransformParams,
  ExportImagesParams,
  ExportImagesStarted,
  OcrPageKindsResult,
  OptimizeOutcome,
  OverlayBaseCut,
  OverlayBasePage,
  PageInsertParams,
  PrintCalibrateParams,
  ObjectSummary,
  ImposeLayout,
  ImposeParams,
  PrintCheck,
  PrintCheckParams,
  PrintPreview,
  PrintPreviewParams,
  PrintSettings,
  PrintStartParams,
  PrinterCapabilities,
  PrinterCapabilitiesParams,
  PrinterInfo,
  PrinterOffsetParams,
  PrinterPropertiesParams,
  SplitGridParams,
} from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { componentDefaults } from '../document/components';
import { IDENTITY_MATRIX, rectToRectMatrix, translationMatrix } from '../document/pageSpace';
import { format, t } from '../i18n';
import type { BarcodeIssueReport, HostNotice, NewDocumentSource } from '../shell/editorHost';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import type { EngineSessionOptions, TemplateLibraryCommands } from './engineSession';
import {
  FAKE_FONTS,
  FAKE_OVERLAY_REASON,
  FAKE_SUBSTITUTE_FAMILY,
  FAKE_THUMBNAIL,
  FakeEngine,
  FakeTableCommands,
} from './fakeEngine';
import type { FakeObject, FakePage } from './fakeEngine';

/** 第 1 页：300×440，不旋转。整页白底（点不中）、一行文字、一个方框。 */
function frontPage(): FakePage {
  return {
    pageId: 20,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects: [
      { id: 1, kind: 'path', bbox: [0, 0, 300, 440], pickable: false },
      {
        id: 2,
        kind: 'text',
        bbox: [20, 400, 120, 420],
        text: { content: 'BL NO. 0042', font: 'Helvetica', size: 10 },
      },
      { id: 3, kind: 'path', bbox: [50, 100, 250, 300], fill: [0.8, 0.2, 0.2] },
    ],
  };
}

/** 第 2 页：MediaBox 300×200，旋转 90°，显示出来是 200×300。 */
function rotatedPage(): FakePage {
  return {
    pageId: 21,
    width: 200,
    height: 300,
    rotate: 90,
    cropBox: [0, 0, 300, 200],
    objects: [{ id: 4, kind: 'image', bbox: [130, 120, 170, 190] }],
  };
}

function plainPage(pageId: number, objects: FakeObject[] = []): FakePage {
  return { pageId, width: 300, height: 440, rotate: 0, cropBox: [0, 0, 300, 440], objects };
}

function fourPages(): FakePage[] {
  return [
    frontPage(),
    rotatedPage(),
    plainPage(22, [{ id: 5, kind: 'text', bbox: [10, 10, 60, 30] }]),
    plainPage(23, [{ id: 6, kind: 'shading', bbox: [0, 0, 10, 10] }]),
  ];
}

function setup(extra: Partial<EngineSessionOptions> = {}) {
  const engine = new FakeEngine();
  const store = createEditorStore();
  /** 主进程知道的、已经开着的文档 */
  const open: DocInfo[] = [];
  /** 下一次“打开”对话框的结果 */
  const dialog: { result: DocInfo | null | Error | object } = { result: null };
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () =>
      dialog.result !== null && !('docId' in dialog.result)
        ? Promise.reject(dialog.result)
        : Promise.resolve(dialog.result as DocInfo | null),
    listDocuments: () => Promise.resolve(open),
    ...extra,
  });
  const notices: HostNotice[] = [];
  session.onNotice((notice) => notices.push(notice));
  const snapshot = (id = 'engine-1') => store.getState().documents[id]!.snapshot;
  const objects = (page: number, id = 'engine-1') => snapshot(id).pages[page]!.objects;
  const object = (objectId: string, id = 'engine-1') => {
    const found = snapshot(id)
      .pages.flatMap((p) => p.objects)
      .find((o) => o.id === objectId);
    if (!found) throw new Error(`没有对象 ${objectId}`);
    return found;
  };
  return { engine, store, session, open, dialog, notices, snapshot, objects, object };
}

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 接进一份四页的文档，等前两页的对象到齐。 */
async function attached(extra: Partial<EngineSessionOptions> = {}) {
  const context = setup(extra);
  context.open.push(context.engine.open('提单.pdf', fourPages()));
  await context.session.attach();
  await flush();
  const editor = context.session.documentEditor('engine-1')!;
  return { ...context, editor };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('EngineSession：打开、翻页、关闭', () => {
  it('页面列表先到；看得到的页（和下一页）才取对象，包围盒换算成页面坐标', async () => {
    const { engine, store, session, open, snapshot, objects } = setup();
    open.push(engine.open('提单.pdf', fourPages()), engine.open('发票.pdf', [plainPage(30)]));
    await session.attach();

    expect(store.getState().documentOrder).toEqual(['engine-1', 'engine-2']);
    expect(store.getState().activeDocumentId).toBe('engine-2');
    expect(snapshot()).toMatchObject({ name: '提单.pdf', dirty: false, version: 0 });
    expect(snapshot().pages.map((p) => [p.index, p.width, p.height])).toEqual([
      [0, 300, 440],
      [1, 200, 300],
      [2, 300, 440],
      [3, 300, 440],
    ]);
    const revisions = snapshot().pages.map((p) => p.revision);
    expect(new Set(revisions).size).toBe(4);

    await flush();
    // 不旋转的页：y 轴翻过来。整页白底点不中，但仍然列出来。
    expect(objects(0)).toEqual([
      {
        id: 'p0-1',
        type: 'path',
        name: `${t.objectTypes.path} 1`,
        bbox: { x: 0, y: 0, width: 300, height: 440 },
        pickable: false,
      },
      {
        id: 'p0-2',
        type: 'text',
        name: `${t.objectTypes.text} 2`,
        bbox: { x: 20, y: 20, width: 100, height: 20 },
      },
      {
        id: 'p0-3',
        type: 'path',
        name: `${t.objectTypes.path} 3`,
        bbox: { x: 50, y: 140, width: 200, height: 200 },
      },
    ]);
    // 旋转 90° 的页：位置和宽高都按显示方向换算（对照数据见 pageSpace.test.ts）
    expect(objects(1)).toEqual([
      {
        id: 'p1-4',
        type: 'image',
        name: `${t.objectTypes.image} 4`,
        bbox: { x: 120, y: 130, width: 70, height: 40 },
      },
    ]);
    // 后面的页还没有看到，不取
    expect(objects(2)).toEqual([]);
    expect(objects(3)).toEqual([]);
    expect(engine.transport.sent(METHOD.OBJ_LIST)).toEqual([
      { docId: 1, pageId: 20, offset: 0, limit: OBJ_LIST_MAX },
      { docId: 1, pageId: 21, offset: 0, limit: OBJ_LIST_MAX },
      { docId: 2, pageId: 30, offset: 0, limit: OBJ_LIST_MAX },
    ]);
    // 对象列表到了，画面并没有变：修订号不动，瓦片不用重画
    expect(snapshot().pages.map((p) => p.revision)).toEqual(revisions);

    expect(session.tileProvider('engine-1')).toBeDefined();
    expect(session.tileProvider('engine-2')).not.toBe(session.tileProvider('engine-1'));
    expect(session.documentEditor('engine-1')).toBeDefined();
    expect(session.tileProvider('mock-1')).toBeUndefined();
    expect(session.documentEditor('mock-1')).toBeUndefined();
  });

  it('翻到后面的页时取那一页和前后各一页，取过的不再取', async () => {
    const { engine, store, objects } = await attached();
    store.getState().setCurrentPage('engine-1', 3);
    await flush();
    expect(objects(3).map((o) => [o.id, o.type])).toEqual([['p3-6', 'shading']]);
    expect(objects(2).map((o) => o.id)).toEqual(['p2-5']);
    store.getState().setCurrentPage('engine-1', 1);
    await flush();
    const listed = engine.transport.sent<{ pageId: number }>(METHOD.OBJ_LIST).map((p) => p.pageId);
    expect(listed.sort()).toEqual([20, 21, 22, 23]);
  });

  it('对象多的页分几次取完', async () => {
    const { engine, session, open, objects } = setup();
    const many: FakeObject[] = Array.from({ length: OBJ_LIST_MAX + 3 }, (_, i) => ({
      id: i + 1,
      kind: 'path',
      bbox: [i, 0, i + 1, 1],
    }));
    open.push(engine.open('图纸.pdf', [plainPage(40, many)]));
    await session.attach();
    await flush();
    expect(objects(0)).toHaveLength(OBJ_LIST_MAX + 3);
    expect(objects(0).at(-1)!.id).toBe(`p0-${OBJ_LIST_MAX + 3}`);
    expect(engine.transport.sent<{ offset: number }>(METHOD.OBJ_LIST).map((p) => p.offset)).toEqual(
      [0, OBJ_LIST_MAX],
    );
  });

  it('瓦片请求带的是这份文档的 docId 和这一页的 pageId', async () => {
    const { engine, session } = await attached();
    await expect(
      session.tileProvider('engine-1')!.renderTile({
        page: 1,
        level: 6,
        pxPerPt: 2,
        tx: 0,
        ty: 0,
        tileSize: 256,
        pixelRect: { x: 0, y: 0, width: 256, height: 256 },
        pageRect: { x: 0, y: 0, width: 128, height: 128 },
        documentVersion: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('假引擎没有实现 render.tiles');
    expect(engine.transport.sent(METHOD.RENDER_TILES)).toEqual([
      { docId: 1, pageId: 21, scale: 2, tiles: [{ x: 0, y: 0 }], priority: 'visible' },
    ]);
  });

  it('「打开」：主进程选好文件交回来就接进来；取消什么也不做；同一份文档不接两次', async () => {
    const { engine, store, session, dialog } = setup();

    await session.openDocument();
    expect(store.getState().documentOrder).toEqual([]);

    dialog.result = engine.open('提单.pdf', [plainPage(20)]);
    // 连点两下，第二次在第一次还没接完的时候到
    await Promise.all([session.openDocument(), session.openDocument()]);
    expect(store.getState().documentOrder).toEqual(['engine-1']);

    // 已经开着：切过去，不再开一份
    store
      .getState()
      .openDocument({ id: 'mock-1', name: '模拟', dirty: false, version: 0, pages: [] });
    expect(store.getState().activeDocumentId).toBe('mock-1');
    await session.openDocument();
    expect(store.getState().documentOrder).toEqual(['engine-1', 'mock-1']);
    expect(store.getState().activeDocumentId).toBe('engine-1');
  });

  it('崩溃恢复：主进程给了两样才有；选中的文档重新打开后接进来', async () => {
    expect(setup().session.recovery).toBeUndefined();

    const engine = new FakeEngine();
    const store = createEditorStore();
    // 从自动备份重新打开的：一打开就有没保存的修改
    const reopened = engine.open('提单.pdf', [plainPage(20)], true);
    const asked: (readonly string[])[] = [];
    const session = new EngineSession({
      transport: engine.transport,
      store,
      pickDocument: () => Promise.resolve(null),
      listDocuments: () => Promise.resolve([]),
      recoverableDocuments: () =>
        Promise.resolve([
          { id: '0', name: '提单.pdf', modifiedMs: 1, unsaved: true },
          { id: '1', name: '合同.pdf', modifiedMs: 2, unsaved: false },
        ]),
      recoverDocuments: (ids) => {
        asked.push(ids);
        return Promise.resolve(ids.includes('0') ? [reopened] : []);
      },
    });
    expect((await session.recovery!.list()).map((d) => d.name)).toEqual(['提单.pdf', '合同.pdf']);
    await session.recovery!.resolve(['0']);
    await flush();
    expect(asked).toEqual([['0']]);
    expect(store.getState().documentOrder).toEqual(['engine-1']);
    expect(store.getState().documents['engine-1']!.snapshot.dirty).toBe(true);
    await session.recovery!.resolve([]);
    expect(asked).toEqual([['0'], []]);
    expect(store.getState().documentOrder).toEqual(['engine-1']);
  });

  it('打不开时把引擎的错误原样抛给外壳', async () => {
    const { session, dialog } = setup();
    dialog.result = { code: 2002, message: '需要打开密码' };
    await expect(session.openDocument()).rejects.toEqual({ code: 2002, message: '需要打开密码' });
  });

  it('标签页关掉之后让引擎关闭文档，并释放它的瓦片来源', async () => {
    const { engine, store, session, open } = setup();
    open.push(engine.open('提单.pdf', [plainPage(20)]), engine.open('发票.pdf', [plainPage(30)]));
    await session.attach();
    await flush();
    const listeners = engine.transport.listenerCount;

    store.getState().closeDocument('engine-1');
    expect(engine.transport.sent(METHOD.DOC_CLOSE)).toEqual([{ docId: 1, discard: true }]);
    expect(session.tileProvider('engine-1')).toBeUndefined();
    expect(session.documentEditor('engine-1')).toBeUndefined();
    expect(session.tileProvider('engine-2')).toBeDefined();
    expect(engine.transport.listenerCount).toBe(listeners - 1);

    // 模拟文档的开关和引擎无关
    store
      .getState()
      .openDocument({ id: 'mock-1', name: '模拟', dirty: false, version: 0, pages: [] });
    store.getState().closeDocument('mock-1');
    expect(engine.transport.sent(METHOD.DOC_CLOSE)).toHaveLength(1);
  });

  it('释放后不再理会事件和 store', async () => {
    const { engine, store, session } = await attached();
    session.dispose();
    expect(engine.transport.listenerCount).toBe(0);
    store.getState().closeDocument('engine-1');
    expect(engine.transport.sent(METHOD.DOC_CLOSE)).toEqual([]);
  });
});

describe('EngineSession：修改', () => {
  // 修改命令的应答和 doc.changed 走两条路，谁先到没有保证
  it.each([
    ['doc.changed 先到', true],
    ['应答先到', false],
  ])('移动：界面先挪过去，命令发给引擎，最后以引擎的对象为准（%s）', async (_name, eventFirst) => {
    const { engine, store, editor, snapshot, object } = await attached();
    engine.eventFirst = eventFirst;
    store.getState().setSelection('engine-1', ['p0-2']);
    const before = snapshot().pages.map((p) => p.revision);

    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 4) }]);
    // 不等引擎：包围盒已经挪过去了，但画面还没变（修订号、版本号都不动）
    expect(object('p0-2').bbox).toEqual({ x: 30, y: 24, width: 100, height: 20 });
    expect(snapshot().pages.map((p) => p.revision)).toEqual(before);
    expect(snapshot()).toMatchObject({ version: 0, dirty: false });

    await flush();
    // 页面坐标里向右下挪 (10, 4)，在用户空间里是 x 加 10、y 减 4；剪切路径跟着走
    expect(engine.transport.sent<EditTransformParams>(METHOD.EDIT_TRANSFORM)).toEqual([
      { docId: 1, baseVersion: 0, ids: [2], matrix: [1, 0, 0, 1, 10, -4], clipFollows: true },
    ]);
    expect(engine.page(1, 20).objects[1]!.bbox).toEqual([30, 396, 130, 416]);
    expect(snapshot()).toMatchObject({ version: 1, dirty: true });
    expect(object('p0-2').bbox).toEqual({ x: 30, y: 24, width: 100, height: 20 });
    // 只有改了的那一页要重画
    const after = snapshot().pages.map((p) => p.revision);
    expect(after[0]).not.toBe(before[0]);
    expect(after.slice(1)).toEqual(before.slice(1));
    // 对象编号没变，选区还在
    expect(store.getState().documents['engine-1']!.selection).toEqual(['p0-2']);
  });

  it('旋转过的页上，移动的方向换到用户空间里跟着转', async () => {
    const { engine, editor, object } = await attached();
    editor.transformObjects([{ page: 1, ids: ['p1-4'], matrix: translationMatrix(10, 4) }]);
    await flush();
    expect(engine.transport.sent<EditTransformParams>(METHOD.EDIT_TRANSFORM)[0]!.matrix).toEqual([
      1, 0, 0, 1, 4, 10,
    ]);
    // 引擎那边按用户空间挪了，换算回来正好是页面上挪了 (10, 4)
    expect(engine.page(1, 21).objects[0]!.bbox).toEqual([134, 130, 174, 200]);
    expect(object('p1-4').bbox).toEqual({ x: 130, y: 134, width: 70, height: 40 });
  });

  it('缩放：把选区的包围盒映到新的包围盒，是一个带缩放的矩阵', async () => {
    const { engine, editor, object } = await attached();
    // 方框在页面上是 (50, 140) 200×200，拖右下角缩成 100×50，左上角不动
    const matrix = rectToRectMatrix(
      { x: 50, y: 140, width: 200, height: 200 },
      { x: 50, y: 140, width: 100, height: 50 },
    );
    editor.transformObjects([{ page: 0, ids: ['p0-3'], matrix }]);
    expect(object('p0-3').bbox).toEqual({ x: 50, y: 140, width: 100, height: 50 });
    await flush();
    const sent = engine.transport.sent<EditTransformParams>(METHOD.EDIT_TRANSFORM)[0]!;
    expect(sent.matrix.map((v) => Math.round(v * 1000) / 1000)).toEqual([0.5, 0, 0, 0.25, 25, 225]);
    // 用户空间里左上角 (50, 300) 不动，宽 100、高 50
    expect(engine.page(1, 20).objects[2]!.bbox).toEqual([50, 250, 150, 300]);
    expect(object('p0-3').bbox).toEqual({ x: 50, y: 140, width: 100, height: 50 });
  });

  it('几页上的对象一起变换：一条命令、各页各用各的矩阵，一步撤销', async () => {
    const { engine, store, editor, object } = await attached();
    const image = object('p1-4').bbox;
    editor.transformObjects([
      { page: 0, ids: ['p0-2', 'p0-3'], matrix: translationMatrix(5, 0) },
      { page: 1, ids: ['p1-4'], matrix: translationMatrix(5, 0) },
    ]);
    expect(object('p0-2').bbox.x).toBe(25);
    expect(object('p1-4').bbox.x).toBe(image.x + 5);
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toEqual([]);
    expect(engine.transport.sent<EditTransformEachParams>(METHOD.EDIT_TRANSFORM_EACH)).toEqual([
      {
        docId: 1,
        baseVersion: 0,
        items: [
          { ids: [2, 3], matrix: [1, 0, 0, 1, 5, 0] },
          { ids: [4], matrix: [1, 0, 0, 1, 0, 5] },
        ],
      },
    ]);
    expect(store.getState().documents['engine-1']!.history.at(-1)).toBe('移动 3 个对象');
    editor.undo();
    await flush();
    expect(object('p0-2').bbox.x).toBe(20);
    expect(object('p1-4').bbox).toEqual(image);
  });

  it('对齐、分布带上说法；同一页上各单位各自的矩阵，界面上先各挪各的', async () => {
    const { engine, store, editor, object } = await attached();
    editor.transformObjects(
      [
        { page: 0, ids: ['p0-2'], matrix: translationMatrix(30, 0) },
        { page: 0, ids: ['p0-3'], matrix: translationMatrix(-30, 0) },
      ],
      'align',
    );
    expect(object('p0-2').bbox.x).toBe(50);
    expect(object('p0-3').bbox.x).toBe(20);
    await flush();
    expect(engine.transport.sent<EditTransformEachParams>(METHOD.EDIT_TRANSFORM_EACH)).toEqual([
      {
        docId: 1,
        baseVersion: 0,
        items: [
          { ids: [2], matrix: [1, 0, 0, 1, 30, 0] },
          { ids: [3], matrix: [1, 0, 0, 1, -30, 0] },
        ],
        label: 'align',
      },
    ]);
    expect(object('p0-2').bbox.x).toBe(50);
    expect(object('p0-3').bbox.x).toBe(20);
    expect(store.getState().documents['engine-1']!.history.at(-1)).toBe('对齐 2 个对象');
  });

  it('假引擎照约定拒绝：重复的对象、翻转条码、把转过的条码单向拉长；单位矩阵不算一步', async () => {
    const { engine } = await attached();
    const send = (items: EditTransformEachParams['items'], baseVersion = 0) =>
      engine.transport.request(METHOD.EDIT_TRANSFORM_EACH, { docId: 1, baseVersion, items });
    const nudge = [1, 0, 0, 1, 1, 0] as const;
    await expect(
      send([
        { ids: [2], matrix: [...nudge] },
        { ids: [2], matrix: [...nudge] },
      ]),
    ).rejects.toMatchObject({
      code: ERROR_CODE.E_INVALID_ARGUMENT,
      message: '同一个对象列了两次',
    });
    await expect(send([{ ids: [2], matrix: [1, 0, 0, 1, 0, 0] }])).resolves.toEqual({
      version: 0,
    });
    // 单位矩阵的项里的对象锁着不拦；要动锁着的对象才整条不做
    engine.page(1, 20).objects[2]!.locked = true;
    const locked = engine.page(1, 20).objects[2]!.id;
    await expect(send([{ ids: [locked], matrix: [1, 0, 0, 1, 0, 0] }])).resolves.toEqual({
      version: 0,
    });
    await expect(send([{ ids: [locked], matrix: [...nudge] }])).rejects.toMatchObject({
      code: ERROR_CODE.E_OBJECT_LOCKED,
    });
    engine.page(1, 20).objects[2]!.locked = false;
    engine.page(1, 20).objects.push({
      id: 9,
      kind: 'form',
      bbox: [0, 0, 50, 20],
      comp: { type: 'code128', params: componentDefaults('code128') },
    });
    const refused = (message: string) => ({ code: ERROR_CODE.E_INVALID_ARGUMENT, message });
    await expect(send([{ ids: [9], matrix: [-1, 0, 0, 1, 50, 0] }])).rejects.toMatchObject(
      refused('条码翻转以后扫不出来，不能翻转'),
    );
    await expect(send([{ ids: [9], matrix: [1, 0, 0.5, 1, 0, 0] }])).rejects.toMatchObject(
      refused('条码斜切以后扫不出来，不能斜切'),
    );
    // 转 30° 可以；转过以后按页面方向单向拉长就斜了，对象清单里标出来
    const tilted = async () => {
      const objects = await engine.transport.request<ObjectSummary[]>(METHOD.OBJ_LIST, {
        docId: 1,
        pageId: 20,
        offset: 0,
      });
      return objects.filter((object) => object.tilted).map((object) => object.id);
    };
    const cos = Math.cos(Math.PI / 6);
    expect(await tilted()).toEqual([]);
    await expect(send([{ ids: [9], matrix: [cos, 0.5, -0.5, cos, 0, 0] }])).resolves.toMatchObject({
      version: 1,
    });
    expect(await tilted()).toEqual([9]);
    await expect(send([{ ids: [9], matrix: [2, 0, 0, 1, 0, 0] }], 1)).rejects.toMatchObject(
      refused('条码斜切以后扫不出来，不能斜切'),
    );
    await expect(send([{ ids: [9], matrix: [2, 0, 0, 2, 0, 0] }], 1)).resolves.toMatchObject({
      version: 2,
    });
    // 文字类组件翻得过来
    engine.page(1, 20).objects.push({
      id: 10,
      kind: 'form',
      bbox: [0, 0, 50, 20],
      comp: { type: 'text', params: componentDefaults('text') },
    });
    await expect(send([{ ids: [10], matrix: [-1, 0, 0, 1, 50, 0] }], 2)).resolves.toMatchObject({
      version: 3,
    });
  });

  it('全都没动时不发命令', async () => {
    const { engine, editor, snapshot } = await attached();
    const sent = vi.spyOn(engine.transport, 'request');
    editor.transformObjects(
      [
        { page: 0, ids: ['p0-2'], matrix: IDENTITY_MATRIX },
        { page: 0, ids: ['p0-3'], matrix: IDENTITY_MATRIX },
      ],
      'align',
    );
    await flush();
    expect(sent).not.toHaveBeenCalled();
    expect(snapshot().version).toBe(0);
  });

  it('引擎拒绝（锁着的对象）时整条不做，界面退回原来的位置', async () => {
    const { engine, editor, object, notices } = await attached();
    engine.page(1, 20).objects[2]!.locked = true;
    editor.transformObjects(
      [
        { page: 0, ids: ['p0-2'], matrix: translationMatrix(30, 0) },
        { page: 0, ids: ['p0-3'], matrix: translationMatrix(-30, 0) },
      ],
      'distribute',
    );
    await flush();
    expect(object('p0-2').bbox.x).toBe(20);
    expect(object('p0-3').bbox.x).toBe(50);
    expect(notices.at(-1)?.message).toContain('对象已锁定，先解锁再改');
  });

  it('连着两次修改：第二条命令带的是第一条之后的版本号', async () => {
    const { engine, editor, object, snapshot } = await attached();
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    expect(object('p0-2').bbox.x).toBe(40);
    await flush();
    expect(
      engine.transport.sent<EditTransformParams>(METHOD.EDIT_TRANSFORM).map((p) => p.baseVersion),
    ).toEqual([0, 1]);
    expect(object('p0-2').bbox.x).toBe(40);
    expect(snapshot().version).toBe(2);
  });

  it('前一步的对象列表晚到，不会把界面上后一步先改的结果冲掉', async () => {
    const { engine, store, editor, object } = await attached();
    const seen: number[] = [];
    store.subscribe(() => {
      const x = object('p0-2').bbox.x;
      if (seen.at(-1) !== x) seen.push(x);
    });
    // 第一步：引擎已经做了，doc.changed 也到了，但它的应答和随后取的对象列表都还在路上
    const releaseCommand = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    const releaseList = engine.transport.hold(METHOD.OBJ_LIST);
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    await flush();
    // 第二步：界面上先挪过去了，命令还排在第一步后面
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    expect(object('p0-2').bbox.x).toBe(40);
    // 这时第一步之后的对象列表到了：它只反映第一步，不能拿来用
    releaseList();
    await flush();
    expect(object('p0-2').bbox.x).toBe(40);
    releaseCommand();
    await flush();
    // 一路只往前走：20 → 30 → 40，中间没有跳回 30
    expect(seen).toEqual([30, 40]);
    expect(object('p0-2').bbox.x).toBe(40);
    expect(engine.page(1, 20).objects[1]!.bbox![0]).toBe(40);
    // 最后界面上的对象是引擎给的那一份，不是界面自己算的
    expect(engine.transport.sent(METHOD.OBJ_LIST).length).toBeGreaterThanOrEqual(4);
  });

  it('删除、撤销、重做', async () => {
    const { engine, store, editor, objects, snapshot } = await attached();
    store.getState().setSelection('engine-1', ['p0-2', 'p0-3']);
    const selection = () => store.getState().documents['engine-1']!.selection;

    editor.deleteObjects(['p0-2']);
    // 界面上马上就没了，选区里也去掉
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-3']);
    expect(selection()).toEqual(['p0-3']);
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([
      { docId: 1, baseVersion: 0, ids: [2] },
    ]);
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-3']);
    expect(snapshot().version).toBe(1);

    editor.undo();
    await flush();
    // 对象回来了，编号和层级都是原来的
    expect(engine.transport.sent(METHOD.HISTORY_UNDO)).toEqual([{ docId: 1 }]);
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-2', 'p0-3']);
    expect(snapshot().version).toBe(2);

    editor.redo();
    await flush();
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-3']);
    expect(snapshot().version).toBe(3);
  });

  it('没有可撤销的操作时按撤销：什么也不发生，也不报错', async () => {
    const { editor, notices, snapshot } = await attached();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    editor.undo();
    editor.redo();
    await flush();
    expect(notices).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
    expect(snapshot().version).toBe(0);
  });

  it('引擎报别的错：界面恢复原状，把原因告诉用户', async () => {
    const { engine, editor, object, notices } = await attached();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // 对象在引擎那边已经不在了
    engine.page(1, 20).objects = engine.page(1, 20).objects.filter((o) => o.id !== 2);
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 4) }]);
    await flush();
    expect(notices).toEqual([
      { kind: 'error', message: t.host.editFailed.replace('{reason}', '对象不存在') },
    ]);
    // 以引擎的对象列表为准：这个对象没有了
    expect(() => object('p0-2')).toThrow();
  });

  it('界面记的版本号落后了：问一下现在的版本，再发一次', async () => {
    const { engine, editor, object, notices, snapshot } = await attached();
    // 引擎那边的版本号往前走了一步，界面不知道
    engine.advanceVersionSilently(1);

    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    await flush();
    // 第一次被拒绝（版本冲突），问到现在是第 1 版之后再发，这次成了
    expect(
      engine.transport.sent<EditTransformParams>(METHOD.EDIT_TRANSFORM).map((p) => p.baseVersion),
    ).toEqual([0, 1]);
    expect(notices).toEqual([]);
    expect(object('p0-2').bbox.x).toBe(30);
    expect(engine.version(1)).toBe(2);
    expect(snapshot().version).toBe(2);
  });

  it('文档关掉之后，修改入口不再发命令', async () => {
    const { engine, store, editor } = await attached();
    store.getState().closeDocument('engine-1');
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    editor.deleteObjects(['p0-2']);
    editor.undo();
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toEqual([]);
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([]);
    expect(engine.transport.sent(METHOD.HISTORY_UNDO)).toEqual([]);
  });
});

describe('EngineSession：只能叠加内容的页（方案 2.3）', () => {
  const overlayOnly = { reason: FAKE_OVERLAY_REASON };

  it('保真校验的结论到了：通不过的页记下来，通过的页不受影响', async () => {
    const { engine, snapshot } = await attached();
    engine.page(1, 20).overlayOnly = true;
    const before = snapshot();
    expect(before.pages.map((p) => p.overlayOnly)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);

    // 引擎空闲下来，把显示着的两页校验了
    engine.finishBackgroundCheck(1, 20);
    engine.finishBackgroundCheck(1, 21);
    expect(snapshot().pages.map((p) => p.overlayOnly)).toEqual([
      overlayOnly,
      undefined,
      undefined,
      undefined,
    ]);
    // 只是多了一个标记：对象还在，画面不用重画，文档也没有变
    expect(snapshot().pages[0]!.objects).toBe(before.pages[0]!.objects);
    expect(snapshot().pages[0]!.revision).toBe(before.pages[0]!.revision);
    expect(snapshot().pages[1]).toBe(before.pages[1]);
    expect(snapshot()).toMatchObject({ version: 0, dirty: false });
  });

  it('知道了这一页只能叠加内容之后：修改不发给引擎，界面上也不先动', async () => {
    const { engine, editor, object, objects, notices } = await attached();
    engine.page(1, 20).overlayOnly = true;
    engine.finishBackgroundCheck(1, 20);

    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 4) }]);
    editor.deleteObjects(['p0-3']);
    expect(object('p0-2').bbox).toEqual({ x: 20, y: 20, width: 100, height: 20 });
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-2', 'p0-3']);
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toEqual([]);
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([]);
    expect(notices).toEqual([]);

    // 一次动两页上的对象，其中一页不能改：整个不做，另一页的对象也不动
    editor.transformObjects([
      { page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) },
      { page: 1, ids: ['p1-4'], matrix: translationMatrix(10, 0) },
    ]);
    editor.deleteObjects(['p1-4', 'p0-2']);
    await flush();
    expect(object('p1-4').bbox).toEqual({ x: 120, y: 130, width: 70, height: 40 });
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toEqual([]);
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([]);

    // 别的页照常能改
    editor.transformObjects([{ page: 1, ids: ['p1-4'], matrix: translationMatrix(10, 0) }]);
    await flush();
    expect(object('p1-4').bbox.x).toBe(130);
  });

  it.each([
    ['结论先到', true],
    ['应答先到', false],
  ])(
    '用户赶在校验做完之前动了手（%s）：引擎拒绝，界面恢复原状，不弹框',
    async (_name, eventFirst) => {
      const { engine, editor, object, objects, notices, snapshot } = await attached();
      engine.eventFirst = eventFirst;
      engine.page(1, 20).overlayOnly = true;
      const revision = snapshot().pages[0]!.revision;

      editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 4) }]);
      // 界面还不知道这一页不能改，先按预期挪过去
      expect(object('p0-2').bbox.x).toBe(30);
      await flush();
      expect(object('p0-2').bbox).toEqual({ x: 20, y: 20, width: 100, height: 20 });
      // 引擎执行命令之前自己做了校验，结论随后到了
      expect(snapshot().pages[0]!.overlayOnly).toEqual(overlayOnly);
      expect(notices).toEqual([]);
      // 文档没有变：版本号、修订号都不动
      expect(snapshot()).toMatchObject({ version: 0, dirty: false });
      expect(snapshot().pages[0]!.revision).toBe(revision);
      // 结论先到的话界面不用再问；拒绝的应答先到，界面那一刻还不知道原因，就问一次
      expect(engine.transport.sent(METHOD.FIDELITY_CHECK)).toEqual(
        eventFirst ? [] : [{ docId: 1, pageIds: [20] }],
      );

      // 之后的修改不再发给引擎
      editor.deleteObjects(['p0-3']);
      await flush();
      expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-2', 'p0-3']);
      expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([]);
    },
  );

  it('引擎拒绝了，结论却一直没到：点名问一次', async () => {
    const { engine, editor, object, notices, snapshot } = await attached();
    // 引擎早就校验过这一页，结论不会再推送，而界面不知道
    Object.assign(engine.page(1, 20), { overlayOnly: true, checked: true });

    editor.deleteObjects(['p0-2']);
    await flush();
    expect(engine.transport.sent(METHOD.FIDELITY_CHECK)).toEqual([{ docId: 1, pageIds: [20] }]);
    expect(snapshot().pages[0]!.overlayOnly).toEqual(overlayOnly);
    expect(object('p0-2').bbox).toEqual({ x: 20, y: 20, width: 100, height: 20 });
    expect(notices).toEqual([]);
  });

  it('界面重新加载后接回来的文档：引擎早先的结论跟着页面列表一起到', async () => {
    const { engine, session, open, snapshot } = setup();
    open.push(engine.open('提单.pdf', fourPages()));
    engine.page(1, 22).overlayOnly = true;
    engine.finishBackgroundCheck(1, 22);
    engine.finishBackgroundCheck(1, 23);

    await session.attach();
    // 不用等这一页的对象：第 3 页还没有显示过，状态已经有了
    expect(snapshot().pages.map((p) => p.overlayOnly)).toEqual([
      undefined,
      undefined,
      overlayOnly,
      undefined,
    ]);
  });

  it('引擎重启之后重新校验：旧的结论不留着', async () => {
    const { engine, snapshot } = await attached();
    engine.page(1, 20).overlayOnly = true;
    engine.finishBackgroundCheck(1, 20);
    expect(snapshot().pages[0]!.overlayOnly).toEqual(overlayOnly);

    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const frozen = fourPages();
    frozen[0]!.overlayOnly = true;
    const restored = engine.restart([{ name: '提单.pdf', pages: frozen }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    // 新引擎还没有校验
    expect(snapshot().pages[0]!.overlayOnly).toBeUndefined();
    // 旧引擎的结论晚到了：docId 对不上，不理
    engine.transport.emit(EVENT.FIDELITY_RESULT, {
      docId: 1,
      pageId: 20,
      status: 'overlayOnly',
      reason: FAKE_OVERLAY_REASON,
    });
    expect(snapshot().pages[0]!.overlayOnly).toBeUndefined();
    engine.finishBackgroundCheck(restored[0]!.docId, 20);
    expect(snapshot().pages[0]!.overlayOnly).toEqual(overlayOnly);
  });
});

describe('EngineSession：组件（P0 原型）', () => {
  it('置入：点下的位置换到用户空间发给引擎；新对象出现在列表里时选中它，带着参数', async () => {
    const { engine, editor, store, objects } = await attached();
    editor.placeComponent(0, 'code128', { x: 30, y: 40 });
    await flush();
    expect(engine.transport.sent(METHOD.COMP_PLACE)).toEqual([
      { docId: 1, baseVersion: 0, pageId: 20, type: 'code128', params: {}, at: [30, 400] },
    ]);
    expect(objects(0).at(-1)).toEqual({
      id: 'p0-7',
      type: 'component',
      name: `${t.components.items.code128} · SAMPLE-0001`,
      bbox: { x: 30, y: 40, width: 100, height: 36 },
      component: { kind: 'code128', values: { content: 'SAMPLE-0001', size: 36 } },
      added: true,
    });
    expect(store.getState().documents['engine-1']!.selection).toEqual(['p0-7']);
  });

  it('Code 128 默认不带可读文字；勾上发给引擎，条码下面多一行；取消勾后参数里不再记这一项', async () => {
    const { engine, editor, objects, object } = await attached();
    editor.placeComponent(0, 'code128', { x: 30, y: 40 });
    await flush();
    const id = objects(0).at(-1)!.id;
    expect(object(id).component?.values.extra).toBeUndefined();
    editor.updateComponent(id, { extra: { showText: true } });
    await flush();
    expect(engine.transport.sent(METHOD.COMP_UPDATE).at(-1)).toMatchObject({
      params: { extra: { showText: true } },
    });
    expect(object(id).component?.values.extra).toEqual({ showText: true });
    editor.updateComponent(id, { extra: { showText: false } });
    await flush();
    expect(object(id).component?.values.extra).toBeUndefined();

    editor.placeComponent(
      0,
      'code128',
      { x: 30, y: 100 },
      {
        content: 'BL-42',
        size: 36,
        extra: { showText: true },
      },
    );
    await flush();
    expect(objects(0).at(-1)!.bbox).toMatchObject({ height: 46 });
  });

  it('置入文字（文字工具新建）：内容和字号随请求发给引擎，别的参数不发；放好的组件带着这两项并选中', async () => {
    const { engine, editor, store, objects } = await attached();
    editor.placeComponent(0, 'text', { x: 30, y: 40 }, { content: '提单号\n第二行', size: 20 });
    await flush();
    expect(engine.transport.sent(METHOD.COMP_PLACE)).toEqual([
      {
        docId: 1,
        baseVersion: 0,
        pageId: 20,
        type: 'text',
        params: { content: '提单号\n第二行', size: 20 },
        at: [30, 400],
      },
    ]);
    const placed = objects(0).at(-1)!;
    expect(placed.component).toMatchObject({
      kind: 'text',
      values: { content: '提单号\n第二行', size: 20 },
    });
    expect(store.getState().documents['engine-1']!.selection).toEqual([placed.id]);
  });

  it('只能叠加内容的页上也能放；放上去的组件能移动、能改参数，原有的对象仍然不能动', async () => {
    const { engine, editor, object } = await attached();
    engine.page(1, 20).overlayOnly = true;
    engine.finishBackgroundCheck(1, 20);

    editor.placeComponent(0, 'text', { x: 30, y: 40 });
    await flush();
    expect(object('p0-7').added).toBe(true);
    editor.transformObjects([{ page: 0, ids: ['p0-7'], matrix: translationMatrix(10, 0) }]);
    editor.updateComponent('p0-7', { content: 'BL-42' });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(1);
    expect(engine.transport.sent(METHOD.COMP_UPDATE)).toEqual([
      { docId: 1, baseVersion: 2, compId: 7, params: { content: 'BL-42' } },
    ]);
    expect(object('p0-7').component?.values).toEqual({ content: 'BL-42', size: 36 });
    expect(object('p0-7').bbox.x).toBe(40);

    // 原有的对象，或者原有的和新加的一起，都不发
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    editor.transformObjects([{ page: 0, ids: ['p0-2', 'p0-7'], matrix: translationMatrix(10, 0) }]);
    editor.deleteObjects(['p0-3', 'p0-7']);
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(1);
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([]);
  });

  it('参数不合法：引擎报 E_COMP_INVALID，把它的说明告诉用户', async () => {
    const { editor, notices, object } = await attached();
    editor.placeComponent(0, 'code128', { x: 30, y: 40 });
    await flush();
    editor.updateComponent('p0-7', { content: '提单号' });
    await flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'error' });
    expect(notices[0]!.message).toContain('ASCII 32–126');
    expect(object('p0-7').component?.values.content).toBe('SAMPLE-0001');
  });

  it('撤销置入：组件从列表里没了，选区跟着清掉', async () => {
    const { editor, store, objects } = await attached();
    editor.placeComponent(0, 'code128', { x: 30, y: 40 });
    await flush();
    editor.undo();
    await flush();
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-2', 'p0-3']);
    expect(store.getState().documents['engine-1']!.selection).toEqual([]);
  });

  it('放成了才调 placed：置入组件、画形状；引擎不收的不调（图片的见 engineSession.image.test.ts）', async () => {
    const { engine, editor, notices } = await attached();
    const placed = vi.fn<() => void>();
    const at = { x: 30, y: 40 };
    editor.placeComponent(0, 'code128', at, { content: '提单号' }, undefined, placed);
    await flush();
    expect(placed).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);

    editor.placeComponent(0, 'code128', at, undefined, undefined, placed);
    await flush();
    expect(placed).toHaveBeenCalledTimes(1);
    const line = {
      shape: 'line',
      from: at,
      to: { x: 100, y: 40 },
      fill: null,
      stroke: '#000000',
      lineWidth: 1,
      dash: 'solid',
    } as const;
    editor.insertShape!(0, line, undefined, placed);
    await flush();
    expect(placed).toHaveBeenCalledTimes(2);
    expect(engine.transport.sent(METHOD.EDIT_INSERT_SHAPE)).toHaveLength(1);
  });
});

describe('EngineSession：改原有文字（方案 5.2）', () => {
  it('读文字：只问引擎要这一个对象；不是文字对象时为 null', async () => {
    const { engine, editor } = await attached();
    await expect(editor.readText('p0-2')).resolves.toEqual({
      content: 'BL NO. 0042',
      font: 'Helvetica',
      size: 10,
      editable: true,
    });
    expect(engine.transport.sent(METHOD.OBJ_GET)).toEqual([{ docId: 1, ids: [2], detail: 'text' }]);
    await expect(editor.readText('p0-3')).resolves.toBeNull();
  });

  it('改字：发给引擎，版本号往前走；原字体写得出时不提示', async () => {
    const { engine, editor, store, snapshot } = await attached();
    editor.setText('p0-2', 'BL NO. 0043');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT)).toEqual([
      { docId: 1, baseVersion: 0, id: 2, text: 'BL NO. 0043' },
    ]);
    expect(snapshot()).toMatchObject({ version: 1, dirty: true });
    expect((await editor.readText('p0-2'))?.content).toBe('BL NO. 0043');
    expect(store.getState().statusMessage).toBeNull();

    editor.undo();
    await flush();
    expect((await editor.readText('p0-2'))?.content).toBe('BL NO. 0042');
  });

  it('换了字体：状态栏说是哪几个字、换成了什么字体（《交互设计》3.2）', async () => {
    const { editor, store } = await attached();
    editor.setText('p0-2', '提单号 0042');
    await flush();
    expect(store.getState().statusMessage?.text).toBe(
      format(t.properties.fontSubstituted, { chars: '提单号', font: '黑体' }),
    );
    // 只缺一个字：“这个字”
    editor.setText('p0-2', 'BL NO. 柒');
    await flush();
    expect(store.getState().statusMessage?.text).toBe(
      format(t.properties.fontSubstitutedOne, { chars: '柒', font: '黑体' }),
    );
  });

  it('缺的字太多时只写前 10 个，后面加“等”', async () => {
    const { editor, store } = await attached();
    editor.setText('p0-2', '壹贰叁肆伍陆柒捌玖拾佰仟');
    await flush();
    expect(store.getState().statusMessage?.text).toBe(
      format(t.properties.fontSubstituted, { chars: '壹贰叁肆伍陆柒捌玖拾等', font: '黑体' }),
    );
  });

  it('引擎没说是哪几个字（老的应答）：写换成了什么字体', async () => {
    const { engine, editor, store } = await attached();
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      const result = handle(method, params);
      if (method !== METHOD.EDIT_SET_TEXT) return result;
      const { substituted: _chars, substituteFont: _font, ...old } = result as EditSetTextResult;
      return old;
    };
    editor.setText('p0-2', '提单号 0042');
    await flush();
    expect(store.getState().statusMessage?.text).toBe(
      format(t.properties.fontReplaced, { font: '黑体' }),
    );
  });

  it('只能叠加内容的页上原有的文字不发；引擎拒绝时把原因告诉用户', async () => {
    const { engine, editor, notices } = await attached();
    engine.page(1, 20).objects[1]!.text = {
      content: 'BL NO. 0042',
      font: 'T3Font',
      size: 10,
      reason: '这段文字用的是 Type 3 字体',
    };
    editor.setText('p0-2', 'X');
    await flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.message).toContain('Type 3');

    // 上面那条命令已经顺带校验过这一页，结论直接推送
    engine.transport.emit(EVENT.FIDELITY_RESULT, {
      docId: 1,
      pageId: 20,
      status: 'overlayOnly',
      reason: FAKE_OVERLAY_REASON,
    });
    editor.setText('p0-2', 'Y');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT)).toHaveLength(1);
  });
});

describe('EngineSession：按整行改字（text.line）', () => {
  /** 第 1 页的文字 `BL NO. 0042`（编号 2）右边再加一段中文（编号 14），两个对象连成一行。 */
  async function withLine() {
    const context = setup();
    const pages = fourPages();
    pages[0]!.objects.push({
      id: 14,
      kind: 'text',
      bbox: [126, 400, 160, 420],
      text: { content: '提单号', font: 'SimHei', size: 10 },
    });
    context.open.push(context.engine.open('提单.pdf', pages));
    await context.session.attach();
    await flush();
    const editor = context.session.documentEditor('engine-1')!;
    return { ...context, editor };
  }

  it('读一行：编号换成界面的编号，包围盒换算成页面坐标，区间照引擎给的', async () => {
    const { engine, editor } = await withLine();
    const line = await editor.readTextLine!('p0-2');
    expect(engine.transport.sent(METHOD.TEXT_LINE)).toEqual([{ docId: 1, id: 2 }]);
    expect(line).toEqual({
      ids: ['p0-2', 'p0-14'],
      text: 'BL NO. 0042 提单号',
      // 用户空间 [20,400,160,420]，页高 440：页面坐标里 y 翻过来
      bounds: { x: 20, y: 20, width: 140, height: 20 },
      segments: [
        { id: 'p0-2', start: 0, end: 11 },
        { id: 'p0-14', start: 12, end: 15 },
      ],
    });
    // 点中文也读到同一行
    await expect(editor.readTextLine!('p0-14')).resolves.toMatchObject({ ids: ['p0-2', 'p0-14'] });
  });

  it('点的对象自己不能改：带原因，范围只有它；不是文字对象时拒绝', async () => {
    const { engine, editor } = await withLine();
    engine.page(1, 20).objects[1]!.text = {
      content: 'BL NO. 0042',
      font: 'T3Font',
      size: 10,
      reason: '这段文字用的是 Type 3 字体',
    };
    await expect(editor.readTextLine!('p0-2')).resolves.toMatchObject({
      ids: ['p0-2'],
      blocked: '这段文字用的是 Type 3 字体',
    });
    await expect(editor.readTextLine!('p0-3')).rejects.toMatchObject({
      code: ERROR_CODE.E_INVALID_ARGUMENT,
    });
  });

  it('整行改字：发 scope 为 line，做完选中这一行里留下的全部对象', async () => {
    const { engine, editor, store, snapshot } = await withLine();
    editor.setText('p0-2', 'BL NO. 0043 提单号', { scope: 'line' });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT)).toEqual([
      { docId: 1, baseVersion: 0, id: 2, text: 'BL NO. 0043 提单号', scope: 'line' },
    ]);
    expect(snapshot()).toMatchObject({ version: 1, dirty: true });
    expect(store.getState().documents['engine-1']!.selection).toEqual(['p0-2', 'p0-14']);
    expect(store.getState().statusMessage).toBeNull();
  });

  it('整行改字：这一页的对象列表还在重新取时，选区等新列表回来和它一起换，不先选在旧位置上', async () => {
    const { engine, editor, store } = await withLine();
    const release = engine.transport.hold(METHOD.OBJ_LIST);
    editor.setText('p0-2', 'BL NO. 0043 提单号', { scope: 'line' });
    await flush();
    // 命令做完了（版本号变了），新列表还没回来：选区还是原来的
    expect(store.getState().documents['engine-1']!.snapshot.version).toBe(1);
    expect(store.getState().documents['engine-1']!.selection).toEqual([]);
    release();
    await flush();
    expect(store.getState().documents['engine-1']!.selection).toEqual(['p0-2', 'p0-14']);
  });

  it('整行改字删掉了一个对象：选中的只有留下的', async () => {
    const { editor, store } = await withLine();
    editor.setText('p0-2', 'BL NO. 0042', { scope: 'line' });
    await flush();
    expect(store.getState().documents['engine-1']!.selection).toEqual(['p0-2']);
    const texts = store
      .getState()
      .documents['engine-1']!.snapshot.pages[0]!.objects.filter((o) => o.type === 'text');
    expect(texts.map((o) => o.id)).toEqual(['p0-2']);
  });

  it('整行改字换了字体：状态栏说是哪几个字；撤销一步回到改之前', async () => {
    const { editor, store } = await withLine();
    editor.setText('p0-2', 'BL NO. 0042 提单号柒', { scope: 'line' });
    await flush();
    // 引擎只报换了字体的字（新打的“柒”），原来就有的“提单号”不算
    expect(store.getState().statusMessage?.text).toBe(
      format(t.properties.fontSubstitutedOne, { chars: '柒', font: '黑体' }),
    );
    editor.undo();
    await flush();
    expect((await editor.readTextLine!('p0-2'))?.text).toBe('BL NO. 0042 提单号');
  });

  it('属性面板的老办法（不给 scope）：只发 id、text，不选别的对象', async () => {
    const { engine, editor, store } = await withLine();
    store.getState().setSelection('engine-1', ['p0-2']);
    editor.setText('p0-2', 'BL NO. 0043');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT)).toEqual([
      { docId: 1, baseVersion: 0, id: 2, text: 'BL NO. 0043' },
    ]);
    expect(store.getState().documents['engine-1']!.selection).toEqual(['p0-2']);
  });

  it('只能叠加内容的页上整行改字也不发', async () => {
    const { engine, editor } = await withLine();
    engine.transport.emit(EVENT.FIDELITY_RESULT, {
      docId: 1,
      pageId: 20,
      status: 'overlayOnly',
      reason: FAKE_OVERLAY_REASON,
    });
    await flush();
    editor.setText('p0-2', 'X', { scope: 'line' });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT)).toEqual([]);
  });
});

describe('EngineSession：字体和字号（字符面板）', () => {
  it('系统字体：整个会话只问引擎一次，之后（哪份文档问都一样）用缓存；顺序照引擎给的，不再排', async () => {
    const { engine, session, open } = setup();
    open.push(engine.open('提单.pdf', fourPages()), engine.open('发票.pdf', [plainPage(30)]));
    await session.attach();
    await flush();
    const editor = session.documentEditor('engine-1')!;
    const other = session.documentEditor('engine-2')!;

    const first = await editor.listFonts!();
    expect(first.map((font) => font.family)).toEqual(FAKE_FONTS.map((font) => font.family));
    expect(first[0]).toMatchObject({ family: '微软雅黑', cjk: true, embeddable: true });
    expect(first.find((font) => font.family === '华文彩云')).toMatchObject({ embeddable: false });
    expect(await other.listFonts!()).toBe(first);
    await editor.listFonts!();
    expect(engine.transport.sent(METHOD.FONT_SYSTEM)).toEqual([{}]);
  });

  it('问不到系统字体：拒绝，不弹框；没有缓存，下一次再问，问到了就用', async () => {
    const { engine, editor, notices } = await attached();
    engine.fontSystemError = { code: ERROR_CODE.E_UNSUPPORTED, message: '读不到系统字体' };
    await expect(editor.listFonts!()).rejects.toMatchObject({ message: '读不到系统字体' });
    await expect(editor.listFonts!()).rejects.toMatchObject({ code: ERROR_CODE.E_UNSUPPORTED });
    expect(engine.transport.sent(METHOD.FONT_SYSTEM)).toHaveLength(2);

    engine.fontSystemError = null;
    expect((await editor.listFonts!()).length).toBe(FAKE_FONTS.length);
    expect((await editor.listFonts!()).length).toBe(FAKE_FONTS.length);
    expect(engine.transport.sent(METHOD.FONT_SYSTEM)).toHaveLength(3);
    expect(notices).toEqual([]);
  });

  it('改字体：只发给了的项；引擎说改成了什么（字体名、字号）就是什么，再读一次一样；撤销回来', async () => {
    const { engine, editor, snapshot } = await attached();
    const done: unknown[] = [];
    editor.setTextFont!(
      'p0-2',
      { font: { family: 'Arial', bold: true, italic: false } },
      { done: (result) => done.push(result), failed: () => done.push('failed') },
    );
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT_FONT)).toEqual([
      { docId: 1, baseVersion: 0, id: 2, font: { family: 'Arial', bold: true, italic: false } },
    ]);
    expect(done).toEqual([{ font: 'Arial-Bold', size: 10 }]);
    expect(snapshot()).toMatchObject({ version: 1, dirty: true });
    await expect(editor.readText('p0-2')).resolves.toMatchObject({
      font: 'Arial-Bold',
      size: 10,
    });

    editor.undo();
    await flush();
    await expect(editor.readText('p0-2')).resolves.toMatchObject({ font: 'Helvetica', size: 10 });
  });

  it('改字号：只发 size；字体、字号两样一起改是一步', async () => {
    const { engine, editor, snapshot } = await attached();
    editor.setTextFont!('p0-2', { size: 18 });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT_FONT)).toEqual([
      { docId: 1, baseVersion: 0, id: 2, size: 18 },
    ]);
    editor.setTextFont!('p0-2', {
      font: { family: 'Times New Roman', bold: false, italic: true },
      size: 9.5,
    });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT_FONT)[1]).toEqual({
      docId: 1,
      baseVersion: 1,
      id: 2,
      font: { family: 'Times New Roman', bold: false, italic: true },
      size: 9.5,
    });
    expect(snapshot().version).toBe(2);
    await expect(editor.readText('p0-2')).resolves.toMatchObject({
      font: 'TimesNewRoman-Italic',
      size: 9.5,
    });
  });

  it('引擎不收：不许嵌入（4002）、缺字用不了（4003）、文字不能编辑（4001）；有 feedback 时原因交给它，不弹框', async () => {
    const { engine, editor, notices, snapshot } = await attached();
    const failures: string[] = [];
    const feedback = { failed: (message: string) => failures.push(message) };
    const choose = (family: string, bold = false, italic = false) => ({
      font: { family, bold, italic },
    });

    editor.setTextFont!('p0-2', choose('Segoe Script'), feedback);
    await flush();
    expect(failures).toEqual(['“Segoe Script”这款字体的许可不允许嵌入，换一款']);

    // 假字体只有 ASCII，这段文字里有汉字（第 1 页的文字对象换成中文）
    engine.page(1, 20).objects[1]!.text = { content: '提单号', font: 'Helvetica', size: 10 };
    editor.setTextFont!('p0-2', choose('Arial'), feedback);
    await flush();
    expect(failures[1]).toContain('“Arial”里没有“提单号”这几个字');

    editor.setTextFont!('p0-2', choose('Verdana', false, true), feedback);
    await flush();
    expect(failures[2]).toBe('Verdana 没有斜体');

    engine.page(1, 20).objects[1]!.text = {
      content: 'BL NO. 0042',
      font: 'T3Font',
      size: 10,
      reason: '这段文字用的是 Type 3 字体',
    };
    editor.setTextFont!('p0-2', { size: 14 }, feedback);
    await flush();
    expect(failures[3]).toBe('这段文字用的是 Type 3 字体');

    expect(failures).toHaveLength(4);
    expect(notices).toEqual([]);
    expect(snapshot().version).toBe(0);
  });

  it('没给 feedback：不收时照旧弹框说原因', async () => {
    const { editor, notices } = await attached();
    editor.setTextFont!('p0-2', { font: { family: 'Segoe Script', bold: false, italic: false } });
    await flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'error' });
    expect(notices[0]!.message).toContain('Segoe Script');
  });

  it('只能叠加内容的页上原有的文字不发：feedback 收到“这个对象现在改不了”；对象 id 不对也一样', async () => {
    const { engine, editor, notices } = await attached();
    engine.page(1, 20).overlayOnly = true;
    engine.finishBackgroundCheck(1, 20);
    const failures: string[] = [];
    editor.setTextFont!('p0-2', { size: 14 }, { failed: (message) => failures.push(message) });
    editor.setTextFont!('nonsense', { size: 14 }, { failed: (message) => failures.push(message) });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_TEXT_FONT)).toEqual([]);
    expect(failures).toEqual([t.host.cannotEdit, t.host.cannotEdit]);
    expect(notices).toEqual([]);
  });

  it('改文本组件的样式：引擎不收（5001）时原因交给 feedback，不弹框，组件参数不变；收了调 done', async () => {
    const { editor, notices, object } = await attached();
    editor.placeComponent(0, 'text', { x: 30, y: 40 }, { content: 'Hello', size: 20 });
    await flush();
    const id = object('p0-7').id;
    const log: string[] = [];
    const feedback = {
      done: () => log.push('done'),
      failed: (message: string) => log.push(message),
    };

    editor.updateComponent(id, { extra: { font: '不存在的字体' } }, feedback);
    editor.updateComponent(id, { extra: { font: 'Segoe Script' } }, feedback);
    editor.updateComponent(id, { extra: { font: 'Verdana', italic: true } }, feedback);
    await flush();
    expect(log).toEqual([
      '系统里没有“不存在的字体”这款字体',
      '“Segoe Script”这款字体的许可不允许嵌入，换一款',
      'Verdana 没有斜体',
    ]);
    expect(notices).toEqual([]);
    expect(object(id).component?.values).toEqual({ content: 'Hello', size: 20 });

    const good = { extra: { font: 'Arial', bold: true }, color: '#ff0000' };
    editor.updateComponent(id, good, feedback);
    await flush();
    expect(log.at(-1)).toBe('done');
    expect(object(id).component?.values).toEqual({
      content: 'Hello',
      size: 20,
      color: '#ff0000',
      extra: { font: 'Arial', bold: true },
    });
  });

  it('文本组件选的字体里缺字：对象列表里带着 substituted（换成了什么字体、哪些字），换回能写的字体就没有了', async () => {
    const { editor, object } = await attached();
    editor.placeComponent(
      0,
      'text',
      { x: 30, y: 40 },
      { content: '提单 BL', size: 20, extra: { font: 'Arial' } },
    );
    await flush();
    const id = object('p0-7').id;
    expect(object(id).component).toEqual({
      kind: 'text',
      values: { content: '提单 BL', size: 20, extra: { font: 'Arial' } },
      substituted: { font: FAKE_SUBSTITUTE_FAMILY, chars: '提单' },
    });

    editor.updateComponent(id, { extra: { font: '宋体' } });
    await flush();
    expect(object(id).component?.substituted).toBeUndefined();
  });

  it('组件被别的软件改过：对象列表带 modified；comp.update 什么都不改也重新生成，之后没有了', async () => {
    const { engine, session, open, object } = setup();
    open.push(engine.open('提单.pdf', fourPages()));
    engine.page(1, 20).objects.push({
      id: 90,
      kind: 'form',
      bbox: [30, 396, 130, 416],
      comp: { type: 'text', params: { content: '收货人', size: 12 }, modified: true },
    });
    await session.attach();
    await flush();
    expect(object('p0-90').component?.modified).toBe(true);

    session.documentEditor('engine-1')!.updateComponent('p0-90', {});
    await flush();
    expect(object('p0-90').component?.modified).toBeUndefined();
    expect(object('p0-90').component?.values).toEqual({ content: '收货人', size: 12 });
  });

  it('置入文字时引擎不收字体：原因交给 feedback，不弹框，页上没有多出对象', async () => {
    const { editor, objects, notices } = await attached();
    const failures: string[] = [];
    editor.placeComponent(
      0,
      'text',
      { x: 30, y: 40 },
      { content: 'Hello', size: 20, extra: { font: '不存在的字体' } },
      { failed: (message) => failures.push(message) },
    );
    await flush();
    expect(failures).toEqual(['系统里没有“不存在的字体”这款字体']);
    expect(notices).toEqual([]);
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-2', 'p0-3']);
  });

  it('置入文字时这一页还没读完：feedback 收到说明，什么也没发', async () => {
    const { engine, editor, notices } = await attached();
    const failures: string[] = [];
    // 没有这一页（页序号越界）
    editor.placeComponent(
      9,
      'text',
      { x: 30, y: 40 },
      { content: 'Hello', size: 20 },
      { failed: (message) => failures.push(message) },
    );
    await flush();
    expect(failures).toEqual([t.host.pageNotReady]);
    expect(engine.transport.sent(METHOD.COMP_PLACE)).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('没给 feedback 时置入、改组件不收照旧弹框（老行为不变）', async () => {
    const { editor, notices } = await attached();
    editor.placeComponent(
      0,
      'text',
      { x: 30, y: 40 },
      { content: 'Hello', size: 20, extra: { font: '不存在的字体' } },
    );
    await flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.message).toContain('不存在的字体');
  });
});

describe('EngineSession：调整层级', () => {
  it('发 edit.zOrder，新顺序随对象列表回来；已经在最上面时不发 doc.changed，文档不算改过', async () => {
    const { engine, editor, objects, snapshot } = await attached();
    editor.reorder(['p0-2'], 'front');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_Z_ORDER)).toEqual([
      { docId: 1, baseVersion: 0, ids: [2], op: 'front' },
    ]);
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-3', 'p0-2']);
    expect(snapshot().version).toBe(1);

    editor.reorder(['p0-2'], 'front');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_Z_ORDER)).toHaveLength(2);
    expect(snapshot().version).toBe(1);

    editor.undo();
    await flush();
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-2', 'p0-3']);
  });

  it('已经在最上面、最下面时再挪：状态栏说一句；挪得动的不说', async () => {
    const { editor, store } = await attached();
    const message = () => store.getState().statusMessage?.text ?? null;
    const move = async (id: string, op: 'front' | 'forward' | 'back' | 'backward') => {
      store.getState().setStatusMessage(null);
      editor.reorder([id], op);
      await flush();
      return message();
    };
    expect(await move('p0-2', 'forward')).toBeNull();
    expect(await move('p0-2', 'forward')).toBe(t.zOrder.atTop);
    expect(await move('p0-2', 'front')).toBe(t.zOrder.atTop);
    expect(await move('p0-1', 'backward')).toBe(t.zOrder.atBottom);
    expect(await move('p0-1', 'back')).toBe(t.zOrder.atBottom);
    expect(await move('p0-3', 'back')).toBeNull();
    // 图层面板里拖回原处不说话
    store.getState().setStatusMessage(null);
    editor.reorder(['p0-3'], { index: 0 });
    await flush();
    expect(message()).toBeNull();
  });

  it('图层面板里拖动：发 op 为 index 和位置', async () => {
    const { engine, editor, objects } = await attached();
    editor.reorder(['p0-3'], { index: 1 });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_Z_ORDER)).toEqual([
      { docId: 1, baseVersion: 0, ids: [3], op: 'index', index: 1 },
    ]);
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-3', 'p0-2']);
  });

  it('只能叠加内容的页上一个也不发，新加的组件也一样', async () => {
    const { engine, editor } = await attached();
    editor.placeComponent(0, 'code128', { x: 30, y: 40 });
    await flush();
    engine.page(1, 20).overlayOnly = true;
    engine.finishBackgroundCheck(1, 20);
    editor.reorder(['p0-7'], 'back');
    editor.reorder(['p0-2'], 'front');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_Z_ORDER)).toEqual([]);
  });
});

describe('EngineSession：颜色', () => {
  it('读颜色换成 #rrggbb；改填充色发 edit.setStyle（RGB，分量 0–1），引擎改了再读是新的', async () => {
    const { engine, editor } = await attached();
    // 路径另外读得到不透明度（没有描边的没有线宽、线型）
    await expect(editor.readStyle('p0-3')).resolves.toEqual({
      fill: '#cc3333',
      stroke: null,
      opacity: 1,
      blendMode: 'normal',
    });
    expect(engine.transport.sent(METHOD.OBJ_GET)).toEqual([
      { docId: 1, ids: [3], detail: 'style' },
    ]);
    editor.setFill(['p0-3'], '#1a6fd0');
    await flush();
    const [sent] = engine.transport.sent(METHOD.EDIT_SET_STYLE) as {
      fill: { components: number[] };
    }[];
    expect(sent).toMatchObject({ docId: 1, baseVersion: 0, ids: [3] });
    expect(sent!.fill.components.map((c) => Math.round(c * 255))).toEqual([0x1a, 0x6f, 0xd0]);
    await expect(editor.readStyle('p0-3')).resolves.toEqual({
      fill: '#1a6fd0',
      stroke: null,
      opacity: 1,
      blendMode: 'normal',
    });

    // 写得不对的、只能叠加内容的页上原有的对象，都不发
    editor.setFill(['p0-3'], 'red');
    engine.transport.emit(EVENT.FIDELITY_RESULT, {
      docId: 1,
      pageId: 20,
      status: 'overlayOnly',
      reason: FAKE_OVERLAY_REASON,
    });
    editor.setFill(['p0-3'], '#000000');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_STYLE)).toHaveLength(1);
  });
});

describe('EngineSession：混合模式', () => {
  const version = (store: ReturnType<typeof createEditorStore>) =>
    store.getState().documents['engine-1']!.snapshot.version;

  it('发 edit.setStyle，一步撤销；本来就是这个值时不算一步', async () => {
    const { engine, editor, store } = await attached();
    editor.setBlendMode!(['p0-3', 'p0-2'], 'multiply');
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_STYLE)).toEqual([
      { docId: 1, baseVersion: 0, ids: [3, 2], blendMode: 'multiply' },
    ]);
    const modes = async () =>
      (await editor.readStyles!(['p0-2', 'p0-3'])).map((style) => style.blendMode);
    await expect(modes()).resolves.toEqual(['multiply', 'multiply']);

    editor.setBlendMode!(['p0-3'], 'multiply');
    await flush();
    expect(version(store)).toBe(1);

    await engine.transport.request(METHOD.HISTORY_UNDO, { docId: 1 });
    await flush();
    await expect(modes()).resolves.toEqual(['normal', 'normal']);
  });
});

describe('EngineSession：PDF 图层', () => {
  it('对象在可选内容组里时带上图层名', async () => {
    const { engine, session, open, object } = setup();
    open.push(
      engine.open('图层.pdf', [
        plainPage(40, [
          { id: 7, kind: 'path', bbox: [0, 0, 10, 10], layer: '标注' },
          { id: 8, kind: 'path', bbox: [0, 0, 10, 10] },
        ]),
      ]),
    );
    await session.attach();
    await flush();
    expect(object('p0-7').layer).toBe('标注');
    expect('layer' in object('p0-8')).toBe(false);
  });
});

describe('EngineSession：历史记录（方案 4.2）', () => {
  const history = (store: ReturnType<typeof createEditorStore>) => {
    const doc = store.getState().documents['engine-1']!;
    return { entries: doc.history, at: doc.historyAt };
  };

  it('文档每变一次，历史记录跟着引擎的撤销栈换；撤销了的几步还在，位置往回走', async () => {
    const { editor, store } = await attached();
    expect(history(store)).toEqual({ entries: [t.history.opened], at: undefined });
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(5, 0) }]);
    editor.deleteObjects(['p0-3']);
    await flush();
    expect(history(store)).toEqual({
      entries: [t.history.opened, '移动 1 个对象', '删除 1 个对象'],
      at: 2,
    });
    editor.undo();
    await flush();
    expect(history(store).at).toBe(1);
  });

  it('点历史记录的一条：一次跳过去，对象回到那时的样子；跳回打开时，再跳到最后', async () => {
    const { engine, editor, store, objects } = await attached();
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(5, 0) }]);
    editor.deleteObjects(['p0-3']);
    await flush();
    editor.jumpHistory(0);
    await flush();
    expect(engine.transport.sent(METHOD.HISTORY_JUMP)).toEqual([{ docId: 1, index: 0 }]);
    expect(objects(0).map((o) => [o.id, o.bbox.x])).toEqual([
      ['p0-1', 0],
      ['p0-2', 20],
      ['p0-3', 50],
    ]);
    expect(history(store).at).toBe(0);
    expect(store.getState().documents['engine-1']!.snapshot.version).toBe(4);

    editor.jumpHistory(2);
    await flush();
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-2']);
    expect(history(store).at).toBe(2);
  });

  it('引擎重启后历史记录只剩打开时：新引擎的撤销栈是空的；隐藏、锁定的记录也清掉（编号换了）', async () => {
    const { engine, editor, store } = await attached();
    editor.deleteObjects(['p0-3']);
    await flush();
    store.getState().setHidden('engine-1', ['p0-2'], true);
    store.getState().setLocked('engine-1', ['p0-1'], true);
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const restored = engine.restart([{ name: '提单.pdf', pages: fourPages() }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    expect(history(store)).toEqual({ entries: [t.history.opened], at: 0 });
    const doc = store.getState().documents['engine-1']!;
    expect([doc.hidden, doc.locked]).toEqual([undefined, undefined]);
  });
});

describe('EngineSession：自动备份（方案 9.3）', () => {
  it('引擎重启后从自动备份打开：标成没保存，提示说修改从备份里恢复了', async () => {
    const { engine, editor, notices, snapshot } = await attached();
    editor.deleteObjects(['p0-3']);
    await flush();
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const restored = engine.restart([{ name: '提单.pdf', pages: fourPages(), unsaved: true }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    expect(snapshot()).toMatchObject({ dirty: true, name: '提单.pdf' });
    expect(notices).toEqual([{ kind: 'info', message: t.host.engineRestoredFromBackup }]);
  });
});

describe('EngineSession：页面缩略图', () => {
  it('向引擎要 PNG，给 data URL；页不存在、不是引擎打开的文档给 null', async () => {
    const { engine, session } = await attached();
    expect(await session.pageThumbnail('engine-1', 2, 96, 128.4)).toBe(
      `data:image/png;base64,${FAKE_THUMBNAIL}`,
    );
    expect(engine.transport.sent(METHOD.RENDER_THUMBNAIL)).toEqual([
      // 假引擎第 3 页的 pageId 是 22
      { docId: 1, pageId: 22, width: 96, height: 128 },
    ]);
    expect(await session.pageThumbnail('engine-1', 99, 96, 128)).toBeNull();
    expect(await session.pageThumbnail('nope', 0, 96, 128)).toBeNull();
  });
});

describe('EngineSession：页面上一块的图像', () => {
  /** 四页，可见区域都是 [10, 20, 310, 220]（300×200，不在原点），分别转 0、90、180、270°。 */
  function rotatedPages(): FakePage[] {
    return [0, 90, 180, 270].map((rotate, i): FakePage => ({
      pageId: 40 + i,
      width: rotate % 180 === 0 ? 300 : 200,
      height: rotate % 180 === 0 ? 200 : 300,
      rotate,
      cropBox: [10, 20, 310, 220],
      objects: [],
    }));
  }

  async function attachedRotated() {
    const context = setup();
    context.open.push(context.engine.open('旋转.pdf', rotatedPages()));
    await context.session.attach();
    await flush();
    return context;
  }

  /** 从 PNG 的 IHDR 读出宽高。 */
  function pngSize(dataUrl: string): [number, number] {
    const prefix = 'data:image/png;base64,';
    expect(dataUrl.startsWith(prefix)).toBe(true);
    const bytes = Uint8Array.from(atob(dataUrl.slice(prefix.length)), (c) => c.charCodeAt(0));
    expect([...bytes.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
    const view = new DataView(bytes.buffer);
    return [view.getUint32(16), view.getUint32(20)];
  }

  // 页面坐标里的 (30, 40) 起、100×50 的一块，在各个旋转下对应的用户空间的框（和 pageSpace.ts 里的换算表对照）：
  // 0：(x − l, t − y)；90：(y − b, x − l)；180：(r − x, y − b)；270：(t − y, r − x)，l、b、r、t = 10、20、310、220
  const ASKED = { x: 30, y: 40, width: 100, height: 50 };
  const USER_RECTS: readonly (readonly [number, number, number, number])[] = [
    [40, 130, 140, 180],
    [50, 50, 100, 150],
    [180, 60, 280, 110],
    [220, 90, 270, 190],
  ];

  for (const [index, rotate] of [0, 90, 180, 270].entries()) {
    it(`页面转 ${rotate}°：页面坐标的框换成用户空间的框发给引擎，图是显示方向的`, async () => {
      const { engine, session, snapshot } = await attachedRotated();
      const image = await session.renderRegion('engine-1', index, ASKED, 144);
      expect(engine.transport.sent(METHOD.RENDER_REGION)).toEqual([
        { docId: 1, pageId: 40 + index, rect: USER_RECTS[index], dpi: 144 },
      ]);
      // 宽 100 pt、高 50 pt（显示方向），144 dpi：200×100
      expect([image.width, image.height]).toEqual([200, 100]);
      expect(pngSize(image.dataUrl)).toEqual([200, 100]);
      // 只读：版本号不变，文档没有被改过
      expect(snapshot()).toMatchObject({ version: 0, dirty: false });
      expect(engine.version(1)).toBe(0);
    });
  }

  it('伸出页面的部分由引擎裁掉，图的大小是裁过之后的', async () => {
    const { engine, session } = await attachedRotated();
    // 页面坐标 x −50…50、y −30…70；转 0° 时只有 x 0…50、y 0…70 在页面上
    const image = await session.renderRegion(
      'engine-1',
      0,
      { x: -50, y: -30, width: 100, height: 100 },
      144,
    );
    expect(engine.transport.sent(METHOD.RENDER_REGION)).toEqual([
      { docId: 1, pageId: 40, rect: [-40, 150, 60, 250], dpi: 144 },
    ]);
    expect([image.width, image.height]).toEqual([100, 140]);
    // 转 90° 时用户空间里只剩 x 10…80、y 20…70；图还是显示方向：宽是用户空间的高 50 pt，高是用户空间的宽 70 pt
    const turned = await session.renderRegion(
      'engine-1',
      1,
      { x: -50, y: -30, width: 100, height: 100 },
      144,
    );
    expect([turned.width, turned.height]).toEqual([100, 140]);
  });

  it('还没取过显示矩阵的页，先向引擎要', async () => {
    const { engine, session } = await attachedRotated();
    const asked = { docId: 1, pageIds: [43] };
    expect(engine.transport.sent(METHOD.DOC_SNAPSHOT)).not.toContainEqual(asked);
    const image = await session.renderRegion('engine-1', 3, ASKED, 72);
    expect(engine.transport.sent(METHOD.DOC_SNAPSHOT)).toContainEqual(asked);
    expect(engine.transport.sent(METHOD.RENDER_REGION)).toEqual([
      { docId: 1, pageId: 43, rect: USER_RECTS[3], dpi: 72 },
    ]);
    expect([image.width, image.height]).toEqual([100, 50]);
  });

  it('引擎拒绝时原样抛出，message 是给用户看的话', async () => {
    const { session } = await attachedRotated();
    const rejects = (rect: typeof ASKED, dpi: number) =>
      session.renderRegion('engine-1', 0, rect, dpi);
    const bad = { code: ERROR_CODE.E_INVALID_ARGUMENT };
    // 分辨率不在 36–1200
    await expect(rejects(ASKED, 20)).rejects.toMatchObject({
      ...bad,
      message: '分辨率要在 36–1200 dpi 之间',
    });
    await expect(rejects(ASKED, 1201)).rejects.toMatchObject(bad);
    await expect(rejects(ASKED, Number.NaN)).rejects.toMatchObject(bad);
    // 分辨率是整数：真引擎解析参数时就拒绝小数，假引擎照做，免得界面发了小数测试却看不出来
    await expect(rejects(ASKED, 171.021)).rejects.toMatchObject(bad);
    // 太小：不到 1 pt；完全在页面外面
    await expect(rejects({ ...ASKED, width: 0.5 }, 144)).rejects.toMatchObject(bad);
    await expect(rejects({ ...ASKED, height: 0 }, 144)).rejects.toMatchObject(bad);
    await expect(rejects({ x: 400, y: 40, width: 50, height: 50 }, 144)).rejects.toMatchObject(bad);
    // NaN、无穷
    await expect(rejects({ ...ASKED, x: Number.NaN }, 144)).rejects.toMatchObject(bad);
    await expect(rejects({ ...ASKED, width: Number.POSITIVE_INFINITY }, 144)).rejects.toMatchObject(
      bad,
    );
    // 整页 1200 dpi：5000×3334 超过 1600 万像素
    await expect(rejects({ x: 0, y: 0, width: 300, height: 200 }, 1200)).rejects.toMatchObject({
      ...bad,
      message: '这一块太大了，请调低分辨率',
    });
    // 同一块调低分辨率就行
    await expect(rejects({ x: 0, y: 0, width: 300, height: 200 }, 600)).resolves.toMatchObject({
      width: 2500,
      height: 1667,
    });
  });

  it('文档不是引擎打开的、页不存在时拒绝，原因能直接给用户看', async () => {
    const { session } = await attachedRotated();
    await expect(session.renderRegion('nope', 0, ASKED, 144)).rejects.toThrow(
      t.host.pageUnavailable,
    );
    await expect(session.renderRegion('engine-1', 99, ASKED, 144)).rejects.toThrow(
      t.host.pageUnavailable,
    );
    await expect(session.renderRegion('engine-1', -1, ASKED, 144)).rejects.toThrow(
      t.host.pageUnavailable,
    );
  });
});

describe('EngineSession：裁剪页面', () => {
  it('画布上画的框按这一页的显示矩阵换成用户空间；页面尺寸、对象跟着变；撤销回来', async () => {
    const { engine, editor, session, snapshot, object } = await attached();
    editor.cropPage!(0, { x: 10, y: 20, width: 200, height: 300 });
    await session.waitForEdits('engine-1');
    await flush();
    expect(engine.transport.sent(METHOD.PAGE_SET_CROP_BOX)).toEqual([
      { docId: 1, baseVersion: 0, pageIds: [20], rect: [10, 120, 210, 420] },
    ]);
    expect(snapshot().pages[0]).toMatchObject({ width: 200, height: 300 });
    expect(snapshot()).toMatchObject({ version: 1, dirty: true });
    // 用户空间 [20, 400, 120, 420] 的字：现在从可见区域的左上角 (10, 420) 量起
    expect(object('p0-2').bbox).toEqual({ x: 10, y: 0, width: 100, height: 20 });

    editor.undo();
    await flush();
    expect(snapshot().pages[0]).toMatchObject({ width: 300, height: 440 });
    expect(object('p0-2').bbox).toEqual({ x: 20, y: 20, width: 100, height: 20 });
  });

  it('转过 90° 的页：页面坐标里的框按旋转换回去', async () => {
    const { engine, editor, session, snapshot } = await attached();
    editor.cropPage!(1, { x: 30, y: 40, width: 100, height: 50 });
    await session.waitForEdits('engine-1');
    await flush();
    // 转 90° 时页面坐标的 (x, y) 是用户空间的 (y, x)
    expect(engine.transport.sent(METHOD.PAGE_SET_CROP_BOX)).toEqual([
      { docId: 1, baseVersion: 0, pageIds: [21], rect: [40, 30, 90, 130] },
    ]);
    expect(snapshot().pages[1]).toMatchObject({ width: 100, height: 50 });
  });

  it('取消裁剪：可见区域回到整页；都没裁过时什么也不变', async () => {
    const { editor, session, snapshot } = await attached();
    editor.cropPage!(0, { x: 10, y: 20, width: 200, height: 300 });
    await session.waitForEdits('engine-1');
    expect(await session.resetCropBox('engine-1', [0, 2])).toBe(true);
    expect(snapshot().pages[0]).toMatchObject({ width: 300, height: 440 });
    expect(snapshot().version).toBe(2);
    expect(await session.resetCropBox('engine-1', [0])).toBe(false);
    expect(await session.resetCropBox('engine-1', [99])).toBe(false);
    expect(snapshot().version).toBe(2);
  });

  it('取消过裁剪、本来就没裁过的页记成没有裁剪；页面以后再变就重新认', async () => {
    const { editor, session, snapshot, store } = await attached();
    const uncropped = () => snapshot().pages.map((page) => page.uncropped === true);
    // 打开时不知道
    expect(uncropped()).toEqual([false, false, false, false]);
    // 本来没裁过：引擎什么也不做，记下来、状态栏说一声
    expect(await session.resetCropBox('engine-1', [2])).toBe(false);
    expect(uncropped()).toEqual([false, false, true, false]);
    expect(store.getState().statusMessage?.text).toBe(t.host.notCropped);

    editor.cropPage!(0, { x: 10, y: 20, width: 200, height: 300 });
    await session.waitForEdits('engine-1');
    await flush();
    expect(uncropped()).toEqual([false, false, true, false]);
    expect(await session.resetCropBox('engine-1', [0])).toBe(true);
    expect(uncropped()).toEqual([true, false, true, false]);

    // 撤销取消裁剪：第 1 页又裁上了，不能再记成没裁
    editor.undo();
    await flush();
    expect(uncropped()).toEqual([false, false, true, false]);
    // 裁第 3 页
    editor.cropPage!(2, { x: 0, y: 0, width: 100, height: 100 });
    await session.waitForEdits('engine-1');
    await flush();
    expect(uncropped()).toEqual([false, false, false, false]);
  });
});

describe('EngineSession：旋转页面', () => {
  it('转 90°：页面宽高对调，对象按新的旋转重新换算；撤销转回来；转整圈不发命令', async () => {
    const { engine, editor, session, snapshot, objects, object } = await attached();
    const before = snapshot().pages[0]!.revision;
    await session.rotatePages('engine-1', [0, 0], 90);
    await flush();
    expect(engine.transport.sent(METHOD.PAGE_ROTATE)).toEqual([
      { docId: 1, baseVersion: 0, pageIds: [20], angle: 90 },
    ]);
    expect(snapshot().pages.map((p) => [p.width, p.height])).toEqual([
      [440, 300],
      [200, 300],
      [300, 440],
      [300, 440],
    ]);
    expect(snapshot().pages[0]!.revision).not.toBe(before);
    expect(snapshot()).toMatchObject({ version: 1, dirty: true });
    // 顺时针转 90°：用户空间的 (x, y) 显示在 (y, x)
    expect(object('p0-2').bbox).toEqual({ x: 400, y: 20, width: 20, height: 100 });
    expect(objects(0)).toHaveLength(3);

    editor.undo();
    await flush();
    expect(snapshot().pages[0]).toMatchObject({ width: 300, height: 440 });
    expect(object('p0-2').bbox).toEqual({ x: 20, y: 20, width: 100, height: 20 });

    await session.rotatePages('engine-1', [1], 360);
    await session.rotatePages('engine-1', [99], 90);
    await session.rotatePages('nope', [0], 90);
    expect(engine.transport.sent(METHOD.PAGE_ROTATE)).toHaveLength(1);
  });

  it('引擎拒绝时按修改失败提示', async () => {
    const { engine, session, notices, snapshot } = await attached();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.PAGE_ROTATE) throw { code: -32602, message: '页面不存在' };
      return handle(method, params);
    };
    await session.rotatePages('engine-1', [1], -90);
    await flush();
    expect(notices).toEqual([
      { kind: 'error', message: format(t.host.editFailed, { reason: '页面不存在' }) },
    ]);
    expect(snapshot().pages[1]).toMatchObject({ width: 200, height: 300 });
  });
});

describe('EngineSession：删除页面', () => {
  for (const eventFirst of [true, false]) {
    it(`删掉第 1 页：页面列表照引擎的排，对象 id、选中、识别结果跟着换页序号；撤销放回来（${
      eventFirst ? '事件先到' : '应答先到'
    }）`, async () => {
      const { engine, editor, session, store, snapshot, objects } = await attached();
      engine.eventFirst = eventFirst;
      store.getState().setSelection('engine-1', ['p1-4']);
      store
        .getState()
        .setOcrPage('engine-1', 2, { status: 'failed', language: 'mixed', message: 'x' });
      const revision = snapshot().pages[1]!.revision;

      let done = false;
      const deleting = session.deletePages('engine-1', [0]).then(() => {
        done = true;
      });
      expect(done).toBe(false);
      await deleting;
      // Promise 完成时页面列表已经换好了
      expect(snapshot().pages.map((p) => [p.index, p.width, p.height])).toEqual([
        [0, 200, 300],
        [1, 300, 440],
        [2, 300, 440],
      ]);
      expect(engine.transport.sent(METHOD.PAGE_DELETE)).toEqual([
        { docId: 1, baseVersion: 0, pageIds: [20] },
      ]);
      expect(objects(0).map((o) => o.id)).toEqual(['p0-4']);
      expect(snapshot().pages[0]!.revision).not.toBe(revision);
      const state = store.getState().documents['engine-1']!;
      expect(state.selection).toEqual(['p0-4']);
      expect(Object.keys(state.ocr ?? {})).toEqual(['1']);
      expect(snapshot()).toMatchObject({ version: 1, dirty: true });

      // 挪了位置的页照样能改：命令里用的是引擎的对象编号
      editor.transformObjects([{ page: 0, ids: ['p0-4'], matrix: translationMatrix(5, 0) }]);
      await flush();
      expect(engine.version(1)).toBe(2);

      editor.undo();
      editor.undo();
      await flush();
      expect(snapshot().pages).toHaveLength(4);
      expect(store.getState().documents['engine-1']!.selection).toEqual(['p1-4']);
      await flush();
      expect(objects(0).length).toBeGreaterThan(0);
    });
  }

  it('撤销删页以后页面面板里选中找回来的那几页，不是顺延下来的那一页', async () => {
    const { editor, session, store, snapshot } = await attached();
    const chosen = () => store.getState().documents['engine-1']!.pageSelection;
    await session.deletePages('engine-1', [0]);
    // 删完选中顶上那个位置的页（`pageActions.deletePages` 做的）
    store.getState().setPageSelection('engine-1', [0]);
    editor.undo();
    await flush();
    expect(snapshot().pages).toHaveLength(4);
    expect(chosen()).toEqual([0]);
    await session.deletePages('engine-1', [1, 2]);
    store.getState().setPageSelection('engine-1', [1]);
    editor.undo();
    await flush();
    expect(chosen()).toEqual([1, 2]);
  });

  it('挪页：发 page.move，等新的页面列表到了才完成；位置没变得到 false', async () => {
    const { engine, session, snapshot } = await attached();
    const widths = () => snapshot().pages.map((p) => p.width);
    expect(widths()).toEqual([300, 200, 300, 300]);
    expect(await session.movePages('engine-1', [1], 3)).toBe(true);
    expect(engine.transport.sent(METHOD.PAGE_MOVE)).toEqual([
      { docId: 1, baseVersion: 0, pageIds: [21], to: 3 },
    ]);
    expect(widths()).toEqual([300, 300, 300, 200]);
    expect(snapshot().pages.map((p) => p.index)).toEqual([0, 1, 2, 3]);
    expect(await session.movePages('engine-1', [3], 3)).toBe(false);
    expect(await session.movePages('engine-1', [0], 4)).toBe(false);
    expect(engine.transport.sent(METHOD.PAGE_MOVE)).toHaveLength(2);
  });

  it('插入空白页：发 page.insert，新页在页面列表里出现了才完成；撤销拿掉', async () => {
    const { engine, session, snapshot, editor } = await attached();
    expect(await session.insertBlankPage('engine-1', 1, 400, 300)).toBe(true);
    expect(engine.transport.sent(METHOD.PAGE_INSERT)).toEqual([
      { docId: 1, baseVersion: 0, at: 1, source: { blank: { width: 400, height: 300 } } },
    ]);
    expect(snapshot().pages.map((p) => [p.index, p.width, p.height, p.objects.length])).toEqual([
      [0, 300, 440, expect.any(Number)],
      [1, 400, 300, 0],
      [2, 200, 300, expect.any(Number)],
      [3, 300, 440, expect.any(Number)],
      [4, 300, 440, expect.any(Number)],
    ]);
    expect(await session.insertBlankPage('engine-1', 9, 400, 300)).toBe(false);
    editor.undo();
    await flush();
    expect(snapshot().pages.map((p) => p.width)).toEqual([300, 200, 300, 300]);
  });

  it('从文件插入：主进程弹对话框、让引擎插入，新页在页面列表里出现了才完成；取消什么也不做', async () => {
    const picks: number[][] = [];
    let cancel = false;
    const { engine, session, snapshot } = await attached({
      // 像主进程一样：用户选了文件就发 page.insert（模拟引擎不读文件，用空白页代替）
      insertPagesFromFile: async (docId, baseVersion, at) => {
        picks.push([docId, baseVersion, at]);
        if (cancel) return null;
        const params: PageInsertParams = {
          docId,
          baseVersion,
          at,
          source: { blank: { width: 100, height: 100 } },
        };
        return engine.transport.request<EditResult>(METHOD.PAGE_INSERT, params);
      },
    });
    expect(await session.insertPagesFromFile!('engine-1', 4)).toBe(true);
    expect(picks).toEqual([[1, 0, 4]]);
    expect(snapshot().pages.map((p) => p.width)).toEqual([300, 200, 300, 300, 100]);
    cancel = true;
    expect(await session.insertPagesFromFile!('engine-1', 0)).toBe(false);
    expect(picks.at(-1)).toEqual([1, 1, 0]);
    expect(snapshot().pages).toHaveLength(5);
  });

  it('提取：等前面的修改做完，把页面编号按给的先后交给主进程；存好了状态栏说一声，失败弹提示', async () => {
    const saved: unknown[][] = [];
    let fail = false;
    const { session, store, notices } = await attached({
      extractPages: async (docId, pageIds) => {
        saved.push([docId, pageIds]);
        if (fail) throw { code: ERROR_CODE.E_WRITE_FAILED, message: '磁盘满了' };
        return { path: 'C:\\out\\提单-提取.pdf', title: '提单-提取.pdf', bytes: 100 };
      },
    });
    expect(await session.extractPages!('engine-1', [3, 1])).toBe(true);
    expect(saved).toEqual([[1, [23, 21]]]);
    expect(store.getState().statusMessage?.text).toBe(
      format(t.host.extracted, { n: 2, name: '提单-提取.pdf' }),
    );
    fail = true;
    expect(await session.extractPages!('engine-1', [0])).toBe(false);
    expect(notices.at(-1)?.message).toBe(format(t.host.extractFailed, { reason: '磁盘满了' }));
  });

  it('插入、提取时选文件的工夫里引擎重启过：说一声没有做成，不是什么反应也没有', async () => {
    const restarted = () =>
      Promise.reject({ code: ERROR_CODE.E_ENGINE_RESTARTED, message: '处理过程中引擎重启' });
    const { engine, session, notices } = await attached({
      insertPagesFromFile: restarted,
      extractPages: restarted,
    });
    expect(await session.insertPagesFromFile!('engine-1', 4)).toBe(false);
    expect(await session.extractPages!('engine-1', [0])).toBe(false);
    const said = [t.host.insertRestarted, t.host.extractRestarted];
    expect(notices.map((notice) => notice.message)).toEqual(said);
    // 正在重启时点的（还没弹对话框）也说
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    expect(await session.insertPagesFromFile!('engine-1', 4)).toBe(false);
    expect(await session.extractPages!('engine-1', [0])).toBe(false);
    expect(notices.map((notice) => notice.message)).toEqual([...said, ...said]);
  });

  it('doc.changed 没带页面列表时自己问一遍', async () => {
    const { engine, session, snapshot } = await attached();
    const whole = () =>
      engine.transport.sent(METHOD.DOC_SNAPSHOT).filter((p) => !('pageIds' in (p as object)))
        .length;
    const before = whole();
    const emit = engine.transport.emit.bind(engine.transport);
    engine.transport.emit = (method, params) =>
      emit(
        method,
        method === EVENT.DOC_CHANGED ? { ...(params as DocChanged), pages: undefined } : params,
      );
    await session.deletePages('engine-1', [1]);
    expect(snapshot().pages.map((p) => [p.width, p.height])).toEqual([
      [300, 440],
      [300, 440],
      [300, 440],
    ]);
    expect(whole()).toBe(before + 1);
  });

  it('不能删掉全部页面：一条命令也不发', async () => {
    const { engine, session } = await attached();
    await session.deletePages('engine-1', [0, 1, 2, 3]);
    await session.deletePages('engine-1', [99]);
    await session.deletePages('nope', [0]);
    expect(engine.transport.sent(METHOD.PAGE_DELETE)).toEqual([]);
  });
});

describe('EngineSession：保存', () => {
  it('等在途的修改有了结果再存，存回原文件是增量保存；存完去掉“已修改”标记，状态栏写“已保存”', async () => {
    const { engine, editor, session, store, snapshot } = await attached();
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    expect(await session.saveDocument('engine-1', false)).toBe(true);
    await flush();
    expect(engine.transport.sent(METHOD.DOC_SAVE)).toEqual([{ docId: 1, mode: 'incremental' }]);
    // 存的时候那条修改已经做完了：存的是第 1 版
    expect(engine.version(1)).toBe(1);
    expect(snapshot()).toMatchObject({ dirty: false, version: 1, name: '提单.pdf' });
    expect(store.getState().statusMessage?.text).toBe(format(t.host.saved, { name: '提单.pdf' }));

    // 存的那一版比界面知道的旧（存完又改过）：仍然算没保存
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    await flush();
    engine.transport.emit(EVENT.DOC_SAVED, {
      docId: 1,
      path: 'C:\\docs\\提单.pdf',
      title: '提单.pdf',
      mode: 'full',
      version: 1,
    });
    expect(snapshot().dirty).toBe(true);
  });

  it('另存为：对话框是主进程的，取消什么也不做；存好之后标签页换成新文件名', async () => {
    const answer: { path: string | null } = { path: null };
    const saveDocumentAs = vi.fn((docId: number) =>
      Promise.resolve(
        answer.path === null ? null : context.engine.save({ docId, path: answer.path }),
      ),
    );
    const context = await attached({ saveDocumentAs });
    const { session, snapshot, store, notices } = context;
    expect(await session.saveDocument('engine-1', true)).toBe(false);
    expect(saveDocumentAs).toHaveBeenCalledWith(1, expect.any(Function));
    expect(snapshot().name).toBe('提单.pdf');
    expect(store.getState().statusMessage).toBeNull();

    answer.path = 'C:\\docs\\提单-改.pdf';
    expect(await session.saveDocument('engine-1', true)).toBe(true);
    await flush();
    expect(snapshot()).toMatchObject({ name: '提单-改.pdf', dirty: false });
    expect(store.getState().statusMessage?.text).toBe(
      format(t.host.saved, { name: '提单-改.pdf' }),
    );
    expect(notices).toEqual([]);
  });

  it('存不进去：弹提示说原因；已签名的文档说明为什么不能存', async () => {
    const { engine, editor, session, snapshot, notices } = await attached();
    editor.deleteObjects(['p0-3']);
    await flush();
    engine.saveError = {
      code: ERROR_CODE.E_WRITE_FAILED,
      message: '文件正被其他程序占用。请关闭该程序后重试，或另存为新文件',
    };
    expect(await session.saveDocument('engine-1', false)).toBe(false);
    expect(notices).toEqual([
      {
        kind: 'error',
        message: format(t.host.saveFailed, {
          name: '提单.pdf',
          reason: '文件正被其他程序占用。请关闭该程序后重试，或另存为新文件',
        }),
      },
    ]);
    expect(snapshot().dirty).toBe(true);

    engine.saveError = { code: ERROR_CODE.E_SIGNED_FULL_SAVE, message: '已签名的文档不能完整重写' };
    await session.saveDocument('engine-1', false);
    expect(notices[1]!.message).toContain(t.host.signedNoSave);
  });
});

describe('EngineSession：无障碍标签和表单域（文档信息里说的）', () => {
  const nudge = { page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) };

  it('带标签的文档：改过以后第一次存成了才接一句标签可能不完整，每次打开只说一次', async () => {
    const context = setup();
    context.open.push({ ...context.engine.open('提单.pdf', fourPages()), tagged: true });
    await context.session.attach();
    await flush();
    const { session, store } = context;
    const editor = session.documentEditor('engine-1')!;
    const status = () => store.getState().statusMessage?.text;
    const saved = format(t.host.saved, { name: '提单.pdf' });
    // 没改过就存：不说
    expect(await session.saveDocument('engine-1', false)).toBe(true);
    expect(status()).toBe(saved);
    editor.transformObjects([nudge]);
    expect(await session.saveDocument('engine-1', false)).toBe(true);
    expect(status()).toBe(format(t.host.savedTagged, { saved }));
    editor.transformObjects([nudge]);
    expect(await session.saveDocument('engine-1', false)).toBe(true);
    expect(status()).toBe(saved);
  });

  it('不带标签的文档改过再存：照旧只说已保存', async () => {
    const { editor, session, store } = await attached();
    editor.transformObjects([nudge]);
    expect(await session.saveDocument('engine-1', false)).toBe(true);
    expect(store.getState().statusMessage?.text).toBe(format(t.host.saved, { name: '提单.pdf' }));
  });

  it('按 PDF/A 做的文档：改过以后第一次存成了才接一句可能不再符合标准，带标签的也只说这一句，每次打开只说一次', async () => {
    const context = setup();
    context.open.push({
      ...context.engine.open('提单.pdf', fourPages()),
      pdfa: 'PDF/A-2u',
      tagged: true,
    });
    await context.session.attach();
    await flush();
    const { session, store } = context;
    const editor = session.documentEditor('engine-1')!;
    const status = () => store.getState().statusMessage?.text;
    const saved = format(t.host.saved, { name: '提单.pdf' });
    expect(await session.saveDocument('engine-1', false)).toBe(true);
    expect(status()).toBe(saved);
    editor.transformObjects([nudge]);
    expect(await session.saveDocument('engine-1', false)).toBe(true);
    expect(status()).toBe(format(t.host.savedPdfa, { saved, level: 'PDF/A-2u' }));
    expect(status()).toBe(
      `${saved}。这份文档是按 PDF/A-2u 存档标准做的，改过以后可能不再符合这个标准`,
    );
    editor.transformObjects([nudge]);
    expect(await session.saveDocument('engine-1', false)).toBe(true);
    expect(status()).toBe(saved);
  });

  it('打开时记下有没有能填的表单域', async () => {
    const context = setup();
    context.open.push(
      { ...context.engine.open('表单.pdf', fourPages()), formFields: true },
      context.engine.open('普通.pdf', fourPages()),
    );
    await context.session.attach();
    await flush();
    const { documents, documentOrder } = context.store.getState();
    expect(documentOrder.map((id) => documents[id]!.formFields === true)).toEqual([true, false]);
  });
});

describe('EngineSession：引擎推送的变化', () => {
  it('没看过的页变了：只换修订号，不去取它的对象', async () => {
    const { engine, snapshot } = await attached();
    const before = snapshot().pages.map((p) => p.revision);
    const listed = engine.transport.sent(METHOD.OBJ_LIST).length;

    engine.transport.emit(EVENT.DOC_CHANGED, {
      docId: 1,
      version: 4,
      changes: [{ pageId: 23, added: [], removed: [9], modified: [] }],
      pagesChanged: false,
    });
    await flush();
    const after = snapshot().pages.map((p) => p.revision);
    expect(after[3]).not.toBe(before[3]);
    expect(after.slice(0, 3)).toEqual(before.slice(0, 3));
    expect(snapshot()).toMatchObject({ version: 4, dirty: true });
    expect(engine.transport.sent(METHOD.OBJ_LIST)).toHaveLength(listed);

    // 别的文档的事件不相干
    const settled = snapshot();
    engine.transport.emit(EVENT.DOC_CHANGED, {
      docId: 9,
      version: 7,
      changes: [],
      pagesChanged: false,
    });
    expect(snapshot()).toBe(settled);
  });

  it('引擎说没了的对象马上去掉，选区也跟着去掉，不等新的对象列表；去掉又加回来的留着', async () => {
    const { engine, store, snapshot } = await attached();
    const ids = () => snapshot().pages[0]!.objects.map((object) => object.id);
    const before = ids();
    expect(before.length).toBeGreaterThan(1);
    const [first, second] = before.map((id) => Number(id.split('-')[1]));
    store.getState().setSelection('engine-1', [before[0]!, before[1]!]);
    const release = engine.transport.hold(METHOD.OBJ_LIST);
    engine.transport.emit(EVENT.DOC_CHANGED, {
      docId: 1,
      version: 1,
      changes: [{ pageId: 20, added: [second!], removed: [first!, second!], modified: [] }],
      pagesChanged: false,
    });
    // 同一下就换好：版本号变了的那一刻，不在了的对象已经不在
    expect(snapshot().version).toBe(1);
    expect(ids()).toEqual(before.slice(1));
    expect(store.getState().documents['engine-1']!.selection).toEqual([before[1]]);
    release();
    await flush();
  });

  it('引擎说了画面变在哪里：记成这一页修订号的变化范围（页面坐标）；下次没说就整页重画', async () => {
    const { engine, snapshot } = await attached();
    const before = snapshot().pages[0]!;
    engine.transport.emit(EVENT.DOC_CHANGED, {
      docId: 1,
      version: 1,
      changes: [{ pageId: 20, added: [], removed: [], modified: [2], area: [30, 396, 130, 416] }],
      pagesChanged: false,
    });
    await flush();
    const after = snapshot().pages[0]!;
    expect(after.revision).not.toBe(before.revision);
    expect(after.damage).toEqual({
      since: before.revision,
      rect: { x: 30, y: 24, width: 100, height: 20 },
    });

    engine.transport.emit(EVENT.DOC_CHANGED, {
      docId: 1,
      version: 2,
      changes: [{ pageId: 20, added: [], removed: [], modified: [2] }],
      pagesChanged: false,
    });
    await flush();
    expect(snapshot().pages[0]!.revision).not.toBe(after.revision);
    expect(snapshot().pages[0]!.damage).toBeUndefined();
  });

  it('引擎重启：按路径对上新的 docId，页面和对象重新取，视图留着；对不上的关掉并告诉用户', async () => {
    const { engine, store, session, open, notices, snapshot, objects } = setup();
    open.push(engine.open('提单.pdf', fourPages()), engine.open('发票.pdf', [plainPage(30)]));
    await session.attach();
    await flush();
    store.getState().activateDocument('engine-1');
    store.getState().setView('engine-1', { zoom: 2, x: 10, y: 20 });
    store.getState().setSelection('engine-1', ['p0-2']);
    const editor = session.documentEditor('engine-1')!;
    editor.deleteObjects(['p0-3']);
    await flush();
    expect(snapshot()).toMatchObject({ version: 1, dirty: true });
    const before = snapshot().pages.map((p) => p.revision);

    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    // 重启期间文档不可用：要瓦片会被当作取消，修改命令也发不出去
    const requests = engine.transport.requests.length;
    await expect(
      session.tileProvider('engine-1')!.renderTile({
        page: 0,
        level: 6,
        pxPerPt: 2,
        tx: 0,
        ty: 0,
        tileSize: 256,
        pixelRect: { x: 0, y: 0, width: 256, height: 256 },
        pageRect: { x: 0, y: 0, width: 128, height: 128 },
        documentVersion: 1,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    await flush();
    expect(engine.transport.requests).toHaveLength(requests);
    expect(notices).toEqual([]);

    // 新引擎只恢复了提单，docId 换了；没保存的修改没有了；路径的大小写和斜杠不一样也要认得
    const [restored] = engine.restart([{ name: '提单.pdf', pages: fourPages() }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: [restored!.docId],
      docs: [{ ...restored!, path: 'c:/DOCS/提单.pdf' }],
    });
    await flush();

    const state = store.getState();
    expect(state.documentOrder).toEqual(['engine-1']);
    expect(state.activeDocumentId).toBe('engine-1');
    expect(state.documents['engine-1']!.view).toEqual({ zoom: 2, x: 10, y: 20 });
    expect(snapshot()).toMatchObject({ version: 0, dirty: false, name: '提单.pdf' });
    // 每一页都要重画；对象是从新引擎重新取的（删掉的那个回来了，重启期间先挪的那一下也不算数）
    const after = snapshot().pages.map((p) => p.revision);
    after.forEach((revision, i) => expect(revision).not.toBe(before[i]));
    expect(objects(0).map((o) => [o.id, o.bbox.x])).toEqual([
      ['p0-1', 0],
      ['p0-2', 20],
      ['p0-3', 50],
    ]);
    // 对象编号是新引擎重新分配的，旧的选区不能留
    expect(state.documents['engine-1']!.selection).toEqual([]);
    expect(notices.map((n) => n.kind)).toEqual(['info', 'error']);
    expect(notices[1]!.message).toContain('发票.pdf');

    // 之后的修改和关闭用的都是新的 docId
    editor.deleteObjects(['p0-2']);
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_DELETE).at(-1)).toEqual({
      docId: restored!.docId,
      baseVersion: 0,
      ids: [2],
    });
    store.getState().closeDocument('engine-1');
    expect(engine.transport.sent(METHOD.DOC_CLOSE)).toEqual([
      { docId: restored!.docId, discard: true },
    ]);
  });

  it('引擎起不来时告诉用户', () => {
    const { engine, notices } = setup();
    engine.transport.emit(EVENT.ENGINE_FAILED, { message: '启动引擎进程失败' });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'error' });
    expect(notices[0]!.message).toContain('启动引擎进程失败');
  });
});

describe('EngineSession：批量生成', () => {
  const report: BatchCheckResult = {
    total: 5,
    start: 1,
    step: 1,
    pages: 1,
    columns: ['序号', 'Code 128'],
    preview: [
      { n: 1, values: ['C/NO. 1/5', 'BOX1'] },
      { n: 5, values: ['C/NO. 5/5', 'BOX5'] },
    ],
    problems: [],
    problemCount: 0,
    placeholders: [],
  };

  it('检查排在修改后面问引擎；开始后状态栏记进度，做完了打开新文档，取消和失败分别告诉用户', async () => {
    const started: number[][] = [];
    const cancelled: number[] = [];
    let nextJob = 7;
    const { engine, store, session, notices } = await attached({
      startBatch: (docId, total, start, step) => {
        started.push([docId, total, start, step]);
        return Promise.resolve(nextJob++);
      },
      cancelJob: (jobId) => {
        cancelled.push(jobId);
        return Promise.resolve();
      },
    });
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) =>
      method === METHOD.BATCH_CHECK ? report : handle(method, params);
    const batch = session.batch!;

    expect(await batch.check('engine-1')).toEqual(report);
    await batch.check('engine-1', { total: 5, start: 1, step: 1 });
    expect(engine.transport.sent(METHOD.BATCH_CHECK)).toEqual([
      { docId: 1 },
      { docId: 1, total: 5, start: 1, step: 1 },
    ]);
    await expect(batch.check('engine-9')).rejects.toThrow(t.batch.unavailable);

    await batch.start('engine-1', { total: 5, start: 1, step: 1 });
    expect(started).toEqual([[1, 5, 1, 1]]);
    expect(store.getState().runningJob).toEqual({
      jobId: 7,
      kind: 'batchSerial',
      done: 0,
      total: 5,
    });
    engine.transport.emit(EVENT.JOB_PROGRESS, { jobId: 7, kind: 'batchSerial', done: 3, total: 5 });
    // 别的任务的进度不管
    engine.transport.emit(EVENT.JOB_PROGRESS, {
      jobId: 99,
      kind: 'batchSerial',
      done: 1,
      total: 2,
    });
    expect(store.getState().runningJob).toEqual({
      jobId: 7,
      kind: 'batchSerial',
      done: 3,
      total: 5,
    });

    const result = engine.open('未命名-1.pdf', [plainPage(40), plainPage(41)], true);
    engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 7,
      kind: 'batchSerial',
      document: result,
      pages: 2,
    });
    await flush();
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().documentOrder).toEqual(['engine-1', 'engine-2']);
    expect(store.getState().activeDocumentId).toBe('engine-2');
    expect(store.getState().statusMessage?.text).toBe(format(t.batch.done, { n: 2 }));

    await batch.start('engine-1', { total: 5, start: 1, step: 1 });
    session.cancelJob!(8);
    expect(cancelled).toEqual([8]);
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 8,
      kind: 'batchSerial',
      message: '已取消',
      cancelled: true,
    });
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage?.text).toBe(t.batch.cancelled);
    const before = notices.length;

    await batch.start('engine-1', { total: 5, start: 1, step: 1 });
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 9,
      kind: 'batchSerial',
      message: '磁盘满了',
      cancelled: false,
    });
    expect(store.getState().runningJob).toBeNull();
    expect(notices.slice(before)).toEqual([
      { kind: 'error', message: format(t.batch.failed, { reason: '磁盘满了' }) },
    ]);
  });

  it('任务结束得比开始的返回还早时不再显示进度；主进程拒绝时原因交给对话框', async () => {
    let refuse = false;
    const { engine, store, session } = await attached({
      startBatch: () => {
        if (refuse)
          return Promise.reject({ code: 1001, message: '序号 3 的文本：内容最多 48 个字' });
        engine.transport.emit(EVENT.JOB_FAILED, {
          jobId: 3,
          kind: 'batchSerial',
          message: '坏了',
          cancelled: false,
        });
        return Promise.resolve(3);
      },
      cancelJob: () => Promise.resolve(),
    });
    await session.batch!.start('engine-1', { total: 2, start: 1, step: 1 });
    expect(store.getState().runningJob).toBeNull();
    refuse = true;
    await expect(
      session.batch!.start('engine-1', { total: 2, start: 1, step: 1 }),
    ).rejects.toMatchObject({ message: '序号 3 的文本：内容最多 48 个字' });
    expect(store.getState().runningJob).toBeNull();
  });

  it('按表格：检查和开始交给主进程的命令，状态栏记进度，做完了打开新文档', async () => {
    const tables = new FakeTableCommands();
    const { engine, store, session } = await attached({
      startBatch: () => Promise.resolve(1),
      cancelJob: () => Promise.resolve(),
      pickTable: tables.pickTable,
      checkTable: tables.checkTable,
      startTable: tables.startTable,
    });
    const batch = session.batch!;
    const { table } = (await batch.pickTable!('engine-1'))!;
    const options = { numbering: 'continuous', quantity: 'C', skip: true } as const;
    // 第 4 行的箱号有中文，跳过；件数 2 + 3
    expect((await batch.checkTable!('engine-1', table, options)).labels).toBe(5);
    await expect(batch.checkTable!('engine-9', table, options)).rejects.toThrow(
      t.batch.unavailable,
    );
    await batch.startTable!('engine-1', table, options);
    expect(tables.calls).toEqual([
      ['batch_table_pick', 1],
      ['batch_table_check', 1, table, options],
      ['batch_table', 1, table, options],
    ]);
    expect(store.getState().runningJob).toEqual({
      jobId: 101,
      kind: 'batchTable',
      done: 0,
      total: 5,
    });
    const result = engine.open('未命名-1.pdf', [plainPage(40)], true);
    engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 101,
      kind: 'batchTable',
      document: result,
      pages: 5,
    });
    await flush();
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().activeDocumentId).toBe('engine-2');
    expect(store.getState().statusMessage?.text).toBe(format(t.batch.done, { n: 1 }));

    // 主进程拒绝时原因交给对话框
    await expect(
      batch.startTable!('engine-1', table, { ...options, skip: false }),
    ).rejects.toMatchObject({
      message:
        '第 4 行 · Code 128：内容只能是英文字母、数字和常见符号（ASCII 32–126）（填进去是“箱三”）',
    });
    expect(store.getState().runningJob).toBeNull();
  });

  it('按表格的三个命令少一个，批量生成里就没有按表格', async () => {
    const tables = new FakeTableCommands();
    const { session } = await attached({
      startBatch: () => Promise.resolve(1),
      cancelJob: () => Promise.resolve(),
      pickTable: tables.pickTable,
      checkTable: tables.checkTable,
    });
    expect(session.batch?.pickTable).toBeUndefined();
    expect(session.batch?.checkTable).toBeUndefined();
    expect(session.batch?.startTable).toBeUndefined();
  });

  it('宿主不能起任务进程时没有批量生成', async () => {
    const { session } = await attached();
    expect(session.batch).toBeUndefined();
    expect(session.split).toBeUndefined();
    expect(session.print).toBeUndefined();
    expect(session.cancelJob).toBeUndefined();
  });
});

describe('EngineSession：按网格拆分', () => {
  const grid = {
    cols: 2,
    rows: 3,
    margins: { top: 5, right: 6, bottom: 7, left: 8 },
    labelSize: [283.5, 425.2] as const,
  };

  it('检测按 pageId 问引擎；拆分把页序号换成 pageId 交给主进程，状态栏记进度，结果按拆分说', async () => {
    const started: SplitGridParams[] = [];
    const { engine, store, session, notices } = await attached({
      startSplit: (params) => {
        started.push(params);
        return Promise.resolve(11 + started.length);
      },
      cancelJob: () => Promise.resolve(),
    });
    const guess = { cols: 2, rows: 3, margins: { top: 1, right: 2, bottom: 3, left: 4 } };
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) =>
      method === METHOD.SPLIT_DETECT
        ? { grid: (params as { pageId: number }).pageId === 22 ? guess : null }
        : handle(method, params);
    const split = session.split!;

    expect(await split.detect('engine-1', 2)).toEqual(guess);
    expect(await split.detect('engine-1', 0)).toBeNull();
    expect(engine.transport.sent(METHOD.SPLIT_DETECT)).toEqual([
      { docId: 1, pageId: 22 },
      { docId: 1, pageId: 20 },
    ]);
    await expect(split.detect('engine-1', 9)).rejects.toThrow(t.split.unavailable);

    await split.start('engine-1', [1, 3], grid);
    expect(started).toEqual([
      {
        docId: 1,
        pageIds: [21, 23],
        cols: 2,
        rows: 3,
        margins: grid.margins,
        labelSize: [283.5, 425.2],
      },
    ]);
    expect(store.getState().runningJob).toEqual({
      jobId: 12,
      kind: 'splitGrid',
      done: 0,
      total: 12,
    });
    engine.transport.emit(EVENT.JOB_PROGRESS, { jobId: 12, kind: 'splitGrid', done: 5, total: 12 });
    expect(store.getState().runningJob).toMatchObject({ kind: 'splitGrid', done: 5 });

    const pages = Array.from({ length: 12 }, (_, index) => plainPage(50 + index));
    const result = engine.open('未命名-2.pdf', pages, true);
    engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 12,
      kind: 'splitGrid',
      document: result,
      pages: 12,
    });
    await flush();
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage?.text).toBe(format(t.split.done, { n: 12 }));

    await split.start('engine-1', [0], { ...grid, labelSize: null });
    expect(started.at(-1)?.labelSize).toBeNull();
    const before = notices.length;
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 13,
      kind: 'splitGrid',
      message: '拆分意外中止',
      cancelled: false,
    });
    expect(notices.slice(before)).toEqual([
      { kind: 'error', message: format(t.split.failed, { reason: '拆分意外中止' }) },
    ]);
    await split.start('engine-1', [0], grid);
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 14,
      kind: 'splitGrid',
      message: '已取消',
      cancelled: true,
    });
    expect(store.getState().statusMessage?.text).toBe(t.split.cancelled);
  });

  it('只有拆分时也能取消任务；没有要拆的页时拒绝', async () => {
    const cancelled: number[] = [];
    const { session } = await attached({
      startSplit: () => Promise.resolve(1),
      cancelJob: (jobId) => {
        cancelled.push(jobId);
        return Promise.resolve();
      },
    });
    expect(session.batch).toBeUndefined();
    session.cancelJob!(1);
    expect(cancelled).toEqual([1]);
    await expect(session.split!.start('engine-1', [], grid)).rejects.toThrow(t.split.unavailable);
  });
});

describe('EngineSession：拼版', () => {
  const layout: ImposeLayout = {
    sheet: [595.3, 841.9],
    cols: 2,
    rows: 4,
    margins: { top: 0, right: 0, bottom: 0, left: 0 },
    gaps: [0, 0],
    scale: 'fit',
    rotate: true,
    copies: 3,
    fill: false,
    start: 2,
    order: 'across',
    borders: false,
    annotations: true,
  };

  it('页序号换成 pageId（照给的先后、可以重复）交给主进程；状态栏按纸记进度，做完、失败、取消按拼版说', async () => {
    const started: ImposeParams[] = [];
    const { engine, store, session, notices } = await attached({
      startImpose: (params) => {
        started.push(params);
        return Promise.resolve(20 + started.length);
      },
      cancelJob: () => Promise.resolve(),
    });
    const impose = session.impose!;

    await impose.start('engine-1', [3, 1, 1], layout);
    expect(started).toEqual([{ docId: 1, pageIds: [23, 21, 21], layout }]);
    // 3 页每页 3 份，从第 3 格开始，8 格一张：2 张纸
    expect(store.getState().runningJob).toEqual({ jobId: 21, kind: 'impose', done: 0, total: 2 });
    engine.transport.emit(EVENT.JOB_PROGRESS, { jobId: 21, kind: 'impose', done: 1, total: 2 });
    expect(store.getState().runningJob).toMatchObject({ kind: 'impose', done: 1, total: 2 });

    const result = engine.open('提单-拼版.pdf', [plainPage(50), plainPage(51)], true);
    engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 21,
      kind: 'impose',
      document: result,
      pages: 2,
    });
    await flush();
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage?.text).toBe(format(t.impose.done, { n: 2 }));
    expect(store.getState().activeDocumentId).toBe(`engine-${result.docId}`);

    await impose.start('engine-1', [0], layout);
    const before = notices.length;
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 22,
      kind: 'impose',
      message: '一共要放 24000 个，一次最多 20000 个',
      cancelled: false,
    });
    expect(notices.slice(before)).toEqual([
      {
        kind: 'error',
        message: format(t.impose.failed, { reason: '一共要放 24000 个，一次最多 20000 个' }),
      },
    ]);
    await impose.start('engine-1', [0], layout);
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 23,
      kind: 'impose',
      message: '已取消',
      cancelled: true,
    });
    expect(store.getState().statusMessage?.text).toBe(t.impose.cancelled);
  });

  it('只有拼版时也能取消任务；没有要拼的页时拒绝，没有取消的路时没有拼版', async () => {
    const cancelled: number[] = [];
    const { session } = await attached({
      startImpose: () => Promise.resolve(1),
      cancelJob: (jobId) => {
        cancelled.push(jobId);
        return Promise.resolve();
      },
    });
    session.cancelJob!(1);
    expect(cancelled).toEqual([1]);
    await expect(session.impose!.start('engine-1', [], layout)).rejects.toThrow(
      t.impose.unavailable,
    );
    const { session: without } = await attached({ startImpose: () => Promise.resolve(1) });
    expect(without.impose).toBeUndefined();
  });
});

describe('EngineSession：打印', () => {
  const printer: PrinterInfo = {
    name: 'Office',
    driver: 'Generic',
    isDefault: true,
    status: 'ready',
    toFile: false,
  };
  const capabilities: PrinterCapabilities = {
    papers: [{ id: 9, name: 'A4', width: 595.3, height: 841.9 }],
    paperId: 9,
    dpi: [600, 600],
    duplex: true,
    color: true,
    collate: true,
    maxCopies: 999,
    label: false,
    devmode: 'T2ZmaWNl',
    remembered: { offsetMm: null, paper: null },
  };
  const settings: PrintSettings = {
    printer: 'Office',
    devmode: 'T2ZmaWNl',
    paperId: 9,
    copies: 2,
    collate: true,
    scale: { mode: 'shrink' },
    duplex: 'none',
    color: 'color',
    annotations: 'docAndAnnots',
    offsetMm: [0, 0],
    asImage: false,
    label: false,
  };
  const preview: PrintPreview = {
    png: 'AAAA',
    paper: [595.3, 841.9],
    printable: [8, 8, 587, 834],
    placement: [8, 8, 587, 834],
    rotated: false,
    scale: 1,
    clipped: false,
    sizeMismatch: false,
    fitScale: 1,
  };

  /** 五个命令都接上，记下收到的参数。 */
  function printOptions(jobId: number | null = 31) {
    const calls = {
      capabilities: [] as PrinterCapabilitiesParams[],
      properties: [] as PrinterPropertiesParams[],
      preview: [] as PrintPreviewParams[],
      start: [] as PrintStartParams[],
      cancelled: [] as number[],
    };
    const options: Partial<EngineSessionOptions> = {
      listPrinters: () => Promise.resolve([printer]),
      printerCapabilities: (params) => {
        calls.capabilities.push(params);
        return Promise.resolve(capabilities);
      },
      printerProperties: (params) => {
        calls.properties.push(params);
        return Promise.resolve('bmV3');
      },
      printPreview: (params) => {
        calls.preview.push(params);
        return Promise.resolve(preview);
      },
      startPrint: (params) => {
        calls.start.push(params);
        return Promise.resolve(jobId);
      },
      cancelJob: (id) => {
        calls.cancelled.push(id);
        return Promise.resolve();
      },
    };
    return { calls, options };
  }

  it('打印机列表、能力、属性原样转发；没有驱动设置时发 null', async () => {
    const { calls, options } = printOptions();
    const { session } = await attached(options);
    const print = session.print!;
    expect(await print.printers()).toEqual([printer]);
    expect(await print.capabilities('Office')).toEqual(capabilities);
    await print.capabilities('Office', 'T2ZmaWNl');
    expect(await print.properties('Office', null)).toBe('bmV3');
    await print.properties('Office', 'T2ZmaWNl');
    expect(calls.capabilities).toEqual([
      { printer: 'Office', devmode: null },
      { printer: 'Office', devmode: 'T2ZmaWNl' },
    ]);
    expect(calls.properties).toEqual([
      { printer: 'Office', devmode: null },
      { printer: 'Office', devmode: 'T2ZmaWNl' },
    ]);
  });

  it('预览把页序号换成 pageId，带着文档、设置和图的宽度；文档不在了、页不存在时拒绝', async () => {
    const { calls, options } = printOptions();
    const { session } = await attached(options);
    expect(await session.print!.preview('engine-1', 2, settings, 340)).toEqual(preview);
    expect(calls.preview).toEqual([{ docId: 1, pageId: 22, settings, width: 340 }]);
    await expect(session.print!.preview('engine-9', 0, settings, 340)).rejects.toThrow(
      t.print.unavailable,
    );
    await expect(session.print!.preview('engine-1', 9, settings, 340)).rejects.toThrow(
      t.print.unavailable,
    );
    expect(calls.preview).toHaveLength(1);
  });

  it('每张纸打印多页：预览带上这一张上的页和任务的第一页，检查带上放在第几格，页序号都换成 pageId', async () => {
    const checks: PrintCheckParams[] = [];
    const { calls, options } = printOptions();
    const { session } = await attached({
      ...options,
      printCheck: (params) => {
        checks.push(params);
        return Promise.resolve({ barcodes: [], paper: [300, 440], placement: [0, 0, 300, 440] });
      },
    });
    const print = session.print!;
    await print.preview('engine-1', 2, settings, 340, { firstPage: 3, pages: [2, 0, 2] });
    await print.check!('engine-1', 0, settings, { firstPage: 3, slot: 1 });
    // 一页一张：不带这两个字段
    await print.preview('engine-1', 2, settings, 340);
    await print.check!('engine-1', 0, settings);
    expect(calls.preview[0]).toEqual({
      docId: 1,
      pageId: 22,
      settings,
      width: 340,
      sheetPages: { firstPageId: 23, pageIds: [22, 20, 22] },
    });
    expect(calls.preview[1]).not.toHaveProperty('sheetPages');
    expect(checks[0]).toEqual({
      docId: 1,
      pageId: 20,
      settings,
      slot: { firstPageId: 23, slot: 1 },
    });
    expect(checks[1]).not.toHaveProperty('slot');
    // 这一张上有一页不在了、任务的第一页不在了：拒绝，不发请求
    await expect(
      print.preview('engine-1', 0, settings, 340, { firstPage: 0, pages: [0, 9] }),
    ).rejects.toThrow(t.print.unavailable);
    await expect(print.check!('engine-1', 0, settings, { firstPage: 9, slot: 0 })).rejects.toThrow(
      t.print.unavailable,
    );
    expect(calls.preview).toHaveLength(2);
    expect(checks).toHaveLength(2);
  });

  it('每张纸打印多页时状态栏先按张数记进度', async () => {
    const { options } = printOptions(31);
    const { store, session } = await attached(options);
    const perSheet = { pages: 2, order: 'across', borders: false } as const;
    await session.print!.start('engine-1', [0, 1, 2], { ...settings, perSheet });
    expect(store.getState().runningJob).toEqual({ jobId: 31, kind: 'print', done: 0, total: 2 });
  });

  it('预览、条码检查碰上引擎重启：等文档重新载入了用新的编号再问一次；载不回来照常报错', async () => {
    const lost = { code: ERROR_CODE.E_ENGINE_RESTARTED, message: '处理过程中引擎重启' };
    const asked: number[] = [];
    let broken = true;
    const answer = <T>(docId: number, value: T): Promise<T> => {
      asked.push(docId);
      return broken ? Promise.reject(lost) : Promise.resolve(value);
    };
    const checked = { barcodes: [] } as unknown as PrintCheck;
    const { options } = printOptions();
    const { engine, session } = await attached({
      ...options,
      printPreview: ({ docId }) => answer(docId, preview),
      printCheck: ({ docId }) => answer(docId, checked),
    });
    const print = session.print!;
    // 引擎先报了错，重启的事件后到
    const first = Promise.all([
      print.preview('engine-1', 0, settings, 340),
      print.check!('engine-1', 0, settings),
    ]);
    await flush();
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    // 重启途中问的
    const second = print.preview('engine-1', 1, settings, 340);
    await flush();
    expect(asked).toEqual([1, 1]);
    broken = false;
    const [restored] = engine.restart([{ name: '提单.pdf', pages: fourPages() }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, { docIds: [restored!.docId], docs: [restored!] });
    expect(await first).toEqual([preview, checked]);
    expect(await second).toEqual(preview);
    expect(asked).toEqual([1, 1, restored!.docId, restored!.docId, restored!.docId]);

    // 引擎起不来：不会一直等着
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const third = expect(print.preview('engine-1', 0, settings, 340)).rejects.toThrow(
      t.print.unavailable,
    );
    await flush();
    engine.transport.emit(EVENT.ENGINE_FAILED, { message: '起不来' });
    await third;
  });

  it('开始打印：页序号换成 pageId（顺序和重复照给的），状态栏先按页数记进度，引擎报了份数之后换成它报的', async () => {
    const { calls, options } = printOptions(31);
    const { engine, store, session } = await attached(options);
    expect(await session.print!.start('engine-1', [3, 0, 0], settings)).toBe(true);
    expect(calls.start).toEqual([{ docId: 1, pageIds: [23, 20, 20], settings }]);
    expect(store.getState().runningJob).toEqual({ jobId: 31, kind: 'print', done: 0, total: 3 });
    engine.transport.emit(EVENT.JOB_PROGRESS, { jobId: 31, kind: 'print', done: 2, total: 6 });
    expect(store.getState().runningJob).toEqual({ jobId: 31, kind: 'print', done: 2, total: 6 });
    // 别的任务的进度不管
    engine.transport.emit(EVENT.JOB_PROGRESS, { jobId: 99, kind: 'print', done: 1, total: 2 });
    expect(store.getState().runningJob).toMatchObject({ jobId: 31, done: 2 });
  });

  it('预览、条码检查、开始打印带上隐藏着的对象（哪一页的都带）；没有隐藏的就没有这个字段', async () => {
    const checks: PrintCheckParams[] = [];
    const { calls, options } = printOptions();
    const { session, store } = await attached({
      ...options,
      printCheck: (params) => {
        checks.push(params);
        return Promise.resolve({ barcodes: [], paper: [300, 440], placement: [0, 0, 300, 440] });
      },
    });
    const print = session.print!;
    const askAll = async () => {
      await print.preview('engine-1', 0, settings, 340);
      await print.check!('engine-1', 0, settings);
      await print.start('engine-1', [0], settings);
    };
    await askAll();
    for (const sent of [...calls.preview, ...checks, ...calls.start]) {
      expect(sent).not.toHaveProperty('hidden');
    }
    // 打的是第 1 页，第 2 页藏的也带上，引擎自己挑这一页的
    store.getState().setHidden('engine-1', ['p0-2', 'p1-4'], true);
    await askAll();
    for (const sent of [calls.preview.at(-1), checks.at(-1), calls.start.at(-1)]) {
      expect(sent!.hidden).toEqual([2, 4]);
    }
    // 全部显示出来之后又没有这个字段了
    store.getState().setHidden('engine-1', ['p0-2', 'p1-4'], false);
    await askAll();
    expect(calls.start.at(-1)).not.toHaveProperty('hidden');
  });

  it('排在修改后面的请求带发出去那一刻的记录：等着的时候清掉了（引擎重启）就不带旧编号', async () => {
    const { calls, options } = printOptions();
    const { engine, session, store, editor } = await attached(options);
    store.getState().setHidden('engine-1', ['p0-2'], true);
    const release = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects([{ page: 0, ids: ['p0-3'], matrix: translationMatrix(10, 0) }]);
    await flush();
    const starting = session.print!.start('engine-1', [0], settings);
    store.getState().clearHiddenAndLocked('engine-1');
    release();
    await starting;
    expect(calls.start[0]).not.toHaveProperty('hidden');
  });

  it('打印到文件的打印机用户取消了选文件：主进程回 null，不记进度，对话框得到 false', async () => {
    const { options } = printOptions(null);
    const { store, session } = await attached(options);
    expect(await session.print!.start('engine-1', [0], settings)).toBe(false);
    expect(store.getState().runningJob).toBeNull();
  });

  it('开始打印时文档不在了、没有要打的页：拒绝，不问主进程', async () => {
    const { calls, options } = printOptions();
    const { session } = await attached(options);
    await expect(session.print!.start('engine-9', [0], settings)).rejects.toThrow(
      t.print.unavailable,
    );
    await expect(session.print!.start('engine-1', [7], settings)).rejects.toThrow(
      t.print.unavailable,
    );
    expect(calls.start).toEqual([]);
  });

  it('主进程拒绝时原因交给对话框，不记进度', async () => {
    const { options } = printOptions();
    const { store, session } = await attached({
      ...options,
      startPrint: () => Promise.reject({ code: 1001, message: '这台打印机脱机' }),
    });
    await expect(session.print!.start('engine-1', [0], settings)).rejects.toMatchObject({
      message: '这台打印机脱机',
    });
    expect(store.getState().runningJob).toBeNull();
  });

  it('预览和开始打印排在这份文档已经提交的修改后面，打印的是改完的样子', async () => {
    const order: string[] = [];
    const { options } = printOptions();
    const { engine, session, editor } = await attached({
      ...options,
      printPreview: () => {
        order.push('预览');
        return Promise.resolve(preview);
      },
      startPrint: () => {
        order.push('打印');
        return Promise.resolve(5);
      },
    });
    const release = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    await flush();
    const previewing = session.print!.preview('engine-1', 0, settings, 340);
    const starting = session.print!.start('engine-1', [0], settings);
    await flush();
    // 修改的应答还没回来，预览和打印都在等
    expect(order).toEqual([]);
    release();
    await Promise.all([previewing, starting]);
    expect(order).toEqual(['预览', '打印']);
  });

  it('做完了：状态栏写已发送到打印机，共几页；没有新文档，不去打开文档', async () => {
    const { options } = printOptions(31);
    const { engine, store, session } = await attached(options);
    await session.print!.start('engine-1', [0, 1], settings);
    engine.transport.emit(EVENT.JOB_DONE, { jobId: 31, kind: 'print', document: null, pages: 2 });
    await flush();
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage?.text).toBe(format(t.print.done, { n: 2 }));
    expect(store.getState().documentOrder).toEqual(['engine-1']);
  });

  it('打到文件的做完了：写打到了哪个文件，旁边“打开文件夹”', async () => {
    const revealed: number[] = [];
    const { options } = printOptions(31);
    const { engine, store, session } = await attached({
      ...options,
      revealExport: (jobId) => {
        revealed.push(jobId);
        return Promise.resolve();
      },
    });
    await session.print!.start('engine-1', [0, 1, 2], settings);
    engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 31,
      kind: 'print',
      document: null,
      pages: 3,
      file: '提单.pdf',
    });
    await flush();
    const message = store.getState().statusMessage!;
    expect(message.text).toBe(format(t.print.printedToFile, { file: '提单.pdf', n: 3 }));
    expect(message.action?.label).toBe(t.exportImages.reveal);
    message.action!.run();
    await flush();
    expect(revealed).toEqual([31]);
  });

  it('取消：任务照 cancel_job 取消，状态栏写已取消打印，不弹错误', async () => {
    const { calls, options } = printOptions(31);
    const { engine, store, session, notices } = await attached(options);
    await session.print!.start('engine-1', [0], settings);
    session.cancelJob!(31);
    expect(calls.cancelled).toEqual([31]);
    const before = notices.length;
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 31,
      kind: 'print',
      message: '已取消',
      cancelled: true,
    });
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage?.text).toBe(t.print.cancelled);
    expect(notices.slice(before)).toEqual([]);
  });

  it('失败的提示写“打印没有完成”和原因', async () => {
    const { options } = printOptions(41);
    const { engine, store, session, notices } = await attached(options);
    await session.print!.start('engine-1', [0], settings);
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 41,
      kind: 'print',
      message: '打印机脱机',
      cancelled: false,
    });
    expect(store.getState().runningJob).toBeNull();
    expect(notices.at(-1)).toEqual({
      kind: 'error',
      message: format(t.print.failed, { reason: '打印机脱机' }),
    });
  });

  it('任务结束得比开始的返回还早时不再显示进度', async () => {
    const { options } = printOptions();
    const { engine, store, session } = await attached({
      ...options,
      startPrint: () => {
        engine.transport.emit(EVENT.JOB_DONE, {
          jobId: 6,
          kind: 'print',
          document: null,
          pages: 1,
        });
        return Promise.resolve(6);
      },
    });
    await session.print!.start('engine-1', [0], settings);
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage?.text).toBe(format(t.print.done, { n: 1 }));
  });

  it('五个命令没给全就没有打印；只有打印时也能取消任务', async () => {
    const { options } = printOptions();
    const { printPreview: _omitted, ...fourOnly } = options;
    const four = await attached(fourOnly);
    expect(four.session.print).toBeUndefined();
    expect(four.session.cancelJob).toBeDefined();
    const none = await attached({ cancelJob: () => Promise.resolve() });
    expect(none.session.print).toBeUndefined();
    expect(none.session.cancelJob).toBeUndefined();
  });

  /** 打印的五个命令之外，再接上打校准页、记偏移。 */
  function calibrationOptions(jobId: number | null = 51) {
    const { calls, options } = printOptions();
    const calibrate = [] as PrintCalibrateParams[];
    const remember = [] as PrinterOffsetParams[];
    return {
      calls,
      calibrate,
      remember,
      options: {
        ...options,
        calibratePrint: (params: PrintCalibrateParams) => {
          calibrate.push(params);
          return Promise.resolve(jobId);
        },
        rememberPrinterOffset: (params: PrinterOffsetParams) => {
          remember.push(params);
          return Promise.resolve();
        },
      } satisfies Partial<EngineSessionOptions>,
    };
  }

  /** 对话框开着的样子；`close` 是关掉它。 */
  function watching(toFile = false) {
    const controller = new AbortController();
    return { options: { toFile, watching: controller.signal }, close: () => controller.abort() };
  }

  it('打校准页、记偏移两个都给了才有这两项；打印照旧', async () => {
    const { options } = calibrationOptions();
    const { rememberPrinterOffset: _remember, ...noRemember } = options;
    const one = await attached(noRemember);
    expect(one.session.print).toBeDefined();
    expect(one.session.print!.calibrate).toBeUndefined();
    expect(one.session.print!.rememberOffset).toBeUndefined();
    const { calibratePrint: _calibrate, ...noCalibrate } = options;
    const other = await attached(noCalibrate);
    expect(other.session.print!.calibrate).toBeUndefined();
    expect(other.session.print!.rememberOffset).toBeUndefined();
    const both = await attached(options);
    expect(both.session.print!.calibrate).toBeDefined();
    expect(both.session.print!.rememberOffset).toBeDefined();
  });

  it('偏好设置的打印机记录：列出、删除和记偏移三个命令都给了才有', async () => {
    const { options, remember } = calibrationOptions();
    const records = [{ printer: 'Office', offsetMm: [1, 2] as [number, number], paper: 'A4' }];
    const forgotten: string[] = [];
    const memory = {
      printerMemories: () => Promise.resolve(records),
      forgetPrinter: (printer: string) => {
        forgotten.push(printer);
        return Promise.resolve([]);
      },
    };
    expect((await attached(options)).session.printerMemory).toBeUndefined();
    const { rememberPrinterOffset: _remember, ...noRemember } = options;
    expect((await attached({ ...noRemember, ...memory })).session.printerMemory).toBeUndefined();
    const all = (await attached({ ...options, ...memory })).session.printerMemory!;
    expect(await all.list()).toEqual(records);
    await all.setOffset('Office', [0.5, -1]);
    expect(remember).toEqual([{ printer: 'Office', offsetMm: [0.5, -1] }]);
    expect(await all.forget('Office')).toEqual([]);
    expect(forgotten).toEqual(['Office']);
  });

  it('打校准页：设置原样交给主进程，状态栏记一页的进度；做完说校准页已送到打印机', async () => {
    const { calibrate, options } = calibrationOptions(51);
    const { engine, store, session } = await attached(options);
    const run = await session.print!.calibrate!(settings, watching().options);
    expect(calibrate).toEqual([{ settings }]);
    expect(store.getState().runningJob).toEqual({ jobId: 51, kind: 'print', done: 0, total: 1 });
    engine.transport.emit(EVENT.JOB_DONE, { jobId: 51, kind: 'print', document: null, pages: 1 });
    await expect(run!.finished).resolves.toBe(true);
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage?.text).toBe(t.print.calibration.sent);
    expect(store.getState().documentOrder).toEqual(['engine-1']);
  });

  it('打到文件的做完了说“已保存”', async () => {
    const { options } = calibrationOptions(52);
    const { engine, store, session } = await attached(options);
    const run = await session.print!.calibrate!(settings, watching(true).options);
    engine.transport.emit(EVENT.JOB_DONE, { jobId: 52, kind: 'print', document: null, pages: 1 });
    await run!.finished;
    expect(store.getState().statusMessage?.text).toBe(
      format(t.host.saved, { name: t.print.calibration.fileName }),
    );
  });

  it('打到文件的校准页：说实际写出来的文件名', async () => {
    const { options } = calibrationOptions(55);
    const { engine, store, session } = await attached(options);
    const run = await session.print!.calibrate!(settings, watching(true).options);
    engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 55,
      kind: 'print',
      document: null,
      pages: 1,
      file: '校准-办公室.pdf',
    });
    await run!.finished;
    expect(store.getState().statusMessage?.text).toBe(
      format(t.host.saved, { name: '校准-办公室.pdf' }),
    );
  });

  it('打到文件时用户取消了存到哪里：得到 null，不记进度', async () => {
    const { options } = calibrationOptions(null);
    const { store, session } = await attached(options);
    expect(await session.print!.calibrate!(settings, watching(true).options)).toBeNull();
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage).toBeNull();
  });

  it('取消：按任务编号调 cancel_job，结果是 false，状态栏写已取消打印，不弹错误', async () => {
    const { calls, options } = calibrationOptions(53);
    const { engine, store, session, notices } = await attached(options);
    const run = await session.print!.calibrate!(settings, watching().options);
    run!.cancel();
    expect(calls.cancelled).toEqual([53]);
    const before = notices.length;
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 53,
      kind: 'print',
      message: '已取消',
      cancelled: true,
    });
    await expect(run!.finished).resolves.toBe(false);
    expect(store.getState().statusMessage?.text).toBe(t.print.cancelled);
    expect(notices.slice(before)).toEqual([]);
  });

  it('打不成：对话框开着时原因只交给它（提示框会被挡住），关了就照常弹提示', async () => {
    const failed = (jobId: number) => ({
      jobId,
      kind: 'print' as const,
      message: '打印机脱机',
      cancelled: false,
    });
    const open = calibrationOptions(54);
    const first = await attached(open.options);
    const run = await first.session.print!.calibrate!(settings, watching().options);
    const before = first.notices.length;
    first.engine.transport.emit(EVENT.JOB_FAILED, failed(54));
    await expect(run!.finished).rejects.toThrow('打印机脱机');
    expect(first.notices.slice(before)).toEqual([]);

    const closed = calibrationOptions(55);
    const second = await attached(closed.options);
    const dialog = watching();
    const later = await second.session.print!.calibrate!(settings, dialog.options);
    later!.finished.catch(() => undefined);
    dialog.close();
    second.engine.transport.emit(EVENT.JOB_FAILED, failed(55));
    expect(second.notices.at(-1)).toEqual({
      kind: 'error',
      message: format(t.print.failed, { reason: '打印机脱机' }),
    });
  });

  it('任务在命令返回之前就结束了：结果照样给，状态栏还是校准页那一句', async () => {
    const { options } = calibrationOptions();
    const { engine, store, session } = await attached({
      ...options,
      calibratePrint: () => {
        engine.transport.emit(EVENT.JOB_DONE, {
          jobId: 56,
          kind: 'print',
          document: null,
          pages: 1,
        });
        return Promise.resolve(56);
      },
    });
    const run = await session.print!.calibrate!(settings, watching().options);
    await expect(run!.finished).resolves.toBe(true);
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage?.text).toBe(t.print.calibration.sent);
  });

  it('记偏移交给 printer_remember_offset', async () => {
    const { remember, options } = calibrationOptions();
    const { session } = await attached(options);
    await session.print!.rememberOffset!('Office', [1.5, -2]);
    expect(remember).toEqual([{ printer: 'Office', offsetMm: [1.5, -2] }]);
  });
});

describe('EngineSession：导出为图片', () => {
  const request = { format: 'png', dpi: 200, quality: 90, backdrop: false } as const;

  /** 三个主进程命令都接上，记下收到的参数。 */
  function exportOptions(
    started: ExportImagesStarted | null = { jobId: 51, files: 2, name: '图' },
  ) {
    const calls = {
      start: [] as ExportImagesParams[],
      reveal: [] as number[],
      cancelled: [] as number[],
    };
    const options: Partial<EngineSessionOptions> = {
      exportImages: (params) => {
        calls.start.push(params);
        return Promise.resolve(started);
      },
      revealExport: (jobId) => {
        calls.reveal.push(jobId);
        return Promise.resolve();
      },
      cancelJob: (id) => {
        calls.cancelled.push(id);
        return Promise.resolve();
      },
    };
    return { calls, options };
  }

  const done = { jobId: 51, kind: 'exportImages', document: null, pages: 2 };

  it('没有 export_images 或者不能取消任务时没有导出；两个都有时有，能取消', async () => {
    const { options } = exportOptions();
    const without = await attached({ cancelJob: options.cancelJob! });
    expect(without.session.exportImages).toBeUndefined();
    expect(without.session.revealExport).toBeUndefined();
    const noCancel = await attached({ exportImages: options.exportImages! });
    expect(noCancel.session.exportImages).toBeUndefined();
    const all = await attached(options);
    expect(all.session.exportImages).toBeDefined();
    expect(all.session.cancelJob).toBeDefined();
    expect(all.session.revealExport).toBeDefined();
  });

  it('参数逐项：页序号换成 pageId，页号是看到的第几页；隐藏的带上；记进度按要写的张数', async () => {
    const { calls, options } = exportOptions();
    const { session, store } = await attached(options);
    store.getState().setHidden('engine-1', ['p1-4'], true);
    const started = await session.exportImages!('engine-1', {
      pages: [0, 2],
      format: 'jpeg',
      dpi: 300,
      quality: 70,
      backdrop: true,
    });
    expect(started).toEqual({ jobId: 51, files: 2, name: '图' });
    expect(calls.start).toEqual([
      {
        docId: 1,
        pageIds: [20, 22],
        pageNumbers: [1, 3],
        hidden: [4],
        format: 'jpeg',
        dpi: 300,
        quality: 70,
        backdrop: true,
      },
    ]);
    expect(store.getState().runningJob).toEqual({
      jobId: 51,
      kind: 'exportImages',
      done: 0,
      total: 2,
    });
  });

  it('只导出对象时带引擎里的编号；没有隐藏的就没有 hidden 字段', async () => {
    const { calls, options } = exportOptions();
    const { session } = await attached(options);
    await session.exportImages!('engine-1', { ...request, pages: [0], only: ['p0-2', 'p0-3'] });
    expect(calls.start).toEqual([
      { docId: 1, pageIds: [20], pageNumbers: [1], only: [2, 3], ...request },
    ]);
  });

  it('文档、页不在了，要导出的对象一个也认不出：拒绝，不问主进程（认不出的不能当成整页导出）', async () => {
    const { calls, options } = exportOptions();
    const { session } = await attached(options);
    for (const [documentId, asked] of [
      ['engine-9', { ...request, pages: [0] }],
      ['engine-1', { ...request, pages: [7] }],
      ['engine-1', { ...request, pages: [] }],
      ['engine-1', { ...request, pages: [0], only: ['component-1'] }],
    ] as const) {
      await expect(session.exportImages!(documentId, asked)).rejects.toThrow(
        t.exportImages.unavailable,
      );
    }
    expect(calls.start).toEqual([]);
  });

  it('排在已经提交的修改后面：导出的是改完的样子，隐藏的到发出去那一刻才读', async () => {
    const { calls, options } = exportOptions();
    const { engine, store, session, editor } = await attached(options);
    const release = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects([{ page: 0, ids: ['p0-3'], matrix: translationMatrix(10, 0) }]);
    await flush();
    const starting = session.exportImages!('engine-1', { ...request, pages: [0] });
    await flush();
    expect(calls.start).toEqual([]);
    store.getState().setHidden('engine-1', ['p0-2'], true);
    release();
    await starting;
    expect(calls.start[0]?.hidden).toEqual([2]);
  });

  it('用户取消了选位置：得到 null，不记进度；主进程拒绝时原因原样交回去', async () => {
    const cancelled = await attached(exportOptions(null).options);
    expect(
      await cancelled.session.exportImages!('engine-1', { ...request, pages: [0] }),
    ).toBeNull();
    expect(cancelled.store.getState().runningJob).toBeNull();
    const refused = await attached({
      ...exportOptions().options,
      exportImages: () => Promise.reject({ code: 3005, message: '请在模板库之外保存' }),
    });
    await expect(
      refused.session.exportImages!('engine-1', { ...request, pages: [0] }),
    ).rejects.toMatchObject({ message: '请在模板库之外保存' });
    expect(refused.store.getState().runningJob).toBeNull();
  });

  it('进度照任务事件走；做完写已导出几张，带“打开文件夹”，点了按任务编号打开', async () => {
    const { calls, options } = exportOptions();
    const { engine, store, session } = await attached(options);
    await session.exportImages!('engine-1', { ...request, pages: [0, 1] });
    engine.transport.emit(EVENT.JOB_PROGRESS, {
      jobId: 51,
      kind: 'exportImages',
      done: 1,
      total: 2,
    });
    expect(store.getState().runningJob).toMatchObject({ done: 1, total: 2 });
    engine.transport.emit(EVENT.JOB_DONE, done);
    await flush();
    expect(store.getState().runningJob).toBeNull();
    const message = store.getState().statusMessage!;
    expect(message.text).toBe(format(t.exportImages.done, { n: 2 }));
    expect(message.action?.label).toBe(t.exportImages.reveal);
    expect(calls.reveal).toEqual([]);
    message.action!.run();
    expect(calls.reveal).toEqual([51]);
    // 没有新文档，不去打开
    expect(store.getState().documentOrder).toEqual(['engine-1']);
  });

  it('打不开文件夹时弹提示', async () => {
    const { options } = exportOptions();
    const { engine, store, session, notices } = await attached({
      ...options,
      revealExport: () => Promise.reject({ code: 1002, message: '图片已经不在原来的地方了' }),
    });
    await session.exportImages!('engine-1', { ...request, pages: [0] });
    engine.transport.emit(EVENT.JOB_DONE, done);
    store.getState().statusMessage!.action!.run();
    await flush();
    expect(notices.at(-1)).toEqual({
      kind: 'error',
      message: format(t.exportImages.revealFailed, { reason: '图片已经不在原来的地方了' }),
    });
  });

  it('主进程没有 export_reveal 时做完的提示没有按钮', async () => {
    const { options } = exportOptions();
    const { revealExport: _reveal, ...rest } = options;
    const { engine, store, session } = await attached(rest);
    await session.exportImages!('engine-1', { ...request, pages: [0] });
    engine.transport.emit(EVENT.JOB_DONE, done);
    await flush();
    expect(store.getState().statusMessage?.text).toBe(format(t.exportImages.done, { n: 2 }));
    expect(store.getState().statusMessage?.action).toBeUndefined();
  });

  it('取消：状态栏写写好的图留着，不弹错误；失败弹原因', async () => {
    const { calls, options } = exportOptions();
    const { engine, store, session, notices } = await attached(options);
    await session.exportImages!('engine-1', { ...request, pages: [0, 1] });
    session.cancelJob!(51);
    expect(calls.cancelled).toEqual([51]);
    const before = notices.length;
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 51,
      kind: 'exportImages',
      message: '已取消',
      cancelled: true,
    });
    expect(store.getState().statusMessage?.text).toBe(t.exportImages.cancelled);
    expect(store.getState().statusMessage?.action).toBeUndefined();
    expect(notices.slice(before)).toEqual([]);
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 52,
      kind: 'exportImages',
      message: '第 2 页太大了',
      cancelled: false,
    });
    expect(notices.at(-1)).toEqual({
      kind: 'error',
      message: format(t.exportImages.failed, { reason: '第 2 页太大了' }),
    });
  });
});

describe('EngineSession：优化保存', () => {
  const MB = 1024 * 1024;

  /** `job.done` 带着优化保存的结果。 */
  const done = (outcome: OptimizeOutcome, jobId = 71) => ({
    jobId,
    kind: 'optimize',
    document: null,
    pages: 4,
    optimized: outcome,
  });

  /** 主进程的两个命令（起任务和取消），记下收到了什么。任务编号从 71 起往上数。 */
  function optimizeOptions() {
    const calls = { start: [] as number[], cancelled: [] as number[] };
    let nextJob = 71;
    const options: Partial<EngineSessionOptions> = {
      optimizeSave: async (docId, prepare) => {
        calls.start.push(docId);
        await prepare();
        return { jobId: nextJob++, name: '提单-优化.pdf' };
      },
      cancelJob: (id) => {
        calls.cancelled.push(id);
        return Promise.resolve();
      },
    };
    return { calls, options };
  }

  it('没有 optimize_save 或者不能取消任务时没有优化保存；两个都有时有，能取消', async () => {
    const { options } = optimizeOptions();
    const without = await attached({ cancelJob: options.cancelJob! });
    expect(without.session.optimizeSave).toBeUndefined();
    const noCancel = await attached({ optimizeSave: options.optimizeSave! });
    expect(noCancel.session.optimizeSave).toBeUndefined();
    const all = await attached(options);
    expect(all.session.optimizeSave).toBeDefined();
    expect(all.session.cancelJob).toBeDefined();
  });

  it('已签名、加密从文档信息记到文档上：另存为之后照旧，引擎重启接回来按新的文档信息', async () => {
    const { engine, store, session, open } = setup();
    open.push(
      { ...engine.open('签过.pdf', fourPages()), signed: true },
      { ...engine.open('加密.pdf', fourPages()), encrypted: true },
      engine.open('普通.pdf', fourPages()),
    );
    await session.attach();
    await flush();
    const flags = () =>
      store.getState().documentOrder.map((id) => {
        const { signed, encrypted } = store.getState().documents[id]!;
        return [signed === true, encrypted === true];
      });
    const opened = [
      [true, false],
      [false, true],
      [false, false],
    ];
    expect(flags()).toEqual(opened);

    // 另存为：路径、标题换了，文件还是签过名的
    engine.transport.emit(EVENT.DOC_SAVED, {
      docId: 1,
      path: 'C:\\docs\\另存.pdf',
      title: '另存.pdf',
      mode: 'incremental',
      version: 0,
    });
    await flush();
    expect(flags()).toEqual(opened);

    // 重启这段时间里磁盘上的文件被换过：接回来按新引擎说的
    const restored = engine.restart(
      ['另存.pdf', '加密.pdf', '普通.pdf'].map((name) => ({ name, pages: fourPages() })),
    );
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: [{ ...restored[0]!, signed: true }, restored[1]!, { ...restored[2]!, encrypted: true }],
    });
    await flush();
    expect(flags()).toEqual([
      [true, false],
      [false, false],
      [false, true],
    ]);
  });

  it('排在已经提交的修改后面问主进程；任务起来后按页数记进度，文档还是原来那份', async () => {
    const { calls, options } = optimizeOptions();
    const { engine, store, session, editor, snapshot } = await attached(options);
    const release = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects([{ page: 0, ids: ['p0-3'], matrix: translationMatrix(10, 0) }]);
    await flush();
    const starting = session.optimizeSave!('engine-1');
    await flush();
    expect(calls.start).toEqual([]);
    release();
    expect(await starting).toBe(true);
    expect(calls.start).toEqual([1]);
    expect(store.getState().runningJob).toEqual({
      jobId: 71,
      kind: 'optimize',
      done: 0,
      total: 4,
    });
    engine.transport.emit(EVENT.JOB_PROGRESS, {
      jobId: 71,
      kind: 'optimize',
      done: 3,
      total: 4,
    });
    expect(store.getState().runningJob).toMatchObject({ done: 3, total: 4 });
    // 存的是另一份文件：没保存的修改还是没保存，名字不变
    engine.transport.emit(EVENT.JOB_DONE, done({ before: 2000, after: 1000, fallback: false }));
    await flush();
    expect(snapshot()).toMatchObject({ name: '提单.pdf', dirty: true });
    expect(engine.transport.sent(METHOD.DOC_SAVE)).toEqual([]);
  });

  it('做完说存成了什么、多大、比原来小了没有；自检没过时多一句，用“要注意”的色调', async () => {
    const { options } = optimizeOptions();
    const { engine, store, session, snapshot } = await attached(options);
    let jobId = 71;
    const finish = async (before: number, after: number, fallback = false) => {
      await session.optimizeSave!('engine-1');
      engine.transport.emit(EVENT.JOB_DONE, done({ before, after, fallback }, jobId++));
      await flush();
      return store.getState().statusMessage!;
    };
    const name = '提单-优化.pdf';
    const smaller = await finish(12.4 * MB, 8.1 * MB);
    expect(smaller.text).toBe(format(t.optimize.done, { name, size: '8.1 MB', before: '12.4 MB' }));
    expect(smaller.tone).toBeUndefined();
    expect(smaller.action).toBeUndefined();
    expect((await finish(8 * MB, 8 * MB)).text).toBe(
      format(t.optimize.doneNotSmaller, { name, size: '8.0 MB' }),
    );
    expect((await finish(8 * MB, 9 * MB)).text).toBe(
      format(t.optimize.doneNotSmaller, { name, size: '9.0 MB' }),
    );
    const fallback = await finish(12 * MB, 9 * MB, true);
    expect(fallback.text).toBe(
      format(t.optimize.done, { name, size: '9.0 MB', before: '12.0 MB' }) + t.optimize.fallback,
    );
    expect(fallback.tone).toBe('warning');
    expect(snapshot()).toMatchObject({ name: '提单.pdf', dirty: false });
    expect(store.getState().documentOrder).toEqual(['engine-1']);
    expect(store.getState().runningJob).toBeNull();
  });

  it('命令返回之前任务就做完了：照样说，不记进度', async () => {
    const { engine, session, store } = await attached({
      ...optimizeOptions().options,
      optimizeSave: () => {
        engine.transport.emit(
          EVENT.JOB_DONE,
          done({ before: 3 * MB, after: 1 * MB, fallback: false }, 8),
        );
        return Promise.resolve({ jobId: 8, name: '快.pdf' });
      },
    });
    expect(await session.optimizeSave!('engine-1')).toBe(true);
    expect(store.getState().statusMessage?.text).toBe(
      format(t.optimize.done, { name: '快.pdf', size: '1.0 MB', before: '3.0 MB' }),
    );
    expect(store.getState().runningJob).toBeNull();
  });

  it('用户取消了选位置：得到 false，不记进度、不说话、不弹提示，文档不变', async () => {
    const { store, session, notices, snapshot } = await attached({
      ...optimizeOptions().options,
      optimizeSave: () => Promise.resolve(null),
    });
    expect(await session.optimizeSave!('engine-1')).toBe(false);
    expect(store.getState().runningJob).toBeNull();
    expect(store.getState().statusMessage).toBeNull();
    expect(snapshot().dirty).toBe(false);
    expect(notices).toEqual([]);
  });

  it('开始不了：已签名、加密的原样说为什么，别的前面加“没能优化保存”', async () => {
    const answer = { error: { code: 0, message: '' } };
    const { store, session, notices } = await attached({
      ...optimizeOptions().options,
      optimizeSave: () => Promise.reject(answer.error),
    });
    const refused = async (code: number, message: string) => {
      answer.error = { code, message };
      expect(await session.optimizeSave!('engine-1')).toBe(false);
      return notices.at(-1);
    };
    expect(await refused(ERROR_CODE.E_UNSUPPORTED, '加密的文档不能优化保存')).toEqual({
      kind: 'error',
      message: '加密的文档不能优化保存',
    });
    expect(await refused(ERROR_CODE.E_SIGNED_FULL_SAVE, '已签名的文档不能优化保存')).toEqual({
      kind: 'error',
      message: t.optimize.signed,
    });
    expect(await refused(ERROR_CODE.E_INVALID_ARGUMENT, '这份文件正开着，请换一个文件名')).toEqual({
      kind: 'error',
      message: format(t.optimize.failed, { reason: '这份文件正开着，请换一个文件名' }),
    });
    expect(store.getState().runningJob).toBeNull();
  });

  it('取消：状态栏说已取消，不弹提示；没做成弹原因', async () => {
    const { calls, options } = optimizeOptions();
    const { engine, store, session, notices } = await attached(options);
    await session.optimizeSave!('engine-1');
    session.cancelJob!(71);
    expect(calls.cancelled).toEqual([71]);
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 71,
      kind: 'optimize',
      message: '已取消',
      cancelled: true,
    });
    expect(store.getState().statusMessage?.text).toBe(t.optimize.cancelled);
    expect(store.getState().runningJob).toBeNull();
    expect(notices).toEqual([]);

    await session.optimizeSave!('engine-1');
    engine.transport.emit(EVENT.JOB_FAILED, {
      jobId: 72,
      kind: 'optimize',
      message: '磁盘已满',
      cancelled: false,
    });
    expect(notices).toEqual([
      { kind: 'error', message: format(t.optimize.failed, { reason: '磁盘已满' }) },
    ]);
  });
});

describe('EngineSession：打印前条码检查', () => {
  const settings: PrintSettings = {
    printer: 'Office',
    devmode: 'T2ZmaWNl',
    paperId: 9,
    copies: 1,
    collate: false,
    scale: { mode: 'shrink' },
    duplex: 'none',
    color: 'color',
    annotations: 'docAndAnnots',
    offsetMm: [1, 2],
    asImage: false,
    label: true,
  };

  function barcodeOf(patch: Partial<CheckedBarcode> = {}): CheckedBarcode {
    return {
      symbology: 'code128',
      text: 'ABC123',
      rect: [10, 20, 110, 60],
      moduleMm: 0.33,
      problems: [],
      ...patch,
    };
  }

  function unreadable(patch: Partial<CheckedBarcode> = {}): CheckedBarcode {
    return barcodeOf({ problems: [{ kind: 'unreadable' }], ...patch });
  }

  function resultOf(...barcodes: CheckedBarcode[]): PrintCheck {
    return { barcodes, paper: [300, 440], placement: [0, 0, 300, 440] };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /** 打印的五个命令（这里用不到，只为了让会话有 `print`）。 */
  function printCommands(): Partial<EngineSessionOptions> {
    return {
      listPrinters: () => Promise.resolve([]),
      printerCapabilities: () => Promise.reject(new Error('不该问')),
      printerProperties: () => Promise.resolve(null),
      printPreview: () => Promise.reject(new Error('不该问')),
      startPrint: () => Promise.resolve(1),
      cancelJob: () => Promise.resolve(),
    };
  }

  /** 每一页的检查都等着，由测试一页一页地放行。 */
  function controlled() {
    const calls: PrintCheckParams[] = [];
    const waiting: ReturnType<typeof deferred<PrintCheck>>[] = [];
    return {
      calls,
      printCheck: (params: PrintCheckParams): Promise<PrintCheck> => {
        calls.push(params);
        const entry = deferred<PrintCheck>();
        waiting.push(entry);
        return entry.promise;
      },
      async answer(index: number, value: PrintCheck | Error): Promise<void> {
        const entry = waiting[index];
        if (!entry) throw new Error(`第 ${index} 个请求还没发出`);
        if (value instanceof Error) entry.reject(value);
        else entry.resolve(value);
        await flush();
      },
    };
  }

  /** 拆分任务做完了：新文档 `pageCount` 页，页的 pageId 从 50 起。 */
  function splitDone(context: ReturnType<typeof setup>, pageCount: number): DocInfo {
    const pages = Array.from({ length: pageCount }, (_, index) => plainPage(50 + index));
    const document = context.engine.open('未命名-2.pdf', pages, true);
    context.engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 12,
      kind: 'splitGrid',
      document,
      pages: pageCount,
    });
    return document;
  }

  function reportsOf(session: EngineSession): BarcodeIssueReport[] {
    const reports: BarcodeIssueReport[] = [];
    session.onBarcodeIssues((report) => reports.push(report));
    return reports;
  }

  const status = (store: ReturnType<typeof setup>['store']) => store.getState().statusMessage?.text;
  /** 状态栏这一条的色调：平常的结果没有这一项 */
  const toneOf = (store: ReturnType<typeof setup>['store']) =>
    store.getState().statusMessage?.tone ?? null;

  it('check：页序号换成 pageId，文档和设置原样带给主进程；settings 可以是 null', async () => {
    const asked: PrintCheckParams[] = [];
    const found = resultOf(unreadable());
    const { session } = await attached({
      ...printCommands(),
      printCheck: (params) => {
        asked.push(params);
        return Promise.resolve(found);
      },
    });
    const print = session.print!;
    expect(await print.check!('engine-1', 2, settings)).toEqual(found);
    expect(await print.check!('engine-1', 0, null)).toEqual(found);
    expect(asked).toEqual([
      { docId: 1, pageId: 22, settings },
      { docId: 1, pageId: 20, settings: null },
    ]);
  });

  it('check：文档不在了、页不存在时拒绝，不问主进程；主进程拒绝时原因交给界面', async () => {
    const asked: PrintCheckParams[] = [];
    const { session } = await attached({
      ...printCommands(),
      printCheck: (params) => {
        asked.push(params);
        return params.pageId === 21
          ? Promise.reject({ code: 1001, message: '这一页读不出来' })
          : Promise.resolve(resultOf());
      },
    });
    const print = session.print!;
    await expect(print.check!('engine-9', 0, settings)).rejects.toThrow(t.print.unavailable);
    await expect(print.check!('engine-1', 9, settings)).rejects.toThrow(t.print.unavailable);
    expect(asked).toEqual([]);
    await expect(print.check!('engine-1', 1, settings)).rejects.toMatchObject({
      message: '这一页读不出来',
    });
  });

  it('check 排在这份文档已经提交的修改后面，查的是改完的样子', async () => {
    const order: string[] = [];
    const { engine, session, editor } = await attached({
      ...printCommands(),
      printCheck: () => {
        order.push('检查');
        return Promise.resolve(resultOf());
      },
    });
    const release = engine.transport.hold(METHOD.EDIT_TRANSFORM);
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: translationMatrix(10, 0) }]);
    await flush();
    const checking = session.print!.check!('engine-1', 0, settings);
    await flush();
    expect(order).toEqual([]);
    release();
    await checking;
    expect(order).toEqual(['检查']);
  });

  it('printCheck 没给时没有 check；打印的其余命令照旧', async () => {
    const { session } = await attached(printCommands());
    expect(session.print).toBeDefined();
    expect(session.print!.check).toBeUndefined();
    expect(session.print!.preview).toBeDefined();
  });

  it('printCheck 没给时拆分完成只说“拆分完成”，不查', async () => {
    const context = await attached(printCommands());
    const reports = reportsOf(context.session);
    splitDone(context, 3);
    await flush();
    expect(status(context.store)).toBe(format(t.split.done, { n: 3 }));
    expect(reports).toEqual([]);
  });

  it('拆分完成后自动一页一页地查（settings 给 null，一次一页），状态栏说进度，查完没问题说通过', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 3);
    await flush();
    expect(status(context.store)).toBe('拆分完成，共 3 页，正在检查条码 0/3…');
    expect(toneOf(context.store)).toBeNull();
    // 新文档是 engine-2（docId 2），按页序一页一页地问
    expect(check.calls).toEqual([{ docId: 2, pageId: 50, settings: null }]);

    await check.answer(0, resultOf(barcodeOf()));
    expect(status(context.store)).toBe('拆分完成，共 3 页，正在检查条码 1/3…');
    expect(check.calls.map((call) => call.pageId)).toEqual([50, 51]);
    await check.answer(1, resultOf(barcodeOf(), barcodeOf()));
    expect(check.calls.map((call) => call.pageId)).toEqual([50, 51, 52]);
    expect(status(context.store)).toBe('拆分完成，共 3 页，正在检查条码 2/3…');
    await check.answer(2, resultOf(barcodeOf()));
    expect(status(context.store)).toBe('拆分完成，共 3 页，条码检查通过（共 4 个条码）');
    // 检查通过是平常的结果，不用“要注意”的色调
    expect(toneOf(context.store)).toBeNull();
    expect(check.calls).toHaveLength(3);
    expect(reports).toEqual([]);
    // 检查是后台的：新文档已经打开、可以编辑
    expect(context.store.getState().documents['engine-2']).toBeDefined();
    expect(context.store.getState().runningJob).toBeNull();
  });

  it('查完一个条码也没有：状态栏说没有找到条码，不弹对话框', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 2);
    await flush();
    await check.answer(0, resultOf());
    await check.answer(1, resultOf());
    expect(status(context.store)).toBe('拆分完成，共 2 页，没有找到条码');
    expect(toneOf(context.store)).toBeNull();
    expect(reports).toEqual([]);
  });

  it('有问题：状态栏说有几个条码可能扫不出，通知外壳弹结果；清单里的页是页序，不是 pageId', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 3);
    await flush();
    await check.answer(0, resultOf(barcodeOf()));
    await check.answer(1, resultOf(unreadable({ text: 'B' }), unreadable({ text: 'C' })));
    await check.answer(2, resultOf());
    expect(status(context.store)).toBe('拆分完成，共 3 页，有 2 个条码可能扫不出');
    // 查出问题的这一条用“要注意”的色调，不是表示成功的绿色
    expect(toneOf(context.store)).toBe('warning');
    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report.documentId).toBe('engine-2');
    expect(report.summary).toMatchObject({ barcodes: 3, problems: 2, failedPages: 0 });
    expect(report.summary.issues.map((issue) => issue.page)).toEqual([1, 1]);
    expect(
      report.summary.issues.map((issue) => issue.kind === 'barcode' && issue.barcode.text),
    ).toEqual(['B', 'C']);
  });

  it('拆出来的页还是没换内容的模板：状态栏和对话框里都说', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    const params = { ...componentDefaults('code128'), content: '{箱号}' };
    const code: FakeObject = {
      id: 1,
      kind: 'form',
      bbox: [0, 0, 50, 20],
      comp: { type: 'code128', params },
    };
    const pages = [plainPage(50), plainPage(51, [code])];
    const document = context.engine.open('未命名-2.pdf', pages, true);
    const done = { jobId: 12, kind: 'splitGrid', document, pages: pages.length };
    context.engine.transport.emit(EVENT.JOB_DONE, done);
    await flush();
    await check.answer(0, resultOf());
    const placeholders = context.engine.placeholdersOnPage(document.docId, 51);
    await check.answer(1, { ...resultOf(barcodeOf()), placeholders });
    expect(status(context.store)).toBe('拆分完成，共 2 页，有 1 页是还没换内容的模板');
    expect(toneOf(context.store)).toBe('warning');
    expect(reports).toHaveLength(1);
    expect(reports[0]!.summary).toMatchObject({ barcodes: 1, problems: 0, templatePages: 1 });
    expect(reports[0]!.summary.issues).toMatchObject([
      { kind: 'template', page: 1, names: ['箱号'], withBarcodes: true },
    ]);
  });

  it('有的页没检查成：状态栏和对话框里都算问题，原因照引擎给的', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 2);
    await flush();
    await check.answer(0, new Error('引擎正忙'));
    await check.answer(1, resultOf(unreadable()));
    expect(status(context.store)).toBe(
      '拆分完成，共 2 页，有 1 个条码可能扫不出，另有 1 页没有检查成',
    );
    expect(toneOf(context.store)).toBe('warning');
    expect(reports[0]!.summary.issues).toMatchObject([
      { kind: 'failed', page: 0, reason: '引擎正忙' },
      { kind: 'barcode', page: 1 },
    ]);
  });

  it('只有没检查成的页：状态栏说有几页没有检查成，也弹结果', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 1);
    await flush();
    await check.answer(0, new Error('读不出'));
    expect(status(context.store)).toBe('拆分完成，共 1 页，有 1 页没有检查成');
    expect(toneOf(context.store)).toBe('warning');
    expect(reports).toHaveLength(1);
  });

  it('超过 200 页不查：状态栏说页数较多没有自动检查，打印时会检查', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 201);
    await flush();
    expect(status(context.store)).toBe(
      '拆分完成，共 201 页。页数较多，没有自动检查条码，打印时会检查',
    );
    expect(toneOf(context.store)).toBeNull();
    expect(check.calls).toEqual([]);
    expect(reports).toEqual([]);
    expect(context.store.getState().documents['engine-2']).toBeDefined();
  });

  it('恰好 200 页还是查', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    splitDone(context, 200);
    await flush();
    expect(status(context.store)).toBe('拆分完成，共 200 页，正在检查条码 0/200…');
    expect(check.calls).toHaveLength(1);
  });

  it('批量生成、打印做完不查条码，状态栏照旧', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck, ...printCommands() });
    const pages = [plainPage(50)];
    const document = context.engine.open('批量.pdf', pages, true);
    context.engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 5,
      kind: 'batchSerial',
      document,
      pages: 1,
    });
    await flush();
    expect(status(context.store)).toBe(format(t.batch.done, { n: 1 }));
    context.engine.transport.emit(EVENT.JOB_DONE, {
      jobId: 6,
      kind: 'print',
      document: null,
      pages: 2,
    });
    await flush();
    expect(status(context.store)).toBe(format(t.print.done, { n: 2 }));
    expect(check.calls).toEqual([]);
  });

  it('查的过程中这个文档被关掉：悄悄停掉，不再发请求，也不弹结果', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 3);
    await flush();
    await check.answer(0, resultOf(unreadable()));
    expect(check.calls).toHaveLength(2);
    context.store.getState().closeDocument('engine-2');
    await flush();
    const message = status(context.store);
    await check.answer(1, resultOf(unreadable()));
    expect(check.calls).toHaveLength(2);
    expect(reports).toEqual([]);
    // 状态栏上也没有再说什么
    expect(status(context.store)).toBe(message);
  });

  it('查的过程中用户又开始了别的任务：悄悄停掉', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 3);
    await flush();
    await check.answer(0, resultOf(unreadable()));
    expect(check.calls).toHaveLength(2);
    context.store.getState().setRunningJob({ jobId: 77, kind: 'print', done: 0, total: 1 });
    await check.answer(1, resultOf(unreadable()));
    expect(check.calls).toHaveLength(2);
    expect(reports).toEqual([]);
    expect(status(context.store)).toBe('拆分完成，共 3 页，正在检查条码 1/3…');
  });

  it('拆分刚完成就有别的任务在跑：不查，状态栏只说拆分完成', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    context.store.getState().setRunningJob({ jobId: 77, kind: 'print', done: 0, total: 1 });
    splitDone(context, 3);
    await flush();
    expect(check.calls).toEqual([]);
    expect(status(context.store)).toBe(format(t.split.done, { n: 3 }));
  });

  it('引擎重启：停掉，不再发请求，也不弹结果', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 2);
    await flush();
    context.engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    await check.answer(0, resultOf(unreadable()));
    expect(check.calls).toHaveLength(1);
    expect(reports).toEqual([]);
  });

  it('会话释放之后：停掉，不再发请求，也不弹结果', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 2);
    await flush();
    context.session.dispose();
    await check.answer(0, resultOf(unreadable()));
    expect(check.calls).toHaveLength(1);
    expect(reports).toEqual([]);
  });

  it('查的是打开那一刻的各页（pageId）：中途删掉一页，清单里的页序按现在的排，删掉的页不在里面', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports = reportsOf(context.session);
    splitDone(context, 3);
    await flush();
    await check.answer(0, resultOf(unreadable({ text: 'A' })));
    // 用户把第 1 页（pageId 50）删了：排在在路上的第 2 页检查后面，下一页的检查又排在删页后面
    const deleting = context.session.deletePages('engine-2', [0]);
    await check.answer(1, resultOf(unreadable({ text: 'B' })));
    await deleting;
    await check.answer(2, resultOf(unreadable({ text: 'C' })));
    expect(check.calls.map((call) => call.pageId)).toEqual([50, 51, 52]);
    const issues = reports[0]!.summary.issues;
    expect(issues.map((issue) => issue.kind === 'barcode' && issue.barcode.text)).toEqual([
      'B',
      'C',
    ]);
    // B 在原来的第 2 页，现在是第 1 页；C 现在是第 2 页
    expect(issues.map((issue) => issue.page)).toEqual([0, 1]);
  });

  it('订阅可以取消，取消之后不再收到结果', async () => {
    const check = controlled();
    const context = await attached({ printCheck: check.printCheck });
    const reports: BarcodeIssueReport[] = [];
    const unsubscribe = context.session.onBarcodeIssues((report) => reports.push(report));
    unsubscribe();
    splitDone(context, 1);
    await flush();
    await check.answer(0, resultOf(unreadable()));
    expect(reports).toEqual([]);
  });
});

describe('EngineSession：最近打开的文档', () => {
  const entry = { id: '0123456789abcdef', name: '提单.pdf', folder: 'D:\\单证', at: 1 };

  it('主进程没给这几条命令时没有这一项', () => {
    expect(setup().session.recent).toBeUndefined();
  });

  it('列表和去掉交给主进程；打开的文档接进来，已经开着的切过去，要密码时（返回 null）什么也不开', async () => {
    const answers: (DocInfo | null)[] = [];
    const calls: unknown[] = [];
    const context = setup({
      recent: {
        documents: () => Promise.resolve([entry]),
        open: (id) => {
          calls.push(['open', id]);
          return Promise.resolve(answers.shift() ?? null);
        },
        remove: (id) => {
          calls.push(['remove', id]);
          return Promise.resolve([]);
        },
      },
    });
    const recent = context.session.recent!;
    expect(await recent.documents()).toEqual([entry]);
    expect(await recent.remove(entry.id)).toEqual([]);
    await recent.open(entry.id);
    await flush();
    expect(context.store.getState().documentOrder).toEqual([]);

    const first = context.engine.open('提单.pdf', [plainPage(30)]);
    answers.push(first);
    await recent.open(entry.id);
    const second = context.engine.open('发票.pdf', [plainPage(31)]);
    answers.push(second, first);
    await recent.open('fedcba9876543210');
    await recent.open(entry.id);
    await flush();
    expect(context.store.getState().documentOrder).toEqual(['engine-1', 'engine-2']);
    expect(context.store.getState().activeDocumentId).toBe('engine-1');
    expect(calls).toEqual([
      ['remove', entry.id],
      ['open', entry.id],
      ['open', entry.id],
      ['open', 'fedcba9876543210'],
      ['open', entry.id],
    ]);
  });

  it('打不开时照主进程说的原因拒绝，什么也不开', async () => {
    const error = { code: ERROR_CODE.E_FILE_NOT_FOUND, message: '找不到这个文件' };
    const context = setup({
      recent: {
        documents: () => Promise.resolve([entry]),
        open: () => Promise.reject(error),
        remove: () => Promise.resolve([]),
      },
    });
    await expect(context.session.recent!.open(entry.id)).rejects.toBe(error);
    expect(context.store.getState().documentOrder).toEqual([]);
  });
});

describe('EngineSession：模板库', () => {
  /** 老版本的主进程给的一项：没有 `builtin`、`overlay` */
  const legacy = {
    id: 'bl',
    name: '提单',
    category: '货代',
    pageCount: 2,
    pageWidth: 595.28,
    pageHeight: 841.89,
    thumbnail: null,
  };
  const carton = {
    id: 'builtin:carton-mark',
    name: '箱唛（主唛、侧唛）',
    category: '标签',
    builtin: true,
    pageCount: 2,
    pageWidth: 283.46,
    pageHeight: 283.46,
    thumbnail: 'AAAA',
  };
  const unused = () => Promise.reject(new Error('这个用例用不到'));
  /** 老主进程不带的字段在会话里补的默认值 */
  const newFields = { folder: null, pending: false, problem: null, locked: false };
  /** 只有“编辑模板”用得上的管理命令 */
  const libraryCommands = (
    extra: Partial<TemplateLibraryCommands> = {},
  ): TemplateLibraryCommands => ({
    folders: () => Promise.resolve([]),
    addFolder: () => Promise.resolve(null),
    removeFolder: () => Promise.resolve([]),
    sharedList: unused,
    preview: unused,
    update: unused,
    remove: unused,
    edit: unused,
    exportTemplate: unused,
    importTemplates: () => Promise.resolve(null),
    ...extra,
  });

  it('list 的结果每一项都带 builtin、overlay：主进程给了就照用，老数据没有就是 false，顺序不变', async () => {
    const { session } = setup({
      listTemplates: () =>
        Promise.resolve([
          carton,
          { ...legacy, builtin: false, overlay: true },
          { ...legacy, id: 'old' },
        ]),
      createDocument: unused,
      storeTemplate: unused,
    });
    const entries = await session.templates!.list();
    expect(entries.map((entry) => [entry.id, entry.builtin, entry.overlay])).toEqual([
      ['builtin:carton-mark', true, false],
      ['bl', false, true],
      ['old', false, false],
    ]);
    // 别的字段原样交给界面
    expect(entries[0]).toEqual({ ...carton, overlay: false, ...newFields });
    expect(entries[2]).toEqual({
      ...legacy,
      id: 'old',
      builtin: false,
      overlay: false,
      ...newFields,
    });
  });

  it('主进程给了 folder、pending、problem、locked 就照用', async () => {
    const shared = {
      ...legacy,
      id: 'shared:0123',
      folder: 'shared-01',
      pending: true,
      problem: '打不开这个文件',
      locked: true,
    };
    const { session } = setup({
      listTemplates: () => Promise.resolve([shared]),
      createDocument: unused,
      storeTemplate: unused,
    });
    expect(await session.templates!.list()).toEqual([
      { ...shared, builtin: false, overlay: false },
    ]);
  });

  it('主进程给的 builtin 不是真的布尔（null 之类）：按 false 算，不会把用户的模板当成内置的', async () => {
    const odd = { ...legacy, builtin: null } as unknown as typeof legacy;
    const { session } = setup({
      listTemplates: () => Promise.resolve([odd]),
      createDocument: unused,
      storeTemplate: unused,
    });
    expect((await session.templates!.list()).map((entry) => entry.builtin)).toEqual([false]);
  });

  it('存储为模板返回的那一项也带 builtin、overlay（老数据按 false）', async () => {
    const { session } = await attached({
      listTemplates: () => Promise.resolve([]),
      createDocument: unused,
      storeTemplate: () => Promise.resolve(legacy),
    });
    expect(await session.templates!.store('engine-1', '提单', '货代')).toEqual({
      ...legacy,
      builtin: false,
      overlay: false,
      ...newFields,
    });
  });

  it('存储为模板：存到哪个共享文件夹、换不换掉原来的交给主进程，没给就是“我的模板”、不换', async () => {
    const calls: unknown[][] = [];
    const { session } = await attached({
      listTemplates: () => Promise.resolve([]),
      createDocument: unused,
      storeTemplate: (...args) => {
        calls.push(args);
        return Promise.resolve(legacy);
      },
    });
    await session.templates!.store('engine-1', '提单', '货代');
    await session.templates!.store('engine-1', '提单', '', { folder: 'shared-01', replace: true });
    expect(calls).toEqual([
      [1, '提单', '货代', null, false],
      [1, '提单', '', 'shared-01', true],
    ]);
  });

  it('主进程没给管理模板的命令时，模板库只能列、新建、存', () => {
    const { session } = setup({
      listTemplates: () => Promise.resolve([]),
      createDocument: unused,
      storeTemplate: unused,
    });
    expect(session.templates!.library).toBeUndefined();
    expect(session.templates!.recentTemplates).toBeUndefined();
  });

  it('最近使用的模板编号原样交给界面', async () => {
    const { session } = setup({
      listTemplates: () => Promise.resolve([]),
      createDocument: unused,
      storeTemplate: unused,
      recentTemplates: () => Promise.resolve(['builtin:carton-mark', 'box']),
    });
    expect(await session.templates!.recentTemplates!()).toEqual(['builtin:carton-mark', 'box']);
  });

  it('从内置模板新建：编号原样交给主进程，新建出来的文档接进来打开', async () => {
    const sources: NewDocumentSource[] = [];
    const context = setup({
      listTemplates: () => Promise.resolve([carton]),
      createDocument: (source) => {
        sources.push(source);
        return Promise.resolve(context.engine.open('未命名-1.pdf', [plainPage(30), plainPage(31)]));
      },
      storeTemplate: unused,
    });
    await context.session.templates!.create({ kind: 'template', id: 'builtin:carton-mark' });
    await flush();
    expect(sources).toEqual([{ kind: 'template', id: 'builtin:carton-mark' }]);
    expect(context.store.getState().documentOrder).toEqual(['engine-1']);
    expect(context.snapshot().pages).toHaveLength(2);
  });

  it('管理模板的结果每一项也补上默认值', async () => {
    const entry = { ...legacy, id: 'shared:1' };
    const filled = { ...entry, builtin: false, overlay: false, ...newFields };
    const result = { imported: [entry], failures: [{ name: '坏.pdf', message: '不是 PDF' }] };
    const { session } = setup({
      listTemplates: () => Promise.resolve([]),
      createDocument: unused,
      storeTemplate: unused,
      templateLibrary: libraryCommands({
        sharedList: () => Promise.resolve({ templates: [entry], truncated: true }),
        preview: () => Promise.resolve(entry),
        update: () => Promise.resolve(entry),
        importTemplates: () => Promise.resolve(result),
        importDropped: () => Promise.resolve(result),
      }),
    });
    const library = session.templates!.library!;
    expect(await library.sharedList('shared-01')).toEqual({
      templates: [filled],
      truncated: true,
    });
    expect(await library.preview('shared:1')).toEqual(filled);
    expect(await library.update('shared:1', '名', '类')).toEqual(filled);
    const imported = { imported: [filled], failures: result.failures };
    expect(await library.importTemplates()).toEqual(imported);
    expect(await library.importDropped!([new File([], 'a.pdf')])).toEqual(imported);
  });

  it('编辑模板：打开的文档接进来，带着“这是模板”；要密码时（返回 null）什么也不开', async () => {
    const answers: (DocInfo | null)[] = [null];
    const context = await attached({
      listTemplates: () => Promise.resolve([]),
      createDocument: unused,
      storeTemplate: unused,
      templateLibrary: libraryCommands({ edit: () => Promise.resolve(answers.shift() ?? null) }),
    });
    const library = context.session.templates!.library!;
    await library.edit('shared:1');
    await flush();
    expect(context.store.getState().documentOrder).toEqual(['engine-1']);

    const info = context.engine.open('箱唛.pdf', [plainPage(30)]);
    answers.push({ ...info, template: { name: '箱唛', shared: true } });
    await library.edit('shared:1');
    await flush();
    expect(context.store.getState().documentOrder).toEqual(['engine-1', 'engine-2']);
    expect(context.store.getState().documents['engine-2']!.template).toEqual({
      name: '箱唛',
      shared: true,
    });
    expect(context.store.getState().documents['engine-1']!.template).toBeUndefined();
  });

  it('开着的是模板：打开时记下，引擎重启接回来照新的，另存为以后是普通文档', async () => {
    const answer: { path: string | null } = { path: null };
    const context = setup({
      saveDocumentAs: (docId) =>
        Promise.resolve(context.engine.save({ docId, path: answer.path! })),
    });
    const template = { name: '箱唛', shared: false };
    context.open.push({ ...context.engine.open('template.pdf', fourPages()), template });
    await context.session.attach();
    await flush();
    const flag = (id = 'engine-1') => context.store.getState().documents[id]!.template;
    expect(flag()).toEqual(template);

    const [restored] = context.engine.restart([{ name: 'template.pdf', pages: fourPages() }]);
    context.engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: [restored!.docId],
      docs: [{ ...restored!, template: { name: '箱唛', shared: true } }],
    });
    await flush();
    expect(flag()).toEqual({ name: '箱唛', shared: true });

    answer.path = 'C:\\docs\\另存.pdf';
    expect(await context.session.saveDocument('engine-1', true)).toBe(true);
    await flush();
    expect(flag()).toBeUndefined();
    expect(context.store.getState().statusMessage?.text).toBe(
      format(t.host.saved, { name: '另存.pdf' }),
    );
  });

  it('共享文件夹增减了、另存进共享文件夹：开着的文档是不是模板照主进程现在说的', async () => {
    const folder = { id: 'shared-01', path: 'C:\\docs', name: 'docs' };
    const picked: (typeof folder)[][] = [[folder]];
    const context = setup({
      listTemplates: () => Promise.resolve([]),
      createDocument: unused,
      storeTemplate: unused,
      templateLibrary: libraryCommands({
        addFolder: () => Promise.resolve(picked.shift() ?? null),
        removeFolder: () => Promise.resolve([]),
      }),
      saveDocumentAs: (docId) =>
        Promise.resolve(context.engine.save({ docId, path: 'C:\\docs\\另存.pdf' })),
    });
    const info = context.engine.open('箱唛.pdf', fourPages());
    context.open.push(info);
    await context.session.attach();
    await flush();
    const library = context.session.templates!.library!;
    const flag = () => context.store.getState().documents['engine-1']!.template;
    const template = { name: '箱唛', shared: true };

    context.open[0] = { ...info, template };
    expect(await library.addFolder()).toEqual([folder]);
    expect(flag()).toEqual(template);
    context.open[0] = info;
    // 取消了选文件夹：什么也没变，不用再问
    expect(await library.addFolder()).toBeNull();
    expect(flag()).toEqual(template);
    expect(await library.removeFolder('shared-01')).toEqual([]);
    expect(flag()).toBeUndefined();

    const moved = { name: '另存', shared: true };
    context.open[0] = { ...info, path: 'C:\\docs\\另存.pdf', template: moved };
    expect(await context.session.saveDocument('engine-1', true)).toBe(true);
    await flush();
    expect(flag()).toEqual(moved);
  });

  it('保存模板：状态栏说“模板「名称」已更新”', async () => {
    const context = setup();
    context.open.push({
      ...context.engine.open('箱唛.pdf', fourPages()),
      template: { name: '箱唛', shared: false },
    });
    await context.session.attach();
    await flush();
    expect(await context.session.saveDocument('engine-1', false)).toBe(true);
    await flush();
    expect(context.store.getState().statusMessage?.text).toBe('模板「箱唛」已更新');
    expect(context.store.getState().documents['engine-1']!.template).toEqual({
      name: '箱唛',
      shared: false,
    });
  });
});

describe('EngineSession：套打模板', () => {
  const basePage: OverlayBasePage = {
    pageCount: 2,
    page: 0,
    pageWidth: 300,
    pageHeight: 440,
    sizeGuessed: false,
    width: 30,
    height: 44,
    png: 'AAAA',
  };
  /** 套打底图：铺满页面的一张图，上面再放一个路径 */
  const backdropPage = () =>
    plainPage(40, [
      { id: 1, kind: 'image', bbox: [0, 0, 300, 440], backdrop: true },
      { id: 2, kind: 'path', bbox: [10, 10, 60, 30] },
    ]);
  const unused = () => Promise.reject(new Error('这个用例用不到'));

  it('三个主进程命令都给了才有套打；选文件、换页原样交给主进程，出错照样拒绝', async () => {
    const pages: number[] = [];
    const { session } = setup({
      pickOverlayBase: () => Promise.resolve({ name: '提单.pdf', first: basePage }),
      overlayBasePage: (page) => {
        pages.push(page);
        return Promise.reject({ code: ERROR_CODE.E_INVALID_ARGUMENT, message: '页码超出范围' });
      },
      createOverlay: unused,
    });
    expect(await session.overlay!.pickBase()).toEqual({ name: '提单.pdf', first: basePage });
    await expect(session.overlay!.basePage(1)).rejects.toMatchObject({ message: '页码超出范围' });
    expect(pages).toEqual([1]);

    for (const missing of [
      { pickOverlayBase: unused, overlayBasePage: unused },
      { pickOverlayBase: unused, createOverlay: unused },
      { overlayBasePage: unused, createOverlay: unused },
    ]) {
      expect(setup(missing).session.overlay).toBeUndefined();
    }
  });

  it('新建出来的文档接进来打开；底图对象锁定、点不到，名字是“套打底图”', async () => {
    const cuts: OverlayBaseCut[] = [];
    const context = setup({
      pickOverlayBase: unused,
      overlayBasePage: unused,
      createOverlay: (cut) => {
        cuts.push(cut);
        return Promise.resolve(context.engine.open('未命名-1.pdf', [backdropPage()]));
      },
    });
    const cut: OverlayBaseCut = { page: 1, crop: [0, 0, 300, 440], scale: 1.012 };
    await context.session.overlay!.create(cut);
    await flush();
    expect(cuts).toEqual([cut]);
    expect(context.store.getState().activeDocumentId).toBe('engine-1');
    const [backdrop, path] = context.objects(0);
    expect(backdrop).toMatchObject({
      name: t.overlay.backdropName,
      backdrop: true,
      locked: true,
      pickable: false,
    });
    expect(path).not.toHaveProperty('backdrop');
  });

  it('有底图的文档把后面没翻到的页也一页一页取完：“填写”页要看全部字段', async () => {
    const context = setup();
    const form = (pageId: number, id: number) =>
      plainPage(pageId, [
        { id, kind: 'image', bbox: [0, 0, 300, 440], backdrop: true },
        { id: id + 1, kind: 'path', bbox: [10, 10, 60, 30] },
      ]);
    context.open.push(
      context.engine.open(
        '套打.pdf',
        [40, 41, 42, 43].map((p, i) => form(p, i * 2)),
      ),
    );
    await context.session.attach();
    await flush();
    await flush();
    expect([0, 1, 2, 3].map((page) => context.objects(page).length)).toEqual([2, 2, 2, 2]);
    const listed = context.engine.transport
      .sent<{ pageId: number }>(METHOD.OBJ_LIST)
      .map((p) => p.pageId);
    // 每页只取一次
    expect([...listed].sort()).toEqual([40, 41, 42, 43]);
  });

  it('假引擎和真引擎一样：改底图的命令报锁定、文档不变；别的对象调不到它下面', async () => {
    const engine = new FakeEngine();
    const { docId } = engine.open('套打.pdf', [backdropPage()]);
    const call = <R>(method: string, params: object) => engine.transport.request<R>(method, params);
    const version = engine.version(docId);
    const locked = { code: ERROR_CODE.E_OBJECT_LOCKED };
    await expect(
      call(METHOD.EDIT_DELETE, { docId, baseVersion: version, ids: [1] }),
    ).rejects.toMatchObject(locked);
    await expect(
      call(METHOD.EDIT_TRANSFORM, {
        docId,
        baseVersion: version,
        ids: [2, 1],
        matrix: [1, 0, 0, 1, 5, 5],
      }),
    ).rejects.toMatchObject(locked);
    expect(engine.version(docId)).toBe(version);
    expect(engine.page(docId, 40).objects.map((o) => o.id)).toEqual([1, 2]);

    await call(METHOD.EDIT_Z_ORDER, { docId, baseVersion: version, ids: [2], op: 'back' });
    expect(engine.page(docId, 40).objects.map((o) => o.id)).toEqual([1, 2]);
    const kinds = await call<OcrPageKindsResult>(METHOD.OCR_PAGE_KINDS, { docId, pageIds: [40] });
    expect(kinds.pages).toEqual([{ pageId: 40, kind: 'regular' }]);
  });
});

describe('EngineSession：关于和诊断包', () => {
  const about = { name: 'MagPDF', version: '1.0.0', copyright: 'MagPDF' };
  const preview = { items: [{ name: '运行日志', detail: '1 个文件', bytes: 10 }] };

  /** 五个主进程命令，记下收到的参数。 */
  function commands() {
    const previews: (number | null)[] = [];
    const exports: (number | null)[] = [];
    const reveals: number[] = [];
    const options: Partial<EngineSessionOptions> = {
      aboutInfo: () => Promise.resolve(about),
      thirdPartyLicenses: () => Promise.resolve('许可全文'),
      diagnosticsPreview: (docId) => {
        previews.push(docId);
        return Promise.resolve(preview);
      },
      diagnosticsExport: (attachDocId) => {
        exports.push(attachDocId);
        return Promise.resolve({ saved: true, bytes: 99 });
      },
      revealDiagnostics: () => {
        reveals.push(1);
        return Promise.resolve();
      },
    };
    return { options, previews, exports, reveals };
  }

  it('五个命令都给了才有诊断包；少一个就没有', () => {
    const { options } = commands();
    expect(setup(options).session.diagnostics).toBeDefined();
    for (const missing of [
      'aboutInfo',
      'thirdPartyLicenses',
      'diagnosticsPreview',
      'diagnosticsExport',
      'revealDiagnostics',
    ] as const) {
      const rest = { ...options };
      delete rest[missing];
      expect(setup(rest).session.diagnostics, `少了 ${missing}`).toBeUndefined();
    }
    expect(setup().session.diagnostics).toBeUndefined();
  });

  it('关于的内容、第三方许可原样来自主进程', async () => {
    const { options } = commands();
    const { session } = setup(options);
    expect(await session.diagnostics!.about()).toEqual(about);
    expect(await session.diagnostics!.thirdPartyLicenses()).toBe('许可全文');
  });

  it('界面里的文档 id 换成引擎的文档编号再交给主进程；没有当前文档、不认得的文档时是 null', async () => {
    const { options, previews, exports } = commands();
    const { session } = await attached(options);
    expect(await session.diagnostics!.preview('engine-1')).toEqual(preview);
    await session.diagnostics!.preview(null);
    await session.diagnostics!.preview('mock-1');
    expect(previews).toEqual([1, null, null]);
    expect(await session.diagnostics!.export('engine-1')).toEqual({ saved: true, bytes: 99 });
    await session.diagnostics!.export(null);
    await session.diagnostics!.export('nope');
    expect(exports).toEqual([1, null, null]);
  });

  it('打开所在文件夹交给主进程；主进程拒绝时原样拒绝', async () => {
    const { options, reveals } = commands();
    const { session } = setup(options);
    await session.diagnostics!.reveal();
    expect(reveals).toEqual([1]);
    const failing = setup({
      ...options,
      revealDiagnostics: () => Promise.reject(new Error('还没有导出过诊断包')),
    });
    await expect(failing.session.diagnostics!.reveal()).rejects.toThrow('还没有导出过诊断包');
  });
});

describe('EngineSession：删除的结果（保存前删隐藏对象要知道删掉了没有）', () => {
  /** 记下删除的回话：`done` 记成“删掉了”，`failed` 记原因。 */
  function listening() {
    const heard: string[] = [];
    return {
      heard,
      feedback: {
        done: () => heard.push('删掉了'),
        failed: (message: string) => heard.push(message),
      },
    };
  }

  it('引擎删掉了才叫 done', async () => {
    const { engine, editor } = await attached();
    const { heard, feedback } = listening();
    const release = engine.transport.hold(METHOD.EDIT_DELETE);
    editor.deleteObjects(['p0-3'], undefined, feedback);
    await flush();
    expect(heard).toEqual([]);
    release();
    await flush();
    expect(heard).toEqual(['删掉了']);
  });

  it('引擎不收时叫 failed，带上原因，不另弹框', async () => {
    const { engine, editor, notices } = await attached();
    // 这一页其实通不过保真校验，界面还不知道
    Object.assign(engine.page(1, 20), { overlayOnly: true });
    const { heard, feedback } = listening();
    editor.deleteObjects(['p0-3'], undefined, feedback);
    await flush();
    expect(heard).toEqual(['页面保真校验未通过，只能叠加内容']);
    expect(notices).toEqual([]);
  });

  it('界面已经知道这一页改不了原有对象：不发请求，直接叫 failed', async () => {
    const { engine, editor } = await attached();
    Object.assign(engine.page(1, 20), { overlayOnly: true, checked: true });
    engine.transport.emit(EVENT.FIDELITY_RESULT, {
      docId: 1,
      pageId: 20,
      status: 'overlayOnly',
      reason: FAKE_OVERLAY_REASON,
    });
    const { heard, feedback } = listening();
    editor.deleteObjects(['p0-3'], undefined, feedback);
    await flush();
    expect(heard).toEqual([t.host.cannotEdit]);
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([]);
  });
});

describe('EngineSession：参考线跟着页走', () => {
  const guides = (store: ReturnType<typeof createEditorStore>, key: number) =>
    store.getState().documents['engine-1']!.guides?.get(key);

  it('页面记着引擎的页面编号；旋转、裁剪时参考线跟着内容走，撤销转回来', async () => {
    const { engine, store, session, editor, snapshot } = await attached();
    expect(snapshot().pages.map((page) => page.key)).toEqual([20, 21, 22, 23]);
    store.getState().addGuide('engine-1', 20, 'x', 30);

    await session.rotatePages('engine-1', [0], 90);
    await flush();
    // 页面坐标顺时针转 90°：竖线 x = 30 成了横线 y = 30
    expect(guides(store, 20)).toMatchObject([{ axis: 'y', position: 30 }]);
    editor.undo();
    await flush();
    expect(guides(store, 20)).toMatchObject([{ axis: 'x', position: 30 }]);

    editor.cropPage!(0, { x: 10, y: 20, width: 200, height: 300 });
    await session.waitForEdits('engine-1');
    await flush();
    expect(guides(store, 20)).toMatchObject([{ axis: 'x', position: 20 }]);
    // 不算改文档
    expect(engine.version(1)).toBe(3);
  });

  it('调页面顺序时参考线跟着页走；引擎重启以后按页的先后换到新编号上', async () => {
    const { engine, store, session, snapshot } = await attached();
    store.getState().addGuide('engine-1', 21, 'y', 12);
    expect(await session.movePages('engine-1', [1], 3)).toBe(true);
    expect(snapshot().pages[3]!.key).toBe(21);
    expect(guides(store, 21)).toHaveLength(1);

    const pages = fourPages().map((page, i) => ({ ...page, pageId: 40 + i }));
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const restored = engine.restart([{ name: '提单.pdf', pages }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    // 挪过以后它在最后一页：新引擎的第 4 页编号是 43
    expect(guides(store, 43)).toMatchObject([{ axis: 'y', position: 12 }]);
    expect(guides(store, 21)).toBeUndefined();
    expect(snapshot().pages.map((page) => page.key)).toEqual([40, 41, 42, 43]);
  });
});
