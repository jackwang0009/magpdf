import { selectable } from '../document/hitTest';
import { pageIndex } from '../document/groups';
import { MIN_BOX_PT } from '../document/textBox';
import {
  distance,
  mmToPt,
  rectContainsPoint,
  rectFromPoints,
  translateRect,
  unionRects,
} from '../geometry';
import type { Point, Rect } from '../geometry';
import { cssPxPerPt } from '../view/viewState';
import {
  handleCursor,
  hitHandle,
  inRotateZone,
  mapRectBetween,
  resizeRectByHandle,
} from './handles';
import type { HandleId } from './handles';
import { isImmovable, transition } from './machine';
import type { ToolContext, ToolEffect, ToolMachine, ToolPointerEvent, Transition } from './machine';
import { ROTATE_CURSOR } from './cursors';

/**
 * 选择工具（V）状态机：点选、Shift 加选、框选、拖动移动（Shift 限定方向，Alt 复制）、控制点缩放、旋转热区、方向键
 * 微移。《交互设计》2.1–2.2。
 *
 * 编组（`ctx.expand`）：点到、框到组里的对象时选中整组，进到组里以后（`ctx.scope`）按当前这一层里的单位选；点到组
 * 外面就出来。
 *
 * 只能叠加内容的页（方案 2.3）上，原有的对象照常可以点选、框选，但不能修改：选区里只要有一个这样的
 * 对象（锁定的对象也一样），就没有控制点和旋转热区，拖动、微移、删除都不起作用；按着 Alt 拖动是复制，原来的不动，
 * 照样可以。
 */
export type SelectState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'pressed';
      readonly startDoc: Point;
      readonly startScreen: Point;
      readonly hitId: string | null;
      readonly shift: boolean;
      /** 按下时该对象是否已经在选区里（决定抬起时是否取消选中） */
      readonly wasSelected: boolean;
    }
  | {
      readonly kind: 'marquee';
      readonly startDoc: Point;
      readonly currentDoc: Point;
      readonly shift: boolean;
      readonly baseSelection: readonly string[];
    }
  | {
      readonly kind: 'moving';
      readonly startDoc: Point;
      readonly currentDoc: Point;
      readonly ids: readonly string[];
      readonly startRects: ReadonlyMap<string, Rect>;
      /** 按着 Alt：松手时复制一份到拖到的地方，原来的不动 */
      readonly copy: boolean;
      /** 按着 Shift：只沿水平、竖直、45° 方向 */
      readonly constrain: boolean;
      /** 里面有不能修改、锁定的对象：只能复制，不按 Alt 时什么都不动，光标提示“不行” */
      readonly frozen: boolean;
    }
  | {
      readonly kind: 'pressedHandle';
      readonly handle: HandleId;
      readonly startDoc: Point;
      readonly startScreen: Point;
      readonly bbox: Rect;
      readonly ids: readonly string[];
      readonly startRects: ReadonlyMap<string, Rect>;
      /** 只选中一个有框的文本：拖控制点改的是框，不整体缩放 */
      readonly resizesBox: boolean;
    }
  | {
      readonly kind: 'scaling';
      readonly handle: HandleId;
      readonly startDoc: Point;
      readonly currentDoc: Point;
      readonly bbox: Rect;
      readonly ids: readonly string[];
      readonly startRects: ReadonlyMap<string, Rect>;
      readonly keepRatio: boolean;
      readonly resizesBox: boolean;
    }
  | {
      readonly kind: 'rotating';
      readonly center: Point;
      readonly startAngle: number;
      readonly currentAngle: number;
      /** 按着 Shift：按 15° 吸附 */
      readonly snap: boolean;
      readonly ids: readonly string[];
    };

type MovingState = Extract<SelectState, { kind: 'moving' }>;

/** 点选容差（px） */
const HIT_TOLERANCE_PX = 3;
/** 微移默认步长 0.1 mm；Shift 为 10 倍 */
export const NUDGE_STEP_PT = mmToPt(0.1);

const idle: SelectState = { kind: 'idle' };

