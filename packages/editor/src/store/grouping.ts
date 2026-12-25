/**
 * 编组、取消编组、改名、锁定（《交互设计》2.1、5.2）的统一入口：菜单栏、快捷键、画布和图层面板的右键菜单、图层面板的
 * 开关和改名都走这里，能不能做、不能做的原因、状态栏说什么只写这一份。
 *
 * 引擎打开的文档由引擎做（`edit.group`、`edit.ungroup`、`edit.setMeta`），存进文件、能撤销；模拟文档在界面上做。
 * 只能添加内容的页上原有的对象、识别出的文字层，锁定存不进文件，只记在界面里（store 的 `locked`）。
 */
import { OBJECT_NAME_MAX_CHARS } from '@magpdf/protocol';
import type { DocumentEditor, MetaTarget } from '../document/documentEditor';
import { inScope, lookupObject, pageIndex } from '../document/groups';
import type { FoundObject } from '../document/groups';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import type { DocumentState, EditorStore, StatusTone } from './editorStore';
import { isFrozenObject, unmodifiableReason } from './pageAccess';
import type { Restricted } from './pageAccess';

/** 引擎打开的文档里，这个对象的名字、锁定、编组存不存得进文件（`doc` 整份不许修改时都存不进）。 */
export function storable(doc: Restricted | undefined, { page, object }: FoundObject): boolean {
  return !object.backdrop && !object.ocrText && !isFrozenObject(doc, page, object);
}

/**
 * 按 id 列表和快照缓存：菜单栏的几项在每次 store 变化（指针动一下也算）时都要判断一次，大编组选中时有几千个 id。
 */
const founds = new WeakMap<
  readonly string[],
  { readonly snapshot: DocumentState['snapshot']; readonly found: readonly FoundObject[] }
>();

/** 这些 id 现在的对象，按给的先后；找不到的略过。 */
function findAll(doc: DocumentState, ids: readonly string[]): readonly FoundObject[] {
  const cached = founds.get(ids);
  if (cached?.snapshot === doc.snapshot) return cached.found;
  const found = ids.flatMap((id) => lookupObject(doc.snapshot.pages, id) ?? []);
  founds.set(ids, { snapshot: doc.snapshot, found });
  return found;
}

/** 目标里的对象：几个对象，或者一个组的全部成员。 */
export function targetObjects(doc: DocumentState, target: MetaTarget): readonly FoundObject[] {
  if ('ids' in target) return findAll(doc, target.ids);
  const page = doc.snapshot.pages[target.group.page];
  if (!page) return [];
  const members = pageIndex(page.objects).members.get(target.group.id) ?? [];
  return members.map((object) => ({ page, object }));
}

/** 这些对象里有没有锁定的（文件里锁着的、只在这次打开锁的）。 */
export function hasLockedObject(doc: DocumentState, ids: readonly string[]): boolean {
  const session = new Set(doc.locked ?? []);
  return findAll(doc, ids).some(({ object }) => object.locked || session.has(object.id));
}

/** 编组为什么做不了；能做是 null。 */
export function groupBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): string | null {
  if (!doc || ids.length === 0) return t.grouping.nothingSelected;
  if (editor && !editor.groupObjects) return t.grouping.unsupported;
  const found = findAll(doc, ids);
  if (found.length !== ids.length) return t.host.cannotEdit;
  const { page } = found[0]!;
  if (found.some((each) => each.page !== page)) return t.grouping.samePage;
  if (doc.groupScope) return t.grouping.inGroup;
  if (found.some(({ object }) => object.backdrop)) return t.grouping.backdrop;
  if (found.some(({ object }) => object.ocrText)) return t.grouping.ocrText;
  if (editor && !found.every((each) => storable(doc, each))) {
    return unmodifiableReason(doc, page) ?? t.grouping.overlayOnly;
  }
  if (hasLockedObject(doc, ids)) return t.grouping.locked;
  // 碰到已有的组要整组带上；一个组、一个单独的对象各算一个
  const wanted = new Set(ids);
  const { members } = pageIndex(page.objects);
  const units = new Set<string>();
  for (const { object } of found) {
    const outer = object.groups?.[0];
    const unit = outer ? `group:${outer.id}` : object.id;
    if (units.has(unit)) continue;
    units.add(unit);
    if (outer && members.get(outer.id)!.some((member) => !wanted.has(member.id))) {
      return t.grouping.partial;
    }
  }
  return units.size < 2 ? t.grouping.onlyOne : null;
}

