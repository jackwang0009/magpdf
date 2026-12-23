// 选择工具按编组选：整组一起选、拖、框；进到组里以后按那一层算，点到组外面出来；有锁定的整组拖不动。
import { describe, expect, it } from 'vitest';
import type { GroupScope } from '../document/groups';
import { expandToUnits, scopeMembers } from '../document/groups';
import { linearHitTester } from '../document/hitTest';
import { PageLayout } from '../document/pageLayout';
import type { PageObject, PageSnapshot } from '../document/types';
import { A4 } from '../document/types';
import { translateRect, unionRects } from '../geometry';
import type { Point } from '../geometry';
import { cssPxPerPt } from '../view/viewState';
import type { ViewState } from '../view/viewState';
import type { ToolContext, ToolEffect, ToolPointerEvent } from './machine';
import { NUDGE_STEP_PT, selectTool } from './selectTool';
import type { SelectState } from './selectTool';
import type { CommandId } from './shortcuts';

const A = { id: '000000a1' };
const B = { id: '000000b2' };

function obj(id: string, x: number, y: number, extra: Partial<PageObject> = {}): PageObject {
  return { id, type: 'text', name: id, bbox: { x, y, width: 40, height: 20 }, ...extra };
}

/** 组 A：g1、g2，里面的组 B：g3、g4。s 单独，l 锁着。 */
const page: PageSnapshot = {
  index: 0,
  width: A4.width,
  height: A4.height,
  objects: [
    obj('g1', 20, 20, { groups: [A] }),
    obj('g2', 100, 20, { groups: [A] }),
    obj('g3', 20, 100, { groups: [A, B] }),
    obj('g4', 100, 100, { groups: [A, B] }),
    obj('s', 300, 20),
    obj('l', 300, 100, { locked: true }),
  ],
};
const layout = new PageLayout([A4]);
const view: ViewState = { zoom: 1, x: 0, y: 0 };
const origin = layout.pageRect(0);
const all = ['g1', 'g2', 'g3', 'g4'];

interface Options {
  readonly scope?: GroupScope;
  readonly uiLocked?: readonly string[];
  readonly marqueeMode?: 'intersect' | 'contain';
}

function context(selection: readonly string[] = [], options: Options = {}): ToolContext {
  const { scope } = options;
  const s = cssPxPerPt(view.zoom);
  const members = scope ? scopeMembers([page], scope) : [];
  const box = unionRects(members.map((each) => each.bbox));
  return {
    view,
    viewport: { width: 1200, height: 900 },
    layout,
    pages: [page],
    hitTester: linearHitTester,
    selection,
    objectById: (id) => {
      const object = page.objects.find((each) => each.id === id);
      return object
        ? { page: 0, object, docRect: translateRect(object.bbox, origin.x, origin.y) }
        : undefined;
    },
    docToScreen: (p) => ({ x: (p.x - view.x) * s, y: (p.y - view.y) * s }),
    screenToDoc: (p) => ({ x: view.x + p.x / s, y: view.y + p.y / s }),
    options: {
      marqueeMode: options.marqueeMode ?? 'intersect',
      nudgeStep: NUDGE_STEP_PT,
      dragThreshold: 4,
    },
    expand: (ids) => expandToUnits([page], ids, scope),
    ...(scope && box
      ? {
          scope: {
            page: 0,
            members: new Set(members.map((each) => each.id)),
            bounds: translateRect(box, origin.x, origin.y),
          },
        }
      : {}),
    ...(options.uiLocked ? { uiLocked: new Set(options.uiLocked) } : {}),
  };
}

/** 页内坐标 → 文档坐标 */
const at = (x: number, y: number): Point => ({ x: origin.x + x, y: origin.y + y });
const on = (id: string): Point => {
  const { bbox } = page.objects.find((each) => each.id === id)!;
  return at(bbox.x + 5, bbox.y + 5);
};

function pointer(
  ctx: ToolContext,
  type: ToolPointerEvent['type'],
  doc: Point,
  shift = false,
): ToolPointerEvent {
  return {
    type,
    doc,
    screen: ctx.docToScreen(doc),
    button: 0,
    shift,
    alt: false,
    ctrl: false,
  };
}

/** 从空闲开始按 `from` 按下、（给了 `to` 时）拖过去、抬起，返回最后状态和全部副作用。 */
function gesture(ctx: ToolContext, from: Point, to?: Point, shift = false) {
  let state: SelectState = selectTool.initial();
  const effects: ToolEffect[] = [];
  const events = [
    pointer(ctx, 'pointerdown', from, shift),
    ...(to ? [pointer(ctx, 'pointermove', to, shift)] : []),
    pointer(ctx, 'pointerup', to ?? from, shift),
  ];
  let moved: SelectState | undefined;
  for (const event of events) {
    const result = selectTool.transition(state, event, ctx);
    state = result.state;
    if (event.type === 'pointermove') moved = state;
    effects.push(...result.effects);
  }
  return { effects, moved };
}

