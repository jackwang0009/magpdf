// @vitest-environment jsdom
// 裁剪图片、替换图片：读整张图、发命令、引擎拒绝时的说法。读图片文件要用 FileReader，所以放在 jsdom 环境里。
import { MAX_IMAGE_FILE_BYTES, METHOD } from '@magpdf/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { EditFeedback } from '../document/documentEditor';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 两页（300×440）：第 1 页一个路径、一张置入的图（200×100 pt，400×200 像素）、一张文件里原有的图、一个骑缝章分片；
 * 第 2 页通不过保真校验，上面一张原有的图。
 */
async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('提单.pdf', [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [
        { id: 1, kind: 'path', bbox: [10, 10, 40, 40] },
        {
          id: 2,
          kind: 'image',
          bbox: [50, 100, 250, 200],
          image: { kind: 'image', name: '照片.png', pixelWidth: 400, pixelHeight: 200, dpi: 144 },
        },
        { id: 3, kind: 'image', bbox: [20, 300, 120, 400] },
        {
          id: 4,
          kind: 'image',
          bbox: [290, 0, 300, 100],
          image: {
            kind: 'seal',
            name: '章.png',
            pixelWidth: 20,
            pixelHeight: 200,
            dpi: 144,
            seam: { group: 'g', index: 1, count: 2 },
          },
        },
      ],
    },
    {
      pageId: 21,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      overlayOnly: true,
      objects: [{ id: 5, kind: 'image', bbox: [20, 300, 120, 400] }],
    },
  ]);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await flush();
  const editor = session.documentEditor('engine-1')!;
  const object = (id: string) => {
    const found = store
      .getState()
      .documents['engine-1']!.snapshot.pages.flatMap((page) => page.objects)
      .find((o) => o.id === id);
    if (!found) throw new Error(`没有对象 ${id}`);
    return found;
  };
  /** 发一条命令，记下结果：'done' 或者失败时给用户的话。 */
  const results: string[] = [];
  const feedback: EditFeedback = {
    done: () => results.push('done'),
    failed: (message) => results.push(message),
  };
  const sent = () => engine.transport.sent(METHOD.EDIT_CROP_IMAGE);
  return { engine, store, editor, object, results, feedback, sent };
}

/** 只有文件头的 PNG：假引擎只看像素尺寸。 */
function pngFile(width: number, height: number, name = '新图.png'): File {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return new File([bytes], name, { type: 'image/png' });
}

