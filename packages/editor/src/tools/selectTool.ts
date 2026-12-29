import { isIdentity, skewHandlePose, startPose } from '../document/freeTransform';
import { selectable } from '../document/hitTest';
import { pageIndex } from '../document/groups';
import { rotationMatrix } from '../document/pageSpace';
import type { Matrix } from '../document/pageSpace';
import {
  BOTH_AXES,
  NO_AXES,
  moveFeedback,
  resizeFeedback,
  snapMove,
  snapResize,
} from '../document/snapping';
import type { SnapAxes, SnapFeedback, SnapTargets } from '../document/snapping';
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
  resizeRectAboutCenter,
  resizeRectByHandle,
} from './handles';
import type { HandleId } from './handles';
import { t } from '../i18n';
import { documentRestriction } from '../store/pageAccess';
import { addBlockedForObjects, isImmovable, transition } from './machine';
import type {
  InteractionOverlay,
  ToolCommandEvent,
  ToolContext,
  ToolEffect,
  ToolMachine,
  ToolPointerEvent,
  Transition,
} from './machine';
import { ROTATE_CURSOR } from './cursors';

/**
 * 选择工具（V）状态机：点选、Shift 加选、框选、拖动移动（Shift 限定方向，Alt 复制）、控制点缩放（Alt 以中心为准，
 * Ctrl 拖边中点斜切）、框外一圈旋转、方向键微移。《交互设计》2.1–2.2。
 *
 * 编组（`ctx.expand`）：点到、框到组里的对象时选中整组，进到组里以后（`ctx.scope`）按当前这一层里的单位选；点到组
 * 外面就出来。
 *
 * 只能叠加内容的页（方案 2.3）上，原有的对象照常可以点选、框选，但不能修改：选区里只要有一个这样的
 * 对象（锁定的对象也一样），就没有控制点和旋转热区，拖动、微移、删除都不起作用；按着 Alt 拖动是复制，原来的不动，
 * 照样可以。
 *
 * 开着吸附（`ctx.snap`）时拖动移动、拖控制点缩放会吸过去（见 `document/snapping`）：修正的是指针走了多少，按住
 * Ctrl 暂时不吸。旋转、斜切、方向键微移不吸。
 *
 * 批注和表单域（`ctx.annots`，《交互设计》2.8）盖在页面内容上面：指针下面有它们时先点它们。和对象不混选，一次只选
 * 同一页上的；没有控制点，只能拖动、微移、删除，不吸附。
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
      /** 按在批注、表单域上：没拖出阈值就松手是点了一下 */
      readonly kind: 'pressedAnnot';
      readonly startDoc: Point;
      readonly startScreen: Point;
      readonly page: number;
      /** 按着的那一个 */
      readonly hit: number;
      /** 拖的话一起动的 */
      readonly ids: readonly number[];
      readonly shift: boolean;
      readonly wasSelected: boolean;
    }
  | {
      readonly kind: 'movingAnnot';
      readonly startDoc: Point;
      readonly currentDoc: Point;
      readonly page: number;
      readonly ids: readonly number[];
      /** 开始拖时各自的框（文档坐标） */
      readonly rects: readonly Rect[];
      /** 按着 Shift：只沿水平、竖直、45° 方向 */
      readonly constrain: boolean;
      /** 不能挪（不能动的批注、页或整份文档不许改）：什么也不画、不做，光标提示“不行” */
      readonly blocked: boolean;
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
      /** 所在的页连添加都不行、复制不了时的原因：按着 Alt 也什么都不画、不做，光标提示“不行” */
      readonly noCopy?: string;
      /** 按着 Ctrl：暂时不吸 */
      readonly noSnap: boolean;
      /** 开始拖时算好的吸附用的东西；没开吸附时没有 */
      readonly snapping?: MoveSnapping;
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
      /** 宽、高只能一起改（选区里有转过的条码）：边中点也按比例 */
      readonly uniform: boolean;
      readonly resizesBox: boolean;
      /** 按着 Alt：以选区中心为准缩放、斜切 */
      readonly aboutCenter: boolean;
      /** 按着 Ctrl 拖边中点：斜切，不缩放 */
      readonly skew: boolean;
      /** 按着 Ctrl：暂时不吸 */
      readonly noSnap: boolean;
      /** 开始缩放时算好的能吸的东西；没开吸附、选区在几页上时没有 */
      readonly snapping?: SnapTargets;
    }
  | {
      readonly kind: 'rotating';
      readonly center: Point;
      readonly startAngle: number;
      readonly currentAngle: number;
      /** 按着 Shift：按 15° 吸附 */
      readonly snap: boolean;
      readonly ids: readonly string[];
      /** 按下的地方：没拖出阈值、又按在空白处的，照点了一下空白处算 */
      readonly startDoc: Point;
      readonly startScreen: Point;
      readonly blank: boolean;
      readonly moved: boolean;
    };