/** 选中的对象各自最外层的组：每个组给一个代表，取消编组时只用给它。 */
function outerGroups(doc: DocumentState, ids: readonly string[]): FoundObject[] {
  const groups = new Map<string, FoundObject>();
  for (const each of findAll(doc, ids)) {
    const outer = each.object.groups?.[0];
    if (outer) groups.set(`${each.page.index}:${outer.id}`, each);
  }
  return [...groups.values()];
}

/** 取消编组为什么做不了；能做是 null。 */
export function ungroupBlocked(
  doc: DocumentState | undefined,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): string | null {
  if (!doc || ids.length === 0) return t.grouping.nothingSelected;
  if (editor && !editor.ungroupObjects) return t.grouping.unsupported;
  const groups = outerGroups(doc, ids);
  if (groups.length === 0) return t.grouping.notGrouped;
  // 引擎只能去掉最外层的组，进到组里面时容易会错意
  if (doc.groupScope) return t.grouping.ungroupInGroup;
  const session = new Set(doc.locked ?? []);
  for (const { page, object } of groups) {
    const members = pageIndex(page.objects).members.get(object.groups![0]!.id) ?? [];
    if (editor && !members.every((member) => storable(doc, { page, object: member }))) {
      return unmodifiableReason(doc, page) ?? t.grouping.ungroupOverlayOnly;
    }
    if (members.some((member) => member.locked || session.has(member.id))) {
      return t.grouping.ungroupLocked;
    }
  }
  return null;
}

/** 正在做的事，按修改入口分开记（一份文档一个入口）：引擎回话之前连按两下 Ctrl+G 只编一次。 */
const running = new WeakMap<DocumentEditor, Set<string>>();

/** 同一件事还没回话时返回 null，否则记下并返回回话时要调的函数。 */
function once(editor: DocumentEditor, key: string): (() => void) | null {
  const sent = running.get(editor) ?? new Set<string>();
  running.set(editor, sent);
  if (sent.has(key)) return null;
  sent.add(key);
  return () => sent.delete(key);
}

function say(store: EditorStore, text: string, tone?: StatusTone): void {
  store.getState().setStatusMessage(text, tone);
}

/** 把 `ids` 编成一组（Ctrl+G）。做不了时状态栏说原因。选区不变：编好以后它就是整个组。 */
export function groupSelection(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): void {
  const reason = groupBlocked(store.getState().documents[documentId], ids, editor);
  if (reason !== null) return say(store, reason, 'warning');
  const grouped = () => say(store, format(t.grouping.grouped, { n: ids.length }));
  if (!editor) {
    store.getState().groupObjects(documentId, ids);
    return grouped();
  }
  const release = once(editor, `group ${ids.join(' ')}`);
  if (!release) return;
  editor.groupObjects!(ids, {
    done: () => {
      release();
      grouped();
    },
    failed: (message) => {
      release();
      say(store, message, 'warning');
    },
  });
}

/** 取消 `ids` 各自最外层的编组（Ctrl+Shift+G）。做不了时状态栏说原因。 */
export function ungroupSelection(
  store: EditorStore,
  documentId: string,
  ids: readonly string[],
  editor: DocumentEditor | null | undefined,
): void {
  const doc = store.getState().documents[documentId];
  const reason = ungroupBlocked(doc, ids, editor);
  if (reason !== null || !doc) return say(store, reason ?? '', 'warning');
  const targets = outerGroups(doc, ids).map((each) => each.object.id);
  const ungrouped = () => say(store, t.grouping.ungrouped);
  if (!editor) {
    store.getState().ungroupObjects(documentId, targets);
    return ungrouped();
  }
  const release = once(editor, `ungroup ${targets.join(' ')}`);
  if (!release) return;
  editor.ungroupObjects!(targets, {
    done: () => {
      release();
      ungrouped();
    },
    failed: (message) => {
      release();
      say(store, message, 'warning');
    },
  });
}

/** 一把锁现在的样子：锁没锁着、能不能点（不能点时的原因）、是不是只在这次打开有效。 */
export interface LockState {
  readonly locked: boolean;
  readonly blocked?: string;
  readonly sessionOnly: boolean;
}

/**
 * 单个对象的锁。`doc` 看整份文档的权限，`session` 是只在这次打开锁的那些（store 的 `locked`），`engine` 是这份文档有没有
 * 修改入口。
 */
