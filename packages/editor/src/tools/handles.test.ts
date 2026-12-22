import { describe, expect, it } from 'vitest';
import { linearHitTester } from '../document/hitTest';
import { PageLayout } from '../document/pageLayout';
import { rectToRectMatrix } from '../document/pageSpace';
import type { PageObject, PageSnapshot } from '../document/types';
import { translateRect } from '../geometry';
import type { Point } from '../geometry';
import { hitHandle, resizeRectByHandle, visibleHandles } from './handles';
import type { ToolContext, ToolEffect, ToolPointerEvent } from './machine';
import { selectTool } from './selectTool';
import type { SelectState } from './selectTool';

describe('控制点：很扁、很窄的选框', () => {
  const ids = (width: number, height: number) =>
    visibleHandles({ x: 0, y: 0, width, height }).map((handle) => handle.id);

  it('正常大小的 8 个；扁的只留左右两端，窄的只留上下两端', () => {
    expect(ids(200, 80)).toHaveLength(8);
    expect(ids(200, 0)).toEqual(['e', 'w']);
    expect(ids(200, 10)).toEqual(['e', 'w']);
    expect(ids(1.3, 200)).toEqual(['n', 's']);
  });

  it('又短又扁、又窄又矮的一个也不留（按下就是移动）', () => {
    expect(ids(19, 0)).toEqual([]);
    expect(ids(8, 8)).toEqual([]);
    expect(ids(20, 0)).toEqual(['e', 'w']);
  });

  it('扁的选框中间不是控制点，两头还能拉长', () => {
    const line = { x: 100, y: 100, width: 200, height: 0 };
    expect(hitHandle(line, { x: 200, y: 100 })).toBeNull();
    expect(hitHandle(line, { x: 101, y: 102 })).toBe('w');
    expect(hitHandle(line, { x: 300, y: 98 })).toBe('e');
  });

  it('按控制点拉长时不动另一个方向：水平线的高还是 0，线宽不会跟着放大', () => {
    const line = { x: 100, y: 100, width: 200, height: 0 };
    const longer = resizeRectByHandle(line, 'e', 40, 7);
    expect(longer).toEqual({ x: 100, y: 100, width: 240, height: 0 });
    expect(rectToRectMatrix(line, longer)[3]).toBe(1);
    const vertical = { x: 5, y: 10, width: 0, height: 50 };
    expect(resizeRectByHandle(vertical, 's', 3, -10)).toEqual({
      x: 5,
      y: 10,
      width: 0,
      height: 40,
    });
    // 动到的方向照旧留最小尺寸
    expect(resizeRectByHandle(line, 'e', -500, 0).width).toBe(0.5);
  });
});

describe('选择工具：水平线、竖直线', () => {
  // 100% 时 1 pt = 4/3 屏幕像素，这里直接让屏幕坐标等于文档坐标
  const layout = new PageLayout([{ width: 400, height: 300 }], { gap: 12, margin: 24 });
  const object = (id: string, x: number, y: number, width: number, height: number): PageObject => ({
    id,
    type: 'path',
    name: id,
    bbox: { x, y, width, height },
  });
  const page: PageSnapshot = {
    index: 0,
    width: 400,
    height: 300,
    objects: [object('h', 40, 50, 120, 0), object('v', 250, 40, 0, 100)],
  };
  const origin = layout.pageRect(0);
  const context = (selection: readonly string[] = []): ToolContext => ({
    view: { zoom: 0.75, x: 0, y: 0 },
    viewport: { width: 800, height: 600 },
    layout,
    pages: [page],
    hitTester: linearHitTester,
    selection,
    objectById: (id) => {
      const found = page.objects.find((o) => o.id === id);
      return found
        ? { page: 0, object: found, docRect: translateRect(found.bbox, origin.x, origin.y) }
        : undefined;
    },
    docToScreen: (p) => p,
    screenToDoc: (p) => p,
    options: { marqueeMode: 'intersect', nudgeStep: 0.35, dragThreshold: 4 },
  });
  const at = (x: number, y: number) => ({ x: origin.x + x, y: origin.y + y });
  const pointer = (type: ToolPointerEvent['type'], point: Point): ToolPointerEvent => ({
    type,
    doc: point,
    screen: point,
    button: 0,
    shift: false,
    alt: false,
    ctrl: false,
  });
  /** 按下、拖、松开，返回副作用；选区跟着 `setSelection` 走。 */
  function drag(from: Point, to: Point, selection: readonly string[] = []) {
    let state: SelectState = selectTool.initial();
    let selected = selection;
    const effects: ToolEffect[] = [];
    for (const event of [
      pointer('pointerdown', from),
      pointer('pointermove', to),
      pointer('pointerup', to),
    ]) {
      const result = selectTool.transition(state, event, context(selected));
      state = result.state;
      for (const effect of result.effects) {
        if (effect.type === 'setSelection') selected = effect.ids;
      }
      effects.push(...result.effects);
    }
    return { effects, selected };
  }
  const moves = (effects: readonly ToolEffect[]) => effects.filter((e) => e.type === 'moveObjects');

  it('线旁边 3 像素以内点得中，拖得动（没选过的、选过的都一样）', () => {
    const horizontal = drag(at(100, 52), at(100, 80));
    expect(horizontal.selected).toEqual(['h']);
    expect(moves(horizontal.effects)).toEqual([{ type: 'moveObjects', ids: ['h'], dx: 0, dy: 28 }]);
    // 已经选中时按在线的中间：那里不是控制点，还是移动
    const again = drag(at(100, 50), at(130, 50), ['h']);
    expect(moves(again.effects)).toEqual([{ type: 'moveObjects', ids: ['h'], dx: 30, dy: 0 }]);
    const vertical = drag(at(248, 90), at(268, 90), ['v']);
    expect(moves(vertical.effects)).toEqual([{ type: 'moveObjects', ids: ['v'], dx: 20, dy: 0 }]);
    expect(drag(at(100, 58), at(100, 80)).selected).toEqual([]);
  });

  it('框选碰到线就选中', () => {
    expect(drag(at(10, 20), at(60, 70)).selected).toEqual(['h']);
    expect(drag(at(230, 20), at(260, 60)).selected).toEqual(['v']);
  });

  it('拖线头的控制点改长短', () => {
    const { effects } = drag(at(160, 50), at(200, 50), ['h']);
    expect(effects.filter((e) => e.type === 'resizeObjects')).toEqual([
      expect.objectContaining({
        from: { x: origin.x + 40, y: origin.y + 50, width: 120, height: 0 },
        to: { x: origin.x + 40, y: origin.y + 50, width: 160, height: 0 },
      }),
    ]);
  });
});