/** 移动时的吸附。 */
interface MoveSnapping {
  /** 按住拖的那个对象在哪一页 */
  readonly page: number;
  /** 拿去对的框：这一页上拖着的对象合起来的外框（开始时的位置） */
  readonly box: Rect;
  readonly targets: SnapTargets;
  /** `targets` 是按复制算的：原来的对象也能对 */
  readonly copy: boolean;
}

type MovingState = Extract<SelectState, { kind: 'moving' }>;
type MovingAnnotState = Extract<SelectState, { kind: 'movingAnnot' }>;
type ScalingState = Extract<SelectState, { kind: 'scaling' }>;
type RotatingState = Extract<SelectState, { kind: 'rotating' }>;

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
  modifiers(state, keys, ctx) {
    // 拖动中按下、放开 Alt（复制、以中心为准）、Shift（限定方向、等比、吸附）、Ctrl（斜切、不吸）立刻生效
    if (state.kind === 'moving') {
      const patch = { copy: keys.alt, constrain: keys.shift, noSnap: keys.ctrl ?? state.noSnap };
      return dragStep(ctx, state, updateMove(ctx, state, patch));
    }
    if (state.kind === 'scaling') {
      return scaleStep(ctx, state, {
        ...state,
        keepRatio: keepAspectRatio(ctx, state.ids, keys.shift),
        aboutCenter: keys.alt,
        skew: (keys.ctrl ?? state.skew) && state.handle.length === 1,
        noSnap: keys.ctrl ?? state.noSnap,
      });
    }
    if (state.kind === 'rotating') return rotateStep({ ...state, snap: keys.shift });
    if (state.kind === 'movingAnnot') return annotDragStep({ ...state, constrain: keys.shift });
    return transition(state);
  },
  cursor(state, ctx, hover) {
    switch (state.kind) {
      case 'moving':
        if (goesNowhere(state)) return 'not-allowed';
        return state.copy ? 'copy' : 'move';
      case 'marquee':
        return 'crosshair';
      case 'scaling':
        // 斜切沿着边走
        if (!state.skew) return handleCursor(state.handle);
        return state.handle === 'n' || state.handle === 's' ? 'ew-resize' : 'ns-resize';
      case 'pressedHandle':
        return handleCursor(state.handle);
      case 'rotating':
        return ROTATE_CURSOR;
      case 'pressedAnnot':
        return annotsMovable(ctx, state.page, state.ids) ? 'move' : 'default';
      case 'movingAnnot':
        return state.blocked ? 'not-allowed' : 'move';
      case 'pressed':
        return state.hitId && !isImmovable(ctx, dragTargets(ctx, state.hitId)) ? 'move' : 'default';
      case 'idle': {
        if (!hover) return 'default';
        const frozen = isImmovable(ctx, ctx.selection);
        const bbox = frozen ? null : selectionScreenRect(ctx);
        if (bbox) {
          const handle = hitHandle(bbox, hover);
          if (handle) return handleCursor(handle);
          if (rotateTarget(ctx, bbox, hover)) return ROTATE_CURSOR;
        }
        const annot = ctx.annots?.hit(hover);
        if (annot) {
          const chosen = ctx.annots!.selected;
          const inside = chosen?.page === annot.page && chosen.ids.includes(annot.id);
          return inside && annotsMovable(ctx, chosen.page, chosen.ids) ? 'move' : 'default';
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
    const rotate = rotateTarget(ctx, bbox, event.screen);
    if (rotate) {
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
          startDoc: event.doc,
          startScreen: event.screen,
          blank: rotate.blank,
          moved: false,
        },
        { type: 'overlay', overlay: { rotation: 0 } },
      );
    }
  }

  const annot = ctx.annots?.hit(event.screen);
  if (annot) return pressAnnot(ctx, event, annot);
  const hitId = hitObjectAtScreen(ctx, event.screen);
  const wasSelected = hitId !== null && ctx.selection.includes(hitId);
  const effects: ToolEffect[] = [];
  const { scope } = ctx;
  // 进到组里时点到组外面：对象不在这一层里
  const leaving = scope !== undefined && hitId !== null && !scope.members.has(hitId);
  // 选着批注时按着 Shift 点对象：不混选，什么也不换
  if (hitId && event.shift && ctx.annots?.selected) {
    return transition(idle, { type: 'status', message: t.annots.noMix });
  }
  if (hitId) {
    if (!wasSelected) {
      const unit = expand(ctx, [hitId]);
      // 出组时不带着组里选的那些
      const ids = event.shift && !leaving ? unique([...ctx.selection, ...unit]) : unit;
      if (leaving) effects.push({ type: 'leaveGroup' });
      effects.push({ type: 'setSelection', ids });
    }
  } else if (!event.shift) {
    effects.push(...blankClick(ctx, event.doc));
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

/** 按在批注、表单域上：没选中的换选它（Shift 是加上），选中着的留着整个选择，拖的时候一起动。 */
function pressAnnot(
  ctx: ToolContext,
  event: ToolPointerEvent,
  hit: { readonly page: number; readonly id: number },
): Transition<SelectState> {
  const chosen = ctx.annots!.selected;
  const samePage = chosen?.page === hit.page;
  const wasSelected = samePage && chosen.ids.includes(hit.id);
  if (event.shift && !wasSelected) {
    // 两类不混选，批注一次只选同一页上的
    const refused = ctx.selection.length > 0 ? t.annots.noMix : t.annots.samePage;
    if (ctx.selection.length > 0 || (chosen && !samePage)) {
      return transition(idle, { type: 'status', message: refused });
    }
  }
  const ids = wasSelected
    ? chosen.ids
    : event.shift && samePage
      ? [...chosen.ids, hit.id]
      : [hit.id];
  const effects: ToolEffect[] = [];
  if (ctx.scope) effects.push({ type: 'leaveGroup' });
  if (ctx.selection.length > 0) effects.push({ type: 'setSelection', ids: [] });
  if (!wasSelected) {
    effects.push({ type: 'setAnnotSelection', selection: { page: hit.page, ids } });
  }
  return transition<SelectState>(
    {
      kind: 'pressedAnnot',
      startDoc: event.doc,
      startScreen: event.screen,
      page: hit.page,
      hit: hit.id,
      ids,
      shift: event.shift,
      wasSelected,
    },
    ...effects,
  );
}

/** 这几个批注现在拖得动。 */
function annotsMovable(ctx: ToolContext, page: number, ids: readonly number[]): boolean {
  const { annots } = ctx;
  return annots !== undefined && !annots.frozen(page) && annots.fixed(page, ids) === null;
}

/** 拖批注挪了多少；按着 Shift 时只留水平、竖直、45° 方向。 */
function annotDelta(state: MovingAnnotState): Point {
  const dx = state.currentDoc.x - state.startDoc.x;
  const dy = state.currentDoc.y - state.startDoc.y;
  return state.constrain ? constrainDelta(dx, dy) : { x: dx, y: dy };
}

/** 拖批注中的一步：画出跟着走的框、挪了多少；不能挪时什么也不画。 */
function annotDragStep(next: MovingAnnotState): Transition<SelectState> {
  if (next.blocked) return transition<SelectState>(next);
  const { x, y } = annotDelta(next);
  return transition<SelectState>(next, {
    type: 'overlay',
    overlay: {
      annots: next.rects.map((rect) => translateRect(rect, x, y)),
      measure: { kind: 'move', dx: x, dy: y },
    },
  });
}

function onPointerMove(
  state: SelectState,
  event: ToolPointerEvent,
  ctx: ToolContext,
): Transition<SelectState> {
  switch (state.kind) {
    case 'pressedAnnot': {
      if (distance(state.startScreen, event.screen) < ctx.options.dragThreshold) {
        return transition(state);
      }
      const { annots } = ctx;
      if (!annots) return transition(idle);
      const fixed = annots.fixed(state.page, state.ids);
      const step = annotDragStep({
        kind: 'movingAnnot',
        startDoc: state.startDoc,
        currentDoc: event.doc,
        page: state.page,
        ids: state.ids,
        rects: state.ids.flatMap((id) => annots.box(state.page, id) ?? []),
        constrain: event.shift,
        blocked: fixed !== null || annots.frozen(state.page),
      });
      // 不能动的批注拖的时候说一声原因
      return fixed === null
        ? step
        : transition(step.state, { type: 'status', message: fixed }, ...step.effects);
    }
    case 'movingAnnot':
      return annotDragStep({ ...state, currentDoc: event.doc, constrain: event.shift });
    case 'pressed': {
      if (distance(state.startScreen, event.screen) < ctx.options.dragThreshold) {
        return transition(state);
      }
      if (state.hitId) {
        const ids = dragTargets(ctx, state.hitId);
        const startRects = rectsFor(ctx, ids);
        const snapping = moveSnapping(ctx, state.hitId, ids, startRects, event.alt);
        const noCopy = addBlockedForObjects(ctx, ids) ?? documentRestriction(ctx, 'modify');
        return dragStep(ctx, null, {
          kind: 'moving',
          startDoc: state.startDoc,
          currentDoc: event.doc,
          ids,
          startRects,
          copy: event.alt,
          constrain: event.shift,
          frozen: isImmovable(ctx, ids),
          ...(noCopy !== null ? { noCopy } : {}),
          noSnap: event.ctrl,
          ...(snapping ? { snapping } : {}),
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
      return dragStep(
        ctx,
        state,
        updateMove(ctx, state, {
          currentDoc: event.doc,
          copy: event.alt,
          constrain: event.shift,
          noSnap: event.ctrl,
        }),
      );
    case 'pressedHandle': {
      if (distance(state.startScreen, event.screen) < ctx.options.dragThreshold) {
        return transition(state);
      }
      const page = singlePage(ctx, state.ids);
      const snapping = page === null ? undefined : ctx.snap?.targets(page, state.ids);
      return scaleStep(ctx, null, {
        kind: 'scaling',
        handle: state.handle,
        startDoc: state.startDoc,
        currentDoc: event.doc,
        bbox: state.bbox,
        ids: state.ids,
        startRects: state.startRects,
        keepRatio: keepAspectRatio(ctx, state.ids, event.shift),
        uniform: isUniform(ctx, state.ids),
        resizesBox: state.resizesBox,
        aboutCenter: event.alt,
        skew: event.ctrl && state.handle.length === 1,
        noSnap: event.ctrl,
        ...(snapping ? { snapping } : {}),
      });
    }
    case 'scaling':
      return scaleStep(ctx, state, {
        ...state,
        currentDoc: event.doc,
        keepRatio: keepAspectRatio(ctx, state.ids, event.shift),
        aboutCenter: event.alt,
        skew: event.ctrl && state.handle.length === 1,
        noSnap: event.ctrl,
      });
    case 'rotating':
      return rotateStep({
        ...state,
        currentAngle: angleTo(state.center, event.doc),
        snap: event.shift,
        moved:
          state.moved || distance(state.startScreen, event.screen) >= ctx.options.dragThreshold,
      });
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
    case 'pressedAnnot':
      // Shift 点击已选的批注：松手（没拖）时取消它
      return state.shift && state.wasSelected
        ? transition(idle, {
            type: 'setAnnotSelection',
            selection: { page: state.page, ids: state.ids.filter((id) => id !== state.hit) },
          })
        : transition(idle);
    case 'movingAnnot': {
      const { x: dx, y: dy } = annotDelta({
        ...state,
        currentDoc: event.doc,
        constrain: event.shift,
      });
      const effects: ToolEffect[] = [{ type: 'overlay', overlay: null }];
      if (!state.blocked && (dx !== 0 || dy !== 0)) {
        effects.push({ type: 'moveAnnots', page: state.page, ids: state.ids, dx, dy });
      }
      return transition(idle, ...effects);
    }
    case 'marquee': {
      const rect = rectFromPoints(state.startDoc, event.doc);
      const hits = marqueeUnits(ctx, rect);
      // 选着批注时按 Shift 框对象：不混选
      if (state.shift && ctx.annots?.selected) {
        const done: ToolEffect = { type: 'overlay', overlay: null };
        return hits.length > 0
          ? transition(idle, done, { type: 'status', message: t.annots.noMix })
          : transition(idle, done);
      }
      const ids = state.shift ? unique([...state.baseSelection, ...hits]) : hits;
      return transition(idle, { type: 'overlay', overlay: null }, { type: 'setSelection', ids });
    }
    case 'moving': {
      // 不能修改、又没按 Alt：什么也没画，什么也不做
      if (state.frozen && !state.copy && !event.alt) return transition(idle);
      // 要复制而这一页连添加都不行：什么也不做，说原因
      if (event.alt && state.noCopy !== undefined) {
        return transition(
          idle,
          { type: 'overlay', overlay: null },
          { type: 'status', message: state.noCopy },
        );
      }
      const last = updateMove(ctx, state, {
        currentDoc: event.doc,
        copy: event.alt,
        constrain: event.shift,
        noSnap: event.ctrl,
      });
      const { x: dx, y: dy } = dragDelta(ctx, last);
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
      const final = { ...state, currentDoc: event.doc, noSnap: event.ctrl };
      const effects: ToolEffect[] = [{ type: 'overlay', overlay: null }];
      if (final.skew) {
        const matrix = skewMatrix(final);
        if (distortBlocked(ctx, state.ids) === null && !isIdentity(matrix)) {
          effects.push({ type: 'transformObjects', ids: state.ids, matrix });
        }
        return transition(idle, ...effects);
      }
      const to = scaleTarget(ctx, final);
      if (!state.resizesBox) {
        const rects = scalePreview(final, to);
        effects.push({ type: 'resizeObjects', rects, from: state.bbox, to });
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
      const moved =
        state.moved || distance(state.startScreen, event.screen) >= ctx.options.dragThreshold;
      if (!moved) {
        // 没拖：按在空白处的照点了一下空白处算（和在框外面点一样取消选中）
        if (state.blank && !event.shift) effects.push(...blankClick(ctx, state.startDoc));
      } else if (Math.abs(degrees) >= 0.05) {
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
      // 选中的是批注：删除入口自己说做不了的原因、弹密码框（`store/annots`）
      if (ctx.annots?.selected) {
        return transition(idle, { type: 'deleteAnnots', ...ctx.annots.selected });
      }
      // 整份文档不许修改的照样发出去：删除入口弹权限密码框（`store/deleteRequest`）
      return ctx.selection.length && !isImmovable({ ...ctx, permissions: undefined }, ctx.selection)
        ? transition(idle, { type: 'deleteObjects', ids: ctx.selection })
        : transition(idle);
    case 'edit.deselect': {
      const effects: ToolEffect[] = [];
      if (ctx.selection.length) effects.push({ type: 'setSelection', ids: [] });
      if (ctx.annots?.held) effects.push({ type: 'setAnnotSelection', selection: null });
      return transition(idle, ...effects);
    }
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

/**
 * “删除”“全选”“取消选择”是菜单和快捷键上的命令：换着抓手、缩放、文字、裁剪工具时（手上没有手势）也照样做，和形状、
 * 吸管工具一样。别的命令（微移）它们不管。
 */
export function selectionEffects(event: ToolCommandEvent, ctx: ToolContext): readonly ToolEffect[] {
  switch (event.command) {
    case 'edit.delete':
    case 'edit.selectAll':
    case 'edit.deselect':
      return selectTool.transition(selectTool.initial(), event, ctx).effects;
    default:
      return [];
  }
}

function nudge(ctx: ToolContext, dx: number, dy: number): Transition<SelectState> {
  const annots = ctx.annots?.selected;
  // 批注挪不了时由修改入口说原因
  if (annots) return transition(idle, { type: 'moveAnnots', ...annots, dx, dy });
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

const isUniform = (ctx: ToolContext, ids: readonly string[]) =>
  (ctx.limits?.uniform?.(ids) ?? null) !== null;

function keepAspectRatio(ctx: ToolContext, ids: readonly string[], shift: boolean): boolean {
  if (isUniform(ctx, ids)) return true;
  const placedImage = ids.length === 1 && Boolean(ctx.objectById(ids[0]!)?.object.image);
  return placedImage !== shift;
}

/** 只能按比例时拖边中点：另一个方向按同样的倍数、绕着中线缩放。 */
function scaleBothAxes(from: Rect, to: Rect, handle: HandleId): Rect {
  if (handle === 'e' || handle === 'w') {
    if (from.width === 0) return to;
    const height = (from.height * to.width) / from.width;
    return { ...to, y: from.y + (from.height - height) / 2, height };
  }
  if (from.height === 0) return to;
  const width = (from.width * to.height) / from.height;
  return { ...to, x: from.x + (from.width - width) / 2, width };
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

/** 这一点是不是在当前选区的缩放控制点上（参考线让着控制点）。 */
export function onSelectionHandle(ctx: ToolContext, screen: Point): boolean {
  if (ctx.selection.length === 0 || isImmovable(ctx, ctx.selection)) return false;
  const bbox = selectionScreenRect(ctx);
  return bbox !== null && hitHandle(bbox, screen) !== null;
}

function marqueeScreenRect(ctx: ToolContext, a: Point, b: Point): Rect {
  return rectFromPoints(ctx.docToScreen(a), ctx.docToScreen(b));
}

/** 拖到当前位置挪了多少；按着 Shift 时只留水平、竖直、45° 方向上的那一部分，再按吸附修正。 */
function dragDelta(ctx: ToolContext, state: MovingState): Point {
  const dx = state.currentDoc.x - state.startDoc.x;
  const dy = state.currentDoc.y - state.startDoc.y;
  const raw = state.constrain ? constrainDelta(dx, dy) : { x: dx, y: dy };
  if (!ctx.snap || !state.snapping || state.noSnap) return raw;
  const { targets, box } = state.snapping;
  const axes = state.constrain ? constrainedAxes(raw) : BOTH_AXES;
  return snapMove(targets, box, raw.x, raw.y, ctx.snap, axes);
}

/** 移动时拿去对的框和能吸的东西：按住拖的那个对象所在的页。复制时原来的对象也能对。 */
function moveSnapping(
  ctx: ToolContext,
  hitId: string,
  ids: readonly string[],
  startRects: ReadonlyMap<string, Rect>,
  copy: boolean,
): MoveSnapping | undefined {
  const page = ctx.objectById(hitId)?.page;
  if (!ctx.snap || page === undefined) return undefined;
  const box = unionRects(
    ids.flatMap((id) => (ctx.objectById(id)?.page === page ? (startRects.get(id) ?? []) : [])),
  );
  if (!box) return undefined;
  return { page, box, copy, targets: ctx.snap.targets(page, copy ? [] : ids) };
}

/** 换上拖动中的新情况；在“复制”和“移动”之间换了的话，能吸的东西重算一次。 */
function updateMove(
  ctx: ToolContext,
  state: MovingState,
  patch: Partial<Pick<MovingState, 'currentDoc' | 'copy' | 'constrain' | 'noSnap'>>,
): MovingState {
  const next = { ...state, ...patch };
  const { snapping } = next;
  if (!ctx.snap || !snapping || snapping.copy === next.copy) return next;
  const targets = ctx.snap.targets(snapping.page, next.copy ? [] : next.ids);
  return { ...next, snapping: { ...snapping, copy: next.copy, targets } };
}

/** 选区都在同一页时是那一页，否则 null。 */
function singlePage(ctx: ToolContext, ids: readonly string[]): number | null {
  const pages = new Set(ids.flatMap((id) => ctx.objectById(id)?.page ?? []));
  return pages.size === 1 ? [...pages][0]! : null;
}

/** 按着 Shift 限定了方向时能吸的方向：只走水平、竖直的吸那一个方向，走 45° 的不吸。 */
export function constrainedAxes(delta: Point): SnapAxes {
  if (delta.y === 0) return { x: true, y: false };
  if (delta.x === 0) return { x: false, y: true };
  return NO_AXES;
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

/** 这样拖什么也不会发生：要复制而复制不了，或者要移动而动不了。 */
function goesNowhere(state: MovingState): boolean {
  return state.copy ? state.noCopy !== undefined : state.frozen;
}

/**
 * 拖动中的一步：画出拖到的地方、挪了多少、对上了什么。复制时原来的对象也留着；什么也不会发生时什么也不画
 * （刚按下、放开 Alt 变成这样的话把画着的撤掉），复制不了的说一声原因。
 */
function dragStep(
  ctx: ToolContext,
  previous: MovingState | null,
  next: MovingState,
): Transition<SelectState> {
  if (goesNowhere(next)) {
    const effects: ToolEffect[] =
      previous && !goesNowhere(previous) ? [{ type: 'overlay', overlay: null }] : [];
    if (next.copy && next.noCopy !== undefined && !previous?.copy) {
      effects.push({ type: 'status', message: next.noCopy });
    }
    return transition<SelectState>(next, ...effects);
  }
  const { x, y } = dragDelta(ctx, next);
  const preview = movePreview(next, x, y);
  const { snapping } = next;
  const feedback =
    ctx.snap && snapping && !next.noSnap
      ? moveFeedback(snapping.targets, translateRect(snapping.box, x, y))
      : null;
  return transition<SelectState>(next, {
    type: 'overlay',
    overlay: {
      preview,
      ...(next.copy ? { copy: true } : {}),
      measure: { kind: 'move', dx: x, dy: y },
      ...shown(feedback),
    },
  });
}

/** 有线、有空隙时才带上。 */
function shown(feedback: SnapFeedback | null): Pick<InteractionOverlay, 'snap'> {
  return feedback && (feedback.lines.length > 0 || feedback.gaps.length > 0)
    ? { snap: feedback }
    : {};
}

function movePreview(state: MovingState, x: number, y: number): Map<string, Rect> {
  const out = new Map<string, Rect>();
  for (const [id, rect] of state.startRects) out.set(id, translateRect(rect, x, y));
  return out;
}

/**
 * 拖控制点是不是改框：只选中一个有框的文本，并且它没转过、没拉变形（引擎给了放大倍数 `box.scale`）。太新的组件
 * 改不了参数（框的大小是参数），按普通对象缩放。
 */
function isBoxResize(ctx: ToolContext): boolean {
  if (ctx.selection.length !== 1) return false;
  const component = ctx.objectById(ctx.selection[0]!)?.object.component;
  return component?.box?.scale !== undefined && !component.tooNew;
}

/** 拖控制点时指针走了多少，按吸附修正过（只吸拖着的边）。 */
function scaleDelta(ctx: ToolContext, state: ScalingState): Point {
  const dx = state.currentDoc.x - state.startDoc.x;
  const dy = state.currentDoc.y - state.startDoc.y;
  if (!ctx.snap || !state.snapping || state.noSnap) return { x: dx, y: dy };
  const { snapping, bbox, handle, keepRatio, aboutCenter } = state;
  return snapResize(snapping, bbox, handle, dx, dy, { keepRatio, aboutCenter }, ctx.snap);
}

/** 拖到当前位置时，选区的包围盒变成什么样 */
function scaleTarget(ctx: ToolContext, state: ScalingState): Rect {
  const { x: dx, y: dy } = scaleDelta(ctx, state);
  const resize = state.aboutCenter ? resizeRectAboutCenter : resizeRectByHandle;
  if (!state.resizesBox) {
    const to = resize(state.bbox, state.handle, dx, dy, state.keepRatio);
    return state.uniform && state.handle.length === 1
      ? scaleBothAxes(state.bbox, to, state.handle)
      : to;
  }
  // 框最小 2 mm；原来就更小的那条边不因为别的方向拖动被撑大
  const min = Math.min(MIN_BOX_PT, state.bbox.width, state.bbox.height);
  return resize(state.bbox, state.handle, dx, dy, state.keepRatio, min);
}

/** 斜切的变换：和自由变换一样算，框是选区的包围盒。 */
function skewMatrix(state: ScalingState): Matrix {
  const { bbox, handle, startDoc, currentDoc, aboutCenter } = state;
  return skewHandlePose(bbox, startPose(bbox), handle, startDoc, currentDoc, aboutCenter).matrix;
}

/** 拖控制点的一步：斜切做不了的，刚开始斜切时说一声原因，什么也不画。 */
function scaleStep(
  ctx: ToolContext,
  previous: ScalingState | null,
  next: ScalingState,
): Transition<SelectState> {
  if (!next.skew) return transition<SelectState>(next, scaleOverlay(ctx, next));
  const blocked = distortBlocked(ctx, next.ids);
  if (blocked === null) {
    const transform = { ids: next.ids, matrix: skewMatrix(next) };
    return transition<SelectState>(next, { type: 'overlay', overlay: { transform } });
  }
  const effects: ToolEffect[] = previous?.skew ? [] : [{ type: 'status', message: blocked }];
  return transition<SelectState>(next, ...effects, { type: 'overlay', overlay: null });
}

/** 旋转中的一步：拖出阈值以后连对象一起预览。 */
function rotateStep(state: RotatingState): Transition<SelectState> {
  const degrees = rotationDelta(state);
  const preview = state.moved && degrees !== 0;
  return transition<SelectState>(state, {
    type: 'overlay',
    overlay: {
      rotation: degrees,
      ...(preview
        ? { transform: { ids: state.ids, matrix: rotationMatrix(state.center, degrees) } }
        : {}),
    },
  });
}

/**
 * 拖控制点时画什么：整体缩放画各个对象的虚线框，改框只画新的框（框里的字不跟着拉伸）；标上现在多大、对上了什么。
 */
function scaleOverlay(ctx: ToolContext, state: ScalingState): ToolEffect {
  const to = scaleTarget(ctx, state);
  const feedback =
    ctx.snap && state.snapping && !state.noSnap
      ? resizeFeedback(state.snapping, to, state.handle)
      : null;
  return {
    type: 'overlay',
    overlay: {
      ...(state.resizesBox ? { box: to } : { preview: scalePreview(state, to) }),
      measure: { kind: 'size', width: to.width, height: to.height },
      ...shown(feedback),
    },
  };
}

function distortBlocked(ctx: ToolContext, ids: readonly string[]): string | null {
  return ctx.limits?.distort(ids) ?? null;
}

/** 这个屏幕点按下去是不是旋转：选择框外面一圈，能旋转，并且点上没有别的（没选中的）对象。 */
function rotateTarget(
  ctx: ToolContext,
  bbox: Rect,
  screen: Point,
): { readonly blank: boolean } | null {
  if (!inRotateZone(bbox, screen) || (ctx.limits?.rotate(ctx.selection) ?? null) !== null) {
    return null;
  }
  const under = hitObjectAtScreen(ctx, screen);
  if (under !== null && !ctx.selection.includes(under)) return null;
  return { blank: under === null };
}

/** 点在空白处：进到组里又在组的外框之外时出组，有选区就取消。 */
function blankClick(ctx: ToolContext, doc: Point): ToolEffect[] {
  const effects: ToolEffect[] = [];
  if (ctx.scope && !rectContainsPoint(ctx.scope.bounds, doc)) effects.push({ type: 'leaveGroup' });
  if (ctx.selection.length > 0) effects.push({ type: 'setSelection', ids: [] });
  if (ctx.annots?.held) effects.push({ type: 'setAnnotSelection', selection: null });
  return effects;
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function scalePreview(state: ScalingState, target: Rect): Map<string, Rect> {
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
