import { describe, expect, it } from 'vitest';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from './editorStore';
import type { EditorStore } from './editorStore';
import { canExplodeForm, explodableSelection, explodeForm } from './formExplode';

const box = { x: 0, y: 0, width: 10, height: 10 };
const form = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'form',
  name: `内容组 ${id}`,
  bbox: box,
  ...extra,
});
const path = (id: string): PageObject => ({ id, type: 'path', name: `路径 ${id}`, bbox: box });

/** 开一份文档，第 1 页上有这些对象；`page` 补充页面的信息（只能添加内容等）。 */
function open(objects: readonly PageObject[], page: Partial<PageSnapshot> = {}): EditorStore {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [...objects], ...page }],
  });
  return store;
}

const doc = (store: EditorStore) => store.getState().documents.doc;

/** 只会拆开内容组的修改入口：记下每次收到的对象和回调。 */
function explodingEditor() {
  const calls: { id: string; feedback: EditFeedback<{ count: number }> | undefined }[] = [];
  const editor = {
    explodeForm: (id: string, feedback?: EditFeedback<{ count: number }>) =>
      calls.push({ id, feedback }),
  } as unknown as DocumentEditor;
  return { editor, calls };
}

describe('能不能拆开内容组', () => {
  it('内容组、修改入口会拆：能拆', () => {
    const { editor } = explodingEditor();
    const store = open([form('f1')]);
    expect(canExplodeForm(doc(store), 'f1', editor)).toBe(true);
  });

  it('没有修改入口（模拟文档），或者修改入口不会拆：不能拆', () => {
    const store = open([form('f1')]);
    expect(canExplodeForm(doc(store), 'f1', undefined)).toBe(false);
    expect(canExplodeForm(doc(store), 'f1', null)).toBe(false);
    expect(canExplodeForm(doc(store), 'f1', {} as DocumentEditor)).toBe(false);
  });

  it('不是内容组（路径、组件）：不能拆', () => {
    const { editor } = explodingEditor();
    const component: PageObject = { ...path('c1'), type: 'component' };
    const store = open([path('r1'), component]);
    expect(canExplodeForm(doc(store), 'r1', editor)).toBe(false);
    expect(canExplodeForm(doc(store), 'c1', editor)).toBe(false);
  });

  it('识别出来的文字层：不能拆', () => {
    const { editor } = explodingEditor();
    const store = open([form('o1', { ocrText: true })]);
    expect(canExplodeForm(doc(store), 'o1', editor)).toBe(false);
  });

  it('锁定的（文件里锁着的、图层面板锁了的）、图层面板里隐藏的：不能拆', () => {
    const { editor } = explodingEditor();
    const store = open([form('f1', { locked: true }), form('f2'), form('f3')]);
    store.getState().setLocked('doc', ['f2'], true);
    store.getState().setHidden('doc', ['f3'], true);
    expect(['f1', 'f2', 'f3'].map((id) => canExplodeForm(doc(store), id, editor))).toEqual([
      false,
      false,
      false,
    ]);
    store.getState().setLocked('doc', ['f2'], false);
    expect(canExplodeForm(doc(store), 'f2', editor)).toBe(true);
  });

  it('只能叠加内容的页上原有的内容组：不能拆', () => {
    const { editor } = explodingEditor();
    const store = open([form('f1')], { overlayOnly: { reason: '测试' } });
    expect(canExplodeForm(doc(store), 'f1', editor)).toBe(false);
  });

  it('对象不存在、没有文档：不能拆', () => {
    const { editor } = explodingEditor();
    const store = open([form('f1')]);
    expect(canExplodeForm(doc(store), 'nope', editor)).toBe(false);
    expect(canExplodeForm(undefined, 'f1', editor)).toBe(false);
  });
});

