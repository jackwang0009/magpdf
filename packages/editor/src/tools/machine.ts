import type { DocPermissions, PermissionNeed, ShapeKind } from '@magpdf/protocol';
import type { HitTester } from '../document/hitTest';
import type { PageLayout } from '../document/pageLayout';
import type { Matrix } from '../document/pageSpace';
import type { SnapContext, SnapFeedback } from '../document/snapping';
import type { PageObject, PageSnapshot } from '../document/types';
import type { Point, Rect, Size } from '../geometry';
import { documentRestriction, isFrozenObject } from '../store/pageAccess';
import type { ViewState } from '../view/viewState';
import type { CommandId } from './shortcuts';
import type { ToolId } from './tools';

/**
 * 工具状态机的公共协议：纯函数 `transition(state, event, ctx) → { state, effects }`。
 * 状态机不碰 DOM、不碰 store，副作用由 CanvasController 执行，便于单测。
 */
export interface ToolPointerEvent {
  readonly type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel';
  /** 视口内 CSS px 坐标 */
  readonly screen: Point;
  /** 文档坐标（pt，布局空间） */
  readonly doc: Point;
  /** 0 左键，1 中键，2 右键 */
  readonly button: number;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly ctrl: boolean;
}

export interface ToolCommandEvent {
  readonly type: 'command';
  readonly command: CommandId;
}

export interface ToolCancelEvent {
  /** 失焦、切换工具等外部打断 */
  readonly type: 'cancel';
}

export type ToolEvent = ToolPointerEvent | ToolCommandEvent | ToolCancelEvent;

export interface ObjectRef {
  readonly page: number;
  readonly object: PageObject;
  /** 对象包围盒在文档（布局）坐标中的位置 */
  readonly docRect: Rect;
}

/** 批注和表单域里的几个，在同一页上；`page` 是页序号。 */
export interface AnnotTargets {
  readonly page: number;
  readonly ids: readonly number[];
}

/** 批注和表单域（《交互设计》2.8）：只有选择工具用。页都是页序号。 */
export interface AnnotContext {
  /** 这个屏幕点下面最上面的批注；没有是 null */
  readonly hit: (screen: Point) => { readonly page: number; readonly id: number } | null;
  /** 现在选中的（只算还在的）；没有是 null */
  readonly selected: AnnotTargets | null;
  /** 记着有选中的（删掉了的也算，撤销以后会回来）：点空白、取消选择时一起清掉 */
  readonly held: boolean;
  /** 这个批注在文档坐标里的框 */
  readonly box: (page: number, id: number) => Rect | undefined;
  /** 这一页上的批注不能挪删：页连添加都不行，或者整份文档不许修改 */
  readonly frozen: (page: number) => boolean;
  /** 这几个里有不能挪删的时的原因；都能动是 null */
  readonly fixed: (page: number, ids: readonly number[]) => string | null;
}

