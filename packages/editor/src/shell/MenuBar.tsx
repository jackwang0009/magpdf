import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Icon } from '@magpdf/ui';
import { hasBackdrop } from '../document/fieldOrder';
import { guideKey } from '../document/guides';
import { t } from '../i18n';
import { alignReason, distributeReason, flipReason, turnReason } from '../store/arrange';
import { planClip, planRelease } from '../store/clipEdit';
import { copyBlocked, cutBlocked, duplicateBlocked } from '../store/clipboard';
import { deleteBlocked } from '../store/deleteRequest';
import { optimizeBlockedReason, transformActive, useEditorStore } from '../store/editorStore';
import {
  exportOriginalBlocked,
  exportOriginalNote,
  originalsAvailable,
} from '../store/exportOriginal';
import { exportableSelection } from '../store/exportSelection';
import { dissolveOffer } from '../store/dissolve';
import { explodableSelection } from '../store/formExplode';
import { groupBlocked, hasLockedObject, ungroupBlocked } from '../store/grouping';
import { editableImageSelection, selectedImage } from '../store/imageEdit';
import { noPrintOffer } from '../store/noPrint';
import { addBlockedByPage, documentRestriction } from '../store/pageAccess';
import { canDeselect, canSelectAll } from '../store/selectionCommands';
import { deskewBlocked } from '../store/tilt';
import { moveReason } from '../store/transformLimits';
import { viewAidChecked } from '../store/viewAidCommands';
import type { CommandId } from '../tools/shortcuts';
import { allowedWhileTransforming } from '../tools/shortcuts';
import { comboLabel } from '../tools/userShortcuts';
import { canZoom } from '../view/viewState';
import type { WorkspaceId } from '../workspace/workspaceTypes';
import { WORKSPACE_IDS, workspaceLabel } from '../workspace/workspaces';
import { panelCommand, WINDOW_PANELS } from '../workspace/workspaceTypes';
import { useEditorHost } from './editorHost';
import type { RecentDocument } from './editorHost';
import { pageAbilities, selectedPages } from './pageActions';
import {
  RECENT_MENU_LIMIT,
  recentFullPath,
  recentMenuLabels,
  useRecentDocuments,
} from './recentDocuments';
import { useShellCommands } from './shellContext';

interface MenuItem {
  readonly id: string;
  readonly label: string;
  readonly command?: CommandId;
  readonly action?: 'new' | 'newContract' | 'newBlob' | 'newLarge' | 'closeDocument';
  readonly workspace?: WorkspaceId;
  /** 单选的一项（对齐到选区、对齐到页面）是不是选着的 */
  readonly checked?: boolean;
  /** 能打勾的开关项：现在开着没有 */
  readonly toggled?: boolean;
  readonly disabled?: boolean;
  /** 悬停时说的话，比如灰着的原因 */
  readonly title?: string;
  readonly separator?: boolean;
  /** 子菜单（对象 → 变换、对齐；文件 → 最近打开的文档） */
  readonly submenu?: readonly MenuItem[];
  /** 不是命令的项目（最近打开的文档）：点了做什么 */
  readonly onRun?: () => void;
}

interface Menu {
  readonly id: string;
  readonly label: string;
  readonly items: readonly MenuItem[];
}

export interface MenuBarProps {
  readonly workspace: WorkspaceId;
  readonly showRulers: boolean;
  readonly showFrameStats: boolean;
  /** 开发版：视图菜单里多出“帧时间统计”“运行性能基准”两项 */
  readonly devTools?: boolean;
}