export const selectTool: ToolMachine<SelectState> = {
  id: 'select',
  initial: () => idle,
  transition(state, event, ctx) {
    switch (event.type) {
      case 'pointerdown':
        return onPointerDown(state, event, ctx);
      case 'pointermove':
        return onPointerMove(state, event, ctx);
      case 'pointerup':
      case 'pointercancel':
        return onPointerUp(state, event, ctx);
      case 'command':
        return onCommand(state, event.command, ctx);
      case 'cancel':
        return cancel(state);
    }
  },
  modifiers(state, keys) {
    // 拖动中按下、放开 Alt（复制）、Shift（限定方向）立刻生效
    if (state.kind !== 'moving') return transition(state);
    return dragStep(state, { ...state, copy: keys.alt, constrain: keys.shift });
  },
  cursor(state, ctx, hover) {
    switch (state.kind) {
      case 'moving':
        if (state.copy) return 'copy';
        return state.frozen ? 'not-allowed' : 'move';
      case 'marquee':
        return 'crosshair';
      case 'scaling':
      case 'pressedHandle':
        return handleCursor(state.handle);
      case 'rotating':
        return ROTATE_CURSOR;
      case 'pressed':
        return state.hitId && !isImmovable(ctx, dragTargets(ctx, state.hitId)) ? 'move' : 'default';
      case 'idle': {
        if (!hover) return 'default';
        const frozen = isImmovable(ctx, ctx.selection);
        const bbox = frozen ? null : selectionScreenRect(ctx);
        if (bbox) {
          const handle = hitHandle(bbox, hover);
          if (handle) return handleCursor(handle);
          if (inRotateZone(bbox, hover)) return ROTATE_CURSOR;
        }
        const hit = hitObjectAtScreen(ctx, hover);
        return hit && ctx.selection.includes(hit) && !frozen ? 'move' : 'default';
      }
    }
  },
};

/** 点到这些对象时要一起选中的（编组）。 */
function expand(ctx: ToolContext, ids: readonly string[]): readonly string[] {
  return ctx.expand?.(ids) ?? ids;
}

/** 按住 `hitId` 拖动时会一起动的对象：它在选区里就是整个选区，否则是它所在的单位。 */
function dragTargets(ctx: ToolContext, hitId: string): readonly string[] {
  return ctx.selection.includes(hitId) ? ctx.selection : expand(ctx, [hitId]);
}

function onPointerDown(
  state: SelectState,
  event: ToolPointerEvent,
  ctx: ToolContext,
): Transition<SelectState> {
  if (event.button !== 0 || state.kind !== 'idle') return transition(state);

  // 选区里有不能修改的对象时没有控制点和旋转热区，按在那些位置上和按在别处一样
  const bbox = isImmovable(ctx, ctx.selection) ? null : selectionScreenRect(ctx);
  if (bbox && ctx.selection.length > 0) {
    const handle = hitHandle(bbox, event.screen);
    if (handle) {
      return transition<SelectState>({
        kind: 'pressedHandle',
        handle,
        startDoc: event.doc,
        startScreen: event.screen,
        bbox: selectionDocRect(ctx)!,
        ids: ctx.selection,
        startRects: selectionRects(ctx),
        resizesBox: isBoxResize(ctx),
      });
    }
    if (inRotateZone(bbox, event.screen)) {
      const docBox = selectionDocRect(ctx)!;
      const center = { x: docBox.x + docBox.width / 2, y: docBox.y + docBox.height / 2 };
      const angle = angleTo(center, event.doc);
      return transition<SelectState>(
        {
          kind: 'rotating',
          center,
          startAngle: angle,
          currentAngle: angle,
          snap: event.shift,
          ids: ctx.selection,
        },
        { type: 'overlay', overlay: { rotation: 0 } },
      );
    }
  }

  const hitId = hitObjectAtScreen(ctx, event.screen);
  const wasSelected = hitId !== null && ctx.selection.includes(hitId);
  const effects: ToolEffect[] = [];
  const { scope } = ctx;
  // 进到组里时点到组外面：对象不在这一层里，或者空白处在组的外框之外
  const leaving =
    scope !== undefined &&
    (hitId ? !scope.members.has(hitId) : !rectContainsPoint(scope.bounds, event.doc));
  if (hitId) {
    if (!wasSelected) {
      const unit = expand(ctx, [hitId]);
      // 出组时不带着组里选的那些
      const ids = event.shift && !leaving ? unique([...ctx.selection, ...unit]) : unit;
      if (leaving) effects.push({ type: 'leaveGroup' });
      effects.push({ type: 'setSelection', ids });
    }
  } else if (!event.shift) {
    if (leaving) effects.push({ type: 'leaveGroup' });
    if (ctx.selection.length > 0) effects.push({ type: 'setSelection', ids: [] });
  }
  return transition<SelectState>(
    {
      kind: 'pressed',
      startDoc: event.doc,
      startScreen: event.screen,
      hitId,
      shift: event.shift,
      wasSelected,
    },
    ...effects,
  );
}

