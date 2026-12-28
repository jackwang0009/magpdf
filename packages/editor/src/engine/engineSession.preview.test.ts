// 组件的预览（comp.preview）：每种只问一次，日期按天，问不到的下次再问。
import { METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';

afterEach(() => {
  vi.useRealTimers();
});

function open() {
  const engine = new FakeEngine();
  const session = new EngineSession({
    transport: engine.transport,
    store: createEditorStore(),
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([]),
  });
  const asked = () => engine.transport.sent(METHOD.COMP_PREVIEW);
  return { engine, session, asked };
}

describe('EngineSession：组件的预览', () => {
  it('按默认参数、4 倍分辨率要；同一种同时只问一次，问到的记着', async () => {
    const { session, asked } = open();
    const [first, second] = await Promise.all([
      session.componentPreview('code128'),
      session.componentPreview('code128'),
    ]);
    expect(first).toBe(second);
    await session.componentPreview('code128');
    await session.componentPreview('qr');
    expect(asked()).toEqual([
      { type: 'code128', params: {}, scale: 4 },
      { type: 'qr', params: {}, scale: 4 },
    ]);
  });

  it('日期组件过了一天重新要', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 27, 23, 59));
    const { session, asked } = open();
    await session.componentPreview('date');
    await session.componentPreview('date');
    expect(asked()).toHaveLength(1);
    vi.setSystemTime(new Date(2026, 11, 28, 0, 1));
    await session.componentPreview('date');
    expect(asked()).toHaveLength(2);
  });

  it('问不到的不记，下次再问', async () => {
    const { engine, session, asked } = open();
    engine.previewError = { code: -32000, message: '引擎在忙' };
    await expect(session.componentPreview('textstamp')).rejects.toMatchObject({
      message: '引擎在忙',
    });
    engine.previewError = null;
    await expect(session.componentPreview('textstamp')).resolves.toMatchObject({ width: 72 });
    expect(asked()).toHaveLength(2);
  });
});
