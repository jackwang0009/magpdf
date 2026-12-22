import { describe, expect, it } from 'vitest';
import type { PageObject } from '../document/types';
import { createEditorStore } from './editorStore';
import {
  hiddenObjects,
  hiddenPerPage,
  needsHiddenQuestion,
  undeletableHidden,
} from './hiddenObjects';

const object = (id: string, patch: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x: 0, y: 0, width: 10, height: 10 },
  ...patch,
});

/** 两页：第 1 页一个普通对象、一个文件里锁着的；第 2 页只能叠加内容，一个原有的、一个新放的。 */
function setup() {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '合同.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        index: 0,
        width: 600,
        height: 800,
        objects: [object('p0-1'), object('p0-2', { locked: true })],
      },
      {
        index: 1,
        width: 600,
        height: 800,
        overlayOnly: { reason: '原因' },
        objects: [object('p1-3'), object('p1-4', { added: true })],
      },
    ],
  });
  const doc = () => store.getState().documents['doc']!;
  const hide = (...ids: string[]) => store.getState().setHidden('doc', ids, true);
  return { store, doc, hide };
}

describe('隐藏的对象', () => {
  it('只算现在还在页面上的：记录里撤销掉、删掉了的编号不数', () => {
    const { doc, hide } = setup();
    expect(hiddenObjects(doc())).toEqual([]);
    expect(hiddenPerPage(doc())).toEqual([0, 0]);
    hide('p1-4', 'p0-1', 'p0-9');
    expect(hiddenObjects(doc()).map((o) => o.id)).toEqual(['p0-1', 'p1-4']);
    expect(hiddenPerPage(doc())).toEqual([1, 1]);
  });

  it('保存前要不要问：藏着的超出了上次选“照常保存”时的那些才问', () => {
    const { store, doc, hide } = setup();
    expect(needsHiddenQuestion(doc())).toBe(false);
    hide('p0-9');
    // 只有一个不在页面上的编号：不问
    expect(needsHiddenQuestion(doc())).toBe(false);
    hide('p0-1');
    expect(needsHiddenQuestion(doc())).toBe(true);
    store.getState().keepHidden('doc');
    expect(needsHiddenQuestion(doc())).toBe(false);
    // 少藏了不用问，又多藏了别的要问
    store.getState().setHidden('doc', ['p0-1'], false);
    expect(needsHiddenQuestion(doc())).toBe(false);
    hide('p1-4');
    expect(needsHiddenQuestion(doc())).toBe(true);
  });

  it('引擎重启清掉记录时，“照常保存”记下的也清掉', () => {
    const { store, doc, hide } = setup();
    hide('p0-1');
    store.getState().keepHidden('doc');
    store.getState().setHidden('doc', ['p0-1'], false);
    store.getState().clearHiddenAndLocked('doc');
    expect(doc().hiddenKept).toBeUndefined();
  });

  it('删不掉的：锁定的（文件里的、这次锁的），只能叠加内容的页上原有的', () => {
    const { store, doc, hide } = setup();
    hide('p0-1', 'p1-4');
    expect(undeletableHidden(doc())).toBeNull();
    hide('p1-3');
    expect(undeletableHidden(doc())).toEqual({ reason: 'frozen', count: 1 });
    // 锁定的先说
    hide('p0-2');
    expect(undeletableHidden(doc())).toEqual({ reason: 'locked', count: 1 });
    store.getState().setLocked('doc', ['p0-1'], true);
    expect(undeletableHidden(doc())).toEqual({ reason: 'locked', count: 2 });
  });
});
