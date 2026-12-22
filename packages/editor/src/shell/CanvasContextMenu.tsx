/**
 * 画布的右键菜单（《交互设计》7）。最上面是光标下的全部对象（从上到下，点一个就选中它，按着 Shift 加选、减选），
 * 下面是对选中对象能做的事；点在空白处只有“粘贴”“全选”。
 */
import { layerLabel } from '../document/objectLabel';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import { planClip, planRelease } from '../store/clipEdit';
import { copyBlocked, cutBlocked } from '../store/clipboard';
import type { PasteTarget } from '../store/clipboard';
import { findObject } from '../store/editorStore';
import type { CanvasMenu, DocumentState, EditorStore } from '../store/editorStore';
import { exportableSelection } from '../store/exportSelection';
import { canEditImage, selectedImage } from '../store/imageEdit';
import type { CommandId } from '../tools/shortcuts';
import { ContextMenu, ContextMenuItem } from './panels/ContextMenu';
import { objectTypeIcons } from './panels/objectTypeIcons';

export interface CanvasContextMenuProps {
  readonly store: EditorStore;
  readonly menu: CanvasMenu;
  /** 菜单所在的文档 */
  readonly doc: DocumentState;
  readonly editor: DocumentEditor | undefined;
  /** 宿主能导出图片 */
  readonly canExport: boolean;
  readonly run: (command: CommandId) => void;
  readonly paste: (at: PasteTarget | undefined) => void;
}

const ARRANGE = [
  ['object.bringToFront', t.menuItems.bringToFront],
  ['object.bringForward', t.menuItems.bringForward],
  ['object.sendBackward', t.menuItems.sendBackward],
  ['object.sendToBack', t.menuItems.sendToBack],
] as const;

function Separator() {
  return <div className="mg-menu-sep" role="separator" />;
}

