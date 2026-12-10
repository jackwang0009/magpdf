import { Icon } from '@magpdf/ui';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { DragEvent, HTMLAttributes, KeyboardEvent, MouseEvent } from 'react';
import { ptToMm } from '../../geometry';
import { format, t } from '../../i18n';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import type { PageSnapshot } from '../../document/types';
import { overlayOnlyDetail } from '../DocumentBanner';
import { useEditorHost } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { useShellCommands } from '../shellContext';
import { ContextMenu, ContextMenuItem } from './ContextMenu';
import { PanelFrame, PanelMenuButton } from './PanelFrame';
import { ThumbnailLoader } from './thumbnails';
import type { ThumbnailKey } from './thumbnails';

/** 缩略图框（CSS 像素）和一行的高度。行高固定，虚拟列表按它算哪些行在眼前。 */
const THUMB_WIDTH = 96;
const THUMB_HEIGHT = 128;
const ROW_HEIGHT = 168;
/** 眼前之外上下各多画几行，滚动时不露白 */
const OVERSCAN = 3;
/** 量不出高度（测试环境）时画多少行 */
const FALLBACK_ROWS = 20;

const loaders = new WeakMap<EditorHost, ThumbnailLoader>();

function loaderFor(host: EditorHost | null): ThumbnailLoader | null {
  const fetch = host?.pageThumbnail?.bind(host);
  if (!host || !fetch) return null;
  let loader = loaders.get(host);
  if (!loader) {
    loader = new ThumbnailLoader(fetch);
    loaders.set(host, loader);
  }
  return loader;
}

interface PageMenu {
  readonly documentId: string;
  readonly pages: readonly number[];
  readonly x: number;
  readonly y: number;
}

/** 选中的页：页面面板里选过就是选的那些（页数变少了的话去掉没有了的页），没选过就是当前页。 */
export function selectedPages(doc: DocumentState): readonly number[] {
  const count = doc.snapshot.pages.length;
  const chosen = doc.pageSelection?.filter((page) => page < count) ?? [];
  return chosen.length ? chosen : [doc.currentPage];
}

/**
 * 页面面板（《交互设计》5.4）：每页一张缩略图，虚拟列表只画眼前的几行。点一页翻到那一页；
 * Ctrl 点加选、减选，Shift 点选一段；上下键换页，Shift 加上下键选一段，Ctrl+A 全选。
 * 拖动缩略图调整页面的先后（Alt 加上下键把选中的页往上、往下挪一页）。右键可以在前面、后面插入空白页，或者从别的
 * 文件插入页面（插在后面）；选中的页可以提取成新文件。
 * 缩略图上标扫描页和只能叠加内容的页（方案 8.6）。右键菜单：旋转（顺、逆时针 90°，180°）、删除页面（Delete 键也行，
 * 不能删掉全部页面）、重新识别文字。
 */
