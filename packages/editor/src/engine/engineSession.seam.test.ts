import { ERROR_CODE, METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SeamSealRequest } from '../document/documentEditor';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import type { HostNotice } from '../shell/editorHost';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakePage } from './fakeEngine';

afterEach(() => {
  vi.restoreAllMocks();
});

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** 只有文件头的 PNG（够假引擎读出宽高），Base64。 */
function png(width: number, height: number): string {
  const header = [0x49, 0x48, 0x44, 0x52];
  return btoa(
    String.fromCharCode(...PNG_SIGNATURE, ...u32(13), ...header, ...u32(width), ...u32(height)),
  );
}

const DATA = png(100, 50);

/** 盖在三页上的请求：右边，宽 90 pt，上下居中。 */
function request(patch: Partial<SeamSealRequest> = {}): SeamSealRequest {
  return {
    pages: [0, 1, 2],
    name: '公章.png',
    data: DATA,
    edge: 'right',
    width: 90,
    top: null,
    ...patch,
  };
}

/** 接进一份三页的文档（300×440），第 1 页上原来有一个路径对象；前两页的对象载入了，第三页没有。 */
async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const pages: FakePage[] = [20, 21, 22].map((pageId, i) => ({
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects: i === 0 ? [{ id: 1, kind: 'path', bbox: [10, 10, 60, 60] }] : [],
  }));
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
  const snapshot = () => store.getState().documents['engine-1']!.snapshot;
  const objects = (page: number) => snapshot().pages[page]!.objects;
  const object = (id: string) => {
    const found = snapshot()
      .pages.flatMap((page) => page.objects)
      .find((o) => o.id === id);
    if (!found) throw new Error(`没有对象 ${id}`);
    return found;
  };
  /** 这一页上骑缝章的分片 */
  const parts = (page: number) => objects(page).filter((o) => o.image?.seam !== undefined);
  return { engine, store, session, editor, notices, snapshot, objects, object, parts };
}

describe('EngineSession：盖骑缝章', () => {
  it('发 comp.placeSeamSeal：页序号换成页编号，不给 top 就不带；回来的分片带着第几条，第 1 页那一条选中', async () => {
    const { engine, editor, store, object, parts } = await attached();
    const done = vi.fn();
    const failed = vi.fn();
    editor.placeSeamSeal!(request(), { done, failed });
    await flush();

    const sent = engine.transport.sent<Record<string, unknown>>(METHOD.COMP_PLACE_SEAM_SEAL);
    expect(sent).toEqual([
      {
        docId: 1,
        baseVersion: 0,
        pageIds: [20, 21, 22],
        name: '公章.png',
        data: DATA,
        edge: 'right',
        width: 90,
      },
    ]);
    expect(sent[0]).not.toHaveProperty('top');
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith({ pages: 3 });
    expect(failed).not.toHaveBeenCalled();

    // 分片随对象列表回来（第三页没载入，不在列表里）：每一条是图片印章，带着第几条、一共几条
    expect(parts(0)).toHaveLength(1);
    expect(parts(1)).toHaveLength(1);
    expect(object('p0-2')).toMatchObject({
      type: 'image',
      image: { kind: 'seal', opacity: 0.95, seam: { index: 1, count: 3 } },
    });
    expect(object('p1-3').image?.seam).toMatchObject({ index: 2, count: 3 });
    expect(object('p0-2').image?.seam?.group).toBe(object('p1-3').image?.seam?.group);
    // 盖好之后选中第一个页上的那一条
    expect(store.getState().documents['engine-1']!.selection).toEqual(['p0-2']);
  });

  it('给了边和距页面顶部：照样发给引擎', async () => {
    const { engine, editor } = await attached();
    editor.placeSeamSeal!(request({ edge: 'left', top: mmToPt(30), pages: [1, 2] }));
    await flush();
    expect(engine.transport.sent(METHOD.COMP_PLACE_SEAM_SEAL)).toMatchObject([
      { pageIds: [21, 22], edge: 'left', top: mmToPt(30) },
    ]);
  });

  it('页挪过位置之后，页序号对的是现在这个位置上的页', async () => {
    const { engine, editor, session } = await attached();
    // 第 3 页挪到最前面：现在的顺序是 22、20、21
    expect(await session.movePages('engine-1', [2], 0)).toBe(true);
    await flush();
    editor.placeSeamSeal!(request({ pages: [0, 1] }));
    await flush();
    expect(engine.transport.sent(METHOD.COMP_PLACE_SEAM_SEAL)).toMatchObject([
      { pageIds: [22, 20] },
    ]);
  });

  it('页序号对不上页（页数变少了、页还没准备好）：不发命令，说页还没准备好', async () => {
    const { engine, editor } = await attached();
    const failed = vi.fn();
    editor.placeSeamSeal!(request({ pages: [0, 9] }), { failed });
    await flush();
    expect(failed).toHaveBeenCalledWith(t.host.pageNotReady);
    expect(engine.transport.sent(METHOD.COMP_PLACE_SEAM_SEAL)).toEqual([]);
  });

  it('引擎拒绝：5001 的原因在 data.checks[0].message 里，交给 failed，不弹框；别的错误照原样', async () => {
    const { engine, editor, notices } = await attached();
    const original = engine.transport.handle;
    let thrown: unknown;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.COMP_PLACE_SEAM_SEAL) throw thrown;
      return original(method, params);
    };
    const refuse = async (error: unknown) => {
      thrown = error;
      const done = vi.fn();
      const failed = vi.fn();
      editor.placeSeamSeal!(request(), { done, failed });
      await flush();
      expect(done).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledTimes(1);
      return failed.mock.calls[0]![0] as string;
    };
    const checks = (message: unknown) => ({
      code: ERROR_CODE.E_COMP_INVALID,
      message: '组件参数不合法',
      data: { checks: [{ severity: 'error', key: 'pages', message }] },
    });

    expect(await refuse(checks('页数太多，每一条不到 0.5 mm'))).toBe('页数太多，每一条不到 0.5 mm');
    // 没有说明、不是字符串、没有 checks：留着引擎给的 message
    expect(await refuse(checks(''))).toBe('组件参数不合法');
    expect(await refuse(checks(42))).toBe('组件参数不合法');
    expect(
      await refuse({ code: ERROR_CODE.E_COMP_INVALID, message: '组件参数不合法', data: {} }),
    ).toBe('组件参数不合法');
    expect(
      await refuse({
        code: ERROR_CODE.E_INVALID_ARGUMENT,
        message: '参数不合法',
        data: { checks: [{ message: '不该用这一句' }] },
      }),
    ).toBe('参数不合法');
    expect(notices).toEqual([]);
  });

  it('没给回调时拒绝由宿主弹框，写的是引擎说的原因', async () => {
    // 修改命令失败时会往控制台记一笔，这里不让它混进测试输出
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { engine, editor, notices } = await attached();
    const original = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.COMP_PLACE_SEAM_SEAL) {
        throw {
          code: ERROR_CODE.E_COMP_INVALID,
          message: '组件参数不合法',
          data: {
            checks: [{ severity: 'error', key: 'src', message: '印章图片太小，切不成 3 条' }],
          },
        };
      }
      return original(method, params);
    };
    editor.placeSeamSeal!(request());
    await flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'error',
      message: format(t.host.editFailed, { reason: '印章图片太小，切不成 3 条' }),
    });
  });

  it('撤销一步：各页的分片一起拿掉', async () => {
    const { engine, editor, parts } = await attached();
    editor.placeSeamSeal!(request());
    await flush();
    expect([parts(0).length, parts(1).length]).toEqual([1, 1]);
    editor.undo();
    await flush();
    expect(engine.transport.sent(METHOD.HISTORY_UNDO)).toHaveLength(1);
    expect([parts(0).length, parts(1).length]).toEqual([0, 0]);
    editor.redo();
    await flush();
    expect([parts(0).length, parts(1).length]).toEqual([1, 1]);
  });
});