describe('EngineSession：裁剪图片、替换图片', () => {
  it('读整张图：按引擎里的编号问，给出大小和现在露出的部分', async () => {
    const { engine, editor } = await attached();
    const info = await editor.readImageCrop!('p0-2');
    expect(engine.transport.sent(METHOD.OBJ_IMAGE_CROP)).toEqual([{ docId: 1, id: 2 }]);
    expect(info).toMatchObject({ width: 400, height: 200, sizePt: [200, 100], rect: [0, 0, 1, 1] });
  });

  it('裁剪：框成了露出来的那一块、带上“裁过”；撤销完全还原，重做再裁', async () => {
    const { editor, object, results, feedback, sent } = await attached();
    const before = object('p0-2');
    editor.cropImage!('p0-2', [0.1, 0, 0.5, 1], feedback);
    await flush();
    expect(sent()).toEqual([{ docId: 1, baseVersion: 0, id: 2, rect: [0.1, 0, 0.5, 1] }]);
    expect(results).toEqual(['done']);
    expect(object('p0-2').cropped).toBe(true);
    expect(object('p0-2').bbox).toEqual({ x: 70, y: 240, width: 80, height: 100 });
    await expect(editor.readImageCrop!('p0-2')).resolves.toMatchObject({
      sizePt: [200, 100],
      rect: [0.1, 0, 0.5, 1],
    });
    editor.undo();
    await flush();
    expect(object('p0-2').bbox).toEqual(before.bbox);
    expect(object('p0-2').cropped).toBeUndefined();
    editor.redo();
    await flush();
    expect(object('p0-2').bbox).toEqual({ x: 70, y: 240, width: 80, height: 100 });
  });

  it('裁过的图移动、缩放照露出来的那一块算', async () => {
    const { engine, editor, object, feedback } = await attached();
    editor.cropImage!('p0-2', [0, 0, 0.5, 1], feedback);
    await flush();
    editor.transformObjects([{ page: 0, ids: ['p0-2'], matrix: [1, 0, 0, 1, 10, 20] }]);
    await flush();
    expect(object('p0-2').bbox).toEqual({ x: 60, y: 260, width: 100, height: 100 });
    expect(engine.transport.sent(METHOD.EDIT_TRANSFORM)).toHaveLength(1);
    await expect(editor.readImageCrop!('p0-2')).resolves.toMatchObject({ rect: [0, 0, 0.5, 1] });
  });

  it('rect 给 null 恢复整张图', async () => {
    const { editor, object, feedback, sent } = await attached();
    editor.cropImage!('p0-2', [0.25, 0.25, 0.75, 0.75], feedback);
    editor.cropImage!('p0-2', null, feedback);
    await flush();
    expect(sent()).toEqual([
      { docId: 1, baseVersion: 0, id: 2, rect: [0.25, 0.25, 0.75, 0.75] },
      { docId: 1, baseVersion: 1, id: 2, rect: null },
    ]);
    expect(object('p0-2').bbox).toEqual({ x: 50, y: 240, width: 200, height: 100 });
    expect(object('p0-2').cropped).toBeUndefined();
  });

  it('引擎拒绝时原因交给调用的人，文档不变', async () => {
    const { editor, store, results, feedback } = await attached();
    editor.cropImage!('p0-4', [0, 0, 0.5, 1], feedback);
    editor.cropImage!('p0-1', [0, 0, 0.5, 1], feedback);
    editor.replaceImage!('p0-4', pngFile(10, 10), feedback);
    await vi.waitFor(() => expect(results).toHaveLength(3));
    expect(results).toEqual([
      '骑缝章的分片不能单独裁剪',
      '请选择一张图片',
      '骑缝章的分片不能单独替换',
    ]);
    expect(store.getState().documents['engine-1']!.snapshot.version).toBe(0);
  });

  it('只能添加内容的页上原有的图：引擎说了以后，界面知道了就不再发', async () => {
    const { editor, results, feedback, sent } = await attached();
    editor.cropImage!('p1-5', [0, 0, 0.5, 1], feedback);
    await flush();
    expect(results).toEqual([t.imageEdit.overlayOnly]);
    expect(sent()).toHaveLength(1);
    editor.cropImage!('p1-5', [0, 0, 0.5, 1], feedback);
    editor.replaceImage!('p1-5', pngFile(10, 10), feedback);
    await flush();
    expect(results).toEqual([
      t.imageEdit.overlayOnly,
      t.imageEdit.overlayOnly,
      t.imageEdit.overlayOnly,
    ]);
    expect(sent()).toHaveLength(1);
  });

  it('替换：读文件发给引擎，新图按比例放进看得见的框、居中，裁剪去掉；撤销还原', async () => {
    const { engine, editor, object, results, feedback } = await attached();
    editor.cropImage!('p0-2', [0.1, 0, 0.5, 1], feedback);
    editor.replaceImage!('p0-2', pngFile(100, 100), feedback);
    await vi.waitFor(() => expect(results).toEqual(['done', 'done']));
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_REPLACE_IMAGE)).toEqual([
      expect.objectContaining({ docId: 1, baseVersion: 1, id: 2, name: '新图.png' }),
    ]);
    // 原来看得见的 80×100 里放得下的最大正方形
    expect(object('p0-2').bbox).toEqual({ x: 70, y: 250, width: 80, height: 80 });
    expect(object('p0-2').cropped).toBeUndefined();
    expect(object('p0-2').image).toMatchObject({ name: '新图.png', pixelWidth: 100, dpi: 90 });
    editor.undo();
    await flush();
    expect(object('p0-2').bbox).toEqual({ x: 70, y: 240, width: 80, height: 100 });
    expect(object('p0-2').cropped).toBe(true);
    expect(object('p0-2').image?.name).toBe('照片.png');
  });

  it('换掉文件里原有的图：带上新图的名字和大小，仍然不算本次新加的；撤销去掉', async () => {
    const { editor, object, results, feedback } = await attached();
    editor.replaceImage!('p0-3', pngFile(50, 100), feedback);
    await vi.waitFor(() => expect(results).toEqual(['done']));
    await flush();
    expect(object('p0-3').image).toMatchObject({ kind: 'image', name: '新图.png' });
    expect(object('p0-3').added).toBeFalsy();
    expect(object('p0-3').bbox).toEqual({ x: 45, y: 40, width: 50, height: 100 });
    editor.undo();
    await flush();
    expect(object('p0-3').image).toBeUndefined();
    expect(object('p0-3').bbox).toEqual({ x: 20, y: 40, width: 100, height: 100 });
  });

  it('文件超过大小上限：不发命令，说原因', async () => {
    const { engine, editor, results, feedback } = await attached();
    const big = pngFile(10, 10);
    Object.defineProperty(big, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    editor.replaceImage!('p0-2', big, feedback);
    await flush();
    expect(results).toEqual([
      format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) }),
    ]);
    expect(engine.transport.sent(METHOD.EDIT_REPLACE_IMAGE)).toHaveLength(0);
  });

  it('文档关掉以后调用：说做不了', async () => {
    const { store, editor, results, feedback } = await attached();
    store.getState().closeDocument('engine-1');
    await flush();
    editor.cropImage!('p0-2', null, feedback);
    editor.replaceImage!('p0-2', pngFile(10, 10), feedback);
    expect(results).toEqual([t.host.cannotEdit, t.host.cannotEdit]);
  });
});
