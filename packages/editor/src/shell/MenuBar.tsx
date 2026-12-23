import { useEffect, useRef, useState } from 'react';
import { Icon } from '@magpdf/ui';
import { hasBackdrop } from '../document/fieldOrder';
import { t } from '../i18n';
import { planClip, planRelease } from '../store/clipEdit';
import { copyBlocked, cutBlocked } from '../store/clipboard';
import { optimizeBlockedReason, useEditorStore } from '../store/editorStore';
import { exportableSelection } from '../store/exportSelection';
import { explodableSelection } from '../store/formExplode';
import { groupBlocked, hasLockedObject, ungroupBlocked } from '../store/grouping';
import { editableImageSelection } from '../store/imageEdit';
import type { CommandId } from '../tools/shortcuts';
import { defaultShortcutMap } from '../tools/shortcuts';
import type { WorkspaceId } from '../workspace/workspaceTypes';
import { WORKSPACE_IDS, workspaceLabel } from '../workspace/workspaces';
import { useEditorHost } from './editorHost';
import { pageAbilities } from './pageActions';
import { useShellCommands } from './shellContext';

interface MenuItem {
  readonly id: string;
  readonly label: string;
  readonly command?: CommandId;
  readonly action?: 'new' | 'newContract' | 'newBlob' | 'newLarge' | 'closeDocument';
  readonly workspace?: WorkspaceId;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  /** 悬停时说的话，比如灰着的原因 */
  readonly title?: string;
  readonly separator?: boolean;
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
}

