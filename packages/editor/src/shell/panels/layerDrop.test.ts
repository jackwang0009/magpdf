import { describe, expect, it } from 'vitest';
import type { PageObject } from '../../document/types';
import { dropPlan, dropPosition } from './layerDrop';
import type { DragPayload, DropContext, DropPosition } from './layerDrop';
import { indexTree, layerTree, nodeIds } from './layerTree';
import type { LayerNode } from './layerTree';

const A = { id: '000000a1' };
const B = { id: '000000b2' };
const C = { id: '000000c3' };
const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x: 0, y: 0, width: 10, height: 10 },
  ...extra,
});

/** 从下到上：x0、a1（组 A）、b2、b3（组 A 里的组 B）、y4、c5（组 C）。 */
const objects: PageObject[] = [
  object('x0'),
  object('a1', { groups: [A] }),
  object('b2', { groups: [A, B] }),
  object('b3', { groups: [A, B] }),
  object('y4'),
  object('c5', { groups: [C] }),
];

const tree = (list: readonly PageObject[] = objects) => indexTree(layerTree(list));

const rowKey = {
  A: 'group:000000a1',
  B: 'group:000000a1/000000b2',
  C: 'group:000000c3',
};

/** 拖着 `keys` 这几行（同一层的）。 */
function payload(keys: readonly string[], list: readonly PageObject[] = objects): DragPayload {
  const nodes = keys.map((key) => tree(list).get(key)!);
  const first = nodes[0]!;
  return {
    ids: new Set(nodes.flatMap((node) => nodeIds(node))),
    level: first.kind === 'group' ? first.path.slice(0, -1) : first.path,
    groups: nodes.flatMap((node) => (node.kind === 'group' ? [node.path] : [])),
  };
}

function plan(
  moving: readonly string[],
  target: string,
  position: DropPosition,
  context: Partial<DropContext> = {},
) {
  const list = context.objects ?? objects;
  return dropPlan(payload(moving, list), tree(list).get(target) as LayerNode, position, {
    objects: list,
    regroup: true,
    sessionLocked: undefined,
    ...context,
  });
}

describe('图层面板拖放：落在行的哪里', () => {
  it('组行上下各四分之一是旁边，中间是放进组里；别的行、老引擎的组行分上下两半', () => {
    const group = tree().get(rowKey.A)!;
    const leaf = tree().get('y4')!;
    expect([0.1, 0.5, 0.9].map((y) => dropPosition(group, y, true))).toEqual([
      'above',
      'into',
      'below',
    ]);
    expect([0.4, 0.6].map((y) => dropPosition(leaf, y, true))).toEqual(['above', 'below']);
    expect([0.4, 0.6].map((y) => dropPosition(group, y, false))).toEqual(['above', 'below']);
  });
});

describe('图层面板拖放：同一层里调层次', () => {
  it('放在行上面、下面：按没拖的对象从下往上数', () => {
    expect(plan(['x0'], 'y4', 'above')).toEqual({ kind: 'order', index: 4 });
    expect(plan(['y4'], 'x0', 'below')).toEqual({ kind: 'order', index: 0 });
    // 组行：上面挨最上面的成员，下面挨最下面的
    expect(plan(['y4'], rowKey.A, 'above')).toEqual({ kind: 'order', index: 4 });
    expect(plan(['y4'], rowKey.A, 'below')).toEqual({ kind: 'order', index: 1 });
  });

  it('拖到本来就在的组中间：挪到组里最上面', () => {
    expect(plan(['a1'], rowKey.A, 'into')).toEqual({ kind: 'order', index: 3 });
  });

  it('放到自己身上不给落点', () => {
    expect(plan(['x0'], 'x0', 'above')).toBeNull();
    expect(plan([rowKey.C], rowKey.C, 'below')).toBeNull();
  });
});