export function objectLockState(
  doc: Restricted | undefined,
  found: FoundObject,
  session: ReadonlySet<string>,
  engine: boolean,
): LockState {
  const { object } = found;
  const sessionOnly = !engine || !storable(doc, found);
  if (object.backdrop) return { locked: true, blocked: t.overlay.backdropLocked, sessionOnly };
  if (object.groups?.some((group) => group.locked)) {
    return { locked: true, blocked: t.grouping.groupLocked, sessionOnly };
  }
  const locked = Boolean(object.locked) || session.has(object.id);
  const stuck = object.locked && engine && sessionOnly;
  return { locked, sessionOnly, ...(stuck ? { blocked: unlockRefusal(doc, found) } : {}) };
}

/** 文件里锁着、又存不回去的解不开的原因（连添加都不行的页说引擎的那一句，整份不许修改说权限那一句）。 */
function unlockRefusal(doc: Restricted | undefined, found: FoundObject | undefined): string {
  return unmodifiableReason(doc, found?.page) ?? t.grouping.unlockOverlayOnly;
}

/** 编组的锁：组自己锁着，或者组里每个都只在这次打开锁了。`members` 是组里的全部对象。 */
export function groupLockState(
  doc: Restricted | undefined,
  members: readonly FoundObject[],
  id: string,
  session: ReadonlySet<string>,
  engine: boolean,
): LockState {
  const chain = members[0]?.object.groups ?? [];
  const at = chain.findIndex((group) => group.id === id);
  const sessionOnly = !engine || !members.every((each) => storable(doc, each));
  if (chain.slice(0, Math.max(0, at)).some((group) => group.locked)) {
    return { locked: true, blocked: t.grouping.groupLocked, sessionOnly };
  }
  const own = chain[at]?.locked === true;
  const locked =
    own || (members.length > 0 && members.every(({ object }) => session.has(object.id)));
  const stuck = own && engine && sessionOnly;
  return { locked, sessionOnly, ...(stuck ? { blocked: unlockRefusal(doc, members[0]) } : {}) };
}

/** 一个目标的锁。 */
export function lockState(
  doc: DocumentState,
  target: MetaTarget,
  editor: DocumentEditor | null | undefined,
): LockState {
  const session = new Set(doc.locked ?? []);
  const engine = Boolean(editor?.setMeta);
  const objects = targetObjects(doc, target);
  if ('group' in target) return groupLockState(doc, objects, target.group.id, session, engine);
  return combinedLockState(objects.map((each) => objectLockState(doc, each, session, engine)));
}

/** 几个对象合起来的一把锁：都锁着才算锁着，有一个点不了就点不了。 */
export function combinedLockState(states: readonly LockState[]): LockState {
  const blocked = states.find((state) => state.blocked)?.blocked;
  return {
    locked: states.length > 0 && states.every((state) => state.locked),
    sessionOnly: states.some((state) => state.sessionOnly),
    ...(blocked ? { blocked } : {}),
  };
}

/** 选中的对象按单位分：整个选上的组给组（进到组里时从当前层往里找），别的给单个对象，同一页的合在一起。 */
export function selectionTargets(doc: DocumentState, ids: readonly string[]): MetaTarget[] {
  const wanted = new Set(ids);
  const targets: MetaTarget[] = [];
  const covered = new Set<string>();
  const loose = new Map<number, string[]>();
  const whole = new Map<string, boolean>();
  const scope = doc.groupScope;
  for (const { page, object } of findAll(doc, ids)) {
    if (covered.has(object.id)) continue;
    const { members } = pageIndex(page.objects);
    const depth = scope && inScope(object, page.index, scope) ? scope.ids.length : 0;
    const group = object.groups?.slice(depth).find((each) => {
      const key = `${page.index}:${each.id}`;
      let all = whole.get(key);
      if (all === undefined) {
        all = members.get(each.id)!.every((member) => wanted.has(member.id));
        whole.set(key, all);
      }
      return all;
    });
    if (!group) {
      loose.set(page.index, [...(loose.get(page.index) ?? []), object.id]);
      continue;
    }
    targets.push({ group: { page: page.index, id: group.id } });
    for (const member of members.get(group.id)!) covered.add(member.id);
  }
  for (const objects of loose.values()) targets.push({ ids: objects });
  return targets;
}

