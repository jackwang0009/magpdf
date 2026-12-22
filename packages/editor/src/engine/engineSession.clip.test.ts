import { METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS } from '../document/components';
import { rectToRectMatrix } from '../document/pageSpace';
import { t } from '../i18n';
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

/**
 * 接进一份两页的文档（300×440）。第 1 页从下到上：1 路径、2 文字、3 裁掉了左边一半的图、4 条码组件、
 * 5 盖在上面的形状；第 2 页（引擎还没校验过，其实只能叠加内容）上有 6、7 两条路径。
 */
async function attached(options: { eventFirst?: boolean } = {}) {
  const engine = new FakeEngine();
  engine.eventFirst = options.eventFirst ?? true;
  const store = createEditorStore();
  const page = (pageId: number, extra: Partial<FakePage>): FakePage => ({
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects: [],
    ...extra,
  });
  const info = engine.open('提单.pdf', [
    page(20, {
      objects: [
        { id: 1, kind: 'path', bbox: [10, 300, 110, 400] },
        { id: 2, kind: 'text', bbox: [20, 340, 200, 360] },
        { id: 3, kind: 'image', bbox: [150, 340, 200, 440], crop: [0.5, 0, 1, 1] },
        {
          id: 4,
          kind: 'form',
          bbox: [10, 10, 100, 40],
          comp: { type: 'code128', params: COMPONENT_DEFAULTS.code128 },
        },
        { id: 5, kind: 'path', bbox: [50, 320, 180, 380] },
      ],
    }),
    page(21, {
      objects: [
        { id: 6, kind: 'path', bbox: [10, 10, 60, 60] },
        { id: 7, kind: 'path', bbox: [20, 20, 50, 50] },
      ],
      overlayOnly: true,
    }),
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
  const objects = (index: number) => document().snapshot.pages[index]!.objects;
  const ids = (index: number) => objects(index).map((o) => o.id);
  const object = (id: string) => objects(0).find((o) => o.id === id)!;
  return { engine, info, store, session, editor, notices, document, objects, ids, object };
}

describe('EngineSession：剪切路径', () => {
  it('用形状剪切：发 edit.setClip，形状拿走，对象的外框按露出来的算，选中剪过的对象', async () => {
    const { engine, store, editor, document, ids, object } = await attached();
    store.getState().setSelection('engine-1', ['p0-1', 'p0-2', 'p0-5']);
    const done = vi.fn();
    const failed = vi.fn();
    editor.setClip!(['p0-1', 'p0-2'], 'p0-5', { done, failed });
    await flush();

    expect(engine.transport.sent(METHOD.EDIT_SET_CLIP)).toEqual([
      { docId: 1, baseVersion: 0, ids: [1, 2], shape: 5 },
    ]);
    expect(done).toHaveBeenCalledWith({ count: 2 });
    expect(failed).not.toHaveBeenCalled();
    expect(ids(0)).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4']);
    // 页面高 440：用户空间 [50, 320, 110, 380] 就是页面上从 y = 60 起
    expect(object('p0-1')).toMatchObject({
      clipped: true,
      bbox: { x: 50, y: 60, width: 60, height: 60 },
    });
    expect(object('p0-2').bbox).toEqual({ x: 50, y: 80, width: 130, height: 20 });
    expect(document().selection).toEqual(['p0-1', 'p0-2']);
    expect(document().history).toEqual([t.history.opened, '用形状剪切 2 个对象']);
  });

  it('应答比 doc.changed 先到：形状一样马上去掉，剪过的对象一样选中', async () => {
    const { editor, document, ids } = await attached({ eventFirst: false });
    let left: string[] = [];
    editor.setClip!(['p0-1'], 'p0-5', { done: () => (left = ids(0)), failed: vi.fn() });
    await flush();
    expect(left).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4']);
    expect(document().selection).toEqual(['p0-1']);
  });

  it('撤销一步：形状回到原来的层级，对象的外框和原来一样；重做又剪上', async () => {
    const { editor, ids, object } = await attached();
    const before = object('p0-1').bbox;
    editor.setClip!(['p0-1'], 'p0-5');
    await flush();
    editor.undo();
    await flush();
    expect(ids(0)).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4', 'p0-5']);
    expect(object('p0-1').bbox).toEqual(before);
    expect(object('p0-1').clipped).toBeUndefined();
    editor.redo();
    await flush();
    expect(ids(0)).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4']);
    expect(object('p0-1').clipped).toBe(true);
  });

  it('去掉剪切：shape 是 null，藏着的露出来；裁剪过的图恢复整张', async () => {
    const { engine, editor, object } = await attached();
    const whole = object('p0-1').bbox;
    editor.setClip!(['p0-1'], 'p0-5');
    await flush();
    expect(object('p0-3')).toMatchObject({ clipped: true, cropped: true });

    const done = vi.fn();
    editor.setClip!(['p0-1', 'p0-3'], null, { done, failed: vi.fn() });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_CLIP).at(-1)).toMatchObject({
      ids: [1, 3],
      shape: null,
    });
    expect(done).toHaveBeenCalledWith({ count: 2 });
    expect(object('p0-1')).not.toHaveProperty('clipped');
    expect(object('p0-1').bbox).toEqual(whole);
    // 露出来的是右半边 50 宽，整张图 100 宽
    expect(object('p0-3').bbox).toEqual({ x: 100, y: 0, width: 100, height: 100 });
    expect(object('p0-3')).not.toHaveProperty('cropped');
  });

  it('移动剪过的对象：剪切跟着走，撤销放回原处', async () => {
    const { editor, object } = await attached();
    editor.setClip!(['p0-1'], 'p0-5');
    await flush();
    const before = object('p0-1').bbox;
    const moved = { ...before, x: before.x + 20 };
    editor.transformObjects([{ page: 0, ids: ['p0-1'], matrix: rectToRectMatrix(before, moved) }]);
    await flush();
    expect(object('p0-1').bbox).toEqual(moved);
    editor.undo();
    await flush();
    expect(object('p0-1').bbox).toEqual(before);
  });

  it('引擎拒绝（3005）：原因原样交给 failed，不弹框，页面上什么也不动', async () => {
    const { store, editor, document, ids, notices } = await attached();
    store.getState().setSelection('engine-1', ['p0-4', 'p0-5']);
    const failed = vi.fn();
    editor.setClip!(['p0-4'], 'p0-5', { done: vi.fn(), failed });
    editor.setClip!(['p0-1'], null, { done: vi.fn(), failed });
    await flush();
    expect(failed).toHaveBeenNthCalledWith(1, '条码、文本这些按参数生成的组件不能剪切');
    expect(failed).toHaveBeenNthCalledWith(2, '选中的对象没有剪切');
    expect(notices).toEqual([]);
    expect(ids(0)).toEqual(['p0-1', 'p0-2', 'p0-3', 'p0-4', 'p0-5']);
    expect(document().selection).toEqual(['p0-4', 'p0-5']);
    expect(document().history).toEqual([t.history.opened]);
  });

  it('只能添加内容的页：引擎拒绝时换成界面的说法；界面知道了以后不再发', async () => {
    const { engine, editor, store } = await attached();
    const failed = vi.fn();
    editor.setClip!(['p1-6'], 'p1-7', { done: vi.fn(), failed });
    await flush();
    expect(failed).toHaveBeenCalledWith(t.clip.overlayOnly);
    expect(store.getState().documents['engine-1']!.snapshot.pages[1]!.overlayOnly).toBeDefined();
    expect(engine.transport.sent(METHOD.EDIT_SET_CLIP)).toHaveLength(1);

    editor.setClip!(['p1-6'], null, { done: vi.fn(), failed });
    await flush();
    expect(failed).toHaveBeenCalledTimes(2);
    expect(engine.transport.sent(METHOD.EDIT_SET_CLIP)).toHaveLength(1);
  });

  it('对象和形状不在同一页、id 对不上：不发命令', async () => {
    const { engine, editor } = await attached();
    const failed = vi.fn();
    editor.setClip!(['p0-1'], 'p1-7', { done: vi.fn(), failed });
    editor.setClip!(['没有这个对象'], null, { done: vi.fn(), failed });
    await flush();
    expect(failed).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenNthCalledWith(1, t.host.cannotEdit);
    expect(engine.transport.sent(METHOD.EDIT_SET_CLIP)).toEqual([]);
  });
});
