/**
 * 文字对象的内容当名字（`text.names`，《交互设计》5.2）：图层列表、画布右键清单、属性面板用。按“文档 + 页 + 版本”
 * 问一次，几个地方同时要只问一次；版本变了等 150 ms 没有再变才重新问，新的到之前照旧用原来的（不闪回“文字 43”）。
 * 问失败了不提示，下次版本变了再问。用不着（面板没开着、菜单没弹出来）时不问。模拟文档的字在对象上。
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { DocumentEditor } from '../document/documentEditor';
import { firstLineName } from '../document/objectLabel';
import type { PageObject, PageSnapshot } from '../document/types';
import { engineIds } from '../engine/objectIds';
import { editorStore } from '../store/editorStore';
import type { DocumentState } from '../store/editorStore';

/** 版本变了以后等这么久没有再变，才重新问。 */
export const TEXT_NAMES_DELAY_MS = 150;

/** 一个对象的文字内容；不是文字、读不出、还没读到时是 undefined。 */
export type TextNameOf = (object: PageObject) => string | undefined;

/** 一页读到的名字和问的进度。 */
interface Entry {
  /** {@link nameKey} → 名字；内容变了换一份新的 */
  names: ReadonlyMap<string, string>;
  /** 现在的名字是哪个版本读的、要哪个版本的、哪个版本问失败了 */
  loaded?: string | undefined;
  wanted?: string | undefined;
  failed?: string | undefined;
  asking: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** 问一次引擎；引擎没有这个方法时是 null */
  request?: () => Promise<ReadonlyMap<string, string> | null>;
  /** 记下回来的名字 */
  apply?: (found: ReadonlyMap<string, string>) => void;
  /** 用着这一页名字的地方；一个也没有时到了点也不问 */
  readonly listeners: Set<() => void>;
}

const caches = new WeakMap<DocumentEditor, Map<number, Entry>>();
const NONE: ReadonlyMap<string, string> = new Map();

/** 一页的标识：引擎的页面编号（页面挪了位置不变）。 */
export function pageKey(page: PageSnapshot): number {
  return page.key ?? page.index;
}

/** 名字按引擎的对象编号记：页面挪了位置，界面里的对象 id 会换页号。 */
export function nameKey(id: string): string {
  const [engine] = engineIds([id]);
  return engine === undefined ? id : String(engine);
}

function entryOf(editor: DocumentEditor, key: number): Entry {
  let pages = caches.get(editor);
  if (!pages) {
    pages = new Map();
    caches.set(editor, pages);
  }
  let entry = pages.get(key);
  if (!entry) {
    entry = { names: NONE, asking: false, listeners: new Set() };
    pages.set(key, entry);
  }
  return entry;
}

/** 要 `stamp` 这个版本的名字：没问过的马上问，问过的等版本停住了再问。 */
function want(entry: Entry, stamp: string): void {
  if (entry.wanted === stamp && (entry.timer !== undefined || entry.asking)) return;
  entry.wanted = stamp;
  clearTimeout(entry.timer);
  entry.timer = undefined;
  if (entry.loaded === stamp || entry.failed === stamp) return;
  if (entry.loaded === undefined && entry.failed === undefined && !entry.asking) void ask(entry);
  else later(entry);
}

function later(entry: Entry): void {
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    if (entry.listeners.size > 0) void ask(entry);
  }, TEXT_NAMES_DELAY_MS);
}

async function ask(entry: Entry): Promise<void> {
  // 正在问的回来以后再看要的版本变没变
  if (entry.asking || !entry.request) return;
  const stamp = entry.wanted!;
  entry.asking = true;
  try {
    const found = await entry.request();
    entry.loaded = stamp;
    const before = entry.names;
    if (found) entry.apply?.(found);
    // 名字变了时上面已经通知过；没变也要说一声：手上的已经是这个版本的了（`useTextNamesCurrent`）
    if (entry.names === before) for (const listener of entry.listeners) listener();
  } catch (error) {
    console.warn('读文字对象的名字失败', error);
    entry.failed = stamp;
  } finally {
    entry.asking = false;
  }
  if (entry.wanted !== stamp && entry.timer === undefined && entry.listeners.size > 0) {
    later(entry);
  }
}

