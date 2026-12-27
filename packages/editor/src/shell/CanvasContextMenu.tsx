/**
 * 画布的右键菜单（《交互设计》7）。最上面是光标下的全部对象（从上到下，点一个就选中它，按着 Shift 加选、减选），
 * 下面是对选中对象能做的事，变换、排列、剪切路径收进下一级；点在空白处是“粘贴”“原位粘贴”“全选”和参考线的两个开关。
 * 有快捷键的项右边写着现在的键。菜单长，窗口矮时自己滚。
 */
import { layerLabel } from '../document/objectLabel';
import type { DocumentEditor } from '../document/documentEditor';
import { expandToUnits } from '../document/groups';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import { flipReason, turnReason } from '../store/arrange';
import { planClip, planRelease } from '../store/clipEdit';
import { copyBlocked, cutBlocked, duplicateBlocked } from '../store/clipboard';
import type { PasteMode, PasteTarget } from '../store/clipboard';
import { deleteBlocked } from '../store/deleteRequest';
import { dissolveOffer } from '../store/dissolve';
import { findObject } from '../store/editorStore';
import type { CanvasMenu, DocumentState, EditorStore } from '../store/editorStore';
import { exportOriginalBlocked, exportOriginalNote } from '../store/exportOriginal';
import { exportableSelection } from '../store/exportSelection';
import {
  groupBlocked,
  hasLockedObject,
  lockState,
  selectionTargets,
  setLocked,
  ungroupBlocked,
} from '../store/grouping';
import { canExplodeForm } from '../store/formExplode';
import { canEditImage, selectedImage } from '../store/imageEdit';
import { noPrintOffer } from '../store/noPrint';
import {
  addBlockedByPage,
  documentRestriction,
  isFrozenObject,
  tooNewReason,
  unmodifiableReason,
} from '../store/pageAccess';
import { regenerateComponent, regenerateOffer } from '../store/regenerate';
import { moveReason } from '../store/transformLimits';
import type { CommandId } from '../tools/shortcuts';
import { keyHint } from '../tools/userShortcuts';
import type { PanelId } from '../workspace/workspaceTypes';
import { ContextMenu, ContextMenuItem, ContextSubmenu } from './panels/ContextMenu';
import { objectTypeIcons } from './panels/objectTypeIcons';
import { useTextNames } from './textNames';

export interface CanvasContextMenuProps {
  readonly store: EditorStore;
  readonly menu: CanvasMenu;
  /** 菜单所在的文档 */
  readonly doc: DocumentState;
  readonly editor: DocumentEditor | undefined;
  /** 宿主能导出图片 */
  readonly canExport: boolean;
  /** 宿主能导出原图 */
  readonly canExportOriginal: boolean;
  readonly run: (command: CommandId) => void;
  readonly paste: (at: PasteTarget | undefined, mode: PasteMode) => void;
  /** 打开一个停靠面板（开着就切过去） */
  readonly openPanel: (id: PanelId) => void;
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
  canExportOriginal,
  run,
  paste,
  openPanel,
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
  // 光标下的对象都在同一页上
  const underPage = under.length > 0 ? findObject(doc, under[0]!.id)?.page : undefined;
  const textOf = useTextNames(
    doc,
    underPage === undefined ? undefined : doc.snapshot.pages[underPage],
    editor,
    true,
  );
  const shortcuts = store.getState().shortcutMap;
  /** 现在的快捷键，写在项的右边 */
  const key = (id: CommandId) => keyHint(shortcuts, id, '{key}') || undefined;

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
  /** 点清单里的一个：选中它所在的单位（编组），按着 Shift 时把整个单位加上或拿掉 */
  const select = (id: string, extend: boolean) => {
    close();
    const current = store.getState().documents[documentId];
    if (!current) return;
    const now = current.selection;
    const unit = expandToUnits(current.snapshot.pages, [id], current.groupScope);
    const members = new Set(unit);
    const next = !extend
      ? unit
      : now.includes(id)
        ? now.filter((other) => !members.has(other))
        : [...new Set([...now, ...unit])];
    store.getState().setSelection(documentId, next);
  };

