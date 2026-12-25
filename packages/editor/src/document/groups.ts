/**
 * 编组（《交互设计》2.1，《接口协议》6.5 `edit.group`）在界面这一层的算法：点一个对象该一起选中哪些、进到组里以后按
 * 哪一层算、选中的是不是正好一个组。组是每个对象上记着的一串编号（`PageObject.groups`，从外到内），同一页上编号一样
 * 的是同一组，不要求上下挨着。
 */
import type { GroupInfo } from '@magpdf/protocol';
import type { MetaPatch, MetaTarget } from './documentEditor';
import type { PageObject, PageSnapshot } from './types';

/** 进到了哪一组里面：页序号和从最外层到这一层的组编号（至少一个）。 */
export interface GroupScope {
  readonly page: number;
  readonly ids: readonly string[];
}

/** 一页上按编号找对象、找组里的成员。 */
export interface PageIndex {
  readonly byId: ReadonlyMap<string, PageObject>;
  /** 组编号 → 组里的全部对象（里面各层小组的也算），从下到上 */
  readonly members: ReadonlyMap<string, readonly PageObject[]>;
}

/** 按对象列表缓存：列表换了才重算。指针每动一下、每次菜单状态变化都可能要查。 */
const indexes = new WeakMap<readonly PageObject[], PageIndex>();

export function pageIndex(objects: readonly PageObject[]): PageIndex {
  const cached = indexes.get(objects);
  if (cached) return cached;
  const byId = new Map<string, PageObject>();
  const members = new Map<string, PageObject[]>();
  for (const object of objects) {
    byId.set(object.id, object);
    for (const group of object.groups ?? []) {
      const list = members.get(group.id);
      if (list) list.push(object);
      else members.set(group.id, [object]);
    }
  }
  const index = { byId, members };
  indexes.set(objects, index);
  return index;
}

export interface FoundObject {
  readonly page: PageSnapshot;
  readonly object: PageObject;
}

/** 按 id 找对象：id 带页序号前缀（`p{n}-…`）时直接去那一页找，否则逐页找。 */
export function lookupObject(pages: readonly PageSnapshot[], id: string): FoundObject | undefined {
  const prefix = /^p(\d+)-/.exec(id);
  const candidates = prefix ? [pages[Number(prefix[1])]] : pages;
  for (const page of candidates) {
    const object = page && pageIndex(page.objects).byId.get(id);
    if (object) return { page: page!, object };
  }
  return undefined;
}

/** 对象在不在这一层里面（进到的范围之内）。 */
export function inScope(object: PageObject, page: number, scope: GroupScope): boolean {
  return page === scope.page && scope.ids.every((id, depth) => object.groups?.[depth]?.id === id);
}

/** 从最外层到组 `id` 的编号（按页上任一成员认）；`null`（最外层）和这一页上没有的组是空的。 */
export function groupPath(objects: readonly PageObject[], id: string | null): readonly string[] {
  if (id === null) return [];
  for (const object of objects) {
    const chain = object.groups ?? [];
    const at = chain.findIndex((group) => group.id === id);
    if (at >= 0) return chain.slice(0, at + 1).map((group) => group.id);
  }
  return [];
}

/**
 * 拖进、拖出编组（`edit.regroup`）以后要换到哪一层：进到的组里选中的对象被拿出了那一组，是它们现在在的那一层（从
 * 最外层到 `into` 的编号，空的是出组）；别的时候是 null。按挪之前第 `page` 页的对象算。
 */
export function scopeAfterRegroup(
  doc: {
    readonly groupScope?: GroupScope;
    readonly selection: readonly string[];
    readonly snapshot: { readonly pages: readonly PageSnapshot[] };
  },
  page: number,
  move: { readonly ids: readonly string[]; readonly into: string | null },
): readonly string[] | null {
  const scope = doc.groupScope;
  if (!scope || scope.page !== page) return null;
  const path = groupPath(doc.snapshot.pages[page]?.objects ?? [], move.into);
  if (scope.ids.every((id, depth) => path[depth] === id)) return null;
  const moved = new Set(move.ids);
  return doc.selection.some((id) => moved.has(id)) ? path : null;
}

/**
 * 点到这个对象时要一起选中的是哪一组：进到的组里面是当前这一层里它所在的小组，在外面是它最外层的组；对象自己就是
 * 一个单位时是 undefined。
 */
export function unitGroup(
  object: PageObject,
  page: number,
  scope: GroupScope | undefined,
): GroupInfo | undefined {
  const depth = scope && inScope(object, page, scope) ? scope.ids.length : 0;
  return object.groups?.[depth];
}

/** 点到这个对象时要一起选中的对象（从下到上）。隐藏、锁定的成员也算在内：组不拆开。 */
export function unitIds(
  page: PageSnapshot,
  object: PageObject,
  scope: GroupScope | undefined,
): readonly string[] {
  const group = unitGroup(object, page.index, scope);
  const members = group && pageIndex(page.objects).members.get(group.id);
  return members ? members.map((member) => member.id) : [object.id];
}

/** 把一串对象换成各自的单位（见 {@link unitIds}），按给的先后、不重复；找不到的原样留着。 */
export function expandToUnits(
  pages: readonly PageSnapshot[],
  ids: readonly string[],
  scope: GroupScope | undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    const found = lookupObject(pages, id);
    for (const member of found ? unitIds(found.page, found.object, scope) : [id]) {
      if (seen.has(member)) continue;
      seen.add(member);
      out.push(member);
    }
  }
  return out;
}

