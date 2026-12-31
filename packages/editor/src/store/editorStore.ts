import type { DocPermissions, DocTemplate, PermissionNeed } from '@magpdf/protocol';
import { DEFAULT_FONT_SIZE, DEFAULT_THEME, fontSizeNames, themeNames } from '@magpdf/ui';
import type { FontSizeName, ThemeName } from '@magpdf/ui';
import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import { useStore } from 'zustand';
import type { FrameStatsSummary } from '../canvas/frameStats';
import {
  TEXT_SIZE_DEFAULT,
  TEXT_SIZE_MAX,
  TEXT_SIZE_MIN,
  componentDefaults,
  mockComponentObject,
  resolveCheckbox,
} from '../document/components';
import type { AlignTo } from '../document/align';
import { sameSource } from '../document/amounts';
import type { SumSource } from '../document/amounts';
import type { AnnotSelection, PageAnnot, PageAnnots } from '../document/annots';
import type { AppColor, PaintRole } from '../document/colors';
import type { Matrix } from '../document/pageSpace';
import type { ComponentValues, PlaceableComponent } from '../document/components';
import { normalizeHex } from '../document/componentParams';
import { withRecentComponent } from '../document/componentUse';
import type { ComponentCategory, RecentComponentId } from '../document/componentUse';
import type { MetaTarget, RegroupMove, TextFontChange } from '../document/documentEditor';
import { isField } from '../document/fieldOrder';
import type { TransformSession } from '../document/freeTransform';
import {
  groupPath,
  inScope,
  metaPatcher,
  pageIndex,
  scopeAfterRegroup,
  trimScope,
} from '../document/groups';
import type { GroupScope } from '../document/groups';
import {
  rekeyGuides as rekeyGuideMap,
  transformPageGuides,
  withGuide,
  withoutGuide,
} from '../document/guides';
import type { GuideAxis, GuideMap } from '../document/guides';
import type { OcrAutoState, OcrHighlight, OcrLanguage, OcrPageState } from '../document/ocr';
import { DEFAULT_SHAPE_SETTINGS, mergeShapeSettings } from '../document/shapes';
import type { ShapeSettings } from '../document/shapes';
import { newlyOverflowing, overflowStatus } from '../document/textBox';
import {
  TEXT_FONT_MAX_CHARS,
  TEXT_INDENT_MAX,
  TEXT_LINE_HEIGHT_MAX,
  TEXT_LINE_HEIGHT_MIN,
  TEXT_STYLE_DEFAULT,
  TEXT_TRACKING_MAX,
  TEXT_TRACKING_MIN,
} from '../document/textStyle';
import type { TextStyle } from '../document/textStyle';
import type { DocumentSnapshot, ImageKind, PageObject, PageSnapshot } from '../document/types';
import { DEFAULT_VIEW_AIDS } from '../document/viewAids';
import type { ViewAids } from '../document/viewAids';
import { arrangeZOrderAbove } from '../document/zOrder';
import type { ZOrderTarget } from '../document/zOrder';
import { mmToPt, translateRect } from '../geometry';
import type { Point, Rect, Size } from '../geometry';
import { format, t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import type { AppSettings } from '../settings';
import type { RunningJob } from '../shell/editorHost';
import { NUDGE_STEP_PT } from '../tools/selectTool';
import type { ToolOptions } from '../tools/machine';
import type { ToolId } from '../tools/tools';
import type { ShortcutMap } from '../tools/shortcuts';
import { userShortcutMap } from '../tools/userShortcuts';
import { DEFAULT_VIEW } from '../view/viewState';
import type { ViewState } from '../view/viewState';
import type { ComponentPanelMode, PanelId, WorkspaceId } from '../workspace/workspaceTypes';
import type { BarcodeReadEntry } from './barcodeReads';
import { carryNumbers } from './numberCheck';
import type { NumberPageEntry } from './numberCheck';
import { STARTER_PANELS } from '../workspace/workspaceTypes';

/** 一份文档的查找条（《交互设计》6.17）。结果记在查找会话里（`store/findSession`）。 */
export interface FindState {
  readonly open: boolean;
  readonly query: string;
  /** 每要一次“把光标放进查找框、全选”加 1 */
  readonly focus: number;
}

/**
 * 编辑器状态（Zustand）：文档快照、每个文档的视图/选区、工具、工作区开关。
 * 画布控制器在 React 之外订阅它；面板用 `useEditorStore(selector)`。
 */
export interface DocumentState {
  readonly snapshot: DocumentSnapshot;
  readonly view: ViewState;
  /** 画布（不含标尺）现在的大小（CSS 像素），画布控制器量到了写进来：导航器按它画视口框。 */
  readonly viewportSize?: Size;
  readonly selection: readonly string[];
  /** 视口中占比最大的页（状态栏、页面面板高亮） */
  readonly currentPage: number;
  /** 历史记录面板：第一条是打开时的样子，之后每一步一条，从早到晚 */
  readonly history: readonly string[];
  /**
   * 现在是 `history` 里哪一条之后的样子；后面的几步撤销了，还能重做。缺省是最后一条
   * （模拟文档不记撤销）。
   */
  readonly historyAt?: number;
  /**
   * 正在“显示填写顺序”（套打，方案 10.6）：点字段就是按点的先后重新编号。`clicked` 是这次打开以后依次
   * 点过的字段（跨页记在一起，每页从 1 数）。没开时没有这一项。
   */
  readonly tabOrder?: { readonly clicked: readonly string[] };
  /** “填写”页里光标所在的那个字段（对象 id）：画布上给它描蓝框。没在填时没有这一项。 */
  readonly fillFocus?: string;
  /**
   * 图层面板里隐藏的对象（方案 4.3、《接口协议》6.5 `view.setHidden`）：只在本次会话有效，不改文档，
   * 存盘照样存。画面上不画，点选、框选、全选都跳过。
   */
  readonly hidden?: readonly string[];
  /**
   * 图层面板里锁定、又存不进文件的对象（只能添加内容的页上原有的、识别出的文字层、模拟文档）：只在本次会话有效。
   * 画面照常，点选、框选、全选都跳过。存得进文件的锁定记在对象上（`PageObject.locked`）。
   */
  readonly locked?: readonly string[];
  /** 双击进到了哪一个编组里面（《交互设计》2.1）；没进时没有这一项 */
  readonly groupScope?: GroupScope;
  /**
   * 保存时问过隐藏的对象、用户选了“照常保存”：当时藏着的对象。藏着的没有超出这些就不再问（《交互设计》2.3）。
   */
  readonly hiddenKept?: readonly string[];
  /**
   * 文件已签名、加了密（文档信息里说的，`DocInfo.signed`、`DocInfo.encrypted`）：做不了优化保存，菜单里那一项灰掉
   * （见 {@link optimizeBlockedReason}）。
   */
  readonly signed?: boolean;
  readonly encrypted?: boolean;
  /**
   * 作者的权限限制（`DocInfo.permissions`，方案 9.4）：至少有一项不许时才有。输过权限密码以后，这次打开期间
   * 就没有了。什么能做、什么不能做见 `store/pageAccess`。
   */
  readonly permissions?: DocPermissions;
  /** 文件里有能填的表单域（`DocInfo.formFields`）：打印对话框的“仅表单域内容”照它亮 */
  readonly formFields?: boolean;
  /**
   * 开着的就是模板本身（“编辑模板”，`DocInfo.template`，主进程按路径认出来的）：标签页带“模板”小标签、页面顶部有提示、
   * 保存写“模板已更新”。另存为到别处之后就没有了。
   */
  readonly template?: DocTemplate;
  /** 识别文字的结果，按页序号（方案 6.2）。只在本次会话有效，不写进文件。 */
  readonly ocr?: Readonly<Record<number, OcrPageState>>;
  /** 识别面板里的查找高亮；没有在查找时没有这一项 */
  readonly ocrHighlight?: OcrHighlight;
  /** 查找条；这份文档没开过查找时没有这一项 */
  readonly find?: FindState;
  /** 后台自动识别扫描页（方案 6.2 第 5 步）。开始问引擎哪些页是扫描页之前没有这一项 */
  readonly ocrAuto?: OcrAutoState;
  /** 保真校验有了结论的页（按页面编号 `PageSnapshot.key`）。没有 `key` 的页（模拟文档）都当查过 */
  readonly checkedPages?: ReadonlySet<number>;
  /**
   * 认出放倒页的提示条（《交互设计》9.1）：`shown` 出过了（读屏只在第一次念），`dismissed` 点过「不用」，这次打开
   * 期间不再出。没出过没有这一项。
   */
  readonly turnHint?: 'shown' | 'dismissed';
  /** 页面面板里选中的页（页序号，从小到大）。没有选过时没有这一项，当作只选了当前页 */
  readonly pageSelection?: readonly number[];
  /**
   * 专色这些的颜色编号作废过几次（引擎重启以后是新编的）。颜色面板收集到的颜色跟着这个数清掉重新问；没有过就
   * 没有这一项。
   */
  readonly colorEpoch?: number;
  /** 参考线，按页的编号记（`document/guides`）：只在这次打开有效，不写进文件、不进撤销、不算修改 */
  readonly guides?: GuideMap;
  /** 选中过的对象里读出的条码（`barcode.read`，按对象 id）。对得上现在版本的才算数，见 `store/barcodeReads` */
  readonly barcodeReads?: ReadonlyMap<string, BarcodeReadEntry>;
  /** 按页查原有文字里编号的结果（`text.checkNumbers`，按页的身份），见 `store/numberCheck` */
  readonly numberPages?: ReadonlyMap<number, NumberPageEntry>;
  /** 引擎还没有编号检查这个功能：不查，信息面板也不出这一节 */
  readonly numberCheckOff?: boolean;
  /** 引擎还没有读条码这个功能：属性面板里不出检查结果 */
  readonly barcodeReadOff?: boolean;
  /**
   * 各页的批注和表单域（按页面编号，见 `store/annots`），和对象列表一起要；没要过、引擎没有这个方法、这一页没有时
   * 没有这一项
   */
  readonly annotPages?: ReadonlyMap<number, PageAnnots>;
  /** 选中的批注和表单域（一页上的），和 `selection` 不同时有。删掉的还记着，撤销以后回来照样选中 */
  readonly annotSelection?: AnnotSelection;
  /**
   * 状态栏最近一次认出合计时是哪几个数（选中几个数的时候记下，选别的不清掉），两个面板里的“填入合计”按它们
   * 现在的字现算。不进撤销记录、不存盘、不算修改，关掉文档就没了
   */
  readonly lastSum?: SumSource;
}

/** 这份文档为什么做不了优化保存（已签名、加了密），可以直接显示；做得了是 undefined。 */
export function optimizeBlockedReason(doc: DocumentState | undefined): string | undefined {
  if (doc?.signed) return t.optimize.signed;
  return doc?.encrypted ? t.optimize.encrypted : undefined;
}

export type ComponentView = 'grid' | 'list';

/** 删除对象之前要问用户的事：要删的对象里有骑缝章的分片。 */
export interface SeamDeleteQuestion {
  readonly documentId: string;
  /** 要删的对象（界面上的对象 id），其中至少有一个是骑缝章的分片 */
  readonly ids: readonly string[];
  /** `ids` 里有几个是骑缝章的分片；别的是普通对象，不管用户怎么答都一起删 */
  readonly parts: number;
  /** 是剪切：回答之后先复制再删 */
  readonly cut?: boolean;
}

/** 做一件事之前要先输权限密码（见 `store/pageAccess` 的 `permitted`）。一次只问一个。 */
export interface PermissionRequest {
  readonly documentId: string;
  /** 缺的是哪一种权限：密码框上的话按它写 */
  readonly need: PermissionNeed;
  /** 输对了接着做的那一步；没有时只解开限制 */
  readonly resume?: (() => void) | undefined;
}

/** 状态栏上结果提示的色调：不写是平常的结果（绿字），`'warning'` 是要注意的结果（黄字）。 */
export type StatusTone = 'warning';

/** 状态栏结果提示旁边的一个按钮（如导出之后的“打开文件夹”）。 */
export interface StatusAction {
  readonly label: string;
  readonly run: () => void;
}

/** “参考线位置”对话框（双击参考线）对着哪一条。 */
export interface GuideTarget {
  readonly documentId: string;
  readonly pageKey: number;
  readonly guideId: number;
}

/** 画布上的右键菜单（《交互设计》7）开在哪里（视口坐标）。菜单里的项对着这份文档现在选中的对象。 */
export interface CanvasMenu {
  readonly documentId: string;
  readonly x: number;
  readonly y: number;
  /** 点在哪一页的哪一点（页面坐标，pt）：「粘贴」贴在这里。点在页面外面时没有 */
  readonly at?: { readonly page: number; readonly point: Point };
  /** 光标下的全部对象，从上到下，列在菜单最上面 */
  readonly objects?: readonly string[];
  /** 点在空白处（光标下没有点得到的对象）：只有粘贴、全选 */
  readonly blank?: boolean;
  /** 鼠标停在菜单里哪一个对象上：画布描出它的外框 */
  readonly highlight?: string;
  /** 光标下的批注和表单域（`at` 那一页上的编号），从上到下，列在对象前面 */
  readonly annots?: readonly number[];
  /** 鼠标停在菜单里哪一个批注上 */
  readonly highlightAnnot?: number;
}

/** 这次运行里最近一次复制（引擎剪贴板里的那一份）的样子：粘贴时用它认记号、算位置。 */
export interface ClipboardRecord {
  readonly token: string;
  readonly count: number;
  readonly documentId: string;
  /** 复制的那一页在引擎里的编号 */
  readonly pageKey: number;
  /** 复制时的外框（那一页的页面坐标，pt） */
  readonly bounds: Rect;
  /** 在复制的那一页上粘过几次：每次多往右下挪 5 mm */
  readonly pastes: number;
}

/**
 * “导出为图片”要导出什么：整页（打开对话框时的当前页、页面面板里选中的页），或者同一页上的几个对象
 * （{@link exportableSelection}）。页序号都从 0 数。
 */
export type ExportScope =
  | { readonly kind: 'pages'; readonly currentPage: number; readonly selected: readonly number[] }
  | { readonly kind: 'objects'; readonly page: number; readonly ids: readonly string[] };

/** “导出为图片”对话框对着哪份文档、要导出什么。外壳看到了开对话框。 */
export type ExportTarget = ExportScope & { readonly documentId: string };

/** “裁剪图片”对话框对着哪份文档的哪一张图。外壳看到了开对话框。 */
export interface ImageCropTarget {
  readonly documentId: string;
  readonly objectId: string;
}

/** 要“填写”页把光标放进一个格子：在画布上点了字段、从套打模板新建、在画布上按了 Tab。 */
export interface FillRequest {
  readonly documentId: string;
  /** 要填的字段；null 是“上次填的那格，没有就第一格” */
  readonly objectId: string | null;
  /** 画布要不要滚过去（在画布上点的不用） */
  readonly reveal: boolean;
  /** 什么时候要的（`Date.now()`）：过几秒还没办成就算了，免得很久以后突然抢光标 */
  readonly at: number;
}

/** 等着在页面上点一下放下去的东西：生成型组件，或者某份文档里选好的一张图片（图片、印章、签名）。 */
export type Placement =
  | PlaceableComponent
  | { readonly documentId: string; readonly file: File; readonly kind: ImageKind };

/** 正从组件面板往页面上拖着的是哪一种（见 `shell/panels/componentCarry`）。 */
export type CarriedKind = PlaceableComponent | ImageKind | 'line' | 'rect';

function placementFor(placement: Placement | null, documentId: string | null): Placement | null {
  return typeof placement === 'string' || placement?.documentId === documentId ? placement : null;
}

export interface PointerInfo {
  readonly page: number;
  /** 页内坐标（pt） */
  readonly x: number;
  readonly y: number;
}

export interface EditorState {
  readonly documents: Readonly<Record<string, DocumentState>>;
  readonly documentOrder: readonly string[];
  readonly activeDocumentId: string | null;
  readonly activeTool: ToolId;
  readonly toolOptions: ToolOptions;
  /** 形状工具下一次画出来的样子，在选项栏里改；记住上次用的（外壳存进本地存储） */
  readonly shapeSettings: ShapeSettings;
  /** 现在改的是填充还是描边：颜色面板、吸管、选项栏共用，不存盘 */
  readonly paintRole: PaintRole;
  /** 吸管上次吸到的颜色（选项栏里显示）；还没吸过是 null */
  readonly lastPicked: AppColor | null;
  /** 文字工具新建文字用的字号（pt），在选项栏里改；这次运行期间记着，不存盘 */
  readonly textSize: number;
  /**
   * 文字工具新建文字的其余样式，在字符面板、段落面板、选项栏里改；和 `textSize` 一样这次运行期间记着，不存盘。
   * 字体是族名，空字符串是“自动”。
   */
  readonly textFont: string;
  readonly textBold: boolean;
  readonly textItalic: boolean;
  readonly textColor: string;
  readonly textAlign: TextStyle['align'];
  readonly textLineHeight: number;
  /** 字距，字号的千分之一 */
  readonly textTracking: number;
  /** 首行缩进（pt） */
  readonly textIndent: number;
  readonly pointer: PointerInfo | null;
  readonly showRulers: boolean;
  /** 吸附、参考线、网格的开关和网格间距，记住（存在本机） */
  readonly viewAids: ViewAids;
  /** 锁定参考线：点不到、拖不动。只管这次运行 */
  readonly guidesLocked: boolean;
  /** 开着的“参考线位置”对话框；没开时为 null */
  readonly guideDialog: GuideTarget | null;
  readonly showFrameStats: boolean;
  readonly frameStats: FrameStatsSummary | null;
  readonly benchmarkRunning: boolean;
  readonly workspace: WorkspaceId;
  readonly componentPanelMode: ComponentPanelMode;
  readonly componentView: ComponentView;
  /** 组件面板“最近使用”：真的放到页面上用过的，新的在前（存在本机） */
  readonly recentComponents: readonly RecentComponentId[];
  /** 组件面板各分类开没开着；没记过的不在里面，照默认显示（存在本机） */
  readonly componentGroupsOpen: Readonly<Partial<Record<ComponentCategory, boolean>>>;
  readonly panelsHidden: boolean;
  /** 折叠到右侧图标条里的面板 */
  readonly collapsedPanels: readonly PanelId[];
  /** 现在停靠着的工具面板（含藏着的组件面板）：“窗口”菜单里打勾用，工作台跟着停靠布局写 */
  readonly openPanels: readonly PanelId[];
  /** 在组件面板里点了、等着在页面上点一下放下去的组件；没有时为 null */
  readonly placing: Placement | null;
  /** 正从组件面板往页面上拖着的组件；没在拖时为 null。指针的位置不进 store */
  readonly carrying: CarriedKind | null;
  /**
   * 状态栏上的一句结果（如“已保存”，《交互设计》第 9 节），过几秒自己消失；没有时为 null。`tone` 不写是平常的结果
   * （绿字），写 `'warning'` 是要注意的结果（如拆分之后查出条码有问题，黄字）。有 `action` 的后面带一个按钮，
   * 多留一会儿。
   */
  readonly statusMessage: {
    readonly text: string;
    readonly at: number;
    readonly tone?: StatusTone;
    readonly action?: StatusAction;
  } | null;
  /** 正在进行的批量生成；没有时为 null */
  readonly runningJob: RunningJob | null;
  /**
   * 删除时要问用户的事：选中的对象里有骑缝章的分片，问是整枚都删还是只删选中的（外壳弹确认框）。
   * 没有要问的事时为 null。
   */
  readonly seamDeleteQuestion: SeamDeleteQuestion | null;
  /** 要输权限密码才能做的事（外壳弹密码框）；没有时为 null */
  readonly permissionRequest: PermissionRequest | null;
  /** 画布上开着的右键菜单；没开时为 null */
  readonly canvasMenu: CanvasMenu | null;
  /** 正在做的自由变换；不在变换状态时为 null（进出、预览由画布控制器管） */
  readonly transform: TransformSession | null;
  /** 对齐到选区还是页面，记住（存在本机） */
  readonly alignTo: AlignTo;
  /** 宽、高等比的锁，记住（存在本机） */
  readonly lockRatio: boolean;
  /** 最近一次复制的对象；这次运行里还没复制过是 null */
  readonly clipboard: ClipboardRecord | null;
  /** 开着的“导出为图片”对话框；没开时为 null */
  readonly exportTarget: ExportTarget | null;
  /** 开着的“裁剪图片”对话框；没开时为 null */
  readonly imageCropTarget: ImageCropTarget | null;
  /** 识别面板选的识别语言，所有文档共用 */
  readonly ocrLanguage: OcrLanguage;
  /** 偏好设置（《交互设计》6.8）。微移步长同时进 `toolOptions.nudgeStep` */
  readonly settings: AppSettings;
  /** 偏好设置里正在试看的界面颜色（还没点“确定”）；没在试看时为 null。现在用的那档见 `shownTheme` */
  readonly themePreview: ThemeName | null;
  /** 偏好设置里正在试看的界面字号；没在试看时为 null。现在用的那档见 `shownFontSize` */
  readonly fontSizePreview: FontSizeName | null;
  /** 现在用的快捷键：默认表加 `settings.shortcuts` 里用户改的。按键、菜单和提示都看它 */
  readonly shortcutMap: ShortcutMap;
  /** 每要一次“把光标放进识别面板的查找框”（“查找识别出的文字”）加 1，面板看到它变了就聚焦查找框 */
  readonly ocrFindRequest: number;
  /** 每要一次“页面属性”（画布右键）加 1，信息面板看到它变了就滚到“页面”那一节 */
  readonly pageInfoRequest: number;
  /** 画布右键“编辑参数…”的请求次数：属性面板滚到「组件参数」、焦点进第一个能改的参数 */
  readonly componentParamsRequest: number;
  /** “填写”页开着（看得见，当前文档有可填的格子）：画布上点字段、按 Tab 都转到它的输入框 */
  readonly fillViewOpen: boolean;
  /** 还没办成的“把光标放进某个格子”；没有时为 null */
  readonly fillRequest: FillRequest | null;

  openDocument(snapshot: DocumentSnapshot, options?: { activate?: boolean }): void;
  /**
   * 换掉一份已经打开的文档的快照（引擎推送了变化、对象列表到了）。视图不动；
   * 选区里已经不存在的对象去掉。文档没有打开时什么也不做。
   */
  updateSnapshot(id: string, snapshot: DocumentSnapshot): void;
  closeDocument(id: string): void;
  activateDocument(id: string): void;
  setView(id: string, view: ViewState): void;
  setViewportSize(id: string, size: Size): void;
  setCurrentPage(id: string, page: number): void;
  /** 选中对象；批注和表单域的选择一起取消（两类不混选） */
  setSelection(id: string, ids: readonly string[]): void;
  /** 选中一页上的批注和表单域，对象的选择清掉、退出编组；null 是取消 */
  setAnnotSelection(id: string, selection: AnnotSelection | null): void;
  /** 放进一页（页面编号）的批注清单；比手里那一版旧的不要 */
  setPageAnnots(id: string, page: number, entry: PageAnnots): void;
  /** 挪、删批注时先按预期改清单，引擎的结果到了以它为准 */
  patchAnnots(
    id: string,
    page: number,
    update: (annots: readonly PageAnnot[]) => readonly PageAnnot[],
  ): void;
  /**
   * 丢掉批注清单：给了 `keep`（页面编号）只丢别的页的（删掉的页）；不给是全部丢掉、连选择（引擎重启，编号全换了）。
   */
  dropAnnots(id: string, keep?: readonly number[]): void;
  /** 进到编组里面（null 是全部出来）。选到范围外面、换页、换文档、组没了时自己出来。 */
  setGroupScope(id: string, scope: GroupScope | null): void;
  /** 模拟文档的编组、取消编组、改名（引擎打开的文档由引擎做，见 `store/grouping`） */
  groupObjects(id: string, objectIds: readonly string[]): void;
  ungroupObjects(id: string, objectIds: readonly string[]): void;
  setObjectName(id: string, target: MetaTarget, name: string): void;
  /** 模拟文档的设为不打印、恢复打印（见 `store/noPrint`） */
  setNoPrint(id: string, objectIds: readonly string[], noPrint: boolean): void;
  moveObjects(id: string, ids: readonly string[], dx: number, dy: number): void;
  resizeObjects(id: string, rects: ReadonlyMap<string, Rect>): void;
  /** 对齐、分布（模拟文档）：各个对象挪各自的量，记一条历史 */
  arrangeObjects(id: string, offsets: ReadonlyMap<string, Point>, label: string): void;
  deleteObjects(id: string, ids: readonly string[]): void;
  /**
   * 模拟文档：置入组件（默认参数，`values` 里给了的项换掉默认值，左上角在页面坐标 `at`）并选中它。
   * 引擎的文档走 `DocumentEditor`。
   */
  placeComponent(
    id: string,
    page: number,
    kind: PlaceableComponent,
    at: Point,
    values?: Partial<ComponentValues>,
  ): void;
  /** 模拟文档：改组件参数；给了 `at`（页面坐标）时左上角挪到那里。 */
  updateComponent(id: string, objectId: string, values: Partial<ComponentValues>, at?: Point): void;
  /** 模拟文档：给字段起名字，空的是去掉名字。 */
  setFieldName(id: string, objectId: string, name: string): void;
  /** 模拟文档：按 `objectIds` 的先后给这一页的字段编号，没列出的字段去掉编号。 */
  setFieldOrder(id: string, page: number, objectIds: readonly string[]): void;
  /** 打开、关掉“显示填写顺序”。打开时取消选中。 */
  setTabOrderMode(id: string, on: boolean): void;
  /** “显示填写顺序”开着时记下依次点过的字段。 */
  setTabOrderClicks(id: string, clicked: readonly string[]): void;
  setFillViewOpen(open: boolean): void;
  /** 要“填写”页把光标放进这个字段（`objectId` 见 {@link FillRequest}）。`reveal` 不写是要滚过去。 */
  requestFill(documentId: string, objectId: string | null, reveal?: boolean): void;
  clearFillRequest(): void;
  setFillFocus(id: string, objectId: string | null): void;
  /** 模拟文档：改文字对象（外观是一段文字的）的文字。 */
  setText(id: string, objectId: string, text: string): void;
  /** 记下状态栏认出合计的是哪几个数（见 `DocumentState.lastSum`）；和记着的一样时什么也不变。 */
  setLastSum(id: string, source: SumSource): void;
  /** 模拟文档：改文字对象（外观是一段文字的）的字体、字号。 */
  setTextObjectFont(id: string, objectId: string, change: TextFontChange): void;
  /** 隐藏（`hidden` 为真）或显示这些对象。隐藏的从选区里去掉。 */
  setHidden(id: string, objectIds: readonly string[], hidden: boolean): void;
  /** 锁定或解锁这些对象。锁定的从选区里去掉。 */
  setLocked(id: string, objectIds: readonly string[], locked: boolean): void;
  /** 记下现在藏着的对象：保存时问过，用户选了“照常保存”（见 `DocumentState.hiddenKept`）。 */
  keepHidden(id: string): void;
  /**
   * 记下文件是不是已签名、加了密、有权限限制（见 `DocumentState` 的同名字段），按这次给的换掉。
   */
  setProtection(
    id: string,
    protection: {
      readonly signed?: boolean | undefined;
      readonly encrypted?: boolean | undefined;
      readonly permissions?: DocPermissions | undefined;
    },
  ): void;
  /** 记下开着的是不是模板本身（见 `DocumentState.template`）；不是给 undefined。 */
  setTemplate(id: string, template: DocTemplate | undefined): void;
  /** 记下文件里有没有能填的表单域（打开、引擎重启后重新载入时照 `DocInfo` 写） */
  setFormFields(id: string, formFields: boolean): void;
  /** 弹密码框要权限密码；已经开着一个时不理（连着点不会弹两个）。 */
  requestPermission(request: PermissionRequest): void;
  /** 密码框关了（输对了、取消了）。 */
  clearPermissionRequest(): void;
  /** 不再接着做记着的那一步（引擎重启了：对象编号换了，会做到别的对象上）。密码框照常开着。 */
  dropPermissionResume(): void;
  /** 清掉隐藏、锁定的记录（引擎重启之后对象编号换了，旧的编号会对到别的对象上）。 */
  clearHiddenAndLocked(id: string): void;
  /** 模拟文档：调整层级，每页各排各的。 */
  reorderObjects(id: string, objectIds: readonly string[], op: ZOrderTarget): void;
  /** 模拟文档：图层面板里拖进、拖出编组，一步（`edit.regroup` 的规矩）。 */
  regroupObjects(id: string, move: RegroupMove): void;
  /** 模拟文档：改填充色（`#rrggbb`）。方块改填充，文字和文字条改颜色。 */
  setFill(id: string, objectIds: readonly string[], color: string): void;
  /** 换掉历史记录（引擎的撤销栈变了）：`entries` 从打开时的样子数起，`at` 是现在在哪一条之后。 */
  setHistory(id: string, entries: readonly string[], at: number): void;
  /** 记下一页的识别状态；`state` 为 null 时去掉这一页的记录。 */
  setOcrPage(id: string, page: number, state: OcrPageState | null): void;
  /** 放倒页的提示条：念过一次了，或者用户点了「不用」（见 {@link DocumentState.turnHint}）。 */
  setTurnHint(id: string, hint: NonNullable<DocumentState['turnHint']>): void;
  /** 这几页改过了：已经识别出的结果标成“可能过时”。 */
  markOcrStale(id: string, pages: readonly number[]): void;
  /** 识别面板里的查找高亮；null 清掉。 */
  setOcrHighlight(id: string, highlight: OcrHighlight | null): void;
  /** 打开查找条、让查找框拿到焦点并全选（开着时再按 Ctrl+F 也是这个）。查找词照原来的。 */
  openFind(id: string): void;
  setFindQuery(id: string, query: string): void;
  /** 收起查找条：查找词留着，下次打开接着用。 */
  closeFind(id: string): void;
  /** 引擎认出的扫描页（要自动识别的）；`checked` 为真表示全部页都问过了。暂停与否不变。 */
  setOcrScanPages(id: string, scanPages: readonly number[], checked: boolean): void;
  /** 暂停、继续后台自动识别。 */
  setOcrAutoPaused(id: string, paused: boolean): void;
  /** 记下这几页（页面编号）的保真校验有结论了；null 是全部忘掉（引擎重启以后编号重新来过）。 */
  notePagesChecked(id: string, keys: readonly number[] | null): void;
  /** 页面面板里选中这几页（去掉重复和不存在的页，排好序）。 */
  setPageSelection(id: string, pages: readonly number[]): void;
  /** 记下一个对象读条码的结果。 */
  setBarcodeRead(id: string, objectId: string, entry: BarcodeReadEntry): void;
  /** 记下一页查编号的结果；`page` 是页的身份（`store/numberCheck` 的 `numberPageKey`）。 */
  setNumberPage(id: string, page: number, entry: NumberPageEntry): void;
  /** 引擎没有编号检查：这份文档不再查。 */
  setNumberCheckOff(id: string): void;
  /** 引擎没有读条码：这份文档不再读。 */
  setBarcodeReadOff(id: string): void;
  /**
   * 页面的先后变了（删页）：换上新的页面列表 `pages`，按页序号记的状态跟着换过来。`page` 给出原来的第几页
   * 现在是第几页（删掉的为 null），`object` 给出对象 id 换成什么（删掉的页上的为 null）：选中、隐藏、锁定的
   * 对象，识别结果，自动识别的扫描页，查找高亮，选中的页，当前页。当前页删掉了的话停在原来的位置（超出时
   * 停在最后一页）。
   */
  remapPages(
    id: string,
    pages: readonly PageSnapshot[],
    page: (index: number) => number | null,
    object: (objectId: string) => string | null,
  ): void;
  setOcrLanguage(language: OcrLanguage): void;
  setSettings(settings: AppSettings): void;
  previewTheme(theme: ThemeName | null): void;
  previewFontSize(size: FontSizeName | null): void;
  requestOcrFind(): void;
  requestPageInfo(): void;
  /** 见 {@link componentParamsRequest} */
  requestComponentParams(): void;
  setPlacing(placement: Placement | null): void;
  setCarrying(kind: CarriedKind | null): void;
  setStatusMessage(text: string | null, tone?: StatusTone, action?: StatusAction): void;
  setRunningJob(job: RunningJob | null): void;
  /** 记下（或者撤掉）删除时要问用户的事。 */
  setSeamDeleteQuestion(question: SeamDeleteQuestion | null): void;
  /** 打开（或者收起）画布上的右键菜单。 */
  setCanvasMenu(menu: CanvasMenu | null): void;
  setTransform(session: TransformSession | null): void;
  setAlignTo(alignTo: AlignTo): void;
  setLockRatio(lockRatio: boolean): void;
  /** 记下最近一次复制的对象。 */
  setClipboard(record: ClipboardRecord): void;
  /** 打开（或者关掉）“导出为图片”对话框。 */
  setExportTarget(target: ExportTarget | null): void;
  /** 打开（或者关掉）“裁剪图片”对话框。 */
  setImageCropTarget(target: ImageCropTarget | null): void;
  setTool(tool: ToolId): void;
  setToolOptions(options: Partial<ToolOptions>): void;
  /** 改形状工具的样子，给了哪项改哪项；写得不对的项不收。 */
  setShapeSettings(patch: Partial<ShapeSettings>): void;
  setPaintRole(role: PaintRole): void;
  setLastPicked(color: AppColor): void;
  /**
   * 引擎重启以后这份文档的专色这些颜色编号作废：记着的原色丢掉（只留看到的颜色），`colorEpoch` 加一让颜色面板
   * 重新收集。
   */
  dropNamedColors(id: string): void;
  /** 改文字工具新建文字的字号；不是数、不在 4–200 pt 里的不收（选项栏不让输进来，这里再挡一道）。 */
  setTextSize(size: number): void;
  /**
   * 改文字工具新建文字的字体、粗体、斜体、颜色、对齐、行距、字距、首行缩进，给了哪项改哪项；写得不对的项不收
   * （字体名太长、颜色不是 `#RRGGBB`、行距不在 0.8–3 里、字距不是 -200–500 的整数、缩进不在 0–100 mm 里）。
   */
  setTextStyle(patch: Partial<Omit<TextStyle, 'size'>>): void;
  setPointer(pointer: PointerInfo | null): void;
  toggleRulers(): void;
  setViewAids(patch: Partial<ViewAids>): void;
  setGuidesLocked(locked: boolean): void;
  /** 加一条参考线（参考线藏着的话一起显示出来）。返回它的编号；文档没开着时返回 null */
  addGuide(id: string, pageKey: number, axis: GuideAxis, position: number): number | null;
  /** 挪一条参考线，`to` 可以是另一页 */
  moveGuide(id: string, from: number, guideId: number, to: number, position: number): void;
  removeGuide(id: string, pageKey: number, guideId: number): void;
  clearGuides(id: string): void;
  /** 页面的摆法变了（旋转、裁剪）：这一页的参考线跟着内容走，`matrix` 是原来的页面坐标到现在的 */
  transformGuides(id: string, pageKey: number, matrix: Matrix): void;
  /** 页编号换了（引擎重启）：`rekey` 给旧编号对应的新编号，null 是丢掉 */
  rekeyGuides(id: string, rekey: (key: number) => number | null): void;
  setGuideDialog(target: GuideTarget | null): void;
  toggleFrameStats(): void;
  setFrameStats(summary: FrameStatsSummary | null): void;
  setBenchmarkRunning(running: boolean): void;
  setWorkspace(id: WorkspaceId): void;
  setComponentPanelMode(mode: ComponentPanelMode): void;
  setComponentView(view: ComponentView): void;
  /**
   * 面板上的这一项真的放到页面上了（点着放、拖进去、画出来、骑缝章盖好）：排到“最近使用”最前面。只点了一下、
   * 没放成的不报。
   */
  noteComponentUsed(id: RecentComponentId): void;
  /** 启动时读进记在本机的“最近使用”和分类开合 */
  restoreComponentPrefs(
    recent: readonly RecentComponentId[],
    groups: Readonly<Partial<Record<ComponentCategory, boolean>>>,
  ): void;
  setComponentGroupOpen(category: ComponentCategory, open: boolean): void;
  togglePanelsHidden(): void;
  setCollapsedPanels(panels: readonly PanelId[]): void;
  setOpenPanels(panels: readonly PanelId[]): void;
}

export const DEFAULT_TOOL_OPTIONS: ToolOptions = {
  marqueeMode: 'intersect',
  nudgeStep: NUDGE_STEP_PT,
  dragThreshold: 4,
};

const MAX_HISTORY = 50;

export type EditorStore = StoreApi<EditorState>;

export function createEditorStore(): EditorStore {
  /** 模拟文档里置入的组件的编号 */
  let placedCount = 0;
  /** 模拟文档里新编的组的编号 */
  let groupCount = 0;
  /** 参考线的编号 */
  let guideCounter = 0;
  return createStore<EditorState>()((set, get) => {
    const updateDocument = (id: string, update: (doc: DocumentState) => DocumentState) => {
      const doc = get().documents[id];
      if (!doc) return;
      set({ documents: { ...get().documents, [id]: carryNumbers(doc, update(doc)) } });
    };

    const editObjects = (
      id: string,
      ids: readonly string[],
      label: string,
      edit: (object: PageObject) => PageObject | null,
    ) => {
      updateDocument(id, (doc) => {
        const wanted = new Set(ids);
        let changed = false;
        const pages = doc.snapshot.pages.map((page) => {
          if (!page.objects.some((o) => wanted.has(o.id))) return page;
          changed = true;
          const objects: PageObject[] = [];
          for (const object of page.objects) {
            if (!wanted.has(object.id)) {
              objects.push(object);
              continue;
            }
            const next = edit(object);
            if (next) objects.push(next);
          }
          return { ...page, objects };
        });
        if (!changed) return doc;
        const remaining = new Set(pages.flatMap((p) => p.objects.map((o) => o.id)));
        return settleScope({
          ...doc,
          snapshot: { ...doc.snapshot, pages, version: doc.snapshot.version + 1, dirty: true },
          selection: doc.selection.filter((sid) => remaining.has(sid)),
          history: [...doc.history, label].slice(-MAX_HISTORY),
        });
      });
    };

    /** 模拟文档：这一步改完有没有框里放不下的字，有的话状态栏说一次（引擎的文档由会话说）。 */
    const announceOverflow = (id: string, page: number, before: readonly PageObject[]) => {
      const after = get().documents[id]?.snapshot.pages[page]?.objects;
      const overflowing = after && newlyOverflowing(before, after);
      if (overflowing) get().setStatusMessage(overflowStatus(overflowing), 'warning');
    };

    return {
      documents: {},
      documentOrder: [],
      activeDocumentId: null,
      activeTool: 'select',
      toolOptions: DEFAULT_TOOL_OPTIONS,
      shapeSettings: DEFAULT_SHAPE_SETTINGS,
      paintRole: 'fill',
      lastPicked: null,
      textSize: TEXT_SIZE_DEFAULT,
      textFont: TEXT_STYLE_DEFAULT.font,
      textBold: TEXT_STYLE_DEFAULT.bold,
      textItalic: TEXT_STYLE_DEFAULT.italic,
      textColor: TEXT_STYLE_DEFAULT.color,
      textAlign: TEXT_STYLE_DEFAULT.align,
      textLineHeight: TEXT_STYLE_DEFAULT.lineHeight,
      textTracking: TEXT_STYLE_DEFAULT.tracking,
      textIndent: TEXT_STYLE_DEFAULT.indent,
      pointer: null,
      showRulers: true,
      viewAids: DEFAULT_VIEW_AIDS,
      guidesLocked: false,
      guideDialog: null,
      showFrameStats: false,
      frameStats: null,
      benchmarkRunning: false,
      workspace: 'freight',
      componentPanelMode: 'expanded',
      componentView: 'grid',
      recentComponents: [],
      componentGroupsOpen: {},
      panelsHidden: false,
      collapsedPanels: STARTER_PANELS,
      openPanels: [],
      placing: null,
      carrying: null,
      statusMessage: null,
      runningJob: null,
      seamDeleteQuestion: null,
      permissionRequest: null,
      canvasMenu: null,
      transform: null,
      alignTo: 'selection',
      lockRatio: false,
      clipboard: null,
      exportTarget: null,
      imageCropTarget: null,
      ocrLanguage: 'mixed',
      settings: DEFAULT_SETTINGS,
      themePreview: null,
      fontSizePreview: null,
      shortcutMap: userShortcutMap(DEFAULT_SETTINGS.shortcuts),
      ocrFindRequest: 0,
      pageInfoRequest: 0,
      componentParamsRequest: 0,
      fillViewOpen: false,
      fillRequest: null,

      openDocument(snapshot, options) {
        const state = get();
        const existing = state.documents[snapshot.id];
        const doc: DocumentState = existing
          ? { ...existing, snapshot }
          : {
              snapshot,
              view: DEFAULT_VIEW,
              selection: [],
              currentPage: 0,
              history: [t.history.opened],
            };
        const activeDocumentId =
          (options?.activate ?? true) || !state.activeDocumentId
            ? snapshot.id
            : state.activeDocumentId;
        const documents = leaveGroups(state.documents, state.activeDocumentId, activeDocumentId);
        set({
          documents: { ...documents, [snapshot.id]: doc },
          documentOrder: existing ? state.documentOrder : [...state.documentOrder, snapshot.id],
          activeDocumentId,
          placing: placementFor(state.placing, activeDocumentId),
        });
      },

      updateSnapshot(id, snapshot) {
        updateDocument(id, (doc) => {
          if (doc.snapshot === snapshot) return doc;
          const next = { ...doc, snapshot };
          const selection = doc.selection.filter((sid) => findObject(next, sid) !== undefined);
          return settleScope(
            selection.length === doc.selection.length ? next : { ...next, selection },
          );
        });
      },

      closeDocument(id) {
        const state = get();
        if (!state.documents[id]) return;
        const documents = { ...state.documents };
        delete documents[id];
        const order = state.documentOrder.filter((d) => d !== id);
        let active = state.activeDocumentId;
        if (active === id) {
          const index = state.documentOrder.indexOf(id);
          active = order[Math.min(index, order.length - 1)] ?? null;
        }
        set({
          documents,
          documentOrder: order,
          activeDocumentId: active,
          placing: placementFor(state.placing, active),
          pointer: null,
          // 问的是这份文档里的删除：文档关了就不问了
          seamDeleteQuestion:
            state.seamDeleteQuestion?.documentId === id ? null : state.seamDeleteQuestion,
          permissionRequest:
            state.permissionRequest?.documentId === id ? null : state.permissionRequest,
          // 右键菜单、导出和裁剪图片的对话框对着的文档关了也收掉
          canvasMenu: state.canvasMenu?.documentId === id ? null : state.canvasMenu,
          transform: state.transform?.documentId === id ? null : state.transform,
          exportTarget: state.exportTarget?.documentId === id ? null : state.exportTarget,
          imageCropTarget: state.imageCropTarget?.documentId === id ? null : state.imageCropTarget,
          guideDialog: state.guideDialog?.documentId === id ? null : state.guideDialog,
        });
      },

      activateDocument(id) {
        const state = get();
        if (state.documents[id] && state.activeDocumentId !== id) {
          const documents = leaveGroups(state.documents, state.activeDocumentId, id);
          set({
            activeDocumentId: id,
            placing: placementFor(state.placing, id),
            ...(documents === state.documents ? {} : { documents }),
          });
        }
      },

      setViewportSize(id, size) {
        updateDocument(id, (doc) =>
          doc.viewportSize?.width === size.width && doc.viewportSize.height === size.height
            ? doc
            : { ...doc, viewportSize: size },
        );
      },

      setView(id, view) {
        updateDocument(id, (doc) =>
          doc.view.zoom === view.zoom && doc.view.x === view.x && doc.view.y === view.y
            ? doc
            : { ...doc, view },
        );
      },

      setCurrentPage(id, page) {
        updateDocument(id, (doc) => {
          if (doc.currentPage === page) return doc;
          // 换页：进到的组出来
          const next = doc.groupScope && doc.groupScope.page !== page ? withoutScope(doc) : doc;
          return { ...next, currentPage: page };
        });
      },

      setSelection(id, ids) {
        updateDocument(id, (doc) => {
          // 选了对象、取消选择：批注的选择一起作废
          const base = withoutAnnotSelection(doc);
          return sameIds(base.selection, ids)
            ? base
            : settleScope({ ...base, selection: [...ids] });
        });
      },

      setAnnotSelection(id, selection) {
        updateDocument(id, (doc) => {
          if (!selection || selection.ids.length === 0) return withoutAnnotSelection(doc);
          const now = doc.annotSelection;
          const same =
            now?.page === selection.page &&
            sameIds(now.ids, selection.ids) &&
            doc.selection.length === 0 &&
            !doc.groupScope;
          if (same) return doc;
          return {
            ...withoutScope(doc),
            selection: doc.selection.length === 0 ? doc.selection : [],
            annotSelection: { page: selection.page, ids: [...selection.ids] },
          };
        });
      },

      setPageAnnots(id, page, entry) {
        updateDocument(id, (doc) => {
          const before = doc.annotPages?.get(page);
          // 旧的不要；本来就没有批注的页不记
          if (before ? entry.version < before.version : entry.annots.length === 0) return doc;
          return { ...doc, annotPages: new Map(doc.annotPages).set(page, entry) };
        });
      },

      patchAnnots(id, page, update) {
        updateDocument(id, (doc) => {
          const entry = doc.annotPages?.get(page);
          if (!entry) return doc;
          const annots = update(entry.annots);
          if (annots === entry.annots) return doc;
          return { ...doc, annotPages: new Map(doc.annotPages).set(page, { ...entry, annots }) };
        });
      },

      dropAnnots(id, keep) {
        updateDocument(id, (doc) => {
          if (!keep) {
            if (!doc.annotPages && !doc.annotSelection) return doc;
            const { annotPages: _lists, annotSelection: _selected, ...rest } = doc;
            return rest;
          }
          const wanted = new Set(keep);
          const entries = [...(doc.annotPages ?? [])];
          const kept = entries.filter(([page]) => wanted.has(page));
          return kept.length === entries.length ? doc : { ...doc, annotPages: new Map(kept) };
        });
      },

      setGroupScope(id, scope) {
        updateDocument(id, (doc) => {
          if (!scope) return withoutScope(doc);
          const same =
            doc.groupScope?.page === scope.page && sameIds(doc.groupScope.ids, scope.ids);
          return same ? doc : { ...doc, groupScope: scope };
        });
      },

      groupObjects(id, objectIds) {
        const group = (++groupCount).toString(16).padStart(8, '0');
        editObjects(id, objectIds, format(t.history.group, { n: objectIds.length }), (object) => ({
          ...object,
          groups: [{ id: group }, ...(object.groups ?? [])],
        }));
      },

      ungroupObjects(id, objectIds) {
        const doc = get().documents[id];
        if (!doc) return;
        const wanted = new Set(objectIds);
        const members = doc.snapshot.pages.flatMap((page) => {
          const outer = new Set(
            page.objects.flatMap((object) =>
              wanted.has(object.id) ? (object.groups?.[0]?.id ?? []) : [],
            ),
          );
          const index = pageIndex(page.objects);
          return [...outer].flatMap((group) => index.members.get(group) ?? []).map((o) => o.id);
        });
        editObjects(id, members, t.history.ungroup, (object) => {
          const { groups, ...rest } = object;
          const inner = groups?.slice(1) ?? [];
          return inner.length > 0 ? { ...rest, groups: inner } : rest;
        });
      },

      setObjectName(id, target, name) {
        const doc = get().documents[id];
        if (!doc) return;
        const objects =
          'ids' in target
            ? doc.snapshot.pages.flatMap((page) =>
                page.objects.filter((object) => target.ids.includes(object.id)),
              )
            : (pageIndex(doc.snapshot.pages[target.group.page]?.objects ?? []).members.get(
                target.group.id,
              ) ?? []);
        const current =
          'ids' in target
            ? objects[0]?.customName
            : objects[0]?.groups?.find((group) => group.id === target.group.id)?.name;
        if (objects.length === 0 || (current ?? '') === name) return;
        editObjects(
          id,
          objects.map((object) => object.id),
          t.history.rename,
          metaPatcher(target, { name }),
        );
      },

      setNoPrint(id, objectIds, noPrint) {
        const label = noPrint ? t.history.noPrint : t.history.restorePrint;
        editObjects(id, objectIds, label, metaPatcher({ ids: objectIds }, { noPrint }));
      },

      moveObjects(id, ids, dx, dy) {
        if (ids.length === 0 || (dx === 0 && dy === 0)) return;
        editObjects(id, ids, format(t.history.move, { n: ids.length }), (object) => ({
          ...object,
          bbox: translateRect(object.bbox, dx, dy),
        }));
      },

      resizeObjects(id, rects) {
        if (rects.size === 0) return;
        // rects 为页内坐标（调用方负责从布局坐标换算）
        editObjects(
          id,
          [...rects.keys()],
          format(t.history.resize, { n: rects.size }),
          (object) => {
            const target = rects.get(object.id);
            return target ? { ...object, bbox: target } : object;
          },
        );
      },

      arrangeObjects(id, offsets, label) {
        if (offsets.size === 0) return;
        editObjects(id, [...offsets.keys()], label, (object) => {
          const offset = offsets.get(object.id);
          return offset
            ? { ...object, bbox: translateRect(object.bbox, offset.x, offset.y) }
            : object;
        });
      },

      deleteObjects(id, ids) {
        if (ids.length === 0) return;
        editObjects(id, ids, format(t.history.delete, { n: ids.length }), () => null);
      },

      placeComponent(id, page, kind, at, values) {
        const before = get().documents[id]?.snapshot.pages[page]?.objects ?? [];
        updateDocument(id, (doc) => {
          const target = doc.snapshot.pages[page];
          if (!target) return doc;
          const objectId = `p${page}-c${++placedCount}`;
          const object = mockComponentObject(
            objectId,
            kind,
            { ...componentDefaults(kind), ...values },
            at,
          );
          const pages = doc.snapshot.pages.map((p) =>
            p === target ? { ...p, objects: [...p.objects, object] } : p,
          );
          return settleScope({
            ...doc,
            snapshot: { ...doc.snapshot, pages, version: doc.snapshot.version + 1, dirty: true },
            selection: [objectId],
            history: [...doc.history, t.history.placeComponent].slice(-MAX_HISTORY),
          });
        });
        announceOverflow(id, page, before);
      },

      updateComponent(id, objectId, values, at) {
        const doc = get().documents[id];
        const found = doc && findObject(doc, objectId);
        const before = found ? doc.snapshot.pages[found.page]!.objects : [];
        editObjects(id, [objectId], t.history.updateComponent, (object) => {
          if (!object.component) return object;
          const next = { ...object.component.values, ...values };
          if (object.component.kind === 'checkbox') {
            next.checkbox = resolveCheckbox(
              values.checkbox,
              resolveCheckbox(object.component.values.checkbox),
            );
          }
          if (values.extra) next.extra = { ...object.component.values.extra, ...values.extra };
          const rebuilt = mockComponentObject(
            object.id,
            object.component.kind,
            next,
            at ?? object.bbox,
          );
          // 字段名和填写顺序跟着组件走
          const { field } = object.component;
          return field ? { ...rebuilt, component: { ...rebuilt.component!, field } } : rebuilt;
        });
        if (found) announceOverflow(id, found.page, before);
      },

      setFieldName(id, objectId, name) {
        const doc = get().documents[id];
        const object = doc && findObject(doc, objectId)?.object;
        const trimmed = name.trim();
        if (!object || !isField(object) || (object.component!.field?.name ?? '') === trimmed)
          return;
        editObjects(id, [objectId], t.history.setFieldName, (target) =>
          withField(target, { name: trimmed, tab: target.component!.field?.tab }),
        );
      },

      setFieldOrder(id, page, objectIds) {
        const objects = get().documents[id]?.snapshot.pages[page]?.objects ?? [];
        const tabs = new Map(objectIds.map((objectId, i) => [objectId, i + 1]));
        const changed = objects
          .filter(
            (object) => isField(object) && object.component!.field?.tab !== tabs.get(object.id),
          )
          .map((object) => object.id);
        if (changed.length === 0) return;
        editObjects(id, changed, t.history.setTabOrder, (object) =>
          withField(object, { name: object.component!.field?.name, tab: tabs.get(object.id) }),
        );
      },

      setTabOrderMode(id, on) {
        updateDocument(id, (doc) => {
          if (on) {
            const base = withoutScope(withoutAnnotSelection(doc));
            return { ...base, selection: [], tabOrder: { clicked: [] } };
          }
          if (!doc.tabOrder) return doc;
          const { tabOrder: _off, ...rest } = doc;
          return rest;
        });
      },

      setTabOrderClicks(id, clicked) {
        updateDocument(id, (doc) =>
          doc.tabOrder && !sameIds(doc.tabOrder.clicked, clicked)
            ? { ...doc, tabOrder: { clicked: [...clicked] } }
            : doc,
        );
      },

      setFillViewOpen(open) {
        if (get().fillViewOpen !== open) set({ fillViewOpen: open });
      },

      requestFill(documentId, objectId, reveal = true) {
        set({ fillRequest: { documentId, objectId, reveal, at: Date.now() } });
      },

      clearFillRequest() {
        if (get().fillRequest) set({ fillRequest: null });
      },

      setFillFocus(id, objectId) {
        const doc = get().documents[id];
        if (!doc || (doc.fillFocus ?? null) === objectId) return;
        updateDocument(id, ({ fillFocus: _previous, ...rest }) =>
          objectId === null ? rest : { ...rest, fillFocus: objectId },
        );
      },

      setHidden(id, objectIds, hidden) {
        updateDocument(id, (doc) => toggleIn(doc, 'hidden', objectIds, hidden));
      },

      setLocked(id, objectIds, locked) {
        updateDocument(id, (doc) => toggleIn(doc, 'locked', objectIds, locked));
      },

      keepHidden(id) {
        updateDocument(id, (doc) => ({ ...doc, hiddenKept: [...(doc.hidden ?? [])] }));
      },

      setProtection(id, protection) {
        updateDocument(id, (doc) => {
          const {
            signed: _signed,
            encrypted: _encrypted,
            permissions: _permissions,
            ...rest
          } = doc;
          return {
            ...rest,
            ...(protection.signed ? { signed: true } : {}),
            ...(protection.encrypted ? { encrypted: true } : {}),
            ...(protection.permissions ? { permissions: protection.permissions } : {}),
          };
        });
      },

      setFormFields(id, formFields) {
        if ((get().documents[id]?.formFields === true) === formFields) return;
        updateDocument(id, (doc) => {
          const { formFields: _formFields, ...rest } = doc;
          return formFields ? { ...rest, formFields: true } : rest;
        });
      },

      setTemplate(id, template) {
        const current = get().documents[id]?.template;
        // 没变就什么也不做，订阅的人不用重画
        if (current?.name === template?.name && current?.shared === template?.shared) return;
        updateDocument(id, (doc) => {
          const { template: _template, ...rest } = doc;
          return template ? { ...rest, template } : rest;
        });
      },

      requestPermission(request) {
        set((state) => (state.permissionRequest ? {} : { permissionRequest: request }));
      },

      clearPermissionRequest() {
        set({ permissionRequest: null });
      },

      dropPermissionResume() {
        set((state) => {
          const request = state.permissionRequest;
          return request?.resume
            ? { permissionRequest: { documentId: request.documentId, need: request.need } }
            : {};
        });
      },

      clearHiddenAndLocked(id) {
        updateDocument(id, (doc) => {
          if (!doc.hidden?.length && !doc.locked?.length && !doc.hiddenKept) return doc;
          const { hidden: _hidden, locked: _locked, hiddenKept: _kept, ...rest } = doc;
          return rest;
        });
      },

      regroupObjects(id, { ids, from, into, index }) {
        const moved = new Set(ids);
        updateDocument(id, (doc) => {
          let changed = false;
          let scope: readonly string[] | null = null;
          let scopePage = 0;
          const pages = doc.snapshot.pages.map((page, at) => {
            if (!page.objects.some((object) => moved.has(object.id))) return page;
            // `into` 外面的各层连 `into` 自己（组的名字、锁定照原来的）
            const member = page.objects.find((o) => o.groups?.some((group) => group.id === into));
            const chain = member?.groups?.slice(0, groupPath(page.objects, into).length) ?? [];
            const regrouped = page.objects.map((object) => {
              if (!moved.has(object.id)) return object;
              const groups = object.groups ?? [];
              const depth = from === null ? -1 : groups.findIndex((group) => group.id === from);
              const next = [...chain, ...groups.slice(depth + 1)];
              const same =
                next.length === groups.length && next.every((g, i) => g.id === groups[i]!.id);
              if (same) return object;
              const { groups: _old, ...rest } = object;
              return next.length > 0 ? { ...rest, groups: next } : rest;
            });
            const objects = arrangeZOrderAbove(
              regrouped,
              new Set(regrouped.filter((object) => moved.has(object.id))),
              { index },
              (object) => object.backdrop === true,
            );
            if (objects.every((object, i) => object === page.objects[i])) return page;
            changed = true;
            const follow = scopeAfterRegroup(doc, at, { ids, into });
            if (follow !== null) {
              scope = follow;
              scopePage = at;
            }
            return { ...page, objects };
          });
          if (!changed) return doc;
          const label =
            into === from
              ? t.history.reorder.index
              : into === null
                ? t.history.regroupOut
                : t.history.regroupInto;
          let next: DocumentState = {
            ...doc,
            snapshot: { ...doc.snapshot, pages, version: doc.snapshot.version + 1, dirty: true },
            history: [...doc.history, label].slice(-MAX_HISTORY),
          };
          const follow = scope as readonly string[] | null;
          if (follow !== null) {
            next = withoutScope(next);
            if (follow.length > 0) {
              next = { ...next, groupScope: { page: scopePage, ids: follow } };
            }
          }
          return settleScope(next);
        });
      },

      reorderObjects(id, objectIds, op) {
        const selected = new Set(objectIds);
        updateDocument(id, (doc) => {
          let changed = false;
          const pages = doc.snapshot.pages.map((page) => {
            const objects = arrangeZOrderAbove(
              page.objects,
              new Set(page.objects.filter((o) => selected.has(o.id))),
              op,
              (object) => object.backdrop === true,
            );
            if (objects.every((object, i) => object === page.objects[i])) return page;
            changed = true;
            return { ...page, objects };
          });
          if (!changed) return doc;
          return {
            ...doc,
            snapshot: { ...doc.snapshot, pages, version: doc.snapshot.version + 1, dirty: true },
            history: [
              ...doc.history,
              typeof op === 'string' ? t.history.reorder[op] : t.history.reorder.index,
            ].slice(-MAX_HISTORY),
          };
        });
      },

      setFill(id, objectIds, color) {
        editObjects(id, objectIds, format(t.history.setFill, { n: objectIds.length }), (object) => {
          const look = object.appearance;
          if (look?.kind === 'rect' && look.fill) {
            return { ...object, appearance: { ...look, fill: color } };
          }
          if (look?.kind === 'text' || look?.kind === 'textBars') {
            return { ...object, appearance: { ...look, color } };
          }
          return object;
        });
      },

      setHistory(id, entries, at) {
        updateDocument(id, (doc) =>
          doc.historyAt === at && sameIds(doc.history, entries)
            ? doc
            : { ...doc, history: [...entries], historyAt: at },
        );
      },

      setOcrPage(id, page, state) {
        updateDocument(id, (doc) => {
          const pages = { ...doc.ocr };
          if (state) pages[page] = state;
          else delete pages[page];
          return { ...doc, ocr: pages };
        });
      },

      setTurnHint(id, hint) {
        updateDocument(id, (doc) =>
          doc.turnHint === hint || doc.turnHint === 'dismissed' ? doc : { ...doc, turnHint: hint },
        );
      },

      markOcrStale(id, pages) {
        updateDocument(id, (doc) => {
          const changed = pages.filter((page) => {
            const state = doc.ocr?.[page];
            return state?.status === 'done' && !state.stale;
          });
          if (changed.length === 0) return doc;
          const ocr = { ...doc.ocr };
          for (const page of changed) {
            const state = ocr[page];
            if (state?.status === 'done') ocr[page] = { ...state, stale: true };
          }
          return { ...doc, ocr };
        });
      },

      setOcrHighlight(id, highlight) {
        updateDocument(id, (doc) => {
          if (!highlight) {
            if (!doc.ocrHighlight) return doc;
            const { ocrHighlight: _removed, ...rest } = doc;
            return rest;
          }
          return { ...doc, ocrHighlight: highlight };
        });
      },

      openFind(id) {
        updateDocument(id, (doc) => ({
          ...doc,
          find: { open: true, query: doc.find?.query ?? '', focus: (doc.find?.focus ?? 0) + 1 },
        }));
      },

      setFindQuery(id, query) {
        updateDocument(id, (doc) =>
          !doc.find || doc.find.query === query ? doc : { ...doc, find: { ...doc.find, query } },
        );
      },

      closeFind(id) {
        updateDocument(id, (doc) =>
          !doc.find?.open ? doc : { ...doc, find: { ...doc.find, open: false } },
        );
      },

      setOcrScanPages(id, scanPages, checked) {
        updateDocument(id, (doc) => ({
          ...doc,
          // 偏好设置里关了“打开扫描件时自动识别”：一开始就是暂停的，用户可以在识别面板里点「继续」
          ocrAuto: {
            scanPages: [...scanPages],
            checked,
            paused: doc.ocrAuto?.paused ?? !get().settings.ocrAutoStart,
          },
        }));
      },

      notePagesChecked(id, keys) {
        updateDocument(id, (doc) => {
          if (keys === null) {
            const { checkedPages: _forgotten, ...rest } = doc;
            return rest;
          }
          if (keys.every((key) => doc.checkedPages?.has(key))) return doc;
          return { ...doc, checkedPages: new Set([...(doc.checkedPages ?? []), ...keys]) };
        });
      },

      setOcrAutoPaused(id, paused) {
        updateDocument(id, (doc) =>
          !doc.ocrAuto || doc.ocrAuto.paused === paused
            ? doc
            : { ...doc, ocrAuto: { ...doc.ocrAuto, paused } },
        );
      },

      setPageSelection(id, pages) {
        updateDocument(id, (doc) => {
          const count = doc.snapshot.pages.length;
          const next = [...new Set(pages)]
            .filter((page) => Number.isInteger(page) && page >= 0 && page < count)
            .sort((a, b) => a - b);
          const same =
            doc.pageSelection?.length === next.length &&
            next.every((page, i) => doc.pageSelection?.[i] === page);
          return same ? doc : { ...doc, pageSelection: next };
        });
      },

      setBarcodeRead(id, objectId, entry) {
        updateDocument(id, (doc) => ({
          ...doc,
          barcodeReads: new Map(doc.barcodeReads).set(objectId, entry),
        }));
      },

      setNumberPage(id, page, entry) {
        updateDocument(id, (doc) => ({
          ...doc,
          numberPages: new Map(doc.numberPages).set(page, entry),
        }));
      },

      setNumberCheckOff(id) {
        updateDocument(id, (doc) => (doc.numberCheckOff ? doc : { ...doc, numberCheckOff: true }));
      },

      setBarcodeReadOff(id) {
        updateDocument(id, (doc) => (doc.barcodeReadOff ? doc : { ...doc, barcodeReadOff: true }));
      },

      remapPages(id, pages, page, object) {
        updateDocument(id, (doc) => {
          const ids = (list: readonly string[]) =>
            list.flatMap((objectId) => object(objectId) ?? []);
          const indices = (list: readonly number[]) =>
            [...new Set(list.flatMap((index) => page(index) ?? []))].sort((a, b) => a - b);
          const ocr =
            doc.ocr &&
            Object.fromEntries(
              Object.entries(doc.ocr).flatMap(([index, state]) => {
                const to = page(Number(index));
                return to === null ? [] : [[to, state] as const];
              }),
            );
          const focus = doc.ocrHighlight?.focus;
          const focusPage = focus ? page(focus.page) : null;
          const last = Math.max(0, pages.length - 1);
          const { groupScope: scope, ...base } = doc;
          const scopePage = scope ? page(scope.page) : null;
          return settleScope({
            ...base,
            ...(scope && scopePage !== null ? { groupScope: { ...scope, page: scopePage } } : {}),
            snapshot: { ...doc.snapshot, pages },
            selection: ids(doc.selection),
            ...(doc.hidden ? { hidden: ids(doc.hidden) } : {}),
            ...(doc.locked ? { locked: ids(doc.locked) } : {}),
            ...(doc.hiddenKept ? { hiddenKept: ids(doc.hiddenKept) } : {}),
            ...(doc.tabOrder ? { tabOrder: { clicked: ids(doc.tabOrder.clicked) } } : {}),
            // 删掉了的字段编号不会再用，留着旧的也对不到别的对象上
            ...(doc.fillFocus ? { fillFocus: object(doc.fillFocus) ?? doc.fillFocus } : {}),
            ...(ocr ? { ocr } : {}),
            ...(doc.ocrHighlight
              ? {
                  ocrHighlight: {
                    ...doc.ocrHighlight,
                    focus: focus && focusPage !== null ? { ...focus, page: focusPage } : null,
                  },
                }
              : {}),
            ...(doc.ocrAuto
              ? { ocrAuto: { ...doc.ocrAuto, scanPages: indices(doc.ocrAuto.scanPages) } }
              : {}),
            ...(doc.pageSelection ? { pageSelection: indices(doc.pageSelection) } : {}),
            currentPage: page(doc.currentPage) ?? Math.min(doc.currentPage, last),
          });
        });
      },

      setSettings(settings) {
        const state = get();
        set({
          settings,
          toolOptions: { ...state.toolOptions, nudgeStep: mmToPt(settings.nudgeMm) },
          ...(settings.shortcuts === state.settings.shortcuts
            ? {}
            : { shortcutMap: userShortcutMap(settings.shortcuts) }),
        });
      },
      previewTheme(theme) {
        set({ themePreview: theme });
      },

      previewFontSize(size) {
        set({ fontSizePreview: size });
      },
      setOcrLanguage(language) {
        set({ ocrLanguage: language });
      },

      requestOcrFind() {
        set({ ocrFindRequest: get().ocrFindRequest + 1 });
      },

      requestComponentParams() {
        set({ componentParamsRequest: get().componentParamsRequest + 1 });
      },

      requestPageInfo() {
        set({ pageInfoRequest: get().pageInfoRequest + 1 });
      },

      setLastSum(id, source) {
        const last = get().documents[id]?.lastSum;
        if (last && sameSource(last, source)) return;
        updateDocument(id, (doc) => ({ ...doc, lastSum: source }));
      },

      setText(id, objectId, text) {
        editObjects(id, [objectId], t.history.setText, (object) =>
          object.appearance?.kind === 'text'
            ? { ...object, appearance: { ...object.appearance, text } }
            : object,
        );
      },

      setTextObjectFont(id, objectId, change) {
        editObjects(id, [objectId], t.history.setTextFont, (object) => {
          const look = object.appearance;
          if (look?.kind !== 'text') return object;
          return {
            ...object,
            appearance: {
              ...look,
              ...(change.size !== undefined ? { fontSize: change.size } : {}),
              ...(change.font
                ? { font: change.font.family, bold: change.font.bold, italic: change.font.italic }
                : {}),
            },
          };
        });
      },

      setPlacing(placing) {
        if (get().placing !== placing) set({ placing });
      },

      setCarrying(carrying) {
        if (get().carrying !== carrying) set({ carrying });
      },

      setStatusMessage(text, tone, action) {
        const at = Date.now();
        set({
          statusMessage:
            text === null
              ? null
              : { text, at, ...(tone ? { tone } : {}), ...(action ? { action } : {}) },
        });
      },

      setRunningJob(runningJob) {
        set({ runningJob });
      },

      setSeamDeleteQuestion(seamDeleteQuestion) {
        set({ seamDeleteQuestion });
      },

      setCanvasMenu(canvasMenu) {
        if (get().canvasMenu !== canvasMenu) set({ canvasMenu });
      },

      setTransform(transform) {
        if (get().transform !== transform) set({ transform });
      },

      setAlignTo(alignTo) {
        if (get().alignTo !== alignTo) set({ alignTo });
      },

      setLockRatio(lockRatio) {
        if (get().lockRatio !== lockRatio) set({ lockRatio });
      },

      setClipboard(clipboard) {
        set({ clipboard });
      },

      setExportTarget(exportTarget) {
        set({ exportTarget });
      },

      setImageCropTarget(imageCropTarget) {
        set({ imageCropTarget });
      },

      setTool(tool) {
        if (get().activeTool !== tool) set({ activeTool: tool });
      },

      setToolOptions(options) {
        set({ toolOptions: { ...get().toolOptions, ...options } });
      },

      setShapeSettings(patch) {
        const next = mergeShapeSettings(get().shapeSettings, patch);
        if (next !== get().shapeSettings) set({ shapeSettings: next });
      },

      setPaintRole(role) {
        if (get().paintRole !== role) set({ paintRole: role });
      },

      setLastPicked(color) {
        set({ lastPicked: color });
      },

      dropNamedColors(id) {
        const stale = (original: AppColor['original']) =>
          original?.color.space === 'named' && original.documentId === id;
        const { shapeSettings, lastPicked } = get();
        // 只给 `#rrggbb` 原色就清掉
        const settings = mergeShapeSettings(shapeSettings, {
          ...(stale(shapeSettings.fillOriginal) ? { fillColor: shapeSettings.fillColor } : {}),
          ...(stale(shapeSettings.strokeOriginal)
            ? { strokeColor: shapeSettings.strokeColor }
            : {}),
        });
        if (settings !== shapeSettings) set({ shapeSettings: settings });
        if (lastPicked && stale(lastPicked.original)) set({ lastPicked: { hex: lastPicked.hex } });
        updateDocument(id, (doc) => ({ ...doc, colorEpoch: (doc.colorEpoch ?? 0) + 1 }));
      },

      setTextSize(size) {
        if (!Number.isFinite(size) || size < TEXT_SIZE_MIN || size > TEXT_SIZE_MAX) return;
        if (get().textSize !== size) set({ textSize: size });
      },

      setTextStyle(patch) {
        set((state) => {
          const font = patch.font?.trim();
          const color = patch.color === undefined ? null : normalizeHex(patch.color);
          const lineHeight = patch.lineHeight;
          const { tracking, indent } = patch;
          const next = {
            textFont:
              font !== undefined && font.length <= TEXT_FONT_MAX_CHARS ? font : state.textFont,
            textBold: patch.bold ?? state.textBold,
            textItalic: patch.italic ?? state.textItalic,
            textColor: color ?? state.textColor,
            textAlign: patch.align ?? state.textAlign,
            textLineHeight:
              lineHeight !== undefined &&
              Number.isFinite(lineHeight) &&
              lineHeight >= TEXT_LINE_HEIGHT_MIN &&
              lineHeight <= TEXT_LINE_HEIGHT_MAX
                ? lineHeight
                : state.textLineHeight,
            textTracking:
              tracking !== undefined &&
              Number.isInteger(tracking) &&
              tracking >= TEXT_TRACKING_MIN &&
              tracking <= TEXT_TRACKING_MAX
                ? tracking
                : state.textTracking,
            textIndent:
              indent !== undefined &&
              indent >= 0 &&
              Math.fround(indent) <= Math.fround(TEXT_INDENT_MAX)
                ? indent
                : state.textIndent,
          };
          const unchanged =
            next.textFont === state.textFont &&
            next.textBold === state.textBold &&
            next.textItalic === state.textItalic &&
            next.textColor === state.textColor &&
            next.textAlign === state.textAlign &&
            next.textLineHeight === state.textLineHeight &&
            next.textTracking === state.textTracking &&
            next.textIndent === state.textIndent;
          // 一项也没变：原样返回，订阅的人不会被叫醒
          return unchanged ? state : next;
        });
      },

      setPointer(pointer) {
        const current = get().pointer;
        if (
          current === pointer ||
          (current &&
            pointer &&
            current.page === pointer.page &&
            current.x === pointer.x &&
            current.y === pointer.y)
        ) {
          return;
        }
        set({ pointer });
      },

      toggleRulers() {
        set({ showRulers: !get().showRulers });
      },

      setViewAids(patch) {
        set({ viewAids: { ...get().viewAids, ...patch } });
      },

      setGuidesLocked(locked) {
        set({ guidesLocked: locked });
      },

      addGuide(id, pageKey, axis, position) {
        if (!get().documents[id]) return null;
        const guide = { id: ++guideCounter, axis, position };
        updateDocument(id, (doc) => ({ ...doc, guides: withGuide(doc.guides, pageKey, guide) }));
        const { viewAids } = get();
        if (!viewAids.showGuides) set({ viewAids: { ...viewAids, showGuides: true } });
        return guide.id;
      },

      moveGuide(id, from, guideId, to, position) {
        updateDocument(id, (doc) => {
          const guide = doc.guides?.get(from)?.find((each) => each.id === guideId);
          if (!guide || (from === to && guide.position === position)) return doc;
          const guides = from === to ? doc.guides : withoutGuide(doc.guides, from, guideId);
          return { ...doc, guides: withGuide(guides, to, { ...guide, position }) };
        });
      },

      removeGuide(id, pageKey, guideId) {
        updateDocument(id, (doc) => {
          if (!doc.guides?.get(pageKey)?.some((guide) => guide.id === guideId)) return doc;
          return { ...doc, guides: withoutGuide(doc.guides, pageKey, guideId) };
        });
      },

      clearGuides(id) {
        updateDocument(id, (doc) => {
          if (!doc.guides?.size) return doc;
          const { guides: _guides, ...rest } = doc;
          return rest;
        });
      },

      transformGuides(id, pageKey, matrix) {
        updateDocument(id, (doc) => {
          if (!doc.guides?.has(pageKey)) return doc;
          return { ...doc, guides: transformPageGuides(doc.guides, pageKey, matrix) };
        });
      },

      rekeyGuides(id, rekey) {
        updateDocument(id, (doc) =>
          doc.guides ? { ...doc, guides: rekeyGuideMap(doc.guides, rekey) } : doc,
        );
      },

      setGuideDialog(target) {
        set({ guideDialog: target });
      },

      toggleFrameStats() {
        const next = !get().showFrameStats;
        set({ showFrameStats: next, frameStats: next ? get().frameStats : null });
      },

      setFrameStats(summary) {
        set({ frameStats: summary });
      },

      setBenchmarkRunning(running) {
        set({ benchmarkRunning: running });
      },

      setWorkspace(id) {
        set({ workspace: id });
      },

      setComponentPanelMode(mode) {
        set({ componentPanelMode: mode });
      },

      setComponentView(view) {
        set({ componentView: view });
      },

      noteComponentUsed(id) {
        const next = withRecentComponent(get().recentComponents, id);
        if (next !== get().recentComponents) set({ recentComponents: next });
      },

      restoreComponentPrefs(recent, groups) {
        set({ recentComponents: recent, componentGroupsOpen: groups });
      },

      setComponentGroupOpen(category, open) {
        const groups = get().componentGroupsOpen;
        if (groups[category] !== open)
          set({ componentGroupsOpen: { ...groups, [category]: open } });
      },

      togglePanelsHidden() {
        set({ panelsHidden: !get().panelsHidden });
      },

      setCollapsedPanels(panels) {
        if (!sameIds(get().collapsedPanels, panels)) set({ collapsedPanels: [...panels] });
      },

      setOpenPanels(panels) {
        if (!sameIds(get().openPanels, panels)) set({ openPanels: [...panels] });
      },
    };
  });
}

/** 换掉字段的名字、编号（空的名字、没有编号就不带）。 */
function withField(
  object: PageObject,
  field: { readonly name: string | undefined; readonly tab: number | undefined },
): PageObject {
  const { field: _old, ...component } = object.component!;
  const next = {
    ...(field.name ? { name: field.name } : {}),
    ...(field.tab === undefined ? {} : { tab: field.tab }),
  };
  return {
    ...object,
    component: Object.keys(next).length > 0 ? { ...component, field: next } : component,
  };
}

/** 出进到的编组。没进时返回原来的。 */
function withoutScope(doc: DocumentState): DocumentState {
  if (!doc.groupScope) return doc;
  const { groupScope: _left, ...rest } = doc;
  return rest;
}

/** 进到的组还在不在、选区是不是还在组里面：组没了退到还在的那一层，选到了组外面就全出来。 */
function settleScope(doc: DocumentState): DocumentState {
  const scope = doc.groupScope;
  if (!scope) return doc;
  const trimmed = trimScope(doc.snapshot.pages, scope);
  if (!trimmed) return withoutScope(doc);
  const byId = pageIndex(doc.snapshot.pages[trimmed.page]!.objects).byId;
  const inside = doc.selection.every((id) => {
    const object = byId.get(id);
    return object !== undefined && inScope(object, trimmed.page, trimmed);
  });
  if (!inside) return withoutScope(doc);
  return trimmed === scope ? doc : { ...doc, groupScope: trimmed };
}

/** 取消批注和表单域的选择；本来就没有时返回原来的。 */
function withoutAnnotSelection(doc: DocumentState): DocumentState {
  if (!doc.annotSelection) return doc;
  const { annotSelection: _selected, ...rest } = doc;
  return rest;
}

/** 换文档时出进到的编组（原来那份文档的）。没有要改的返回原来的。 */
function leaveGroups(
  documents: Readonly<Record<string, DocumentState>>,
  from: string | null,
  to: string,
): Readonly<Record<string, DocumentState>> {
  const previous = from !== null && from !== to ? documents[from] : undefined;
  return previous?.groupScope ? { ...documents, [from!]: withoutScope(previous) } : documents;
}

/** 把对象加进（`on` 为真）或拿出隐藏、锁定的记录；加进去的同时从选区里去掉。没变时返回原来的。 */
function toggleIn(
  doc: DocumentState,
  key: 'hidden' | 'locked',
  ids: readonly string[],
  on: boolean,
): DocumentState {
  const current = doc[key] ?? [];
  // 一个编组里可能有几千个对象
  const had = new Set(current);
  const given = new Set(ids);
  const next = on
    ? [...current, ...ids.filter((id) => !had.has(id))]
    : current.filter((id) => !given.has(id));
  if (sameIds(current, next)) return doc;
  const selection = on ? doc.selection.filter((id) => !given.has(id)) : doc.selection;
  return { ...doc, [key]: next, selection };
}

function sameIds<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 应用级单例；测试可用 createEditorStore() 建独立实例 */
export const editorStore: EditorStore = createEditorStore();

export function useEditorStore<T>(selector: (state: EditorState) => T): T {
  return useStore(editorStore, selector);
}

export function activeDocument(state: EditorState): DocumentState | undefined {
  return state.activeDocumentId ? state.documents[state.activeDocumentId] : undefined;
}

/** 现在界面用哪一档灰度：偏好设置里正在试看的，不然是存着的那个（认不出的按默认）。 */
export function shownTheme(state: EditorState): ThemeName {
  const theme = state.themePreview ?? state.settings.theme;
  return themeNames.includes(theme) ? theme : DEFAULT_THEME;
}

/** 现在界面用哪一档字号：偏好设置里正在试看的，不然是存着的那个（认不出的按默认）。 */
export function shownFontSize(state: EditorState): FontSizeName {
  const size = state.fontSizePreview ?? state.settings.fontSize;
  return fontSizeNames.includes(size) ? size : DEFAULT_FONT_SIZE;
}

/** 当前文档是不是在自由变换中（《交互设计》2.2）。 */
export function transformActive(state: EditorState): boolean {
  return state.transform !== null && state.transform.documentId === state.activeDocumentId;
}

/** 文字工具新建文字现在用的样式（选项栏、字符面板、段落面板改的就是它）。 */
export function newTextStyle(state: EditorState): TextStyle {
  return {
    font: state.textFont,
    bold: state.textBold,
    italic: state.textItalic,
    size: state.textSize,
    color: state.textColor,
    align: state.textAlign,
    lineHeight: state.textLineHeight,
    tracking: state.textTracking,
    indent: state.textIndent,
  };
}

/**
 * 按 id 找对象。对象 id 带页序号前缀（`p{n}-…`）时直接去那一页找，否则逐页找。
 */
export function findObject(
  doc: Pick<DocumentState, 'snapshot'>,
  id: string,
): { page: number; object: PageObject } | undefined {
  const prefix = /^p(\d+)-/.exec(id);
  const pages = prefix ? [doc.snapshot.pages[Number(prefix[1])]] : doc.snapshot.pages;
  for (const page of pages) {
    if (!page) continue;
    // 按对象列表缓存的索引：选中一个很大的编组时一次要找几千个
    const object = pageIndex(page.objects).byId.get(id);
    if (object) return { page: page.index, object };
  }
  return undefined;
}
