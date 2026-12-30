import { Icon } from '@magpdf/ui';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, HTMLAttributes, KeyboardEvent, MouseEvent } from 'react';
import { ptToMm } from '../../geometry';
import { format, t } from '../../i18n';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import type { PageSnapshot } from '../../document/types';
import { documentRestriction } from '../../store/pageAccess';
import { deskewBlocked } from '../../store/tilt';
import { deletePagesBlocked, unsupportedUnless } from '../../store/unavailable';
import { commandTitle } from '../commandHint';
import { overlayOnlyDetail } from '../DocumentBanner';
import { useEditorHost } from '../editorHost';
import {
  deletePages,
  deskewPages,
  extractPages,
  insertBlankPage,
  insertPagesFromFile,
  movePages,
  pageAbilities,
  recognizePages,
  resetCropBox,
  rotatePages,
  selectedPages,
} from '../pageActions';
import type { PageTarget } from '../pageActions';
import { useShellCommands } from '../shellContext';
import { useMetrics } from '../useMetrics';
import { ContextMenu, ContextMenuItem } from './ContextMenu';
import { PanelFrame, PanelMenuButton } from './PanelFrame';
import { loaderFor, thumbnailFrame, useThumbnail } from './thumbnails';
import type { ThumbnailLoader } from './thumbnails';

/**
 * 一行的高度是缩略图框加页号那一行：这个数加上现在这一档字号的行高，标准字号下是 168。行高固定，虚拟列表按它算
 * 哪些行在眼前。
 */
const THUMB_PART = 144;
/** 眼前之外上下各多画几行，滚动时不露白 */
const OVERSCAN = 3;
/** 量不出高度（测试环境）时画多少行 */
const FALLBACK_ROWS = 20;

interface PageMenu {
  readonly documentId: string;
  readonly pages: readonly number[];
  readonly x: number;
  readonly y: number;
  /** 从面板标题上的“面板菜单”按钮点开的；没有就是缩略图上右键（或键盘） */
  readonly button?: HTMLButtonElement;
}

