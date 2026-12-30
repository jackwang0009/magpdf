import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { DockviewApi, IDockviewPanel } from 'dockview-react';
import type { OverlayBase } from '@magpdf/protocol';
import { applyTheme, cssVar } from '@magpdf/ui';
import { runBenchmark } from '../canvas/benchmark';
import type { BenchmarkResult } from '../canvas/benchmark';
import { canvasRegistry } from '../canvas/canvasController';
import { IMAGE_FILE_ACCEPT } from '../document/imageFile';
import { createMockDocument } from '../document/mockDocument';
import { hasBackdrop } from '../document/fieldOrder';
import { overflowingNames } from '../document/fillFields';
import { nextShape } from '../document/shapes';
import { pageNeedle } from '../document/textSearch';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import { refusedForAnnots } from '../store/annots';
import { watchSelectedBarcode } from '../store/barcodeReads';
import { cutNow } from '../store/clipboard';
import { deleteNow } from '../store/deleteRequest';
import {
  editorStore,
  findObject,
  optimizeBlockedReason,
  shownFontSize,
  shownTheme,
  transformActive,
} from '../store/editorStore';
import type { EditorStore, ImageCropTarget } from '../store/editorStore';
import { exportableSelection, openExportImages } from '../store/exportSelection';
import { findRegistry } from '../store/findSession';
import { hiddenPerPage } from '../store/hiddenObjects';
import { noPrintOnPage } from '../store/noPrint';
import {
  exportOriginalBlocked,
  exportOriginalImage,
  originalsAvailable,
} from '../store/exportOriginal';
import { editableImageSelection, replaceImage } from '../store/imageEdit';
import { scanNumbers } from '../store/numberCheck';
import { lowQualityPrint, permitted } from '../store/pageAccess';
import { runViewAidCommand } from '../store/viewAidCommands';
import type { CommandId } from '../tools/shortcuts';
import { allowedWhileTransforming, isTextInputTarget } from '../tools/shortcuts';
import type { ToolId } from '../tools/tools';
import { isBrowserCombo, isTypingKey, resolveKey } from '../tools/userShortcuts';
import type { PanelId, WorkspaceId, WorkspaceLayout } from '../workspace/workspaceTypes';
import {
  panelOfCommand,
  RIGHT_BOTTOM_GROUP_ID,
  RIGHT_TOP_GROUP_ID,
} from '../workspace/workspaceTypes';
import {
  builtinWorkspace,
  loadCurrentWorkspaceId,
  loadWorkspace,
  panelTitle,
  resetWorkspace as clearSavedWorkspace,
  saveCurrentWorkspaceId,
  saveWorkspace,
} from '../workspace/workspaces';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { BarcodeCheckDialog } from './BarcodeCheckDialog';
import { holdsBrowserShortcut } from './browserShortcuts';
import { CanvasContextMenu } from './CanvasContextMenu';
import { BenchmarkDialog, NoticeDialog, RecoveryDialog, UnsavedDialog } from './Dialogs';
import type { ShellNotice } from './Dialogs';
import { RecentDocumentsContext, useRecentDocumentsModel } from './recentDocuments';
import { AboutDialog } from './AboutDialog';
import { DiagnosticsDialog } from './DiagnosticsDialog';
import { DocumentPasswordDialog } from './DocumentPasswordDialog';
import { formatSize } from './formatSize';
import { mockAboutHost } from './mockDiagnostics';
import { EditorHostContext } from './editorHost';
import type {
  BarcodeIssueReport,
  EditorHost,
  PasswordRequest,
  RecoverableDocument,
  TemplateImportResult,
} from './editorHost';
import { ExportImagesDialog } from './ExportImagesDialog';
import {
  loadComponentGroups,
  loadRecentComponents,
  saveComponentGroups,
  saveRecentComponents,
} from './componentPrefs';
import { loadExportPrefs, saveExportPrefs } from './exportPrefs';
import { loadShapeSettings, saveShapeSettings } from './shapePrefs';
import { loadTransformPrefs, saveTransformPrefs } from './transformPrefs';
import { loadViewAidPrefs, saveViewAidPrefs } from './viewAidPrefs';
import type { ExportPrefs } from './exportPrefs';
import { FileDropOverlay } from './FileDropOverlay';
import { ImageCropDialog } from './ImageCropDialog';
import { MenuBar } from './MenuBar';
import {
  deletePages,
  deskewPages,
  extractPages,
  insertBlankPage,
  insertPagesFromFile,
  resetCropBox,
  rotatePages,
  selectedPages,
} from './pageActions';
import type { PageTarget } from './pageActions';
import { OptionsBar } from './OptionsBar';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';
import { StatusBar } from './StatusBar';
import { BatchDialog } from './BatchDialog';
import { OverlayDialog } from './OverlayDialog';
import { PrintDialog } from './PrintDialog';
import { SeamDeleteDialog } from './SeamDeleteDialog';
import { ImposeDialog } from './ImposeDialog';
import { SplitDialog } from './SplitDialog';
import type { PageSize } from './splitGrid';
import { storedStatus } from './templateCheckRows';
import { NewPdfDialog, StoreTemplateDialog, TemplateLibraryDialog } from './TemplateDialogs';
import type { TemplateGroup } from './TemplateBrowserDialog';
import { Toolbar, ToolbarSwatches } from './Toolbar';
import { Workbench } from './Workbench';
import { builtinCounts, documentPreset } from './presets';
import { GuidePositionDialog } from './GuideDialog';
import { PreferencesDialog } from './PreferencesDialog';
import { loadSettings, localSettingsHost } from './settings';
import { writeSystemClipboard } from './systemClipboard';
import { useClipboard } from './useClipboard';
import { useFileDrop } from './useFileDrop';
import { useHiddenSave } from './useHiddenSave';
import type { HiddenPlan } from './useHiddenSave';
import { RIGHT_GROUP, captureWorkspace, revealGroup } from './workbenchState';

/** 打开时放进右侧上面那一组（和属性面板一起）的面板；别的放下面那一组。 */
const TOP_GROUP_PANELS: ReadonlySet<PanelId> = new Set([
  'fill',
  'properties',
  'character',
  'paragraph',
  'swatches',
]);

/** 翻到另一份文档的某一页时，等它的画布挂上：隔多久看一次（ms）、最多看几次。 */
const CANVAS_RETRY_MS = 50;
const CANVAS_RETRIES = 20;

export interface EditorShellProps {
  readonly store?: EditorStore;
  /** 工作区持久化；不传时不保存（测试、嵌入用） */
  readonly storage?: WorkspaceStorage | null;
  readonly initialWorkspace?: WorkspaceId;
  /** 是否在挂载时打开示例文档（默认打开「合同.pdf」与「提单.pdf」） */
  readonly demoDocuments?: boolean;
  /**
   * 宿主：真实文档从这里打开，瓦片也找它要（桌面应用里是接着引擎的 EngineSession）。
   * 不给的话「打开」开的是模拟文档。
   */
  readonly host?: EditorHost;
  /**
   * 开发版：菜单和状态栏上多出“帧时间统计”“运行性能基准”。由装外壳的应用按自己的构建方式给
   * （打包出来的程序不给）；和下面 `window.__magpdf` 用的 `isDevBuild()` 是两回事。
   */
  readonly devTools?: boolean;
}

function browserStorage(): WorkspaceStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function fallbackSize(): { width: number; height: number } {
  return { width: 1440, height: 900 };
}

/**
 * 编辑器外壳（方案 8.2）：
 * 菜单栏 28 / 顶部工具栏与选项栏 36（同一行：7 个工具横排 + 工具选项，填充/描边色块在行尾）/ 工作台（组件面板 240 + 文档标签 28 + 画布 + 右侧停靠 280）/ 状态栏 22。
 * 工具栏是外壳的普通横条，不再是 dockview 浮动面板。
 */
