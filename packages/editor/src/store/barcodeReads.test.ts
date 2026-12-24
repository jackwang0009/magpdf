import { METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachChecks } from '../engine/checksFixture';
import {
  BARCODE_READ_DELAY_MS,
  canReadBarcode,
  currentRead,
  watchSelectedBarcode,
} from './barcodeReads';

const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 接好引擎、开始监视选区；之后用假的定时器。 */
async function watching(options: Parameters<typeof attachChecks>[0] = {}) {
  const fixture = await attachChecks(options);
  const { store, session, documentId, engine } = fixture;
  vi.useFakeTimers();
  stops.push(watchSelectedBarcode(store, (id) => session.documentEditor(id)));
  const select = (...ids: string[]) => store.getState().setSelection(documentId, ids);
  /** 默认等过停顿时间，让请求发出去、应答回来 */
  const wait = async (ms = BARCODE_READ_DELAY_MS + 50) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  const sent = () => engine.transport.sent<{ id: number }>(METHOD.BARCODE_READ).map((p) => p.id);
  const read = (id: string) => currentRead(fixture.document(), id)?.result;
  return { ...fixture, select, wait, sent, read };
}

describe('选中对象时读条码', () => {
  it('停 300 ms 才查；连着换选区只查最后一个，查过的不再查', async () => {
    const { select, wait, sent, read } = await watching();
    select('p0-1');
    await wait(BARCODE_READ_DELAY_MS - 50);
    select('p0-3');
    await wait(BARCODE_READ_DELAY_MS - 50);
    expect(sent()).toEqual([]);
    await wait(100);
    expect(sent()).toEqual([3]);
    expect(read('p0-3')?.barcodes[0]!.symbology).toBe('qrCode');
    select('p0-1');
    await wait();
    select('p0-3');
    await wait();
    expect(sent()).toEqual([3, 1]);
  });

  it('多选、文字、非条码组件、藏起来的对象不查', async () => {
    const { select, wait, sent, store, documentId, objects } = await watching();
    select('p0-1', 'p0-3');
    await wait();
    select('p0-4');
    await wait();
    select('p0-2');
    await wait();
    store.getState().setHidden(documentId, ['p0-3'], true);
    select('p0-3');
    await wait();
    expect(sent()).toEqual([]);
    expect(objects(0).map(canReadBarcode)).toEqual([true, false, true, false, false]);
  });

  it('查的时候又改了文档：旧结果不记，按改过的样子再查', async () => {
    const { engine, editor, select, wait, sent, read, document } = await watching();
    const release = engine.transport.hold(METHOD.BARCODE_READ);
    select('p0-1');
    await wait();
    editor.deleteObjects(['p0-5']);
    await wait(10);
    release();
    await wait(10);
    expect(currentRead(document(), 'p0-1')).toBeUndefined();
    await wait();
    expect(sent()).toEqual([1, 1]);
    expect(read('p0-1')?.version).toBe(document().snapshot.version);
  });

  it('查的时候撤销了：旧结果不记', async () => {
    const { engine, editor, select, wait, sent, read, document } = await watching();
    editor.deleteObjects(['p0-5']);
    await wait(10);
    const release = engine.transport.hold(METHOD.BARCODE_READ);
    select('p0-1');
    await wait();
    editor.undo();
    await wait(10);
    release();
    await wait(10);
    expect(document().barcodeReads).toBeUndefined();
    await wait();
    expect(sent()).toEqual([1, 1]);
    expect(read('p0-1')?.version).toBe(document().snapshot.version);
  });

  it('查的时候换了选择：旧对象的结果不算到新选的对象上', async () => {
    const { engine, select, wait, read } = await watching();
    const release = engine.transport.hold(METHOD.BARCODE_READ);
    select('p0-1');
    await wait();
    select('p0-3');
    release();
    await wait(10);
    expect(read('p0-3')).toBeUndefined();
    expect(read('p0-1')?.barcodes[0]!.text).toBe('ABC123');
    await wait();
    expect(read('p0-3')?.barcodes[0]!.symbology).toBe('qrCode');
  });

  it('查的时候关了文档：结果扔掉', async () => {
    const { engine, store, documentId, select, wait } = await watching();
    const release = engine.transport.hold(METHOD.BARCODE_READ);
    select('p0-1');
    await wait();
    store.getState().closeDocument(documentId);
    release();
    await wait(10);
    expect(store.getState().documents[documentId]).toBeUndefined();
  });

  it('查的时候引擎重启：旧结果不记', async () => {
    const { engine, restartEngine, select, wait, document } = await watching();
    const release = engine.transport.hold(METHOD.BARCODE_READ);
    select('p0-1');
    await wait();
    restartEngine();
    await wait(10);
    release();
    await wait(10);
    expect(document().barcodeReads).toBeUndefined();
  });

  it('藏起同一页上别的对象：旧结果不算，带着藏起来的对象重查', async () => {
    const { store, documentId, engine, select, wait, read, document } = await watching();
    select('p0-1');
    await wait();
    expect(read('p0-1')).toBeDefined();
    store.getState().setHidden(documentId, ['p0-5'], true);
    expect(currentRead(document(), 'p0-1')).toBeUndefined();
    await wait();
    expect(engine.transport.sent(METHOD.BARCODE_READ)[1]).toMatchObject({ id: 1, hidden: [5] });
    expect(read('p0-1')).toBeDefined();
  });

  it('没查成记下原因；重新选中再查', async () => {
    const { engine, select, wait, sent, document } = await watching();
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.BARCODE_READ) throw { code: 1003, message: '画不出这一块' };
      return handle(method, params);
    };
    select('p0-1');
    await wait();
    expect(currentRead(document(), 'p0-1')).toMatchObject({ result: null, failed: '画不出这一块' });
    select();
    await wait(10);
    engine.transport.handle = handle;
    select('p0-1');
    await wait();
    expect(sent()).toEqual([1, 1]);
    expect(currentRead(document(), 'p0-1')?.result).not.toBeNull();
  });

  it('引擎没有这个功能：记在文档上，以后不再问', async () => {
    const { forget, select, wait, sent, document, notices } = await watching();
    forget(METHOD.BARCODE_READ);
    select('p0-1');
    await wait();
    select('p0-3');
    await wait();
    expect(sent()).toEqual([1]);
    expect(document().barcodeReadOff).toBe(true);
    expect(document().barcodeReads).toBeUndefined();
    expect(notices).toEqual([]);
  });
});
