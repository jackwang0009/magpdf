import type { TransformLabel } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { componentDefaults } from '../document/components';
import type { PlaceableComponent } from '../document/components';
import type { DocumentEditor, PageTransform } from '../document/documentEditor';
import { applyMatrix } from '../document/pageSpace';
import type { PageObject } from '../document/types';
import type { Rect } from '../geometry';
import { t } from '../i18n';
import {
  alignReason,
  alignSelection,
  alignTarget,
  arrangeUnits,
  distributeReason,
  distributeSelection,
  flipReason,
  flipSelection,
  turnReason,
  turnSelection,
} from './arrange';
import { createEditorStore } from './editorStore';
import { distortReason, moveReason, rotateReason, uniformReason } from './transformLimits';

const object = (id: string, bbox: Rect, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox,
  ...extra,
});

const at = (x: number, y: number, width = 20, height = 20): Rect => ({ x, y, width, height });

const component = (kind: PlaceableComponent): Partial<PageObject> => ({
  type: 'component',
  component: { kind, values: componentDefaults(kind) },
});

const grouped = { groups: [{ id: 'g' }] };

/** 第 1 页若干对象（含一个编组、条码、文字组件、锁定的），第 2 页一个，第 3 页只能叠加内容。 */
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
        width: 400,
        height: 300,
        objects: [
          object('p0-1', at(10, 10)),
          object('p0-2', at(50, 40)),
          object('p0-3', at(120, 90, 40, 20)),
          object('p0-4', at(200, 200, 10, 10), grouped),
          object('p0-5', at(220, 210, 10, 10), grouped),
          object('p0-6', at(300, 10, 50, 20), component('code128')),
          object('p0-7', at(300, 50, 50, 20), component('text')),
          object('p0-8', at(300, 90), { locked: true }),
        ],
      },
      { index: 1, width: 500, height: 200, objects: [object('p1-1', at(10, 10))] },
      {
        index: 2,
        width: 400,
        height: 300,
        overlayOnly: { reason: '签过名' },
        objects: [object('p2-1', at(10, 10)), object('p2-2', at(40, 40), { added: true })],
      },
    ],
  });
  const changes: { changes: readonly PageTransform[]; label: TransformLabel | undefined }[] = [];
  const editor = {
    transformObjects: (list: readonly PageTransform[], label?: TransformLabel) => {
      changes.push({ changes: list, label });
    },
  } as unknown as DocumentEditor;
  const select = (...ids: string[]) => store.getState().setSelection('doc', ids);
  const doc = () => store.getState().documents.doc!;
  const status = () => store.getState().statusMessage?.text;
  return { store, editor, changes, select, doc, status };
}

/** 修改里每一项的平移量 */
const offsets = (list: readonly PageTransform[]) =>
  list.map((change) => ({ ids: change.ids, x: change.matrix[4], y: change.matrix[5] }));

describe('对齐、分布的单位', () => {
  it('编组算一个整体，进到组里面以后组里的对象各算各的', () => {
    const { store, select, doc } = setup();
    select('p0-1', 'p0-4', 'p0-5');
    expect(arrangeUnits(doc()).map((unit) => [unit.ids, unit.rect])).toEqual([
      [['p0-1'], at(10, 10)],
      [['p0-4', 'p0-5'], { x: 200, y: 200, width: 30, height: 20 }],
    ]);
    store.getState().setGroupScope('doc', { page: 0, ids: ['g'] });
    select('p0-4', 'p0-5');
    expect(arrangeUnits(doc()).map((unit) => unit.ids)).toEqual([['p0-4'], ['p0-5']]);
  });
});

