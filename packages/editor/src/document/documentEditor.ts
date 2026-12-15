import type { DocumentFont, FontChoice, SystemFont } from '@magpdf/protocol';
import type { Point, Rect } from '../geometry';
import type { ComponentValues, PlaceableComponent } from './components';
import type { Matrix } from './pageSpace';
import type { ImageKind } from './types';
import type { ZOrderTarget } from './zOrder';

/** 对一页上的若干对象做同一个变换。 */
export interface PageTransform {
  /** 页序号 */
  readonly page: number;
  readonly ids: readonly string[];
  /** 页面坐标（pt，左上角为原点，y 向下）里的仿射变换 */
  readonly matrix: Matrix;
}

/** 文字对象现在的文字（属性面板显示、修改）。 */
export interface TextInfo {
  readonly content: string;
  /** 字体名，去掉了子集前缀；读不出时为空 */
  readonly font: string;
  /** 字号（pt） */
  readonly size: number;
  readonly editable: boolean;
  /** 不能改时的原因，可以直接显示 */
  readonly reason?: string;
}

/** 对象画出来用的颜色，`#rrggbb`；没有填充（描边）时为 null。 */
export interface StyleInfo {
  readonly fill: string | null;
  readonly stroke: string | null;
}

/** 一页上用到的字体（字体面板用）：引擎排好的顺序，一款字体（名字加状态）一项。 */
export interface PageFontList {
  /** 页序号 */
  readonly page: number;
  readonly fonts: readonly DocumentFont[];
}

/** 改普通文字对象的字体、字号：至少给一样，两样都给时算一步。 */
export interface TextFontChange {
  readonly font?: FontChoice;
  /** 字号（pt） */
  readonly size?: number;
}

/** 改完之后引擎给的字体名和字号，和再读一次文字详情读到的一样。 */
export interface TextFontResult {
  readonly font: string;
  readonly size: number;
}

/**
 * 调用的人想自己说明结果时给的回调（字符面板把原因写进状态栏、让控件退回原来的值）。给了它：做成了调 `done`，
 * 做不成调 `failed`（`message` 是引擎写给用户看的原因，可以直接显示），宿主不再弹框；没给的话做不成时由
 * 宿主弹框告诉用户。两个回调二选一、只调一次。
 */
export interface EditFeedback<R = void> {
  readonly done?: (result: R) => void;
  readonly failed: (message: string) => void;
}

/**
 * 一份文档的修改入口。
 *
 * 引擎打开的文档，修改由引擎执行（方案 3.1：界面只持有只读快照，所有修改都以命令发给引擎）：
 * 画布把工具产生的修改交给它，结果经快照的更新回到界面上。没有它的文档（模拟文档）直接改 store 里的快照。
 *
 * 这些方法都立即返回，不等引擎。做不成的时候（比如这一页只能叠加内容）由宿主告诉用户，界面恢复原状。
 */
export interface DocumentEditor {
  /** 变换对象。几页上都有选中的对象时每页一条，各页的矩阵都是那一页的页面坐标里的。 */
  transformObjects(changes: readonly PageTransform[]): void;
  deleteObjects(ids: readonly string[]): void;
  /**
   * 置入组件，左上角放在 `at`（页面坐标，pt）。放好之后选中它。参数用默认值；`values` 里给了的项（文字工具新建
   * 文字时给内容、字号和不是默认值的样式）换掉默认值。给了 `feedback` 时引擎拒绝（比如选的字体不能用）由它说明。
   */
  placeComponent(
    page: number,
    kind: PlaceableComponent,
    at: Point,
    values?: Partial<ComponentValues>,
    feedback?: EditFeedback,
  ): void;
  /** 把用户选中的图片嵌到页面中，左上角放在 `at`。`kind` 不给时是普通图片。 */
  placeImage?(page: number, file: File, at: Point, kind?: ImageKind): void;
  /** 改图片印章、签名的不透明度（0.3–1）。 */
  setImageOpacity?(id: string, opacity: number): void;
  /**
   * 裁剪一页：只留 `rect`（这一页现在的页面坐标，pt）里的部分。改的是页面的可见区域，内容不动；页面不先改，
   * 新的尺寸随页面列表回来。
   */
  cropPage?(page: number, rect: Rect): void;
  /**
   * 改组件参数，只给要改的项。按新参数重新生成，左上角不动。给了 `feedback` 时引擎拒绝由它说明
   * （字符面板、段落面板改文本组件的样式时用）。
   */
  updateComponent(id: string, values: Partial<ComponentValues>, feedback?: EditFeedback): void;
  /** 读文字对象的文字。不是文字对象（或者是文本组件）时为 null。这一个要等引擎。 */
  readText(id: string): Promise<TextInfo | null>;
  /** 把文字对象的文字换掉（方案 5.2 三级回退）。换了字体时由宿主在状态栏上说一声。 */
  setText(id: string, text: string): void;
  /** 读对象的颜色。这一个要等引擎。 */
  readStyle(id: string): Promise<StyleInfo>;
  /** 改填充色（`#rrggbb`），不透明度不动。 */
  setFill(ids: readonly string[], color: string): void;
  /**
   * 系统里装的字体（`font.system`，字体下拉用）：有汉字的排在前面，引擎排好的顺序不要再动。每个引擎会话只问
   * 一次，之后用缓存；问不到时拒绝，下一次再问。
   */
  listFonts?(): Promise<readonly SystemFont[]>;
  /**
   * 这几页上用到的字体（`font.document`，字体面板用）：每页一项，顺序和 `pages` 一样；`pages` 是页序号，一次最多
   * 100 页，不能重复。只读：不进编辑队列、不产生历史记录，但会等这份文档排着的修改都发出去再问，查到的是修改之后的
   * 样子。等的时候被删掉的页不问，也不在结果里；文档关了、引擎在重启、问的页一页都不在了时拒绝。
   */
  documentFonts?(pages: readonly number[]): Promise<readonly PageFontList[]>;
  /**
   * 改普通文字对象的字体、字号（`edit.setTextFont`，文字内容、位置、颜色不变）。文本组件的字体在组件参数里，
   * 用 {@link updateComponent}。不能改的（文字不能编辑、字体不许嵌入、字体里缺字）由 `feedback.failed` 说明原因；
   * 没给 `feedback` 时由宿主弹框。做成了 `feedback.done` 得到引擎给的字体名和字号。
   */
  setTextFont?(id: string, change: TextFontChange, feedback?: EditFeedback<TextFontResult>): void;
  /**
   * 调整层级。页面不先改：引擎可能拒绝（对象分在几段内容流里时跨段挪不了），由宿主告诉用户原因；
   * 新的顺序随对象列表回来。
   */
  reorder(ids: readonly string[], op: ZOrderTarget): void;
  undo(): void;
  redo(): void;
  /** 撤销或重做到历史记录的第 `index` 条之后（0 是打开时的样子），历史记录面板点了一条时用。 */
  jumpHistory(index: number): void;
}