  /** 作者用权限密码不许修改时的原因：层级、裁剪图片、替换图片这些灰着、悬停说它（删除、粘贴点了弹密码框） */
  const modifyBlocked = documentRestriction(doc, 'modify');
  /** 删除和编辑菜单、图层面板同一套条件（见 `store/deleteRequest`） */
  const deleteReason = deleteBlocked(doc, selection);
  const arrangeable =
    selection.length > 0 &&
    modifyBlocked === null &&
    !hasLockedObject(doc, selection) &&
    !doc.snapshot.pages.some(
      (page) => page.overlayOnly && page.objects.some((object) => selected.has(object.id)),
    );

  /** 编组、取消编组、锁定（和对象菜单、图层面板一样，见 `store/grouping`） */
  const groupItems = () => {
    const group = groupBlocked(doc, selection, editor);
    const ungroup = ungroupBlocked(doc, selection, editor);
    return (
      <>
        <ContextMenuItem
          label={t.menuItems.group}
          shortcut={key('object.group')}
          disabled={group !== null}
          title={group ?? undefined}
          onSelect={command('object.group')}
        />
        <ContextMenuItem
          label={t.menuItems.ungroup}
          shortcut={key('object.ungroup')}
          disabled={ungroup !== null}
          title={ungroup ?? undefined}
          onSelect={command('object.ungroup')}
        />
      </>
    );
  };

  /** 按参数重新生成：只选中一个被别的软件改过的组件时才有这一项（见 `store/regenerate`） */
  const regenerateItem = () => {
    const reason = regenerateOffer(doc, selection);
    if (reason === null) return null;
    return (
      <ContextMenuItem
        label={t.menuItems.regenerateComponent}
        disabled={reason !== ''}
        title={reason || undefined}
        onSelect={act(() => regenerateComponent(store, documentId, selection[0]!, editor))}
      />
    );
  };

  /** 解散组件：选中的里面有组件才有这一项（见 `store/dissolve`） */
  const dissolveItem = () => {
    const reason = dissolveOffer(doc, selection, editor);
    if (reason === null) return null;
    return (
      <ContextMenuItem
        label={t.menuItems.dissolve}
        shortcut={key('object.dissolve')}
        disabled={reason !== ''}
        title={reason || undefined}
        onSelect={command('object.dissolve')}
      />
    );
  };

  /** 拆开内容组：正好选中一个内容组时才有，能不能拆和图层面板一样（见 `store/formExplode`） */
  const explodeItem = () => {
    const only = selection.length === 1 ? findObject(doc, selection[0]!)?.object : undefined;
    if (only?.type !== 'form' || only.ocrText) return null;
    return (
      <ContextMenuItem
        label={t.menuItems.explodeForm}
        shortcut={key('object.explodeForm')}
        disabled={!canExplodeForm(doc, only.id, editor)}
        title={modifyBlocked ?? undefined}
        onSelect={command('object.explodeForm')}
      />
    );
  };

  /** 编辑参数：正好选中一个组件时才有；参数只读时灰着，原因和属性面板说的一样 */
  const paramsItem = () => {
    const found = selection.length === 1 ? findObject(doc, selection[0]!) : undefined;
    const object = found?.object;
    if (!found || !object?.component) return null;
    const page = doc.snapshot.pages[found.page];
    const reason = isFrozenObject(doc, page, object)
      ? (unmodifiableReason(doc, page) ?? t.overlayOnly.properties)
      : tooNewReason(object);
    return (
      <ContextMenuItem
        label={t.menuItems.editComponentParams}
        disabled={reason !== null}
        title={reason ?? undefined}
        onSelect={act(() => {
          openPanel('properties');
          store.getState().requestComponentParams();
        })}
      />
    );
  };

  const lockItem = () => {
    const targets = selectionTargets(doc, selection);
    const states = targets.map((target) => lockState(doc, target, editor));
    return (
      <ContextMenuItem
        label={t.layers.lockLayer}
        disabled={states.every((state) => state.locked)}
        title={states.some((state) => state.sessionOnly) ? t.layers.sessionOnly : undefined}
        onSelect={act(() => setLocked(store, documentId, targets, true, editor))}
      />
    );
  };

  /** 设为不打印、恢复打印（和对象菜单一样，见 `store/noPrint`） */
  const printItem = () => {
    const offer = noPrintOffer(doc, selection, editor);
    return (
      <ContextMenuItem
        label={offer.restore ? t.menuItems.restorePrint : t.menuItems.setNoPrint}
        shortcut={key('object.togglePrint')}
        disabled={offer.blocked !== null}
        title={offer.blocked ?? undefined}
        onSelect={command('object.togglePrint')}
      />
    );
  };