export interface ToolContext {
  readonly view: ViewState;
  readonly viewport: Size;
  readonly layout: PageLayout;
  readonly pages: readonly PageSnapshot[];
  readonly hitTester: HitTester;
  readonly selection: readonly string[];
  readonly objectById: (id: string) => ObjectRef | undefined;
  /** 文档坐标 → 屏幕坐标 */
  readonly docToScreen: (p: Point) => Point;
  readonly screenToDoc: (p: Point) => Point;
  readonly options: ToolOptions;
  /** 形状工具现在选的形状（不给是矩形） */
  readonly shapeKind?: ShapeKind;
  /** 点到的对象换成要一起选中的那些（编组，见 `document/groups`）；不给就照原样 */
  readonly expand?: (ids: readonly string[]) => readonly string[];
  /** 批注和表单域；不给就当页面上没有 */
  readonly annots?: AnnotContext;
  /** 进到了编组里面：在哪一页、这一层里的对象、它们的外框（文档坐标） */
  readonly scope?: {
    readonly page: number;
    readonly members: ReadonlySet<string>;
    readonly bounds: Rect;
  };
  /** 图层面板里只在这次打开锁定的对象：`pages` 里标了 `locked`，`objectById` 给的没标 */
  readonly uiLocked?: ReadonlySet<string>;
  /** 吸附：拖动时能吸的东西和阈值；没开“吸附”时不给 */
  readonly snap?: SnapContext;
  /**
   * 这一页本身为什么不能往上加东西（给用户看的一句话，见 `store/pageAccess`）；能加是 null。不给就都能加。整份文档的
   * 权限限制另看 `permissions`：不许修改时画、放的工具不直接说原因，弹密码框。
   */
  readonly addBlocked?: (page: number) => string | null;
  /** 整份文档的权限限制（`DocumentState.permissions`）；没有限制时不给 */
  readonly permissions?: DocPermissions | undefined;
  /**
   * 这些对象做不了翻转、斜切（`distort`）或旋转（`rotate`）时的原因，能做是 null；`uniform` 有原因时宽、高只能一起
   * 按比例改（边中点也一样）。不给就都能做。
   */
  readonly limits?: {
    readonly distort: (ids: readonly string[]) => string | null;
    readonly rotate: (ids: readonly string[]) => string | null;
    readonly uniform?: (ids: readonly string[]) => string | null;
  };
}

export interface ToolOptions {
  /** 框选判定：相交（默认）或完全包含 */
  readonly marqueeMode: 'intersect' | 'contain';
  /** 微移步长（pt），默认 0.1 mm */
  readonly nudgeStep: number;
  /** 拖动判定阈值（px） */
  readonly dragThreshold: number;
}

/** 拖动时光标旁边的数（pt）：移动了多少，或者现在多大。 */
export type Measure =
  | { readonly kind: 'move'; readonly dx: number; readonly dy: number }
  | { readonly kind: 'size'; readonly width: number; readonly height: number };

/** 交互过程中的临时图形，由叠加层绘制（不进 store） */
export interface InteractionOverlay {
  /** 框选矩形（屏幕坐标） */
  readonly marquee?: Rect;
  /** 拖动/缩放预览：对象 id → 新的文档矩形 */
  readonly preview?: ReadonlyMap<string, Rect>;
  /** 拖的是一份复制品（按着 Alt）：原来的对象留在原处 */
  readonly copy?: boolean;
  /** 旋转预览角度（度） */
  readonly rotation?: number;
  /** 旋转、斜切的预览：这些对象做同一个变换（文档坐标） */
  readonly transform?: { readonly ids: readonly string[]; readonly matrix: Matrix };
  /** 拖着批注、表单域时跟着走的框（文档坐标） */
  readonly annots?: readonly Rect[];
  /** 缩放工具的框选矩形 */
  readonly zoomRect?: Rect;
  /** 裁剪工具：在哪一页上画、画出来的框（都是文档坐标）。页面上框外的部分压暗 */
  readonly crop?: { readonly page: Rect; readonly rect: Rect };
  /** 文字工具拖出来的框、拖控制点改着的文本框（文档坐标），画虚线；框里的字不跟着拉伸 */
  readonly box?: Rect;
  /**
   * 形状工具拖着画的形状：直线是两头，别的是外框的两个对角（文档坐标）。按形状设置里的颜色、线宽、线型画出来
   */
  readonly shape?: { readonly kind: ShapeKind; readonly from: Point; readonly to: Point };
  /** 吸住时画的对齐线、相等的空隙（文档坐标） */
  readonly snap?: SnapFeedback;
  /** 光标旁边标的数 */
  readonly measure?: Measure;
}

