// @vitest-environment jsdom
// jsdom：读图片文件要 FileReader
import { METHOD } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CopiedObjects } from '../document/documentEditor';
import { t } from '../i18n';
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

const page = (pageId: number, extra: Partial<FakePage>): FakePage => ({
  pageId,
  width: 300,
  height: 440,
  rotate: 0,
  cropBox: [0, 0, 300, 440],
  objects: [],
  ...extra,
});

/**
 * 两份文档（300×440）。`engine-1`：从下到上 1 路径、2 文字、3 文本组件；第 2 页只能叠加内容，上面有 4。
 * `engine-2`：一页空白。
 */
async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const first = engine.open('提单.pdf', [
    page(20, {
      objects: [
        { id: 1, kind: 'path', bbox: [10, 300, 110, 400] },
        {
          id: 2,
          kind: 'text',
          bbox: [20, 340, 200, 360],
          text: { content: 'SHIPPER', font: 'Helvetica', size: 12 },
        },
        {
          id: 3,
          kind: 'form',
          bbox: [20, 380, 100, 400],
          comp: { type: 'text', params: { content: '收货人', size: 12, extra: {} } },
        },
      ],
    }),
    page(21, { objects: [{ id: 4, kind: 'path', bbox: [10, 10, 60, 60] }], overlayOnly: true }),
  ]);
  const second = engine.open('装箱单.pdf', [page(30, {})]);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([first, second]),
  });
  await session.attach();
  await flush();
  const editor = (id = 'engine-1') => session.documentEditor(id)!;
  const ids = (id: string, index: number) =>
    store.getState().documents[id]!.snapshot.pages[index]!.objects.map((o) => o.id);
  const selection = (id: string) => store.getState().documents[id]!.selection;
  const status = () => store.getState().statusMessage?.text;
  /** 复制，等结果；失败时是失败的话 */
  const copy = async (targets: readonly string[], id = 'engine-1') => {
    let result: CopiedObjects | string | null = null;
    editor(id).copyObjects!(targets, {
      done: (copied) => (result = copied),
      failed: (message) => (result = message),
    });
    await flush();
    return result as CopiedObjects | string | null;
  };
  return { engine, store, session, editor, ids, selection, status, copy };
}

const copied = (result: CopiedObjects | string | null): CopiedObjects => {
  expect(typeof result).toBe('object');
  return result as CopiedObjects;
};

