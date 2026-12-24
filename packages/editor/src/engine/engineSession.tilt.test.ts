import { ERROR_CODE, EVENT, METHOD } from '@magpdf/protocol';
import type { OcrPageParams, PageDeskewParams, PageRotateParams } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakePage } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 一页扫描图：`upright` 是内容照哪个旋转看是正的，`skew` 是歪的角度 */
function scan(pageId: number, extra: Partial<FakePage> = {}): FakePage {
  return {
    pageId,
    width: 300,
    height: 400,
    rotate: 0,
    cropBox: [0, 0, 300, 400],
    objects: [],
    kind: 'scan',
    upright: 0,
    ...extra,
  };
}

interface Options {
  /** 应答比 `doc.changed` 先到 */
  readonly eventFirst?: boolean;
  /** 打开后不自动识别扫描页 */
  readonly manual?: boolean;
  /** 接进会话之前摆好引擎（扣住应答、换应答方式） */
  readonly arrange?: (engine: FakeEngine) => void;
}

/** 接进一份扫描件（页的 pageId 从 20 起的几页），默认后台自动识别完。 */
async function attached(pages: readonly FakePage[], options: Options = {}) {
  const engine = new FakeEngine();
  engine.eventFirst = options.eventFirst ?? true;
  const store = createEditorStore();
  if (options.manual) store.getState().setSettings({ ...DEFAULT_SETTINGS, ocrAutoStart: false });
  const info = engine.open('扫描件.pdf', pages);
  options.arrange?.(engine);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await flush();
  const doc = () => store.getState().documents['engine-1']!;
  /** 每页认出的方向 */
  const tilts = () =>
    doc().snapshot.pages.map((_, index) => {
      const state = doc().ocr?.[index];
      if (state?.status !== 'done') return state?.status ?? '没识别';
      return { turn: state.turn, skew: state.skew };
    });
  const status = () => store.getState().statusMessage?.text;
  const rotations = () => engine.transport.sent<PageRotateParams>(METHOD.PAGE_ROTATE);
  const deskews = () => engine.transport.sent<PageDeskewParams>(METHOD.PAGE_DESKEW);
  const recognized = () =>
    engine.transport.sent<OcrPageParams>(METHOD.OCR_PAGE).map((params) => params.pageId);
  return { engine, store, session, doc, tilts, status, rotations, deskews, recognized };
}

const upright = { turn: undefined, skew: undefined };

