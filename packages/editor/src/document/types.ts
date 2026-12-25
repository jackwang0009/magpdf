import type { FieldInfo, FontSubstitution, GroupInfo, ImageInfo, TextBox } from '@magpdf/protocol';
import type { Rect } from '../geometry';
import type {
  CheckboxOptions,
  ComponentValues,
  PlaceableComponent,
  StampBorder,
} from './components';

/** 置入的图片是哪一种：普通图片、图片印章、签名。印章和签名按正片叠底盖在页面上，可以调不透明度。 */
export type ImageKind = 'image' | 'seal' | 'signature';

/** 协议里的 `ImageInfo.kind`（字符串）收窄成 {@link ImageKind}；不认识的按普通图片。 */
export function imageKindOf(image: Pick<ImageInfo, 'kind'>): ImageKind {
  return image.kind === 'seal' || image.kind === 'signature' ? image.kind : 'image';
}

/**
 * 界面持有的文档只读快照（方案 3.1）：对象列表、包围盒、少量属性。
 * 模拟文档和引擎打开的文档共用这一套形状：引擎的对象摘要（`@magpdf/protocol` 的 `ObjectSummary`，
 * PDF 用户空间）由 `engine/engineSession.ts` 换算成这里的页面坐标。
 */

/** 对象种类（方案 4.1）。`other` 是引擎认不出种类的对象。 */
export type ObjectType = 'text' | 'path' | 'image' | 'shading' | 'form' | 'component' | 'other';

export type ComponentKind = 'barcode' | 'textStamp' | 'amountWords';

/** 模拟渲染用的外观，引擎接入后由位图代替，界面不再需要。 */
export type MockAppearance =
  | {
      readonly kind: 'textBars';
      readonly lines: number;
      readonly lineHeight: number;
      readonly barHeight: number;
      readonly color: string;
      /** 每行相对宽度 0–1，缺省为 1 */
      readonly widths?: readonly number[];
    }
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly fontSize: number;
      readonly color: string;
      /** 字体的族名（字符面板改过之后有）；没有就是页面用的默认字体 */
      readonly font?: string;
      readonly bold?: boolean;
      readonly italic?: boolean;
      readonly align?: 'left' | 'center' | 'right';
      readonly lineHeight?: number;
    }
  | {
      readonly kind: 'rect';
      readonly fill?: string;
      readonly stroke?: string;
      readonly strokeWidth?: number;
    }
  | {
      readonly kind: 'image';
      readonly color: string;
      readonly label?: string;
    }
  | {
      readonly kind: 'barcode';
      readonly content: string;
      /** 模块宽度（pt） */
      readonly moduleWidth: number;
      /** 条高（pt） */
      readonly barHeight: number;
      readonly showText: boolean;
    }
  | (CheckboxOptions & {
      readonly kind: 'checkbox';
      readonly boxSize: number;
      readonly label: string;
      readonly color: string;
    })
  | {
      readonly kind: 'stamp';
      readonly text: string;
      readonly color: string;
      /** 角度，度 */
      readonly angle: number;
      readonly border?: StampBorder;
      readonly fontSize?: number;
    };

export interface PageObject {
  readonly id: string;
  readonly type: ObjectType;
  readonly componentKind?: ComponentKind;
  readonly name: string;
  /** 用户起的名字（`edit.setMeta`，存在文件里）：有它时各处显示它，没有时显示 {@link name}。 */
  readonly customName?: string;
  /** 所在的编组，从最外层到最里层；不在编组里时没有这一项。同一页上编号一样的对象是同一组。 */
  readonly groups?: readonly GroupInfo[];
  /**
   * 页面坐标，pt，左上角为原点，y 向下。有剪切的对象（{@link clipped}）是露出来的那一部分，不是整个对象；一点都
   * 露不出来的是整个对象（点不中）。
   */
  readonly bbox: Rect;
  /**
   * 文件里锁着：套打底图，或者用 `edit.setMeta` 锁的（对象自己、或者所在的组）。画布上点不中。只在这次打开有效的
   * 锁定（存不进文件的）不在这里，在 store 的 `locked` 里。
   */
  readonly locked?: boolean;
  /**
   * 为 false 时在画布上点选、框选都跳过它：不可见文字、完全透明的对象、铺满页面的白色底块（方案 4.3）。
   * 这些对象仍然列在图层面板里，可以从那里选中。缺省为 true。
   */
  readonly pickable?: boolean;
  /** 模拟文档的外观。引擎打开的文档由引擎渲染的位图显示，没有这一项。 */
  readonly appearance?: MockAppearance;
  /**
   * 置入组件的种类和参数，属性面板据此显示、修改参数。`substituted` 是文本组件选的字体里缺字、这些字换了别的字体
   * 画时引擎给的说明（字符面板在字体下面提示）。`box`、`field`、`modified` 见《接口协议》的 `ComponentInfo`。
   */
  readonly component?: {
    readonly kind: PlaceableComponent;
    readonly values: ComponentValues;
    readonly substituted?: FontSubstitution;
    /** 有框的文本才有：框里实际用的字号、放不放得下、组件整体放大几倍。这时 `bbox` 是框 */
    readonly box?: TextBox;
    /** 字段设过的名字和填写顺序（套打，方案 10.6）；都没设过时没有这一项 */
    readonly field?: FieldInfo;
    /** 内容被别的软件改过、和记下的参数对不上了；按参数重新生成以后就没有这一项 */
    readonly modified?: boolean;
    /** 更新版本的 MagPDF 做的：参数改不了（能整体挪动、缩放、删除），见 `store/pageAccess` 的 `tooNewReason` */
    readonly tooNew?: boolean;
  };
  readonly image?: ImageInfo;
  /**
   * 裁剪过的图（`edit.cropImage`，或者别的软件裁的）：`bbox` 是露出来的那一块，不是整张图的。
   */
  readonly cropped?: boolean;
  /**
   * 有剪切路径（`edit.setClip` 剪的，或者文件里原来就有的；裁剪过的图也算）：只露出一部分，`bbox` 是露出来的
   * 那一部分。
   */
  readonly clipped?: boolean;
  /**
   * 转过的角度不是 90° 的整数倍。条码这样时，按页面方向单向拉长它就斜了、扫不出来，宽高只能一起改（见
   * `store/transformLimits`）。
   */
  readonly tilted?: boolean;
  /**
   * 形状工具画的图形：描边伸出 `bbox` 外面多少（pt），这时 `bbox` 是图形本身的外框，不含线宽。点选、估算画出来的
   * 范围时要放大这么多。别的对象没有，`bbox` 已经包着描边。
   */
  readonly outset?: number;
  /**
   * 本次打开以后新加的对象（置入的组件）。只能叠加内容的页上，原有的对象不能改，新加的可以（方案 2.3）。
   */
  readonly added?: boolean;
  /** MagPDF 写的 OCR 文字层（看不见的文字，方案 6.2 第 4 步）。 */
  readonly ocrText?: boolean;
  /**
   * 所在的 PDF 图层（可选内容组）的名字，几层套着时是最里面那一层；不在图层里的、套打底图没有。图层面板最外层按它
   * 收行（见 `shell/panels/layerTree`）。
   */
  readonly layer?: string;
  /**
   * 套打底图（方案 10.6）：只在屏幕上显示、不打印的那个对象。它总是锁定的、画布上点不到，在图层面板里是最下面
   * 的一层，别的对象不能调到它下面。
   */
  readonly backdrop?: boolean;
  /**
   * 设成不打印的对象（`edit.setMeta`，存在文件里）：屏幕上照常显示、能改，打印时不输出。套打底图不记这一项
   * （见 {@link backdrop}）。
   */
  readonly noPrint?: boolean;
}

