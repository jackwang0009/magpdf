import { ERROR_CODE, METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { attachChecks, flush, FOUND_QR, checkPages } from './checksFixture';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('EngineSession：读条码 barcode.read', () => {
  it('发对象的引擎编号和藏起来的对象；条码组件给检查结果，别的对象给读到的条码', async () => {
    const { engine, editor, store, documentId } = await attachChecks();
    store.getState().setHidden(documentId, ['p0-2'], true);
    await flush();

    await expect(editor.readBarcode!('p0-1')).resolves.toEqual({
      version: 0,
      barcodes: [{ symbology: 'code128', text: 'ABC123', problems: [] }],
      checks: [],
    });
    await expect(editor.readBarcode!('p0-3')).resolves.toEqual({
      version: 0,
      barcodes: [{ symbology: 'qrCode', text: FOUND_QR, problems: [] }],
    });
    expect(engine.transport.sent(METHOD.BARCODE_READ)).toEqual([
      { docId: 1, id: 1, hidden: [2] },
      { docId: 1, id: 3, hidden: [2] },
    ]);
  });

  it('引擎还没有这两个方法：给 null、不弹错误，之后也不再问', async () => {
    const { engine, editor, notices, forget } = await attachChecks();
    forget(METHOD.BARCODE_READ, METHOD.TEXT_CHECK_NUMBERS);
    await expect(editor.readBarcode!('p0-1')).resolves.toBeNull();
    await expect(editor.readBarcode!('p0-3')).resolves.toBeNull();
    await expect(editor.checkNumbers!(0)).resolves.toBeNull();
    await expect(editor.checkNumbers!(1)).resolves.toBeNull();
    expect(engine.transport.sent(METHOD.BARCODE_READ)).toHaveLength(1);
    expect(engine.transport.sent(METHOD.TEXT_CHECK_NUMBERS)).toHaveLength(1);
    expect(notices).toEqual([]);
  });

  it('别的错误照样交给调用的人', async () => {
    const { engine, editor } = await attachChecks();
    const broken = {
      code: ERROR_CODE.E_PROTOCOL,
      message: '协议版本不符或消息格式错误',
      data: { detail: '缺少字段 id' },
    };
    engine.transport.handle = () => {
      throw broken;
    };
    await expect(editor.readBarcode!('p0-1')).rejects.toEqual(broken);
    await expect(editor.checkNumbers!(0)).rejects.toEqual(broken);
  });
});

describe('EngineSession：查编号 text.checkNumbers', () => {
  it('按页问，带上藏起来的对象；给出校验位不对的、改正的写法和页面上的框', async () => {
    const { engine, editor, store, documentId } = await attachChecks();
    const found = await editor.checkNumbers!(0);
    expect(engine.transport.sent(METHOD.TEXT_CHECK_NUMBERS)).toEqual([{ docId: 1, pageId: 20 }]);
    expect(found?.numbers.map(({ kind, text, corrected }) => [kind, text, corrected])).toEqual([
      ['container', 'CSQU3054380', 'CSQU3054383'],
      ['awb', '160-12345670', '160-12345675'],
    ]);
    // 可见页面左上角为原点，y 向下
    expect(found?.numbers[0]!.quad).toEqual([
      [20, 368],
      [200, 368],
      [200, 380],
      [20, 380],
    ]);
    store.getState().setHidden(documentId, ['p0-4'], true);
    await flush();
    const hidden = await editor.checkNumbers!(0);
    expect(hidden?.numbers.map((n) => n.kind)).toEqual(['awb']);
    expect(engine.transport.sent(METHOD.TEXT_CHECK_NUMBERS)[1]).toEqual({
      docId: 1,
      pageId: 20,
      hidden: [4],
    });
  });
});

describe('EngineSession：解散组件 comp.dissolve', () => {
  it('发引擎编号和版本；拆出来的编成组、全部选中，日期组件只去掉标记；撤销一步回去', async () => {
    const { engine, editor, document, objects, ids } = await attachChecks();
    const done = vi.fn();
    const failed = vi.fn();
    editor.dissolveComponents!(['p0-1', 'p0-2'], { done, failed });
    await flush();

    expect(engine.transport.sent(METHOD.COMP_DISSOLVE)).toEqual([
      { docId: 1, baseVersion: 0, ids: [1, 2] },
    ]);
    expect(done).toHaveBeenCalledWith({ dissolved: 2, keptWhole: 0 });
    expect(failed).not.toHaveBeenCalled();
    expect(ids(0)).toEqual(['p0-8', 'p0-9', 'p0-2', 'p0-3', 'p0-4', 'p0-5']);
    expect(document().selection).toEqual(['p0-8', 'p0-9', 'p0-2']);
    expect(objects(0).filter((o) => o.component)).toEqual([]);
    expect(objects(0)[0]!.groups).toHaveLength(1);
    expect(objects(0)[1]!.groups).toEqual(objects(0)[0]!.groups);

    editor.undo();
    await flush();
    expect(ids(0)).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4', 'p0-5']);
  });

  it('撤销以后，状态栏上还说着“已解散…”的那一条收掉；带按钮的、等结果时换上来的留着', async () => {
    const { engine, editor, store } = await attachChecks();
    const say = store.getState().setStatusMessage;
    const status = () => store.getState().statusMessage?.text;
    const remove = async (id: string) => {
      editor.deleteObjects([id]);
      await flush();
    };
    await remove('p0-1');
    say('已解散 1 个组件，Ctrl+Z 撤销');
    editor.undo();
    await flush();
    expect(status()).toBeUndefined();

    say('已撤销过的话');
    editor.jumpHistory(1);
    await flush();
    expect(status()).toBeUndefined();

    say('已导出', undefined, { label: '打开文件夹', run: vi.fn() });
    editor.undo();
    await flush();
    expect(status()).toBe('已导出');

    say('旧的');
    const release = engine.transport.hold(METHOD.HISTORY_REDO);
    editor.redo();
    await flush();
    say('新的');
    release();
    await flush();
    expect(status()).toBe('新的');
  });

  it('没有可撤销的：状态栏上的话不动', async () => {
    const { editor, store } = await attachChecks();
    store.getState().setStatusMessage('已保存');
    editor.undo();
    await flush();
    expect(store.getState().statusMessage?.text).toBe('已保存');
  });

  it('几页上的组件一起解散：几页都列出来了才全部选中', async () => {
    const { editor, document, ids } = await attachChecks();
    const done = vi.fn();
    editor.dissolveComponents!(['p0-1', 'p1-6'], { done, failed: vi.fn() });
    await flush();
    expect(done).toHaveBeenCalledWith({ dissolved: 2, keptWhole: 0 });
    expect(ids(1)).toEqual(['p1-10', 'p1-11', 'p1-7']);
    expect(document().selection).toEqual(['p0-8', 'p0-9', 'p1-10', 'p1-11']);
  });

  it('应答比 doc.changed 先到：列出来之后一样选中', async () => {
    const { engine, editor, document } = await attachChecks();
    engine.eventFirst = false;
    editor.dissolveComponents!(['p0-1'], { done: vi.fn(), failed: vi.fn() });
    await flush();
    expect(document().selection).toEqual(['p0-8', 'p0-9']);
  });

  it('拆不开的只去掉标记、留成内容组：done 里说有几个', async () => {
    const pages = checkPages();
    pages[0]!.objects[0] = { ...pages[0]!.objects[0]!, kind: 'form', keptWhole: true };
    const { editor, document, objects } = await attachChecks({ pages });
    const done = vi.fn();
    editor.dissolveComponents!(['p0-1'], { done, failed: vi.fn() });
    await flush();
    expect(done).toHaveBeenCalledWith({ dissolved: 1, keptWhole: 1 });
    expect(objects(0)[0]).toMatchObject({ id: 'p0-1', type: 'form' });
    expect(objects(0)[0]!.component).toBeUndefined();
    expect(document().selection).toEqual(['p0-1']);
  });

  it('引擎拒绝（锁定了）：原因交给 failed，什么也没变', async () => {
    const pages = checkPages();
    pages[0]!.objects[0] = { ...pages[0]!.objects[0]!, locked: true };
    const { editor, ids } = await attachChecks({ pages });
    const failed = vi.fn();
    editor.dissolveComponents!(['p0-1'], { done: vi.fn(), failed });
    await flush();
    expect(failed).toHaveBeenCalledWith('对象已锁定，先解锁再改');
    expect(ids(0)).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4', 'p0-5']);
  });

  it('引擎说这一页只能添加内容：换成界面那一句', async () => {
    const { engine, editor } = await attachChecks();
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.COMP_DISSOLVE) {
        throw { code: ERROR_CODE.E_PAGE_OVERLAY_ONLY, message: '页面保真校验未通过' };
      }
      return handle(method, params);
    };
    const failed = vi.fn();
    editor.dissolveComponents!(['p0-1'], { done: vi.fn(), failed });
    await flush();
    expect(failed).toHaveBeenCalledWith(t.dissolve.overlayOnly);
  });
});
