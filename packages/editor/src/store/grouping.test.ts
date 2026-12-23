// 编组、取消编组、改名、锁定的统一入口：什么时候做不了、发给引擎什么、只记在界面里的是哪些。
import { describe, expect, it } from 'vitest';
import type {
  DocumentEditor,
  EditFeedback,
  MetaPatch,
  MetaTarget,
} from '../document/documentEditor';
import type { PageObject, PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from './editorStore';
import {
  groupBlocked,
  groupSelection,
  lockState,
  rename,
  renameBlocked,
  selectionTargets,
  setLocked,
  ungroupBlocked,
  ungroupSelection,
} from './grouping';

const A = { id: '000000a1' };
const box = { x: 0, y: 0, width: 10, height: 10 };
const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: box,
  ...extra,
});

/** 第 1 页：1、2 单独的，3、4 在组 A；5 套打底图；6 识别文字层；7 自己锁着。第 2 页：8。第 3 页只能叠加：9 原有、10 新加。 */
function pages(): PageSnapshot[] {
  const page = (index: number, objects: PageObject[], overlayOnly = false): PageSnapshot => ({
    index,
    width: 300,
    height: 440,
    objects,
    ...(overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
  });
  return [
    page(0, [
      object('p0-1'),
      object('p0-2'),
      object('p0-3', { groups: [A] }),
      object('p0-4', { groups: [A] }),
      object('p0-5', { backdrop: true, locked: true }),
      object('p0-6', { ocrText: true }),
      object('p0-7', { locked: true }),
    ]),
    page(1, [object('p1-8')]),
    page(2, [object('p2-9'), object('p2-10', { added: true })], true),
  ];
}

/** 打开一份文档；`engine` 记下修改入口收到的命令，回调由测试自己调。 */
function setup() {
  const store = createEditorStore();
  store
    .getState()
    .openDocument({ id: 'd', name: '测试.pdf', dirty: false, version: 0, pages: pages() });
  const calls: string[] = [];
  const feedbacks: EditFeedback<{ group: string }>[] = [];
  const metas: [MetaTarget, MetaPatch][] = [];
  const editor: DocumentEditor = {
    transformObjects: () => undefined,
    deleteObjects: () => undefined,
    placeComponent: () => undefined,
    updateComponent: () => undefined,
    readText: () => Promise.resolve(null),
    setText: () => undefined,
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
    setFill: () => undefined,
    reorder: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    jumpHistory: () => undefined,
    groupObjects: (ids, feedback) => {
      calls.push(`编组 ${ids.join(' ')}`);
      feedbacks.push(feedback);
    },
    ungroupObjects: (ids) => calls.push(`取消 ${ids.join(' ')}`),
    setMeta: (target, patch) => metas.push([target, patch]),
  };
  const doc = () => store.getState().documents['d']!;
  const status = () => store.getState().statusMessage?.text;
  return { store, editor, calls, feedbacks, metas, doc, status };
}

describe('编组什么时候做不了', () => {
  const { doc, editor } = setup();
  const reason = (...ids: string[]) => groupBlocked(doc(), ids, editor);

  it('没选、只选了一个、只选了一个组、不在一页', () => {
    expect(reason()).toBe(t.grouping.nothingSelected);
    expect(reason('p0-1')).toBe(t.grouping.onlyOne);
    expect(reason('p0-3', 'p0-4')).toBe(t.grouping.onlyOne);
    expect(reason('p0-1', 'p1-8')).toBe(t.grouping.samePage);
  });

  it('组只选了一部分、套打底图、识别文字层、只能添加内容的页上原有的、锁定的', () => {
    expect(reason('p0-1', 'p0-3')).toBe(t.grouping.partial);
    expect(reason('p0-1', 'p0-5')).toBe(t.grouping.backdrop);
    expect(reason('p0-1', 'p0-6')).toBe(t.grouping.ocrText);
    expect(reason('p2-9', 'p2-10')).toBe(t.grouping.overlayOnly);
    expect(reason('p0-1', 'p0-7')).toBe(t.grouping.locked);
  });

  it('一个组和一个单独的对象能编组；模拟文档上只能添加内容的页也能', () => {
    expect(reason('p0-1', 'p0-3', 'p0-4')).toBeNull();
    expect(groupBlocked(doc(), ['p2-9', 'p2-10'], undefined)).toBeNull();
  });

  it('只在这次打开锁定的、进到组里面时做不了', () => {
    const { store, doc, editor } = setup();
    store.getState().setLocked('d', ['p0-2'], true);
    expect(groupBlocked(doc(), ['p0-1', 'p0-2'], editor)).toBe(t.grouping.locked);
    store.getState().setSelection('d', ['p0-3']);
    store.getState().setGroupScope('d', { page: 0, ids: [A.id] });
    expect(groupBlocked(doc(), ['p0-3', 'p0-4'], editor)).toBe(t.grouping.inGroup);
    expect(ungroupBlocked(doc(), ['p0-3'], editor)).toBe(t.grouping.ungroupInGroup);
  });
});

describe('编组、取消编组', () => {
  it('引擎没回话时连按两下只发一次，回话后状态栏说几个', () => {
    const { store, editor, calls, feedbacks, status } = setup();
    groupSelection(store, 'd', ['p0-1', 'p0-2'], editor);
    groupSelection(store, 'd', ['p0-1', 'p0-2'], editor);
    expect(calls).toEqual(['编组 p0-1 p0-2']);
    feedbacks[0]!.done?.({ group: '00000001' });
    expect(status()).toBe(format(t.grouping.grouped, { n: 2 }));
    groupSelection(store, 'd', ['p0-1', 'p0-2'], editor);
    expect(calls).toHaveLength(2);
    feedbacks[1]!.failed('引擎不收');
    expect(status()).toBe('引擎不收');
  });

  it('取消编组每个组给一个成员', () => {
    const { store, editor, calls } = setup();
    ungroupSelection(store, 'd', ['p0-1', 'p0-3', 'p0-4'], editor);
    expect(calls).toEqual([expect.stringMatching(/^取消 p0-[34]$/)]);
  });

  it('不在组里、组里有锁定的不能取消编组', () => {
    const { store, doc, editor, calls, status } = setup();
    ungroupSelection(store, 'd', ['p0-1'], editor);
    expect(status()).toBe(t.grouping.notGrouped);
    store.getState().setLocked('d', ['p0-4'], true);
    expect(ungroupBlocked(doc(), ['p0-3'], editor)).toBe(t.grouping.ungroupLocked);
    expect(calls).toEqual([]);
  });

  it('模拟文档在界面里做，记进历史', () => {
    const { store, doc, status } = setup();
    const groupsOf = (id: string) =>
      doc().snapshot.pages[0]!.objects.find((o) => o.id === id)!.groups;
    groupSelection(store, 'd', ['p0-1', 'p0-2'], undefined);
    expect(groupsOf('p0-1')).toHaveLength(1);
    expect(groupsOf('p0-1')).toEqual(groupsOf('p0-2'));
    expect(status()).toBe(format(t.grouping.grouped, { n: 2 }));
    ungroupSelection(store, 'd', ['p0-1'], undefined);
    expect(groupsOf('p0-1')).toBeUndefined();
    expect(groupsOf('p0-2')).toBeUndefined();
    expect(status()).toBe(t.grouping.ungrouped);
    expect(doc().history.slice(-2)).toEqual([format(t.history.group, { n: 2 }), t.history.ungroup]);
  });
});

describe('锁定', () => {
  it('引擎能存的发给引擎，锁上的从选区里拿掉', () => {
    const { store, editor, metas, doc } = setup();
    store.getState().setSelection('d', ['p0-1', 'p0-2']);
    setLocked(store, 'd', [{ ids: ['p0-1'] }], true, editor);
    expect(metas).toEqual([[{ ids: ['p0-1'] }, { locked: true }]]);
    expect(doc().locked ?? []).toEqual([]);
    expect(doc().selection).toEqual(['p0-2']);
  });

  it('组的锁按组发；只能添加内容的页上原有的只记在界面里', () => {
    const { store, editor, metas, doc } = setup();
    setLocked(store, 'd', [{ group: { page: 0, id: A.id } }], true, editor);
    setLocked(store, 'd', [{ ids: ['p2-9'] }], true, editor);
    expect(metas).toEqual([[{ group: { page: 0, id: A.id } }, { locked: true }]]);
    expect(doc().locked).toEqual(['p2-9']);
    setLocked(store, 'd', [{ ids: ['p2-9'] }], false, editor);
    expect(doc().locked).toEqual([]);
    expect(metas).toHaveLength(1);
  });

  it('模拟文档全在界面里做', () => {
    const { store, doc } = setup();
    setLocked(store, 'd', [{ ids: ['p0-1'] }], true, undefined);
    expect(doc().locked).toEqual(['p0-1']);
  });

  it('开关的样子：底图解不开，组里锁着的成员只能解整组', () => {
    const { store, doc, editor } = setup();
    expect(lockState(doc(), { ids: ['p0-5'] }, editor)).toMatchObject({
      locked: true,
      blocked: t.overlay.backdropLocked,
    });
    expect(lockState(doc(), { ids: ['p2-9'] }, editor)).toMatchObject({
      locked: false,
      sessionOnly: true,
    });
    store.getState().updateSnapshot('d', {
      ...doc().snapshot,
      version: 1,
      pages: doc().snapshot.pages.map((page) => ({
        ...page,
        objects: page.objects.map((o) =>
          o.groups ? { ...o, groups: [{ ...A, locked: true }], locked: true } : o,
        ),
      })),
    });
    expect(lockState(doc(), { ids: ['p0-3'] }, editor)).toMatchObject({
      locked: true,
      blocked: t.grouping.groupLocked,
    });
    expect(lockState(doc(), { group: { page: 0, id: A.id } }, editor)).toEqual({
      locked: true,
      sessionOnly: false,
    });
  });

  it('选中的对象按整组、单个分开', () => {
    const { doc } = setup();
    expect(selectionTargets(doc(), ['p0-1', 'p0-3', 'p0-4', 'p0-2', 'p1-8'])).toEqual([
      { group: { page: 0, id: A.id } },
      { ids: ['p0-1', 'p0-2'] },
      { ids: ['p1-8'] },
    ]);
    expect(selectionTargets(doc(), ['p0-3'])).toEqual([{ ids: ['p0-3'] }]);
  });
});

describe('改名', () => {
  it('去掉控制字符和首尾空白后发给引擎；和现在一样时不发', () => {
    const { store, editor, metas } = setup();
    rename(store, 'd', { ids: ['p0-1'] }, '  抬头\u0007 ', editor);
    expect(metas).toEqual([[{ ids: ['p0-1'] }, { name: '抬头' }]]);
    rename(store, 'd', { ids: ['p0-2'] }, '   ', editor);
    expect(metas).toHaveLength(1);
  });

  it('太长时说一声，不发', () => {
    const { store, editor, metas, status } = setup();
    rename(store, 'd', { ids: ['p0-1'] }, '字'.repeat(201), editor);
    expect(status()).toBe(format(t.grouping.nameTooLong, { n: 200 }));
    expect(metas).toEqual([]);
  });

  it('底图、识别文字层、只能添加内容的页上原有的不能改名', () => {
    const { doc, editor } = setup();
    expect(renameBlocked(doc(), { ids: ['p0-5'] }, editor)).toBe(t.grouping.renameBackdrop);
    expect(renameBlocked(doc(), { ids: ['p0-6'] }, editor)).toBe(t.grouping.renameOcr);
    expect(renameBlocked(doc(), { ids: ['p2-9'] }, editor)).toBe(t.grouping.renameOverlayOnly);
    expect(renameBlocked(doc(), { ids: ['p2-10'] }, editor)).toBeNull();
    expect(renameBlocked(doc(), { ids: ['p0-7'] }, editor)).toBeNull();
  });

  it('模拟文档改在界面上，空名字恢复默认', () => {
    const { store, doc } = setup();
    const name = () => doc().snapshot.pages[0]!.objects[2]!.groups![0]!.name;
    rename(store, 'd', { group: { page: 0, id: A.id } }, '抬头', undefined);
    expect(name()).toBe('抬头');
    rename(store, 'd', { group: { page: 0, id: A.id } }, '', undefined);
    expect(name()).toBeUndefined();
  });
});
