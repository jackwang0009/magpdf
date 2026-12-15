import { describe, expect, it } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { deleteNow, requestDelete } from './deleteRequest';
import { createEditorStore } from './editorStore';

const bbox = { x: 0, y: 0, width: 10, height: 10 };

function path(id: string): PageObject {
  return { id, type: 'path', name: `框 ${id}`, bbox };
}

/** 骑缝章的一条分片：印章图片，带 `seam`。 */
function part(id: string, index: number): PageObject {
  return {
    id,
    type: 'image',
    name: '公章.png',
    bbox,
    image: {
      kind: 'seal',
      name: '公章.png',
      pixelWidth: 10,
      pixelHeight: 10,
      dpi: 72,
      seam: { group: 'seam-1', index, count: 3 },
    },
  };
}

/** 三页的文档：第 1 页有框 a 和一条分片 s1，第 2 页有分片 s2，第 3 页有分片 s3（同一枚章）。 */
function setup() {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      { index: 0, width: 600, height: 800, objects: [path('a'), part('s1', 1)] },
      { index: 1, width: 600, height: 800, objects: [part('s2', 2)] },
      { index: 2, width: 600, height: 800, objects: [part('s3', 3)] },
    ],
  });
  const calls: (readonly unknown[])[] = [];
  const editor = {
    deleteObjects: (...args: readonly unknown[]) => calls.push(args),
  } as unknown as DocumentEditor;
  const ids = () =>
    store
      .getState()
      .documents.doc!.snapshot.pages.flatMap((page) => page.objects)
      .map((object) => object.id);
  return { store, editor, calls, ids };
}

describe('删除：要不要先问', () => {
  it('没有骑缝章的分片：照常删，只交给修改入口要删的对象，没有多余的参数', () => {
    const { store, editor, calls } = setup();
    expect(requestDelete(store, 'doc', ['a'], editor)).toBe(true);
    expect(calls).toEqual([[['a']]]);
    expect(store.getState().seamDeleteQuestion).toBeNull();
  });

  it('选中的有分片：不删，记下要问的事（要删哪些、其中几条是分片），返回 false 等回答', () => {
    const { store, editor, calls, ids } = setup();
    expect(requestDelete(store, 'doc', ['s2'], editor)).toBe(false);
    expect(calls).toEqual([]);
    expect(ids()).toEqual(['a', 's1', 's2', 's3']);
    expect(store.getState().seamDeleteQuestion).toEqual({
      documentId: 'doc',
      ids: ['s2'],
      parts: 1,
    });
  });

  it('选中的分片和别的对象混着：分片数只算分片的，别的对象照样在要删的清单里', () => {
    const { store, editor } = setup();
    expect(requestDelete(store, 'doc', ['a', 's1', 's2'], editor)).toBe(false);
    expect(store.getState().seamDeleteQuestion).toEqual({
      documentId: 'doc',
      ids: ['a', 's1', 's2'],
      parts: 2,
    });
  });

  it('要删的清单是复制下来的：之后选区怎么变都不影响问题', () => {
    const { store, editor } = setup();
    const wanted = ['s1'];
    requestDelete(store, 'doc', wanted, editor);
    wanted.push('a');
    expect(store.getState().seamDeleteQuestion?.ids).toEqual(['s1']);
  });

  it('什么也没选：什么也不做', () => {
    const { store, editor, calls } = setup();
    expect(requestDelete(store, 'doc', [], editor)).toBe(true);
    expect(calls).toEqual([]);
    expect(store.getState().seamDeleteQuestion).toBeNull();
  });

  it('文档不是引擎打开的（没有修改入口）：没有分片，直接从快照里删', () => {
    const { store, ids } = setup();
    expect(requestDelete(store, 'doc', ['a'], null)).toBe(true);
    expect(ids()).toEqual(['s1', 's2', 's3']);
  });

  it('文档关了，等着回答的问题跟着作废；别的文档的问题不动', () => {
    const { store, editor } = setup();
    store
      .getState()
      .openDocument({ id: 'other', name: '别的.pdf', dirty: false, version: 0, pages: [] });
    requestDelete(store, 'doc', ['s1'], editor);
    store.getState().closeDocument('other');
    expect(store.getState().seamDeleteQuestion).not.toBeNull();
    store.getState().closeDocument('doc');
    expect(store.getState().seamDeleteQuestion).toBeNull();
  });
});

describe('删除：照回答删', () => {
  it('全部删除：告诉修改入口连同别的页上同一枚章的分片一起删', () => {
    const { store, editor, calls } = setup();
    deleteNow(store, 'doc', ['s2'], editor, true);
    expect(calls).toEqual([[['s2'], { withSeamGroup: true }]]);
  });

  it('只删选中的：和平常的删除一样，不带别的参数', () => {
    const { store, editor, calls } = setup();
    deleteNow(store, 'doc', ['s2'], editor, false);
    expect(calls).toEqual([[['s2']]]);
  });

  it('没有修改入口：直接从快照里删，不管回答是什么', () => {
    const { store, ids } = setup();
    deleteNow(store, 'doc', ['s2'], undefined, true);
    expect(ids()).toEqual(['a', 's1', 's3']);
  });
});
