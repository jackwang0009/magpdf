import { ERROR_CODE, EVENT, METHOD } from '@magpdf/protocol';
import type { DocChanged, OcrPageParams, OcrPageResult } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 接进一份两页的文档；`ocr.page` 按 `answer` 应答。 */
async function attached(answer: (params: OcrPageParams) => OcrPageResult) {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const page = (pageId: number) => ({
    pageId,
    width: 300,
    height: 400,
    rotate: 0,
    cropBox: [0, 0, 300, 400] as [number, number, number, number],
    objects: [],
  });
  const info = engine.open('扫描件.pdf', [page(20), page(21)]);
  const handle = engine.transport.handle;
  engine.transport.handle = (method, params) =>
    method === METHOD.OCR_PAGE ? answer(params as OcrPageParams) : handle(method, params);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await flush();
  const ocr = () => store.getState().documents['engine-1']!.ocr ?? {};
  return { engine, store, session, ocr };
}

function result(params: OcrPageParams, version = 0): OcrPageResult {
  return {
    docId: params.docId,
    pageId: params.pageId,
    version,
    language: params.language,
    lines: [
      {
        text: 'B/L NO. MAG123',
        quad: [
          [10, 20],
          [110, 20],
          [110, 34],
          [10, 34],
        ],
        confidence: 0.97,
        lowConfidence: false,
      },
      {
        text: '收货人',
        quad: [
          [10, 40],
          [60, 40],
          [60, 52],
          [10, 52],
        ],
        confidence: 0.6,
        lowConfidence: true,
      },
    ],
  };
}

describe('EngineSession：识别文字', () => {
  it('按页的 pageId 和语言请求 ocr.page，行框换成页面坐标的点，记进 store', async () => {
    const { engine, session, ocr } = await attached((params) => result(params));
    const pending = session.recognizePage('engine-1', 1, 'english');
    expect(ocr()[1]).toEqual({ status: 'running', language: 'english' });
    await pending;
    expect(engine.transport.sent(METHOD.OCR_PAGE)).toEqual([
      { docId: 1, pageId: 21, language: 'english' },
    ]);
    const page = ocr()[1];
    expect(page).toMatchObject({ status: 'done', language: 'english', stale: false });
    expect(page?.status === 'done' && page.lines).toEqual([
      {
        text: 'B/L NO. MAG123',
        quad: [
          { x: 10, y: 20 },
          { x: 110, y: 20 },
          { x: 110, y: 34 },
          { x: 10, y: 34 },
        ],
        confidence: 0.97,
        lowConfidence: false,
      },
      expect.objectContaining({ text: '收货人', lowConfidence: true }),
    ]);
  });

  it('识别失败：原因记在这一页上，不抛出', async () => {
    const { session, ocr } = await attached(() => {
      throw { code: ERROR_CODE.E_OCR_UNAVAILABLE, message: '未找到本机 OCR 模型目录' };
    });
    await session.recognizePage('engine-1', 0, 'mixed');
    expect(ocr()[0]).toEqual({
      status: 'failed',
      language: 'mixed',
      message: '未找到本机 OCR 模型目录',
    });
  });

  it('识别期间这一页改了，或者识别之后才改，结果都标成可能过时；别的页改了不算', async () => {
    const { engine, session, ocr } = await attached((params) => result(params));
    const changed = (pageId: number, version: number) =>
      engine.transport.emit(EVENT.DOC_CHANGED, {
        docId: 1,
        version,
        changes: [{ pageId, added: [], removed: [], modified: [] }],
        pagesChanged: false,
      } satisfies DocChanged);

    const release = engine.transport.hold(METHOD.OCR_PAGE);
    const first = session.recognizePage('engine-1', 0, 'mixed');
    await flush();
    changed(21, 1);
    release();
    await first;
    expect(ocr()[0]).toMatchObject({ status: 'done', stale: false });

    const hold = engine.transport.hold(METHOD.OCR_PAGE);
    const second = session.recognizePage('engine-1', 1, 'mixed');
    await flush();
    changed(21, 2);
    hold();
    await second;
    expect(ocr()[1]).toMatchObject({ status: 'done', stale: true });

    changed(20, 3);
    await flush();
    expect(ocr()[0]).toMatchObject({ status: 'done', stale: true });
  });

  it('文档在识别期间关掉了：结果丢掉', async () => {
    const { engine, store, session } = await attached((params) => result(params));
    const release = engine.transport.hold(METHOD.OCR_PAGE);
    const pending = session.recognizePage('engine-1', 0, 'mixed');
    await flush();
    store.getState().closeDocument('engine-1');
    release();
    await pending;
    expect(store.getState().documents['engine-1']).toBeUndefined();
  });
});