  /** 自由变换、翻转、旋转（和对象菜单一样，做不了时灰着写原因） */
  const transformItems = () => {
    const free = selection.length > 0 ? moveReason(doc, selection) : t.transform.nothingSelected;
    const flip = flipReason(doc, editor !== undefined);
    // 旋转和对象菜单同一套原因（自由变换中这个菜单不弹）
    const turn = turnReason(doc, editor !== undefined);
    const flips = [
      ['object.flipHorizontal', t.transform.flipHorizontal],
      ['object.flipVertical', t.transform.flipVertical],
    ] as const;
    const turns = [
      ['object.rotateRight', t.transform.rotateRight],
      ['object.rotateLeft', t.transform.rotateLeft],
      ['object.rotateHalf', t.transform.rotateHalf],
    ] as const;
    const items = (list: typeof flips | typeof turns, reason: string | null) =>
      list.map(([id, label]) => (
        <ContextMenuItem
          key={id}
          label={label}
          shortcut={key(id)}
          disabled={reason !== null}
          title={reason ?? undefined}
          onSelect={command(id)}
        />
      ));
    return (
      <>
        <ContextMenuItem
          label={t.menuItems.freeTransform}
          shortcut={key('object.freeTransform')}
          disabled={free !== null}
          title={free ?? undefined}
          onSelect={command('object.freeTransform')}
        />
        <Separator />
        {items(flips, flip)}
        <Separator />
        {items(turns, turn)}
      </>
    );
  };

  /** 粘到点的那一页（点在页面外面时是当前页）：那一页连添加都不行时灰着；整份不许修改时点了弹密码框 */
  const pasteBlocked = addBlockedByPage(doc, menu.at?.page ?? doc.currentPage);
  const pasteItem = (
    <>
      <ContextMenuItem
        label={t.menuItems.paste}
        shortcut={key('edit.paste')}
        disabled={!editor?.pasteObjects || pasteBlocked !== null}
        title={pasteBlocked ?? undefined}
        onSelect={act(() => paste(menu.at, 'auto'))}
      />
      <ContextMenuItem
        label={t.menuItems.pasteInPlace}
        shortcut={key('edit.pasteInPlace')}
        disabled={!editor?.pasteObjects || pasteBlocked !== null}
        title={pasteBlocked ?? undefined}
        onSelect={act(() => paste(menu.at, 'inPlace'))}
      />
    </>
  );

  const clipboardItems = () => {
    const cut = cutBlocked(doc, selection, editor);
    const copy = copyBlocked(doc, selection, editor);
    const duplicate = duplicateBlocked(doc, selection, editor);
    return (
      <>
        <ContextMenuItem
          label={t.menuItems.cut}
          shortcut={key('edit.cut')}
          disabled={cut !== null}
          title={cut || undefined}
          onSelect={command('edit.cut')}
        />
        <ContextMenuItem
          label={t.menuItems.copy}
          shortcut={key('edit.copy')}
          disabled={copy !== null}
          title={copy || undefined}
          onSelect={command('edit.copy')}
        />
        {pasteItem}
        <ContextMenuItem
          label={t.menuItems.duplicate}
          shortcut={key('object.duplicate')}
          disabled={duplicate !== null}
          title={duplicate || undefined}
          onSelect={command('object.duplicate')}
        />
        <ContextMenuItem
          label={t.menuItems.delete}
          shortcut={key('edit.delete')}
          disabled={deleteReason !== null}
          title={deleteReason || undefined}
          onSelect={command('edit.delete')}
        />
      </>
    );
  };

  /** 排列：层级四项 */
  const arrangeItems = () =>
    ARRANGE.map(([id, label]) => (
      <ContextMenuItem
        key={id}
        label={label}
        shortcut={key(id)}
        disabled={!arrangeable}
        title={modifyBlocked ?? undefined}
        onSelect={command(id)}
      />
    ));

