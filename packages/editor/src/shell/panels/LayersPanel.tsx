import { Icon, IconButton } from '@magpdf/ui';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent, MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { format, t } from '../../i18n';
import { activeDocument, editorStore, useEditorStore } from '../../store/editorStore';
import type { PageObject } from '../../document/types';
import { useEditorHost } from '../editorHost';
import { objectTypeIcons } from './objectTypeIcons';
import { PanelFrame, PanelSearch } from './PanelFrame';

/** 拖动图层时 dataTransfer 里的类型：只认自己拖出来的，别的东西拖进来不理。 */
const LAYER_DRAG_TYPE = 'application/x-magpdf-layers';

/** 拖到哪一行的上面（下面）。 */
interface DropTarget {
  readonly id: string;
  readonly above: boolean;
}

interface LayerMenu {
  readonly documentId: string;
  readonly objectId: string;
  readonly x: number;
  readonly y: number;
  readonly opener: HTMLButtonElement | null;
}

/**
 * 图层面板：按页列出对象（顶层在上），点选与画布选区同步。按名字或种类筛选；拖动一行（或选中的几行）
 * 放到别的行的上面或下面，调整层级。只能叠加内容的页、筛选的时候不能拖。每一行前面是“显示”“锁定”
 * 两个开关，只在本次会话有效（方案 4.3）：隐藏的不画、锁定的照画，两种都点不中、不能拖。
 */