export function EditorShell({
  store = editorStore,
  storage,
  initialWorkspace,
  demoDocuments = true,
  host,
  devTools = false,
}: EditorShellProps) {
  const persist = storage === undefined ? browserStorage() : storage;
  const rootRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<WorkspaceLayout>(() => {
    const id = initialWorkspace ?? (persist ? loadCurrentWorkspaceId(persist) : 'freight');
    return (persist ? loadWorkspace(persist, id) : null) ?? builtinWorkspace(id, fallbackSize());
  });
  const workspaceId = layout.id;
  const apiRef = useRef<DockviewApi | null>(null);
  const [benchmark, setBenchmark] = useState<{ result: BenchmarkResult | null; running: boolean }>({
    result: null,
    running: false,
  });
  // 偏好设置：桌面应用里找主进程（settings.json），没有宿主时存在本地存储
  const settingsHost = useMemo(
    () => host?.settings ?? (persist ? localSettingsHost(persist) : null),
    [host, persist],
  );
  useEffect(
    () => (settingsHost ? loadSettings(store, settingsHost, persist) : undefined),
    [store, settingsHost, persist],
  );
  // 界面颜色、字号（方案 8.3）：现在用的那一档（含偏好设置里试看的）写成根节点上的 CSS 变量，弹在外壳外面的
  // 菜单、对话框一样跟着变；画布自己从 store 取
  const theme = useStoreValue(store, shownTheme);
  const fontSize = useStoreValue(store, shownFontSize);
  useLayoutEffect(() => applyTheme(document.documentElement, theme, fontSize), [theme, fontSize]);
  // 形状工具上次用的样子：启动时读进来，改了就记下
  useEffect(() => {
    if (!persist) return undefined;
    store.getState().setShapeSettings(loadShapeSettings(persist));
    return store.subscribe((state, previous) => {
      if (state.shapeSettings !== previous.shapeSettings) {
        saveShapeSettings(persist, state.shapeSettings);
      }
    });
  }, [store, persist]);
  // 框选方式、对齐到哪、等比这几个开关也记着
  useEffect(() => {
    if (!persist) return undefined;
    const saved = loadTransformPrefs(persist);
    const state = store.getState();
    state.setToolOptions({ marqueeMode: saved.marqueeMode });
    state.setAlignTo(saved.alignTo);
    state.setLockRatio(saved.lockRatio);
    return store.subscribe((next, previous) => {
      const { marqueeMode } = next.toolOptions;
      if (
        marqueeMode !== previous.toolOptions.marqueeMode ||
        next.alignTo !== previous.alignTo ||
        next.lockRatio !== previous.lockRatio
      ) {
        const { alignTo, lockRatio } = next;
        saveTransformPrefs(persist, { marqueeMode, alignTo, lockRatio });
      }
    });
  }, [store, persist]);
  // 吸附、参考线、网格的开关和网格间距也记着
  useEffect(() => {
    if (!persist) return undefined;
    store.getState().setViewAids(loadViewAidPrefs(persist));
    return store.subscribe((next, previous) => {
      if (next.viewAids !== previous.viewAids) saveViewAidPrefs(persist, next.viewAids);
    });
  }, [store, persist]);
  // 组件面板的“最近使用”和分类开合。放在外壳里记：面板关着、折叠成图标条时用过的也要记上
  useEffect(() => {
    if (!persist) return undefined;
    store
      .getState()
      .restoreComponentPrefs(loadRecentComponents(persist), loadComponentGroups(persist));
    return store.subscribe((next, previous) => {
      if (next.recentComponents !== previous.recentComponents) {
        saveRecentComponents(persist, next.recentComponents);
      }
      if (next.componentGroupsOpen !== previous.componentGroupsOpen) {
        saveComponentGroups(persist, next.componentGroupsOpen);
      }
    });
  }, [store, persist]);
  // 选中对象时读它的条码，属性面板和图层面板显示（《交互设计》4.2、4.3）
  useEffect(
    () => (host ? watchSelectedBarcode(store, (id) => host.documentEditor(id)) : undefined),
    [store, host],
  );
  // 空闲时按页查原有文字里的箱号、空运单号，先查看得见的页；画面还没画完时让路
  useEffect(
    () =>
      host
        ? scanNumbers(store, (id) => host.documentEditor(id), {
            busy: (id) => canvasRegistry.get(id)?.upToDate === false,
            visiblePages: (id) => canvasRegistry.get(id)?.visiblePageIndexes ?? [],
          })
        : undefined,
    [store, host],
  );
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  /** 关于对话框开着没有 */
  const [aboutOpen, setAboutOpen] = useState(false);
  /** 导出诊断包对话框：要附的文档（只有引擎打开的文档能附）和它有没有没保存的修改；没开时是 null */
  const [diagnosticsTarget, setDiagnosticsTarget] = useState<{
    readonly documentId: string | null;
    readonly unsaved: boolean;
  } | null>(null);
  const settings = useStoreValue(store, (s) => s.settings);
  /** 做某件事要先输权限密码（方案 9.4，见 `store/pageAccess` 的 `permitted`）；没有时是 null */
  const permissionRequest = useStoreValue(store, (s) => s.permissionRequest);
  const permissionName = useStoreValue(store, (s) =>
    s.permissionRequest ? s.documents[s.permissionRequest.documentId]?.snapshot.name : undefined,
  );
  /** 密码输对了、框收起来以后接着做的那一步 */
  const pendingResume = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (permissionRequest !== null) return;
    const resume = pendingResume.current;
    pendingResume.current = null;
    resume?.();
  }, [permissionRequest]);
  /** 删骑缝章的分片时要问用户的事（只删选中的，还是整枚都删）；没有时是 null */
  const seamDelete = useStoreValue(store, (s) => s.seamDeleteQuestion);
  /** 回答了删骑缝章的问题：撤掉问题，再照回答删（剪切时问的照回答剪切）。 */
  const answerSeamDelete = (withSeamGroup: boolean) => {
    const question = store.getState().seamDeleteQuestion;
    store.getState().setSeamDeleteQuestion(null);
    if (!question) return;
    const { documentId, ids, cut } = question;
    const editor = host?.documentEditor(documentId);
    if (cut) cutNow(store, documentId, ids, editor, withSeamGroup, writeSystemClipboard);
    else deleteNow(store, documentId, ids, editor, withSeamGroup);
  };
  /** 等着给用户看的提示，一次显示一条 */
  const [notices, setNotices] = useState<readonly ShellNotice[]>([]);
  useEffect(() => {
    if (!host) return undefined;
    return host.onNotice((notice) => setNotices((pending) => [...pending, notice]));
  }, [host]);
  const notify = useCallback(
    (notice: ShellNotice) => setNotices((pending) => [...pending, notice]),
    [],
  );
  const notifyError = useCallback(
    (message: string) => notify({ kind: 'error', message }),
    [notify],
  );
  // 启动页和文件菜单里的最近打开的文档
  const recentDocuments = useRecentDocumentsModel(host?.recent, notify);
  // 保存时还有隐藏的对象要先问（《交互设计》2.3）
  const { guard: hiddenSave, dialog: hiddenSaveDialog } = useHiddenSave(store, host, notifyError);
  // 把 PDF 拖进窗口打开（《用户手册》第 4 节）：整个窗口收文件的拖动，没打开的文件合成一条提示
  const fileDropActive = useFileDrop(host, (notice) =>
    setNotices((pending) => [...pending, notice]),
  );
  /** 拆分之后自动检查条码查出了问题，等着给用户看的结果；没有时是 null */
  const [barcodeReport, setBarcodeReport] = useState<BarcodeIssueReport | null>(null);
  useEffect(() => {
    if (!host?.onBarcodeIssues) return undefined;
    return host.onBarcodeIssues((report) => setBarcodeReport(report));
  }, [host]);
  /** 上次没有正常退出时开着的文档，等用户答复；没有时是 null */
  const [recoverable, setRecoverable] = useState<readonly RecoverableDocument[] | null>(null);
  /** 有没有可恢复的文档问过了：没问完先不问密码，免得两个框叠在一起 */
  const [recoveryChecked, setRecoveryChecked] = useState(!host?.recovery);
  /** 有打开密码、等着问密码的文档（《交互设计》6.9），按来的先后一份一份问 */
  const [passwordRequests, setPasswordRequests] = useState<readonly PasswordRequest[]>([]);
  useEffect(() => {
    if (!host?.passwords) return undefined;
    return host.passwords.subscribe((request) =>
      setPasswordRequests((waiting) =>
        waiting.some((other) => other.token === request.token) ? waiting : [...waiting, request],
      ),
    );
  }, [host]);
  const passwordAnswered = useCallback(
    (token: number) =>
      setPasswordRequests((waiting) => waiting.filter((request) => request.token !== token)),
    [],
  );
  /** 正在批量生成对话框里的文档；没开时是 null */
  const [batchDocument, setBatchDocument] = useState<string | null>(null);
  /** 按网格拆分对话框：哪份文档的哪几页（打开时的页面尺寸、取第一页缩略图）；没开时是 null */
  const [splitTarget, setSplitTarget] = useState<{
    readonly id: string;
    readonly pages: readonly number[];
    readonly sizes: readonly PageSize[];
    readonly thumbnail?: (width: number, height: number) => Promise<string | null>;
  } | null>(null);
  /** 拼版对话框：哪份文档（打开时页面面板里选中的页、每页的尺寸、取缩略图）；没开时是 null */
  const [imposeTarget, setImposeTarget] = useState<{
    readonly id: string;
    readonly selected: readonly number[];
    readonly sizes: readonly PageSize[];
    readonly thumbnail?: (page: number, width: number, height: number) => Promise<string | null>;
  } | null>(null);
  /**
   * 打印对话框：哪份文档（打开时的页数、当前页、页面面板里选中的页、每页的尺寸）；没开时是 null。
   * 上次用的打印机记在 `lastPrinter` 里，这次运行期间下次打开先选它。
   */
  const [printTarget, setPrintTarget] = useState<{
    readonly id: string;
    readonly pageCount: number;
    readonly currentPage: number;
    readonly selected: readonly number[];
    readonly sizes: readonly PageSize[];
    readonly formFields: boolean;
  } | null>(null);
  const lastPrinter = useRef<string | null>(null);
  // 导出为图片对话框对着什么（记在 store 里：右键菜单、图层面板也能开）。上次用的格式、分辨率、质量记在
  // `exportPrefs` 和本地存储里。
  const exportTarget = useStoreValue(store, (s) => s.exportTarget);
  const canvasMenu = useStoreValue(store, (s) => s.canvasMenu);
  const guideDialog = useStoreValue(store, (s) => s.guideDialog);
  const exportPrefs = useRef<ExportPrefs | null>(null);
  // 裁剪图片对话框对着哪张图（记在 store 里：属性面板、图层面板也能开）
  const imageCropTarget = useStoreValue(store, (s) => s.imageCropTarget);
  // 图没了（撤销、关了标签页）就收起对话框，之后重做回来也不再弹出
  useEffect(
    () =>
      store.subscribe((state) => {
        const target = state.imageCropTarget;
        if (!target) return;
        const document = state.documents[target.documentId];
        if (!document || !findObject(document, target.objectId)) state.setImageCropTarget(null);
      }),
    [store],
  );
  // 替换图片：点菜单时记下要换哪张，弹系统的选文件框
  const replaceInput = useRef<HTMLInputElement>(null);
  const replaceTarget = useRef<ImageCropTarget | null>(null);
  const [templateDialog, setTemplateDialog] = useState<
    | { readonly mode: 'new'; readonly group?: TemplateGroup }
    | { readonly mode: 'library'; readonly imported?: TemplateImportResult }
    | { readonly mode: 'store'; readonly id: string; readonly name: string }
    | null
  >(null);
  /** “存储为模板”上次存到哪里（共享文件夹编号；null 是“我的模板”），这次运行里记着 */
  const lastTemplateFolder = useRef<string | null>(null);
  /** “导入模板…”的系统对话框还开着时，不再弹第二个 */
  const importingTemplates = useRef(false);
  // 套打模板：系统对话框里选好底图之后，才弹出裁剪、校正的对话框。`pickingBase` 防止系统对话框还没返回时
  // 又点一次菜单
  const [overlayBase, setOverlayBase] = useState<OverlayBase | null>(null);
  const pickingBase = useRef(false);
  useEffect(() => {
    const recovery = host?.recovery;
    if (!recovery) return undefined;
    let cancelled = false;
    recovery
      .list()
      .then((documents) => {
        if (!cancelled && documents.length > 0) setRecoverable(documents);
      })
      .catch((error: unknown) => console.warn('取可恢复的文档失败', error))
      .finally(() => {
        if (!cancelled) setRecoveryChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [host]);
  const resolveRecovery = useCallback(
    (ids: readonly string[]) => {
      setRecoverable(null);
      host?.recovery?.resolve(ids).catch((error: unknown) => {
        const message = format(t.recovery.failed, { reason: describeError(error) });
        setNotices((pending) => [...pending, { kind: 'error', message }]);
      });
    },
    [host],
  );

  /** 翻到某份文档的某一页（条码检查的问题清单里点了一行）：切到那份文档，当前页和画布都跟过去。 */
  const showPage = useCallback(
    (documentId: string, page: number) => {
      const state = store.getState();
      if (!state.documents[documentId]) return;
      state.activateDocument(documentId);
      state.setCurrentPage(documentId, page);
      // 刚切过来的文档，画布要等 dockview 把它渲染出来才挂上：挂上了就滚过去，最多等 1 秒
      const scroll = (triesLeft: number) => {
        const controller = canvasRegistry.get(documentId);
        if (controller) controller.scrollToPage(page);
        else if (triesLeft > 0) setTimeout(() => scroll(triesLeft - 1), CANVAS_RETRY_MS);
      };
      scroll(CANVAS_RETRIES);
    },
    [store],
  );

  /**
   * 等用户答复“要不要保存”的关闭（《交互设计》9.1）：要关的文档、其中有没保存的修改的那几份、是不是退出程序。
   * 只有宿主打开的文档才问：模拟文档存不了，问了也没用。
   */
  const [closing, setClosing] = useState<{
    readonly ids: readonly string[];
    readonly unsaved: readonly string[];
    readonly exit: boolean;
  } | null>(null);
  const closingRef = useRef(closing);
  closingRef.current = closing;
  const [closingBusy, setClosingBusy] = useState(false);
  /** 关闭前保存时在问隐藏的对象：“要不要保存”那个框先收起来 */
  const [askingHidden, setAskingHidden] = useState(false);
  const checkingClose = useRef(false);

  const closePanel = useCallback(
    (id: string) => {
      const panel = apiRef.current?.getPanel(`doc:${id}`);
      if (panel) panel.api.close();
      else store.getState().closeDocument(id);
    },
    [store],
  );

  const finishClose = useCallback(
    (ids: readonly string[], exit: boolean) => {
      setClosing(null);
      if (exit) {
        host?.exit?.();
        return;
      }
      for (const id of ids) closePanel(id);
    },
    [host, closePanel],
  );

  /** 关掉这几份文档（`exit` 为真时是关掉整个程序）；有没保存的修改就先问。 */
  const requestClose = useCallback(
    async (ids: readonly string[], exit: boolean) => {
      if (checkingClose.current || closingRef.current || hiddenSave.busy()) return;
      checkingClose.current = true;
      try {
        // 面板的输入框里写了一半的失焦时才交（点窗口的关闭按钮、Alt+F4 时不会自己失焦），先让它失焦。
        // 画布上的编辑框在下面提交，对话框里的输入框不管
        const active = document.activeElement;
        if (
          active instanceof HTMLElement &&
          !active.classList.contains('mg-canvas-text-edit') &&
          !active.closest('[role="dialog"], dialog')
        ) {
          active.blur();
        }
        for (const id of ids) canvasRegistry.get(id)?.commitTextEdit();
        // 点关闭按钮会让原位输入框失焦，改字命令可能刚排入队列，未保存标记还没更新。
        if (host?.waitForEdits) await Promise.all(ids.map((id) => host.waitForEdits?.(id)));
        const unsaved = ids.filter(
          (id) =>
            Boolean(host?.saveDocument && host.documentEditor(id)) &&
            store.getState().documents[id]?.snapshot.dirty,
        );
        if (unsaved.length === 0) finishClose(ids, exit);
        else setClosing({ ids, unsaved, exit });
      } finally {
        checkingClose.current = false;
      }
    },
    [host, store, finishClose, hiddenSave],
  );

  /**
   * 对话框里点了“保存”：一份一份存，有一份没存成就停下（出错的提示由宿主弹），文档都不关。还有隐藏对象的文档
   * 先挨个问清楚，全问完了才动手：问到一半点“取消”等于没点“保存”，什么都没改、没存。
   */
  const saveThenClose = useCallback(async () => {
    const pending = closingRef.current;
    if (!pending || !host?.saveDocument) return;
    const plans = new Map<string, HiddenPlan>();
    const hiding = pending.unsaved.filter((id) => hiddenSave.needed(id));
    if (hiding.length > 0) {
      setAskingHidden(true);
      for (const id of hiding) {
        const plan = await hiddenSave.ask(id);
        if (!plan) {
          setAskingHidden(false);
          return;
        }
        plans.set(id, plan);
      }
    }
    setClosingBusy(true);
    setAskingHidden(false);
    for (const id of pending.unsaved) {
      const plan = plans.get(id);
      const ready = !plan || (await hiddenSave.apply(id, plan));
      if (!ready || !(await host.saveDocument(id, false))) {
        setClosingBusy(false);
        setClosing(null);
        return;
      }
    }
    setClosingBusy(false);
    finishClose(pending.ids, pending.exit);
  }, [host, finishClose, hiddenSave]);

  /** 存之前：还有隐藏的对象时先问过、照回答做完，再 `save`。问到一半取消、删不掉就不存。 */
  const askHiddenThenSave = useCallback(
    (id: string, save: () => Promise<unknown>) => {
      if (hiddenSave.busy()) return;
      if (!hiddenSave.needed(id)) {
        void save();
        return;
      }
      void hiddenSave.ask(id).then(async (plan) => {
        if (plan && (await hiddenSave.apply(id, plan))) await save();
      });
    },
    [hiddenSave],
  );

  /** 保存或另存为。 */
  const saveDocument = useCallback(
    (id: string, saveAs: boolean) => {
      if (!host?.saveDocument) return;
      askHiddenThenSave(id, () => host.saveDocument!(id, saveAs));
    },
    [host, askHiddenThenSave],
  );

  /** 优化保存：存出去的是另一份文件，里面同样带着隐藏的对象，所以和另存为一样先问。 */
  const optimizeSave = useCallback(
    (id: string) => {
      if (!host?.optimizeSave) return;
      askHiddenThenSave(id, () => host.optimizeSave!(id));
    },
    [host, askHiddenThenSave],
  );

  // 用户点了窗口的关闭按钮：问过要不要保存再让宿主关
  useEffect(() => {
    if (!host?.onExitRequest) return undefined;
    return host.onExitRequest(() => void requestClose(store.getState().documentOrder, true));
  }, [host, store, requestClose]);

  // 现在要问密码的那一份。崩溃恢复的框、关闭前“要不要保存”的框开着时先收起，免得叠在上面挡住它们
  const askingPassword =
    recoveryChecked && !recoverable && !closing ? passwordRequests[0] : undefined;
  const passwords = host?.passwords;

  const doc = useStoreDoc(store);
  const showRulers = useStoreValue(store, (s) => s.showRulers);
  const showFrameStats = useStoreValue(store, (s) => s.showFrameStats);

  // 换了当前文档就收起画布上的右键菜单
  const activeId = doc?.snapshot.id;
  useEffect(() => {
    store.getState().setCanvasMenu(null);
  }, [store, activeId]);

  // 首次挂载时同步工作区状态并打开示例文档。
  const initialized = useRef(false);
  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    rootRef.current?.style.setProperty('--mg-canvas-backdrop-fallback', cssVar('canvasBackdrop'));
    const state = store.getState();
    state.setWorkspace(workspaceId);
    state.setComponentPanelMode(layout.componentPanelMode);
    state.setCollapsedPanels(layout.collapsedPanels);
    if (demoDocuments && store.getState().documentOrder.length === 0) {
      const contract = createMockDocument({
        id: 'contract',
        name: t.mock.contractName,
        pageCount: 6,
        template: 'report',
      });
      store.getState().openDocument(contract);
      store.getState().openDocument(
        createMockDocument({
          id: 'bl',
          name: t.mock.billOfLadingName,
          pageCount: builtinCounts.billOfLading,
          template: 'billOfLading',
          dirty: false,
        }),
      );
    }
    // 只在挂载时执行一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 开发模式的调试入口（控制台 __magpdf）：放在单独 effect 里，StrictMode 双挂载也安全
  useEffect(() => {
    if (!isDevBuild()) return undefined;
    const hook = {
      benchmark: async (frames?: number) => {
        const id = store.getState().activeDocumentId;
        const controller = id ? canvasRegistry.get(id) : undefined;
        if (!controller) throw new Error('没有打开的文档');
        return runBenchmark(controller, store, frames ? { framesPerPhase: frames } : {});
      },
      store,
      /** 当前文档的画布控制器：调度器、缓存和瓦片来源的统计都在它上面 */
      controller: () => {
        const id = store.getState().activeDocumentId;
        return id ? (canvasRegistry.get(id) ?? null) : null;
      },
      documents: () => store.getState().documentOrder,
      selection: () => store.getState().activeDocumentId,
      open: (preset: 'blank' | 'contract' | 'billOfLading' | 'large') => {
        const count = store.getState().documentOrder.filter((d) => d.startsWith('mock')).length + 1;
        store.getState().openDocument(documentPreset(preset, count));
      },
      activate: (id: string) => store.getState().activateDocument(id),
    };
    (window as unknown as { __magpdf?: typeof hook }).__magpdf = hook;
    return () => {
      delete (window as unknown as { __magpdf?: typeof hook }).__magpdf;
    };
  }, [store]);

  // 文档标题变化（新建、脏标记）同步到标签页
  useEffect(() => {
    if (!apiRef.current) return undefined;
    return store.subscribe((state, prev) => {
      const api = apiRef.current;
      if (!api) return;
      for (const id of state.documentOrder) {
        if (state.documents[id] === prev.documents[id]) continue;
        const panel = api.getPanel(`doc:${id}`);
        const doc = state.documents[id];
        if (panel && doc) panel.api.setTitle(doc.snapshot.name);
      }
    });
  }, [store]);

  const activeController = useCallback(() => {
    const id = store.getState().activeDocumentId;
    return id ? (canvasRegistry.get(id) ?? null) : null;
  }, [store]);

  const { copy: copySelection, cut: cutSelection, paste } = useClipboard(store, activeController);

  const commands = useMemo<ShellCommands>(() => {
    const run = (command: CommandId): boolean => {
      // 自由变换中，改文档的命令不做（《交互设计》2.2）
      if (transformActive(store.getState()) && !allowedWhileTransforming(command)) return true;
      // 选中的是批注、表单域：只对对象有意义的命令不做，状态栏说一句
      if (refusedForAnnots(store, command)) return true;
      // 参考线、网格、吸附的开关
      if (runViewAidCommand(store, command)) return true;
      // “窗口”菜单里的各个面板
      const panel = panelOfCommand(command);
      if (panel) {
        togglePanel(panel);
        return true;
      }
      switch (command) {
        case 'view.toggleRulers':
          store.getState().toggleRulers();
          return true;
        case 'window.toggleFrameStats':
          store.getState().toggleFrameStats();
          return true;
        case 'window.togglePanels':
          store.getState().togglePanelsHidden();
          return true;
        case 'window.resetWorkspace':
          if (persist) clearSavedWorkspace(persist, workspaceId);
          applyLayout(builtinWorkspace(workspaceId, sizeOf(rootRef.current)));
          return true;
        case 'window.benchmark':
          void startBenchmark();
          return true;
        // 对齐到哪是设置，没开着文档时也能换
        case 'object.alignToSelection':
        case 'object.alignToPage':
          store.getState().setAlignTo(command === 'object.alignToPage' ? 'page' : 'selection');
          return true;
        case 'file.open':
          if (host) {
            host.openDocument().catch((error: unknown) => {
              const message = format(t.host.openFailed, { reason: describeError(error) });
              setNotices((pending) => [...pending, { kind: 'error', message }]);
            });
          } else {
            openDocument('billOfLading');
          }
          return true;
        case 'file.new':
          if (host?.templates) setTemplateDialog({ mode: 'new' });
          else openDocument('blank');
          return true;
        case 'file.newFromTemplate':
          if (host?.templates) setTemplateDialog({ mode: 'new', group: 'mine' });
          return true;
        case 'file.manageTemplates':
          if (host?.templates?.library) setTemplateDialog({ mode: 'library' });
          return true;
        case 'file.importTemplate': {
          const library = host?.templates?.library;
          if (!library || importingTemplates.current) return true;
          importingTemplates.current = true;
          library
            .importTemplates()
            .then((imported) => {
              // 导进来了（或者有没导进来的）：打开模板库看结果；取消了什么也不做
              if (imported) setTemplateDialog({ mode: 'library', imported });
            })
            .catch((error: unknown) => notifyError(describeError(error)))
            .finally(() => {
              importingTemplates.current = false;
            });
          return true;
        }
        case 'file.saveTemplate': {
          const state = store.getState();
          const id = state.activeDocumentId;
          const document = id && state.documents[id];
          if (id && document && host?.templates && host.documentEditor(id)) {
            canvasRegistry.get(id)?.commitTextEdit();
            setTemplateDialog({
              mode: 'store',
              id,
              name: document.snapshot.name.replace(/\.pdf$/i, ''),
            });
          }
          return true;
        }
        case 'file.newOverlay': {
          const overlay = host?.overlay;
          if (!overlay || pickingBase.current) return true;
          const id = store.getState().activeDocumentId;
          if (id) canvasRegistry.get(id)?.commitTextEdit();
          pickingBase.current = true;
          overlay
            .pickBase()
            .then((base) => {
              if (base) setOverlayBase(base);
            })
            .catch((error: unknown) => {
              const message = describeError(error);
              setNotices((pending) => [...pending, { kind: 'error', message }]);
            })
            .finally(() => {
              pickingBase.current = false;
            });
          return true;
        }
        case 'file.batch': {
          const id = store.getState().activeDocumentId;
          if (id && host?.batch && host.documentEditor(id)) {
            canvasRegistry.get(id)?.commitTextEdit();
            // 批量生成改模板里的内容、再抄出好多份：修改、复制两样都要
            const open = () => setBatchDocument(id);
            if (permitted(store, id, ['modify', 'copy'], open)) open();
          }
          return true;
        }
        case 'file.print': {
          // 没有打印通道、不是引擎打开的文档就什么也不做；按键照样算处理过，免得落到 WebView2 自己的“打印网页”上
          const state = store.getState();
          const id = state.activeDocumentId;
          const document = id ? state.documents[id] : undefined;
          if (!id || !document || !host?.print || !host.documentEditor(id)) return true;
          canvasRegistry.get(id)?.commitTextEdit();
          const openPrint = () => {
            const current = store.getState().documents[id];
            if (!current) return;
            const pages = current.snapshot.pages;
            // 只取页面面板里明确选过的页（不是“没选过就是当前页”）：对话框里“选中的页”要选了不止一页才可选
            const selected = (current.pageSelection ?? [])
              .filter((page) => page < pages.length)
              .sort((a, b) => a - b);
            // 已经开着就不再开一个
            setPrintTarget(
              (open) =>
                open ?? {
                  id,
                  pageCount: pages.length,
                  currentPage: Math.min(current.currentPage, Math.max(0, pages.length - 1)),
                  selected,
                  sizes: pages.map((page) => ({ width: page.width, height: page.height })),
                  formFields: current.formFields === true,
                },
            );
          };
          if (permitted(store, id, 'print', openPrint)) openPrint();
          return true;
        }
        case 'file.exportImages': {
          const state = store.getState();
          const id = state.activeDocumentId;
          const document = id ? state.documents[id] : undefined;
          if (!id || !document || !host?.exportImages || !host.documentEditor(id)) return true;
          canvasRegistry.get(id)?.commitTextEdit();
          const pages = document.snapshot.pages.length;
          const selected = (document.pageSelection ?? [])
            .filter((page) => page < pages)
            .sort((a, b) => a - b);
          const currentPage = Math.min(document.currentPage, Math.max(0, pages - 1));
          openExportImages(store, { documentId: id, kind: 'pages', currentPage, selected });
          return true;
        }
        case 'object.exportImages': {
          const id = store.getState().activeDocumentId;
          if (!id || !host?.exportImages || !host.documentEditor(id)) return true;
          canvasRegistry.get(id)?.commitTextEdit();
          // 交掉写的字之后再读：对象可能变了
          const document = store.getState().documents[id];
          const found = exportableSelection(document, document?.selection ?? []);
          if (found) {
            const { page, ids } = found;
            openExportImages(store, { documentId: id, kind: 'objects', page, ids });
          }
          return true;
        }
        case 'object.cropImage':
        case 'object.replaceImage': {
          const id = store.getState().activeDocumentId;
          if (!id) return true;
          canvasRegistry.get(id)?.commitTextEdit();
          // 交掉写的字之后再读：对象可能变了
          const objectId = editableImageSelection(
            store.getState().documents[id],
            host?.documentEditor(id),
          );
          if (!objectId) return true;
          const target = { documentId: id, objectId };
          if (command === 'object.cropImage') {
            store.getState().setImageCropTarget(target);
          } else if (replaceInput.current) {
            replaceTarget.current = target;
            // 上次选过同一个文件也要触发 change
            replaceInput.current.value = '';
            replaceInput.current.click();
          }
          return true;
        }
        case 'object.exportOriginal': {
          const id = store.getState().activeDocumentId;
          if (!id || !host?.exportOriginal) return true;
          canvasRegistry.get(id)?.commitTextEdit();
          // 交掉写的字之后再读：对象可能变了
          const document = store.getState().documents[id];
          const selection = document?.selection ?? [];
          const available = originalsAvailable(host, host.documentEditor(id));
          const [only] = selection;
          if (only && exportOriginalBlocked(document, selection, available) === null) {
            void exportOriginalImage(store, host, id, only, notifyError);
          }
          return true;
        }
        case 'page.split': {
          // 对页面面板里选中的页（没选过就是当前页）
          const state = store.getState();
          const id = state.activeDocumentId;
          const document = id ? state.documents[id] : undefined;
          if (!id || !document || !host?.split || !host.documentEditor(id)) return true;
          canvasRegistry.get(id)?.commitTextEdit();
          const pages = [...selectedPages(document)].sort((a, b) => a - b);
          const sizes = pages.flatMap((index) => {
            const page = document.snapshot.pages[index];
            return page ? [{ width: page.width, height: page.height }] : [];
          });
          const fetch = host.pageThumbnail?.bind(host);
          const target = {
            id,
            pages,
            sizes,
            ...(fetch && pages[0] !== undefined
              ? {
                  thumbnail: (width: number, height: number) => fetch(id, pages[0]!, width, height),
                }
              : {}),
          };
          // 拆分把这几页抄成一份新文档：要复制
          const open = () => setSplitTarget(target);
          if (permitted(store, id, 'copy', open, { pages })) open();
          return true;
        }
        case 'page.impose': {
          const state = store.getState();
          const id = state.activeDocumentId;
          const document = id ? state.documents[id] : undefined;
          if (!id || !document || !host?.impose || !host.documentEditor(id)) return true;
          canvasRegistry.get(id)?.commitTextEdit();
          const fetch = host.pageThumbnail?.bind(host);
          const openImpose = () => {
            const current = store.getState().documents[id];
            if (!current) return;
            const pages = current.snapshot.pages;
            // 和打印一样只取页面面板里明确选过的页：选了不止一页时范围默认“选中的页”
            const selected = (current.pageSelection ?? [])
              .filter((page) => page < pages.length)
              .sort((a, b) => a - b);
            setImposeTarget(
              (shown) =>
                shown ?? {
                  id,
                  selected,
                  sizes: pages.map((page) => ({ width: page.width, height: page.height })),
                  ...(fetch
                    ? {
                        thumbnail: (page: number, width: number, height: number) =>
                          fetch(id, page, width, height),
                      }
                    : {}),
                },
            );
          };
          // 拼版把页抄进一份新文档：要复制
          if (permitted(store, id, 'copy', openImpose)) openImpose();
          return true;
        }
        case 'text.recognizePage': {
          showRecognitionPanel();
          const state = store.getState();
          const id = state.activeDocumentId;
          const document = id ? state.documents[id] : undefined;
          // 别的页正在识别时排队；这一页已经在识别就什么也不做（宿主自己会查）
          if (id && document && host?.recognizePage && host.documentEditor(id)) {
            void host.recognizePage(id, document.currentPage, state.ocrLanguage);
          }
          return true;
        }
        case 'page.insertBlank':
        case 'page.insertFile':
        case 'page.delete':
        case 'page.rotateRight':
        case 'page.rotateLeft':
        case 'page.rotateHalf':
        case 'page.resetCrop':
        case 'page.deskew':
        case 'page.extract': {
          // 对页面面板里选中的页（没选过就是当前页）；插入的页放在选中的最后一页后面
          const state = store.getState();
          const id = state.activeDocumentId;
          const document = id ? state.documents[id] : undefined;
          if (!id || !document || !host?.documentEditor(id)) return true;
          const chosen = [...selectedPages(document)].sort((a, b) => a - b);
          const last = chosen.at(-1) ?? document.currentPage;
          const target: PageTarget = {
            host,
            documentId: id,
            scrollToPage: (index) => canvasRegistry.get(id)?.scrollToPage(index),
          };
          if (command === 'page.insertBlank') void insertBlankPage(target, last + 1, last);
          else if (command === 'page.insertFile') void insertPagesFromFile(target, last + 1);
          else if (command === 'page.delete') void deletePages(target, chosen);
          else if (command === 'page.extract') void extractPages(target, chosen);
          else if (command === 'page.resetCrop') void resetCropBox(target, chosen);
          else if (command === 'page.deskew') deskewPages(target, chosen);
          else {
            const angle = {
              'page.rotateRight': 90,
              'page.rotateLeft': -90,
              'page.rotateHalf': 180,
            };
            rotatePages(target, chosen, angle[command]);
          }
          return true;
        }
        case 'text.findRecognized':
          showRecognitionPanel();
          store.getState().requestOcrFind();
          return true;
        case 'edit.find':
        case 'edit.findNext':
        case 'edit.findPrevious': {
          // 没有打开的文档时也算处理了：别让浏览器弹出自带的查找条
          const id = store.getState().activeDocumentId;
          if (!id) return true;
          const find = store.getState().documents[id]?.find;
          // 上一处、下一处：查找条关着、还没输入字时等于“查找…”
          if (command !== 'edit.find' && find?.open && pageNeedle(find.query) !== '') {
            findRegistry(store)
              .get(id)
              ?.step(command === 'edit.findNext' ? 1 : -1);
          } else {
            store.getState().openFind(id);
          }
          return true;
        }
        case 'text.character':
        case 'text.paragraph':
          openPanel(command === 'text.character' ? 'character' : 'paragraph');
          return true;
        case 'file.close':
          closeActiveDocument();
          return true;
        case 'edit.preferences':
          if (settingsHost) setPreferencesOpen(true);
          return true;
        case 'help.about':
          setAboutOpen(true);
          return true;
        case 'help.manual':
          host?.openManual?.().catch((error: unknown) => notifyError(describeError(error)));
          return true;
        case 'help.diagnostics': {
          if (host?.diagnostics) {
            const state = store.getState();
            const id = state.activeDocumentId;
            const attachable = id && host.documentEditor(id) ? id : null;
            setDiagnosticsTarget({
              documentId: attachable,
              unsaved: Boolean(attachable && state.documents[attachable]?.snapshot.dirty),
            });
          }
          return true;
        }
        case 'file.exit':
          if (host?.exit) void requestClose(store.getState().documentOrder, true);
          return true;
        case 'file.save':
        case 'file.saveAs': {
          // 模拟文档存不了；按键照样算处理过，免得落到 WebView2 自己的“保存网页”上
          const id = store.getState().activeDocumentId;
          if (id && host?.saveDocument) {
            // 正在编辑的文字先提交：提交和保存排在同一个队列里，存下来的文件里有这些字
            canvasRegistry.get(id)?.commitTextEdit();
            saveDocument(id, command === 'file.saveAs');
          }
          return true;
        }
        case 'file.optimizeSave': {
          const state = store.getState();
          const id = state.activeDocumentId;
          const blocked = id ? optimizeBlockedReason(state.documents[id]) : undefined;
          if (id && host?.optimizeSave && host.documentEditor(id) && blocked === undefined) {
            // 和保存一样，正在编辑的文字先提交：存出去的那一份里有这些字
            canvasRegistry.get(id)?.commitTextEdit();
            optimizeSave(id);
          }
          return true;
        }
        case 'edit.copy':
          copySelection();
          return true;
        case 'edit.cut':
          cutSelection();
          return true;
        case 'edit.paste':
          paste('auto');
          return true;
        case 'edit.pasteInPlace':
          paste('inPlace');
          return true;
        default:
          break;
      }
      const controller = activeController();
      if (controller) return controller.runCommand(command);
      return false;
    };

    /**
     * 全部面板收着时先放出来：要打开、切到某个面板的命令先做这一步，不然打开了也看不见。
     */
    const revealPanels = () => {
      if (store.getState().panelsHidden) store.getState().togglePanelsHidden();
    };

    /** 把工作区的面板状态同步给外壳。 */
    const applyLayout = (next: WorkspaceLayout) => {
      // 换工作区、重置布局都按整套布局摆出来
      revealPanels();
      setLayout(next);
      const state = store.getState();
      state.setWorkspace(next.id);
      state.setComponentPanelMode(next.componentPanelMode);
      state.setCollapsedPanels(next.collapsedPanels);
    };

    const startBenchmark = async () => {
      const controller = activeController();
      if (!controller || benchmark.running) return;
      setBenchmark({ result: null, running: true });
      try {
        const result = await runBenchmark(controller, store);
        setBenchmark({ result, running: false });
      } catch (error) {
        console.error(error);
        setBenchmark({ result: null, running: false });
      }
    };

    const openDocument = (preset: Parameters<typeof documentPreset>[0]) => {
      const count = store.getState().documentOrder.filter((id) => id.startsWith('mock')).length + 1;
      store.getState().openDocument(documentPreset(preset, count));
    };

    const closeActiveDocument = () => {
      const id = store.getState().activeDocumentId;
      if (id) void requestClose([id], false);
    };

    const applyWorkspace = (id: WorkspaceId) => {
      const api = apiRef.current;
      // 全部面板收着时不记：记下来的是收着的样子
      if (persist && api && !store.getState().panelsHidden) {
        const { componentPanelMode, collapsedPanels } = store.getState();
        // 切走前保存刚调整的布局，避免防抖计时结束时已经切到了另一个工作区。
        saveWorkspace(
          persist,
          captureWorkspace(api, workspaceId, componentPanelMode, collapsedPanels),
        );
      }
      const saved = persist ? loadWorkspace(persist, id) : null;
      if (persist) saveCurrentWorkspaceId(persist, id);
      applyLayout(saved ?? builtinWorkspace(id, sizeOf(rootRef.current)));
    };

    const setComponentsPanel = (mode: 'expanded' | 'collapsed' | 'hidden') => {
      store.getState().setComponentPanelMode(mode);
    };

    /**
     * 识别、字体面板放在右侧停靠区（「货代单证」的右下组、「基础」的右侧组）里做一个标签；已经开着就切过去。
     * 图标条里不再列它。找不到右侧的组时退回在右边另开一列。
     */
    /**
     * 把面板的标签滚到看得见。右边一组里标签多了一行放不下时，dockview 会把当前标签滚出来，但那时“还有几个
     * 标签”的下拉按钮还没出现；按钮一出现，标签栏窄了一截，刚滚出来的标签又被切掉半个（新开的“字体”就是）。
     * 所以标签栏的宽度变了就再滚一次，只盯一小会儿。
     */
    const revealTab = (panel: IDockviewPanel) => {
      requestAnimationFrame(() => {
        const tab = panel.view.tab.element;
        const target = tab.closest<HTMLElement>('.dv-tab') ?? tab;
        const reveal = () => {
          if (target.isConnected && typeof target.scrollIntoView === 'function') {
            target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
        };
        reveal();
        const strip = target.parentElement;
        if (!strip || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(reveal);
        observer.observe(strip);
        setTimeout(() => observer.disconnect(), 1000);
      });
    };

    /**
     * 面板打开成右侧停靠区里的标签页。改对象用的（颜色、字符、段落）放进上面那一组，和属性面板一起；别的放下面，
     * 能和属性面板同时看见。
     */
    const showInRightDock = (id: PanelId) => {
      const api = apiRef.current;
      if (!api) return;
      revealPanels();
      // 图标条里不再列它
      const collapsed = store.getState().collapsedPanels;
      if (collapsed.includes(id)) {
        store.getState().setCollapsedPanels(collapsed.filter((panel) => panel !== id));
      }
      const existing = api.getPanel(id);
      if (existing) {
        revealGroup(api, existing.group.id);
        existing.api.setActive();
        revealTab(existing);
        return;
      }
      const group =
        api.getGroup(TOP_GROUP_PANELS.has(id) ? RIGHT_TOP_GROUP_ID : RIGHT_BOTTOM_GROUP_ID) ??
        api.getGroup(RIGHT_GROUP) ??
        api.groups.find((g) => g.id.startsWith('right'));
      if (!group) {
        addPanelAtRight(id);
        return;
      }
      const added = api.addPanel({
        id,
        component: id,
        title: panelTitle(id),
        position: { referenceGroup: group.id, direction: 'within' },
      });
      revealGroup(api, group.id);
      revealTab(added);
    };

    const showRecognitionPanel = () => showInRightDock('recognition');

    /** “填写”页：和“属性”同一组、排在它前面；开着只是切过去。 */
    const showFillPanel = () => {
      const api = apiRef.current;
      if (!api) return;
      revealPanels();
      let panel = api.getPanel('fill');
      if (!panel) {
        const properties = api.getPanel('properties');
        const group =
          properties?.group ?? api.getGroup(RIGHT_TOP_GROUP_ID) ?? api.getGroup(RIGHT_GROUP);
        if (!group) {
          addPanelAtRight('fill');
          return;
        }
        panel = api.addPanel({
          id: 'fill',
          component: 'fill',
          title: panelTitle('fill'),
          position: {
            referenceGroup: group.id,
            index: properties ? Math.max(0, group.panels.indexOf(properties)) : 0,
          },
        });
      }
      revealGroup(api, panel.group.id);
      panel.api.setActive();
      revealTab(panel);
      const collapsed = store.getState().collapsedPanels;
      if (collapsed.includes('fill')) {
        store.getState().setCollapsedPanels(collapsed.filter((id) => id !== 'fill'));
      }
    };

    /** 右侧停靠区整个关掉了：在右边新开一列放面板；已经开着就切过去 */
    const addPanelAtRight = (id: PanelId) => {
      const api = apiRef.current;
      if (!api || api.getPanel(id)) {
        api?.getPanel(id)?.api.setActive();
        return;
      }
      const reference = api.groups.find((group) => group.id.startsWith('right')) ?? api.groups[0];
      api.addPanel({
        id,
        component: id,
        title: panelTitle(id),
        ...(reference
          ? { position: { referenceGroup: reference.id, direction: 'right' as const } }
          : {}),
      });
    };

    /** 组件面板展开（收起的全部面板、藏着的、关掉了的都放出来）。 */
    const showComponents = () => {
      revealPanels();
      // 关掉了的组件面板记的是藏起来，改成展开时工作台把它放回左边
      setComponentsPanel('expanded');
      apiRef.current?.getPanel('components')?.api.setActive();
    };

    /** 图标条里点了一个面板、点了工具栏的色块，或者别的命令要打开它。 */
    const openPanel = (id: PanelId) => {
      if (id === 'components') showComponents();
      else if (id === 'fill') showFillPanel();
      else showInRightDock(id);
    };

    /**
     * “窗口”菜单里点一个面板（Photoshop 的规矩）：没开着的打开，开着但不在前面的切到前面，已经在最前面的关掉。
     * 全部面板收着时只放出来。
     */
    const togglePanel = (id: PanelId) => {
      const api = apiRef.current;
      if (!api) return;
      const { panelsHidden, componentPanelMode } = store.getState();
      const existing = api.getPanel(id);
      // 组件面板自己占左边一组：关掉是藏起来；藏着、折叠成图标条的点了展开
      const alone =
        !existing || (existing.group.id === 'components' && existing.group.panels.length === 1);
      if (id === 'components' && alone) {
        if (!panelsHidden && componentPanelMode === 'expanded') setComponentsPanel('hidden');
        else showComponents();
        return;
      }
      if (!panelsHidden && existing?.api.isVisible) api.removePanel(existing);
      else openPanel(id);
    };

    return {
      controller: activeController,
      run,
      openDocument,
      closeActiveDocument,
      closeDocument: (id) => void requestClose([id], false),
      applyWorkspace,
      runBenchmark: () => void startBenchmark(),
      toggleFrameStats: () => store.getState().toggleFrameStats(),
      togglePanels: () => store.getState().togglePanelsHidden(),
      setComponentsPanel,
      setCollapsedPanels: (panels) => store.getState().setCollapsedPanels(panels),
      openPanel,
      toggleRulers: () => store.getState().toggleRulers(),
    };
  }, [
    store,
    activeController,
    copySelection,
    cutSelection,
    paste,
    persist,
    workspaceId,
    benchmark.running,
    host,
    requestClose,
    saveDocument,
    optimizeSave,
    settingsHost,
    notifyError,
  ]);

  /** 从套打模板新建好了：直接到“填写”，光标在第一项 */
  const startFilling = () => {
    commands.openPanel('fill');
    const id = store.getState().activeDocumentId;
    if (id) store.getState().requestFill(id, null);
  };

  // 全局键盘：工具快捷键、视图命令、Space 临时抓手
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // 现在用的快捷键（默认的加用户改的）
      const shortcuts = store.getState().shortcutMap;
      if (isTextInputTarget(event.target)) {
        // 输入框里别的快捷键都留给输入框，只有打印和保存要管（打字的键照常打字）。
        // 打印：不拦的话 WebView 会弹出自带的“打印网页”，和在画布上按一样打开打印对话框（正在编辑的文字先提交）
        const inField = isTypingKey(event) ? undefined : shortcuts.resolve(event);
        const saving = inField === 'file.save' || inField === 'file.saveAs';
        if (inField === 'file.print') {
          commands.run('file.print');
          event.preventDefault();
        } else if (
          saving &&
          !event.isComposing &&
          event.target instanceof HTMLElement &&
          !event.target.closest('[role="dialog"], dialog')
        ) {
          // 保存：写了一半的也要存进去。画布上的编辑框由保存命令先提交；面板里的输入框失焦时才生效，
          // 先让它失焦。对话框里的输入框不管（对话框开着时不存后面的文档）
          if (!event.target.classList.contains('mg-canvas-text-edit')) event.target.blur();
          commands.run(inField);
          event.preventDefault();
        } else if (!saving && holdsBrowserShortcut(event, shortcuts)) {
          // Ctrl+P、Ctrl+S 改给了别的命令时也别让浏览器接着
          event.preventDefault();
        }
        return;
      }
      if (event.key === ' ' && !event.repeat) {
        const controller = activeController();
        if (controller?.handleKeyDown(event)) event.preventDefault();
        return;
      }
      // 自由变换：回车确定（焦点在按钮上时按按钮）
      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (activeController()?.handleKeyDown(event)) {
          event.preventDefault();
          return;
        }
      }
      if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const state = store.getState();
        // 自由变换中焦点还在画布上时，Tab 走进选项栏的数字框；进去以后照常一个个挪
        if (transformActive(state)) {
          const bar = rootRef.current?.querySelector<HTMLElement>('.mg-transform-bar');
          if (bar && !bar.contains(event.target as Node)) {
            bar.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus();
            event.preventDefault();
          }
          return;
        }
        // “填写”页开着时 Tab 回到格子里走，不收起面板（《交互设计》第 8 节）
        if (state.fillViewOpen && state.activeDocumentId) {
          state.requestFill(state.activeDocumentId, null);
          event.preventDefault();
          return;
        }
      }
      // 拖着画形状、拖着对象和控制点时按下 Shift、Alt、Ctrl 立刻生效
      if (MODIFIER_KEYS.has(event.key)) {
        if (activeController()?.handleModifiers(event)) event.preventDefault();
        return;
      }
      if (event.key === 'Escape') {
        // 正在放组件的话，Esc 只取消放置
        if (store.getState().placing) {
          store.getState().setPlacing(null);
          return;
        }
        // 进到编组里面时先退一层，否则取消选择
        activeController()?.escape();
        return;
      }
      if (event.ctrlKey && (event.key === '=' || event.key === '+')) event.preventDefault();
      const hit = resolveKey(shortcuts, event);
      if (!hit) {
        if (isBrowserCombo(event)) event.preventDefault();
        return;
      }
      const { command, shifted } = hit;
      // Ctrl+X/C/V 不拦：让浏览器发 cut、copy、paste 事件，见 useClipboard
      if (command === 'edit.cut' || command === 'edit.copy' || command === 'edit.paste') return;
      if (command.startsWith('tool.')) {
        const tool = command.slice(5) as ToolId;
        const state = store.getState();
        // 已经在形状工具上时按 Shift + 它的键：换下一种形状
        if (shifted && tool === 'shape' && state.activeTool === 'shape') {
          state.setShapeSettings({ shape: nextShape(state.shapeSettings.shape) });
        } else {
          state.setTool(tool);
        }
        event.preventDefault();
        return;
      }
      if (commands.run(command)) event.preventDefault();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === ' ') activeController()?.handleKeyUp(event);
      else if (MODIFIER_KEYS.has(event.key)) {
        if (activeController()?.handleModifiers(event)) event.preventDefault();
      }
    };
    // dockview 给标签页配了自己的键盘操作：焦点在标签上时，方向键换标签，Delete、Backspace 关掉标签。
    // 用户点过文档标签之后焦点就留在标签上（在画布上点选不会把焦点拿走），这时按 Delete 删对象，
    // 整份文档也会跟着被关掉。这些键是编辑器的：赶在 dockview 之前拦下来，只交给编辑器。
    const onTabKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (!DOCKVIEW_TAB_KEYS.has(event.key) || !(target instanceof Element)) return;
      if (!target.closest('.dv-tab')) return;
      // 事件不再往下传，window 上冒泡阶段的监听也收不到，所以这里直接交给编辑器
      event.stopPropagation();
      onKeyDown(event);
    };
    window.addEventListener('keydown', onTabKeyDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onTabKeyDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [activeController, commands, store]);

  useEffect(() => {
    if (!doc) return;
    document.title = `${doc.snapshot.name}${doc.snapshot.dirty ? t.documents.dirtyMark : ''} - ${t.app.name}`;
  }, [doc]);

  const onLayoutChange = useCallback(
    (next: WorkspaceLayout) => {
      if (persist) saveWorkspace(persist, next);
    },
    [persist],
  );

  // 导出对话框对着的文档。开着的时候换了当前文档（拖进来一个文件）对话框照旧对着原来那一份
  const exportDocument = !exportTarget
    ? undefined
    : doc?.snapshot.id === exportTarget.documentId
      ? doc
      : store.getState().documents[exportTarget.documentId];
  const cropEditor = imageCropTarget ? host?.documentEditor(imageCropTarget.documentId) : undefined;
  const cropDocument = imageCropTarget
    ? store.getState().documents[imageCropTarget.documentId]
    : undefined;
  const cropObject =
    cropDocument && imageCropTarget
      ? findObject(cropDocument, imageCropTarget.objectId)?.object
      : undefined;
  return (
    <EditorHostContext.Provider value={host ?? null}>
      <ShellContext.Provider value={commands}>
        <div
          className={`mg-shell mg-root${workspaceId === 'freight' ? ' mg-ws-freight' : ' mg-ws-basic'}`}
          // 个别地方大字号下要另排（样式表里按它选），尺寸本身走 CSS 变量
          data-font-size={fontSize}
          ref={rootRef}
        >
          <RecentDocumentsContext.Provider value={recentDocuments}>
            <MenuBar
              workspace={workspaceId}
              showRulers={showRulers}
              showFrameStats={showFrameStats}
              devTools={devTools}
            />
          </RecentDocumentsContext.Provider>
          <div className="mg-topbar">
            <Toolbar />
            <OptionsBar />
            <ToolbarSwatches />
          </div>
          <div className="mg-body">
            <RecentDocumentsContext.Provider value={recentDocuments}>
              <Workbench
                store={store}
                workspace={layout}
                onLayoutChange={onLayoutChange}
                onReady={(api) => {
                  apiRef.current = api;
                }}
              />
            </RecentDocumentsContext.Provider>
          </div>
          <StatusBar devTools={devTools} />
          {fileDropActive ? <FileDropOverlay /> : null}
          {host?.templates && templateDialog?.mode === 'new' ? (
            <NewPdfDialog
              templates={host.templates}
              setStatusMessage={(text) => store.getState().setStatusMessage(text)}
              onClose={() => setTemplateDialog(null)}
              onOverlayCreated={startFilling}
              initialGroup={templateDialog.group}
            />
          ) : null}
          {host?.templates?.library && templateDialog?.mode === 'library' ? (
            <TemplateLibraryDialog
              templates={host.templates}
              setStatusMessage={(text) => store.getState().setStatusMessage(text)}
              onClose={() => setTemplateDialog(null)}
              onOverlayCreated={startFilling}
              initialImport={templateDialog.imported}
            />
          ) : null}
          {host?.templates && templateDialog?.mode === 'store' ? (
            <StoreTemplateDialog
              templates={host.templates}
              documentId={templateDialog.id}
              suggestedName={templateDialog.name}
              initialFolder={lastTemplateFolder.current}
              onClose={() => setTemplateDialog(null)}
              onStored={(entry, folder) => {
                lastTemplateFolder.current = folder;
                const { text, tone } = storedStatus(entry);
                store.getState().setStatusMessage(text, tone);
                setTemplateDialog(null);
              }}
            />
          ) : null}
          {host?.overlay && overlayBase ? (
            <OverlayDialog
              overlay={host.overlay}
              base={overlayBase}
              onCreated={() => {
                setOverlayBase(null);
                // 接下来要往单据的格子里放组件
                store.getState().setComponentPanelMode('expanded');
                store.getState().setStatusMessage(t.overlay.created);
              }}
              onClose={() => setOverlayBase(null)}
            />
          ) : null}
          {host?.batch && batchDocument ? (
            <BatchDialog
              batch={host.batch}
              documentId={batchDocument}
              onClose={() => setBatchDocument(null)}
            />
          ) : null}
          {host?.split && splitTarget ? (
            <SplitDialog
              split={host.split}
              documentId={splitTarget.id}
              pages={splitTarget.pages}
              sizes={splitTarget.sizes}
              {...(splitTarget.thumbnail ? { thumbnail: splitTarget.thumbnail } : {})}
              onClose={() => setSplitTarget(null)}
            />
          ) : null}
          {host?.impose && imposeTarget ? (
            <ImposeDialog
              impose={host.impose}
              documentId={imposeTarget.id}
              pageSizes={imposeTarget.sizes}
              selectedPages={imposeTarget.selected}
              storage={persist}
              {...(imposeTarget.thumbnail ? { thumbnail: imposeTarget.thumbnail } : {})}
              onClose={() => setImposeTarget(null)}
            />
          ) : null}
          {host?.print && printTarget ? (
            <PrintDialog
              print={host.print}
              documentId={printTarget.id}
              pageCount={printTarget.pageCount}
              currentPage={printTarget.currentPage}
              selectedPages={printTarget.selected}
              pageSizes={printTarget.sizes}
              formFields={printTarget.formFields}
              overflowing={
                doc?.snapshot.id === printTarget.id ? overflowingNames(doc.snapshot.pages) : []
              }
              overlay={doc?.snapshot.id === printTarget.id && doc.snapshot.pages.some(hasBackdrop)}
              hiddenPerPage={doc?.snapshot.id === printTarget.id ? hiddenPerPage(doc) : []}
              countNoPrint={(page) =>
                host.documentEditor(printTarget.id)?.countNoPrint?.(page) ??
                Promise.resolve(noPrintOnPage(store.getState().documents[printTarget.id], page))
              }
              lowQuality={doc?.snapshot.id === printTarget.id && lowQualityPrint(doc)}
              initialPrinter={lastPrinter.current}
              onPrinterUsed={(printer) => {
                lastPrinter.current = printer;
              }}
              onClose={() => setPrintTarget(null)}
            />
          ) : null}
          {host?.exportImages && exportTarget && exportDocument ? (
            <ExportImagesDialog
              doc={exportDocument}
              scope={exportTarget}
              initial={exportPrefs.current ?? loadExportPrefs(persist)}
              exportImages={(request) => host.exportImages!(exportTarget.documentId, request)}
              onExported={(prefs) => {
                exportPrefs.current = prefs;
                saveExportPrefs(persist, prefs);
              }}
              onClose={() => store.getState().setExportTarget(null)}
            />
          ) : null}
          {canvasMenu && doc?.snapshot.id === canvasMenu.documentId ? (
            <CanvasContextMenu
              store={store}
              menu={canvasMenu}
              doc={doc}
              editor={host?.documentEditor(canvasMenu.documentId)}
              canExport={Boolean(host?.exportImages)}
              canExportOriginal={Boolean(host?.exportOriginal)}
              run={commands.run}
              paste={(at, mode) => paste(mode, at)}
              openPanel={commands.openPanel}
            />
          ) : null}
          {imageCropTarget && cropEditor ? (
            <ImageCropDialog
              key={`${imageCropTarget.documentId}:${imageCropTarget.objectId}`}
              editor={cropEditor}
              objectId={imageCropTarget.objectId}
              clippedByShape={Boolean(cropObject?.clipped && !cropObject.cropped)}
              onClose={() => store.getState().setImageCropTarget(null)}
            />
          ) : null}
          <input
            ref={replaceInput}
            type="file"
            accept={IMAGE_FILE_ACCEPT}
            aria-label={t.imageEdit.replaceFile}
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              const target = replaceTarget.current;
              replaceTarget.current = null;
              if (!file || !target) return;
              const editor = host?.documentEditor(target.documentId);
              replaceImage(store, target.documentId, target.objectId, editor, file);
            }}
          />
          {barcodeReport ? (
            <BarcodeCheckDialog
              summary={barcodeReport.summary}
              onSelect={(issue) => {
                setBarcodeReport(null);
                showPage(barcodeReport.documentId, issue.page);
              }}
              onClose={() => setBarcodeReport(null)}
            />
          ) : null}
          {aboutOpen ? (
            <AboutDialog
              host={host?.diagnostics ?? mockAboutHost}
              onClose={() => setAboutOpen(false)}
            />
          ) : null}
          {host?.diagnostics && diagnosticsTarget ? (
            <DiagnosticsDialog
              host={host.diagnostics}
              documentId={diagnosticsTarget.documentId}
              unsaved={diagnosticsTarget.unsaved}
              onExported={(result) =>
                store
                  .getState()
                  .setStatusMessage(format(t.diagnostics.saved, { size: formatSize(result.bytes) }))
              }
              onClose={() => setDiagnosticsTarget(null)}
            />
          ) : null}
          {guideDialog ? <GuidePositionDialog store={store} target={guideDialog} /> : null}
          {settingsHost && preferencesOpen ? (
            <PreferencesDialog
              settings={settings}
              host={settingsHost}
              onSaved={(next) => store.getState().setSettings(next)}
              onClose={() => setPreferencesOpen(false)}
              grid={store.getState().viewAids.grid}
              onGridSaved={(grid) => store.getState().setViewAids({ grid })}
              {...(host?.clearOcrCache ? { clearOcrCache: () => host.clearOcrCache!() } : {})}
              {...(host?.templates?.library ? { templateLibrary: host.templates.library } : {})}
              {...(host?.printerMemory ? { printerMemory: host.printerMemory } : {})}
              onPreviewTheme={(theme) => store.getState().previewTheme(theme)}
              onPreviewFontSize={(size) => store.getState().previewFontSize(size)}
            />
          ) : null}
          <BenchmarkDialog
            result={benchmark.result}
            running={benchmark.running}
            onClose={() => setBenchmark({ result: null, running: false })}
          />
          {closing && !askingHidden ? (
            <UnsavedDialog
              names={closing.unsaved.map(
                (id) => store.getState().documents[id]?.snapshot.name ?? id,
              )}
              busy={closingBusy}
              onSave={() => void saveThenClose()}
              onDiscard={() => finishClose(closing.ids, closing.exit)}
              onCancel={() => setClosing(null)}
            />
          ) : null}
          {hiddenSaveDialog}
          {seamDelete ? (
            <SeamDeleteDialog
              parts={seamDelete.parts}
              others={seamDelete.ids.length - seamDelete.parts}
              onAll={() => answerSeamDelete(true)}
              onOnly={() => answerSeamDelete(false)}
              onCancel={() => store.getState().setSeamDeleteQuestion(null)}
            />
          ) : null}
          {permissionRequest && permissionName !== undefined && host?.unlockDocument ? (
            <DocumentPasswordDialog
              key={`${permissionRequest.documentId}:${permissionRequest.need}`}
              name={permissionName}
              need={permissionRequest.need}
              onSubmit={async (password) => {
                const { documentId } = permissionRequest;
                await host.unlockDocument!(documentId, password);
                const now = store.getState().permissionRequest;
                // 核对期间文档关了：框已经收了。引擎重启过：记着的那一步已经去掉了，只收框
                if (now?.documentId !== documentId) return;
                pendingResume.current = now.resume ?? null;
                store.getState().clearPermissionRequest();
              }}
              onCancel={() => store.getState().clearPermissionRequest()}
            />
          ) : null}
          {askingPassword && passwords ? (
            <DocumentPasswordDialog
              key={askingPassword.token}
              name={askingPassword.name}
              onSubmit={async (password) => {
                await passwords.open(askingPassword.token, password);
                passwordAnswered(askingPassword.token);
              }}
              onCancel={() => {
                passwords.cancel(askingPassword.token);
                passwordAnswered(askingPassword.token);
              }}
            />
          ) : null}
          {recoverable ? (
            <RecoveryDialog documents={recoverable} onResolve={resolveRecovery} />
          ) : (
            <NoticeDialog
              notice={notices[0] ?? null}
              onDismiss={() => setNotices((pending) => pending.slice(1))}
            />
          )}
        </div>
      </ShellContext.Provider>
    </EditorHostContext.Provider>
  );
}