/** 应用菜单栏。窗口控制由 Windows 系统标题栏提供。 */
export function MenuBar({ workspace, showRulers, showFrameStats, devTools = false }: MenuBarProps) {
  const commands = useShellCommands();
  const shortcutMap = useEditorStore((s) => s.shortcutMap);
  const [open, setOpen] = useState<string | null>(null);
  const [openSub, setOpenSub] = useState<string | null>(null);
  const barRef = useRef<HTMLElement>(null);
  // 最近打开的文档：文件菜单展开时读，读到之前是 null
  const recents = useRecentDocuments();
  const [recentList, setRecentList] = useState<readonly RecentDocument[] | null>(null);
  useEffect(() => {
    if (open !== 'file' || !recents) return undefined;
    let alive = true;
    const show = (list: readonly RecentDocument[]) => {
      if (alive) setRecentList(list);
    };
    recents.list().then(show, () => show([]));
    return () => {
      alive = false;
    };
  }, [open, recents]);
  // 撤销记录在引擎里：只有引擎打开的文档能撤销、能保存，模拟文档不能
  const host = useEditorHost();
  const activeDocumentId = useEditorStore((s) => s.activeDocumentId);
  const editor = activeDocumentId ? host?.documentEditor(activeDocumentId) : undefined;
  const editable = editor !== undefined;
  // 历史记录里现在在哪一条、一共几条（第一条是打开时的样子）
  const historyAt = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return doc ? (doc.historyAt ?? doc.history.length - 1) : 0;
  });
  const historyLength = useEditorStore((s) =>
    activeDocumentId ? (s.documents[activeDocumentId]?.history.length ?? 0) : 0,
  );
  // 自由变换中：撤销退回变换里的上一步，改文档的别的命令灰着（《交互设计》2.2）
  const transforming = useEditorStore(transformActive);
  const sessionUndo = useEditorStore(
    (s) => transformActive(s) && (s.transform?.past.length ?? 0) > 0,
  );
  const sessionDistort = useEditorStore((s) =>
    transformActive(s) ? (s.transform?.distort ?? null) : undefined,
  );
  const sessionRotate = useEditorStore((s) =>
    transformActive(s) ? (s.transform?.rotate ?? null) : undefined,
  );
  const canUndo = transforming ? sessionUndo : editable && historyAt > 0;
  const canRedo = !transforming && editable && historyAt < historyLength - 1;
  // 自由变换、翻转、旋转、对齐、分布：做不了时灰着，悬停写原因（见 store/arrange、store/transformLimits）
  const freeReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    if (!doc || doc.selection.length === 0) return t.transform.nothingSelected;
    return moveReason(doc, doc.selection);
  });
  const storeFlipReason = useEditorStore((s) =>
    flipReason(activeDocumentId ? s.documents[activeDocumentId] : undefined, editable),
  );
  const storeTurnReason = useEditorStore((s) =>
    turnReason(activeDocumentId ? s.documents[activeDocumentId] : undefined, editable),
  );
  const flipBlocked = sessionDistort === undefined ? storeFlipReason : sessionDistort;
  const turnBlocked = sessionRotate === undefined ? storeTurnReason : sessionRotate;
  const alignTo = useEditorStore((s) => s.alignTo);
  // 参考线、网格、吸附的开关打不打勾；现在的文档里一条参考线也没有时“清除参考线”灰着
  const viewAids = useEditorStore((s) => s.viewAids);
  const guidesLocked = useEditorStore((s) => s.guidesLocked);
  const hasGuides = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return doc?.snapshot.pages.some((page) => doc.guides?.has(guideKey(page))) ?? false;
  });
  const alignBlocked = useEditorStore((s) =>
    alignReason(activeDocumentId ? s.documents[activeDocumentId] : undefined, s.alignTo),
  );
  const distributeBlocked = useEditorStore((s) =>
    distributeReason(activeDocumentId ? s.documents[activeDocumentId] : undefined),
  );
  const canSave = editable && Boolean(host?.saveDocument);
  // 已签名、加了密的文档做不了优化保存（打开时文档信息里就说了）：灰着，悬停写原因
  const optimizeBlocked = useEditorStore((s) =>
    optimizeBlockedReason(activeDocumentId ? s.documents[activeDocumentId] : undefined),
  );
  const pages = pageAbilities(host, activeDocumentId);
  // 作者用权限密码限制的（方案 9.4）：层级、拆开内容组、裁剪替换图片、插入旋转页面这些灰着、悬停说原因；复制剪切粘贴、
  // 删除、导出、提取、拆分、打印这些明确的动作不灰，点了弹密码框
  const modifyBlocked = useEditorStore((s) =>
    documentRestriction(activeDocumentId ? s.documents[activeDocumentId] : undefined, 'modify'),
  );
  const assembleBlocked = useEditorStore((s) =>
    documentRestriction(activeDocumentId ? s.documents[activeDocumentId] : undefined, 'assemble'),
  );
  // 纠偏对页面面板里选中的页（没选过就是当前页）：不是扫描页、只能添加内容、不许修改时灰着、悬停写原因
  const deskewReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return doc ? deskewBlocked(doc, selectedPages(doc)) : null;
  });
  // 调整层级：有选中的对象，没有锁定的，并且都不在只能叠加内容的页上（新加的组件也不行，见 reorderSelection）
  const canReorder = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    if (!doc || doc.selection.length === 0 || hasLockedObject(doc, doc.selection)) return false;
    const selected = new Set(doc.selection);
    return !doc.snapshot.pages.some(
      (page) => page.overlayOnly && page.objects.some((object) => selected.has(object.id)),
    );
  });
  // 编组、取消编组：不能做时灰着，悬停写原因（见 store/grouping）
  const groupReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return groupBlocked(doc, doc?.selection ?? [], editor);
  });
  const ungroupReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return ungroupBlocked(doc, doc?.selection ?? [], editor);
  });
  // 设为不打印、恢复打印：选中的全是不打印的时写后一句（见 store/noPrint）
  const noPrintReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return noPrintOffer(doc, doc?.selection ?? [], editor).blocked;
  });
  const restorePrint = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return noPrintOffer(doc, doc?.selection ?? [], editor).restore;
  });
  // 拆开内容组：选中的正好是一个内容组，并且它能拆（不是组件，没锁定，所在的页不是只能叠加内容）
  const canExplode = useEditorStore(
    (s) =>
      explodableSelection(activeDocumentId ? s.documents[activeDocumentId] : undefined, editor) !==
      null,
  );
  // 解散组件：选中的里面有组件才有这一项；做不了时灰着、悬停写原因（见 store/dissolve）
  const dissolve = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return dissolveOffer(doc, doc?.selection ?? [], editor);
  });
  // 复制、剪切：同样不能做时灰着，原因见 store/clipboard（什么也没选时是空串，不写悬停说明）
  const copyReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return copyBlocked(doc, doc?.selection ?? [], editor);
  });
  const cutReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return cutBlocked(doc, doc?.selection ?? [], editor);
  });
  const duplicateReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return duplicateBlocked(doc, doc?.selection ?? [], editor);
  });
  // 粘贴什么在读系统剪贴板时才知道：这份文档能往里贴就能点。粘的是当前页，那一页连添加都不行时灰着
  const canPaste = Boolean(editor?.pasteObjects);
  const pasteReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return addBlockedByPage(doc, doc?.currentPage ?? 0);
  });
  const panelsHidden = useEditorStore((s) => s.panelsHidden);
  const componentMode = useEditorStore((s) => s.componentPanelMode);
  const openPanels = useEditorStore((s) => s.openPanels);
  // 删除、全选、取消选择：做不了时灰着（删除锁定的、只能查看的照别的命令写原因，要权限密码的不灰）
  const deleteReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return deleteBlocked(doc, doc?.selection ?? []);
  });
  const selectAllAble = useEditorStore((s) =>
    canSelectAll(activeDocumentId ? s.documents[activeDocumentId] : undefined),
  );
  const deselectAble = useEditorStore((s) =>
    canDeselect(activeDocumentId ? s.documents[activeDocumentId] : undefined),
  );
  // 缩放那几项、关闭：没开文档时灰着；放到最大、缩到最小以后放大、缩小也灰着
  const noDocument = activeDocumentId === null;
  const zoomInAble = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return doc !== undefined && canZoom(doc.view.zoom, 1);
  });
  const zoomOutAble = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return doc !== undefined && canZoom(doc.view.zoom, -1);
  });
  // 剪切路径：不能做时灰着，悬停写原因（见 store/clipEdit）。选出来的是一句话或 null，没变时不重画
  const clipBlocked = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    const plan = planClip(doc, doc?.selection ?? [], editor);
    return plan.ok ? null : plan.reason;
  });
  const releaseBlocked = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    const plan = planRelease(doc, doc?.selection ?? [], editor);
    return plan.ok ? null : plan.reason;
  });
  // 裁剪、替换图片：选中的正好是一张能做的图
  const canEditSelectedImage = useEditorStore(
    (s) =>
      editableImageSelection(
        activeDocumentId ? s.documents[activeDocumentId] : undefined,
        editor,
      ) !== null,
  );
  // 导出原图：做不了时灰着、悬停写原因；裁过、剪切过的图提示导出的是整张
  const originalBlocked = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return exportOriginalBlocked(doc, doc?.selection ?? [], originalsAvailable(host, editor));
  });
  const originalNote = useEditorStore((s) =>
    exportOriginalNote(selectedImage(activeDocumentId ? s.documents[activeDocumentId] : undefined)),
  );
  const originalTitle = originalBlocked ?? originalNote;
  // 选中的对象导出为图片：选中的在同一页上，宿主能导出（只能导出引擎打开的文档）
  const canExportSelection = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return (
      editable &&
      Boolean(host?.exportImages) &&
      exportableSelection(doc, doc?.selection ?? []) !== null
    );
  });
  // 填写顺序：只有套打的文档（有底图）能看；正开着时打勾
  const overlayDocument = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return doc?.snapshot.pages.some(hasBackdrop) ?? false;
  });
  const showTabOrder = useEditorStore((s) =>
    Boolean(activeDocumentId && s.documents[activeDocumentId]?.tabOrder),
  );

  /** 带灰的原因的一条命令。 */
  const blockable = (
    id: string,
    label: string,
    command: CommandId,
    reason: string | null,
  ): MenuItem => ({
    id,
    label,
    command,
    disabled: reason !== null,
    ...(reason !== null ? { title: reason } : {}),
  });
  const transformItems: MenuItem[] = [
    blockable('freeTransform', t.menuItems.freeTransform, 'object.freeTransform', freeReason),
    { id: 'transformSep', label: '', separator: true },
    blockable('flipHorizontal', t.transform.flipHorizontal, 'object.flipHorizontal', flipBlocked),
    blockable('flipVertical', t.transform.flipVertical, 'object.flipVertical', flipBlocked),
    blockable('rotateRight', t.transform.rotateRight, 'object.rotateRight', turnBlocked),
    blockable('rotateLeft', t.transform.rotateLeft, 'object.rotateLeft', turnBlocked),
    blockable('rotateHalf', t.transform.rotateHalf, 'object.rotateHalf', turnBlocked),
  ];
  const snapItems: MenuItem[] = (
    [
      ['view.snapToPage', t.snapTo.page],
      ['view.snapToObjects', t.snapTo.objects],
      ['view.snapToGuides', t.snapTo.guides],
      ['view.snapToGrid', t.snapTo.grid],
    ] as const
  ).map(([command, label]) => ({ id: command, label, command }));
  const alignItems: MenuItem[] = [
    ...(
      [
        ['object.alignLeft', t.options.alignLeft],
        ['object.alignCenter', t.options.alignCenter],
        ['object.alignRight', t.options.alignRight],
        ['object.alignTop', t.options.alignTop],
        ['object.alignMiddle', t.options.alignMiddle],
        ['object.alignBottom', t.options.alignBottom],
      ] as const
    ).map(([command, label]) => blockable(command, label, command, alignBlocked)),
    { id: 'alignSep1', label: '', separator: true },
    blockable(
      'distributeHorizontal',
      t.transform.distributeHorizontal,
      'object.distributeHorizontal',
      distributeBlocked,
    ),
    blockable(
      'distributeVertical',
      t.transform.distributeVertical,
      'object.distributeVertical',
      distributeBlocked,
    ),
    { id: 'alignSep2', label: '', separator: true },
    {
      id: 'alignToSelection',
      label: t.transform.alignToSelection,
      command: 'object.alignToSelection',
      checked: alignTo === 'selection',
    },
    {
      id: 'alignToPage',
      label: t.transform.alignToPage,
      command: 'object.alignToPage',
      checked: alignTo === 'page',
    },
  ];

  /** 文件 → 最近打开的文档：一条都没有（或还没读到）时整项灰着。 */
  const recentMenu = (): MenuItem[] => {
    if (!recents) return [];
    const entries = (recentList ?? []).slice(0, RECENT_MENU_LIMIT);
    const labels = recentMenuLabels(entries);
    return [
      {
        id: 'openRecent',
        label: t.menuItems.openRecent,
        disabled: entries.length === 0,
        submenu: [
          ...entries.map((entry, index): MenuItem => ({
            id: `recent-${entry.id}`,
            label: labels[index] ?? entry.name,
            title: recentFullPath(entry),
            onRun: () => void recents.open(entry.id),
          })),
          { id: 'recentSep', label: '', separator: true },
          { id: 'clearRecent', label: t.start.clear, onRun: () => void recents.remove() },
        ],
      },
    ];
  };

  const menus: Menu[] = [
    {
      id: 'file',
      label: t.menu.file,
      items: [
        ...(host?.templates
          ? ([{ id: 'new', label: t.menuItems.new, command: 'file.new' }] satisfies MenuItem[])
          : ([
              { id: 'new', label: t.menuItems.new, action: 'new' },
              { id: 'newContract', label: t.mock.contractName, action: 'newContract' },
              { id: 'newBlob', label: t.mock.billOfLadingName, action: 'newBlob' },
              { id: 'newLarge', label: t.status.largeDocument, action: 'newLarge' },
            ] satisfies MenuItem[])),
        { id: 'sep1', label: '', separator: true },
        { id: 'open', label: t.menuItems.open, command: 'file.open' },
        ...recentMenu(),
        {
          id: 'close',
          label: t.menuItems.close,
          action: 'closeDocument',
          command: 'file.close',
          disabled: noDocument,
        },
        { id: 'sep2', label: '', separator: true },
        { id: 'save', label: t.menuItems.save, command: 'file.save', disabled: !canSave },
        { id: 'saveAs', label: t.menuItems.saveAs, command: 'file.saveAs', disabled: !canSave },
        // 优化保存存的是另一份文件：宿主能做、引擎打开的文档才能用
        {
          id: 'optimizeSave',
          label: t.menuItems.optimizeSave,
          command: 'file.optimizeSave',
          disabled: !editable || !host?.optimizeSave || optimizeBlocked !== undefined,
          ...(optimizeBlocked ? { title: optimizeBlocked } : {}),
        },
        ...(host?.templates
          ? ([
              {
                id: 'saveTemplate',
                label: t.menuItems.saveTemplate,
                command: 'file.saveTemplate',
                disabled: !editable,
              },
            ] satisfies MenuItem[])
          : []),
        // 新建套打模板不用先开着文档：底图是另选的文件
        ...(host?.overlay
          ? ([
              {
                id: 'newOverlay',
                label: t.menuItems.newOverlay,
                command: 'file.newOverlay',
              },
            ] satisfies MenuItem[])
          : []),
        // 用模板的几项不用开着文档。管理、导入要宿主能管理模板
        ...(host?.templates
          ? ([
              {
                id: 'newFromTemplate',
                label: t.menuItems.newFromTemplate,
                command: 'file.newFromTemplate',
              },
            ] satisfies MenuItem[])
          : []),
        ...(host?.templates?.library
          ? ([
              {
                id: 'importTemplate',
                label: t.menuItems.importTemplate,
                command: 'file.importTemplate',
              },
              {
                id: 'manageTemplates',
                label: t.menuItems.manageTemplates,
                command: 'file.manageTemplates',
              },
            ] satisfies MenuItem[])
          : []),
        ...(host?.batch
          ? ([
              {
                id: 'batch',
                label: t.menuItems.batch,
                command: 'file.batch',
                disabled: !editable,
              },
            ] satisfies MenuItem[])
          : []),
        // 导出为图片和打印一样：宿主能导出、引擎打开的文档才能用
        {
          id: 'exportImages',
          label: t.menuItems.exportImages,
          command: 'file.exportImages',
          disabled: !editable || !host?.exportImages,
        },
        // 打印走宿主给的打印通道：没有（浏览器里、测试里）时和以前一样灰着；有了也要是引擎打开的文档
        {
          id: 'print',
          label: t.menuItems.print,
          command: 'file.print',
          disabled: !editable || !host?.print,
        },
        { id: 'sep3', label: '', separator: true },
        { id: 'exit', label: t.menuItems.exit, command: 'file.exit', disabled: !host?.exit },
      ],
    },
    {
      id: 'edit',
      label: t.menu.edit,
      items: [
        { id: 'undo', label: t.menuItems.undo, command: 'edit.undo', disabled: !canUndo },
        { id: 'redo', label: t.menuItems.redo, command: 'edit.redo', disabled: !canRedo },
        { id: 'sep1', label: '', separator: true },
        {
          id: 'cut',
          label: t.menuItems.cut,
          command: 'edit.cut',
          disabled: cutReason !== null,
          ...(cutReason ? { title: cutReason } : {}),
        },
        {
          id: 'copy',
          label: t.menuItems.copy,
          command: 'edit.copy',
          disabled: copyReason !== null,
          ...(copyReason ? { title: copyReason } : {}),
        },
        {
          id: 'paste',
          label: t.menuItems.paste,
          command: 'edit.paste',
          disabled: !canPaste || pasteReason !== null,
          ...(pasteReason ? { title: pasteReason } : {}),
        },
        {
          id: 'pasteInPlace',
          label: t.menuItems.pasteInPlace,
          command: 'edit.pasteInPlace',
          disabled: !canPaste || pasteReason !== null,
          ...(pasteReason ? { title: pasteReason } : {}),
        },
        {
          id: 'delete',
          label: t.menuItems.delete,
          command: 'edit.delete',
          disabled: deleteReason !== null,
          ...(deleteReason ? { title: deleteReason } : {}),
        },
        ...(dissolve === null
          ? []
          : [blockable('dissolve', t.menuItems.dissolve, 'object.dissolve', dissolve || null)]),
        { id: 'sep2', label: '', separator: true },
        {
          id: 'selectAll',
          label: t.menuItems.selectAll,
          command: 'edit.selectAll',
          disabled: !selectAllAble,
        },
        {
          id: 'deselect',
          label: t.menuItems.deselect,
          command: 'edit.deselect',
          disabled: !deselectAble,
        },
        { id: 'sep3', label: '', separator: true },
        { id: 'preferences', label: t.menuItems.preferences, command: 'edit.preferences' },
      ],
    },
    {
      id: 'object',
      label: t.menu.object,
      items: [
        { id: 'transform', label: t.transform.menu, submenu: transformItems },
        { id: 'align', label: t.transform.alignMenu, submenu: alignItems },
        { id: 'sep0', label: '', separator: true },
        {
          id: 'duplicate',
          label: t.menuItems.duplicate,
          command: 'object.duplicate',
          disabled: duplicateReason !== null,
          ...(duplicateReason ? { title: duplicateReason } : {}),
        },
        {
          id: 'togglePrint',
          label: restorePrint ? t.menuItems.restorePrint : t.menuItems.setNoPrint,
          command: 'object.togglePrint',
          disabled: noPrintReason !== null,
          ...(noPrintReason !== null ? { title: noPrintReason } : {}),
        },
        { id: 'sep1', label: '', separator: true },
        {
          id: 'group',
          label: t.menuItems.group,
          command: 'object.group',
          disabled: groupReason !== null,
          ...(groupReason !== null ? { title: groupReason } : {}),
        },
        {
          id: 'ungroup',
          label: t.menuItems.ungroup,
          command: 'object.ungroup',
          disabled: ungroupReason !== null,
          ...(ungroupReason !== null ? { title: ungroupReason } : {}),
        },
        {
          id: 'explodeForm',
          label: t.menuItems.explodeForm,
          command: 'object.explodeForm',
          disabled: !canExplode,
          ...(modifyBlocked !== null ? { title: modifyBlocked } : {}),
        },
        { id: 'sep2', label: '', separator: true },
        {
          id: 'bringToFront',
          label: t.menuItems.bringToFront,
          command: 'object.bringToFront',
          disabled: !canReorder || modifyBlocked !== null,
          ...(modifyBlocked !== null ? { title: modifyBlocked } : {}),
        },
        {
          id: 'bringForward',
          label: t.menuItems.bringForward,
          command: 'object.bringForward',
          disabled: !canReorder || modifyBlocked !== null,
          ...(modifyBlocked !== null ? { title: modifyBlocked } : {}),
        },
        {
          id: 'sendBackward',
          label: t.menuItems.sendBackward,
          command: 'object.sendBackward',
          disabled: !canReorder || modifyBlocked !== null,
          ...(modifyBlocked !== null ? { title: modifyBlocked } : {}),
        },
        {
          id: 'sendToBack',
          label: t.menuItems.sendToBack,
          command: 'object.sendToBack',
          disabled: !canReorder || modifyBlocked !== null,
          ...(modifyBlocked !== null ? { title: modifyBlocked } : {}),
        },
        { id: 'sep3', label: '', separator: true },
        {
          id: 'clipWithShape',
          label: t.menuItems.clipWithShape,
          command: 'object.clipWithShape',
          disabled: clipBlocked !== null,
          ...(clipBlocked !== null ? { title: clipBlocked } : {}),
        },
        {
          id: 'releaseClip',
          label: t.menuItems.releaseClip,
          command: 'object.releaseClip',
          disabled: releaseBlocked !== null,
          ...(releaseBlocked !== null ? { title: releaseBlocked } : {}),
        },
        { id: 'sep4', label: '', separator: true },
        {
          id: 'cropImage',
          label: t.menuItems.cropImage,
          command: 'object.cropImage',
          disabled: !canEditSelectedImage,
          ...(modifyBlocked !== null ? { title: modifyBlocked } : {}),
        },
        {
          id: 'replaceImage',
          label: t.menuItems.replaceImage,
          command: 'object.replaceImage',
          disabled: !canEditSelectedImage,
          ...(modifyBlocked !== null ? { title: modifyBlocked } : {}),
        },
        {
          id: 'exportOriginal',
          label: t.menuItems.exportOriginal,
          command: 'object.exportOriginal',
          disabled: originalBlocked !== null,
          ...(originalTitle !== undefined ? { title: originalTitle } : {}),
        },
        {
          id: 'exportImages',
          label: t.menuItems.exportImages,
          command: 'object.exportImages',
          disabled: !canExportSelection,
        },
      ],
    },
    {
      id: 'text',
      label: t.menu.text,
      items: [
        { id: 'character', label: t.menuItems.character, command: 'text.character' },
        { id: 'paragraph', label: t.menuItems.paragraph, command: 'text.paragraph' },
        { id: 'sep1', label: '', separator: true },
        {
          id: 'recognizePage',
          label: t.menuItems.recognizePage,
          command: 'text.recognizePage',
          disabled: !editable || !host?.recognizePage,
        },
        {
          id: 'findRecognized',
          label: t.menuItems.findRecognized,
          command: 'text.findRecognized',
        },
      ],
    },
    {
      id: 'page',
      label: t.menu.page,
      items: [
        // 对页面面板里选中的页（没选过就是当前页）
        {
          id: 'insertBlankPage',
          label: t.menuItems.insertBlankPage,
          command: 'page.insertBlank',
          disabled: !pages.insertBlank || assembleBlocked !== null,
          ...(assembleBlocked !== null ? { title: assembleBlocked } : {}),
        },
        {
          id: 'insertPagesFromFile',
          label: t.menuItems.insertPagesFromFile,
          command: 'page.insertFile',
          disabled: !pages.insertFile || assembleBlocked !== null,
          ...(assembleBlocked !== null ? { title: assembleBlocked } : {}),
        },
        {
          id: 'deletePages',
          label: t.menuItems.deletePages,
          command: 'page.delete',
          disabled: !pages.delete,
        },
        { id: 'pageSep1', label: '', separator: true },
        {
          id: 'rotatePageRight',
          label: t.menuItems.rotatePageRight,
          command: 'page.rotateRight',
          disabled: !pages.rotate || assembleBlocked !== null,
          ...(assembleBlocked !== null ? { title: assembleBlocked } : {}),
        },
        {
          id: 'rotatePageLeft',
          label: t.menuItems.rotatePageLeft,
          command: 'page.rotateLeft',
          disabled: !pages.rotate || assembleBlocked !== null,
          ...(assembleBlocked !== null ? { title: assembleBlocked } : {}),
        },
        {
          id: 'rotatePageHalf',
          label: t.menuItems.rotatePageHalf,
          command: 'page.rotateHalf',
          disabled: !pages.rotate || assembleBlocked !== null,
          ...(assembleBlocked !== null ? { title: assembleBlocked } : {}),
        },
        {
          id: 'resetCrop',
          label: t.menuItems.resetCrop,
          command: 'page.resetCrop',
          disabled: !pages.resetCrop || assembleBlocked !== null,
          ...(assembleBlocked !== null ? { title: assembleBlocked } : {}),
        },
        {
          id: 'deskewPages',
          label: t.menuItems.deskewPages,
          command: 'page.deskew',
          disabled: !pages.deskew || deskewReason !== null,
          ...(deskewReason !== null ? { title: deskewReason } : {}),
        },
        { id: 'pageSep2', label: '', separator: true },
        {
          id: 'extractPages',
          label: t.menuItems.extractPages,
          command: 'page.extract',
          disabled: !pages.extract,
        },
        ...(host?.split
          ? ([
              {
                id: 'splitPages',
                label: t.menuItems.splitPages,
                command: 'page.split',
                disabled: !pages.split,
              },
            ] satisfies MenuItem[])
          : []),
      ],
    },
    {
      id: 'view',
      label: t.menu.view,
      items: [
        {
          id: 'zoomIn',
          label: t.menuItems.zoomIn,
          command: 'view.zoomIn',
          disabled: !zoomInAble,
        },
        {
          id: 'zoomOut',
          label: t.menuItems.zoomOut,
          command: 'view.zoomOut',
          disabled: !zoomOutAble,
        },
        {
          id: 'fitPage',
          label: t.menuItems.fitPage,
          command: 'view.fitPage',
          disabled: noDocument,
        },
        {
          id: 'actualSize',
          label: t.menuItems.actualSize,
          command: 'view.actualSize',
          disabled: noDocument,
        },
        { id: 'sep1', label: '', separator: true },
        { id: 'rulers', label: t.menuItems.rulers, command: 'view.toggleRulers' },
        { id: 'guides', label: t.menuItems.guides, command: 'view.toggleGuides' },
        { id: 'lockGuides', label: t.menuItems.lockGuides, command: 'view.lockGuides' },
        {
          id: 'clearGuides',
          label: t.menuItems.clearGuides,
          command: 'view.clearGuides',
          disabled: !hasGuides,
        },
        { id: 'grid', label: t.menuItems.grid, command: 'view.toggleGrid' },
        { id: 'snap', label: t.menuItems.snap, command: 'view.toggleSnap' },
        { id: 'snapTo', label: t.menuItems.snapTo, submenu: snapItems },
        {
          id: 'tabOrder',
          label: t.menuItems.showTabOrder,
          command: 'view.tabOrder',
          // 开着的时候底图被删了也得能关掉
          disabled: !overlayDocument && !showTabOrder,
        },
        ...(devTools
          ? [
              { id: 'sep2', label: '', separator: true },
              {
                id: 'frameStats',
                label: t.menuItems.frameStats,
                command: 'window.toggleFrameStats' as const,
              },
              {
                id: 'benchmark',
                label: t.menuItems.benchmark,
                command: 'window.benchmark' as const,
              },
            ]
          : []),
      ],
    },
    {
      id: 'window',
      label: t.menu.window,
      items: [
        ...WORKSPACE_IDS.map((id) => ({ id, label: workspaceLabel(id), workspace: id })),
        { id: 'sep1', label: '', separator: true },
        {
          id: 'resetWorkspace',
          label: t.menuItems.resetWorkspace,
          command: 'window.resetWorkspace',
        },
        {
          id: 'togglePanels',
          label: panelsHidden ? t.menuItems.showPanels : t.menuItems.hidePanels,
          command: 'window.togglePanels',
        },
        { id: 'sep2', label: '', separator: true },
        ...WINDOW_PANELS.map((id) => ({
          id: `${id}Panel`,
          label: t.panels[id],
          command: panelCommand(id),
          // 开着的打勾；组件面板只在展开着的时候打勾（藏着、折叠成图标条时点它是展开）
          toggled:
            !panelsHidden &&
            (id === 'components' ? componentMode === 'expanded' : openPanels.includes(id)),
        })),
      ],
    },
    {
      id: 'help',
      label: t.menu.help,
      items: [
        // 手册在安装目录里，由主进程打开；没有主进程时灰着
        {
          id: 'manual',
          label: t.menuItems.manual,
          command: 'help.manual',
          disabled: !host?.openManual,
        },
        // 导出诊断包要主进程写文件：没有宿主（浏览器里、测试）时灰着；“关于”用替身也能看
        {
          id: 'diagnostics',
          label: t.menuItems.diagnostics,
          command: 'help.diagnostics',
          disabled: !host?.diagnostics,
        },
        { id: 'sep1', label: '', separator: true },
        { id: 'about', label: t.menuItems.about, command: 'help.about' },
      ],
    },
  ];

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (barRef.current && !barRef.current.contains(event.target as Node)) setOpen(null);
    };
    // Esc 只收菜单。挂在捕获阶段，抢在外壳的全局监听之前拦住：不然同一下 Esc 还会取消画布上的选择、
    // 退出编组、取消自由变换。
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // 焦点在开着的子菜单那一块里：让子菜单自己收（见 submenu 的 onKeyDown，它也拦着不往外传）
      const wrap =
        event.target instanceof Element ? event.target.closest('.mg-submenu-wrap') : null;
      if (wrap?.querySelector('.mg-submenu')) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(null);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  /** 打开、收起一个菜单；子菜单总是从收起开始。 */
  const show = (id: string | null) => {
    setOpen(id);
    setOpenSub(null);
    // 文件菜单每次展开都重新读最近打开的文档
    if (id === 'file') setRecentList(null);
  };

  /** 变换中不能做的命令灰着。 */
  const isDisabled = (item: MenuItem) =>
    Boolean(item.disabled) ||
    (transforming && item.command !== undefined && !allowedWhileTransforming(item.command));

  const run = (item: MenuItem) => {
    setOpen(null);
    if (isDisabled(item)) return;
    if (item.onRun) {
      item.onRun();
      return;
    }
    if (item.workspace) {
      if (item.workspace !== workspace) commands.applyWorkspace(item.workspace);
      return;
    }
    switch (item.action) {
      case 'new':
        commands.openDocument('blank');
        return;
      case 'newContract':
        commands.openDocument('contract');
        return;
      case 'newBlob':
        commands.openDocument('billOfLading');
        return;
      case 'newLarge':
        commands.openDocument('large');
        return;
      case 'closeDocument':
        commands.closeActiveDocument();
        return;
      default:
        break;
    }
    if (item.command) commands.run(item.command);
  };

  const shortcut = (item: MenuItem): string | null => {
    const combo = item.command && shortcutMap.comboFor(item.command);
    return combo ? comboLabel(combo) : null;
  };

  const checked = (item: MenuItem): boolean => {
    if (item.checked !== undefined) return item.checked;
    if (item.toggled !== undefined) return item.toggled;
    if (item.workspace) return item.workspace === workspace;
    if (item.command === 'view.toggleRulers') return showRulers;
    const aid = item.command && viewAidChecked({ viewAids, guidesLocked }, item.command);
    if (aid !== undefined) return aid;
    if (item.command === 'window.toggleFrameStats') return showFrameStats;
    if (item.command === 'view.tabOrder') return showTabOrder;
    return false;
  };

  const radio = (item: MenuItem) => item.workspace !== undefined || item.checked !== undefined;
  const role = (item: MenuItem) => {
    if (radio(item)) return 'menuitemradio';
    return item.toggled === undefined ? 'menuitem' : 'menuitemcheckbox';
  };

  const entry = (item: MenuItem, onPointerEnter?: () => void) =>
    item.separator ? (
      <div key={item.id} className="mg-menu-sep" role="separator" />
    ) : (
      <button
        key={item.id}
        type="button"
        role={role(item)}
        aria-checked={role(item) === 'menuitem' ? undefined : checked(item)}
        className="mg-menu-item"
        disabled={isDisabled(item)}
        title={item.title}
        onClick={() => run(item)}
        onPointerEnter={onPointerEnter}
      >
        <span className="mg-menu-check">
          {checked(item) ? <Icon name="check" size={12} /> : null}
        </span>
        <span className="mg-menu-label">{item.label}</span>
        <span className="mg-menu-key">{shortcut(item)}</span>
      </button>
    );

  /** 子菜单：指针移上去、点一下、按右方向键打开；左方向键、Esc 收起，焦点回到父项。 */
  const submenu = (item: MenuItem, items: readonly MenuItem[]) => {
    const opened = openSub === item.id && !item.disabled;
    const expand = (focus: boolean, wrap: HTMLElement) => {
      if (item.disabled) return;
      flushSync(() => setOpenSub(item.id));
      if (focus) wrap.querySelector<HTMLButtonElement>('.mg-submenu button:enabled')?.focus();
    };
    return (
      <div
        key={item.id}
        className="mg-submenu-wrap"
        onPointerEnter={() => setOpenSub(item.disabled ? null : item.id)}
        onKeyDown={(event) => {
          const wrap = event.currentTarget;
          if (event.key === 'ArrowRight') expand(true, wrap);
          else if (event.key === 'ArrowLeft' || (event.key === 'Escape' && opened)) {
            setOpenSub(null);
            wrap.querySelector('button')?.focus();
          } else return;
          // 别让这几个键同时去挪画布上选中的对象、取消选择
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <button
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={opened}
          className="mg-menu-item"
          disabled={item.disabled}
          onClick={(event) => expand(event.detail === 0, event.currentTarget.parentElement!)}
        >
          <span className="mg-menu-check" />
          <span className="mg-menu-label">{item.label}</span>
          <span className="mg-menu-key">
            <Icon name="caretRight" size={12} />
          </span>
        </button>
        {opened ? (
          <div
            className={`mg-menu-popup mg-submenu${item.id === 'openRecent' ? ' mg-recent-menu' : ''}`}
            role="menu"
            aria-label={item.label}
          >
            {items.map((child) => entry(child))}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <header className="mg-menubar" ref={barRef}>
      <nav
        className="mg-menus"
        aria-label={t.app.name}
        onKeyDown={(event) => {
          // 菜单里的 Tab 用于移动焦点，避免触发编辑器的面板快捷键。
          if (event.key === 'Tab') event.stopPropagation();
        }}
      >
        {menus.map((menu) => (
          <div key={menu.id} className="mg-menu-wrap">
            <button
              type="button"
              className={`mg-menu${open === menu.id ? ' mg-open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={open === menu.id}
              onClick={() => show(open === menu.id ? null : menu.id)}
              onPointerEnter={() => {
                if (open && open !== menu.id) show(menu.id);
              }}
            >
              {menu.label}
            </button>
            {open === menu.id ? (
              <div className="mg-menu-popup" role="menu">
                {menu.items.map((item) =>
                  item.submenu ? submenu(item, item.submenu) : entry(item, () => setOpenSub(null)),
                )}
              </div>
            ) : null}
          </div>
        ))}
      </nav>
    </header>
  );
}