export function LayersPanel() {
  const doc = useEditorStore(activeDocument);
  const setSelection = useEditorStore((s) => s.setSelection);
  const setHidden = useEditorStore((s) => s.setHidden);
  const setLocked = useEditorStore((s) => s.setLocked);
  const host = useEditorHost();
  const [filter, setFilter] = useState('');
  const [dragging, setDragging] = useState<readonly string[] | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [menu, setMenu] = useState<LayerMenu | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const documentId = doc?.snapshot.id;
  const page = doc?.snapshot.pages[doc.currentPage];
  const query = filter.trim().toLowerCase();
  const visibleObjects =
    page?.objects
      .filter(
        (object) =>
          !query ||
          object.name.toLowerCase().includes(query) ||
          t.objectTypes[object.type].includes(query),
      )
      .reverse() ?? [];
  const draggable = Boolean(page && !page.overlayOnly && !query);
  const selection = new Set(doc?.selection ?? []);
  const hidden = new Set(doc?.hidden ?? []);
  const locked = new Set(doc?.locked ?? []);
  const isLocked = (object: PageObject) => Boolean(object.locked) || locked.has(object.id);
  const canDeleteObject = (object: PageObject) =>
    !hidden.has(object.id) && !isLocked(object) && (!page?.overlayOnly || object.added);
  const selectedRows = visibleObjects.filter((object) => selection.has(object.id));
  const canDeleteSelection = selectedRows.length > 0 && selectedRows.every(canDeleteObject);
  const menuObject =
    menu && menu.documentId === documentId
      ? page?.objects.find((object) => object.id === menu.objectId)
      : undefined;
  const shownMenu = menuObject ? menu : null;
  const canDelete = menuObject && canDeleteObject(menuObject);

  useEffect(() => {
    setMenu(null);
  }, [documentId, page?.index]);

  useLayoutEffect(() => {
    const popup = menuRef.current;
    if (!shownMenu || !popup) return;
    const { width, height } = popup.getBoundingClientRect();
    popup.style.left = Math.max(0, Math.min(shownMenu.x, window.innerWidth - width)) + 'px';
    popup.style.top = Math.max(0, Math.min(shownMenu.y, window.innerHeight - height)) + 'px';
    const firstItem = popup.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? popup;
    firstItem.focus({ preventScroll: true });
  }, [shownMenu]);

  useEffect(() => {
    if (!shownMenu) return;
    const close = () => setMenu(null);
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      close();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [shownMenu]);

  const openLayerMenu = (event: MouseEvent<HTMLLIElement>, object: PageObject) => {
    if (!documentId) return;
    event.preventDefault();
    const opener = event.currentTarget.querySelector<HTMLButtonElement>('button.mg-layer');
    if (opener) setSelection(documentId, [object.id]);
    const row = event.currentTarget.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    setMenu({
      documentId,
      objectId: object.id,
      x: keyboard ? row.left : event.clientX,
      y: keyboard ? row.bottom : event.clientY,
      opener,
    });
  };

  const deleteLayers = (ids: readonly string[]) => {
    setMenu(null);
    if (!documentId) return;
    const editor = host?.documentEditor(documentId);
    if (editor) editor.deleteObjects(ids);
    else editorStore.getState().deleteObjects(documentId, ids);
  };

  const finishDrag = () => {
    setDragging(null);
    setDrop(null);
  };

  /** 拖的这几个对象放到 `target` 那一行的上面或下面。 */
  const dropOn = (target: DropTarget) => {
    if (!doc || !page || !dragging || dragging.includes(target.id)) return;
    const moving = new Set(dragging);
    // 没被拖的对象从下往上数，target 在第几个；放在它上面就是它后面那个位置
    const others = page.objects.filter((object) => !moving.has(object.id));
    const at = others.findIndex((object) => object.id === target.id);
    if (at < 0) return;
    const index = target.above ? at + 1 : at;
    const editor = host?.documentEditor(doc.snapshot.id);
    if (editor) editor.reorder(dragging, { index });
    else editorStore.getState().reorderObjects(doc.snapshot.id, dragging, { index });
  };

  const rowDragProps = (object: PageObject, selected: boolean) =>
    draggable && doc && page
      ? {
          draggable: true,
          onDragStart: (event: DragEvent) => {
            // 拖的是选中的那一行：带上这一页上所有选中的；拖的是没选中的：只拖它，并选中它
            const onPage = new Set(page.objects.map((o) => o.id));
            const ids = selected ? doc.selection.filter((id) => onPage.has(id)) : [object.id];
            if (!selected) setSelection(doc.snapshot.id, ids);
            event.dataTransfer?.setData(LAYER_DRAG_TYPE, ids.join(' '));
            if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
            setDragging(ids);
          },
          onDragEnd: finishDrag,
        }
      : {};

  const rowDropProps = (object: PageObject) =>
    dragging
      ? {
          onDragOver: (event: DragEvent<HTMLLIElement>) => {
            if (dragging.includes(object.id)) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            const rect = event.currentTarget.getBoundingClientRect();
            const above = event.clientY < rect.top + rect.height / 2;
            if (drop?.id !== object.id || drop.above !== above) setDrop({ id: object.id, above });
          },
          onDrop: (event: DragEvent<HTMLLIElement>) => {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            dropOn({ id: object.id, above: event.clientY < rect.top + rect.height / 2 });
            finishDrag();
          },
        }
      : {};

  return (
    <PanelFrame
      className="mg-layers-panel"
      toolbar={
        <>
          <PanelSearch
            placeholder={t.layers.filterPlaceholder}
            value={filter}
            onChange={setFilter}
          />
          <IconButton
            icon="trash"
            label={t.layers.deleteSelection}
            small
            disabled={!canDeleteSelection}
            onClick={() => {
              if (canDeleteSelection) deleteLayers(selectedRows.map(({ id }) => id));
            }}
          />
        </>
      }
    >
      {doc && page ? (
        <>
          <div className="mg-layer-page">
            <span>{format(t.layers.pageRow, { n: page.index + 1 })}</span>
            <span className="mg-layer-count">
              {format(t.layers.objectCount, { n: visibleObjects.length })}
            </span>
          </div>
          <ul className="mg-layers">
            {visibleObjects.map((object) => {
              const selected = selection.has(object.id);
              const marker =
                drop?.id === object.id ? (drop.above ? 'mg-drop-above' : 'mg-drop-below') : '';
              const isHidden = hidden.has(object.id);
              const objectLocked = isLocked(object);
              const toggles = (
                <>
                  <button
                    type="button"
                    className={`mg-layer-toggle${isHidden ? ' mg-off' : ''}`}
                    aria-pressed={!isHidden}
                    aria-label={`${isHidden ? t.layers.show : t.layers.hide} ${object.name}`}
                    title={`${isHidden ? t.layers.show : t.layers.hide}（${t.layers.sessionOnly}）`}
                    onClick={() => setHidden(doc.snapshot.id, [object.id], !isHidden)}
                  >
                    <Icon name={isHidden ? 'eyeOff' : 'eye'} size={13} />
                  </button>
                  <button
                    type="button"
                    className={`mg-layer-toggle${objectLocked ? ' mg-locked' : ' mg-off'}`}
                    aria-pressed={objectLocked}
                    aria-label={`${objectLocked ? t.layers.unlock : t.layers.lockLayer} ${object.name}`}
                    title={`${objectLocked ? t.layers.unlock : t.layers.lockLayer}（${t.layers.sessionOnly}）`}
                    // 文件里本来就锁着的（模拟文档的数据）这里解不开
                    disabled={Boolean(object.locked)}
                    onClick={() => setLocked(doc.snapshot.id, [object.id], !objectLocked)}
                  >
                    <Icon name={objectLocked ? 'lock' : 'unlock'} size={13} />
                  </button>
                </>
              );
              return (
                <li
                  key={object.id}
                  className={`mg-layer-row${selected ? ' mg-on' : ''}${marker ? ` ${marker}` : ''}`}
                  onContextMenu={(event) => openLayerMenu(event, object)}
                  {...rowDropProps(object)}
                >
                  {toggles}
                  {objectLocked || isHidden ? (
                    <span
                      className={`mg-layer ${isHidden ? 'mg-layer-hidden' : 'mg-layer-locked'}`}
                      title={isHidden ? t.layers.hidden : t.layers.locked}
                    >
                      <Icon
                        name={objectTypeIcons[object.type]}
                        size={15}
                        className="mg-layer-type"
                      />
                      <span className="mg-layer-name" title={object.name}>
                        {object.name}
                      </span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={`mg-layer${selected ? ' mg-on' : ''}`}
                      aria-pressed={selected}
                      {...rowDragProps(object, selected)}
                      onClick={(event) => {
                        const next = event.shiftKey
                          ? selected
                            ? doc.selection.filter((id) => id !== object.id)
                            : [...doc.selection, object.id]
                          : [object.id];
                        setSelection(doc.snapshot.id, next);
                      }}
                    >
                      <Icon
                        name={objectTypeIcons[object.type]}
                        size={15}
                        className="mg-layer-type"
                      />
                      <span className="mg-layer-name" title={object.name}>
                        {object.name}
                      </span>
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {query && visibleObjects.length === 0 ? (
            <p className="mg-empty">{t.layers.noMatch}</p>
          ) : null}
        </>
      ) : (
        <p className="mg-empty">{t.documents.none}</p>
      )}
      {shownMenu && menuObject
        ? createPortal(
            <div
              ref={menuRef}
              className="mg-menu-popup mg-layer-context-menu"
              role="menu"
              aria-label={menuObject.name}
              tabIndex={-1}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setMenu(null);
                  shownMenu.opener?.focus({ preventScroll: true });
                }
                if (event.key === 'Tab') setMenu(null);
              }}
            >
              <button
                type="button"
                role="menuitem"
                className="mg-menu-item"
                disabled={!canDelete}
                onClick={() => {
                  if (canDelete) deleteLayers([menuObject.id]);
                }}
              >
                <span className="mg-menu-check">
                  <Icon name="trash" size={12} />
                </span>
                <span className="mg-menu-label">{t.menuItems.delete}</span>
              </button>
            </div>,
            document.body,
          )
        : null}
    </PanelFrame>
  );
}
