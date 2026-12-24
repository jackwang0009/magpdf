/**
 * 最近打开的文档（《交互设计》6.1）：启动页和文件菜单用同一套读、打开、去掉。列表各读各的（读的时机不同），在别处改过列表
 * （菜单里清空、提示框里去掉）时 `version` 变，正读着列表的照着重读。
 */
import { createContext, useContext, useMemo, useState } from 'react';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { ShellNotice } from './Dialogs';
import type { RecentDocument, RecentHost } from './editorHost';

export interface RecentDocumentsModel {
  /** 列表改过几次 */
  readonly version: number;
  list(): Promise<RecentDocument[]>;
  /** 打开一条。打不开时弹提示，提示里带“从列表里去掉”；返回的承诺不会失败 */
  open(id: string): Promise<void>;
  /** 去掉一条；不给 `id` 是清空。返回剩下的；没去成时弹提示、返回 null */
  remove(id?: string): Promise<readonly RecentDocument[] | null>;
}

export const RecentDocumentsContext = createContext<RecentDocumentsModel | null>(null);

/** 宿主没有记最近使用时是 null */
export function useRecentDocuments(): RecentDocumentsModel | null {
  return useContext(RecentDocumentsContext);
}

/** 菜单里最多列几条（主进程本来也只记这么多）。 */
export const RECENT_MENU_LIMIT = 10;

/** 文件的完整路径（悬停时显示）。 */
export function recentFullPath({ folder, name }: RecentDocument): string {
  if (/[\\/]$/.test(folder)) return folder + name;
  return `${folder}${folder.includes('/') && !folder.includes('\\') ? '/' : '\\'}${name}`;
}

/**
 * 把文件夹路径分成前面和最后一层两段：放不下时截掉前一段的末尾，看起来就是中间截短。末尾的分隔符（`D:\`）不算一层。
 */
export function splitFolder(folder: string): readonly [string, string] {
  const last = folder.length - 2;
  const at = Math.max(folder.lastIndexOf('\\', last), folder.lastIndexOf('/', last));
  return at > 0 ? [folder.slice(0, at), folder.slice(at)] : ['', folder];
}

/** 菜单里的名字：同名的带上所在文件夹名区分。 */
export function recentMenuLabels(documents: readonly RecentDocument[]): string[] {
  return documents.map((document) => {
    const same = documents.filter((other) => other.name === document.name);
    if (same.length === 1) return document.name;
    const folder = splitFolder(document.folder)[1].replace(/^[\\/]/, '');
    return format(t.start.menuSameName, { name: document.name, folder });
  });
}

/** `notify` 要是稳定的函数。 */
export function useRecentDocumentsModel(
  recent: RecentHost | undefined,
  notify: (notice: ShellNotice) => void,
): RecentDocumentsModel | null {
  const [version, setVersion] = useState(0);
  return useMemo(() => {
    if (!recent) return null;
    const remove = async (id?: string) => {
      try {
        const rest = await recent.remove(id);
        setVersion((value) => value + 1);
        return rest;
      } catch (error) {
        notify({ kind: 'error', message: describeError(error) });
        return null;
      }
    };
    return {
      version,
      list: () => recent.documents(),
      remove,
      open: async (id) => {
        try {
          await recent.open(id);
        } catch (error) {
          notify({
            kind: 'error',
            message: format(t.host.openFailed, { reason: describeError(error) }),
            action: { label: t.start.remove, run: () => void remove(id) },
          });
        }
      },
    };
  }, [recent, notify, version]);
}
