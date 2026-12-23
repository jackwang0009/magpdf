import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import {
  copyBlocked,
  copyObjects,
  cutBlocked,
  cutObjects,
  duplicateObjects,
  pasteCenter,
  pasteClipboard,
} from './clipboard';
import { createEditorStore } from './editorStore';

const box = { x: 10, y: 20, width: 40, height: 10 };
const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: box,
  ...extra,
});

/** 第 1 页：a、b、锁着的 l、套打底图 bg、骑缝章分片 s；第 2 页只能叠加内容：原有的 o、新加的 n。 */
function open() {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '提单.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        index: 0,
        width: 600,
        height: 800,
        objects: [
          object('bg', { backdrop: true, locked: true }),
          object('a'),
          object('b'),
          object('l', { locked: true }),
          object('s', {
            image: {
              kind: 'seal',
              name: '章.png',
              pixelWidth: 1,
              pixelHeight: 1,
              dpi: 72,
              seam: { group: 'g', index: 1, count: 2 },
            },
          }),
        ],
      },
      {
        index: 1,
        width: 600,
        height: 800,
        objects: [object('o'), object('n', { added: true })],
        overlayOnly: { reason: '测试' },
      },
    ],
  });
  return store;
}

const doc = (store: ReturnType<typeof open>) => store.getState().documents.doc;

function editor(extra: Partial<DocumentEditor> = {}): DocumentEditor {
  return {
    copyObjects: vi.fn(),
    cutObjects: vi.fn(),
    duplicateObjects: vi.fn(),
    pasteObjects: vi.fn(),
    pasteImage: vi.fn(),
    pageKey: (page: number) => 20 + page,
    ...extra,
  } as unknown as DocumentEditor;
}

describe('能不能复制、剪切', () => {
  it('要在同一页、不是套打底图、没藏起来；锁定的、只能叠加页上原有的能复制', () => {
    const store = open();
    const can = editor();
    const reason = (ids: string[]) => copyBlocked(doc(store), ids, can);
    expect(reason(['a', 'b'])).toBeNull();
    expect(reason(['l'])).toBeNull();
    expect(reason(['o'])).toBeNull();
    expect(reason([])).toBe('');
    expect(reason(['a', 'o'])).toBe(t.clipboard.samePage);
    expect(reason(['bg'])).toBe(t.clipboard.noBackdrop);
    expect(copyBlocked(doc(store), ['a'], undefined)).toBe(t.clipboard.unsupported);
    store.getState().setHidden('doc', ['a'], true);
    expect(reason(['a'])).toBe(t.clipboard.hiddenObject);
  });

  it('整个选上的编组里藏着的成员跟着整组复制；只选了一部分时还是不能', () => {
    const store = open();
    const snapshot = doc(store)!.snapshot;
    const groups = [{ id: '000000a1' }];
    store.getState().updateSnapshot('doc', {
      ...snapshot,
      pages: [
        {
          ...snapshot.pages[0]!,
          objects: snapshot.pages[0]!.objects.map((o) =>
            o.id === 'a' || o.id === 'b' ? { ...o, groups } : o,
          ),
        },
        snapshot.pages[1]!,
      ],
    });
    store.getState().setHidden('doc', ['a'], true);
    expect(copyBlocked(doc(store), ['a', 'b'], editor())).toBeNull();
    expect(copyBlocked(doc(store), ['a'], editor())).toBe(t.clipboard.hiddenObject);
  });

  it('剪切还要能删', () => {
    const store = open();
    const can = editor();
    const reason = (ids: string[]) => cutBlocked(doc(store), ids, can);
    expect(reason(['a'])).toBeNull();
    expect(reason(['l'])).toBe(t.clipboard.cutLocked);
    expect(reason(['o'])).toBe(t.clipboard.cutFrozen);
    expect(reason(['n'])).toBeNull();
    store.getState().setLocked('doc', ['b'], true);
    expect(reason(['a', 'b'])).toBe(t.clipboard.cutLocked);
  });
});

describe('粘到哪里', () => {
  const record = { bounds: { x: 100, y: 100, width: 40, height: 20 }, pastes: 0 };
  const page = { width: 600, height: 800 };
  const point = { x: 7, y: 8 };

  it('复制的那一页上往右下挪 5 mm，接着粘每次再挪 5 mm', () => {
    const step = mmToPt(5);
    expect(pasteCenter(record, true, page, point, 'auto')).toEqual({
      x: 120 + step,
      y: 110 + step,
    });
    expect(pasteCenter({ ...record, pastes: 2 }, true, page, point, 'auto')).toEqual({
      x: 120 + 3 * step,
      y: 110 + 3 * step,
    });
  });

  it('别的页原位；一半以上在页外就放到视口中间', () => {
    expect(pasteCenter(record, false, page, point, 'auto')).toBeNull();
    const out = { bounds: { x: 570, y: 100, width: 80, height: 20 }, pastes: 0 };
    expect(pasteCenter(out, false, page, point, 'auto')).toEqual(point);
    const half = { bounds: { x: 560, y: 100, width: 80, height: 20 }, pastes: 0 };
    expect(pasteCenter(half, false, page, point, 'auto')).toBeNull();
    // 横线的外框高是 0
    const line = { bounds: { x: 10, y: 10, width: 80, height: 0 }, pastes: 0 };
    expect(pasteCenter(line, false, page, point, 'auto')).toBeNull();
  });

  it('原位粘贴是原位，右键菜单里的粘贴放在点的地方', () => {
    expect(pasteCenter(record, true, page, point, 'inPlace')).toBeNull();
    expect(pasteCenter(record, true, page, point, 'at')).toEqual(point);
  });
});

