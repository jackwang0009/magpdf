// 进到编组里面（store 的 `groupScope`）：什么时候退一层、什么时候全出来。
import { describe, expect, it } from 'vitest';
import type { PageObject, PageSnapshot } from '../document/types';
import { createEditorStore } from './editorStore';

const A = { id: '000000a1' };
const B = { id: '000000b2' };
const box = { x: 0, y: 0, width: 10, height: 10 };
const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: box,
  ...extra,
});

/** 第 1 页：1、2 在组 A 里的组 B，3 只在组 A，4 不在组里。第 2 页：5。 */
const pages: PageSnapshot[] = [
  {
    index: 0,
    width: 300,
    height: 440,
    objects: [
      object('p0-1', { groups: [A, B] }),
      object('p0-2', { groups: [A, B] }),
      object('p0-3', { groups: [A] }),
      object('p0-4'),
    ],
  },
  { index: 1, width: 300, height: 440, objects: [object('p1-5')] },
];

const open = (id: string) => ({ id, name: `${id}.pdf`, dirty: false, version: 0, pages });

/** 打开一份文档，进到组 A 里的组 B，选着 1。 */
function setup() {
  const store = createEditorStore();
  store.getState().openDocument(open('d'));
  store.getState().setSelection('d', ['p0-1']);
  store.getState().setGroupScope('d', { page: 0, ids: [A.id, B.id] });
  const scope = () => store.getState().documents['d']!.groupScope;
  return { store, scope };
}

describe('进到编组里面', () => {
  it('选区还在这一层里时留着', () => {
    const { store, scope } = setup();
    store.getState().setSelection('d', ['p0-2']);
    expect(scope()).toEqual({ page: 0, ids: [A.id, B.id] });
  });

  it('选到这一层外面就全出来', () => {
    const { store, scope } = setup();
    store.getState().setSelection('d', ['p0-3']);
    expect(scope()).toBeUndefined();
  });

  it('换页、开填写顺序就出来', () => {
    const first = setup();
    first.store.getState().setCurrentPage('d', 1);
    expect(first.scope()).toBeUndefined();
    const second = setup();
    second.store.getState().setTabOrderMode('d', true);
    expect(second.scope()).toBeUndefined();
  });

  it('换到别的文档就出来', () => {
    const { store, scope } = setup();
    store.getState().openDocument(open('e'));
    expect(scope()).toBeUndefined();
    store.getState().setGroupScope('e', { page: 0, ids: [A.id] });
    store.getState().activateDocument('d');
    expect(store.getState().documents['e']!.groupScope).toBeUndefined();
  });

  it('里层的组没了退到外层，外层也没了就出来', () => {
    const { store, scope } = setup();
    const change = (version: number, groups: (o: PageObject) => PageObject) =>
      store.getState().updateSnapshot('d', {
        ...open('d'),
        version,
        pages: [{ ...pages[0]!, objects: pages[0]!.objects.map(groups) }, pages[1]!],
      });
    change(1, (o) => (o.groups ? { ...o, groups: [A] } : o));
    expect(scope()).toEqual({ page: 0, ids: [A.id] });
    change(2, ({ groups: _groups, ...rest }) => rest);
    expect(scope()).toBeUndefined();
  });
});