export type ToolEffect =
  | { readonly type: 'setSelection'; readonly ids: readonly string[] }
  | {
      readonly type: 'moveObjects';
      readonly ids: readonly string[];
      readonly dx: number;
      readonly dy: number;
    }
  | {
      /** 按着 Alt 拖动松手：在同一页上复制一份到拖到的地方，原来的不动 */
      readonly type: 'duplicateObjects';
      readonly ids: readonly string[];
      /** 挪了多少（文档坐标） */
      readonly dx: number;
      readonly dy: number;
    }
  | {
      readonly type: 'resizeObjects';
      /** 每个对象缩放之后的文档矩形 */
      readonly rects: ReadonlyMap<string, Rect>;
      /**
       * 选区的包围盒，缩放之前和之后（文档坐标）。所有对象做的是同一个变换：把 `from` 映到 `to` 的
       * 缩放加平移。交给引擎的是这个变换，不是一个个矩形。
       */
      readonly from: Rect;
      readonly to: Rect;
    }
  | {
      readonly type: 'rotateObjects';
      readonly ids: readonly string[];
      /** 绕哪一点转（文档坐标）：选区包围盒的中心 */
      readonly center: Point;
      /** 转多少度，正的是顺时针（文档坐标 y 向下） */
      readonly degrees: number;
    }
  | {
      /** 按着 Ctrl 拖边中点斜切松手：各对象做同一个变换（文档坐标） */
      readonly type: 'transformObjects';
      readonly ids: readonly string[];
      readonly matrix: Matrix;
    }
  /** 做不了的动作，告诉用户原因 */
  | { readonly type: 'status'; readonly message: string }
  | {
      /** 整份文档不许做这件事：弹权限密码框，输对了接着做 `resume` */
      readonly type: 'askPermission';
      readonly need: PermissionNeed;
      /** 动的是哪一页：输密码期间这一页没了、挪了就不接着做 */
      readonly page: number;
      readonly resume?: ToolEffect;
    }
  | { readonly type: 'deleteObjects'; readonly ids: readonly string[] }
  /** 选中批注、表单域（对象的选择清掉）；null 是取消 */
  | { readonly type: 'setAnnotSelection'; readonly selection: AnnotTargets | null }
  | {
      readonly type: 'moveAnnots';
      readonly page: number;
      readonly ids: readonly number[];
      /** 挪了多少（页面坐标、文档坐标一样，pt） */
      readonly dx: number;
      readonly dy: number;
    }
  | { readonly type: 'deleteAnnots'; readonly page: number; readonly ids: readonly number[] }
  /** 点到了进到的编组外面：全出来 */
  | { readonly type: 'leaveGroup' }
  | {
      readonly type: 'cropPage';
      readonly page: number;
      /** 留下的部分，这一页现在的页面坐标（pt，左上角为原点） */
      readonly rect: Rect;
    }
  /** 文字工具：就地修改这段已有的文字（文字对象，或“文本”组件） */
  | { readonly type: 'editText'; readonly id: string }
  | {
      /** 吸管：吸这一页上这个点（页面坐标）的颜色；`alt` 是用到另一样（填充 ↔ 描边） */
      readonly type: 'pickColor';
      readonly page: number;
      readonly at: Point;
      readonly alt: boolean;
    }
  | {
      /** 文字工具：在这一页上这个点新建文字，点就是第一行的竖直中线和左边缘所在的位置 */
      readonly type: 'newText';
      readonly page: number;
      /** 页面坐标，pt，左上角为原点，y 向下 */
      readonly at: Point;
      /** 拖出了一个框：建有框的文本，这时 `at` 是框的左上角（pt） */
      readonly box?: Size;
    }
  | {
      /** 拖控制点改一个有框的文本：改框的宽、高（字号不变），不整体缩放 */
      readonly type: 'resizeBox';
      readonly id: string;
      /** 原来的框、改完的框（文档坐标） */
      readonly from: Rect;
      readonly to: Rect;
      /** 拖的控制点动不动上下两条边 */
      readonly vertical: boolean;
    }
  | { readonly type: 'setView'; readonly view: ViewState }
  /** 形状工具：在这一页上画一个形状。样子（颜色、线宽、圆角）由控制器按形状设置添上 */
  | {
      readonly type: 'insertShape';
      readonly page: number;
      readonly shape: ShapeKind;
      /** 页面坐标，pt，左上角为原点，y 向下：直线是两头，别的是外框的两个对角 */
      readonly from: Point;
      readonly to: Point;
    }
  | { readonly type: 'setTool'; readonly tool: ToolId }
  | { readonly type: 'overlay'; readonly overlay: InteractionOverlay | null }
  | { readonly type: 'cursor'; readonly cursor: string };

