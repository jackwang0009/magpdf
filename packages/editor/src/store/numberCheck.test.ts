import { METHOD } from '@magpdf/protocol';
import type { WrongNumbers } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachChecks, checkPages } from '../engine/checksFixture';
import { t } from '../i18n';
import {
  foundNumbers,
  NUMBER_RESCAN_DELAY_MS,
  numberAt,
  numberHint,
  numberItem,
  numberProgress,
  scanNumbers,
} from './numberCheck';

const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 接好引擎，开始在后台查；之后用假的定时器。`busy`、`visible` 可以随时改。 */
async function scanning() {
  const fixture = await attachChecks();
  const { store, session, engine } = fixture;
  const canvas = { busy: false, visible: [] as number[] };
  vi.useFakeTimers();
  stops.push(
    scanNumbers(store, (id) => session.documentEditor(id), {
      busy: () => canvas.busy,
      visiblePages: () => canvas.visible,
    }),
  );
  const wait = async (ms = 2000) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  const sent = () =>
    engine.transport.sent<{ pageId: number }>(METHOD.TEXT_CHECK_NUMBERS).map((p) => p.pageId);
  const found = () =>
    foundNumbers(fixture.document()).map(({ page, number }) => [page, number.text]);
  return { ...fixture, canvas, wait, sent, found };
}

