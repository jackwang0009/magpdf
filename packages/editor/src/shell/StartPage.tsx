import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '@magpdf/ui';
import { format, t } from '../i18n';
import { useEditorStore } from '../store/editorStore';
import type { CommandId } from '../tools/shortcuts';
import { keyHint } from '../tools/userShortcuts';
import type { RecentDocument } from './editorHost';
import { recentFullPath, splitFolder, useRecentDocuments } from './recentDocuments';
import { formatRecentTime } from './recentTime';
import { useShellCommands } from './shellContext';

/** 读到的列表和读到它的时刻：时间照这个时刻写“今天”“昨天” */
interface Loaded {
  readonly entries: readonly RecentDocument[];
  readonly now: number;
}

/**
 * 启动页（《交互设计》6.1）：没开文档时的文档区。“打开…”“新建…”，下面是最近打开的文档。每次回到这一页（最后一份文档关掉）
 * 都是新的一个，重新读一次列表。
 */
export function StartPage() {
  const commands = useShellCommands();
  const recents = useRecentDocuments();
  const shortcutMap = useEditorStore((s) => s.shortcutMap);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [opening, setOpening] = useState<ReadonlySet<string>>(() => new Set());
  // 只认最后一次发出去的：去掉、重读以后，先前的旧结果不能盖回来
  const latest = useRef(0);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const openButton = useRef<HTMLButtonElement>(null);
  // 去掉一行以后焦点给谁：`removed` 那一行没了以后给 `next`，没有下一行了给“打开…”按钮
  const focusAfter = useRef<{ readonly removed?: string; readonly next?: string } | null>(null);

  // 列表在别处改过时 `recents` 会换一个，这里照着重读
  useEffect(() => {
    if (!recents) return;
    const mine = ++latest.current;
    const show = (entries: readonly RecentDocument[]) => {
      if (mine === latest.current) setLoaded({ entries, now: Date.now() });
    };
    recents.list().then(show, () => show([]));
  }, [recents]);

  useLayoutEffect(() => {
    const focus = focusAfter.current;
    if (!focus || !loaded) return;
    // 要去掉的那一行还在（结果没回来）：先不动
    if (loaded.entries.some((entry) => entry.id === focus.removed)) return;
    focusAfter.current = null;
    const row = focus.next === undefined ? undefined : rows.current.get(focus.next);
    (row ?? openButton.current)?.focus();
  }, [loaded]);

  const entries = recents ? (loaded?.entries ?? []) : [];

  const open = (id: string) => {
    if (!recents) return;
    setOpening((current) => new Set(current).add(id));
    void recents.open(id).finally(() =>
      setOpening((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      }),
    );
  };

  /** 去掉一条；不给 `id` 是清空 */
  const remove = (id?: string) => {
    if (!recents) return;
    if (id === undefined) focusAfter.current = {};
    else {
      const index = entries.findIndex((entry) => entry.id === id);
      // 焦点落到下一行；去掉的是最后一行时落到上一行
      const next = entries[index + 1] ?? entries[index - 1];
      focusAfter.current = { removed: id, ...(next ? { next: next.id } : {}) };
    }
    const mine = ++latest.current;
    void recents.remove(id).then((rest) => {
      if (rest && mine === latest.current) setLoaded({ entries: rest, now: Date.now() });
    });
  };

  const actionButton = (command: CommandId, label: string, primary: boolean) => (
    <button
      type="button"
      ref={primary ? openButton : null}
      className={`mg-option-button${primary ? ' mg-primary' : ''}`}
      title={`${label}${keyHint(shortcutMap, command, t.shortcuts.inBrackets)}`}
      disabled={opening.size > 0}
      onClick={() => commands.run(command)}
    >
      {label}
    </button>
  );

  return (
    <div
      className="mg-start"
      onKeyDown={(event) => {
        // 这一页上的 Tab 用来挪焦点，不能当成收起面板的快捷键
        if (event.key === 'Tab') event.stopPropagation();
      }}
    >
      <div className="mg-start-column">
        <div className="mg-start-actions">
          {actionButton('file.open', t.menuItems.open, true)}
          {actionButton('file.new', t.menuItems.new, false)}
        </div>
        <p className="mg-start-hint">{t.start.dropHint}</p>
        {entries.length > 0 ? (
          <section className="mg-start-recent" aria-label={t.start.recentTitle}>
            <h2>{t.start.recentTitle}</h2>
            <ul>
              {entries.map((entry) => {
                const [head, tail] = splitFolder(entry.folder);
                return (
                  <li
                    key={entry.id}
                    className="mg-start-row"
                    onKeyDown={(event) => {
                      if (event.key !== 'Delete') return;
                      event.preventDefault();
                      event.stopPropagation();
                      // 按住不放不能一路删下去
                      if (!event.repeat) remove(entry.id);
                    }}
                  >
                    <button
                      type="button"
                      className="mg-start-open"
                      title={recentFullPath(entry)}
                      disabled={opening.has(entry.id)}
                      ref={(element) => {
                        if (element) rows.current.set(entry.id, element);
                        else rows.current.delete(entry.id);
                      }}
                      onClick={() => open(entry.id)}
                    >
                      <span className="mg-start-name">{entry.name}</span>
                      <span className="mg-start-folder">
                        <span className="mg-start-folder-head">{head}</span>
                        <span className="mg-start-folder-tail">{tail}</span>
                      </span>
                      <span className="mg-start-time">
                        {formatRecentTime(entry.at, loaded?.now ?? 0)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="mg-start-remove"
                      title={t.start.remove}
                      aria-label={format(t.start.removeNamed, { name: entry.name })}
                      onClick={() => remove(entry.id)}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </li>
                );
              })}
            </ul>
            <button type="button" className="mg-start-clear" onClick={() => remove()}>
              {t.start.clear}
            </button>
          </section>
        ) : null}
      </div>
    </div>
  );
}