describe('选中的是不是一个能拆的内容组', () => {
  const { editor } = explodingEditor();

  it('正好选中一个内容组：给出它', () => {
    const store = open([form('f1'), path('r1')]);
    store.getState().setSelection('doc', ['f1']);
    expect(explodableSelection(doc(store), editor)).toBe('f1');
  });

  it('什么也没选、选了不止一个、选的不是内容组：没有', () => {
    const store = open([form('f1'), form('f2'), path('r1')]);
    expect(explodableSelection(doc(store), editor)).toBeNull();
    store.getState().setSelection('doc', ['f1', 'f2']);
    expect(explodableSelection(doc(store), editor)).toBeNull();
    store.getState().setSelection('doc', ['f1', 'r1']);
    expect(explodableSelection(doc(store), editor)).toBeNull();
    store.getState().setSelection('doc', ['r1']);
    expect(explodableSelection(doc(store), editor)).toBeNull();
    expect(explodableSelection(undefined, editor)).toBeNull();
  });

  it('选中的内容组拆不了（只能叠加内容的页上）：没有', () => {
    const store = open([form('f1')], { overlayOnly: { reason: '测试' } });
    store.getState().setSelection('doc', ['f1']);
    expect(explodableSelection(doc(store), editor)).toBeNull();
  });
});

describe('拆开内容组：进度和结果', () => {
  it('发给修改入口，状态栏先说正在拆开', () => {
    const { editor, calls } = explodingEditor();
    const store = open([form('f1')]);
    explodeForm(store, 'doc', 'f1', editor);
    expect(calls.map((call) => call.id)).toEqual(['f1']);
    expect(store.getState().statusMessage?.text).toBe(t.form.exploding);
    expect(store.getState().statusMessage?.tone).toBeUndefined();
  });

  it('成功：状态栏说拆出了几个对象、怎么撤销', () => {
    const { editor, calls } = explodingEditor();
    const store = open([form('f1')]);
    explodeForm(store, 'doc', 'f1', editor);
    calls[0]!.feedback!.done!({ count: 5 });
    expect(store.getState().statusMessage?.text).toBe(
      '已拆开内容组：5 个对象可以单独修改（Ctrl+Z 撤销）',
    );
    expect(store.getState().statusMessage?.text).toBe(
      format(t.form.exploded, { n: 5, undo: '（Ctrl+Z 撤销）' }),
    );
    expect(store.getState().statusMessage?.tone).toBeUndefined();
  });

  it('失败：状态栏用警告色，写引擎说的原因', () => {
    const { editor, calls } = explodingEditor();
    const store = open([form('f1')]);
    explodeForm(store, 'doc', 'f1', editor);
    calls[0]!.feedback!.failed('拆开后外观会变，不能拆开这个内容组（用了透明组）');
    expect(store.getState().statusMessage).toMatchObject({
      text: '拆开后外观会变，不能拆开这个内容组（用了透明组）',
      tone: 'warning',
    });
  });

  it('进行中同一个对象不重复发；做完（成功或失败）之后可以再拆', () => {
    const { editor, calls } = explodingEditor();
    const store = open([form('f1'), form('f2')]);
    explodeForm(store, 'doc', 'f1', editor);
    explodeForm(store, 'doc', 'f1', editor);
    expect(calls).toHaveLength(1);
    // 再点的时候状态栏还是说正在拆开
    expect(store.getState().statusMessage?.text).toBe(t.form.exploding);
    // 别的内容组不受影响
    explodeForm(store, 'doc', 'f2', editor);
    expect(calls.map((call) => call.id)).toEqual(['f1', 'f2']);

    calls[0]!.feedback!.failed('不行');
    explodeForm(store, 'doc', 'f1', editor);
    expect(calls.map((call) => call.id)).toEqual(['f1', 'f2', 'f1']);
    calls[2]!.feedback!.done!({ count: 3 });
    explodeForm(store, 'doc', 'f1', editor);
    expect(calls).toHaveLength(4);
  });

  it('各份文档的修改入口各管各的：同一个对象 id 在另一份文档里不算在拆', () => {
    const first = explodingEditor();
    const second = explodingEditor();
    const store = open([form('f1')]);
    explodeForm(store, 'doc', 'f1', first.editor);
    explodeForm(store, 'doc', 'f1', second.editor);
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
  });

  it('条件不满足：什么也不发，状态栏不动', () => {
    const { editor, calls } = explodingEditor();
    const store = open([path('r1'), form('f1', { locked: true })]);
    explodeForm(store, 'doc', 'r1', editor);
    explodeForm(store, 'doc', 'f1', editor);
    explodeForm(store, 'doc', 'nope', editor);
    explodeForm(store, 'none', 'f1', editor);
    explodeForm(store, 'doc', 'f1', undefined);
    expect(calls).toEqual([]);
    expect(store.getState().statusMessage).toBeNull();
  });
});
