import { describe, expect, it } from 'vitest';
import { DEFAULT_VIEW_AIDS } from '../document/viewAids';
import { createEditorStore } from './editorStore';
import { runViewAidCommand, viewAidChecked } from './viewAidCommands';

function opened() {
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 3,
    pages: [
      { index: 0, key: 10, width: 600, height: 800, objects: [] },
      { index: 1, key: 11, width: 600, height: 800, objects: [] },
    ],
  });
  const doc = () => store.getState().documents['doc']!;
  return { store, doc };
}

describe('参考线记在打开着的文档上', () => {
  it('加、挪到别的页、删、清除；不改文档、不进历史记录', () => {
    const { store, doc } = opened();
    const { snapshot, history } = doc();
    const id = store.getState().addGuide('doc', 10, 'y', 100)!;
    store.getState().addGuide('doc', 10, 'x', 50);
    store.getState().moveGuide('doc', 10, id, 11, 200);
    expect(doc().guides?.get(11)).toEqual([{ id, axis: 'y', position: 200 }]);
    expect(doc().guides?.get(10)).toHaveLength(1);
    store.getState().removeGuide('doc', 11, id);
    expect(doc().guides?.has(11)).toBe(false);
    store.getState().clearGuides('doc');
    expect(doc().guides).toBeUndefined();
    expect(doc().snapshot).toBe(snapshot);
    expect(doc().history).toBe(history);
    expect(store.getState().addGuide('没开着', 10, 'x', 1)).toBeNull();
  });

  it('藏着的时候拖出一条就显示出来；关掉文档时位置对话框一起关', () => {
    const { store } = opened();
    store.getState().setViewAids({ showGuides: false });
    const id = store.getState().addGuide('doc', 10, 'x', 5)!;
    expect(store.getState().viewAids.showGuides).toBe(true);
    store.getState().setGuideDialog({ documentId: 'doc', pageKey: 10, guideId: id });
    store.getState().closeDocument('doc');
    expect(store.getState().guideDialog).toBeNull();
  });
});

describe('视图开关的命令', () => {
  it('参考线、锁定、网格、吸附、“吸附到”各项来回切换，菜单按它打勾', () => {
    const { store, doc } = opened();
    const run = (command: Parameters<typeof runViewAidCommand>[1]) =>
      runViewAidCommand(store, command);
    const ticked = (command: Parameters<typeof runViewAidCommand>[1]) =>
      viewAidChecked(store.getState(), command);
    for (const command of [
      'view.toggleGuides',
      'view.lockGuides',
      'view.toggleGrid',
      'view.toggleSnap',
      'view.snapToPage',
      'view.snapToObjects',
      'view.snapToGuides',
      'view.snapToGrid',
    ] as const) {
      const before = ticked(command);
      expect(run(command)).toBe(true);
      expect(ticked(command)).toBe(!before);
      run(command);
      expect(ticked(command)).toBe(before);
    }
    expect(store.getState().viewAids).toEqual(DEFAULT_VIEW_AIDS);
    store.getState().addGuide('doc', 11, 'x', 5);
    run('view.clearGuides');
    expect(doc().guides).toBeUndefined();
    expect(run('view.zoomIn')).toBe(false);
    expect(ticked('view.zoomIn')).toBeUndefined();
  });
});
