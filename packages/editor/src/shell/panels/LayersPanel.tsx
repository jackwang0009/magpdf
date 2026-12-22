import { Icon, IconButton } from '@magpdf/ui';
import { memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, MouseEvent } from 'react';
import { canvasRegistry } from '../../canvas/canvasController';
import { format, t } from '../../i18n';
import { clipWithShape, planClip, planRelease, releaseClip } from '../../store/clipEdit';
import { copyBlocked, copyObjects, cutBlocked, cutObjects } from '../../store/clipboard';
import { activeDocument, editorStore, findObject, useEditorStore } from '../../store/editorStore';
import { requestDelete } from '../../store/deleteRequest';
import { exportableSelection } from '../../store/exportSelection';
import { canExplodeForm, explodeForm } from '../../store/formExplode';
import { canEditImage, isImageObject } from '../../store/imageEdit';
import { layerLabel } from '../../document/objectLabel';
import { overflowText } from '../../document/textBox';
import type { ObjectType, PageObject } from '../../document/types';
import { useEditorHost } from '../editorHost';
import { ShellContext } from '../shellContext';
import { writeSystemClipboard } from '../systemClipboard';
import type { CommandId } from '../../tools/shortcuts';
import { ContextMenu, ContextMenuItem } from './ContextMenu';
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
 * 一行上能做的事。每一项都是固定的函数：要用的最新状态（选区、这一页的对象、拖着的是什么）在做事的那一刻再取，
 * 不从渲染时的变量里拿。这样列表重画时交给每一行的东西没变，没变的行才能跳过重画。
 */
interface RowActions {
  /** 把这个对象隐藏（`true`）或显示出来 */
  readonly setHidden: (id: string, hidden: boolean) => void;
  readonly setLocked: (id: string, locked: boolean) => void;
  /** 点这一行：`extend` 为真（按着 Shift）时在原来的选区上加上或去掉它，否则只选它 */
  readonly select: (id: string, extend: boolean) => void;
  readonly openMenu: (event: MouseEvent<HTMLLIElement>, id: string) => void;
  readonly dragStart: (event: DragEvent, id: string) => void;
  readonly dragEnd: () => void;
  readonly dragOver: (event: DragEvent<HTMLLIElement>, id: string) => void;
  readonly drop: (event: DragEvent<HTMLLIElement>, id: string) => void;
}

interface LayerRowProps {
  readonly id: string;
  readonly type: ObjectType;
  readonly label: string;
  readonly selected: boolean;
  readonly hidden: boolean;
  /** 锁着：文件里本来就锁着，或者在这里锁的 */
  readonly locked: boolean;
  /** 文件里本来就锁着的（套打底图、模拟文档的数据），这里解不开 */
  readonly lockedInFile: boolean;
  /** 套打底图：后面带“不打印”的小标签 */
  readonly backdrop: boolean;
  /** 框里的字放不下时说的话（名字标红），没有就是空串 */
  readonly problem: string;
  readonly draggable: boolean;
  /** 拖着的东西要放在这一行的上面（下面）时的提示线的类名，没有就是空串 */
  readonly marker: string;
  readonly actions: RowActions;
}

/**
 * 图层面板的一行：显示、锁定两个开关，后面是对象。属性都是字符串、布尔值和固定的函数，`memo` 按值比较：
 * 选区、隐藏、锁定、提示线变了，只有受影响的几行重画；对象列表整个换了新的（引擎每改一次重新列一遍）而一行的内容
 * 没变，这一行就不重画。一页五千个对象时，整个列表重画一遍要 40 ms 以上，每次选区变化、每次修改都要付一遍。
 */