function onPointerMove(
  state: SelectState,
  event: ToolPointerEvent,
  ctx: ToolContext,
): Transition<SelectState> {
  switch (state.kind) {
    case 'pressed': {
      if (distance(state.startScreen, event.screen) < ctx.options.dragThreshold) {
        return transition(state);
      }
      if (state.hitId) {
        const ids = dragTargets(ctx, state.hitId);
        return dragStep(null, {
          kind: 'moving',
          startDoc: state.startDoc,
          currentDoc: event.doc,
          ids,
          startRects: rectsFor(ctx, ids),
          copy: event.alt,
          constrain: event.shift,
          frozen: isImmovable(ctx, ids),
        });
      }
      const base = state.shift ? ctx.selection : [];
      return transition<SelectState>(
        {
          kind: 'marquee',
          startDoc: state.startDoc,
          currentDoc: event.doc,
          shift: state.shift,
          baseSelection: base,
        },
        {
          type: 'overlay',
          overlay: { marquee: marqueeScreenRect(ctx, state.startDoc, event.doc) },
        },
      );
    }
    case 'marquee': {
      const next = { ...state, currentDoc: event.doc };
      return transition<SelectState>(next, {
        type: 'overlay',
        overlay: { marquee: marqueeScreenRect(ctx, state.startDoc, event.doc) },
      });
    }
    case 'moving':
      return dragStep(state, {
        ...state,
        currentDoc: event.doc,
        copy: event.alt,
        constrain: event.shift,
      });
    case 'pressedHandle': {
      if (distance(state.startScreen, event.screen) < ctx.options.dragThreshold) {
        return transition(state);
      }
      const next: SelectState = {
        kind: 'scaling',
        handle: state.handle,
        startDoc: state.startDoc,
        currentDoc: event.doc,
        bbox: state.bbox,
        ids: state.ids,
        startRects: state.startRects,
        keepRatio: keepAspectRatio(ctx, state.ids, event.shift),
        resizesBox: state.resizesBox,
      };
      return transition(next, scaleOverlay(next));
    }
    case 'scaling': {
      const next = {
        ...state,
        currentDoc: event.doc,
        keepRatio: keepAspectRatio(ctx, state.ids, event.shift),
      };
      return transition<SelectState>(next, scaleOverlay(next));
    }
    case 'rotating': {
      const next = {
        ...state,
        currentAngle: angleTo(state.center, event.doc),
        snap: event.shift,
      };
      return transition<SelectState>(next, {
        type: 'overlay',
        overlay: { rotation: rotationDelta(next) },
      });
    }
    case 'idle':
      return transition(state);
  }
}