describe('EngineSession：复制、粘贴', () => {
  it('复制：发 clipboard.copy，带回记号、外框（页面坐标）和从上到下的字，不改文档', async () => {
    const { engine, store, copy } = await attached();
    const result = copied(await copy(['p0-3', 'p0-2', 'p0-1']));
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toEqual([{ docId: 1, ids: [3, 2, 1] }]);
    expect(result).toMatchObject({ count: 3, pageKey: 20, text: '收货人\nSHIPPER' });
    expect(result.bounds).toEqual({ x: 10, y: 40, width: 190, height: 100 });
    expect(store.getState().documents['engine-1']!.snapshot.version).toBe(0);
  });

  it('粘到另一份文档：放在给的地方、选中新对象、撤销一步全拿掉', async () => {
    const { engine, editor, ids, selection, copy } = await attached();
    const { token } = copied(await copy(['p0-1', 'p0-2']));
    const done = vi.fn();
    editor('engine-2').pasteObjects!(0, token, { x: 100, y: 200 }, { done, failed: vi.fn() });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_PASTE)).toEqual([
      { docId: 2, baseVersion: 0, pageId: 30, token, at: [100, 240] },
    ]);
    expect(done).toHaveBeenCalledWith({ count: 2 });
    expect(ids('engine-2', 0)).toHaveLength(2);
    expect(selection('engine-2')).toEqual(ids('engine-2', 0));
    editor('engine-2').undo();
    await flush();
    expect(ids('engine-2', 0)).toEqual([]);
  });

  it('不给位置是原位；记号对不上时说剪贴板里的内容没有了', async () => {
    const { engine, editor, copy } = await attached();
    const { token } = copied(await copy(['p0-1']));
    editor().pasteObjects!(0, token, null, { done: vi.fn(), failed: vi.fn() });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_PASTE)).toEqual([
      { docId: 1, baseVersion: 0, pageId: 20, token },
    ]);
    const failed = vi.fn();
    editor().pasteObjects!(0, '别的记号', null, { done: vi.fn(), failed });
    await flush();
    expect(failed).toHaveBeenCalledWith('剪贴板里的内容已经没有了，请重新复制');
  });

  it('剪切：复制成了才删，撤销一步回来', async () => {
    const { engine, editor, ids } = await attached();
    const copiedResult = vi.fn();
    const done = vi.fn();
    const failed = vi.fn();
    editor().cutObjects!(['p0-1', 'p0-2'], {}, { copied: copiedResult, done, failed });
    await flush();
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toEqual([{ docId: 1, ids: [1, 2] }]);
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toHaveLength(1);
    expect(copiedResult).toHaveBeenCalledWith(expect.objectContaining({ count: 2 }));
    expect(done).toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(ids('engine-1', 0)).toEqual(['p0-3']);
    editor().undo();
    await flush();
    expect(ids('engine-1', 0)).toEqual(['p0-1', 'p0-2', 'p0-3']);
    // 撤销以后剪切下来的那一份照样能粘
    const { token } = copiedResult.mock.calls[0]![0] as CopiedObjects;
    editor().pasteObjects!(0, token, null, { done: vi.fn(), failed });
    await flush();
    expect(ids('engine-1', 0)).toHaveLength(5);
  });

  it('什么也没给时不能复制', async () => {
    const { engine, copy } = await attached();
    expect(await copy([])).toBe(t.host.cannotEdit);
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toEqual([]);
  });

  it('只能叠加内容的页上原有的剪不掉：对象还在、说原因；复制可以', async () => {
    const { editor, ids, copy } = await attached();
    const done = vi.fn();
    const failed = vi.fn();
    editor().cutObjects!(['p1-4'], {}, { copied: vi.fn(), done, failed });
    await flush();
    expect(failed).toHaveBeenCalledWith(expect.stringContaining('只能叠加内容'));
    expect(done).not.toHaveBeenCalled();
    expect(ids('engine-1', 1)).toEqual(['p1-4']);
    expect(copied(await copy(['p1-4'])).count).toBe(1);
  });

  it('复制对象：页面坐标里的位移换成 PDF 用户空间（y 朝上），选中新对象', async () => {
    const { engine, editor, ids, selection } = await attached();
    const done = vi.fn();
    editor().duplicateObjects!(['p0-1'], { x: 30, y: 20 }, { done, failed: vi.fn() });
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_DUPLICATE)).toEqual([
      { docId: 1, baseVersion: 0, ids: [1], offset: [30, -20] },
    ]);
    expect(done).toHaveBeenCalledWith({ count: 1 });
    expect(ids('engine-1', 0)).toHaveLength(4);
    expect(selection('engine-1')).toEqual([ids('engine-1', 0)[3]]);
  });

  it('跨页的选区不能复制对象', async () => {
    const { engine, editor } = await attached();
    const failed = vi.fn();
    editor().duplicateObjects!(['p0-1', 'p1-4'], { x: 1, y: 1 }, { done: vi.fn(), failed });
    await flush();
    expect(failed).toHaveBeenCalledWith(t.host.cannotEdit);
    expect(engine.transport.sent(METHOD.EDIT_DUPLICATE)).toEqual([]);
  });

  it('系统剪贴板里的图片当图片置入：中心放在给的地方', async () => {
    const { engine, editor, ids, selection } = await attached();
    // 一张 300×150 的 PNG（只写了文件头），没写分辨率：按 150 dpi 是 144×72 pt
    const header = [
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1,
      44, 0, 0, 0, 150, 8, 6, 0, 0, 0,
    ];
    const file = new File([new Uint8Array(header)], '图片.png', { type: 'image/png' });
    const done = vi.fn();
    editor('engine-2').pasteImage!(0, file, { x: 150, y: 220 }, { done, failed: vi.fn() });
    await flush();
    const [params] = engine.transport.sent(METHOD.COMP_PLACE_IMAGE) as { at: number[] }[];
    expect(params).toMatchObject({ docId: 2, pageId: 30, name: '图片.png' });
    expect(params!.at[0]).toBeCloseTo(78);
    expect(params!.at[1]).toBeCloseTo(184);
    expect(done).toHaveBeenCalled();
    expect(selection('engine-2')).toEqual(ids('engine-2', 0));
  });

  it('粘贴的图片写了分辨率：按它算大小，中心还在给的地方', async () => {
    const { engine, editor } = await attached();
    // 300×150 的 PNG，pHYs 写每米 11811 个像素（300 dpi）：72×36 pt
    const header = [
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1,
      44, 0, 0, 0, 150, 8, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9, 0x70, 0x48, 0x59, 0x73, 0, 0, 0x2e,
      0x23, 0, 0, 0x2e, 0x23, 1, 0, 0, 0, 0,
    ];
    const file = new File([new Uint8Array(header)], '图片.png', { type: 'image/png' });
    editor('engine-2').pasteImage!(0, file, { x: 150, y: 220 }, { done: vi.fn(), failed: vi.fn() });
    await flush();
    const [params] = engine.transport.sent(METHOD.COMP_PLACE_IMAGE) as { at: number[] }[];
    expect(params!.at[0]).toBeCloseTo(114, 1);
    expect(params!.at[1]).toBeCloseTo(202, 1);
  });
});