describe('图层面板拖放：拖进、拖出编组', () => {
  it('放进组中间：from 是原来的层，into 是这一组，放在组里最上面', () => {
    expect(plan(['x0'], rowKey.C, 'into')).toEqual({
      kind: 'regroup',
      from: null,
      into: C.id,
      index: 5,
    });
    // 从组 B 拿出来放进组 A
    expect(plan(['b2'], rowKey.A, 'into')).toEqual({
      kind: 'regroup',
      from: B.id,
      into: A.id,
      index: 3,
    });
  });

  it('拖出组：放在外层的行旁边', () => {
    expect(plan(['a1'], 'y4', 'above')).toEqual({
      kind: 'regroup',
      from: A.id,
      into: null,
      index: 4,
    });
    // 组里只剩自己的也能拖出来（组跟着没了），按它原来的位置数
    expect(plan(['c5'], rowKey.C, 'above')).toEqual({
      kind: 'regroup',
      from: C.id,
      into: null,
      index: 5,
    });
  });

  it('放在另一层的行旁边：进到那一行所在的层', () => {
    expect(plan(['x0'], 'b3', 'below')).toEqual({
      kind: 'regroup',
      from: null,
      into: B.id,
      index: 2,
    });
    expect(plan(['y4'], 'a1', 'above')).toEqual({
      kind: 'regroup',
      from: null,
      into: A.id,
      index: 2,
    });
  });

  it('整组放进别的组', () => {
    expect(plan([rowKey.C], rowKey.A, 'into')).toEqual({
      kind: 'regroup',
      from: null,
      into: A.id,
      index: 4,
    });
  });

  it('组不能放进它自己和它里面的组', () => {
    expect(plan([rowKey.A], rowKey.A, 'into')).toBeNull();
    expect(plan([rowKey.A], rowKey.B, 'into')).toBeNull();
    expect(plan([rowKey.A], 'b2', 'above')).toBeNull();
    expect(plan([rowKey.A], 'a1', 'below')).toBeNull();
  });

  it('锁着的组放不进去（组自己、外面的组、只在这次打开锁的），旁边可以', () => {
    const locked = objects.map((each) =>
      each.groups?.[0]?.id === A.id
        ? { ...each, groups: [{ ...A, locked: true }, ...each.groups.slice(1)] }
        : each,
    );
    expect(plan(['x0'], rowKey.A, 'into', { objects: locked })).toBeNull();
    expect(plan(['x0'], rowKey.B, 'into', { objects: locked })).toBeNull();
    expect(plan(['x0'], 'a1', 'above', { objects: locked })).toBeNull();
    expect(plan(['x0'], rowKey.A, 'above', { objects: locked })).toEqual({
      kind: 'order',
      index: 3,
    });
    expect(plan(['x0'], rowKey.C, 'into', { sessionLocked: ['c5'] })).toBeNull();
  });

  it('套打底图下面放不了；底图、识别出的文字层不能进组', () => {
    const list = [
      object('bg', { backdrop: true, locked: true }),
      ...objects,
      object('ocr', { ocrText: true }),
    ];
    expect(plan(['y4'], 'bg', 'below', { objects: list })).toBeNull();
    expect(plan(['y4'], 'bg', 'above', { objects: list })).toEqual({ kind: 'order', index: 1 });
    expect(plan(['ocr'], rowKey.C, 'into', { objects: list })).toBeNull();
    expect(plan(['ocr'], 'x0', 'above', { objects: list })).toEqual({ kind: 'order', index: 2 });
  });

  it('按图层自动收起来的行里换不了层，行本身旁边可以；同一层里照旧', () => {
    const layered = objects.map((each) =>
      each.id === 'x0' || each.id === 'y4' ? { ...each, layer: '图层一' } : each,
    );
    // y4 单独成一个图层行（和 x0 不挨着），里面的行不能当换层的落点
    const inside = [...tree(layered).values()].find(
      (node) => node.kind === 'layer' && nodeIds(node).includes('y4'),
    )!;
    expect(plan(['a1'], 'y4', 'above', { objects: layered })).toBeNull();
    expect(plan(['a1'], inside.key, 'above', { objects: layered })).toEqual({
      kind: 'regroup',
      from: A.id,
      into: null,
      index: 4,
    });
    expect(plan(['x0'], 'y4', 'above', { objects: layered })).toEqual({ kind: 'order', index: 4 });
  });

  it('老引擎：只给同一层里拖', () => {
    expect(plan(['x0'], 'b3', 'below', { regroup: false })).toBeNull();
    expect(plan(['a1'], 'y4', 'above', { regroup: false })).toBeNull();
    expect(plan(['x0'], rowKey.C, 'above', { regroup: false })).toEqual({
      kind: 'order',
      index: 5,
    });
  });
});
