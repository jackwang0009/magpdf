// 选择工具对批注和表单域：点选的先后、和对象不混选、Shift 加选减选、拖动和微移、Esc 取消、不能动的和改不了的页。
import { describe, expect, it } from 'vitest';
import { topAnnotAt } from '../document/annots';
import type { PageAnnot } from '../document/annots';
import { linearHitTester } from '../document/hitTest';
import { PageLayout } from '../document/pageLayout';
import { A4 } from '../document/types';
import type { PageObject, PageSnapshot } from '../document/types';
import { translateRect } from '../geometry';
import type { Point } from '../geometry';
import { t } from '../i18n';
import { cssPxPerPt } from '../view/viewState';
import type { ViewState } from '../view/viewState';
import type { AnnotTargets, ToolContext, ToolEffect, ToolPointerEvent } from './machine';
import { NUDGE_STEP_PT, selectTool } from './selectTool';
import type { SelectState } from './selectTool';

const object: PageObject = {
  id: 'p0-1',
  type: 'path',
  name: '框',
  bbox: { x: 20, y: 20, width: 100, height: 100 },
};
const page: PageSnapshot = {
  index: 0,
  width: A4.width,
  height: A4.height,
  objects: [object],
};
const layout = new PageLayout([A4]);
const view: ViewState = { zoom: 1, x: 0, y: 0 };
const origin = layout.pageRect(0);

/** 便签盖在框上，表单域又盖住便签的一角；另一个高亮在别处。 */
const annots: readonly PageAnnot[] = [
  { id: 5, kind: 'widget', bbox: { x: 40, y: 40, width: 30, height: 20 }, field: 'text' },
  { id: 7, kind: 'text', bbox: { x: 30, y: 30, width: 30, height: 30 } },
  { id: 9, kind: 'highlight', bbox: { x: 200, y: 20, width: 60, height: 12 } },
];

interface Setup {
  readonly selection?: readonly string[];
  readonly chosen?: AnnotTargets | null;
  readonly frozen?: boolean;
  readonly fixed?: string;
  readonly list?: readonly PageAnnot[];
}

function context(setup: Setup = {}): ToolContext {
  const list = setup.list ?? annots;
  const s = cssPxPerPt(view.zoom);
  const screenToDoc = (p: Point) => ({ x: view.x + p.x / s, y: view.y + p.y / s });
  return {
    view,
    viewport: { width: 1200, height: 900 },
    layout,
    pages: [page],
    hitTester: linearHitTester,
    selection: setup.selection ?? [],
    objectById: (id) =>
      id === object.id
        ? { page: 0, object, docRect: translateRect(object.bbox, origin.x, origin.y) }
        : undefined,
    docToScreen: (p) => ({ x: (p.x - view.x) * s, y: (p.y - view.y) * s }),
    screenToDoc,
    options: { marqueeMode: 'intersect', nudgeStep: NUDGE_STEP_PT, dragThreshold: 4 },
    annots: {
      hit: (screen) => {
        const found = layout.pageAtPoint(screenToDoc(screen));
        const annot = found && topAnnotAt(list, found.local, 3 / s);
        return annot ? { page: 0, id: annot.id } : null;
      },
      selected: setup.chosen ?? null,
      held: Boolean(setup.chosen),
      box: (_page, id) => {
        const annot = list.find((each) => each.id === id);
        return annot && translateRect(annot.bbox, origin.x, origin.y);
      },
      frozen: () => setup.frozen ?? false,
      fixed: () => setup.fixed ?? null,
    },
  };
}

/** 页面坐标里的一点上的指针事件。 */
function pointer(
  type: ToolPointerEvent['type'],
  x: number,
  y: number,
  extra: Partial<ToolPointerEvent> = {},
): ToolPointerEvent {
  const doc = { x: origin.x + x, y: origin.y + y };
  return {
    type,
    doc,
    screen: context().docToScreen(doc),
    button: 0,
    shift: false,
    alt: false,
    ctrl: false,
    ...extra,
  };
}

