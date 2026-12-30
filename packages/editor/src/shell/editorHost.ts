import { createContext, useContext } from 'react';
import type {
  AboutInfo,
  BatchCheckResult,
  BatchTableOptions,
  BatchTableResult,
  CompPreview,
  DiagnosticsExportResult,
  DiagnosticsPreview,
  ExportFormat,
  ExportImagesStarted,
  ImposeLayout,
  JobKind,
  OriginalExported,
  OverlayBase,
  OverlayBaseCut,
  OverlayBasePage,
  PrintCheck,
  PrintPreview,
  PrintSettings,
  PrinterCapabilities,
  PrinterInfo,
  PrinterMemory,
  SplitGuess,
  SplitMargins,
} from '@magpdf/protocol';
import type { TileProvider } from '../canvas/tileProvider';
import type { PlaceableComponent } from '../document/components';
import type { DocumentEditor } from '../document/documentEditor';
import type { OcrLanguage } from '../document/ocr';
import type { ImageKind } from '../document/types';
import type { Rect } from '../geometry';
import type { SettingsHost } from '../settings';
import type { CheckSummary } from './barcodeCheck';

/** {@link EditorHost.renderRegion} 画出来的一块页面：PNG 的 data URL 和它的像素宽高。 */
export interface RegionImage {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

/** 拖进窗口的文件里没能打开的一个（{@link EditorHost.openDroppedFiles}）。 */
export interface DroppedFileFailure {
  /** 文件名；没有取到路径的文件没有名字，是空串 */
  readonly name: string;
  /** 没打开的原因，能直接给用户看 */
  readonly message: string;
}

/** 一批拖进窗口的文件处理完的结果。 */
export interface DroppedFilesResult {
  /** 打开了（或者本来就开着、切过去了）几份文档 */
  readonly opened: number;
  /** 没能打开的文件，按拖进来的先后；一个都没有出错时是空的 */
  readonly failures: readonly DroppedFileFailure[];
}

/**
 * 外壳向“宿主”要的东西：真实文档怎么打开、它们的瓦片找谁要、修改交给谁。
 * 桌面应用里宿主是接着引擎的 `EngineSession`；没有宿主时（浏览器里看界面、测试）外壳用模拟文档。
 */
export interface EditorHost {
  /**
   * 文件 > 打开。用户取消时正常结束；打不开时拒绝，原因由外壳告诉用户
   * （协议的错误对象或 Error，用 `describeError` 取文字）。有打开密码的也正常结束，接着经 `passwords` 问密码。
   */
  openDocument(): Promise<void>;
  /**
   * 把拖进窗口的文件当 PDF 打开（《用户手册》第 4 节）：一次可以有好几个，按给的先后一个一个打开，本来就开着的
   * 切过去，打开之后最后一份显示在前面。打不开的文件（不是 PDF、文件夹、损坏）不影响别的：连同原因放在结果的
   * `failures` 里，外壳合并成一条提示；有打开密码的不算打不开，经 `passwords` 问密码，别的不等它。只有整件事做
   * 不成时才拒绝（比如这台电脑上的 WebView2 太旧），
   * 原因由外壳告诉用户（用 `describeError` 取文字）。宿主没有这一项时，拖进窗口的文件只是被拦下，不会打开。
   */
  openDroppedFiles?(files: readonly File[]): Promise<DroppedFilesResult>;
  /** 某份文档的瓦片来源。不是宿主打开的文档返回 undefined，画布退回模拟来源。 */
  tileProvider(documentId: string): TileProvider | undefined;
  /** 某份文档的修改入口。不是宿主打开的文档返回 undefined，修改直接落在 store 的快照上。 */
  documentEditor(documentId: string): DocumentEditor | undefined;
  /**
   * 一种组件按默认参数生成的样子（`comp.preview`），拖着往页上放、点了卡片等着放时画出来。和文档没关系；同一种
   * 同时只问一次，问到的记着（日期按当天分开记），失败的不记。宿主没有这一项时按模拟文档画空框。
   */
  componentPreview?(kind: PlaceableComponent): Promise<CompPreview>;
  /** 等待这份文档已提交的修改完成，关闭前用它核对未保存状态。 */
  waitForEdits?(documentId: string): Promise<void>;
  /**
   * 保存（`saveAs` 为真时另存为，由主进程弹对话框）。等文档上在途的修改都有了结果再存。结果由宿主自己告诉
   * 用户（成功写状态栏，失败弹提示），返回的 Promise 不会拒绝：存好了是 true，没存（出错、另存为时取消、
   * 不是宿主打开的文档）是 false。
   */
  saveDocument?(documentId: string, saveAs: boolean): Promise<boolean>;
  /**
   * 识别一页的文字（本机 OCR，方案 6.2）。结果写进 store 里这份文档的 `ocr`，失败也记在那里，
   * 返回的 Promise 在识别完时完成，不会拒绝。别的页正在识别时排队；这一页已经在识别、不是宿主打开的文档
   * 时什么也不做。宿主没有这一项时识别面板只显示说明。
   *
   * 有这一项的宿主打开文档后还会在后台自动识别扫描页（方案 6.2 第 5 步），进度看 store 里的 `ocrAuto`，
   * 改它的 `paused` 暂停、继续。
   */
  recognizePage?(documentId: string, page: number, language: OcrLanguage): Promise<void>;
  /**
   * 把这一页识别出的文字写成看不见的文字层（方案 6.2 第 4 步），保存之后用其他软件打开也能搜索、复制。
   * 这一页已经有 MagPDF 写的文字层时换掉它。是一步可以撤销的修改；失败按修改失败提示用户。
   * 这一页还没有识别完时什么也不做。返回的 Promise 在这一步做完（或失败）时完成，不会拒绝。
   */
  applyOcrLayer?(documentId: string, page: number): Promise<void>;
  /**
   * 页面面板的缩略图（《接口协议》6.3 `render.thumbnail`）：页面画进 `width` × `height` 像素的框里（保持比例），
   * 返回 PNG 的 data URL。引擎空闲时才画，不耽误画布。不是宿主打开的文档、页不存在、出错时是 null，不会拒绝。
   * 宿主没有这一项时页面面板只画页框。
   */
  pageThumbnail?(
    documentId: string,
    page: number,
    width: number,
    height: number,
  ): Promise<string | null>;
  /**
   * 把页面上的一块按 `dpi` 画成 PNG（《接口协议》6.3 `render.region`），提取印章用（方案 11.6）。`rect` 是页面坐标
   * （左上角为原点、显示方向、pt，和 `PageObject.bbox` 一样），伸出页面可见区域的部分由引擎裁掉；`dpi` 在 36–1200 之间。
   * 画的是页面显示出来的样子（含批注、未保存的修改），只读。返回的宽高是裁过之后那一块的像素大小。
   * 文档不是宿主打开的、页不存在、这一块太小或太大、画不出来时拒绝，原因是能直接给用户看的话（用 `describeError` 取）。
   * 宿主没有这一项时，“提取印章”里没有“当前文档的页面”。
   */
  renderRegion?(documentId: string, page: number, rect: Rect, dpi: number): Promise<RegionImage>;
  /**
   * 旋转这几页（《接口协议》6.2 `page.rotate`）：`angle` 是 90 的倍数，正的顺时针。只改页面的旋转，内容不动，
   * 只能叠加内容的页也能转。是一步可以撤销的修改；失败按修改失败提示用户。返回的 Promise 在这一步做完
   * （或失败）时完成，不会拒绝。
   */
  rotatePages?(documentId: string, pages: readonly number[], angle: number): Promise<void>;
  /**
   * 把认出放倒了的这几页转正（《交互设计》5.6）：照各页识别结果里的角度转（`page.rotate`），角度一样的几页一起转、
   * 角度不一样的分几次（撤销也要撤几次）。没认出放倒的、点了以后识别结果对不上了的页不动。转过的页重新识别。
   * 返回的 Promise 在做完（或失败）时完成，不会拒绝。
   */
  turnPages?(documentId: string, pages: readonly number[]): Promise<void>;
  /**
   * 给这几页纠偏（`page.deskew`，几页一步撤销）：没识别过的先识别出歪了多少，没歪的在状态栏说一声，歪了的转过来。
   * 有一页识别不出来、纠偏不了就一页也不做。做完重新识别。返回的 Promise 在做完（或失败）时完成，不会拒绝。
   */
  deskewPages?(documentId: string, pages: readonly number[]): Promise<void>;
  /**
   * 删掉这几页（《接口协议》6.2 `page.delete`）。是一步可以撤销的修改，撤销时页面放回原处。不能删掉全部页面
   * （全选时什么也不做）。返回的 Promise 在页面列表换成删过之后的样子（或者失败）时完成，不会拒绝。
   */
  deletePages?(documentId: string, pages: readonly number[]): Promise<void>;
  /**
   * 把这几页挪到第 `to` 页（《接口协议》6.2 `page.move`）：挪过去之后这几页按原来的先后挨着，第一页在第 `to`
   * 页（0 起，最大是页数减去挪的页数）。是一步可以撤销的修改。返回的 Promise 在页面列表换成挪过之后的样子
   * 时得到 true；失败、位置没变时得到 false，不会拒绝。
   */
  movePages?(documentId: string, pages: readonly number[], to: number): Promise<boolean>;
  /**
   * 在第 `at` 页（0 起，最大是页数）插入一页空白页，宽高是 pt（《接口协议》6.2 `page.insert`）。是一步可以撤销的
   * 修改。返回的 Promise 在页面列表里有了这一页时得到 true；失败时得到 false，不会拒绝。
   */
  insertBlankPage?(documentId: string, at: number, width: number, height: number): Promise<boolean>;
  /**
   * 从文件插入页面：主进程弹对话框选一份 PDF，它的全部页插在第 `at` 页（`page.insert`）。是一步可以撤销的修改。
   * 返回的 Promise 在页面列表里有了这些页时得到 true；用户取消、失败时得到 false，不会拒绝。
   */
  insertPagesFromFile?(documentId: string, at: number): Promise<boolean>;
  /**
   * 提取页面：主进程弹对话框，把这几页（按给的先后）存成一份新的 PDF（`page.extract`）。不是修改。成功了状态栏
   * 说一声；返回的 Promise 得到有没有存成，不会拒绝。
   */
  extractPages?(documentId: string, pages: readonly number[]): Promise<boolean>;
  /** 清空本机的识别缓存（`ocr.clearCache`）。清完在状态栏说删了多少，失败弹提示；不会拒绝。 */
  clearOcrCache?(): Promise<void>;
  /**
   * 取消裁剪：这几页的可见区域回到整个 MediaBox（`page.setCropBox`，`rect` 为 null），可以撤销。新的页面尺寸到了
   * 才完成；返回的 Promise 得到有没有变（都没裁过时为 false），不会拒绝。裁剪本身走画布上的裁剪工具
   * （{@link DocumentEditor.cropPage}）。
   */
  resetCropBox?(documentId: string, pages: readonly number[]): Promise<boolean>;
  /** 用户要关掉整个程序（点了窗口的关闭按钮、Alt+F4）。外壳问过要不要保存再调 {@link exit}。返回取消订阅的函数。 */
  onExitRequest?(listener: () => void): () => void;
  /** 关掉程序（外壳已经问过要不要保存）。 */
  exit?(): void;
  /** 宿主有事要告诉用户（引擎重启了、文档没能恢复）。返回取消订阅的函数。 */
  onNotice(listener: (notice: HostNotice) => void): () => void;
  /**
   * 按网格拆分完成之后，宿主自动检查了新文档里的条码（《交互设计》6.6，需要 {@link PrintHost.check}），查出了
   * 问题：外壳弹“条码检查”对话框。查完没问题、没有查（页数太多）、中途停了都不报。返回取消订阅的函数。
   */
  onBarcodeIssues?(listener: (report: BarcodeIssueReport) => void): () => void;
  /** 崩溃恢复（方案 9.3、《交互设计》6.9）。宿主没有这一项时外壳不问。 */
  readonly recovery?: RecoveryHost;
  /** 打开有密码的文档时问密码（《交互设计》6.9）。宿主没有这一项时不问。 */
  readonly passwords?: PasswordHost;
  /**
   * 用权限密码解开这份文档的限制（方案 9.4、《交互设计》6.9“权限”）：解开了这次打开期间不再拦，store 里的
   * `permissions` 随之去掉。密码不对时以 `E_PASSWORD_WRONG` 拒绝。宿主没有这一项时解不开。
   */
  unlockDocument?(documentId: string, password: string): Promise<void>;
  /** 桌面主进程维护的本机印章、签名库。 */
  readonly stampLibrary?: StampLibrary;
  /** 偏好设置存在哪里（桌面应用里是主进程的 settings.json）。不给的话外壳退回本地存储 */
  readonly settings?: SettingsHost;
  /** 本机模板库和真实 PDF 草稿。 */
  readonly templates?: TemplateHost;
  /**
   * 最近打开过的文档（启动页和“文件”菜单里的那份列表）。宿主没有这一项时启动页只有两个按钮，菜单里没有
   * “最近打开的文档”。
   */
  readonly recent?: RecentHost;
  /** 套打：用空白单据做带底图的文档（方案 10.6）。宿主没有这一项时菜单里没有“新建套打模板…”。 */
  readonly overlay?: OverlayHost;
  /**
   * 关于和诊断包（方案 13.4）。宿主没有这一项时（浏览器里看界面、测试）“关于”用替身（没有 PDFium、识别引擎的
   * 版本，也没有第三方许可声明），“导出诊断包…”不能用。
   */
  readonly diagnostics?: DiagnosticsHost;
  /** 按序号批量生成（方案 11.7）。宿主没有这一项时菜单里没有“批量生成…”。 */
  readonly batch?: BatchHost;
  /** 按网格拆分页面（方案 11.7）。宿主没有这一项时页面菜单里没有“按网格拆分…”。 */
  readonly split?: SplitHost;
  /** 拼版（《交互设计》6.18）。宿主没有这一项时菜单里没有“拼版…”。 */
  readonly impose?: ImposeHost;
  /** 打印（方案 9.4）。宿主没有这一项时文件菜单里的“打印…”不能用。 */
  readonly print?: PrintHost;
  /** 记着打印偏移、纸张的打印机（偏好设置“打印”页）。宿主没有这一项时偏好设置里没有这一页。 */
  readonly printerMemory?: PrinterMemoryHost;
  /**
   * 导出为图片（方案 9.1、《交互设计》6.12）：排在这份文档已经提交的修改后面，让主进程问存到哪里、起任务进程
   * （导出的是改完的样子）。用户在选位置那一步取消了得到 null；开始不了时拒绝，原因可以直接显示。进度在 store 的
   * `runningJob`，取消用 {@link EditorHost.cancelJob}，做完、失败由宿主在状态栏说。宿主没有这一项时菜单里的
   * “导出为图片…”不能用。
   */
  exportImages?(
    documentId: string,
    request: ExportImagesRequest,
  ): Promise<ExportImagesStarted | null>;
  /** 在资源管理器里选中某次导出（任务编号）的第一张图。打不开时拒绝，原因可以直接显示。 */
  revealExport?(jobId: number): Promise<void>;
  /**
   * 帮助 >「用户手册」：用系统默认浏览器打开程序旁边的手册。没有这个文件（开发版）时以“没有找到用户手册”拒绝。
   * 宿主没有这一项时菜单里的“用户手册”灰着。
   */
  openManual?(): Promise<void>;
  /**
   * 导出原图（《交互设计》6.16）：把 `objectId` 这张图本身（不是画一遍页面）导出来。排在这份文档已经提交的修改后面，
   * 让主进程弹“另存为”、写文件；只读，开着的文档不变。用户取消了选位置时得到 null；做不成时拒绝，原因可以直接显示。
   * 宿主没有这一项时各处的“导出原图…”灰着。
   */
  exportOriginal?(documentId: string, objectId: string): Promise<OriginalExported | null>;
  /** 在资源管理器里选中某次导出原图（`exportId`）写出的文件。打不开时拒绝，原因可以直接显示。 */
  revealOriginal?(exportId: number): Promise<void>;
  /**
   * 优化保存（方案 9.1、《交互设计》6.13）：排在这份文档已经提交的修改后面，照另存为的顺序：主进程弹“另存为”，选好了
   * 地方才写识别文字层（取消时开着的文档什么都不变），再起任务进程把现在的样子优化着存成另一份文件。进度在 store 的
   * `runningJob`，取消用 {@link EditorHost.cancelJob}。结果由宿主自己告诉用户（做完写状态栏，开始不了、没做成弹提示），
   * 返回的 Promise 不会拒绝：任务起来了是 true，用户在选位置那一步取消了、开始不了是 false。宿主没有这一项时菜单里的
   * “优化保存…”不能用。
   */
  optimizeSave?(documentId: string): Promise<boolean>;
  /**
   * 取消正在进行的任务（批量生成、拆分、拼版、打印、导出、优化保存，store 的 `runningJob`）。随后任务按取消结束。
   */
  cancelJob?(jobId: number): void;
}

/** “导出为图片”对话框定下来的这一次要导出什么（{@link EditorHost.exportImages}）。 */
export interface ExportImagesRequest {
  /** 页序号（从 0 数），按文档先后、不重复；有 `only` 时只有一页 */
  readonly pages: readonly number[];
  /** 只导出这几个对象（界面里的对象编号，都在那一页上）；省略时导出整页 */
  readonly only?: readonly string[];
  readonly format: ExportFormat;
  /** 36–1200 */
  readonly dpi: number;
  /** 1–100，PNG 不管它 */
  readonly quality: number;
  /** 画不画套打底图 */
  readonly backdrop: boolean;
}

/**
 * 关于 MagPDF、导出诊断包（方案 13.4、《接口协议》12 节）。导出和读声明都由主进程经手：界面不传路径，保存的位置
 * 是主进程弹的系统对话框里选的，要附上的文档按文档编号找。出错时以可以直接显示的原因拒绝。
 */
export interface DiagnosticsHost {
  /** “关于”对话框要显示的内容。 */
  about(): Promise<AboutInfo>;
  /** 第三方许可声明的全文；程序旁边没有声明文件（开发版）时是 null。 */
  thirdPartyLicenses(): Promise<string | null>;
  /**
   * 导出前给用户看的清单：诊断包里一定会有什么、各多大，以及 `documentId` 那份文档能不能附上。`documentId` 是
   * null 表示没有当前文档（结果里没有 `document`）。
   */
  preview(documentId: string | null): Promise<DiagnosticsPreview>;
  /**
   * 导出诊断包：主进程弹系统的保存对话框，写 zip。`attachDocumentId` 是要附上的文档，null 表示不附。
   * 用户在保存对话框里取消时得到 `saved: false`。
   */
  export(attachDocumentId: string | null): Promise<DiagnosticsExportResult>;
  /** 在资源管理器里显示刚导出的那个文件（没导出过时拒绝）。 */
  reveal(): Promise<void>;
}

/** 拆分之后自动检查条码查出的问题（只有查出问题才报）。 */
export interface BarcodeIssueReport {
  /** 检查的是哪份文档 */
  readonly documentId: string;
  /** 问题清单，里面的页序号是报告这一刻的页序（检查期间删掉的页不在里面） */
  readonly summary: CheckSummary;
}

/** 总数、起始值、步长（《组件参数定义》4.5）。 */
export interface BatchParams {
  readonly total: number;
  readonly start: number;
  readonly step: number;
}

/** 正在进行的任务：批量生成、拆分、拼版、打印、导出为图片或者优化保存（状态栏上显示进度）。 */
export interface RunningJob {
  readonly jobId: number;
  readonly kind: JobKind;
  readonly done: number;
  readonly total: number;
}

export interface BatchHost {
  /**
   * 生成前检查和预览（`batch.check`）：每一张都按参数定义查一遍，给出前 3 张和最后一张的样子。`params` 不给时
   * 按模板里的序号组件。不是宿主打开的文档、总数不对时拒绝。
   */
  check(documentId: string, params?: BatchParams): Promise<BatchCheckResult>;
  /**
   * 开始生成：在任务进程里做，编辑照常。检查不通过时拒绝，原因可以直接显示；开始了就完成，进度在 store 的
   * `runningJob`，取消用 {@link EditorHost.cancelJob}，做完了新文档自动打开，失败时提示用户。
   */
  start(documentId: string, params: BatchParams): Promise<void>;
  /**
   * 给 `documentId` 这份模板选一份表格（主进程弹“选择表格”对话框，从这份文档所在的目录开始，路径记在主进程里）；
   * 用户取消是 null。`table` 是主进程给的编号，只在这次运行里有效。对话框弹不出来时拒绝，原因可以直接显示。
   *
   * 下面三个有一个没有，对话框里就没有“按表格”。
   */
  pickTable?(documentId: string): Promise<PickedTable | null>;
  /**
   * 按表格检查和预览（`batch.checkTable`）。表格读不了、文件没了、选项不通、编号失效、不是宿主打开的文档时
   * 拒绝，原因可以直接显示。
   */
  checkTable?(
    documentId: string,
    table: number,
    options: BatchTableOptions,
  ): Promise<BatchTableResult>;
  /**
   * 开始按表格生成（主进程再查一遍，有问题时拒绝，原因可以直接显示）；开始了就完成，进度、取消、做完和
   * {@link start} 一样。
   */
  startTable?(documentId: string, table: number, options: BatchTableOptions): Promise<void>;
}

/** 选好的表格：主进程给的编号和文件名（不带文件夹）。 */
export interface PickedTable {
  readonly table: number;
  readonly name: string;
}

/** 怎么拆（《货代业务规则》2.5）：列数、行数，页边距和输出的标签宽高都是 pt；`labelSize` 为 null 时每页和格子一样大。 */
export interface SplitGrid {
  readonly cols: number;
  readonly rows: number;
  readonly margins: SplitMargins;
  readonly labelSize: readonly [number, number] | null;
}

export interface SplitHost {
  /** 按第 `page` 页（从 0 数）上的空白带推断网格（`split.detect`），没认出来时是 null。 */
  detect(documentId: string, page: number): Promise<SplitGuess | null>;
  /**
   * 把这几页按网格拆成一份新文档：在任务进程里做，编辑照常。拆的是改完的样子；开始不了时拒绝，原因可以直接
   * 显示。进度在 store 的 `runningJob`，取消用 {@link EditorHost.cancelJob}，做完了新文档自动打开。
   */
  start(documentId: string, pages: readonly number[], grid: SplitGrid): Promise<void>;
}

export interface ImposeHost {
  /**
   * 把这几页（页序号，按给的先后，可以重复）照 `layout`（长度 pt）拼到一张张大纸上、生成一份新文档：在任务进程里
   * 做，编辑照常。拼的是改完的样子；开始不了时拒绝，原因可以直接显示。进度在 store 的 `runningJob`（数的是纸），取消用
   * {@link EditorHost.cancelJob}，做完了新文档自动打开。
   */
  start(documentId: string, pages: readonly number[], layout: ImposeLayout): Promise<void>;
}

/** 每张纸打印多页时，一张纸上有哪些页（页序号从 0 数）。纸竖着读还是横着读照整个任务的第一页定。 */
export interface PreviewSheet {
  /** 整个打印任务的第一页 */
  readonly firstPage: number;
  /** 这一张上的页，按打印的先后，可以重复；不超过每张的页数 */
  readonly pages: readonly number[];
}

/** 每张纸打印多页时，要查的这一页放在纸上第几格。 */
export interface CheckSlot {
  /** 整个打印任务的第一页（页序号从 0 数） */
  readonly firstPage: number;
  /** 第几格，按打印的先后从 0 数 */
  readonly slot: number;
}

/**
 * 打印（《交互设计》6.3、方案 9.4）：打印机的事（列表、纸张、驱动设置）由主进程问 Windows，预览由引擎按设置把页面
 * 排在纸上画出来，打印在任务进程里做。页都是页序号（从 0 数）：宿主在这一刻就换成 pageId，排在这份文档已经提交的
 * 修改后面问引擎，打印的是改完的样子。出错时以可以直接显示的原因拒绝。
 */
export interface PrintHost {
  /** 系统里装的打印机，默认打印机在最前；一台都没有时是空的。 */
  printers(): Promise<readonly PrinterInfo[]>;
  /**
   * 这台打印机的纸张、分辨率、能不能双面等。`devmode` 是驱动设置（上一次 {@link properties} 返回的），
   * 不给时按驱动的默认值。
   */
  capabilities(printer: string, devmode?: string | null): Promise<PrinterCapabilities>;
  /** 弹驱动自己的设置对话框；返回改过的驱动设置，用户取消时是 null。 */
  properties(printer: string, devmode?: string | null): Promise<string | null>;
  /**
   * 第 `page` 页按 `settings` 排在纸上的样子：整张纸的 PNG，加上页面落在纸上的位置、哪里打不出来。`width` 是
   * 预览图的像素宽度。每张纸打印多页时 `sheet` 给这一张上的页（`page` 是其中第一个），返回值的 `pages` 是每一页
   * 落在哪里。
   */
  preview(
    documentId: string,
    page: number,
    settings: PrintSettings,
    width: number,
    sheet?: PreviewSheet,
  ): Promise<PrintPreview>;
  /**
   * 开始打印这几页（按打印的先后，可以重复、倒序）：在任务进程里做，编辑照常。进度在 store 的 `runningJob`，
   * 取消用 {@link EditorHost.cancelJob}，做完、失败、取消由宿主在状态栏说。开始了得到 true；打印到文件的打印机
   * 用户在“存到哪里”那一步取消了，得到 false。开始不了时拒绝。
   */
  start(documentId: string, pages: readonly number[], settings: PrintSettings): Promise<boolean>;
  /**
   * 打印前条码检查（方案 11.5、《交互设计》6.3）：第 `page` 页按 `settings` 打出来之后，上面的条码扫不扫得出；
   * 返回这一页上找到的全部条码（没问题的也在里面）。`settings` 是 null 表示还没选打印机：纸张就是页面本身、
   * 实际大小，按 203 dpi 的标签打印机算。每张纸打印多页时 `slot` 给这一页放在第几格，按缩放、挪到那一格以后查。
   * 和 {@link preview} 一样排在这份文档已经提交的修改后面。一次只问一页（引擎同一时间只做一件事，A4 的一页要零点
   * 几秒）。宿主没有这一项时打印对话框里没有条码检查，打印照旧。
   */
  check?(
    documentId: string,
    page: number,
    settings: PrintSettings | null,
    slot?: CheckSlot,
  ): Promise<PrintCheck>;
  /**
   * 打一张打印校准页（《交互设计》6.4）：用 `settings` 里的打印机、驱动设置、纸张、颜色、标签模式和偏移（别的
   * 设置主进程不管），和打印一样在任务进程里做，进度在 store 的 `runningJob`。打到文件的打印机用户在“存到哪里”
   * 那一步取消了，得到 null。开始不了时拒绝。做完、取消由宿主在状态栏说。宿主没有这一项和
   * {@link rememberOffset} 时，打印对话框里没有“打印校准页”。
   */
  calibrate?(settings: PrintSettings, options: CalibrationOptions): Promise<CalibrationRun | null>;
  /** 记下这台打印机的打印偏移（X、Y，mm，向右、向下为正），记着的纸张不动。记不下时拒绝。 */
  rememberOffset?(printer: string, offsetMm: [number, number]): Promise<void>;
}

/** 记着偏移或纸张的一台打印机（settings.json 的 `printers`）。 */
export type PrinterRecord = PrinterMemory & { readonly printer: string };

/** 偏好设置“打印”页要的（《交互设计》6.8）。每一项马上生效；出错时以可以直接显示的原因拒绝。 */
export interface PrinterMemoryHost {
  /** 记着的打印机，按名字排。 */
  list(): Promise<readonly PrinterRecord[]>;
  /** 改这台打印机的打印偏移（X、Y，mm），记着的纸张不动。 */
  setOffset(printer: string, offsetMm: [number, number]): Promise<void>;
  /** 忘掉这台打印机记着的偏移和纸张（没有这一台也算成功），返回剩下的。 */
  forget(printer: string): Promise<readonly PrinterRecord[]>;
}

/** 打校准页时要告诉宿主的（{@link PrintHost.calibrate}）。 */
export interface CalibrationOptions {
  /** 这台打印机把文档存成文件：做完时说“已保存”，不说“送到打印机” */
  readonly toFile: boolean;
  /**
   * 打印对话框关掉时中止。没中止时打不成的原因只经 {@link CalibrationRun.finished} 告诉对话框（它是模态的，弹的
   * 提示框会被挡在后面）；中止了就由宿主照常弹提示。
   */
  readonly watching: AbortSignal;
}

/** 在打的一张校准页。 */
export interface CalibrationRun {
  /** 任务结束：做完是 true，取消了是 false；没打成时拒绝，原因可以直接显示。 */
  readonly finished: Promise<boolean>;
  /** 取消这次打印。对话框开着时状态栏上的“取消”点不到。 */
  cancel(): void;
}

export interface TemplateEntry {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  /**
   * 软件自带的内置模板（方案 11.7，编号以 `builtin:` 开头），不是用户存进模板库的。内置模板排在列表最前面，
   * 顺序固定。宿主给的老数据没有这个字段时，会话补成 false，界面里不用判 undefined。
   */
  readonly builtin: boolean;
  /** 套打模板：文档里有底图。老数据没有这个字段时，会话补成 false。 */
  readonly overlay: boolean;
  readonly pageCount: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly thumbnail: string | null;
  /** 在哪个共享文件夹里（文件夹编号）；我的模板、内置模板是 null。老数据没有时会话补成 null。 */
  readonly folder: string | null;
  /**
   * 共享模板的页数、尺寸、缩略图还没读过：这时页数、尺寸是 0，缩略图是 null，要请宿主看一眼
   * （{@link TemplateLibraryHost.preview}）。老数据没有时会话补成 false。
   */
  readonly pending: boolean;
  /**
   * 这份 PDF 当不了模板的原因（坏了、不是 PDF），可以直接给用户看；能用时是 null。有打开密码的不算，见
   * `locked`。老数据没有时会话补成 null。
   */
  readonly problem: string | null;
  /** 有打开密码：看不到页数和缩略图，从它新建时会问密码。老数据没有时会话补成 false。 */
  readonly locked: boolean;
}

/** 一个共享文件夹（偏好设置里添加的，同步盘、网络共享里的普通文件夹）。 */
export interface TemplateFolder {
  readonly id: string;
  /** 完整路径：只用来给用户看，界面从不拿路径做事 */
  readonly path: string;
  /** 文件夹自己的名字 */
  readonly name: string;
}

/** 一个共享文件夹里的模板。 */
export interface SharedTemplates {
  readonly templates: readonly TemplateEntry[];
  /** PDF 太多，只列出了前一部分 */
  readonly truncated: boolean;
}

/** 导入时没导入的一个文件。 */
export interface TemplateImportFailure {
  /** 文件名；没有取到路径的文件没有名字，是空串 */
  readonly name: string;
  /** 没导入的原因，能直接给用户看 */
  readonly message: string;
}

/** 导入一批文件的结果。 */
export interface TemplateImportResult {
  /** 导入进“我的模板”的，按文件的先后 */
  readonly imported: readonly TemplateEntry[];
  readonly failures: readonly TemplateImportFailure[];
}

/**
 * 管理模板（方案 10.1、10.2、10.4，《交互设计》6.1）。界面从不给路径，只给编号；改名、删除、导出之类的文件操作都在
 * 主进程里做。出错时以可以直接显示的原因拒绝。
 */
export interface TemplateLibraryHost {
  /** 偏好设置里添加的共享文件夹。只看设置，不碰磁盘。 */
  folders(): Promise<readonly TemplateFolder[]>;
  /** 弹系统的选文件夹对话框添加一个共享文件夹；取消是 null，返回添加以后的全部。 */
  addFolder(): Promise<readonly TemplateFolder[] | null>;
  /** 不再列出这个文件夹（文件不删），返回剩下的。 */
  removeFolder(id: string): Promise<readonly TemplateFolder[]>;
  /** 列一个共享文件夹里的模板。缓存里有预览的带上，没有的是 `pending`。 */
  sharedList(folder: string): Promise<SharedTemplates>;
  /** 读一份共享模板的页数、尺寸、缩略图（打不开的写在 `problem`，有打开密码的 `locked`，都不拒绝）。 */
  preview(id: string): Promise<TemplateEntry>;
  /** 改名称、分类。共享模板是改文件名、挪子文件夹，编号跟着变。 */
  update(id: string, name: string, category: string): Promise<TemplateEntry>;
  /** 删掉。共享模板删的是文件夹里的文件。 */
  remove(id: string): Promise<void>;
  /** 打开模板本身来编辑（已经开着就切过去）；有打开密码的经 `passwords` 问密码。 */
  edit(id: string): Promise<void>;
  /** 把模板导出成单个 PDF：主进程弹对话框。返回存成的文件名，用户取消是 null。 */
  exportTemplate(id: string): Promise<string | null>;
  /** 主进程弹对话框（可多选 PDF）导入进“我的模板”；用户取消是 null。 */
  importTemplates(): Promise<TemplateImportResult | null>;
  /** 把拖进来的 PDF 导入进“我的模板”。宿主没有这一项时拖到对话框上什么也不做。 */
  importDropped?(files: readonly File[]): Promise<TemplateImportResult>;
}

/**
 * 用空白单据新建套打文档（方案 10.6、《交互设计》6.7）。选文件、读文件、写文档都由主进程经手，界面不传路径。
 * 出错时以可以直接显示给用户的原因拒绝。
 */
export interface OverlayHost {
  /** 弹系统对话框选底图；取消是 null。 */
  pickBase(): Promise<OverlayBase | null>;
  /** 选好的文件的另一页（从 0 数）。 */
  basePage(page: number): Promise<OverlayBasePage>;
  /** 新建套打文档并打开。 */
  create(cut: OverlayBaseCut): Promise<void>;
}

/** 新建文档从哪里来：模板库里的一份模板，或者按这个纸张建的空白文档。 */
export type NewDocumentSource =
  | { readonly kind: 'template'; readonly id: string }
  | {
      readonly kind: 'blank';
      /** 页面宽、高（pt，已经按方向换好） */
      readonly width: number;
      readonly height: number;
      /** 页数 */
      readonly pages: number;
    };

export interface TemplateHost {
  /** 内置模板在前、用户自己的模板在后。 */
  list(): Promise<readonly TemplateEntry[]>;
  /**
   * 新建一份未命名的草稿并打开。内置模板、共享模板的编号原样传回来，由主进程认出。有打开密码的模板建好草稿之后经
   * `passwords` 问密码。
   */
  create(source: NewDocumentSource): Promise<void>;
  /**
   * 把这份文档存成模板。分类和名称在那个地方已经有了时，`options.replace` 为真就换掉它，否则拒绝。偏好设置
   * “保存时写入文字层”开着时，存之前照保存那样把认好的识别文字写进文档。
   */
  store(
    documentId: string,
    name: string,
    category: string,
    options?: StoreTemplateOptions,
  ): Promise<StoredTemplate>;
  /** 管理模板。宿主没有这一项时，管理的菜单项、卡片的右键菜单、“共享模板”分组都不出现。 */
  readonly library?: TemplateLibraryHost;
  /**
   * 最近从它们新建过文档的模板编号，新的在前。模板还在不在由界面和列表对。宿主没有这一项时“新建”对话框里
   * 没有“最近使用”这一组。
   */
  readonly recentTemplates?: () => Promise<readonly string[]>;
}

/** “最近打开的文档”里的一条（{@link RecentHost.documents}）。 */
export interface RecentDocument {
  /** 主进程给的编号，打开、从列表里去掉都认它 */
  readonly id: string;
  /** 文件名 */
  readonly name: string;
  /** 所在文件夹的完整路径，只给界面显示 */
  readonly folder: string;
  /** 打开（或另存为成这个路径）的时间，Unix 毫秒 */
  readonly at: number;
}

/** 最近打开过的文档。 */
export interface RecentHost {
  /** 新的在前，最多 10 条。不去看文件还在不在（可能在断开的网络盘上） */
  documents(): Promise<RecentDocument[]>;
  /**
   * 打开列表里的一份。和 {@link EditorHost.openDocument} 一样：打不开时拒绝，原因由外壳告诉用户；
   * 有打开密码的也正常结束，接着经 `passwords` 问密码。
   */
  open(id: string): Promise<void>;
  /** 从列表里去掉一条；不给编号就是全部清空。返回剩下的列表 */
  remove(id?: string): Promise<RecentDocument[]>;
}

/** 存储为模板时的另外两样（{@link TemplateHost.store}）。 */
export interface StoreTemplateOptions {
  /** 存到哪个共享文件夹（文件夹编号）；null、省略是“我的模板” */
  readonly folder?: string | null;
  /** 那个地方已经有同分类同名的：换掉它 */
  readonly replace?: boolean;
}

/** 存进模板库的那一个模板，外加存之前写识别文字层的结果（没有要写的时两项都没有）。 */
export interface StoredTemplate extends TemplateEntry {
  /** 写了几页识别文字层 */
  readonly writtenLayers?: number;
  /** 有页写不进去（只能查看的页、不许修改的文档）：哪几页、为什么，可以直接显示 */
  readonly skippedLayers?: string;
}

export type StampKind = Exclude<ImageKind, 'image'>;

export interface StampEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: StampKind;
  /** Base64 编码的 PNG 缩略图。设了密码的只有长边 16 像素的小图，只看得出颜色和大概的形状。 */
  readonly thumbnail: string;
  /** 设了密码：每次置入、当骑缝章用都要先输密码（《交互设计》4.2）。 */
  readonly protected: boolean;
}

