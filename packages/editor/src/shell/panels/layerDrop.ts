/**
 * 图层面板里拖着几行放到某一行上，会做什么（《交互设计》5.2）：同一层里挪是调层次（`edit.zOrder`），换到另一组（或
 * 最外层）是拖进、拖出编组（`edit.regroup`），做不了的不给落点。只管算，不动界面。
 */
import type { PageObject } from '../../document/types';
import type { LayerNode } from './layerTree';

/** 放在这一行的上面、下面；`into` 是组行中间：放进这一组、在最上面。 */
export type DropPosition = 'above' | 'below' | 'into';

/** 拖着的东西。 */
export interface DragPayload {
  /** 拖着的全部对象 */
  readonly ids: ReadonlySet<string>;
  /** 拖着的行所在的层：从最外层到那一组的组编号，最外层是空的 */
  readonly level: readonly string[];
  /** 拖着的组行各自的路径：不能放进它们自己里面 */
  readonly groups: readonly (readonly string[])[];
}

export interface DropContext {
  /** 这一页的对象，从下到上 */
  readonly objects: readonly PageObject[];
  /** 能不能拖进、拖出编组（老引擎不能，只给同一层里拖） */
  readonly regroup: boolean;
  /** 只在这次打开锁着的对象 */
  readonly sessionLocked: readonly string[] | undefined;
}

export type DropPlan =
  | { readonly kind: 'order'; readonly index: number }
  | {
      readonly kind: 'regroup';
      readonly from: string | null;
      readonly into: string | null;
      readonly index: number;
    };

/**
 * 指针在行里的高度比例 `y`（0 是上边）落在哪个位置。组行上下各四分之一是放在组旁边、中间是放进组里；别的行（和
 * 不能拖进组时的组行）上半是上面、下半是下面。
 */
export function dropPosition(target: LayerNode, y: number, regroup: boolean): DropPosition {
  if (target.kind !== 'group' || !regroup) return y < 0.5 ? 'above' : 'below';
  if (y < 0.25) return 'above';
  return y > 0.75 ? 'below' : 'into';
}

const startsWith = (path: readonly string[], prefix: readonly string[]) =>
  prefix.every((id, i) => path[i] === id);

const samePath = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && startsWith(a, b);

const chainOf = (object: PageObject) => object.groups?.map((group) => group.id) ?? [];

/** 这一行是不是在按图层、段落自动收起来的行里面（图层行、最外层的段落行本身不算）。 */
function insideBundle(node: LayerNode): boolean {
  if (node.kind === 'object') return node.depth !== undefined;
  return node.kind !== 'group' && node.depth > 0;
}

/** 一行里的对象，从上到下。 */
const membersOf = (node: LayerNode): readonly PageObject[] =>
  node.kind === 'object' ? [node.object] : node.members;

/** 组 `path`（或它外面的哪一层）锁着，或者组里的全在这次打开锁了：不能往里放。 */
function lockedGroup(context: DropContext, path: readonly string[]): boolean {
  if (path.length === 0) return false;
  const members = context.objects.filter((object) => startsWith(chainOf(object), path));
  if (members[0]?.groups?.slice(0, path.length).some((group) => group.locked)) return true;
  const session = new Set(context.sessionLocked);
  return members.length > 0 && members.every((object) => session.has(object.id));
}

/**
 * 拖着 `moving` 放到 `target` 这一行的 `position` 处会做什么；做不了（放进自己里面、锁着的组、底图下面、自动收起来的行
 * 里面换层等）是 null。`index` 按没拖的对象从下往上数。
 */
export function dropPlan(
  moving: DragPayload,
  target: LayerNode,
  position: DropPosition,
  context: DropContext,
): DropPlan | null {
  if (position === 'into' && target.kind !== 'group') return null;
  // 放完以后在哪一层
  const destination =
    position === 'into' || target.kind !== 'group' ? target.path : target.path.slice(0, -1);
  if (moving.groups.some((group) => startsWith(destination, group))) return null;
  const changesLevel = !samePath(destination, moving.level);
  const members = membersOf(target);
  const staying = members.filter((object) => !moving.ids.has(object.id));
  if (!changesLevel) {
    // 同一层里不能放到自己身上；放进组里（它们本来就在这一组）时组里要还有别的
    if (position === 'into' ? staying.length === 0 : staying.length !== members.length) return null;
  } else {
    if (!context.regroup || insideBundle(target)) return null;
    // 底图、识别出的文字层不能编组（同 `edit.group`）
    const special = context.objects.some(
      (object) => moving.ids.has(object.id) && (object.backdrop || object.ocrText),
    );
    if (special || lockedGroup(context, destination)) return null;
  }

  // 挨着谁：上面挨最上面的成员，下面挨最下面的；放进组里挨组里（没拖走的里面）最上面的
  const anchor =
    position === 'below'
      ? members[members.length - 1]!
      : position === 'above'
        ? members[0]!
        : (staying[0] ?? members[0]!);
  const at = context.objects.findIndex((object) => object.id === anchor.id);
  if (at < 0) return null;
  const inclusive = position === 'below' ? 0 : 1;
  const index = context.objects
    .slice(0, at + inclusive)
    .filter((object) => !moving.ids.has(object.id)).length;
  // 套打底图垫在最下面：放不到它下面
  const floor = context.objects.filter(
    (object) => object.backdrop && !moving.ids.has(object.id),
  ).length;
  if (index < floor) return null;
  if (!changesLevel) return { kind: 'order', index };
  return {
    kind: 'regroup',
    from: moving.level.at(-1) ?? null,
    into: destination.at(-1) ?? null,
    index,
  };
}
