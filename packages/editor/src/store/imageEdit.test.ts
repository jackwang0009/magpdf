import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from './editorStore';
import { canEditImage, editableImageSelection, replaceImage, selectedImage } from './imageEdit';

const image = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'image',
  name: id,
  bbox: { x: 10, y: 10, width: 100, height: 50 },
  ...extra,
});

/** 第 1 页是一般页面，第 2 页只能添加内容。 */
function setup() {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        index: 0,
        width: 300,
        height: 440,
        objects: [
          image('a'),
          image('locked', { locked: true }),
          image('seam', {
            image: {
              kind: 'seal',
              name: '章.png',
              pixelWidth: 10,
              pixelHeight: 100,
              dpi: 100,
              seam: { group: 'g', index: 1, count: 2 },
            },
          }),
          image('backdrop', { backdrop: true, locked: true }),
          { id: 'path', type: 'path', name: '框', bbox: { x: 0, y: 0, width: 1, height: 1 } },
        ],
      },
      {
        index: 1,
        width: 300,
        height: 440,
        overlayOnly: { reason: '测试' },
        objects: [image('old'), image('new', { added: true })],
      },
    ],
  });
  const replaced: { readonly id: string; readonly feedback: EditFeedback }[] = [];
  const editor = {
    readImageCrop: () => Promise.reject(new Error('用不着')),
    cropImage: () => undefined,
    replaceImage: (id: string, _file: File, feedback: EditFeedback) =>
      replaced.push({ id, feedback }),
  } as unknown as DocumentEditor;
  const doc = () => store.getState().documents.doc!;
  const status = () => store.getState().statusMessage;
  return { store, editor, replaced, doc, status };
}

describe('裁剪、替换图片能不能做', () => {
  it('图片可以；锁定的、套打底图、骑缝章分片、别的对象、只能添加内容的页上原有的不行', () => {
    const { doc, editor } = setup();
    const can = (id: string) => canEditImage(doc(), id, editor);
    expect([can('a'), can('new')]).toEqual([true, true]);
    for (const id of ['locked', 'seam', 'backdrop', 'path', 'old', '没有']) {
      expect(can(id), id).toBe(false);
    }
  });

  it('图层面板里锁定、隐藏的不行；没有修改入口（模拟文档）不行', () => {
    const { store, doc, editor } = setup();
    store.getState().setLocked('doc', ['a'], true);
    expect(canEditImage(doc(), 'a', editor)).toBe(false);
    store.getState().setLocked('doc', ['a'], false);
    store.getState().setHidden('doc', ['a'], true);
    expect(canEditImage(doc(), 'a', editor)).toBe(false);
    store.getState().setHidden('doc', ['a'], false);
    expect(canEditImage(doc(), 'a', undefined)).toBe(false);
    expect(canEditImage(doc(), 'a', editor)).toBe(true);
  });

  it('菜单只认选中的正好一张图', () => {
    const { store, doc, editor } = setup();
    const select = (...ids: string[]) => store.getState().setSelection('doc', ids);
    expect(selectedImage(doc())).toBeNull();
    select('a');
    expect(selectedImage(doc())?.id).toBe('a');
    expect(editableImageSelection(doc(), editor)).toBe('a');
    select('seam');
    expect(selectedImage(doc())?.id).toBe('seam');
    expect(editableImageSelection(doc(), editor)).toBeNull();
    for (const ids of [['path'], ['a', 'new'], ['backdrop']]) {
      select(...ids);
      expect(selectedImage(doc())).toBeNull();
    }
  });
});

describe('替换图片', () => {
  const file = (size = 100) => {
    const made = new File(['x'], '照片.jpg');
    Object.defineProperty(made, 'size', { value: size });
    return made;
  };

  it('状态栏先说正在替换，做成了说换成了哪个文件；没成说原因', () => {
    const { store, editor, replaced, status } = setup();
    replaceImage(store, 'doc', 'a', editor, file());
    expect(status()?.text).toBe(t.imageEdit.replacing);
    replaced[0]!.feedback.done?.();
    expect(status()?.text).toBe(format(t.imageEdit.replaced, { name: '照片.jpg' }));
    replaceImage(store, 'doc', 'a', editor, file());
    replaced[1]!.feedback.failed('替换后外观会变，不能替换这张图');
    expect(status()).toMatchObject({ text: '替换后外观会变，不能替换这张图', tone: 'warning' });
  });

  it('文件太大、这张图现在换不了：不发命令', () => {
    const { store, editor, replaced, status } = setup();
    replaceImage(store, 'doc', 'a', editor, file(MAX_IMAGE_FILE_BYTES + 1));
    expect(status()?.text).toBe(
      format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) }),
    );
    replaceImage(store, 'doc', 'seam', editor, file());
    expect(status()?.text).toBe(t.host.cannotEdit);
    expect(replaced).toHaveLength(0);
  });
});