/**
 * 页面面板（《交互设计》5.4）：每页一张缩略图，虚拟列表只画眼前的几行。点一页翻到那一页；
 * Ctrl 点加选、减选，Shift 点选一段；上下键换页，Shift 加上下键选一段，Ctrl+A 全选。
 * 拖动缩略图调整页面的先后（Alt 加上下键把选中的页往上、往下挪一页）。右键可以在前面、后面插入空白页，或者从别的
 * 文件插入页面（插在后面）；选中的页可以提取成新文件。
 * 缩略图上标扫描页和只能叠加内容的页（方案 8.6）。右键菜单：旋转（顺、逆时针 90°，180°）、取消裁剪、纠偏、删除页面
 * （Delete 键也行，不能删掉全部页面）、重新识别文字。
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
  const rowHeight = THUMB_PART + useMetrics().rowHeight;
  /** 现在列表按多高一行画的；换字号时下面那一段更新它 */
  const drawnRowHeight = useRef(rowHeight);
  const [viewport, setViewport] = useState(0);
  const [menu, setMenu] = useState<PageMenu | null>(null);
  const documentId = doc?.snapshot.id;
  const pages = doc?.snapshot.pages ?? [];
  const count = pages.length;
  const currentPage = doc?.currentPage ?? 0;
  /** 上一回“当前页滚进来”时的当前页、文档和可见高度 */
  const followed = useRef({ currentPage, documentId, height: 0 });
  const selection = useMemo(() => new Set(doc ? selectedPages(doc) : []), [doc]);
  const scanPages = useMemo(() => new Set(doc?.ocrAuto?.scanPages ?? []), [doc?.ocrAuto]);
  const can = pageAbilities(host, documentId);
  // 作者不许调整页面时：插入、旋转、取消裁剪灰着、悬停写原因，页拖不动；删除、提取、拆分照常点（弹权限密码框）
  const assembleBlocked = documentRestriction(doc, 'assemble');
  const pageTarget: PageTarget | null = documentId
    ? { host, documentId, scrollToPage: (index) => commands.controller()?.scrollToPage(index) }
    : null;
  /** 拖着的几页（页序号，从小到大）；没在拖时为 null */
  const [dragging, setDragging] = useState<readonly number[] | null>(null);
  /** 放下去的缝：0 是第一页上面，`count` 是最后一页下面 */
  const [drop, setDrop] = useState<number | null>(null);

  // 换字号（偏好设置里试看的也算）：行高变了，按原来最上面那一项换算滚动位置
  useLayoutEffect(() => {
    const before = drawnRowHeight.current;
    if (before === rowHeight) return;
    drawnRowHeight.current = rowHeight;
    const scroller = scrollerRef.current;
    if (!scroller || scroller.clientHeight === 0) return;
    scroller.scrollTop = (scrollTop / before) * rowHeight;
    setScrollTop(scroller.scrollTop);
  }, [rowHeight, scrollTop]);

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

  // 当前页（画布滚动、上下键换的）滚出去了，把它滚进来，面板刚露出来时也一样。只是高度变了（调窗口、换字号）时，
  // 原来整行看得见的才接着让它看得见：在看别的页时不拽回去
  useEffect(() => {
    const last = followed.current;
    followed.current = { currentPage, documentId, height: viewport };
    const scroller = scrollerRef.current;
    if (!scroller || viewport <= 0) return;
    const row = drawnRowHeight.current;
    const top = currentPage * row;
    const onlyResized =
      last.height > 0 && last.currentPage === currentPage && last.documentId === documentId;
    const inView =
      top >= scroller.scrollTop - 1 && top + row <= scroller.scrollTop + last.height + 1;
    if (onlyResized && !inView) return;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + row > scroller.scrollTop + viewport) scroller.scrollTop = top + row - viewport;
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

  /** 面板标题上的菜单：和缩略图右键菜单同一套，对选中的页（没选过就是当前页）；开着时再点收起来。 */
  const toggleMenu = (button: HTMLButtonElement) => {
    if (menu?.button) {
      setMenu(null);
      return;
    }
    if (!documentId) return;
    const rect = button.getBoundingClientRect();
    const chosen = [...selection].sort((a, b) => a - b);
    setMenu({ documentId, pages: chosen, x: rect.left, y: rect.bottom, button });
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
          if (!can.move || chosen.length === 0) break;
          if (assembleBlocked !== null) {
            editorStore.getState().setStatusMessage(assembleBlocked, 'warning');
            break;
          }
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
          if (can.delete) remove([...selection].sort((a, b) => a - b));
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

  /** 做完一条页面命令：选中的页变了的话，Shift 点选从新选中的第一页算起。 */
  const settle = (done: Promise<boolean>) => {
    setMenu(null);
    void done.then((changed) => {
      if (!changed || !documentId) return;
      anchor.current = editorStore.getState().documents[documentId]?.pageSelection?.[0] ?? null;
    });
  };

  const rotate = (chosen: readonly number[], angle: number) => {
    setMenu(null);
    if (pageTarget) rotatePages(pageTarget, chosen, angle);
  };

  const insertBlank = (at: number, like: number) => {
    if (pageTarget) settle(insertBlankPage(pageTarget, at, like));
  };

  const insertFile = (at: number) => {
    if (pageTarget) settle(insertPagesFromFile(pageTarget, at));
  };

  const reorder = (chosen: readonly number[], to: number) => {
    if (pageTarget) settle(movePages(pageTarget, chosen, to));
  };

  const finishDrag = () => {
    setDragging(null);
    setDrop(null);
  };

  /** 拖放的那几个事件。拖的是选中的页：带上全部选中的；拖的是没选中的：只拖它，并选中它。 */
  const rowDragProps = (index: number, selected: boolean): HTMLAttributes<HTMLDivElement> => {
    if (!can.move || !documentId || assembleBlocked !== null) return {};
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

  const remove = (chosen: readonly number[]) => {
    if (pageTarget) settle(deletePages(pageTarget, chosen));
  };

  const recognize = (chosen: readonly number[]) => {
    setMenu(null);
    if (pageTarget) recognizePages(pageTarget, chosen);
  };

  const deskew = (chosen: readonly number[]) => {
    setMenu(null);
    if (pageTarget) deskewPages(pageTarget, chosen);
  };

  const visibleRows = viewport > 0 ? Math.ceil(viewport / rowHeight) : FALLBACK_ROWS;
  const firstRow = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN);
  const lastRow = Math.min(count, Math.floor(scrollTop / rowHeight) + visibleRows + OVERSCAN);
  const rowId = (index: number) => `${baseId}-page-${index}`;
  const shownMenu = menu && menu.documentId === documentId ? menu : null;
  // 右键菜单里各项灰着的原因，null 是能做
  const rotateReason = assembleBlocked ?? unsupportedUnless(can.rotate);
  const resetCropReason = assembleBlocked ?? unsupportedUnless(can.resetCrop);
  const insertBlankReason = assembleBlocked ?? unsupportedUnless(can.insertBlank);
  const insertFileReason = assembleBlocked ?? unsupportedUnless(can.insertFile);
  const deskewReason = shownMenu
    ? (deskewBlocked(doc, shownMenu.pages) ?? unsupportedUnless(can.deskew))
    : null;
  const deleteReason = shownMenu
    ? deletePagesBlocked(can.delete, shownMenu.pages.length, count)
    : null;
  const extractReason = unsupportedUnless(can.extract);
  const splitReason = unsupportedUnless(can.split);
  const imposeReason = unsupportedUnless(can.impose);
  const recognizeReason = unsupportedUnless(can.recognize);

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
          <PanelMenuButton
            open={Boolean(shownMenu?.button)}
            blocked={doc ? null : t.unavailable.noDocument}
            onClick={(event) => toggleMenu(event.currentTarget)}
          />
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
          <div className="mg-pages-track" style={{ height: count * rowHeight }}>
            {pages.slice(firstRow, lastRow).map((page) => (
              <PageRow
                key={page.index}
                rowHeight={rowHeight}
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
                title={assembleBlocked ?? undefined}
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
          opener={shownMenu.button ?? scrollerRef.current}
          toggle={shownMenu.button ?? null}
          className="mg-page-context-menu"
          onClose={() => setMenu(null)}
        >
          <ContextMenuItem
            icon="rotateRight"
            label={t.pages.rotateRight}
            disabled={rotateReason !== null}
            title={commandTitle('page.rotateRight', rotateReason)}
            onSelect={() => rotate(shownMenu.pages, 90)}
          />
          <ContextMenuItem
            icon="rotateLeft"
            label={t.pages.rotateLeft}
            disabled={rotateReason !== null}
            title={commandTitle('page.rotateLeft', rotateReason)}
            onSelect={() => rotate(shownMenu.pages, -90)}
          />
          <ContextMenuItem
            label={t.pages.rotateHalf}
            disabled={rotateReason !== null}
            title={commandTitle('page.rotateHalf', rotateReason)}
            onSelect={() => rotate(shownMenu.pages, 180)}
          />
          <ContextMenuItem
            label={
              shownMenu.pages.length > 1
                ? format(t.pages.resetCropSome, { n: shownMenu.pages.length })
                : t.pages.resetCrop
            }
            disabled={resetCropReason !== null}
            title={commandTitle('page.resetCrop', resetCropReason)}
            onSelect={() => {
              setMenu(null);
              if (pageTarget) void resetCropBox(pageTarget, shownMenu.pages);
            }}
          />
          <ContextMenuItem
            label={
              shownMenu.pages.length > 1
                ? format(t.pages.deskewSome, { n: shownMenu.pages.length })
                : t.pages.deskew
            }
            disabled={deskewReason !== null}
            title={commandTitle('page.deskew', deskewReason)}
            onSelect={() => deskew(shownMenu.pages)}
          />
          <div className="mg-menu-sep" role="separator" />
          <ContextMenuItem
            label={t.pages.insertBefore}
            disabled={insertBlankReason !== null}
            title={commandTitle('page.insertBlank', insertBlankReason)}
            onSelect={() => insertBlank(shownMenu.pages[0]!, shownMenu.pages[0]!)}
          />
          <ContextMenuItem
            label={t.pages.insertAfter}
            disabled={insertBlankReason !== null}
            title={commandTitle('page.insertBlank', insertBlankReason)}
            onSelect={() => {
              const last = shownMenu.pages.at(-1)!;
              insertBlank(last + 1, last);
            }}
          />
          <ContextMenuItem
            label={t.pages.insertFile}
            disabled={insertFileReason !== null}
            title={commandTitle('page.insertFile', insertFileReason)}
            onSelect={() => insertFile(shownMenu.pages.at(-1)! + 1)}
          />
          <ContextMenuItem
            icon="trash"
            label={
              shownMenu.pages.length > 1
                ? format(t.pages.deletePages, { n: shownMenu.pages.length })
                : t.pages.deletePage
            }
            disabled={deleteReason !== null}
            title={commandTitle('page.delete', deleteReason)}
            onSelect={() => remove(shownMenu.pages)}
          />
          <div className="mg-menu-sep" role="separator" />
          <ContextMenuItem
            label={
              shownMenu.pages.length > 1
                ? format(t.pages.extractPages, { n: shownMenu.pages.length })
                : t.pages.extractPage
            }
            disabled={extractReason !== null}
            title={commandTitle('page.extract', extractReason)}
            onSelect={() => {
              setMenu(null);
              if (pageTarget) void extractPages(pageTarget, shownMenu.pages);
            }}
          />
          {host?.split ? (
            <ContextMenuItem
              label={
                shownMenu.pages.length > 1
                  ? format(t.pages.splitSome, { n: shownMenu.pages.length })
                  : t.pages.split
              }
              disabled={splitReason !== null}
              title={commandTitle('page.split', splitReason)}
              onSelect={() => {
                // 右键时选中的就是这几页，命令按选中的页打开对话框
                setMenu(null);
                commands.run('page.split');
              }}
            />
          ) : null}
          {host?.impose ? (
            <ContextMenuItem
              label={
                shownMenu.pages.length > 1
                  ? format(t.pages.imposeSome, { n: shownMenu.pages.length })
                  : t.pages.impose
              }
              disabled={imposeReason !== null}
              title={commandTitle('page.impose', imposeReason)}
              onSelect={() => {
                // 右键时选中的就是这几页：选了不止一页时对话框默认拼这几页
                setMenu(null);
                commands.run('page.impose');
              }}
            />
          ) : null}
          <ContextMenuItem
            icon="scan"
            label={
              shownMenu.pages.length > 1
                ? format(t.pages.recognizeSome, { n: shownMenu.pages.length })
                : t.pages.recognize
            }
            disabled={recognizeReason !== null}
            title={commandTitle('text.recognizePage', recognizeReason)}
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
  rowHeight,
  loader,
  current,
  selected,
  scan,
  recognizing,
  drop,
  dragProps,
  title,
  onClick,
  onContextMenu,
}: {
  readonly id: string;
  readonly documentId: string;
  readonly page: PageSnapshot;
  readonly rowHeight: number;
  readonly loader: ThumbnailLoader | null;
  readonly current: boolean;
  readonly selected: boolean;
  readonly scan: boolean;
  readonly recognizing: boolean;
  /** 拖页时放在这一行的上面（下面）：画一条线 */
  readonly drop: 'above' | 'below' | null;
  readonly dragProps: HTMLAttributes<HTMLDivElement>;
  /** 悬停时说的话：作者不许调整页面时的原因 */
  readonly title: string | undefined;
  readonly onClick: (event: MouseEvent) => void;
  readonly onContextMenu: (event: MouseEvent) => void;
}) {
  const label = format(t.pages.row, { n: page.index + 1 });
  const frame = thumbnailFrame(page);
  const url = useThumbnail(loader, documentId, page);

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
      style={{ top: page.index * rowHeight, height: rowHeight }}
      title={title}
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
          // 保真校验角标，悬停说明原因（方案 8.6）。连添加都不行的页写“只能查看”和引擎的原因
          <span
            className="mg-page-flag"
            role="img"
            aria-label={
              page.overlayOnly.readOnly ? t.overlayOnly.readOnlyBadge : t.overlayOnly.badge
            }
            title={
              page.overlayOnly.readOnly
                ? `${t.overlayOnly.readOnlyBadge}\n${page.overlayOnly.reason}`
                : [t.overlayOnly.badge, overlayOnlyDetail([page])].filter(Boolean).join('\n')
            }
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