function onPointerUp(
  state: SelectState,
  event: ToolPointerEvent,
  ctx: ToolContext,
): Transition<SelectState> {
  if (event.type === 'pointercancel') return cancel(state);
  switch (state.kind) {
    case 'pressed': {
      // Shift 点击已选对象：抬起时取消选中（没有拖动才算点击），整个单位一起
      if (state.hitId && state.shift && state.wasSelected) {
        const unit = new Set(expand(ctx, [state.hitId]));
        return transition(idle, {
          type: 'setSelection',
          ids: ctx.selection.filter((id) => !unit.has(id)),
        });
      }
      return transition(idle);
    }
    case 'marquee': {
      const rect = rectFromPoints(state.startDoc, event.doc);
      const hits = marqueeUnits(ctx, rect);
      const ids = state.shift ? unique([...state.baseSelection, ...hits]) : hits;
      return transition(idle, { type: 'overlay', overlay: null }, { type: 'setSelection', ids });
    }
    case 'moving': {
      // 不能修改、又没按 Alt：什么也没画，什么也不做
      if (state.frozen && !state.copy && !event.alt) return transition(idle);
      const { x: dx, y: dy } = dragDelta({
        ...state,
        currentDoc: event.doc,
        constrain: event.shift,
      });
      const effects: ToolEffect[] = [{ type: 'overlay', overlay: null }];
      if (dx !== 0 || dy !== 0) {
        if (event.alt) effects.push({ type: 'duplicateObjects', ids: state.ids, dx, dy });
        else if (!state.frozen) effects.push({ type: 'moveObjects', ids: state.ids, dx, dy });
      }
      return transition(idle, ...effects);
    }
    case 'pressedHandle':
      return transition(idle);
    case 'scaling': {
      const final = { ...state, currentDoc: event.doc };
      const to = scaleTarget(final);
      const effects: ToolEffect[] = [{ type: 'overlay', overlay: null }];
      if (!state.resizesBox) {
        effects.push({ type: 'resizeObjects', rects: scalePreview(final), from: state.bbox, to });
      } else if (!sameRect(state.bbox, to)) {
        effects.push({
          type: 'resizeBox',
          id: state.ids[0]!,
          from: state.bbox,
          to,
          vertical: state.handle.includes('n') || state.handle.includes('s'),
        });
      }
      return transition(idle, ...effects);
    }
    case 'rotating': {
      const degrees = rotationDelta({
        ...state,
        currentAngle: angleTo(state.center, event.doc),
        snap: event.shift,
      });
      const effects: ToolEffect[] = [{ type: 'overlay', overlay: null }];
      if (Math.abs(degrees) >= 0.05) {
        effects.push({ type: 'rotateObjects', ids: state.ids, center: state.center, degrees });
      }
      return transition(idle, ...effects);
    }
    case 'idle':
      return transition(state);
  }
}

function onCommand(state: SelectState, command: string, ctx: ToolContext): Transition<SelectState> {
  if (state.kind !== 'idle') {
    if (command === 'edit.deselect') return cancel(state);
    return transition(state);
  }
  const step = ctx.options.nudgeStep;
  switch (command) {
    case 'edit.nudgeLeft':
      return nudge(ctx, -step, 0);
    case 'edit.nudgeRight':
      return nudge(ctx, step, 0);
    case 'edit.nudgeUp':
      return nudge(ctx, 0, -step);
    case 'edit.nudgeDown':
      return nudge(ctx, 0, step);
    case 'edit.nudgeLeftLarge':
      return nudge(ctx, -step * 10, 0);
    case 'edit.nudgeRightLarge':
      return nudge(ctx, step * 10, 0);
    case 'edit.nudgeUpLarge':
      return nudge(ctx, 0, -step * 10);
    case 'edit.nudgeDownLarge':
      return nudge(ctx, 0, step * 10);
    case 'edit.delete':
      return ctx.selection.length && !isImmovable(ctx, ctx.selection)
        ? transition(idle, { type: 'deleteObjects', ids: ctx.selection })
        : transition(idle);
    case 'edit.deselect':
      return ctx.selection.length
        ? transition(idle, { type: 'setSelection', ids: [] })
        : transition(idle);
    case 'edit.selectAll': {
      // 进到组里时只全选这一层
      const { scope } = ctx;
      const page = ctx.pages[scope?.page ?? currentPage(ctx)];
      const ids = (page?.objects ?? [])
        .filter((o) => !o.locked && (!scope || scope.members.has(o.id)))
        .map((o) => o.id);
      return transition(idle, { type: 'setSelection', ids: expand(ctx, ids) });
    }
    default:
      return transition(state);
  }
}

function nudge(ctx: ToolContext, dx: number, dy: number): Transition<SelectState> {
  if (ctx.selection.length === 0 || isImmovable(ctx, ctx.selection)) return transition(idle);
  return transition(idle, { type: 'moveObjects', ids: ctx.selection, dx, dy });
}

function cancel(state: SelectState): Transition<SelectState> {
  if (state.kind === 'idle') return transition(state);
  return transition(idle, { type: 'overlay', overlay: null });
}

