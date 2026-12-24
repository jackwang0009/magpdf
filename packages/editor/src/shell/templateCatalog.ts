/**
 * 新建对话框和模板库对话框读模板的地方：内置的和我的（`template_list`）、各个共享文件夹里的（`template_shared_list`），
 * 以及一张一张补上共享模板的预览（`template_preview`）。
 *
 * 迟到的结果不能盖掉新的：关了对话框、刷新了列表之后回来的列表和预览都丢掉，换了分组之后回来的预览也丢掉，删掉的那张
 * 不会被迟到的预览带回来。预览同时只在途一张，看得见的先取，对话框关掉就不再发。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { describeError } from '../engine/transport';
import type { TemplateEntry, TemplateFolder, TemplateHost } from './editorHost';

/** 一个共享文件夹和它里面读到的模板。 */
export interface SharedFolderList {
  readonly folder: TemplateFolder;
  /** null：还在读 */
  readonly templates: readonly TemplateEntry[] | null;
  readonly truncated: boolean;
  /** 打不开这个文件夹的原因 */
  readonly problem: string | null;
}

export interface TemplateCatalog {
  /** 内置的和我的；null 是还在读 */
  readonly entries: readonly TemplateEntry[] | null;
  /** 模板库没读出来的原因 */
  readonly listProblem: string | null;
  /** 共享文件夹；null 是还没读到，宿主没有管理模板时一直是 null */
  readonly folders: readonly SharedFolderList[] | null;
  /** 读共享文件夹的设置没读出来的原因 */
  readonly foldersProblem: string | null;
  /** 第几次读列表：刷新时往前走 */
  readonly generation: number;
  /** 全部重新读一遍（原来列出来的先留着，读到了换掉） */
  readonly reload: () => void;
  /** 把 `id` 这一张换成 `next`（改名之后编号可能变了）；列表里没有 `id` 这一张时什么也不做 */
  readonly replace: (id: string, next: (before: TemplateEntry) => TemplateEntry) => void;
  readonly remove: (id: string) => void;
  /** 刚导入的几份先排进“我的模板”（列表还没读到时不用管，读到的里面就有） */
  readonly add: (imported: readonly TemplateEntry[]) => void;
}

/** 一组模板里现有的分类，按名称排好。 */
export function categoriesOf(entries: readonly TemplateEntry[]): string[] {
  return [...new Set(entries.map((entry) => entry.category))].sort((a, b) =>
    a.localeCompare(b, 'zh-CN'),
  );
}

const emptyFolder = (folder: TemplateFolder): SharedFolderList => ({
  folder,
  templates: null,
  truncated: false,
  problem: null,
});

export function useTemplateCatalog(templates: TemplateHost): TemplateCatalog {
  const { library } = templates;
  const [entries, setEntries] = useState<readonly TemplateEntry[] | null>(null);
  const [listProblem, setListProblem] = useState<string | null>(null);
  const [folders, setFolders] = useState<readonly SharedFolderList[] | null>(null);
  const [foldersProblem, setFoldersProblem] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  /** 最后一次开始读的是第几次：比它早的结果不要了 */
  const latest = useRef(0);
  const alive = useRef(true);

  const reload = useCallback(() => {
    const mine = ++latest.current;
    setGeneration(mine);
    const current = () => alive.current && mine === latest.current;
    void templates.list().then(
      (items) => {
        if (!current()) return;
        setEntries(items);
        setListProblem(null);
      },
      (error: unknown) => {
        if (!current()) return;
        setEntries((before) => before ?? []);
        setListProblem(describeError(error));
      },
    );
    if (!library) return;
    const settle = (id: string, result: Partial<SharedFolderList>) =>
      setFolders(
        (before) =>
          before?.map((list) => (list.folder.id === id ? { ...list, ...result } : list)) ?? before,
      );
    void library.folders().then(
      (found) => {
        if (!current()) return;
        setFoldersProblem(null);
        // 读着的时候原来列出来的先留着，免得卡片一闪
        setFolders((before) =>
          found.map(
            (folder) => before?.find((list) => list.folder.id === folder.id) ?? emptyFolder(folder),
          ),
        );
        for (const { id } of found) {
          void library.sharedList(id).then(
            (result) => {
              if (!current()) return;
              settle(id, {
                templates: result.templates,
                truncated: result.truncated,
                problem: null,
              });
            },
            (error: unknown) => {
              if (current()) {
                settle(id, { templates: [], truncated: false, problem: describeError(error) });
              }
            },
          );
        }
      },
      (error: unknown) => {
        if (!current()) return;
        setFolders((before) => before ?? []);
        setFoldersProblem(describeError(error));
      },
    );
  }, [templates, library]);

  useEffect(() => {
    alive.current = true;
    reload();
    return () => {
      alive.current = false;
    };
  }, [reload]);

  /** 在“我的”和各个共享文件夹里照样改一遍。 */
  const change = useCallback(
    (edit: (list: readonly TemplateEntry[]) => readonly TemplateEntry[]) => {
      setEntries((before) => (before === null ? before : edit(before)));
      setFolders(
        (before) =>
          before?.map((list) =>
            list.templates === null ? list : { ...list, templates: edit(list.templates) },
          ) ?? before,
      );
    },
    [],
  );
  const replace = useCallback(
    (id: string, next: (before: TemplateEntry) => TemplateEntry) =>
      change((list) => list.map((entry) => (entry.id === id ? next(entry) : entry))),
    [change],
  );
  const remove = useCallback(
    (id: string) => change((list) => list.filter((entry) => entry.id !== id)),
    [change],
  );
  const add = useCallback((imported: readonly TemplateEntry[]) => {
    const ids = new Set(imported.map((entry) => entry.id));
    setEntries((before) =>
      before === null ? before : [...before.filter((entry) => !ids.has(entry.id)), ...imported],
    );
  }, []);

  return {
    entries,
    listProblem,
    folders,
    foldersProblem,
    generation,
    reload,
    replace,
    remove,
    add,
  };
}