export function CanvasContextMenu({
  store,
  menu,
  doc,
  editor,
  canExport,
  run,
  paste,
}: CanvasContextMenuProps) {
  const documentId = doc.snapshot.id;
  const selection = doc.selection;
  const selected = new Set(selection);
  const hidden = new Set(doc.hidden ?? []);
  const locked = new Set(doc.locked ?? []);
  const isLocked = (object: PageObject) => Boolean(object.locked) || locked.has(object.id);
  const under = (menu.objects ?? []).flatMap((id) => {
    const found = findObject(doc, id);
    return found ? [found.object] : [];
  });
  const image = menu.blank ? null : selectedImage(doc);

  const close = () => store.getState().setCanvasMenu(null);
  const act = (action: () => void) => () => {
    close();
    action();
  };
  const command = (id: CommandId) => act(() => run(id));

  /** 鼠标停在某个对象的一项上时，画布上描出它。 */
  const highlight = (id: string, active: boolean) => {
    const current = store.getState().canvasMenu;
    if (!current || (!active && current.highlight !== id)) return;
    const { highlight: _previous, ...rest } = current;
    store.getState().setCanvasMenu(active ? { ...rest, highlight: id } : rest);
  };
  const select = (id: string, extend: boolean) => {
    close();
    const now = store.getState().documents[documentId]?.selection ?? [];
    const next = !extend
      ? [id]
      : now.includes(id)
        ? now.filter((other) => other !== id)
        : [...now, id];
    store.getState().setSelection(documentId, next);
  };

  /** 删除和图层面板同一套条件：每个都没隐藏、没锁定，只能添加内容的页上只有新加的能删 */
  const deletable =
    selection.length > 0 &&
    selection.every((id) => {
      const found = findObject(doc, id);
      if (!found || hidden.has(id) || isLocked(found.object)) return false;
      return !doc.snapshot.pages[found.page]?.overlayOnly || Boolean(found.object.added);
    });
  const arrangeable =
    selection.length > 0 &&
    !doc.snapshot.pages.some(
      (page) => page.overlayOnly && page.objects.some((object) => selected.has(object.id)),
    );

  const pasteItem = (
    <ContextMenuItem
      label={t.menuItems.paste}
      disabled={!editor?.pasteObjects}
      onSelect={act(() => paste(menu.at))}
    />
  );

  const clipboardItems = () => {
    const cut = cutBlocked(doc, selection, editor);
    const copy = copyBlocked(doc, selection, editor);
    return (
      <>
        <ContextMenuItem
          label={t.menuItems.cut}
          disabled={cut !== null}
          title={cut || undefined}
          onSelect={command('edit.cut')}
        />
        <ContextMenuItem
          label={t.menuItems.copy}
          disabled={copy !== null}
          title={copy || undefined}
          onSelect={command('edit.copy')}
        />
        {pasteItem}
        <ContextMenuItem
          label={t.menuItems.duplicate}
          disabled={copy !== null}
          title={copy || undefined}
          onSelect={command('object.duplicate')}
        />
        <ContextMenuItem
          label={t.menuItems.delete}
          disabled={!deletable}
          onSelect={command('edit.delete')}
        />
      </>
    );
  };

  const objectItems = () => {
    const clip = selection.length > 0 ? planClip(doc, selection, editor) : null;
    const release = selection.length > 0 ? planRelease(doc, selection, editor) : null;
    const editable = image !== null && canEditImage(doc, image.id, editor);
    return (
      <>
        {image ? (
          <>
            <ContextMenuItem
              label={t.menuItems.cropImage}
              disabled={!editable}
              onSelect={command('object.cropImage')}
            />
            <ContextMenuItem
              label={t.menuItems.replaceImage}
              disabled={!editable}
              onSelect={command('object.replaceImage')}
            />
          </>
        ) : null}
        <ContextMenuItem
          label={t.menuItems.exportImages}
          disabled={!canExport || !editor || !exportableSelection(doc, selection)}
          onSelect={command('object.exportImages')}
        />
        {clip && release ? (
          <>
            <ContextMenuItem
              label={t.menuItems.clipWithShape}
              disabled={!clip.ok}
              title={clip.ok ? undefined : clip.reason}
              onSelect={command('object.clipWithShape')}
            />
            <ContextMenuItem
              label={t.menuItems.releaseClip}
              disabled={!release.ok}
              title={release.ok ? undefined : release.reason}
              onSelect={command('object.releaseClip')}
            />
          </>
        ) : null}
      </>
    );
  };

  return (
    <ContextMenu
      x={menu.x}
      y={menu.y}
      label={t.menu.object}
      opener={null}
      className="mg-canvas-menu"
      onClose={close}
    >
      {under.length > 0 ? (
        <>
          <div className="mg-canvas-menu-objects" role="group" aria-label={t.canvas.objectsHere}>
            {under.map((object) => (
              <ContextMenuItem
                key={object.id}
                icon={objectTypeIcons[object.type]}
                label={layerLabel(object)}
                checked={selected.has(object.id)}
                disabled={isLocked(object)}
                title={isLocked(object) ? t.layers.locked : undefined}
                onSelect={(event) => select(object.id, event.shiftKey)}
                onActive={(active) => highlight(object.id, active)}
              />
            ))}
          </div>
          <Separator />
        </>
      ) : null}
      {menu.blank ? (
        <>
          {pasteItem}
          <ContextMenuItem label={t.menuItems.selectAll} onSelect={command('edit.selectAll')} />
        </>
      ) : (
        <>
          {clipboardItems()}
          <Separator />
          <ContextMenuItem
            label={t.layers.hide}
            disabled={selection.every((id) => hidden.has(id))}
            onSelect={act(() => store.getState().setHidden(documentId, selection, true))}
          />
          <Separator />
          {ARRANGE.map(([id, label]) => (
            <ContextMenuItem
              key={id}
              label={label}
              disabled={!arrangeable}
              onSelect={command(id)}
            />
          ))}
          <Separator />
          {objectItems()}
        </>
      )}
    </ContextMenu>
  );
}