// ---- 几何辅助 ----

export function hitObjectAtScreen(ctx: ToolContext, screen: Point): string | null {
  const doc = ctx.screenToDoc(screen);
  const hit = ctx.layout.pageAtPoint(doc);
  if (!hit) return null;
  const page = ctx.pages[hit.index];
  if (!page) return null;
  const tolerance = HIT_TOLERANCE_PX / cssPxPerPt(ctx.view.zoom);
  // 进到组里时组里的对象优先：压在上面的组外对象不挡着
  const { scope } = ctx;
  if (scope && scope.page === hit.index) {
    const inside = ctx.hitTester
      .objectsAtPoint(page, hit.local, tolerance)
      .find((object) => scope.members.has(object.id) && selectable(object));
    if (inside) return inside.id;
  }
  return ctx.hitTester.hitPoint(page, hit.local, tolerance)?.id ?? null;
}

/**
 * 框到的单位。进到组里时只框这一层里的；“完全包含”时整个单位（能选的成员）都在框里才算。
 */
function marqueeUnits(ctx: ToolContext, rect: Rect): readonly string[] {
  const { scope } = ctx;
  const found = objectsInDocRect(ctx, rect);
  const hits = scope ? found.filter((id) => scope.members.has(id)) : found;
  if (!ctx.expand || ctx.options.marqueeMode !== 'contain') return expand(ctx, hits);
  const inside = new Set(hits);
  const out: string[] = [];
  const done = new Set<string>();
  for (const id of hits) {
    if (done.has(id)) continue;
    const unit = ctx.expand([id]);
    for (const member of unit) done.add(member);
    // 隐藏的（不在工具的页面里）、锁定的本来就框不到，不算
    const page = ctx.objectById(id)?.page;
    const shown = page === undefined ? undefined : pageIndex(ctx.pages[page]!.objects).byId;
    const whole = unit.every((member) => {
      const object = shown?.get(member);
      return inside.has(member) || !object || !selectable(object);
    });
    if (whole) out.push(...unit);
  }
  return out;
}

function objectsInDocRect(ctx: ToolContext, rect: Rect): string[] {
  const [first, last] = ctx.layout.visiblePages(rect.y, rect.y + rect.height);
  const ids: string[] = [];
  for (let i = first; i < last; i++) {
    const page = ctx.pages[i];
    if (!page) continue;
    const pageRect = ctx.layout.pageRect(i);
    const local = translateRect(rect, -pageRect.x, -pageRect.y);
    for (const object of ctx.hitTester.hitRect(page, local, ctx.options.marqueeMode))
      ids.push(object.id);
  }
  return ids;
}

function keepAspectRatio(ctx: ToolContext, ids: readonly string[], shift: boolean): boolean {
  const placedImage = ids.length === 1 && Boolean(ctx.objectById(ids[0]!)?.object.image);
  return placedImage !== shift;
}

function rectsFor(ctx: ToolContext, ids: readonly string[]): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  for (const id of ids) {
    const ref = ctx.objectById(id);
    if (ref) rects.set(id, ref.docRect);
  }
  return rects;
}

function selectionRects(ctx: ToolContext): Map<string, Rect> {
  return rectsFor(ctx, ctx.selection);
}

export function selectionDocRect(ctx: ToolContext): Rect | null {
  const rects = [...selectionRects(ctx).values()];
  return rects.length ? unionRects(rects) : null;
}

export function selectionScreenRect(ctx: ToolContext): Rect | null {
  const doc = selectionDocRect(ctx);
  if (!doc) return null;
  const a = ctx.docToScreen({ x: doc.x, y: doc.y });
  const b = ctx.docToScreen({ x: doc.x + doc.width, y: doc.y + doc.height });
  return rectFromPoints(a, b);
}

function marqueeScreenRect(ctx: ToolContext, a: Point, b: Point): Rect {
  return rectFromPoints(ctx.docToScreen(a), ctx.docToScreen(b));
}

/** 拖到当前位置挪了多少；按着 Shift 时只留水平、竖直、45° 方向上的那一部分。 */
function dragDelta(state: MovingState): Point {
  const dx = state.currentDoc.x - state.startDoc.x;
  const dy = state.currentDoc.y - state.startDoc.y;
  return state.constrain ? constrainDelta(dx, dy) : { x: dx, y: dy };
}