  /** 剪切路径：用最上面的形状剪切、去掉剪切 */
  const clipItems = () => {
    const clip = planClip(doc, selection, editor);
    const release = planRelease(doc, selection, editor);
    return (
      <>
        <ContextMenuItem
          label={t.menuItems.clipWithShape}
          shortcut={key('object.clipWithShape')}
          disabled={!clip.ok}
          title={clip.ok ? undefined : clip.reason}
          onSelect={command('object.clipWithShape')}
        />
        <ContextMenuItem
          label={t.menuItems.releaseClip}
          shortcut={key('object.releaseClip')}
          disabled={!release.ok}
          title={release.ok ? undefined : release.reason}
          onSelect={command('object.releaseClip')}
        />
      </>
    );
  };

  /** 对着一张图时的裁剪、替换、导出原图，和导出为图片 */
  const imageItems = () => {
    const editable = image !== null && canEditImage(doc, image.id, editor);
    // 导出原图是只读的：锁定的图照样能导出，只有骑缝章的分片、没有这条路时灰着
    const originalBlocked = image
      ? exportOriginalBlocked(doc, [image.id], canExportOriginal && editor !== undefined)
      : null;
    return (
      <>
        {image ? (
          <>
            <ContextMenuItem
              label={t.menuItems.cropImage}
              shortcut={key('object.cropImage')}
              disabled={!editable}
              title={modifyBlocked ?? undefined}
              onSelect={command('object.cropImage')}
            />
            <ContextMenuItem
              label={t.menuItems.replaceImage}
              shortcut={key('object.replaceImage')}
              disabled={!editable}
              title={modifyBlocked ?? undefined}
              onSelect={command('object.replaceImage')}
            />
            <ContextMenuItem
              label={t.menuItems.exportOriginal}
              shortcut={key('object.exportOriginal')}
              disabled={originalBlocked !== null}
              title={originalBlocked ?? exportOriginalNote(image)}
              onSelect={command('object.exportOriginal')}
            />
          </>
        ) : null}
        <ContextMenuItem
          label={t.menuItems.exportImages}
          shortcut={key('object.exportImages')}
          disabled={!canExport || !editor || !exportableSelection(doc, selection)}
          onSelect={command('object.exportImages')}
        />
      </>
    );
  };

  /** “页面属性”：信息面板打开到“页面”那一节。点在某一页上时说的就是那一页。 */
  const pageProperties = () => {
    if (menu.at) store.getState().setCurrentPage(documentId, menu.at.page);
    openPanel('info');
    store.getState().requestPageInfo();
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
            {under.map((object) => {
              const label = layerLabel(object, textOf(object));
              return (
                <ContextMenuItem
                  key={object.id}
                  icon={objectTypeIcons[object.type]}
                  label={label}
                  checked={selected.has(object.id)}
                  disabled={isLocked(object)}
                  // 名字放不下时末尾省略号，悬停看全部
                  title={isLocked(object) ? `${label}（${t.layers.locked}）` : label}
                  onSelect={(event) => select(object.id, event.shiftKey)}
                  onActive={(active) => highlight(object.id, active)}
                />
              );
            })}
          </div>
          <Separator />
        </>
      ) : null}
      {menu.blank ? (
        <>
          {pasteItem}
          <ContextMenuItem
            label={t.menuItems.selectAll}
            shortcut={key('edit.selectAll')}
            onSelect={command('edit.selectAll')}
          />
          <Separator />
          <ContextMenuItem
            label={t.menuItems.showGuides}
            shortcut={key('view.toggleGuides')}
            checked={store.getState().viewAids.showGuides}
            onSelect={command('view.toggleGuides')}
          />
          <ContextMenuItem
            label={t.menuItems.lockGuides}
            shortcut={key('view.lockGuides')}
            checked={store.getState().guidesLocked}
            onSelect={command('view.lockGuides')}
          />
          <Separator />
          <ContextMenuItem label={t.menuItems.pageProperties} onSelect={act(pageProperties)} />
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
          {lockItem()}
          {printItem()}
          <Separator />
          {groupItems()}
          {explodeItem()}
          {paramsItem()}
          {regenerateItem()}
          {dissolveItem()}
          <Separator />
          <ContextSubmenu label={t.transform.menu}>{transformItems()}</ContextSubmenu>
          <ContextSubmenu label={t.menuItems.arrangeMenu}>{arrangeItems()}</ContextSubmenu>
          <ContextSubmenu label={t.menuItems.clipMenu}>{clipItems()}</ContextSubmenu>
          <Separator />
          {imageItems()}
        </>
      )}
    </ContextMenu>
  );
}
