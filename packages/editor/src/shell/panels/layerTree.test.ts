import { describe, expect, it } from 'vitest';
import type { PageObject } from '../../document/types';
import {
  firstLine,
  groupRowKey,
  indexTree,
  layerTree,
  nodeDepth,
  nodeIds,
  PARAGRAPH_BUNDLE_OVER,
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
    expect(revealTarget(objects, roots, ['p0-1', 'p0-3', 'p0-4'])).toEqual({
      open: [],
      key: groupA,
    });
    expect(revealTarget(objects, roots, ['p0-1', 'p0-3'])).toEqual({ open: [A.id], key: groupB });
    expect(revealTarget(objects, roots, ['p0-1'])).toEqual({ open: [A.id, B.id], key: 'p0-1' });
    expect(revealTarget(objects, roots, ['p0-4'])).toEqual({ open: [A.id], key: 'p0-4' });
    expect(revealTarget(objects, roots, ['p0-2'])).toBeNull();
    expect(revealTarget(objects, roots, [])).toBeNull();
  });
});

/** 从下到上画的几行字：左边对齐、一行 14 pt、字高 9 pt（10 pt 的字）。 */
const lines = (from: number, count: number, extra: Partial<PageObject> = {}): PageObject[] =>
  Array.from({ length: count }, (_, i) =>
    object(`t${from + i}`, {
      type: 'text',
      bbox: { x: 40, y: 100 + 14 * (from + i), width: 120 - i, height: 9 },
      ...extra,
    }),
  );
const filler = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    object(`f${i}`, { bbox: { x: 0, y: 0, width: 1, height: 1 } }),
  );
const describeRows = (nodes: readonly LayerNode[]) =>
  treeRows(nodes, () => true, null).map(
    ({ node }) => `${'  '.repeat(nodeDepth(node))}${node.kind} ${node.key}`,
  );

describe('图层面板的树：PDF 图层', () => {
  const layered: PageObject[] = [
    object('a', { layer: '底图' }),
    object('b', { layer: '标注' }),
    object('c', { layer: '标注' }),
    object('d'),
    object('e', { layer: '标注' }),
    object('g', { layer: '标注', groups: [A] }),
    object('h', { layer: '标注' }),
  ];

  it('上下挨着、同一个图层的收成一行，隔开的是几行；只有一个也收；编组里的不收', () => {
    const tree = layerTree(layered);
    expect(describeRows(tree)).toEqual([
      'layer layer:h',
      '  object h',
      `group ${groupA}`,
      '  object g',
      'layer layer:e',
      '  object e',
      'object d',
      'layer layer:b',
      '  object c',
      '  object b',
      'layer layer:a',
      '  object a',
    ]);
    const bottom = indexTree(tree).get('layer:b')!;
    expect(bottom.kind === 'layer' && bottom.layer).toBe('标注');
    expect(nodeIds(bottom)).toEqual(['c', 'b']);
    // 拖动时它里外的对象是同一层的
    expect(parentKey(indexTree(tree).get('b')!)).toBe('');
  });

  it('画布上选中里面的对象时展开那一行；整个选上两个以上时就是那一行', () => {
    const tree = layerTree(layered);
    expect(revealTarget(layered, tree, ['b'])).toEqual({ open: ['layer:b'], key: 'b' });
    expect(revealTarget(layered, tree, ['b', 'c'])).toEqual({ open: [], key: 'layer:b' });
    // 只收着一个对象的行展开到对象上
    expect(revealTarget(layered, tree, ['a'])).toEqual({ open: ['layer:a'], key: 'a' });
    expect(revealTarget(layered, tree, ['d'])).toBeNull();
  });
});

describe('图层面板的树：文字段落', () => {
  const paragraphs = (nodes: readonly LayerNode[]) =>
    [...indexTree(nodes).values()]
      .filter((node) => node.kind === 'paragraph')
      .map((node) => nodeIds(node));

  it('一页超过 200 个对象时，排成一段的文字收成一行（从上到下），第一行在最上面', () => {
    expect(paragraphs(layerTree([...filler(PARAGRAPH_BUNDLE_OVER), ...lines(0, 4)]))).toEqual([
      ['t3', 't2', 't1', 't0'],
    ]);
    // 正好 200 个不收
    expect(paragraphs(layerTree([...filler(196), ...lines(0, 4)]))).toEqual([]);
    const tree = layerTree([...filler(PARAGRAPH_BUNDLE_OVER), ...lines(0, 4)]);
    const node = indexTree(tree).get('paragraph:t0')!;
    expect(node.kind === 'paragraph' && firstLine(node).id).toBe('t0');
    expect(nodeDepth(indexTree(tree).get('t2')!)).toBe(1);
  });

  it('少于 3 行、字号差得多、不对齐、行距超过两倍字号、同一行的字都不收', () => {
    const run = (objects: PageObject[]) =>
      paragraphs(layerTree([...filler(PARAGRAPH_BUNDLE_OVER), ...objects]));
    expect(run(lines(0, 2))).toEqual([]);
    const [first, second, third] = lines(0, 3) as [PageObject, PageObject, PageObject];
    const change = (bbox: Partial<PageObject['bbox']>) => [
      first,
      second,
      { ...third, bbox: { ...third.bbox, ...bbox } },
    ];
    expect(run(change({}))).toHaveLength(1);
    expect(run(change({ height: 14 }))).toEqual([]);
    expect(run(change({ x: 80 }))).toEqual([]);
    expect(run(change({ y: third.bbox.y + 14 }))).toEqual([]);
    expect(run(change({ y: second.bbox.y }))).toEqual([]);
    // 居中对齐也算
    expect(run(change({ x: third.bbox.x + 20, width: third.bbox.width - 40 }))).toHaveLength(1);
    // 中间夹着别的对象的不是挨着的
    expect(run([first, second, object('p', {}), third])).toEqual([]);
  });

  it('字高随上伸下伸的笔画有高有矮，仍算同一个字号；两段之间隔得远分成两段', () => {
    const [a, b, c, d, e, f] = lines(0, 6) as PageObject[];
    const taller = { ...b!, bbox: { ...b!.bbox, height: 12 } };
    const far = [d!, e!, f!].map((each) => ({
      ...each,
      bbox: { ...each.bbox, y: each.bbox.y + 60 },
    }));
    expect(
      paragraphs(layerTree([...filler(PARAGRAPH_BUNDLE_OVER), a!, taller, c!, ...far])),
    ).toEqual([
      ['t5', 't4', 't3'],
      ['t2', 't1', 't0'],
    ]);
  });

  it('图层里面照样分段', () => {
    const tree = layerTree([...filler(PARAGRAPH_BUNDLE_OVER), ...lines(0, 3, { layer: '正文' })]);
    expect(describeRows(tree).slice(0, 5)).toEqual([
      'layer layer:t0',
      '  paragraph paragraph:t0',
      '    object t2',
      '    object t1',
      '    object t0',
    ]);
    const objects = [...filler(PARAGRAPH_BUNDLE_OVER), ...lines(0, 3, { layer: '正文' })];
    expect(revealTarget(objects, tree, ['t1'])).toEqual({
      open: ['layer:t0', 'paragraph:t0'],
      key: 't1',
    });
    expect(revealTarget(objects, tree, ['t0', 't1', 't2'])).toEqual({ open: [], key: 'layer:t0' });
  });
});