function sameNames(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, name] of a) if (b.get(key) !== name) return false;
  return true;
}

/** 现在这份文档里标识是 `key` 的页和它的页序号。 */
function currentPage(documentId: string, key: number) {
  const pages = editorStore.getState().documents[documentId]?.snapshot.pages ?? [];
  const index = pages.findIndex((page) => pageKey(page) === key);
  return { index, page: pages[index] };
}

/** 名字按哪个版本读：文档版本加这一页的修订。 */
function stampOf(doc: DocumentState | undefined, page: PageSnapshot | undefined) {
  return doc && page ? `${doc.snapshot.version}/${page.revision ?? 0}` : undefined;
}

/**
 * 手上的名字是不是按 `doc` 现在的版本读的：版本变了、新的还没回来时是假（这时 {@link useTextNames} 给的还是原来的
 * 名字）。拿名字算数的地方（状态栏的合计）用它，旧名字算出来的数不能用。模拟文档的字在对象上，总是真。
 */
export function useTextNamesCurrent(
  doc: DocumentState | undefined,
  page: PageSnapshot | undefined,
  editor: DocumentEditor | null | undefined,
  active: boolean,
): boolean {
  const key = page === undefined ? undefined : pageKey(page);
  const entry = editor?.textNames && key !== undefined ? entryOf(editor, key) : undefined;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!entry || !active) return () => undefined;
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    [entry, active],
  );
  const stamp = stampOf(doc, page);
  return useSyncExternalStore(subscribe, () => !entry || entry.loaded === stamp);
}

/**
 * `doc` 里 `page` 这一页文字对象的名字。`active` 为假（面板看不见、菜单没开）时不问。返回的函数只在名字变了时换。
 */
export function useTextNames(
  doc: DocumentState | undefined,
  page: PageSnapshot | undefined,
  editor: DocumentEditor | null | undefined,
  active: boolean,
): TextNameOf {
  const documentId = doc?.snapshot.id;
  const key = page === undefined ? undefined : pageKey(page);
  const entry = useMemo(
    () => (editor?.textNames && key !== undefined ? entryOf(editor, key) : undefined),
    [editor, key],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!entry || !active) return () => undefined;
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    [entry, active],
  );
  const names = useSyncExternalStore(subscribe, () => entry?.names ?? NONE);
  const stamp = stampOf(doc, page);
  const reading = active && (page?.objects.some((object) => object.type === 'text') ?? false);
  useEffect(() => {
    if (!reading || !entry || !editor || documentId === undefined) return;
    if (key === undefined || stamp === undefined) return;
    entry.request = () => {
      const { index } = currentPage(documentId, key);
      return index < 0 ? Promise.resolve(null) : editor.textNames!(index);
    };
    entry.apply = (found) => {
      // 这一页的文字对象照回来的换（字改没了的去掉）；不在页上的（删掉的）留着，撤销回来时名字马上就在
      const next = new Map(entry.names);
      for (const object of currentPage(documentId, key).page?.objects ?? []) {
        if (object.type === 'text') next.delete(nameKey(object.id));
      }
      for (const [id, name] of found) next.set(nameKey(id), name);
      if (sameNames(entry.names, next)) return;
      entry.names = next;
      for (const listener of entry.listeners) listener();
    };
    want(entry, stamp);
  }, [reading, entry, editor, documentId, key, stamp]);
  return useCallback(
    (object: PageObject) => {
      if (object.type !== 'text') return undefined;
      if (object.appearance?.kind === 'text') {
        return firstLineName(object.appearance.text) || undefined;
      }
      return names.get(nameKey(object.id));
    },
    [names],
  );
}