export function PagesPanel() {
  const commands = useShellCommands();
  const host = useEditorHost();
  const doc = useEditorStore(activeDocument);
  const loader = loaderFor(host);
  const baseId = useId();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  const [menu, setMenu] = useState<PageMenu | null>(null);
  const documentId = doc?.snapshot.id;
  const pages = doc?.snapshot.pages ?? [];
  const count = pages.length;
  const currentPage = doc?.currentPage ?? 0;
  const selection = useMemo(() => new Set(doc ? selectedPages(doc) : []), [doc]);
  const scanPages = useMemo(() => new Set(doc?.ocrAuto?.scanPages ?? []), [doc?.ocrAuto]);
  const editable = Boolean(documentId && host?.documentEditor(documentId));
  const canRecognize = editable && Boolean(host?.recognizePage);
  const canRotate = editable && Boolean(host?.rotatePages);
  const canDelete = editable && Boolean(host?.deletePages);
  const canMove = editable && Boolean(host?.movePages);
  const canInsert = editable && Boolean(host?.insertBlankPage);
  const canInsertFile = editable && Boolean(host?.insertPagesFromFile);
  // 提取不是修改，只能叠加内容的页也能提取
  const canExtract = editable && Boolean(host?.extractPages);
  /** 拖着的几页（页序号，从小到大）；没在拖时为 null */
  const [dragging, setDragging] = useState<readonly number[] | null>(null);
  /** 放下去的缝：0 是第一页上面，`count` 是最后一页下面 */
  const [drop, setDrop] = useState<number | null>(null);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return undefined;
    setViewport(scroller.clientHeight);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setViewport(scroller.clientHeight));
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [documentId]);

  useEffect(() => {
    setMenu(null);
    anchor.current = null;
  }, [documentId]);

  // 当前页（画布滚动、上下键换的）滚出去了，把它滚进来
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || viewport <= 0) return;
    const top = currentPage * ROW_HEIGHT;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + ROW_HEIGHT > scroller.scrollTop + viewport)
      scroller.scrollTop = top + ROW_HEIGHT - viewport;
  }, [currentPage, documentId, viewport]);

  const goTo = (index: number) => {
    if (!documentId) return;
    editorStore.getState().setCurrentPage(documentId, index);
    commands.controller()?.scrollToPage(index);
  };

  const select = (index: number, extend: boolean, toggle: boolean) => {
    if (!doc || !documentId) return;
    const store = editorStore.getState();
    if (extend) {
      const from = anchor.current ?? doc.currentPage;
      const [low, high] = from < index ? [from, index] : [index, from];
      const range = Array.from({ length: high - low + 1 }, (_, i) => low + i);
      store.setPageSelection(documentId, toggle ? [...selection, ...range] : range);
      return;
    }
    anchor.current = index;
    if (toggle) {
      const next = new Set(selection);
      if (next.has(index) && next.size > 1) next.delete(index);
      else next.add(index);
      store.setPageSelection(documentId, [...next]);
      return;
    }
    store.setPageSelection(documentId, [index]);
    goTo(index);
  };

  const openMenu = (index: number, x: number, y: number) => {
    if (!doc || !documentId) return;
    const chosen = selection.has(index) ? [...selection].sort((a, b) => a - b) : [index];
    if (!selection.has(index)) {
      anchor.current = index;
      editorStore.getState().setPageSelection(documentId, [index]);
    }
    setMenu({ documentId, pages: chosen, x, y });
  };

  const onRowClick = (event: MouseEvent, index: number) => {
    scrollerRef.current?.focus({ preventScroll: true });
    select(index, event.shiftKey, event.ctrlKey || event.metaKey);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!doc || !documentId || count === 0) return;
    const move = (index: number) => {
      event.preventDefault();
      event.stopPropagation();
      const target = Math.max(0, Math.min(count - 1, index));
      if (event.shiftKey) {
        anchor.current ??= doc.currentPage;
        select(target, true, false);
        goTo(target);
      } else {
        select(target, false, false);
      }
    };
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        if (event.altKey) {
          // Alt + 上下键：选中的页往上、往下挪一页
          event.preventDefault();
          event.stopPropagation();
          const chosen = [...selection].sort((a, b) => a - b);
          if (!canMove || chosen.length === 0) break;
          const to = Math.max(0, Math.min(count - chosen.length, chosen[0]! + step));
          if (!isInPlace(chosen, to)) reorder(chosen, to);
          break;
        }
        move(currentPage + step);
        break;
      }
      case 'Home':
        move(0);
        break;
      case 'End':
        move(count - 1);
        break;
      case 'a':
      case 'A':
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault();
          event.stopPropagation();
          editorStore.getState().setPageSelection(
            documentId,
            pages.map((page) => page.index),
          );
        }
        break;
      case 'Delete':
        if (!event.ctrlKey && !event.altKey && !event.metaKey) {
          // 不交给全局快捷键：那是删除选中的对象
          event.preventDefault();
          event.stopPropagation();
          const chosen = [...selection].sort((a, b) => a - b);
          if (!canDelete) break;
          if (chosen.length < count) remove(chosen);
          else editorStore.getState().setStatusMessage(t.pages.cannotDeleteAll);
        }
        break;
      case 'ContextMenu':
      case 'F10':
        if (event.key === 'ContextMenu' || event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          const row = scrollerRef.current?.querySelector<HTMLElement>(
            `[data-page="${currentPage}"]`,
          );
          const rect = row?.getBoundingClientRect();
          openMenu(currentPage, rect?.left ?? 0, rect?.bottom ?? 0);
        }
        break;
      default:
    }
  };

  const rotate = (chosen: readonly number[], angle: number) => {
    setMenu(null);
    if (!documentId || !host?.rotatePages) return;
    void host.rotatePages(documentId, chosen, angle);
  };

  /** 在第 `at` 页插入一页和 `like` 一样大的空白页；插完选中它、翻过去。 */
  const insertBlank = (at: number, like: number) => {
    const size = pages[like];
    if (!documentId || !host?.insertBlankPage || !size) return;
    void host.insertBlankPage(documentId, at, size.width, size.height).then((inserted) => {
      if (!inserted || !editorStore.getState().documents[documentId]) return;
      anchor.current = at;
      editorStore.getState().setPageSelection(documentId, [at]);
      if (editorStore.getState().activeDocumentId === documentId) goTo(at);
    });
  };

  /** 主进程弹对话框选一份 PDF，插在第 `at` 页；插完选中插进来的第一页、翻过去。 */
  const insertFile = (at: number) => {
    if (!documentId || !host?.insertPagesFromFile) return;
    void host.insertPagesFromFile(documentId, at).then((inserted) => {
      if (!inserted || !editorStore.getState().documents[documentId]) return;
      anchor.current = at;
      editorStore.getState().setPageSelection(documentId, [at]);
      if (editorStore.getState().activeDocumentId === documentId) goTo(at);
    });
  };

  /** 把这几页挪到第 `to` 页；挪完选中它们，翻到第一页。 */
  const reorder = (chosen: readonly number[], to: number) => {
    if (!documentId || !host?.movePages) return;
    void host.movePages(documentId, chosen, to).then((moved) => {
      // 挪不成（引擎拒绝）时页面列表没变，选中的页也不动
      if (!moved || !editorStore.getState().documents[documentId]) return;
      anchor.current = to;
      editorStore.getState().setPageSelection(
        documentId,
        chosen.map((_, i) => to + i),
      );
      if (editorStore.getState().activeDocumentId === documentId) goTo(to);
    });
  };

  const finishDrag = () => {
    setDragging(null);
    setDrop(null);
  };

  /** 拖放的那几个事件。拖的是选中的页：带上全部选中的；拖的是没选中的：只拖它，并选中它。 */
  const rowDragProps = (index: number, selected: boolean): HTMLAttributes<HTMLDivElement> => {
    if (!canMove || !documentId) return {};
    const gapAt = (event: DragEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2 ? index : index + 1;
    };
    return {
      draggable: true,
      onDragStart: (event) => {
        const chosen = selected ? [...selection].sort((a, b) => a - b) : [index];
        if (!selected) {
          anchor.current = index;
          editorStore.getState().setPageSelection(documentId, [index]);
        }
        event.dataTransfer?.setData(PAGE_DRAG_TYPE, chosen.join(' '));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        setDragging(chosen);
      },
      onDragEnd: finishDrag,
      onDragOver: (event) => {
        if (!dragging) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        const gap = gapAt(event);
        if (gap !== drop) setDrop(gap);
      },
      onDrop: (event) => {
        if (!dragging) return;
        event.preventDefault();
        const chosen = dragging;
        const gap = gapAt(event);
        finishDrag();
        const to = gap - chosen.filter((page) => page < gap).length;
        if (!isInPlace(chosen, to)) reorder(chosen, to);
      },
    };
  };

  /** 删掉这几页；删完选中并翻到顶上第一页位置的那一页（删的是最后几页时是新的最后一页）。 */
  const remove = (chosen: readonly number[]) => {
    setMenu(null);
    if (!documentId || !host?.deletePages || chosen.length === 0) return;
    const first = Math.min(...chosen);
    void host.deletePages(documentId, chosen).then(() => {
      const left = editorStore.getState().documents[documentId]?.snapshot.pages.length ?? 0;
      if (left === count) return;
      const target = Math.min(first, left - 1);
      anchor.current = target;
      editorStore.getState().setPageSelection(documentId, [target]);
      editorStore.getState().setCurrentPage(documentId, target);
      if (editorStore.getState().activeDocumentId === documentId) {
        commands.controller()?.scrollToPage(target);
      }
    });
  };

  const recognize = (chosen: readonly number[]) => {
    setMenu(null);
    if (!documentId || !host?.recognizePage) return;
    const language = editorStore.getState().ocrLanguage;
    for (const page of chosen) void host.recognizePage(documentId, page, language);
  };

  const visibleRows = viewport > 0 ? Math.ceil(viewport / ROW_HEIGHT) : FALLBACK_ROWS;
  const firstRow = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const lastRow = Math.min(count, Math.floor(scrollTop / ROW_HEIGHT) + visibleRows + OVERSCAN);
  const rowId = (index: number) => `${baseId}-page-${index}`;
  const shownMenu = menu && menu.documentId === documentId ? menu : null;

  return (
    <PanelFrame
      className="mg-pages-panel"
      toolbar={
        <>
          <span className="mg-panel-count">
            {count}
            {t.panels.pages}
          </span>
          {selection.size > 1 ? (
            <span className="mg-panel-count">
              {format(t.pages.selected, { n: selection.size })}
            </span>
          ) : null}
          <PanelMenuButton />
        </>
      }
    >
      {doc ? (
        <div
          ref={scrollerRef}
          className="mg-pages"
          role="listbox"
          aria-label={t.panels.pages}
          aria-multiselectable
          aria-activedescendant={count > 0 ? rowId(currentPage) : undefined}
          tabIndex={0}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
          onKeyDown={onKeyDown}
        >
          <div className="mg-pages-track" style={{ height: count * ROW_HEIGHT }}>
            {pages.slice(firstRow, lastRow).map((page) => (
              <PageRow
                key={page.index}
                id={rowId(page.index)}
                documentId={doc.snapshot.id}
                page={page}
                loader={loader}
                current={page.index === currentPage}
                selected={selection.has(page.index)}
                scan={scanPages.has(page.index)}
                recognizing={doc.ocr?.[page.index]?.status === 'running'}
                drop={
                  drop === page.index
                    ? 'above'
                    : drop === count && page.index === count - 1
                      ? 'below'
                      : null
                }
                dragProps={rowDragProps(page.index, selection.has(page.index))}
                onClick={(event) => onRowClick(event, page.index)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  scrollerRef.current?.focus({ preventScroll: true });
                  openMenu(page.index, event.clientX, event.clientY);
                }}
              />
            ))}
          </div>
        </div>
      ) : (
        <p className="mg-empty">{t.documents.none}</p>
      )}
      {shownMenu ? (
        <ContextMenu
          x={shownMenu.x}
          y={shownMenu.y}
          label={format(t.pages.menu, { n: shownMenu.pages.length })}
          opener={scrollerRef.current}
          className="mg-page-context-menu"
          onClose={() => setMenu(null)}
        >
          <ContextMenuItem
            icon="rotateRight"
            label={t.pages.rotateRight}
            disabled={!canRotate}
            onSelect={() => rotate(shownMenu.pages, 90)}
          />
          <ContextMenuItem
            icon="rotateLeft"
            label={t.pages.rotateLeft}
            disabled={!canRotate}
            onSelect={() => rotate(shownMenu.pages, -90)}
          />
          <ContextMenuItem
            label={t.pages.rotateHalf}
            disabled={!canRotate}
            onSelect={() => rotate(shownMenu.pages, 180)}
          />
          <div className="mg-menu-sep" role="separator" />
          <ContextMenuItem
            label={t.pages.insertBefore}
            disabled={!canInsert}
            onSelect={() => insertBlank(shownMenu.pages[0]!, shownMenu.pages[0]!)}
          />
          <ContextMenuItem
            label={t.pages.insertAfter}
            disabled={!canInsert}
            onSelect={() => {
              const last = shownMenu.pages.at(-1)!;
              insertBlank(last + 1, last);
            }}
          />
          <ContextMenuItem
            label={t.pages.insertFile}
            disabled={!canInsertFile}
            onSelect={() => insertFile(shownMenu.pages.at(-1)! + 1)}
          />
          <ContextMenuItem
            icon="trash"
            label={
              shownMenu.pages.length > 1
                ? format(t.pages.deletePages, { n: shownMenu.pages.length })
                : t.pages.deletePage
            }
            disabled={!canDelete || shownMenu.pages.length >= count}
            onSelect={() => remove(shownMenu.pages)}
          />
          <div className="mg-menu-sep" role="separator" />
          <ContextMenuItem
            label={
              shownMenu.pages.length > 1
                ? format(t.pages.extractPages, { n: shownMenu.pages.length })
                : t.pages.extractPage
            }
            disabled={!canExtract}
            onSelect={() => void host?.extractPages?.(shownMenu.documentId, shownMenu.pages)}
          />
          <ContextMenuItem
            icon="scan"
            label={
              shownMenu.pages.length > 1
                ? format(t.pages.recognizeSome, { n: shownMenu.pages.length })
                : t.pages.recognize
            }
            disabled={!canRecognize}
            onSelect={() => recognize(shownMenu.pages)}
          />
        </ContextMenu>
      ) : null}
    </PanelFrame>
  );
}