describe('对齐', () => {
  it('对齐到选区：没动的单位不进修改，整组一起挪', () => {
    const { store, editor, changes, select } = setup();
    select('p0-1', 'p0-4', 'p0-5');
    alignSelection(store, 'doc', 'left', editor);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.label).toBe('align');
    expect(offsets(changes[0]!.changes)).toEqual([{ ids: ['p0-4', 'p0-5'], x: -190, y: 0 }]);
  });

  it('对齐到页面：一个也行，各页按各页的大小', () => {
    const { store, editor, changes, select } = setup();
    store.getState().setAlignTo('page');
    select('p0-1', 'p1-1');
    alignSelection(store, 'doc', 'right', editor);
    expect(changes[0]!.changes.map((change) => change.page)).toEqual([0, 1]);
    expect(offsets(changes[0]!.changes).map((o) => o.x)).toEqual([370, 470]);
  });

  it('已经对齐了：不发修改，状态栏说一声', () => {
    const { store, editor, changes, select, status } = setup();
    select('p0-1', 'p0-2');
    alignSelection(store, 'doc', 'left', editor);
    expect(changes).toHaveLength(1);
    select('p0-1', 'p0-2');
    store.getState().updateSnapshot('doc', {
      ...store.getState().documents.doc!.snapshot,
      pages: store.getState().documents.doc!.snapshot.pages.map((page) => ({
        ...page,
        objects: page.objects.map((o) => (o.id === 'p0-2' ? { ...o, bbox: at(10, 40) } : o)),
      })),
    });
    alignSelection(store, 'doc', 'left', editor);
    expect(changes).toHaveLength(1);
    expect(status()).toBe(t.transform.aligned);
  });

  it('设的是对齐到选区、只选中一个：按页面对齐，设置不变；一个整组也只算一个', () => {
    const { store, editor, changes, select, doc } = setup();
    select('p0-1');
    expect(alignReason(doc(), 'selection')).toBeNull();
    expect(alignTarget(doc(), 'selection')).toBe('page');
    alignSelection(store, 'doc', 'right', editor);
    expect(offsets(changes[0]!.changes)).toEqual([{ ids: ['p0-1'], x: 370, y: 0 }]);
    select('p0-4', 'p0-5');
    expect(alignTarget(doc(), 'selection')).toBe('page');
    alignSelection(store, 'doc', 'left', editor);
    expect(offsets(changes[1]!.changes)).toEqual([{ ids: ['p0-4', 'p0-5'], x: -200, y: 0 }]);
    // 进到组里面，两个成员各算各的，又是互相对齐
    store.getState().setGroupScope('doc', { page: 0, ids: ['g'] });
    select('p0-4', 'p0-5');
    expect(alignTarget(doc(), 'selection')).toBe('selection');
    expect(alignTarget(doc(), 'page')).toBe('page');
    expect(store.getState().alignTo).toBe('selection');
  });

  it('对齐到选区要在同一页；里面有锁定的就做不了', () => {
    const { store, editor, changes, select, doc, status } = setup();
    expect(alignReason(doc(), 'selection')).toBe(t.transform.nothingSelected);
    select('p0-1', 'p1-1');
    expect(alignReason(doc(), 'selection')).toBe(t.transform.alignAcrossPages);
    select('p0-1', 'p0-8');
    expect(alignReason(doc(), 'selection')).toBe(t.transform.locked);
    expect(alignReason(doc(), 'page')).toBe(t.transform.locked);
    alignSelection(store, 'doc', 'top', editor);
    expect(changes).toEqual([]);
    expect(status()).toBe(t.transform.locked);
  });

  it('模拟文档：直接挪快照里的对象，记一条历史', () => {
    const { store, select, doc } = setup();
    select('p0-1', 'p0-2', 'p0-3');
    alignSelection(store, 'doc', 'top', null);
    expect(
      doc()
        .snapshot.pages[0]!.objects.slice(0, 3)
        .map((o) => o.bbox.y),
    ).toEqual([10, 10, 10]);
    expect(doc().history.at(-1)).toBe('对齐 2 个对象');
  });
});

