/**
 * 查找条（《交互设计》6.17）：浮在当前文档画布的右上角。开没开、查找词记在 store 里（`DocumentState.find`），取字、匹配、
 * 翻页在查找会话里（`store/findSession`）。
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { KeyboardEvent } from 'react';
import { IconButton } from '@magpdf/ui';
import { canvasRegistry } from '../canvas/canvasController';
import { format, t } from '../i18n';
import { editorStore, useEditorStore } from '../store/editorStore';
import { findRegistry, IDLE_FIND } from '../store/findSession';
import type { FindStatus } from '../store/findSession';
import { isTypingKey } from '../tools/userShortcuts';
import { useEditorHost } from './editorHost';

export function FindBar({ documentId }: { readonly documentId: string }) {
  const find = useEditorStore((s) => s.documents[documentId]?.find);
  if (!find?.open) return null;
  return <Bar documentId={documentId} query={find.query} focus={find.focus} />;
}

/** 计数那一格写什么：没在找不写；没找完时后面带省略号。 */
function countText(status: FindStatus): string | null {
  if (!status.active) return null;
  if (status.total === 0 && status.done) return t.find.noMatches;
  const count = format(t.find.count, { at: status.at, total: status.total });
  return status.done ? count : format(t.find.unfinished, { count });
}

/** 上一处、下一处为什么灰着；能按时是 null。 */
function stepReason(status: FindStatus): string | null {
  if (!status.active) return t.find.typeFirst;
  if (status.total > 0) return null;
  return status.done ? t.find.noMatches : t.find.stillSearching;
}

function Bar({
  documentId,
  query,
  focus,
}: {
  readonly documentId: string;
  readonly query: string;
  /** 每加 1 一次：把光标放进查找框、全选 */
  readonly focus: number;
}) {
  const host = useEditorHost();
  const editor = host?.documentEditor(documentId);
  const rulers = useEditorStore((s) => s.showRulers);
  const registry = findRegistry(editorStore);
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const subscribe = useCallback(
    (listener: () => void) => registry.subscribe(documentId, listener),
    [registry, documentId],
  );
  const status = useSyncExternalStore(
    subscribe,
    () => registry.get(documentId)?.status ?? IDLE_FIND,
  );

  useEffect(() => {
    const session = registry.ensure({
      store: editorStore,
      documentId,
      editor,
      view: {
        reveal: (page, rect, cover) =>
          canvasRegistry.get(documentId)?.revealPageRect(page, rect, cover),
      },
    });
    session.setCover(() => {
      const element = bar.current;
      if (!element) return null;
      const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = element;
      return { x, y, width, height };
    });
    return () => session.setCover(null);
  }, [registry, documentId, editor]);

  // 会话记着处理过哪一次：切换标签、工作区时重新挂载不抢焦点
  useEffect(() => {
    if (!registry.get(documentId)?.takeFocus(focus)) return;
    input.current?.focus();
    input.current?.select();
  }, [registry, documentId, focus]);

  const step = (direction: 1 | -1) => registry.get(documentId)?.step(direction);
  const close = () => {
    // 焦点回画布
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    editorStore.getState().closeFind(documentId);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!(event.target instanceof HTMLInputElement)) return;
    const command = isTypingKey(event)
      ? undefined
      : editorStore.getState().shortcutMap.resolve(event);
    let direction: 1 | -1;
    if (event.key === 'Enter') direction = event.shiftKey ? -1 : 1;
    else if (command === 'edit.findNext') direction = 1;
    else if (command === 'edit.findPrevious') direction = -1;
    else {
      // 再按一次 Ctrl+F：全选查找框里的字
      if (command === 'edit.find') {
        event.preventDefault();
        event.stopPropagation();
        event.target.select();
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    step(direction);
  };

  const count = countText(status);
  const reason = stepReason(status);
  return (
    <div
      ref={bar}
      className={rulers ? 'mg-find-bar mg-below-ruler' : 'mg-find-bar'}
      role="search"
      onKeyDown={onKeyDown}
    >
      <input
        ref={input}
        className="mg-input mg-find-input"
        type="text"
        value={query}
        aria-label={t.find.label}
        placeholder={t.find.placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => editorStore.getState().setFindQuery(documentId, event.target.value)}
      />
      <span
        className="mg-find-count"
        aria-live="polite"
        title={
          status.active && !status.done
            ? format(t.find.progress, { searched: status.searched, pages: status.pages })
            : undefined
        }
      >
        {count}
      </span>
      <IconButton
        icon="caretRight"
        small
        className="mg-find-previous"
        label={t.find.previous}
        disabled={reason !== null}
        reason={reason}
        onClick={() => step(-1)}
      />
      <IconButton
        icon="caretRight"
        small
        className="mg-find-next"
        label={t.find.next}
        disabled={reason !== null}
        reason={reason}
        onClick={() => step(1)}
      />
      <IconButton icon="close" small label={t.find.close} onClick={close} />
    </div>
  );
}
