import { describe, expect, it } from 'vitest';
import type { PageObject } from '../../document/types';
import {
  groupRowKey,
  indexTree,
  layerTree,
  nodeDepth,
  nodeIds,
  parentKey,
  revealTarget,
  treeRows,
} from './layerTree';
import type { LayerNode, TreeRow } from './layerTree';

const A = { id: '000000a1' };
const B = { id: '000000b2' };

const object = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x: 0, y: 0, width: 10, height: 10 },
  ...extra,
});

/** 从下到上：1（A 里的 B）、2、3（A 里的 B）、4（A）、5。组不挨着。 */
const objects: PageObject[] = [
  object('p0-1', { groups: [A, B] }),
  object('p0-2'),
  object('p0-3', { groups: [A, B] }),
  object('p0-4', { groups: [A] }),
  object('p0-5'),
];

const groupA = groupRowKey([A.id]);
const groupB = groupRowKey([A.id, B.id]);
const roots = layerTree(objects);
const open =
  (...keys: string[]) =>
  (group: LayerNode) =>
    keys.includes(group.key);
const keys = (rows: readonly TreeRow[]) => rows.map((row) => row.node.key);

describe('图层面板的树', () => {
  it('组排在它最上面那个成员的位置上，里面从上到下', () => {
    expect(roots.map((node) => node.key)).toEqual(['p0-5', groupA, 'p0-2']);
    const a = indexTree(roots).get(groupA)!;
    expect(a.kind === 'group' && a.children.map((node) => node.key)).toEqual(['p0-4', groupB]);
    expect(nodeIds(a)).toEqual(['p0-4', 'p0-3', 'p0-1']);
    const b = indexTree(roots).get(groupB)!;
    expect(nodeIds(b)).toEqual(['p0-3', 'p0-1']);
  });

  it('收起的组里的行不生成', () => {
    expect(keys(treeRows(roots, open(), null))).toEqual(['p0-5', groupA, 'p0-2']);
    expect(keys(treeRows(roots, open(groupA), null))).toEqual([
      'p0-5',
      groupA,
      'p0-4',
      groupB,
      'p0-2',
    ]);
    // 外层收着时里层开没开都不画
    expect(keys(treeRows(roots, open(groupB), null))).toEqual(['p0-5', groupA, 'p0-2']);
  });

  it('筛选时列出对得上的行和它们所在的组，组都展开', () => {
    const rows = treeRows(roots, open(), (node) => node.key === 'p0-1');
    expect(keys(rows)).toEqual([groupA, groupB, 'p0-1']);
    expect(rows.slice(0, 2).every((row) => row.expanded)).toBe(true);
    expect(treeRows(roots, open(), () => false)).toEqual([]);
  });

  it('名字对得上、里面没有对得上的组按自己展开没展开', () => {
    const matches = (node: LayerNode) => node.key === groupB;
    expect(keys(treeRows(roots, open(), matches))).toEqual([groupA, groupB]);
    expect(keys(treeRows(roots, open(groupB), matches))).toEqual([groupA, groupB, 'p0-3', 'p0-1']);
  });

  it('行的层数和所在的组', () => {
    const index = indexTree(roots);
    expect(
      [groupA, groupB, 'p0-4', 'p0-3', 'p0-2'].map((key) => nodeDepth(index.get(key)!)),
    ).toEqual([0, 1, 1, 2, 0]);
    expect(parentKey(index.get('p0-2')!)).toBe('');
    expect(parentKey(index.get(groupB)!)).toBe(groupA);
    expect(parentKey(index.get('p0-1')!)).toBe(groupB);
  });

  it('画布上选中组里的对象时，展开到整个选上的那一组或者对象自己', () => {
    expect(revealTarget(objects, ['p0-1', 'p0-3', 'p0-4'])).toEqual({ open: [], key: groupA });
    expect(revealTarget(objects, ['p0-1', 'p0-3'])).toEqual({ open: [A.id], key: groupB });
    expect(revealTarget(objects, ['p0-1'])).toEqual({ open: [A.id, B.id], key: 'p0-1' });
    expect(revealTarget(objects, ['p0-4'])).toEqual({ open: [A.id], key: 'p0-4' });
    expect(revealTarget(objects, ['p0-2'])).toBeNull();
    expect(revealTarget(objects, [])).toBeNull();
  });
});
