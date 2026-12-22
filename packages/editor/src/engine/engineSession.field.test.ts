// 套打字段（方案 10.6）：框、字段名、填写顺序经引擎会话来回；放不下时状态栏说一次。
import { METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { overflowStatus } from '../document/textBox';
import { t } from '../i18n';
import type { HostNotice } from '../shell/editorHost';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 一页 300×440 pt 的空白页，接进会话。页面坐标的 y 是 440 减用户空间的 y。 */
async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('套打.pdf', [
    { pageId: 20, width: 300, height: 440, rotate: 0, cropBox: [0, 0, 300, 440], objects: [] },
  ]);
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
  const document = () => store.getState().documents['engine-1']!;
  const object = () => document().snapshot.pages[0]!.objects[0]!;
  const status = () => store.getState().statusMessage?.text;
  return { engine, store, editor, notices, document, object, status };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('EngineSession：套打字段', () => {
  it('有框的文本按框给包围盒，带上实际字号；改框时左上角换到用户空间一起发', async () => {
    const { engine, editor, object } = await attached();
    editor.placeComponent(
      0,
      'text',
      { x: 30, y: 40 },
      { content: '收货人', size: 12, extra: { boxWidth: 100, boxHeight: 20 } },
    );
    await flush();
    const id = object().id;
    expect(object().bbox).toEqual({ x: 30, y: 40, width: 100, height: 20 });
    expect(object().component!.box).toEqual({ size: 12, overflow: false, scale: 1 });

    editor.updateComponent(id, { extra: { boxWidth: 130 } }, undefined, { x: 0, y: 40 });
    await flush();
    expect(engine.transport.sent(METHOD.COMP_UPDATE)).toMatchObject([
      { params: { extra: { boxWidth: 130 } }, at: [0, 400] },
    ]);
    expect(object().bbox).toEqual({ x: 0, y: 40, width: 130, height: 20 });
  });

  it('字段名、填写顺序发给引擎，跟着对象列表回来；没变的不产生历史记录', async () => {
    const { engine, editor, object, document } = await attached();
    editor.placeComponent(0, 'code128', { x: 30, y: 40 });
    await flush();
    const id = object().id;

    editor.setField!(id, '提单号');
    await flush();
    expect(engine.transport.sent(METHOD.COMP_SET_FIELD)).toMatchObject([{ name: '提单号' }]);
    expect(object().component!.field).toEqual({ name: '提单号' });
    expect(document().history.at(-1)).toBe(t.history.setFieldName);

    editor.setTabOrder!(0, [id]);
    await flush();
    expect(engine.transport.sent(METHOD.COMP_SET_TAB_ORDER)).toMatchObject([
      { pageId: 20, compIds: [expect.any(Number)] },
    ]);
    expect(object().component!.field).toEqual({ name: '提单号', tab: 1 });
    expect(document().history.at(-1)).toBe(t.history.setTabOrder);

    const history = document().history;
    editor.setTabOrder!(0, [id]);
    editor.setField!(id, '提单号');
    await flush();
    expect(document().history).toEqual(history);

    editor.undo();
    await flush();
    expect(object().component!.field).toEqual({ name: '提单号' });
  });

  it('不是字段的组件起名字：引擎报错，告诉用户', async () => {
    const { editor, object, notices } = await attached();
    editor.placeComponent(0, 'serial', { x: 30, y: 40 });
    await flush();
    editor.setField!(object().id, '号');
    await flush();
    expect(notices).toMatchObject([{ kind: 'error' }]);
    expect(object().component!.field).toBeUndefined();
  });

  it('改完框里放不下了：状态栏说一次，挪一下不再说', async () => {
    const { editor, store, object, status } = await attached();
    editor.placeComponent(
      0,
      'text',
      { x: 30, y: 40 },
      { content: '超长的收货地址'.repeat(10), size: 12, extra: { boxWidth: 80, boxHeight: 20 } },
    );
    await flush();
    expect(status()).toBeUndefined();
    editor.updateComponent(object().id, { extra: { overflow: 'warn' } });
    await flush();
    expect(object().component!.box!.overflow).toBe(true);
    expect(status()).toBe(overflowStatus(object()));

    store.getState().setStatusMessage(null);
    editor.updateComponent(object().id, {}, undefined, { x: 40, y: 40 });
    await flush();
    expect(object().bbox.x).toBe(40);
    expect(status()).toBeUndefined();
  });
});