export interface Transition<S> {
  readonly state: S;
  readonly effects: readonly ToolEffect[];
}

export interface ToolMachine<S> {
  readonly id: ToolId;
  initial(): S;
  transition(state: S, event: ToolEvent, ctx: ToolContext): Transition<S>;
  /** 指针没动、Shift、Alt、Ctrl 按下或放开时（拖着画的时候要立刻生效）。不在意的工具不实现 */
  modifiers?(
    state: S,
    keys: { readonly shift: boolean; readonly alt: boolean; readonly ctrl?: boolean },
    ctx: ToolContext,
  ): Transition<S>;
  /** 当前光标；hover 为鼠标所在屏幕点（可能为空） */
  cursor(state: S, ctx: ToolContext, hover: Point | null): string;
}

export function transition<S>(state: S, ...effects: ToolEffect[]): Transition<S> {
  return { state, effects };
}

/**
 * 这些对象里有没有不能修改的：整份文档不许修改；或者它所在的页没有通过保真校验，只能在上面添加内容（方案 2.3），它
 * 又是页面原有的对象；或者那一页连添加都不行，哪个对象都改不了。这样的对象可以选中、查看，不能移动、缩放、删除；
 * 只要选区里有一个，整个选区都不动。
 */
export function hasFrozenObject(
  ctx: Pick<ToolContext, 'pages' | 'objectById' | 'permissions'>,
  ids: readonly string[],
): boolean {
  return ids.some((id) => {
    const ref = ctx.objectById(id);
    return ref !== undefined && isFrozenObject(ctx, ctx.pages[ref.page], ref.object);
  });
}

/** 这些对象里所在的页不能往上加东西（复制不了）时的原因；都能加是 null。 */
export function addBlockedForObjects(
  ctx: Pick<ToolContext, 'addBlocked' | 'objectById'>,
  ids: readonly string[],
): string | null {
  for (const id of ids) {
    const page = ctx.objectById(id)?.page;
    const reason = page === undefined ? null : (ctx.addBlocked?.(page) ?? null);
    if (reason !== null) return reason;
  }
  return null;
}

/** 指针（屏幕坐标）下面这一页能不能往上加东西：不能时画、放的工具用禁止的光标。 */
export function addBlockedUnder(ctx: ToolContext, hover: Point | null): boolean {
  if (!hover) return false;
  const hit = ctx.layout.pageAtPoint(ctx.screenToDoc(hover));
  if (!hit) return false;
  return documentRestriction(ctx, 'modify') !== null || Boolean(ctx.addBlocked?.(hit.index));
}

/**
 * 这些对象里有没有锁定的（文件里锁的、只在这次打开锁的）。锁定的对象点不中，但可能跟着编组一起选上（组里单独锁了
 * 一个），或者撤销以后还在选区里。
 */
export function hasLockedObject(
  ctx: Pick<ToolContext, 'objectById' | 'uiLocked'>,
  ids: readonly string[],
): boolean {
  return ids.some(
    (id) => ctx.objectById(id)?.object.locked === true || (ctx.uiLocked?.has(id) ?? false),
  );
}

/** 整个选区能不能移动、缩放、旋转、删除：有一个不能修改或锁定的就都不动。 */
export function isImmovable(
  ctx: Pick<ToolContext, 'pages' | 'objectById' | 'uiLocked' | 'permissions'>,
  ids: readonly string[],
): boolean {
  return hasFrozenObject(ctx, ids) || hasLockedObject(ctx, ids);
}