function PageRow({
  id,
  documentId,
  page,
  loader,
  current,
  selected,
  scan,
  recognizing,
  drop,
  dragProps,
  onClick,
  onContextMenu,
}: {
  readonly id: string;
  readonly documentId: string;
  readonly page: PageSnapshot;
  readonly loader: ThumbnailLoader | null;
  readonly current: boolean;
  readonly selected: boolean;
  readonly scan: boolean;
  readonly recognizing: boolean;
  /** 拖页时放在这一行的上面（下面）：画一条线 */
  readonly drop: 'above' | 'below' | null;
  readonly dragProps: HTMLAttributes<HTMLDivElement>;
  readonly onClick: (event: MouseEvent) => void;
  readonly onContextMenu: (event: MouseEvent) => void;
}) {
  const label = format(t.pages.row, { n: page.index + 1 });
  const fits = page.width > 0 && page.height > 0;
  const scale = fits ? Math.min(THUMB_WIDTH / page.width, THUMB_HEIGHT / page.height) : 1;
  const frame = fits
    ? { width: Math.max(4, page.width * scale), height: Math.max(4, page.height * scale) }
    : { width: THUMB_WIDTH, height: THUMB_HEIGHT };
  const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
  const key: ThumbnailKey = {
    documentId,
    page: page.index,
    revision: page.revision ?? 0,
    width: Math.round(frame.width * ratio),
    height: Math.round(frame.height * ratio),
  };
  const { documentId: keyDoc, page: keyPage, revision, width, height } = key;
  const url = useSyncExternalStore(loader?.subscribe ?? noSubscribe, () => loader?.get(key));
  useEffect(() => {
    if (!loader) return undefined;
    return loader.want({ documentId: keyDoc, page: keyPage, revision, width, height });
  }, [loader, keyDoc, keyPage, revision, width, height]);

  const flags: string[] = [];
  if (scan) flags.push(recognizing ? t.pages.scanRecognizing : t.pages.scan);
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      aria-current={current ? 'page' : undefined}
      aria-label={[label, ...flags].join('，')}
      data-page={page.index}
      className={`mg-page-row${selected ? ' mg-on' : ''}${current ? ' mg-current' : ''}${
        drop ? ` mg-drop-${drop}` : ''
      }`}
      style={{ top: page.index * ROW_HEIGHT, height: ROW_HEIGHT }}
      {...dragProps}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <span className="mg-page-thumb-box">
        <span className="mg-page-thumb" style={frame}>
          {url ? <img src={url} alt="" draggable={false} /> : null}
        </span>
      </span>
      <span className="mg-page-caption">
        <span className="mg-page-label">{page.index + 1}</span>
        {scan ? (
          <span
            className={`mg-page-flag${recognizing ? ' mg-busy' : ''}`}
            role="img"
            aria-label={flags[0]}
            title={flags[0]}
          >
            <Icon name="scan" size={11} />
          </span>
        ) : null}
        {page.overlayOnly ? (
          // 保真校验角标，悬停说明原因（方案 8.6）
          <span
            className="mg-page-flag"
            role="img"
            aria-label={t.overlayOnly.badge}
            title={[t.overlayOnly.badge, overlayOnlyDetail([page])].filter(Boolean).join('\n')}
          >
            <Icon name="lock" size={11} />
          </span>
        ) : null}
        <span className="mg-page-size">
          {format(t.pages.size, {
            w: ptToMm(page.width).toFixed(0),
            h: ptToMm(page.height).toFixed(0),
          })}
        </span>
      </span>
    </div>
  );
}

/** 页面面板里拖页时 `dataTransfer` 里的类型。 */
const PAGE_DRAG_TYPE = 'application/x-magpdf-pages';

/** 这几页挪到第 `to` 页跟没挪一样：本来就挨着、从第 `to` 页开始。 */
function isInPlace(chosen: readonly number[], to: number): boolean {
  return chosen.every((page, i) => page === to + i);
}

function noSubscribe(): () => void {
  return () => undefined;
}