export interface StampSource {
  readonly name: string;
  readonly mime: string;
  readonly data: string;
}

/** 设置、更改、去掉密码时给的东西（{@link StampLibrary.setPassword}）。 */
export interface StampPasswordChange {
  /** 现在的密码：已经设了密码的要给对，没设的不看 */
  readonly current?: string;
  /** 新密码；不给就是去掉密码 */
  readonly next?: string;
}

/** 印章库。失败时以协议的错误对象拒绝，用 `describeError` 取给用户看的话。 */
export interface StampLibrary {
  list(): Promise<readonly StampEntry[]>;
  /** 库里已经有这张图时返回原来那条，设了密码的照样是设了密码的。 */
  import(kind: StampKind, name: string, data: string): Promise<StampEntry>;
  /**
   * 读出原图。设了密码的要给 `password`，没给、给错了以 `E_SEAL_PASSWORD` 拒绝；没设密码的不看它。
   */
  read(kind: StampKind, id: string, password?: string): Promise<StampSource>;
  /**
   * 设置、更改、去掉这一枚的密码，返回改好的那一条（缩略图跟着变）。现在的密码不对以 `E_SEAL_PASSWORD` 拒绝。
   */
  setPassword(kind: StampKind, id: string, change: StampPasswordChange): Promise<StampEntry>;
  remove(kind: StampKind, id: string): Promise<void>;
}