describe('后台查原有文字里的编号', () => {
  it('打开后按页查，看得见的页先查；查到的按页列出来', async () => {
    const { canvas, wait, sent, found, document } = await scanning();
    canvas.visible = [1];
    await wait();
    expect(sent()).toEqual([21, 20, 22]);
    expect(found()).toEqual([
      [0, 'CSQU3054380'],
      [0, '160-12345670'],
    ]);
    expect(numberProgress(document())).toEqual({ total: 3, done: 3, failed: 0 });
    const [first] = foundNumbers(document());
    expect(numberHint(first!.number)).toBe('箱号 CSQU3054380 的校验位应为 3。');
    expect(numberItem(first!)).toBe('第 1 页：箱号 CSQU3054380，校验位应为 3');
    expect(numberAt(document(), 0, { x: 100, y: 374 })).toBe(first!.number);
    // 两个框之间
    expect(numberAt(document(), 0, { x: 100, y: 384 })).toBeUndefined();
    expect(t.numberCheck.kinds.awb).toBe('空运单号');
  });

  it('一次只有一页在查', async () => {
    const { engine, wait, sent } = await scanning();
    const release = engine.transport.hold(METHOD.TEXT_CHECK_NUMBERS);
    await wait();
    expect(sent()).toEqual([20]);
    release();
    await wait();
    expect(sent()).toEqual([20, 21, 22]);
  });

  it('画面还没画完时让路；一直画不完的话过几秒照样查', async () => {
    const { canvas, wait, sent } = await scanning();
    canvas.busy = true;
    await wait(2000);
    expect(sent()).toEqual([]);
    canvas.busy = false;
    await wait(200);
    expect(sent()).toEqual([20, 21, 22]);
  });

  it('画面一直画不完：等够了照样查', async () => {
    const { canvas, wait, sent } = await scanning();
    canvas.busy = true;
    await wait(4000);
    expect(sent()[0]).toBe(20);
  });

  it('页面改了只重查那一页，停下来半秒再查', async () => {
    const { editor, wait, sent, found } = await scanning();
    await wait();
    editor.deleteObjects(['p0-4']);
    await wait(NUMBER_RESCAN_DELAY_MS - 100);
    expect(sent()).toEqual([20, 21, 22]);
    // 删掉的那个马上没了，没动过的那个一直标着
    expect(found()).toEqual([[0, '160-12345670']]);
    await wait();
    expect(sent()).toEqual([20, 21, 22, 20]);
    expect(found()).toEqual([[0, '160-12345670']]);
  });

  it('改了页面上别的东西：编号一直标着，重查完还是那些', async () => {
    const { store, editor, wait, sent, document } = await scanning();
    await wait();
    const seen = new Set<string>();
    const unsubscribe = store.subscribe(() => {
      seen.add(
        foundNumbers(document())
          .map(({ number }) => number.text)
          .join(),
      );
    });
    editor.deleteObjects(['p0-3']);
    await wait(10);
    expect(numberProgress(document()).done).toBe(2);
    await wait();
    unsubscribe();
    expect(sent()).toEqual([20, 21, 22, 20]);
    expect([...seen]).toEqual(['CSQU3054380,160-12345670']);
  });

  it('写着编号的字挪了位置：老地方的框马上去掉，重查后标在新地方', async () => {
    const { editor, wait, found, document } = await scanning();
    await wait();
    const [before] = foundNumbers(document());
    editor.transformObjects([{ page: 0, ids: ['p0-4'], matrix: [1, 0, 0, 1, 0, -100] }]);
    await wait(10);
    expect(found()).toEqual([[0, '160-12345670']]);
    await wait();
    expect(found().map(([, text]) => text)).toEqual(['CSQU3054380', '160-12345670']);
    const [after] = foundNumbers(document());
    expect(after!.number.quad[0]![1]).toBeCloseTo(before!.number.quad[0]![1] - 100);
  });

  it('查的时候改了那一页：旧结果不记，按改过的样子再查', async () => {
    const { engine, editor, wait, sent, found } = await scanning();
    const release = engine.transport.hold(METHOD.TEXT_CHECK_NUMBERS);
    await wait();
    editor.deleteObjects(['p0-4']);
    await wait(10);
    release();
    await wait(10);
    expect(found()).toEqual([]);
    await wait();
    expect(sent().filter((id) => id === 20)).toHaveLength(2);
    expect(found()).toEqual([[0, '160-12345670']]);
  });

  it('查的时候撤销了：旧结果不记', async () => {
    const { engine, editor, wait, found, document } = await scanning();
    await wait();
    editor.deleteObjects(['p0-4']);
    await wait(10);
    const release = engine.transport.hold(METHOD.TEXT_CHECK_NUMBERS);
    await wait();
    editor.undo();
    await wait(10);
    release();
    await wait(10);
    expect(numberProgress(document()).done).toBe(2);
    await wait();
    expect(found().map(([, text]) => text)).toEqual(['CSQU3054380', '160-12345670']);
  });

  it('藏起对象后那一页重查', async () => {
    const { store, documentId, wait, sent, found } = await scanning();
    await wait();
    store.getState().setHidden(documentId, ['p0-4'], true);
    expect(found()).toEqual([[0, '160-12345670']]);
    await wait();
    expect(sent()).toEqual([20, 21, 22, 20]);
    expect(found()).toEqual([[0, '160-12345670']]);
  });

  it('查的时候关了文档：结果扔掉', async () => {
    const { engine, store, documentId, wait, sent } = await scanning();
    const release = engine.transport.hold(METHOD.TEXT_CHECK_NUMBERS);
    await wait();
    store.getState().closeDocument(documentId);
    release();
    await wait();
    expect(store.getState().documents[documentId]).toBeUndefined();
    expect(sent()).toEqual([20]);
  });

  it('查的时候引擎重启：旧结果不记，重启后重新查', async () => {
    const { engine, restartEngine, wait, found, document } = await scanning();
    const release = engine.transport.hold(METHOD.TEXT_CHECK_NUMBERS);
    await wait();
    restartEngine([{ ...checkPages()[0]!, objects: [] }]);
    await wait(10);
    release();
    await wait();
    expect(found()).toEqual([]);
    expect(numberProgress(document())).toEqual({ total: 1, done: 1, failed: 0 });
  });

  it('引擎比界面走得靠前（doc.changed 还没到）：先不记，跟上了再记', async () => {
    const { engine, wait, sent, found } = await scanning();
    const handle = engine.transport.handle;
    let ahead = 1;
    engine.transport.handle = (method, params) => {
      const result = handle(method, params);
      if (method !== METHOD.TEXT_CHECK_NUMBERS || ahead-- <= 0) return result;
      return { ...(result as WrongNumbers), version: 99 };
    };
    await wait();
    expect(sent()).toEqual([20, 20, 21, 22]);
    expect(found().map(([, text]) => text)).toEqual(['CSQU3054380', '160-12345670']);
  });

  it('引擎没有这个功能：记在文档上，不再查', async () => {
    const { forget, wait, sent, document, notices } = await scanning();
    forget(METHOD.TEXT_CHECK_NUMBERS);
    await wait();
    expect(sent()).toEqual([20]);
    expect(document().numberCheckOff).toBe(true);
    expect(notices).toEqual([]);
  });

  it('某一页没查成：记下来，接着查别的页；页面变了再查', async () => {
    const { engine, editor, wait, sent, document } = await scanning();
    const handle = engine.transport.handle;
    engine.transport.handle = (method, params) => {
      if (method === METHOD.TEXT_CHECK_NUMBERS && (params as { pageId: number }).pageId === 20) {
        throw { code: 1003, message: '读不了这一页' };
      }
      return handle(method, params);
    };
    await wait();
    expect(sent()).toEqual([20, 21, 22]);
    expect(numberProgress(document())).toEqual({ total: 3, done: 3, failed: 1 });
    engine.transport.handle = handle;
    editor.deleteObjects(['p0-4']);
    await wait();
    expect(numberProgress(document())).toEqual({ total: 3, done: 3, failed: 0 });
  });
});