const LayerRow = memo(function LayerRow({
  id,
  type,
  label,
  selected,
  hidden,
  locked,
  lockedInFile,
  backdrop,
  problem,
  draggable,
  marker,
  actions,
}: LayerRowProps) {
  // 名字占满了整行，悬停看到的是它的提示：字段放不下、藏着的在这里写明
  const notes = [problem, hidden ? t.layers.hidden : null].filter(Boolean).join('；');
  const name = (
    <>
      <Icon name={objectTypeIcons[type]} size={15} className="mg-layer-type" />
      <span
        className={`mg-layer-name${problem ? ' mg-bad' : ''}`}
        title={notes ? `${label}（${notes}）` : label}
      >
        {label}
      </span>
      {backdrop ? <span className="mg-layer-badge">{t.overlay.noPrint}</span> : null}
    </>
  );
  return (
    <li
      className={`mg-layer-row${selected ? ' mg-on' : ''}${marker ? ` ${marker}` : ''}`}
      onContextMenu={(event) => actions.openMenu(event, id)}
      onDragOver={(event) => actions.dragOver(event, id)}
      onDrop={(event) => actions.drop(event, id)}
    >
      <button
        type="button"
        className={`mg-layer-toggle${hidden ? ' mg-off' : ''}`}
        aria-pressed={!hidden}
        aria-label={`${hidden ? t.layers.show : t.layers.hide} ${label}`}
        title={`${hidden ? t.layers.show : t.layers.hide}（${t.layers.sessionOnly}）`}
        onClick={() => actions.setHidden(id, !hidden)}
      >
        <Icon name={hidden ? 'eyeOff' : 'eye'} size={13} />
      </button>
      <button
        type="button"
        className={`mg-layer-toggle${locked ? ' mg-locked' : ' mg-off'}`}
        aria-pressed={locked}
        aria-label={`${locked ? t.layers.unlock : t.layers.lockLayer} ${label}`}
        title={
          backdrop
            ? t.overlay.backdropLocked
            : `${locked ? t.layers.unlock : t.layers.lockLayer}（${t.layers.sessionOnly}）`
        }
        // 文件里本来就锁着的这里解不开
        disabled={lockedInFile}
        onClick={() => actions.setLocked(id, !locked)}
      >
        <Icon name={locked ? 'lock' : 'unlock'} size={13} />
      </button>
      {locked || hidden ? (
        <span
          className={`mg-layer ${hidden ? 'mg-layer-hidden' : 'mg-layer-locked'}`}
          title={hidden ? t.layers.hidden : t.layers.locked}
        >
          {name}
        </span>
      ) : (
        <button
          type="button"
          className={`mg-layer${selected ? ' mg-on' : ''}`}
          aria-pressed={selected}
          {...(draggable
            ? {
                draggable: true,
                onDragStart: (event: DragEvent) => actions.dragStart(event, id),
                onDragEnd: actions.dragEnd,
              }
            : {})}
          onClick={(event) => actions.select(id, event.shiftKey)}
        >
          {name}
        </button>
      )}
    </li>
  );
});

/**
 * 图层面板：按页列出对象（顶层在上），点选与画布选区同步。按名字或种类筛选；拖动一行（或选中的几行）
 * 放到别的行的上面或下面，调整层级。只能叠加内容的页、筛选的时候不能拖。每一行前面是“显示”“锁定”
 * 两个开关，只在本次会话有效（方案 4.3）：隐藏的不画、锁定的照画，两种都点不中、不能拖。
 *
 * 一页的对象可以有几千个，所以做了两件事：每一行是 `memo` 过的 [`LayerRow`]，列表重画时没变的行不重画；
 * 样式表里让屏外的行不排版、不绘制（`shell.css` 里的 `.mg-layers > li`）。
 */