/** 上次没有正常退出时开着的一份文档。 */
export interface RecoverableDocument {
  readonly id: string;
  /** 文件名，不带目录 */
  readonly name: string;
  /** 上次修改的时间，Unix 毫秒 */
  readonly modifiedMs: number;
  /** 有没保存的修改的自动备份：重新打开时修改一起恢复（方案 9.3） */
  readonly unsaved: boolean;
}

export interface RecoveryHost {
  /** 可以恢复的文档；没有就是空的。外壳启动时问一次。 */
  list(): Promise<readonly RecoverableDocument[]>;
  /** 用户答复了：重新打开 `ids` 这几份，其余的放弃。之后不再问。 */
  resolve(ids: readonly string[]): Promise<void>;
}

/** 一份等着输打开密码的文档。路径在主进程手里，界面只拿到号和文件名。 */
export interface PasswordRequest {
  readonly token: number;
  readonly name: string;
}

export interface PasswordHost {
  /** 有文档等着输密码时告诉 `listener`；订阅时已经在等的也按先后交过来。返回取消订阅的函数。 */
  subscribe(listener: (request: PasswordRequest) => void): () => void;
  /** 用这个密码打开，打开了的接进界面。密码不对时以 `E_PASSWORD_WRONG` 拒绝，这一份接着等。 */
  open(token: number, password: string): Promise<void>;
  /** 不开了。 */
  cancel(token: number): void;
}

export interface HostNotice {
  readonly kind: 'info' | 'error';
  /** 可以直接显示的中文 */
  readonly message: string;
}

export const EditorHostContext = createContext<EditorHost | null>(null);

/** 当前的宿主；没有时为 null。 */
export function useEditorHost(): EditorHost | null {
  return useContext(EditorHostContext);
}