describe('复制、剪切、粘贴', () => {
  const content = (token: string | null, images: File[] = []) => ({ token, images });
  const target = { page: 0, point: { x: 300, y: 400 } };

  it('复制成了记下这一份、写系统剪贴板、状态栏说一声', async () => {
    const store = open();
    const write = vi.fn(() => true);
    const copy = vi.fn((_ids, feedback) =>
      feedback.done({ token: 'k1', count: 2, bounds: box, pageKey: 20, text: '收货人' }),
    );
    copyObjects(store, 'doc', ['a', 'b'], editor({ copyObjects: copy }), write);
    await Promise.resolve();
    expect(write).toHaveBeenCalledWith({ token: 'k1', title: '提单.pdf', text: '收货人' });
    expect(store.getState().clipboard).toMatchObject({
      token: 'k1',
      documentId: 'doc',
      pageKey: 20,
      pastes: 0,
    });
    expect(store.getState().statusMessage?.text).toBe(format(t.clipboard.copied, { n: 2 }));
  });

  it('写不进系统剪贴板、引擎拒绝时状态栏照说', async () => {
    const store = open();
    const copy = vi.fn((_ids, feedback) =>
      feedback.done({ token: 'k1', count: 1, bounds: box, pageKey: 20, text: '' }),
    );
    copyObjects(store, 'doc', ['a'], editor({ copyObjects: copy }), () => false);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().statusMessage?.text).toBe(t.clipboard.unwritten);
    const refuse = vi.fn((_ids, feedback) => feedback.failed('识别出的文字层不能复制'));
    copyObjects(store, 'doc', ['a'], editor({ copyObjects: refuse }), () => true);
    expect(store.getState().statusMessage).toMatchObject({
      text: '识别出的文字层不能复制',
      tone: 'warning',
    });
  });

  it('剪切：删掉了才说“已剪切”；复制成了删不掉时说原因', async () => {
    const store = open();
    const copied = { token: 'k1', count: 1, bounds: box, pageKey: 20, text: '' };
    const cut = vi.fn((_ids, _options, feedback) => {
      feedback.copied(copied);
      feedback.done();
    });
    cutObjects(store, 'doc', ['a'], editor({ cutObjects: cut }), () => true);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().statusMessage?.text).toBe(format(t.clipboard.cut, { n: 1 }));
    const refused = vi.fn((_ids, _options, feedback) => {
      feedback.copied(copied);
      feedback.failed('页面保真校验未通过，只能叠加内容');
    });
    cutObjects(store, 'doc', ['a'], editor({ cutObjects: refused }), () => true);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().statusMessage?.text).toBe('页面保真校验未通过，只能叠加内容');
  });

  it('剪切的里面有骑缝章的分片时先问', () => {
    const store = open();
    const can = editor();
    cutObjects(store, 'doc', ['a', 's'], can, () => true);
    expect(can.cutObjects).not.toHaveBeenCalled();
    expect(store.getState().seamDeleteQuestion).toEqual({
      documentId: 'doc',
      ids: ['a', 's'],
      parts: 1,
      cut: true,
    });
  });

  it('不能剪的说原因', () => {
    const store = open();
    const can = editor();
    cutObjects(store, 'doc', ['l'], can, () => true);
    duplicateObjects(store, 'doc', ['bg'], can);
    expect(can.cutObjects).not.toHaveBeenCalled();
    expect(can.duplicateObjects).not.toHaveBeenCalled();
    expect(store.getState().statusMessage?.text).toBe(t.clipboard.noBackdrop);
  });

  it('记号对得上就粘引擎里那一份，同一页接着粘记下次数；对不上又没有图片时说没有可粘的', () => {
    const store = open();
    store.getState().setClipboard({
      token: 'k1',
      count: 1,
      documentId: 'doc',
      pageKey: 20,
      bounds: box,
      pastes: 0,
    });
    const can = editor();
    pasteClipboard(store, 'doc', can, content('k1'), target, 'auto');
    pasteClipboard(store, 'doc', can, content('k1'), target, 'auto');
    const step = mmToPt(5);
    expect(vi.mocked(can.pasteObjects!).mock.calls.map((call) => call[2])).toEqual([
      { x: 30 + step, y: 25 + step },
      { x: 30 + 2 * step, y: 25 + 2 * step },
    ]);
    pasteClipboard(store, 'doc', can, content('别的软件的'), target, 'auto');
    expect(can.pasteObjects).toHaveBeenCalledTimes(2);
    expect(store.getState().statusMessage?.text).toBe(t.clipboard.nothing);
  });

  it('是图片就当图片置入；太大的不收', () => {
    const store = open();
    const can = editor();
    const png = new File([new Uint8Array(4)], '图.png', { type: 'image/png' });
    pasteClipboard(store, 'doc', can, content(null, [png]), target, 'auto');
    expect(can.pasteImage).toHaveBeenCalledWith(0, png, target.point, expect.anything());
    const large = new File([], '大.png', { type: 'image/png' });
    Object.defineProperty(large, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    pasteClipboard(store, 'doc', can, content(null, [large]), target, 'auto');
    expect(can.pasteImage).toHaveBeenCalledTimes(1);
    expect(store.getState().statusMessage?.text).toContain('MiB');
  });
});