export function LayersPanel() {
  const doc = useEditorStore(activeDocument);
  const setSelection = useEditorStore((s) => s.setSelection);
  const setHidden = useEditorStore((s) => s.setHidden);
  const setLocked = useEditorStore((s) => s.setLocked);
  const host = useEditorHost();
  const [filter, setFilter] = useState('');
  /** 拖着的几个对象；没在拖时为 null。行上没有东西要跟着它变，所以不放进 state，免得一开始拖就重画整个列表 */
  const dragging = useRef<readonly string[] | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [menu, setMenu] = useState<LayerMenu | null>(null);
  const documentId = doc?.snapshot.id;
  const page = doc?.snapshot.pages[doc.currentPage];
  const query = filter.trim().toLowerCase();
  const visibleObjects =
    page?.objects
      .filter(
        (object) =>
          !query ||
          layerLabel(object).toLowerCase().includes(query) ||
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
  const editor = documentId ? host?.documentEditor(documentId) : undefined;
  // 右键菜单对着谁（和画布上一样）：点的这行选中着时是选中的全部，否则（选不中的行）只有它自己
  const target = !menuObject
    ? []
    : selection.has(menuObject.id)
      ? (doc?.selection ?? [])
      : [menuObject.id];
  const canDelete =
    target.length > 0 &&
    target.every((id) => {
      const found = doc ? findObject(doc, id) : undefined;
      if (!found || hidden.has(id) || isLocked(found.object)) return false;
      return !doc?.snapshot.pages[found.page]?.overlayOnly || Boolean(found.object.added);
    });
  const cutReason = menuObject ? cutBlocked(doc, target, editor) : null;
  const copyReason = menuObject ? copyBlocked(doc, target, editor) : null;
  const canExplode = target.length === 1 && canExplodeForm(doc, target[0]!, editor);
  // 只对着一张图时多两项：裁剪图片、替换图片（套打底图没有）。交给外壳做，选文件框和裁剪对话框在那儿
  const commands = useContext(ShellContext);
  const menuImage =
    menuObject && target.length === 1 && isImageObject(menuObject) ? menuObject : null;
  const canEditMenuImage =
    menuImage !== null && commands !== null && canEditImage(doc, menuImage.id, editor);
  // 套打底图选不中，单独导出它只能从这里
  const exportable =
    menuObject && editor && host?.exportImages ? exportableSelection(doc, target) : null;
  const menuClip = menuObject ? planClip(doc, target, editor) : null;
  const menuRelease = menuObject ? planRelease(doc, target, editor) : null;

  useEffect(() => {
    setMenu(null);
  }, [documentId, page?.index]);

  /** 交给每一行的那些固定的函数；只有文档、宿主换了才会变，选区、对象列表变了不会变 */
  const rowActions = useMemo<RowActions>(() => {
    /** 做事的这一刻文档的样子和它当前的一页 */
    const latest = () => {
      const now = documentId ? editorStore.getState().documents[documentId] : undefined;
      return { now, page: now?.snapshot.pages[now.currentPage] };
    };
    const finishDrag = () => {
      dragging.current = null;
      setDrop(null);
    };
    /** 套打底图垫在最下面：别的图层放不到它下面 */
    const belowBackdrop = (target: DropTarget) =>
      !target.above &&
      latest().page?.objects.find((object) => object.id === target.id)?.backdrop === true;
    /** 拖的这几个对象放到 `target` 那一行的上面或下面。 */
    const dropOn = (moving: readonly string[], target: DropTarget) => {
      const { page } = latest();
      if (!documentId || !page || moving.includes(target.id) || belowBackdrop(target)) return;
      const moved = new Set(moving);
      // 没被拖的对象从下往上数，target 在第几个；放在它上面就是它后面那个位置
      const others = page.objects.filter((object) => !moved.has(object.id));
      const at = others.findIndex((object) => object.id === target.id);
      if (at < 0) return;
      const index = target.above ? at + 1 : at;
      const editor = host?.documentEditor(documentId);
      if (editor) editor.reorder(moving, { index });
      else editorStore.getState().reorderObjects(documentId, moving, { index });
    };
    const above = (event: DragEvent<HTMLLIElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2;
    };
    return {
      setHidden: (id, hide) => {
        if (documentId) setHidden(documentId, [id], hide);
      },
      setLocked: (id, lock) => {
        if (documentId) setLocked(documentId, [id], lock);
      },
      select: (id, extend) => {
        const { now } = latest();
        if (!documentId || !now) return;
        const selected = now.selection.includes(id);
        const next = extend
          ? selected
            ? now.selection.filter((other) => other !== id)
            : [...now.selection, id]
          : [id];
        setSelection(documentId, next);
      },
      openMenu: (event, id) => {
        if (!documentId) return;
        event.preventDefault();
        const opener = event.currentTarget.querySelector<HTMLButtonElement>('button.mg-layer');
        // 点在选中的行上不动选区，菜单对选中的全部起作用；点在别的行上改选它（锁着、藏着的行选不中）
        if (opener && !latest().now?.selection.includes(id)) setSelection(documentId, [id]);
        const row = event.currentTarget.getBoundingClientRect();
        const keyboard = event.clientX === 0 && event.clientY === 0;
        setMenu({
          documentId,
          objectId: id,
          x: keyboard ? row.left : event.clientX,
          y: keyboard ? row.bottom : event.clientY,
          opener,
        });
      },
      dragStart: (event, id) => {
        const { now, page } = latest();
        if (!documentId || !now || !page) return;
        // 拖的是选中的那一行：带上这一页上所有选中的；拖的是没选中的：只拖它，并选中它
        const selected = now.selection.includes(id);
        const onPage = new Set(page.objects.map((object) => object.id));
        const ids = selected ? now.selection.filter((other) => onPage.has(other)) : [id];
        if (!selected) setSelection(documentId, ids);
        event.dataTransfer?.setData(LAYER_DRAG_TYPE, ids.join(' '));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        dragging.current = ids;
      },
      dragEnd: finishDrag,
      dragOver: (event, id) => {
        const moving = dragging.current;
        if (!moving || moving.includes(id)) return;
        const over = above(event);
        if (belowBackdrop({ id, above: over })) {
          setDrop(null);
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        setDrop((now) => (now?.id === id && now.above === over ? now : { id, above: over }));
      },
      drop: (event, id) => {
        const moving = dragging.current;
        if (!moving) return;
        event.preventDefault();
        dropOn(moving, { id, above: above(event) });
        finishDrag();
      },
    };
  }, [documentId, host, setSelection, setHidden, setLocked]);

  const deleteLayers = (ids: readonly string[]) => {
    setMenu(null);
    if (!documentId) return;
    // 选中的里有骑缝章的分片时先问用户，别的照常删
    requestDelete(editorStore, documentId, ids, host?.documentEditor(documentId));
  };

  const explodeLayer = (id: string) => {
    setMenu(null);
    if (!documentId) return;
    // 正在编辑的文字先交掉，和别的修改一样
    canvasRegistry.get(documentId)?.commitTextEdit();
    explodeForm(editorStore, documentId, id, editor);
  };

  const editImage = (id: string, command: CommandId) => {
    setMenu(null);
    if (!documentId) return;
    // 菜单开着时选区可能变过：照点的那一行
    setSelection(documentId, [id]);
    commands?.run(command);
  };

  const exportLayers = () => {
    setMenu(null);
    if (!documentId || !exportable) return;
    const { page, ids } = exportable;
    editorStore.getState().setExportTarget({ documentId, kind: 'objects', page, ids });
  };

  /** 对菜单对着的对象做一件事。 */
  const onTarget = (action: (documentId: string) => void) => {
    setMenu(null);
    if (!documentId) return;
    // 正在编辑的文字先交掉，和别的修改一样
    canvasRegistry.get(documentId)?.commitTextEdit();
    action(documentId);
  };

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
            {visibleObjects.map((object) => (
              <LayerRow
                key={object.id}
                id={object.id}
                type={object.type}
                label={layerLabel(object)}
                selected={selection.has(object.id)}
                hidden={hidden.has(object.id)}
                locked={isLocked(object)}
                lockedInFile={Boolean(object.locked)}
                backdrop={object.backdrop === true}
                problem={object.component?.box?.overflow ? overflowText(object) : ''}
                draggable={draggable}
                marker={
                  drop?.id === object.id ? (drop.above ? 'mg-drop-above' : 'mg-drop-below') : ''
                }
                actions={rowActions}
              />
            ))}
          </ul>
          {query && visibleObjects.length === 0 ? (
            <p className="mg-empty">{t.layers.noMatch}</p>
          ) : null}
        </>
      ) : (
        <p className="mg-empty">{t.documents.none}</p>
      )}
      {shownMenu && menuObject ? (
        <ContextMenu
          x={shownMenu.x}
          y={shownMenu.y}
          label={layerLabel(menuObject)}
          opener={shownMenu.opener}
          className="mg-layer-context-menu"
          onClose={() => setMenu(null)}
        >
          <ContextMenuItem
            label={t.menuItems.cut}
            disabled={cutReason !== null}
            title={cutReason || undefined}
            onSelect={() =>
              onTarget((id) => cutObjects(editorStore, id, target, editor, writeSystemClipboard))
            }
          />
          <ContextMenuItem
            label={t.menuItems.copy}
            disabled={copyReason !== null}
            title={copyReason || undefined}
            onSelect={() =>
              onTarget((id) => copyObjects(editorStore, id, target, editor, writeSystemClipboard))
            }
          />
          <ContextMenuItem
            label={t.menuItems.paste}
            disabled={!commands || !editor?.pasteObjects}
            onSelect={() => {
              setMenu(null);
              commands?.run('edit.paste');
            }}
          />
          <ContextMenuItem
            icon="trash"
            label={t.menuItems.delete}
            disabled={!canDelete}
            onSelect={() => deleteLayers(target)}
          />
          <ContextMenuItem
            label={t.menuItems.explodeForm}
            disabled={!canExplode}
            onSelect={() => explodeLayer(target[0]!)}
          />
          {menuImage ? (
            <>
              <ContextMenuItem
                label={t.menuItems.cropImage}
                disabled={!canEditMenuImage}
                onSelect={() => editImage(menuImage.id, 'object.cropImage')}
              />
              <ContextMenuItem
                label={t.menuItems.replaceImage}
                disabled={!canEditMenuImage}
                onSelect={() => editImage(menuImage.id, 'object.replaceImage')}
              />
            </>
          ) : null}
          <ContextMenuItem
            label={t.menuItems.exportImages}
            disabled={!exportable}
            onSelect={exportLayers}
          />
          <ContextMenuItem
            label={t.menuItems.clipWithShape}
            disabled={!menuClip?.ok}
            title={menuClip && !menuClip.ok ? menuClip.reason : undefined}
            onSelect={() => onTarget((id) => clipWithShape(editorStore, id, target, editor))}
          />
          <ContextMenuItem
            label={t.menuItems.releaseClip}
            disabled={!menuRelease?.ok}
            title={menuRelease && !menuRelease.ok ? menuRelease.reason : undefined}
            onSelect={() => onTarget((id) => releaseClip(editorStore, id, target, editor))}
          />
        </ContextMenu>
      ) : null}
    </PanelFrame>
  );
}
