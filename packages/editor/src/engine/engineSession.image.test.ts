// @vitest-environment jsdom
// 读图片文件要用 FileReader，所以这一组单独放在 jsdom 环境里。
import { MAX_IMAGE_FILE_BYTES, METHOD } from '@magpdf/protocol';
import { describe, expect, it, vi } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import type { HostNotice } from '../shell/editorHost';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 接进一份一页（300×440）的文档，页上原有一个路径对象。 */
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
      objects: [{ id: 1, kind: 'path', bbox: [50, 100, 250, 300], fill: [0.8, 0.2, 0.2] }],
    },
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
  const object = (id: string) => {
    const found = store
      .getState()
      .documents['engine-1']!.snapshot.pages[0]!.objects.find((o) => o.id === id);
    if (!found) throw new Error(`没有对象 ${id}`);
    return found;
  };
  /** 等第 n 条 `comp.placeImage` 发出去（读文件是异步的），再等应答和事件走完。 */
  const placedImages = async (n: number) => {
    await vi.waitFor(() => expect(engine.transport.sent(METHOD.COMP_PLACE_IMAGE)).toHaveLength(n));
    await flush();
  };
  return { engine, store, editor, notices, object, placedImages };
}

describe('EngineSession：图片、印章、签名', () => {
  it('置入：文件内容按 Base64 发给引擎，印章和签名带上 kind；新对象用文件名做名字并选中', async () => {
    const { engine, editor, store, object, placedImages } = await attached();
    const photo = new File([new Uint8Array([1, 2, 3])], 'photo.png', { type: 'image/png' });
    editor.placeImage!(0, photo, { x: 30, y: 40 });
    await placedImages(1);
    editor.placeImage!(0, new File(['seal'], '公章.png'), { x: 50, y: 60 }, 'seal');
    await placedImages(2);
    editor.placeImage!(0, new File(['sign'], 'sign.jpg'), { x: 70, y: 80 }, 'signature');
    await placedImages(3);

    const base = { docId: 1, pageId: 20 };
    expect(engine.transport.sent(METHOD.COMP_PLACE_IMAGE)).toEqual([
      { ...base, baseVersion: 0, at: [30, 40], name: 'photo.png', data: 'AQID' },
      { ...base, baseVersion: 1, at: [50, 60], name: '公章.png', data: 'c2VhbA==', kind: 'seal' },
      {
        ...base,
        baseVersion: 2,
        at: [70, 80],
        name: 'sign.jpg',
        data: 'c2lnbg==',
        kind: 'signature',
      },
    ]);
    expect(object('p0-2')).toMatchObject({
      type: 'image',
      name: 'photo.png',
      added: true,
      image: { kind: 'image', pixelWidth: 200, pixelHeight: 100, dpi: 150 },
    });
    expect(object('p0-2').image?.opacity).toBeUndefined();
    expect(object('p0-3')).toMatchObject({
      name: '公章.png',
      image: { kind: 'seal', opacity: 0.95 },
    });
    const seal = object('p0-3').bbox;
    expect([seal.x, seal.y]).toEqual([50, 60]);
    expect(seal.width).toBeCloseTo(mmToPt(40));
    expect(seal.height).toBeCloseTo(mmToPt(20));
    expect(object('p0-4').image).toMatchObject({ kind: 'signature', opacity: 0.95 });
    expect(object('p0-4').bbox.width).toBeCloseTo(mmToPt(30));
    expect(store.getState().documents['engine-1']!.selection).toEqual(['p0-4']);
  });

  it('改印章的不透明度：发 edit.setStyle，新值随对象列表回来，撤销恢复', async () => {
    const { engine, editor, object, placedImages } = await attached();
    editor.placeImage!(0, new File(['seal'], 'seal.png'), { x: 50, y: 60 }, 'seal');
    await placedImages(1);
    editor.setImageOpacity!('p0-2', 0.6);
    await flush();
    expect(engine.transport.sent(METHOD.EDIT_SET_STYLE)).toEqual([
      { docId: 1, baseVersion: 1, ids: [2], opacity: 0.6 },
    ]);
    expect(object('p0-2').image?.opacity).toBe(0.6);
    editor.undo();
    await flush();
    expect(object('p0-2').image?.opacity).toBe(0.95);
  });

  it('普通图片没有不透明度：引擎拒绝，原因告诉用户', async () => {
    const { editor, notices, object, placedImages } = await attached();
    editor.placeImage!(0, new File(['photo'], 'photo.png'), { x: 30, y: 40 });
    await placedImages(1);
    editor.setImageOpacity!('p0-2', 0.6);
    await flush();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'error' });
    expect(notices[0]!.message).toContain('请选择图片印章或签名');
    expect(object('p0-2').image?.opacity).toBeUndefined();
  });

  it('超过大小上限的文件不读、不发，原因告诉用户', async () => {
    const { engine, editor, notices } = await attached();
    const huge = new File(['x'], 'huge.png');
    Object.defineProperty(huge, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    editor.placeImage!(0, huge, { x: 30, y: 40 }, 'seal');
    await flush();
    expect(engine.transport.sent(METHOD.COMP_PLACE_IMAGE)).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.message).toContain(
      format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) }),
    );
  });

  it('放成了才调 placed：读不了的文件没放成，不调', async () => {
    const { editor, placedImages } = await attached();
    const placed = vi.fn<() => void>();
    const huge = new File(['x'], 'huge.png');
    Object.defineProperty(huge, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    editor.placeImage!(0, huge, { x: 30, y: 40 }, 'seal', placed);
    editor.placeImage!(0, new File(['seal'], 'seal.png'), { x: 50, y: 60 }, 'seal', placed);
    await placedImages(1);
    expect(placed).toHaveBeenCalledTimes(1);
  });
});
