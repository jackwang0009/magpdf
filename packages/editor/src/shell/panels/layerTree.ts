/**
 * 图层面板的树（《交互设计》5.2）：一页上的对象按编组收成一层层的行。上面的行是上面的对象，组排在它最上面那个成员
 * 的位置上；组不要求上下挨着。
 *
 * 最外层不在编组里的对象，再自动收两种行（《方案》4.3、8.5），它们都不是编组：上下挨着、在同一个 PDF 图层里的收成
 * 一行“图层”；一页对象很多时，上下挨着、排成一段的文字收成一行“文字段落”（图层里面照样分）。
 */
import type { GroupInfo } from '@magpdf/protocol';
import type { PageObject } from '../../document/types';

export interface ObjectNode {
  readonly kind: 'object';
  /** 行的标识：对象 id */
  readonly key: string;
  readonly object: PageObject;
  /** 所在的编组，从外到内 */
  readonly path: readonly string[];
  /** 在自动收起来的行里时，上面有几层行 */
  readonly depth?: number;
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

/** 自动收起来的一行：一个 PDF 图层，或者一段文字。 */
export interface BundleNode {
  readonly kind: 'layer' | 'paragraph';
  /** 行的标识：种类加上最下面那个成员的 id */
  readonly key: string;
  /** 总是空的：它们只收不在编组里的对象 */
  readonly path: readonly string[];
  /** 上面有几层行（最外层是 0，图层里的段落是 1） */
  readonly depth: number;
  /** 图层的名字；段落行是空串（它的名字要读第一行的字，见 {@link firstLine}） */
  readonly layer: string;
  /** 里面的全部对象，从上到下 */
  readonly members: PageObject[];
  /** 直接下一层，从上到下 */
  readonly children: LayerNode[];
}

export type ContainerNode = GroupNode | BundleNode;

export type LayerNode = ObjectNode | ContainerNode;

/** 列表里的一行。`expanded` 只对能展开的行有意义。 */
export interface TreeRow {
  readonly node: LayerNode;
  readonly expanded: boolean;
}

/** 一页超过这么多个对象时，排成一段的文字收成一行。 */
export const PARAGRAPH_BUNDLE_OVER = 200;

/** 收成“文字段落”至少要这么多行。 */
const PARAGRAPH_MIN_LINES = 3;

/**
 * 引擎列对象时不给字号，按外框高估。同一字号的一行，外框高随有没有上伸、下伸的笔画在字号的 0.7～0.95 倍之间，
 * 所以高矮差在 1.35 倍以内算同一个字号；估字号按最高的那一行的外框高除以 0.85。
 */
const HEIGHT_RATIO_MAX = 1.35;
const HEIGHT_PER_SIZE = 0.85;

export function groupRowKey(path: readonly string[]): string {
  return `group:${path.join('/')}`;
}

/** 这一行上面有几层行（最外层的行是 0）。 */
export function nodeDepth(node: LayerNode): number {
  if (node.kind === 'group') return node.path.length - 1;
  return node.depth ?? node.path.length;
}

/** 这一行所在的那一组的行标识；不在编组里的是空串。自动收起来的行不算一层：拖动时它里外的对象是同一层的。 */
export function parentKey(node: LayerNode): string {
  const parent = node.kind === 'group' ? node.path.slice(0, -1) : node.path;
  return parent.length > 0 ? groupRowKey(parent) : '';
}

/** 一行代表的对象。 */
export function nodeIds(node: LayerNode): readonly string[] {
  return node.kind === 'object' ? [node.object.id] : node.members.map((member) => member.id);
}

/** 展开状态记在哪个名字下：组按组的编号（组挪了地方也记得），自动收起来的行按行标识。 */
export function openId(node: ContainerNode): string {
  return node.kind === 'group' ? node.info.id : node.key;
}

/** 没点过的时候展不展开：只有图层行默认展开。 */
export function openByDefault(node: ContainerNode): boolean {
  return node.kind === 'layer';
}

/** 段落的第一行：画在最上面（y 最小）的那个对象。 */
export function firstLine(node: BundleNode): PageObject {
  return node.members.reduce((top, each) => (each.bbox.y < top.bbox.y ? each : top));
}

/**
 * `lines`（从下到上，也就是画的先后）里从 `start` 开始能接成一段的有几个：都是文字，字号差不多，左边或中线对得上，
 * 一行接一行朝同一个方向走、行距不超过 2 倍字号。
 */
function paragraphLength(lines: readonly PageObject[], start: number): number {
  const first = lines[start]!;
  if (first.type !== 'text' || first.bbox.height <= 0) return 1;
  let low = first.bbox.height;
  let high = first.bbox.height;
  let direction = 0;
  let previous = first.bbox;
  let end = start + 1;
  for (; end < lines.length; end++) {
    const next = lines[end]!;
    if (next.type !== 'text' || next.bbox.height <= 0) break;
    const box = next.bbox;
    low = Math.min(low, box.height);
    high = Math.max(high, box.height);
    if (high / low > HEIGHT_RATIO_MAX) break;
    const size = high / HEIGHT_PER_SIZE;
    const tolerance = size * 0.6;
    const leftAligned = Math.abs(box.x - previous.x) <= tolerance;
    const centered =
      Math.abs(box.x + box.width / 2 - (previous.x + previous.width / 2)) <= tolerance;
    if (!leftAligned && !centered) break;
    const step = box.y + box.height / 2 - (previous.y + previous.height / 2);
    if (Math.abs(step) < size / 2 || Math.abs(step) > 2 * size) break;
    if (direction !== 0 && Math.sign(step) !== direction) break;
    direction = Math.sign(step);
    previous = box;
  }
  return end - start;
}

/** 一串挨着的、不在编组里的对象（从上到下），把排成一段的收起来。 */
function bundleParagraphs(run: readonly ObjectNode[], depth: number): LayerNode[] {
  // 画的先后是从下到上
  const nodes = [...run].reverse();
  const lines = nodes.map((node) => node.object);
  const result: LayerNode[] = [];
  for (let at = 0; at < nodes.length;) {
    const length = paragraphLength(lines, at);
    if (length < PARAGRAPH_MIN_LINES) {
      result.push(nodes[at]!);
      at += 1;
      continue;
    }
    const inside = nodes.slice(at, at + length).reverse();
    result.push({
      kind: 'paragraph',
      key: `paragraph:${nodes[at]!.key}`,
      path: [],
      depth,
      layer: '',
      members: inside.map((node) => node.object),
      children: inside.map((node) => ({ ...node, depth: depth + 1 })),
    });
    at += length;
  }
  return result.reverse();
}

/** 最外层的行里，不在编组里的对象按图层、段落收起来。 */
function bundle(roots: LayerNode[], paragraphs: boolean): LayerNode[] {
  const inLayer = (node: LayerNode) => (node.kind === 'object' ? node.object.layer : undefined);
  if (!paragraphs && roots.every((node) => inLayer(node) === undefined)) return roots;
  const result: LayerNode[] = [];
  for (let at = 0; at < roots.length;) {
    const node = roots[at]!;
    if (node.kind !== 'object') {
      result.push(node);
      at += 1;
      continue;
    }
    const layer = node.object.layer;
    const run: ObjectNode[] = [];
    for (; at < roots.length; at++) {
      const next = roots[at]!;
      if (next.kind !== 'object' || next.object.layer !== layer) break;
      run.push(next);
    }
    if (layer === undefined) {
      for (const each of paragraphs ? bundleParagraphs(run, 0) : run) result.push(each);
      continue;
    }
    const inside = run.map((each) => ({ ...each, depth: 1 }));
    result.push({
      kind: 'layer',
      key: `layer:${run[run.length - 1]!.key}`,
      path: [],
      depth: 0,
      layer,
      members: run.map((each) => each.object),
      children: paragraphs ? bundleParagraphs(inside, 1) : inside,
    });
  }
  return result;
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
  return bundle(roots, objects.length > PARAGRAPH_BUNDLE_OVER);
}

/** 全部的行，按行标识找。 */
export function indexTree(nodes: readonly LayerNode[]): ReadonlyMap<string, LayerNode> {
  const index = new Map<string, LayerNode>();
  const visit = (list: readonly LayerNode[]) => {
    for (const node of list) {
      index.set(node.key, node);
      if (node.kind !== 'object') visit(node.children);
    }
  };
  visit(nodes);
  return index;
}

/**
 * 列表里要画的行，从上到下；收起的行里面的不生成。筛选时列出对得上的行和它们所在的行（展开着）；名字对得上、里面
 * 没有对得上的按自己展开没展开算。
 */
export function treeRows(
  nodes: readonly LayerNode[],
  isOpen: (node: ContainerNode) => boolean,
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

/** 从最外层到这个对象那一行，经过的每一行。 */
function pathTo(nodes: readonly LayerNode[], id: string): readonly LayerNode[] | null {
  for (const node of nodes) {
    if (node.kind === 'object') {
      if (node.object.id === id) return [node];
      continue;
    }
    const inside = pathTo(node.children, id);
    if (inside) return [node, ...inside];
  }
  return null;
}

/**
 * 画布上选中了收起来的行里的对象时要展开哪些行、滚到哪一行：从最上面那个选中的对象往外看，最外层整个选上的那一行就是
 * 目标（自动收起来的行里只有一个对象时展开它，滚到对象上），一个也没有时是对象自己。它不在任何一行里面时是 null
 * （不用动）。`open` 是要展开的行的 {@link openId}。
 */
export function revealTarget(
  objects: readonly PageObject[],
  nodes: readonly LayerNode[],
  selection: readonly string[],
): { readonly open: readonly string[]; readonly key: string } | null {
  const wanted = new Set(selection);
  let top: PageObject | undefined;
  for (let i = objects.length - 1; i >= 0 && !top; i--) {
    if (wanted.has(objects[i]!.id)) top = objects[i];
  }
  const path = top ? pathTo(nodes, top.id) : null;
  if (!path || path.length < 2) return null;
  const open: string[] = [];
  for (const node of path.slice(0, -1) as ContainerNode[]) {
    const whole = node.members.every((member) => wanted.has(member.id));
    if (whole && (node.kind === 'group' || node.members.length > 1)) {
      return { open, key: node.key };
    }
    open.push(openId(node));
  }
  return { open, key: path[path.length - 1]!.key };
}