/**
 * 锁定（`true`）或解锁这几个目标。引擎能存的发 `edit.setMeta`（界面上先变，引擎不收再变回来），存不了的只记在界面
 * 里。锁上的对象从选区里拿掉。
 */
export function setLocked(
  store: EditorStore,
  documentId: string,
  targets: readonly MetaTarget[],
  locked: boolean,
  editor: DocumentEditor | null | undefined,
): void {
  const doc = store.getState().documents[documentId];
  if (!doc) return;
  /** 只在界面里改的 */
  const session: string[] = [];
  /** 要发给引擎的：单个对象按页合并 */
  const groups: MetaTarget[] = [];
  const objects = new Map<number, string[]>();
  const affected = new Set<string>();
  for (const target of targets) {
    const found = targetObjects(doc, target);
    if (found.length === 0) continue;
    for (const { object } of found) affected.add(object.id);
    const stored = Boolean(editor?.setMeta) && found.every((each) => storable(doc, each));
    // 存不了的锁只记在界面里；解锁时界面里记的一起去掉
    if (!stored || !locked) session.push(...found.map(({ object }) => object.id));
    if (!stored) continue;
    const fileLocked =
      'group' in target
        ? found[0]!.object.groups?.find((group) => group.id === target.group.id)?.locked
        : found.some(({ object }) => object.locked);
    if (!locked && !fileLocked) continue;
    if ('group' in target) groups.push(target);
    else {
      for (const { page, object } of found) {
        objects.set(page.index, [...(objects.get(page.index) ?? []), object.id]);
      }
    }
  }
  if (session.length > 0) store.getState().setLocked(documentId, session, locked);
  const send = [...groups, ...[...objects.values()].map((ids) => ({ ids }))];
  for (const target of send) {
    editor!.setMeta!(target, { locked }, { failed: (message) => say(store, message, 'warning') });
  }
  if (!locked) return;
  const selection = store.getState().documents[documentId]?.selection ?? [];
  const left = selection.filter((id) => !affected.has(id));
  if (left.length !== selection.length) store.getState().setSelection(documentId, left);
}

/** 目标现在的名字（用户起的），没起过是空串。 */
export function currentName(doc: DocumentState, target: MetaTarget): string {
  const [first] = targetObjects(doc, target);
  if ('ids' in target) return first?.object.customName ?? '';
  return first?.object.groups?.find((group) => group.id === target.group.id)?.name ?? '';
}

/** 改名为什么做不了；能做是 null。 */
export function renameBlocked(
  doc: DocumentState | undefined,
  target: MetaTarget,
  editor: DocumentEditor | null | undefined,
): string | null {
  const found = doc ? targetObjects(doc, target) : [];
  if (found.length === 0) return t.host.cannotEdit;
  const has = (test: (object: PageObject) => boolean) => found.some(({ object }) => test(object));
  if (has((object) => object.backdrop === true)) return t.grouping.renameBackdrop;
  if (has((object) => object.ocrText === true)) return t.grouping.renameOcr;
  if (!editor) return null;
  if (!editor.setMeta) return t.grouping.renameUnsupported;
  if (found.every((each) => storable(doc, each))) return null;
  return unmodifiableReason(doc, found[0]!.page) ?? t.grouping.renameOverlayOnly;
}

/** 名字去掉控制字符和首尾空白（引擎也这样做）。 */
export function normalizeName(name: string): string {
  return name.replace(/\p{Cc}/gu, '').trim();
}

/** 改名；空名字是去掉起的名字，恢复默认。没变时什么也不做，做不了时状态栏说原因。 */
export function rename(
  store: EditorStore,
  documentId: string,
  target: MetaTarget,
  name: string,
  editor: DocumentEditor | null | undefined,
): void {
  const doc = store.getState().documents[documentId];
  const reason = renameBlocked(doc, target, editor);
  if (reason !== null || !doc) return say(store, reason ?? '', 'warning');
  const value = normalizeName(name);
  if (Array.from(value).length > OBJECT_NAME_MAX_CHARS) {
    return say(store, format(t.grouping.nameTooLong, { n: OBJECT_NAME_MAX_CHARS }), 'warning');
  }
  if (value === currentName(doc, target)) return;
  if (!editor) store.getState().setObjectName(documentId, target, value);
  else {
    editor.setMeta!(
      target,
      { name: value },
      {
        failed: (message) => say(store, message, 'warning'),
      },
    );
  }
}