describe('EngineSession：删除骑缝章的分片', () => {
  it('withSeamGroup：edit.delete 带上这一项，引擎把别的页上同一枚章的分片一起删，一步撤销', async () => {
    const { engine, editor, parts, objects } = await attached();
    editor.placeSeamSeal!(request());
    await flush();
    editor.deleteObjects(['p1-3'], { withSeamGroup: true });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([
      { docId: 1, baseVersion: 1, ids: [3], withSeamGroup: true },
    ]);
    // 载入了的两页上，分片都没了；原来的对象还在
    expect([parts(0).length, parts(1).length]).toEqual([0, 0]);
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1']);
    editor.undo();
    await flush();
    expect([parts(0).length, parts(1).length]).toEqual([1, 1]);
  });

  it('不带这一项（或者是 false）：和平常的删除一样，只删选中的，参数里没有 withSeamGroup', async () => {
    const { engine, editor, parts } = await attached();
    editor.placeSeamSeal!(request());
    await flush();
    editor.deleteObjects(['p1-3']);
    await flush();
    editor.deleteObjects(['p0-2'], { withSeamGroup: false });
    await flush();
    const sent = engine.transport.sent<Record<string, unknown>>(METHOD.EDIT_DELETE);
    expect(sent).toEqual([
      { docId: 1, baseVersion: 1, ids: [3] },
      { docId: 1, baseVersion: 2, ids: [2] },
    ]);
    for (const params of sent) expect(params).not.toHaveProperty('withSeamGroup');
    expect([parts(0).length, parts(1).length]).toEqual([0, 0]);
  });

  it('全部删除被拒绝（有分片在只能添加内容的页上）：状态栏说明为什么一条也没删，分片回到原处，不弹框', async () => {
    const { engine, store, editor, parts, notices } = await attached();
    editor.placeSeamSeal!(request());
    await flush();
    const original = engine.transport.handle;
    const refuse = (withGroup: boolean) => {
      engine.transport.handle = (method, params) => {
        if (method === METHOD.EDIT_DELETE) {
          throw {
            code: ERROR_CODE.E_PAGE_OVERLAY_ONLY,
            message: '页面保真校验未通过，只能叠加内容',
          };
        }
        return original(method, params);
      };
      store.getState().setStatusMessage(null);
      editor.deleteObjects(['p1-3'], withGroup ? { withSeamGroup: true } : undefined);
    };
    refuse(true);
    await flush();
    expect(store.getState().statusMessage).toMatchObject({
      text: t.seam.deleteAllRefused,
      tone: 'warning',
    });
    expect([parts(0).length, parts(1).length]).toEqual([1, 1]);
    expect(notices).toEqual([]);
    // 平常的删除被这样拒绝时不说这句话（提示条在那一页上）
    refuse(false);
    await flush();
    expect(store.getState().statusMessage).toBeNull();
    expect(notices).toEqual([]);
  });
});