const selections = (effects: readonly ToolEffect[]) =>
  effects.flatMap((effect) => (effect.type === 'setSelection' ? [effect.ids] : []));
const leaves = (effects: readonly ToolEffect[]) =>
  effects.some((effect) => effect.type === 'leaveGroup');
const sorted = (ids: readonly string[] | undefined) => [...(ids ?? [])].sort();

const command = (ctx: ToolContext, name: CommandId) =>
  selectTool.transition(selectTool.initial(), { type: 'command', command: name }, ctx).effects;

describe('选择工具：编组', () => {
  it('点组里任何一个选中最外层整组', () => {
    expect(selections(gesture(context(), on('g3')).effects)).toEqual([all]);
    expect(selections(gesture(context(), on('s')).effects)).toEqual([['s']]);
  });

  it('Shift 点组里的成员整组加进来、再点整组拿掉', () => {
    const added = selections(gesture(context(['s']), on('g1'), undefined, true).effects);
    expect(added.map(sorted)).toEqual([sorted(['s', ...all])]);
    const removed = selections(gesture(context(['s', ...all]), on('g2'), undefined, true).effects);
    expect(removed).toEqual([['s']]);
  });

  it('按住组里一个拖，整组一起走', () => {
    const { effects } = gesture(context(), on('g1'), at(200, 200));
    expect(effects).toContainEqual(expect.objectContaining({ type: 'moveObjects', ids: all }));
  });

  it('选区里有锁定的（文件里锁的、只在这次打开锁的）拖不动', () => {
    for (const ctx of [context(['s', 'l']), context(['g1', 's'], { uiLocked: ['s'] })]) {
      const from = ctx.selection.includes('l') ? on('s') : on('g1');
      const { effects, moved } = gesture(ctx, from, at(200, 200));
      expect(moved).toMatchObject({ kind: 'moving', frozen: true });
      expect(effects.some((effect) => effect.type === 'moveObjects')).toBe(false);
      expect(command(ctx, 'edit.nudgeLeft')).toEqual([]);
      expect(command(ctx, 'edit.delete')).toEqual([]);
    }
  });

  it('框选碰到一个成员就整组选上；完全包含时整组都在框里才算', () => {
    const touched = gesture(context(), at(0, 0), at(65, 45)).effects;
    expect(selections(touched).map(sorted)).toEqual([all]);
    const contain = { marqueeMode: 'contain' as const };
    const part = gesture(context([], contain), at(0, 0), at(200, 60)).effects;
    expect(selections(part)).toEqual([[]]);
    const whole = gesture(context([], contain), at(0, 0), at(200, 130)).effects;
    expect(selections(whole).map(sorted)).toEqual([all]);
  });

  it('全选按整组，锁定的不选', () => {
    const [effect] = command(context(), 'edit.selectAll');
    expect(effect).toMatchObject({ type: 'setSelection' });
    expect(sorted(selections([effect!])[0])).toEqual(sorted([...all, 's']));
  });
});

describe('选择工具：进到组里面', () => {
  const inA = { scope: { page: 0, ids: [A.id] } };

  it('组里的对象单选，里层小组整个选', () => {
    expect(selections(gesture(context([], inA), on('g1')).effects)).toEqual([['g1']]);
    const nested = gesture(context([], inA), on('g3'));
    expect(selections(nested.effects)).toEqual([['g3', 'g4']]);
    expect(leaves(nested.effects)).toBe(false);
  });

  it('点到组外面的对象先出来，选中它', () => {
    const { effects } = gesture(context(['g1'], inA), on('s'), undefined, true);
    expect(leaves(effects)).toBe(true);
    expect(selections(effects)).toEqual([['s']]);
  });

  it('点组外框以外的空白出来，框里面的空白只取消选择', () => {
    const outside = gesture(context(['g1'], inA), at(400, 400)).effects;
    expect(leaves(outside)).toBe(true);
    expect(selections(outside)).toEqual([[]]);
    const inside = gesture(context(['g1'], inA), at(75, 70)).effects;
    expect(leaves(inside)).toBe(false);
    expect(selections(inside)).toEqual([[]]);
  });

  it('框选、全选只在这一层里', () => {
    const framed = gesture(context([], inA), at(0, 0), at(400, 130)).effects;
    expect(selections(framed).map(sorted)).toEqual([all]);
    const inB = { scope: { page: 0, ids: [A.id, B.id] } };
    const [effect] = command(context([], inB), 'edit.selectAll');
    expect(selections([effect!])).toEqual([['g3', 'g4']]);
  });
});