export interface PageSnapshot {
  readonly index: number;
  /** 引擎的页面编号：调页面顺序、删页时跟着页走（参考线按它记）。模拟文档没有 */
  readonly key?: number;
  /** pt */
  readonly width: number;
  /** pt */
  readonly height: number;
  /** 从底到顶的绘制顺序 */
  readonly objects: readonly PageObject[];
  /**
   * 页面画面的修订号：它变了，这一页的瓦片才需要重画。
   * 引擎打开的文档用它，因为换一个页面对象不等于画面变了（对象列表是后到的，修改先在界面上乐观更新）。
   * 模拟文档不给，页面对象换了就算画面变了。
   */
  readonly revision?: number;
  /**
   * 修订号这一次是怎么变的：从 `since` 变过来，画面只有 `rect`（页面坐标，pt）这一块变了。画布看到修订号
   * 正是从 `since` 变过来的，就只重画和 `rect` 相交的瓦片；对不上（中间漏看了一次）或者没有这一项，整页重画。
   */
  readonly damage?: { readonly since: number; readonly rect: Rect };
  /**
   * 有值表示这一页没有通过保真校验（方案 2.3）：只能在上面添加内容，原有的对象可以选中、查看，
   * 不能移动、缩放、删除。`reason` 是引擎给的具体原因，供排查用；给用户看的说法由界面统一写。
   * `readOnly` 为 true 时连添加内容都不行（内容组借用页面资源又补不了、文件里有坏的页）：什么都加不了、改不了，
   * 整页操作（插入、删除、移动、旋转、裁剪）照常；这时 `reason` 是写给用户看的一句话，可以直接显示。
   * 规则写在 `store/pageAccess.ts`。
   */
  readonly overlayOnly?: { readonly reason: string; readonly readOnly?: true };
  /**
   * 为 true 表示知道这一页现在没有裁剪（这次打开里取消过裁剪，或者引擎说没什么可取消的）。引擎给的页面信息里
   * 没有整页多大（MediaBox），别的时候裁没裁过不知道。
   */
  readonly uncropped?: boolean;
  /** 页面的旋转（`/Rotate`，度）。引擎打开的文档取到这一页的摆法以后才有；模拟文档没有 */
  readonly rotate?: number;
  /** 页面的可见区域 `[左, 下, 右, 上]`（PDF 用户空间，pt，没有旋转过），和 `rotate` 一起取到 */
  readonly cropBox?: readonly [number, number, number, number];
  /** 为 true 表示对象列表还没取到过（引擎打开的文档一页一页取） */
  readonly unlisted?: boolean;
  /**
   * 打开时问引擎认出的扫描页（`ocr.pageKinds`）：没有文字层的、有文字层的。普通页、没问过的（后来插进来的）没有
   */
  readonly scan?: 'scan' | 'scanWithText';
}

export interface DocumentSnapshot {
  readonly id: string;
  readonly name: string;
  readonly dirty: boolean;
  /** 每次本地修改加 1；引擎接入后换成引擎推送的文档版本号 */
  readonly version: number;
  readonly pages: readonly PageSnapshot[];
}

/** A4 页面尺寸（pt） */
export const A4 = { width: 595.276, height: 841.89 } as const;
