/**
 * 图层面板的树（《交互设计》5.2）：一页上的对象按编组收成一层层的行。上面的行是上面的对象，组排在它最上面那个成员
 * 的位置上；组不要求上下挨着。
 */
import type { GroupInfo } from '@magpdf/protocol';
import { pageIndex } from '../../document/groups';
import type { PageObject } from '../../document/types';

export interface ObjectNode {
  readonly kind: 'object';
  /** 行的标识：对象 id */
  readonly key: string;
  readonly object: PageObject;
  /** 所在的编组，从外到内 */
  readonly path: readonly string[];
}

export interface GroupNode {
  readonly kind: 'group';
  /** 行的标识（见 {@link groupRowKey}） */
  readonly key: string;
  readonly info: GroupInfo;
  /** 从最外层到这一组的编号 */
  readonly path: readonly string[];
  /** 组里的全部对象（里面各层小组的也算），从上到下 */
  readonly members: PageObject[];
  /** 直接下一层，从上到下 */
  readonly children: LayerNode[];
}

export type LayerNode = ObjectNode | GroupNode;

/** 列表里的一行。`expanded` 只对组有意义。 */
export interface TreeRow {
  readonly node: LayerNode;
  readonly expanded: boolean;
}

export function groupRowKey(path: readonly string[]): string {
  return `group:${path.join('/')}`;
}

/** 这一行上面有几层组（最外层的行是 0）。 */
export function nodeDepth(node: LayerNode): number {
  return node.kind === 'group' ? node.path.length - 1 : node.path.length;
}

/** 这一行所在的那一组的行标识；最外层的行是空串。 */
export function parentKey(node: LayerNode): string {
  const parent = node.kind === 'group' ? node.path.slice(0, -1) : node.path;
  return parent.length > 0 ? groupRowKey(parent) : '';
}

/** 一行代表的对象。 */
export function nodeIds(node: LayerNode): readonly string[] {
  return node.kind === 'object' ? [node.object.id] : node.members.map((member) => member.id);
}

/** 按页面上的对象（从下到上）建树。 */
export function layerTree(objects: readonly PageObject[]): LayerNode[] {
  const roots: LayerNode[] = [];
  const groups = new Map<string, GroupNode>();
  for (let i = objects.length - 1; i >= 0; i--) {
    const object = objects[i]!;
    let children = roots;
    const path: string[] = [];
    for (const info of object.groups ?? []) {
      path.push(info.id);
      const key = groupRowKey(path);
      let node = groups.get(key);
      if (!node) {
        node = { kind: 'group', key, info, path: [...path], members: [], children: [] };
        groups.set(key, node);
        children.push(node);
      }
      node.members.push(object);
      children = node.children;
    }
    children.push({ kind: 'object', key: object.id, object, path });
  }
  return roots;
}

/** 全部的行，按行标识找。 */
export function indexTree(nodes: readonly LayerNode[]): ReadonlyMap<string, LayerNode> {
  const index = new Map<string, LayerNode>();
  const visit = (list: readonly LayerNode[]) => {
    for (const node of list) {
      index.set(node.key, node);
      if (node.kind === 'group') visit(node.children);
    }
  };
  visit(nodes);
  return index;
}

/**
 * 列表里要画的行，从上到下；收起的组里的行不生成。筛选时列出对得上的行和它们所在的组（组展开着）；名字对得上、里面
 * 没有对得上的组按自己展开没展开算。
 */
export function treeRows(
  nodes: readonly LayerNode[],
  isOpen: (group: GroupNode) => boolean,
  matches: ((node: LayerNode) => boolean) | null,
): TreeRow[] {
  const rows: TreeRow[] = [];
  const visit = (list: readonly LayerNode[], filter: typeof matches): void => {
    for (const node of list) {
      if (node.kind === 'object') {
        if (!filter || filter(node)) rows.push({ node, expanded: false });
        continue;
      }
      if (filter) {
        const at = rows.length;
        rows.push({ node, expanded: true });
        visit(node.children, filter);
        if (rows.length > at + 1) continue;
        rows.pop();
        if (!filter(node)) continue;
      }
      const expanded = isOpen(node);
      rows.push({ node, expanded });
      if (expanded) visit(node.children, null);
    }
  };
  visit(nodes, matches);
  return rows;
}

/**
 * 画布上选中组里的对象时要展开哪些组、滚到哪一行：从最上面那个选中的对象往外看，最外层整个选上的组就是那一行，
 * 一个也没有时是对象自己。它不在组里时是 null（不用动）。
 */
export function revealTarget(
  objects: readonly PageObject[],
  selection: readonly string[],
): { readonly open: readonly string[]; readonly key: string } | null {
  const wanted = new Set(selection);
  let top: PageObject | undefined;
  for (let i = objects.length - 1; i >= 0 && !top; i--) {
    if (wanted.has(objects[i]!.id)) top = objects[i];
  }
  if (!top?.groups?.length) return null;
  const { members } = pageIndex(objects);
  const open: string[] = [];
  for (const group of top.groups) {
    if (members.get(group.id)!.every((member) => wanted.has(member.id))) {
      return { open, key: groupRowKey([...open, group.id]) };
    }
    open.push(group.id);
  }
  return { open, key: top.id };
}