describe('EngineSession：放倒的扫描页', () => {
  it('识别结果带上要转的角度和歪的角度，正着的不带', async () => {
    const { tilts } = await attached([scan(20, { upright: 90 }), scan(21, { skew: 1.4 })]);
    expect(tilts()).toEqual([
      { turn: 90, skew: undefined },
      { turn: undefined, skew: 1.4 },
    ]);
  });

  it('全部转正：角度一样的几页一条命令、一步撤销，转完重新识别', async () => {
    const { session, doc, tilts, rotations, recognized, status } = await attached([
      scan(20, { upright: 90 }),
      scan(21),
      scan(22, { upright: 90 }),
    ]);
    await session.turnPages('engine-1', [0, 2]);
    await flush();
    expect(rotations()).toEqual([{ docId: 1, baseVersion: 0, pageIds: [20, 22], angle: 90 }]);
    expect(tilts()).toEqual([upright, upright, upright]);
    expect(recognized()).toEqual([20, 21, 22, 20, 22]);
    expect(doc().history).toEqual([t.history.opened, '旋转 2 页']);
    // 角度一样的不用提撤几次
    expect(status()).toBeUndefined();
  });

  it('角度不一样的分几次转，状态栏说要撤几次', async () => {
    const { session, tilts, rotations, status, doc } = await attached([
      scan(20, { upright: 90 }),
      scan(21, { upright: 180 }),
      scan(22, { upright: 90 }),
    ]);
    await session.turnPages('engine-1', [0, 1, 2]);
    await flush();
    expect(rotations().map(({ pageIds, angle }) => ({ pageIds, angle }))).toEqual([
      { pageIds: [20, 22], angle: 90 },
      { pageIds: [21], angle: 180 },
    ]);
    expect(tilts()).toEqual([upright, upright, upright]);
    expect(doc().history).toEqual([t.history.opened, '旋转 2 页', '旋转第 2 页']);
    expect(status()).toBe(format(t.tilt.turnSteps, { n: 2 }));
  });

  it('没认出放倒的页不转', async () => {
    const { session, rotations } = await attached([scan(20), scan(21, { skew: 1.4 })]);
    await session.turnPages('engine-1', [0, 1]);
    expect(rotations()).toEqual([]);
  });

  it('撤销转正以后重新识别，又认出放倒了；重做以后再识别一次', async () => {
    for (const eventFirst of [true, false]) {
      const { session, tilts, doc, recognized } = await attached([scan(20, { upright: 270 })], {
        eventFirst,
      });
      await session.turnPages('engine-1', [0]);
      await flush();
      expect(tilts()).toEqual([upright]);
      const editor = session.documentEditor('engine-1')!;
      editor.undo();
      await flush();
      expect(tilts()).toEqual([{ turn: 270, skew: undefined }]);
      // 原来那个样子识别过：取缓存
      expect(doc().ocr?.[0]).toMatchObject({ status: 'done', cached: true, stale: false });
      editor.redo();
      await flush();
      expect(tilts()).toEqual([upright]);
      expect(recognized()).toEqual([20, 20, 20, 20]);
    }
  });

  it('在历史记录里跳回去也重新识别', async () => {
    const { session, tilts } = await attached([scan(20, { upright: 90 })]);
    await session.turnPages('engine-1', [0]);
    await flush();
    session.documentEditor('engine-1')!.jumpHistory(0);
    await flush();
    expect(tilts()).toEqual([{ turn: 90, skew: undefined }]);
  });

  it('撤销别的修改，没转正过的页不重新识别', async () => {
    const { session, recognized } = await attached([scan(20)]);
    await session.rotatePages('engine-1', [0], 90);
    session.documentEditor('engine-1')!.undo();
    await flush();
    expect(recognized()).toEqual([20]);
  });

  it('点了转正、轮到做之前页面改过了：不做', async () => {
    for (const eventFirst of [true, false]) {
      const { session, rotations, status } = await attached([scan(20, { upright: 90 })], {
        eventFirst,
      });
      const first = session.rotatePages('engine-1', [0], 180);
      await Promise.all([first, session.turnPages('engine-1', [0])]);
      await flush();
      expect(rotations().map(({ angle }) => angle)).toEqual([180]);
      expect(status()).toBe(t.tilt.turnChanged);
    }
  });

  it('点了转正以后页挪了位置：照样转原来那一页', async () => {
    const { session, rotations, doc } = await attached([scan(20, { upright: 90 }), scan(21)]);
    const moved = session.movePages('engine-1', [1], 0);
    await Promise.all([moved, session.turnPages('engine-1', [0])]);
    await flush();
    expect(rotations().map(({ pageIds }) => pageIds)).toEqual([[20]]);
    expect(doc().snapshot.pages.map((page) => page.key)).toEqual([21, 20]);
  });

  it('点了转正以后那一页删掉了：不做', async () => {
    const { session, rotations } = await attached([scan(20, { upright: 90 }), scan(21)]);
    const removed = session.deletePages('engine-1', [0]);
    await Promise.all([removed, session.turnPages('engine-1', [0])]);
    await flush();
    expect(rotations()).toEqual([]);
  });

  it('点了转正以后文档关了：什么也不做', async () => {
    const { session, store, rotations } = await attached([scan(20, { upright: 90 })]);
    const turned = session.turnPages('engine-1', [0]);
    store.getState().closeDocument('engine-1');
    await turned;
    expect(rotations()).toEqual([]);
  });

  it('点了转正以后引擎重启过：不做', async () => {
    const pages = [scan(20, { upright: 90 }), scan(21)];
    const { engine, session, rotations, status } = await attached(pages);
    // 排在前面的那一步一直没应答，引擎换掉时按重启失败
    let drop = () => {};
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) =>
      method === METHOD.PAGE_ROTATE
        ? new Promise((_, reject) => {
            drop = () => reject({ code: ERROR_CODE.E_ENGINE_RESTARTED, message: '引擎正在重启' });
          })
        : handle(method, params);
    void session.rotatePages('engine-1', [1], 90);
    const turned = session.turnPages('engine-1', [0]);
    await flush();
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const restored = engine.restart([{ name: '扫描件.pdf', pages }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    drop();
    await turned;
    await flush();
    expect(rotations().map(({ pageIds }) => pageIds)).toEqual([[21]]);
    expect(status()).toBe(t.tilt.turnChanged);
  });
});

describe('EngineSession：纠偏', () => {
  it('歪的页一条命令、一步撤销，没歪的说一声；纠偏完重新识别', async () => {
    const { session, deskews, doc, tilts, status, recognized } = await attached([
      scan(20, { skew: 1.4 }),
      scan(21),
      scan(22, { skew: -0.8 }),
    ]);
    await session.deskewPages('engine-1', [0, 1, 2]);
    await flush();
    expect(deskews()).toEqual([
      {
        docId: 1,
        baseVersion: 0,
        pages: [
          { pageId: 20, angle: -1.4 },
          { pageId: 22, angle: 0.8 },
        ],
      },
    ]);
    expect(tilts()).toEqual([upright, upright, upright]);
    expect(recognized()).toEqual([20, 21, 22, 20, 22]);
    expect(doc().history).toEqual([t.history.opened, '纠偏']);
    expect(status()).toBe(
      format(t.tilt.doneAndStraight, {
        done: format(t.tilt.doneMany, { n: 2 }),
        straight: format(t.tilt.notSkewed, { pages: format(t.tilt.pages, { pages: '2' }) }),
      }),
    );
  });

  it('撤销纠偏以后重新识别，又认出歪了', async () => {
    for (const eventFirst of [true, false]) {
      const { session, tilts, status } = await attached([scan(20, { skew: 2.5 })], { eventFirst });
      await session.deskewPages('engine-1', [0]);
      await flush();
      expect(tilts()).toEqual([upright]);
      expect(status()).toBe(format(t.tilt.done, { page: 1 }));
      session.documentEditor('engine-1')!.undo();
      await flush();
      expect(tilts()).toEqual([{ turn: undefined, skew: 2.5 }]);
    }
  });

  it('都没歪：只在状态栏说一声', async () => {
    const { session, deskews, status } = await attached([scan(20)]);
    await session.deskewPages('engine-1', [0]);
    expect(deskews()).toEqual([]);
    expect(status()).toBe(
      format(t.tilt.notSkewed, { pages: format(t.tilt.pages, { pages: '1' }) }),
    );
  });

  it('没识别过的页先识别，认出歪了再纠偏', async () => {
    const { session, deskews, recognized, store } = await attached(
      [scan(20, { skew: 1 }), scan(21)],
      { manual: true },
    );
    expect(recognized()).toEqual([]);
    const done = session.deskewPages('engine-1', [0]);
    expect(store.getState().statusMessage?.text).toBe(format(t.tilt.recognizing, { page: 1 }));
    await done;
    await flush();
    expect(deskews().map(({ pages }) => pages)).toEqual([[{ pageId: 20, angle: -1 }]]);
    expect(recognized()).toEqual([20, 20]);
  });

  it('正在识别的那一页等它识别完，不另发一次', async () => {
    let release = () => {};
    const { session, deskews, recognized } = await attached([scan(20, { skew: 1 })], {
      arrange: (engine) => {
        release = engine.transport.hold(METHOD.OCR_PAGE);
      },
    });
    const done = session.deskewPages('engine-1', [0]);
    await flush();
    expect(deskews()).toEqual([]);
    release();
    await done;
    await flush();
    expect(deskews()).toHaveLength(1);
    // 纠偏之前只认了一次（后台自动识别那次），纠偏之后重新识别一次
    expect(recognized()).toEqual([20, 20]);
  });

  it('识别期间文档关了：不纠偏', async () => {
    let release = () => {};
    const { session, store, deskews } = await attached([scan(20, { skew: 1 })], {
      arrange: (engine) => {
        release = engine.transport.hold(METHOD.OCR_PAGE);
      },
    });
    const done = session.deskewPages('engine-1', [0]);
    store.getState().closeDocument('engine-1');
    release();
    await done;
    expect(deskews()).toEqual([]);
  });

  it('有一页识别不出来：一页也不纠偏，说是哪一页', async () => {
    const { session, deskews, status } = await attached(
      [scan(20, { skew: 1 }), scan(21, { skew: 1 })],
      {
        manual: true,
        arrange: (engine) => {
          const handle = engine.transport.handle;
          engine.transport.handle = (method, params) => {
            if (method === METHOD.OCR_PAGE && (params as OcrPageParams).pageId === 21) {
              throw { code: ERROR_CODE.E_OCR_FAILED, message: '这一页太大' };
            }
            return handle(method, params);
          };
        },
      },
    );
    await session.deskewPages('engine-1', [0, 1]);
    await flush();
    expect(deskews()).toEqual([]);
    expect(status()).toBe(format(t.tilt.recognizeFailed, { page: 2, reason: '这一页太大' }));
  });

  it('引擎还不认得 page.deskew：状态栏说做不了，以后不再发', async () => {
    const { session, deskews, status, doc } = await attached([scan(20, { skew: 1 })], {
      arrange: (engine) => {
        const handle = engine.transport.handle;
        engine.transport.handle = (method, params) => {
          if (method !== METHOD.PAGE_DESKEW) return handle(method, params);
          throw {
            code: ERROR_CODE.E_PROTOCOL,
            message: '协议错误',
            data: { detail: `未知方法 ${METHOD.PAGE_DESKEW}` },
          };
        };
      },
    });
    await session.deskewPages('engine-1', [0]);
    expect(status()).toBe(t.tilt.unavailable);
    await session.deskewPages('engine-1', [0]);
    expect(deskews()).toHaveLength(1);
    expect(status()).toBe(t.tilt.unavailable);
    expect(doc().history).toEqual([t.history.opened]);
  });

  it('引擎拒绝（只能添加内容的页）：状态栏照引擎的话说', async () => {
    const { session, status, doc } = await attached([scan(20, { skew: 1, overlayOnly: true })]);
    await session.deskewPages('engine-1', [0]);
    await flush();
    expect(status()).toBe('页面保真校验未通过，只能叠加内容');
    expect(doc().history).toEqual([t.history.opened]);
  });

  it('连点两次只纠偏一次', async () => {
    const { session, deskews } = await attached([scan(20, { skew: 1 })]);
    await Promise.all([session.deskewPages('engine-1', [0]), session.deskewPages('engine-1', [0])]);
    await flush();
    expect(deskews()).toHaveLength(1);
  });

  it('点了纠偏、轮到做之前页面改过了：不做', async () => {
    const { session, deskews, status } = await attached([scan(20, { skew: 1 })]);
    const first = session.rotatePages('engine-1', [0], 90);
    await Promise.all([first, session.deskewPages('engine-1', [0])]);
    await flush();
    expect(deskews()).toEqual([]);
    expect(status()).toBe(t.tilt.changed);
  });
});