/**
 * 下一张要取预览的：先取看得见的（卡片和滚动区域有重叠的，按从上到下），一张也看不见时按列表的先后。`pending` 是
 * 还没取过的模板编号，按列表先后；卡片上带着 `data-template-id`。
 */
export function pickPreview(
  pending: readonly string[],
  container: HTMLElement | null,
): string | undefined {
  if (pending.length === 0) return undefined;
  if (container) {
    const wanted = new Set(pending);
    const view = container.getBoundingClientRect();
    for (const card of container.querySelectorAll<HTMLElement>('[data-template-id]')) {
      const id = card.dataset.templateId;
      if (id === undefined || !wanted.has(id)) continue;
      const box = card.getBoundingClientRect();
      if (box.height > 0 && box.bottom > view.top && box.top < view.bottom) return id;
    }
  }
  return pending[0];
}

/**
 * 给 `pending` 的共享模板一张一张补预览。`active` 是列着共享模板的那一组现在开着（“共享模板”“最近使用”）：换走了就
 * 不再发，在途的那一张回来以后丢掉。`scroller` 是卡片所在的滚动区域（看得见的先取）。给了 `only` 只取这几份的
 * （“最近使用”里列着的）。取不到的记在 `problem` 里，不会一直重试。
 */
export function useSharedPreviews(
  templates: TemplateHost,
  catalog: TemplateCatalog,
  active: boolean,
  scroller: RefObject<HTMLElement | null>,
  only?: ReadonlySet<string>,
): void {
  const { library } = templates;
  const { folders, generation, replace } = catalog;
  /** 有一张在途 */
  const busy = useRef(false);
  /** 换了分组、刷新了列表就往前走：之前发出去的回来以后不算 */
  const epoch = useRef(0);
  const mounted = useRef(true);
  const [settled, setSettled] = useState(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // 要写在取预览的那个 effect 前面：清理先跑，新发的用新的 epoch
  useEffect(
    () => () => {
      epoch.current += 1;
    },
    [active, generation],
  );
  useEffect(() => {
    if (!active || !library || busy.current) return;
    const pending = (folders ?? []).flatMap((list) =>
      (list.templates ?? [])
        .filter((entry) => entry.pending && (only?.has(entry.id) ?? true))
        .map((entry) => entry.id),
    );
    const id = pickPreview(pending, scroller.current);
    if (id === undefined) return;
    busy.current = true;
    const started = epoch.current;
    const finish = (next: (before: TemplateEntry) => TemplateEntry) => {
      busy.current = false;
      if (!mounted.current) return;
      if (started === epoch.current) replace(id, next);
      // 作废的那一张也要接着往下取
      setSettled((n) => n + 1);
    };
    void library.preview(id).then(
      (entry) => finish(() => ({ ...entry, pending: false })),
      (error: unknown) =>
        finish((before) => ({ ...before, pending: false, problem: describeError(error) })),
    );
  }, [active, library, folders, generation, settled, replace, scroller, only]);
}