const TAN_22_5 = Math.tan(Math.PI / 8);

/** 吸到最近的 45° 整数倍方向上，长度取指针在这个方向上的投影。 */
export function constrainDelta(dx: number, dy: number): Point {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ay <= ax * TAN_22_5) return { x: dx, y: 0 };
  if (ax <= ay * TAN_22_5) return { x: 0, y: dy };
  const half = (ax + ay) / 2;
  return { x: Math.sign(dx) * half, y: Math.sign(dy) * half };
}

/**
 * 拖动中的一步：画出拖到的地方。复制时原来的对象也留着；不能修改、又不是在复制时什么也不画（刚放开 Alt 的话把画着
 * 的撤掉）。
 */
function dragStep(previous: MovingState | null, next: MovingState): Transition<SelectState> {
  if (next.frozen && !next.copy) {
    return previous?.copy
      ? transition<SelectState>(next, { type: 'overlay', overlay: null })
      : transition<SelectState>(next);
  }
  const preview = movePreview(next);
  return transition<SelectState>(next, {
    type: 'overlay',
    overlay: next.copy ? { preview, copy: true } : { preview },
  });
}

function movePreview(state: MovingState): Map<string, Rect> {
  const { x, y } = dragDelta(state);
  const out = new Map<string, Rect>();
  for (const [id, rect] of state.startRects) out.set(id, translateRect(rect, x, y));
  return out;
}

/**
 * 拖控制点是不是改框：只选中一个有框的文本，并且它没转过、没拉变形（引擎给了放大倍数 `box.scale`）。
 */
function isBoxResize(ctx: ToolContext): boolean {
  if (ctx.selection.length !== 1) return false;
  return ctx.objectById(ctx.selection[0]!)?.object.component?.box?.scale !== undefined;
}

/** 拖到当前位置时，选区的包围盒变成什么样 */
function scaleTarget(state: Extract<SelectState, { kind: 'scaling' }>): Rect {
  const dx = state.currentDoc.x - state.startDoc.x;
  const dy = state.currentDoc.y - state.startDoc.y;
  if (!state.resizesBox) {
    return resizeRectByHandle(state.bbox, state.handle, dx, dy, state.keepRatio);
  }
  // 框最小 2 mm；原来就更小的那条边不因为别的方向拖动被撑大
  const min = Math.min(MIN_BOX_PT, state.bbox.width, state.bbox.height);
  return resizeRectByHandle(state.bbox, state.handle, dx, dy, state.keepRatio, min);
}

/** 拖控制点时画什么：整体缩放画各个对象的虚线框，改框只画新的框（框里的字不跟着拉伸）。 */
function scaleOverlay(state: Extract<SelectState, { kind: 'scaling' }>): ToolEffect {
  return {
    type: 'overlay',
    overlay: state.resizesBox ? { box: scaleTarget(state) } : { preview: scalePreview(state) },
  };
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function scalePreview(state: Extract<SelectState, { kind: 'scaling' }>): Map<string, Rect> {
  const target = scaleTarget(state);
  const out = new Map<string, Rect>();
  for (const [id, rect] of state.startRects) out.set(id, mapRectBetween(rect, state.bbox, target));
  return out;
}

function angleTo(center: Point, p: Point): number {
  return (Math.atan2(p.y - center.y, p.x - center.x) * 180) / Math.PI;
}

/** 从按下到现在转了多少度，落在 (-180, 180]；按着 Shift 时吸附到 15° 的倍数。 */
function rotationDelta(state: {
  readonly startAngle: number;
  readonly currentAngle: number;
  readonly snap: boolean;
}): number {
  let delta = (state.currentAngle - state.startAngle) % 360;
  if (delta > 180) delta -= 360;
  if (delta <= -180) delta += 360;
  return state.snap ? Math.round(delta / 15) * 15 || 0 : delta;
}

function currentPage(ctx: ToolContext): number {
  const yMin = ctx.view.y;
  const yMax = ctx.view.y + ctx.viewport.height / cssPxPerPt(ctx.view.zoom);
  return ctx.layout.dominantPage(yMin, yMax);
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}