function run(
  events: Parameters<typeof selectTool.transition>[1][],
  setup: Setup = {},
  start: SelectState = { kind: 'idle' },
) {
  let state = start;
  const effects: ToolEffect[] = [];
  for (const event of events) {
    const result = selectTool.transition(state, event, context(setup));
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const click = (x: number, y: number, extra: Partial<ToolPointerEvent> = {}) => [
  pointer('pointerdown', x, y, extra),
  pointer('pointerup', x, y, extra),
];
const command = (name: string) => ({ type: 'command' as const, command: name as never });
const chose = (ids: number[]): ToolEffect => ({
  type: 'setAnnotSelection',
  selection: { page: 0, ids },
});
const status = (message: string): ToolEffect => ({ type: 'status', message });

describe('点选批注', () => {
  it('表单域在最上面，其次是别的批注，再下面是页面内容', () => {
    expect(run(click(50, 50)).effects).toContainEqual(chose([5]));
    expect(run(click(32, 32)).effects).toContainEqual(chose([7]));
    expect(run(click(100, 100)).effects).toEqual([{ type: 'setSelection', ids: ['p0-1'] }]);
  });

  it('和对象不混选：点批注时对象的选择取消', () => {
    const { effects } = run(click(32, 32), { selection: ['p0-1'] });
    expect(effects).toEqual([{ type: 'setSelection', ids: [] }, chose([7])]);
  });

  it('Shift 点另一类的东西不加选，状态栏说一句', () => {
    const annot = run(click(32, 32, { shift: true }), { selection: ['p0-1'] });
    expect(annot.effects).toEqual([status(t.annots.noMix)]);
    const content = run(click(100, 100, { shift: true }), { chosen: { page: 0, ids: [7] } });
    expect(content.effects).toEqual([status(t.annots.noMix)]);
  });

  it('Shift 点批注加选、再点减选', () => {
    const add = run(click(210, 25, { shift: true }), { chosen: { page: 0, ids: [7] } });
    expect(add.effects).toEqual([chose([7, 9])]);
    const drop = run(click(210, 25, { shift: true }), { chosen: { page: 0, ids: [7, 9] } });
    expect(drop.effects).toEqual([chose([7])]);
  });

  it('点空白、Esc 取消选择', () => {
    const blank = run(click(400, 400), { chosen: { page: 0, ids: [7] } });
    expect(blank.effects).toContainEqual({ type: 'setAnnotSelection', selection: null });
    const esc = run([command('edit.deselect')], { chosen: { page: 0, ids: [7] } });
    expect(esc.effects).toEqual([{ type: 'setAnnotSelection', selection: null }]);
  });

  it('选着批注时 Shift 框对象：不混选', () => {
    const { effects } = run(
      [
        pointer('pointerdown', 400, 400, { shift: true }),
        pointer('pointermove', 10, 10, { shift: true }),
        pointer('pointerup', 10, 10, { shift: true }),
      ],
      { chosen: { page: 0, ids: [7] } },
    );
    expect(effects).toContainEqual(status(t.annots.noMix));
    expect(effects.some((effect) => effect.type === 'setSelection')).toBe(false);
  });
});

describe('拖动批注', () => {
  const drag = (setup: Setup = {}) =>
    run(
      [
        pointer('pointerdown', 32, 32),
        pointer('pointermove', 52, 42),
        pointer('pointerup', 52, 42),
      ],
      setup,
    );

  it('拖的时候框跟着走，松手才发挪动，一次拖动一条', () => {
    const moving = run([pointer('pointerdown', 32, 32), pointer('pointermove', 52, 42)]);
    expect(moving.effects).toContainEqual({
      type: 'overlay',
      overlay: {
        annots: [translateRect(annots[1]!.bbox, origin.x + 20, origin.y + 10)],
        measure: { kind: 'move', dx: 20, dy: 10 },
      },
    });
    const done = drag();
    expect(done.effects).toContainEqual({
      type: 'moveAnnots',
      page: 0,
      ids: [7],
      dx: 20,
      dy: 10,
    });
  });

  it('选中几个时拖一个一起走', () => {
    const { effects } = drag({ chosen: { page: 0, ids: [7, 9] } });
    expect(effects).toContainEqual({
      type: 'moveAnnots',
      page: 0,
      ids: [7, 9],
      dx: 20,
      dy: 10,
    });
  });

  it('按着 Shift 只走水平方向', () => {
    const { effects } = run([
      pointer('pointerdown', 32, 32),
      pointer('pointermove', 62, 36, { shift: true }),
      pointer('pointerup', 62, 36, { shift: true }),
    ]);
    expect(effects).toContainEqual({ type: 'moveAnnots', page: 0, ids: [7], dx: 30, dy: 0 });
  });

  it('按 Esc 取消这次拖动', () => {
    const { state, effects } = run([
      pointer('pointerdown', 32, 32),
      pointer('pointermove', 52, 42),
      command('edit.deselect'),
      pointer('pointerup', 52, 42),
    ]);
    expect(state.kind).toBe('idle');
    expect(effects.at(-1)).toEqual({ type: 'overlay', overlay: null });
    expect(effects.some((effect) => effect.type === 'moveAnnots')).toBe(false);
  });

  it('不能动的拖不动，说原因', () => {
    const reason = '签过名的签名域不能移动、删除';
    const { effects } = drag({ fixed: reason });
    expect(effects).toContainEqual(status(reason));
    expect(effects.some((effect) => effect.type === 'moveAnnots')).toBe(false);
  });

  it('页或文档不许改时拖不动，光标提示“不行”', () => {
    const { state } = run([pointer('pointerdown', 32, 32), pointer('pointermove', 52, 42)], {
      frozen: true,
    });
    expect(selectTool.cursor(state, context({ frozen: true }), null)).toBe('not-allowed');
    expect(drag({ frozen: true }).effects.some((e) => e.type === 'moveAnnots')).toBe(false);
  });
});

describe('键盘', () => {
  it('方向键微移，Shift 是十倍', () => {
    const chosen = { page: 0, ids: [7] };
    expect(run([command('edit.nudgeRight')], { chosen }).effects).toEqual([
      { type: 'moveAnnots', ...chosen, dx: NUDGE_STEP_PT, dy: 0 },
    ]);
    expect(run([command('edit.nudgeUpLarge')], { chosen }).effects).toEqual([
      { type: 'moveAnnots', ...chosen, dx: 0, dy: -NUDGE_STEP_PT * 10 },
    ]);
  });

  it('删除', () => {
    const chosen = { page: 0, ids: [7, 9] };
    expect(run([command('edit.delete')], { chosen }).effects).toEqual([
      { type: 'deleteAnnots', ...chosen },
    ]);
  });

  it('停在批注上的光标：选中着能拖的是移动', () => {
    const hover = context().docToScreen({ x: origin.x + 32, y: origin.y + 32 });
    const idle: SelectState = { kind: 'idle' };
    expect(selectTool.cursor(idle, context(), hover)).toBe('default');
    expect(selectTool.cursor(idle, context({ chosen: { page: 0, ids: [7] } }), hover)).toBe('move');
  });
});