/** 应用菜单栏。窗口控制由 Windows 系统标题栏提供。 */
export function MenuBar({ workspace, showRulers, showFrameStats }: MenuBarProps) {
  const commands = useShellCommands();
  const [open, setOpen] = useState<string | null>(null);
  const barRef = useRef<HTMLElement>(null);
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
  const canUndo = editable && historyAt > 0;
  const canRedo = editable && historyAt < historyLength - 1;
  const canSave = editable && Boolean(host?.saveDocument);
  // 已签名、加了密的文档做不了优化保存（打开时文档信息里就说了）：灰着，悬停写原因
  const optimizeBlocked = useEditorStore((s) =>
    optimizeBlockedReason(activeDocumentId ? s.documents[activeDocumentId] : undefined),
  );
  const pages = pageAbilities(host, activeDocumentId);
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
  // 拆开内容组：选中的正好是一个内容组，并且它能拆（不是组件，没锁定，所在的页不是只能叠加内容）
  const canExplode = useEditorStore(
    (s) =>
      explodableSelection(activeDocumentId ? s.documents[activeDocumentId] : undefined, editor) !==
      null,
  );
  // 复制、剪切：同样不能做时灰着，原因见 store/clipboard（什么也没选时是空串，不写悬停说明）
  const copyReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return copyBlocked(doc, doc?.selection ?? [], editor);
  });
  const cutReason = useEditorStore((s) => {
    const doc = activeDocumentId ? s.documents[activeDocumentId] : undefined;
    return cutBlocked(doc, doc?.selection ?? [], editor);
  });
  // 粘贴什么在读系统剪贴板时才知道：这份文档能往里贴就能点
  const canPaste = Boolean(editor?.pasteObjects);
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
        { id: 'close', label: t.menuItems.close, action: 'closeDocument', command: 'file.close' },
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
          disabled: !canPaste,
        },
        {
          id: 'pasteInPlace',
          label: t.menuItems.pasteInPlace,
          command: 'edit.pasteInPlace',
          disabled: !canPaste,
        },
        { id: 'delete', label: t.menuItems.delete, command: 'edit.delete' },
        { id: 'sep2', label: '', separator: true },
        { id: 'selectAll', label: t.menuItems.selectAll, command: 'edit.selectAll' },
        { id: 'deselect', label: t.menuItems.deselect, command: 'edit.deselect' },
        { id: 'sep3', label: '', separator: true },
        { id: 'preferences', label: t.menuItems.preferences, command: 'edit.preferences' },
      ],
    },
    {
      id: 'object',
      label: t.menu.object,
      items: [
        { id: 'freeTransform', label: t.menuItems.freeTransform, disabled: true },
        {
          id: 'duplicate',
          label: t.menuItems.duplicate,
          command: 'object.duplicate',
          disabled: copyReason !== null,
          ...(copyReason ? { title: copyReason } : {}),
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
        },
        { id: 'sep2', label: '', separator: true },
        {
          id: 'bringToFront',
          label: t.menuItems.bringToFront,
          command: 'object.bringToFront',
          disabled: !canReorder,
        },
        {
          id: 'bringForward',
          label: t.menuItems.bringForward,
          command: 'object.bringForward',
          disabled: !canReorder,
        },
        {
          id: 'sendBackward',
          label: t.menuItems.sendBackward,
          command: 'object.sendBackward',
          disabled: !canReorder,
        },
        {
          id: 'sendToBack',
          label: t.menuItems.sendToBack,
          command: 'object.sendToBack',
          disabled: !canReorder,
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
        },
        {
          id: 'replaceImage',
          label: t.menuItems.replaceImage,
          command: 'object.replaceImage',
          disabled: !canEditSelectedImage,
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
          disabled: !pages.insertBlank,
        },
        {
          id: 'insertPagesFromFile',
          label: t.menuItems.insertPagesFromFile,
          command: 'page.insertFile',
          disabled: !pages.insertFile,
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
          disabled: !pages.rotate,
        },
        {
          id: 'rotatePageLeft',
          label: t.menuItems.rotatePageLeft,
          command: 'page.rotateLeft',
          disabled: !pages.rotate,
        },
        {
          id: 'rotatePageHalf',
          label: t.menuItems.rotatePageHalf,
          command: 'page.rotateHalf',
          disabled: !pages.rotate,
        },
        {
          id: 'resetCrop',
          label: t.menuItems.resetCrop,
          command: 'page.resetCrop',
          disabled: !pages.resetCrop,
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
        { id: 'zoomIn', label: t.menuItems.zoomIn, command: 'view.zoomIn' },
        { id: 'zoomOut', label: t.menuItems.zoomOut, command: 'view.zoomOut' },
        { id: 'fitPage', label: t.menuItems.fitPage, command: 'view.fitPage' },
        { id: 'actualSize', label: t.menuItems.actualSize, command: 'view.actualSize' },
        { id: 'sep1', label: '', separator: true },
        { id: 'rulers', label: t.menuItems.rulers, command: 'view.toggleRulers' },
        { id: 'guides', label: t.menuItems.guides, disabled: true },
        { id: 'grid', label: t.menuItems.grid, disabled: true },
        {
          id: 'tabOrder',
          label: t.menuItems.showTabOrder,
          command: 'view.tabOrder',
          // 开着的时候底图被删了也得能关掉
          disabled: !overlayDocument && !showTabOrder,
        },
        { id: 'sep2', label: '', separator: true },
        { id: 'frameStats', label: t.menuItems.frameStats, command: 'window.toggleFrameStats' },
        { id: 'benchmark', label: t.menuItems.benchmark, command: 'window.benchmark' },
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
        { id: 'togglePanels', label: t.menuItems.componentsPanel, command: 'window.togglePanels' },
        { id: 'fontsPanel', label: t.menuItems.fontsPanel, command: 'window.fontsPanel' },
        { id: 'fillPanel', label: t.menuItems.fillPanel, command: 'window.fillPanel' },
      ],
    },
    {
      id: 'help',
      label: t.menu.help,
      items: [
        { id: 'manual', label: t.menuItems.manual, disabled: true },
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
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(null);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const run = (item: MenuItem) => {
    setOpen(null);
    if (item.disabled) return;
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
    if (!item.command) return null;
    const combo = defaultShortcutMap.comboFor(item.command);
    if (!combo) return null;
    return combo
      .replace('Ctrl+', 'Ctrl+')
      .replace('Arrow', '↑')
      .replace('Left', '←')
      .replace('Right', '→')
      .replace('Up', '↑')
      .replace('Down', '↓');
  };

  const checked = (item: MenuItem): boolean => {
    if (item.workspace) return item.workspace === workspace;
    if (item.command === 'view.toggleRulers') return showRulers;
    if (item.command === 'window.toggleFrameStats') return showFrameStats;
    if (item.command === 'view.tabOrder') return showTabOrder;
    return false;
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
              onClick={() => setOpen(open === menu.id ? null : menu.id)}
              onPointerEnter={() => {
                if (open) setOpen(menu.id);
              }}
            >
              {menu.label}
            </button>
            {open === menu.id ? (
              <div className="mg-menu-popup" role="menu">
                {menu.items.map((item) =>
                  item.separator ? (
                    <div key={item.id} className="mg-menu-sep" role="separator" />
                  ) : (
                    <button
                      key={item.id}
                      type="button"
                      role={item.workspace ? 'menuitemradio' : 'menuitem'}
                      aria-checked={item.workspace ? checked(item) : undefined}
                      className="mg-menu-item"
                      disabled={item.disabled}
                      title={item.title}
                      onClick={() => run(item)}
                    >
                      <span className="mg-menu-check">
                        {checked(item) ? <Icon name="check" size={12} /> : null}
                      </span>
                      <span className="mg-menu-label">{item.label}</span>
                      <span className="mg-menu-key">{shortcut(item)}</span>
                    </button>
                  ),
                )}
              </div>
            ) : null}
          </div>
        ))}
      </nav>
    </header>
  );
}