/** 按下、放开时要告诉画布的修饰键（拖动中立刻生效）。 */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Shift', 'Alt', 'Control', 'Meta']);

/** dockview 在标签页上自己处理的键（见 dockview-core 的 Tabs._onKeyDown）。 */
const DOCKVIEW_TAB_KEYS: ReadonlySet<string> = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'Enter',
  ' ',
  'Delete',
  'Backspace',
]);

/**
 * Vite 在开发构建里把 import.meta.env.DEV 直接替换成 true；编辑器包不依赖 vite/client 类型，
 * 这里读得宽松些。构建产物里没有调试入口以外的副作用，保留不影响用户。
 */
function isDevBuild(): boolean {
  const meta = import.meta as ImportMeta & { env?: { DEV?: boolean } };
  return meta.env?.DEV !== false;
}

function sizeOf(element: HTMLElement | null): { width: number; height: number } {
  return element ? { width: element.clientWidth, height: element.clientHeight } : fallbackSize();
}

/**
 * store 里的一项。用 `useStore`（外部 store 的订阅）而不是在 effect 里订阅：提交阶段里改了 store 也不会漏掉——权限密码
 * 输对以后接着做的那一步就是在 effect 里做的。
 */
function useStoreValue<T>(
  store: EditorStore,
  selector: (state: ReturnType<EditorStore['getState']>) => T,
): T {
  return useStore(store, selector);
}

function useStoreDoc(store: EditorStore) {
  return useStoreValue(store, (s) =>
    s.activeDocumentId ? s.documents[s.activeDocumentId] : undefined,
  );
}

export { format };