export interface SelectedGroup {
  readonly page: number;
  readonly info: GroupInfo;
  /** 从外到内第几层，最外层是 0 */
  readonly depth: number;
  /** 组里几个对象 */
  readonly count: number;
}

/** `ids` 正好是一个组的全部成员时给出这一组（套组里几层成员一样的给最外层的）。 */
export function selectedGroup(
  pages: readonly PageSnapshot[],
  ids: readonly string[],
): SelectedGroup | undefined {
  const first = ids[0] === undefined ? undefined : lookupObject(pages, ids[0]);
  if (!first?.object.groups) return undefined;
  const wanted = new Set(ids);
  const { members } = pageIndex(first.page.objects);
  for (const [depth, info] of first.object.groups.entries()) {
    const group = members.get(info.id) ?? [];
    if (group.length === wanted.size && group.every((member) => wanted.has(member.id))) {
      return { page: first.page.index, info, depth, count: group.length };
    }
  }
  return undefined;
}

/**
 * 单独隐藏的对象不能删除、复制、导出；整个选上、还看得见别的成员的编组里藏着的成员跟着整组走。返回的函数说一个对象
 * 是不是这样带上的。
 */
export function groupCarried(
  pages: readonly PageSnapshot[],
  ids: readonly string[],
  hidden: ReadonlySet<string>,
): (id: string) => boolean {
  const wanted = new Set(ids);
  /** 页序号、组编号 → 整个选上并且有看得见的成员 */
  const whole = new Map<string, boolean>();
  return (id) => {
    const found = lookupObject(pages, id);
    if (!found?.object.groups) return false;
    const { members } = pageIndex(found.page.objects);
    return found.object.groups.some((group) => {
      const key = `${found.page.index}:${group.id}`;
      let carries = whole.get(key);
      if (carries === undefined) {
        const all = members.get(group.id)!;
        carries =
          all.every((member) => wanted.has(member.id)) &&
          all.some((member) => !hidden.has(member.id));
        whole.set(key, carries);
      }
      return carries;
    });
  };
}

/** 进到的这一层里的全部对象，从下到上。 */
export function scopeMembers(
  pages: readonly PageSnapshot[],
  scope: GroupScope,
): readonly PageObject[] {
  const page = pages[scope.page];
  if (!page) return [];
  const inner = scope.ids[scope.ids.length - 1]!;
  return (pageIndex(page.objects).members.get(inner) ?? []).filter((object) =>
    inScope(object, scope.page, scope),
  );
}

/**
 * 改名、锁定以后对象变成什么样（界面上先改、模拟文档都用它）：返回的函数对和目标无关的对象原样返回。
 *
 * 解锁编组时成员自己有没有单独锁着，界面不知道（引擎只给合起来的），先当没锁，对象列表回来了以它为准。
 */
export function metaPatcher(
  target: MetaTarget,
  patch: MetaPatch,
): (object: PageObject) => PageObject {
  if ('ids' in target) {
    const ids = new Set(target.ids);
    return (object) => (ids.has(object.id) ? withObjectMeta(object, patch) : object);
  }
  const { id } = target.group;
  return (object) =>
    object.groups?.some((group) => group.id === id) ? withGroupMeta(object, id, patch) : object;
}

/** 文件里锁着：套打底图，或者在锁着的组里。 */
function lockedByFile(object: PageObject, groups: readonly GroupInfo[] | undefined): boolean {
  return object.backdrop === true || (groups?.some((group) => group.locked) ?? false);
}

function withObjectMeta(object: PageObject, patch: MetaPatch): PageObject {
  const { customName, locked, noPrint, ...rest } = object;
  const name = patch.name ?? customName;
  const lock =
    patch.locked === undefined ? locked : patch.locked || lockedByFile(object, object.groups);
  return {
    ...rest,
    ...(name ? { customName: name } : {}),
    ...(lock ? { locked: true } : {}),
    ...((patch.noPrint ?? noPrint) ? { noPrint: true } : {}),
  };
}

function withGroupMeta(object: PageObject, id: string, patch: MetaPatch): PageObject {
  const groups = object.groups!.map((group): GroupInfo => {
    if (group.id !== id) return group;
    const name = patch.name ?? group.name;
    const locked = patch.locked ?? group.locked;
    return { id, ...(name ? { name } : {}), ...(locked ? { locked: true } : {}) };
  });
  if (patch.locked === undefined) return { ...object, groups };
  const { locked: _own, ...rest } = object;
  return {
    ...rest,
    groups,
    ...(patch.locked || lockedByFile(object, groups) ? { locked: true } : {}),
  };
}

/** 组没了（取消编组、撤销、删掉了）时退到还在的那一层；一层都不在了是 undefined。 */
export function trimScope(
  pages: readonly PageSnapshot[],
  scope: GroupScope,
): GroupScope | undefined {
  const page = pages[scope.page];
  if (!page) return undefined;
  for (let depth = scope.ids.length; depth > 0; depth--) {
    const candidate =
      depth === scope.ids.length ? scope : { ...scope, ids: scope.ids.slice(0, depth) };
    if (scopeMembers(pages, candidate).length > 0) return candidate;
  }
  return undefined;
}
