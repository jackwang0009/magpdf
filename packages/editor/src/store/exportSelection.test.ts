import { describe, expect, it } from 'vitest';
import type { DocumentSnapshot, PageObject } from '../document/types';
import { createEditorStore } from './editorStore';
import { exportableSelection } from './exportSelection';

const shape = (id: string): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x: 10, y: 10, width: 20, height: 20 },
});

/** 两页：第 1 页两个对象，第 2 页一个。 */
const snapshot: DocumentSnapshot = {
  id: 'engine-1',
  name: '合同.pdf',
  dirty: false,
  version: 0,
  pages: [
    { index: 0, width: 300, height: 400, objects: [shape('p0-1'), shape('p0-2')] },
    { index: 1, width: 300, height: 400, objects: [shape('p1-3')] },
  ],
};

function doc(hidden: readonly string[] = []) {
  const store = createEditorStore();
  store.getState().openDocument(snapshot);
  if (hidden.length > 0) store.getState().setHidden('engine-1', hidden, true);
  return store.getState().documents['engine-1'];
}

describe('能一起导出为图片的对象', () => {
  it('同一页上的一个或几个：给出页和对象', () => {
    expect(exportableSelection(doc(), ['p1-3'])).toEqual({
      page: 1,
      ids: ['p1-3'],
      objects: [shape('p1-3')],
    });
    expect(exportableSelection(doc(), ['p0-2', 'p0-1'])).toMatchObject({
      page: 0,
      ids: ['p0-2', 'p0-1'],
    });
  });

  it('没有、跨页、有不在页面上的、有隐藏的，都不能', () => {
    expect(exportableSelection(undefined, ['p0-1'])).toBeNull();
    expect(exportableSelection(doc(), [])).toBeNull();
    expect(exportableSelection(doc(), ['p0-1', 'p1-3'])).toBeNull();
    expect(exportableSelection(doc(), ['p0-1', 'p0-9'])).toBeNull();
    expect(exportableSelection(doc(['p0-2']), ['p0-1', 'p0-2'])).toBeNull();
    // 别的对象藏着不影响
    expect(exportableSelection(doc(['p0-2']), ['p0-1'])).not.toBeNull();
  });

  it('整个选上的编组：藏着的成员不算，导出看得见的；整组都藏着不能', () => {
    const groups = [{ id: '000000a1' }];
    const grouped: DocumentSnapshot = {
      ...snapshot,
      pages: [
        {
          ...snapshot.pages[0]!,
          objects: snapshot.pages[0]!.objects.map((o) => ({ ...o, groups })),
        },
        snapshot.pages[1]!,
      ],
    };
    const hiding = (...ids: string[]) => {
      const store = createEditorStore();
      store.getState().openDocument(grouped);
      store.getState().setHidden('engine-1', ids, true);
      return store.getState().documents['engine-1'];
    };
    expect(exportableSelection(hiding('p0-2'), ['p0-1', 'p0-2'])).toMatchObject({
      ids: ['p0-1'],
    });
    expect(exportableSelection(hiding('p0-1', 'p0-2'), ['p0-1', 'p0-2'])).toBeNull();
  });
});