describe('分布', () => {
  it('至少三个、同一页；中间的挪到间隙一样大', () => {
    const { store, editor, changes, select, doc, status } = setup();
    select('p0-1', 'p0-2');
    expect(distributeReason(doc())).toBe(t.transform.needThree);
    select('p0-1', 'p0-2', 'p1-1');
    expect(distributeReason(doc())).toBe(t.transform.distributeAcrossPages);
    select('p0-1', 'p0-2', 'p0-3');
    distributeSelection(store, 'doc', 'horizontal', editor);
    expect(changes[0]!.label).toBe('distribute');
    // 10–30、120–160 两头不动，中间 20 宽的放到正中：间隙 (160 − 10 − 80) / 2 = 35
    expect(offsets(changes[0]!.changes)).toEqual([{ ids: ['p0-2'], x: 15, y: 0 }]);
    store.getState().updateSnapshot('doc', {
      ...doc().snapshot,
      pages: doc().snapshot.pages.map((page) => ({
        ...page,
        objects: page.objects.map((o) => (o.id === 'p0-2' ? { ...o, bbox: at(65, 40) } : o)),
      })),
    });
    distributeSelection(store, 'doc', 'horizontal', editor);
    expect(changes).toHaveLength(1);
    expect(status()).toBe(t.transform.distributed);
  });
});

describe('翻转和旋转', () => {
  it('水平翻转、转 90° 各页绕自己那部分的中心', () => {
    const { store, editor, changes, select } = setup();
    select('p0-1', 'p0-3');
    flipSelection(store, 'doc', 'horizontal', editor);
    expect(changes[0]!.label).toBe('flip');
    // 两个对象的外框 10–160，中线 85
    const [flip] = changes[0]!.changes;
    expect(applyMatrix(flip!.matrix, 10, 10)).toEqual({ x: 160, y: 10 });
    select('p0-1', 'p1-1');
    turnSelection(store, 'doc', 90, editor);
    expect(changes[1]!.label).toBe('transform');
    expect(changes[1]!.changes.map((change) => change.page)).toEqual([0, 1]);
    const moved = applyMatrix(changes[1]!.changes[1]!.matrix, 10, 10);
    expect([moved.x, moved.y]).toEqual([expect.closeTo(30, 6), expect.closeTo(10, 6)]);
  });

  it('条码翻不了、斜不了，但能转；文字类组件能翻；模拟文档都做不了', () => {
    const { store, editor, changes, select, doc, status } = setup();
    select('p0-1', 'p0-6');
    expect(flipReason(doc(), true)).toBe(t.transform.barcodeNoDistort);
    expect(turnReason(doc(), true)).toBeNull();
    expect(uniformReason(doc(), doc().selection)).toBeNull();
    flipSelection(store, 'doc', 'vertical', editor);
    expect(changes).toEqual([]);
    expect(status()).toBe(t.transform.barcodeNoDistort);
    select('p0-7');
    expect(flipReason(doc(), true)).toBeNull();
    select('p0-1');
    expect(flipReason(doc(), false)).toBe(t.transform.needsEngine);
    expect(turnReason(doc(), false)).toBe(t.transform.needsEngine);
  });

  it('选区里有转过角度的条码时，宽高只能一起改；别的对象转过不算', () => {
    const { store, select, doc } = setup();
    const snapshot = store.getState().documents['doc']!.snapshot;
    const tilted = (object: PageObject) =>
      object.id === 'p0-6' || object.id === 'p0-1' ? { ...object, tilted: true } : object;
    store.getState().updateSnapshot('doc', {
      ...snapshot,
      pages: snapshot.pages.map((page) => ({ ...page, objects: page.objects.map(tilted) })),
    });
    select('p0-1');
    expect(uniformReason(doc(), doc().selection)).toBeNull();
    select('p0-2', 'p0-6');
    expect(uniformReason(doc(), doc().selection)).toBe(t.transform.tiltedBarcode);
  });

  it('锁定的、只能添加内容的页上原有的动不了，那一页上新加的能动', () => {
    const { store, select, doc } = setup();
    select('p0-8');
    expect(moveReason(doc(), ['p0-8'])).toBe(t.transform.locked);
    expect(rotateReason(doc(), ['p0-8'], true)).toBe(t.transform.locked);
    select('p2-1');
    expect(moveReason(doc(), ['p2-1'])).toBe(t.transform.overlayOnly);
    expect(distortReason(doc(), ['p2-1'], true)).toBe(t.transform.overlayOnly);
    expect(moveReason(doc(), ['p2-2'])).toBeNull();
    // 图层面板里只在这次打开有效的锁
    store.getState().setLocked('doc', ['p0-1'], true);
    expect(moveReason(doc(), ['p0-1'])).toBe(t.transform.locked);
  });
});
