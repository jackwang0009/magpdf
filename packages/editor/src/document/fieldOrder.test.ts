import { describe, expect, it } from 'vitest';
import { COMPONENT_DEFAULTS } from './components';
import type { PlaceableComponent } from './components';
import { fieldsInOrder, hasBackdrop, isField, renumbered } from './fieldOrder';
import type { PageObject } from './types';

/** 页面上的一个字段：左上角 (x, y)，宽高默认 60×10；给了 tab 就是编过号的。 */
function field(
  id: string,
  x: number,
  y: number,
  options: { height?: number; tab?: number; kind?: PlaceableComponent } = {},
): PageObject {
  const { height = 10, tab, kind = 'text' } = options;
  return {
    id,
    type: 'component',
    name: id,
    bbox: { x, y, width: 60, height },
    component: {
      kind,
      values: COMPONENT_DEFAULTS.text,
      ...(tab === undefined ? {} : { field: { tab } }),
    },
  };
}

const ids = (objects: readonly PageObject[]) => fieldsInOrder(objects).map((o) => o.id);

describe('字段', () => {
  it('组件里除了序号、文字章的都是字段；图片、普通文字不是', () => {
    expect(isField(field('a', 0, 0))).toBe(true);
    expect(isField(field('a', 0, 0, { kind: 'date' }))).toBe(true);
    expect(isField(field('a', 0, 0, { kind: 'serial' }))).toBe(false);
    expect(isField(field('a', 0, 0, { kind: 'textstamp' }))).toBe(false);
    expect(
      isField({ id: 'i', type: 'image', name: 'x', bbox: { x: 0, y: 0, width: 1, height: 1 } }),
    ).toBe(false);
  });

  it('有没有套打底图看这一页的对象', () => {
    const backdrop: PageObject = {
      id: 'b',
      type: 'image',
      name: '底图',
      bbox: { x: 0, y: 0, width: 600, height: 800 },
      backdrop: true,
    };
    expect(hasBackdrop({ objects: [backdrop, field('a', 0, 0)] })).toBe(true);
    expect(hasBackdrop({ objects: [field('a', 0, 0)] })).toBe(false);
  });
});

describe('填写顺序', () => {
  it('没编号的按从上到下、从左到右', () => {
    const objects = [field('c', 0, 50), field('b', 200, 10), field('a', 20, 10)];
    expect(ids(objects)).toEqual(['a', 'b', 'c']);
  });

  it('竖直方向重叠超过较矮一半的算同一行，行内从左到右', () => {
    // 右边的格子高一点点、顶高一点点，仍在左边那一行
    const objects = [field('right', 200, 8, { height: 14 }), field('left', 0, 10)];
    expect(ids(objects)).toEqual(['left', 'right']);
    // 只重叠一半（5 不大于 5）：分两行，上面的在前
    const half = [field('low', 0, 15), field('high', 200, 10)];
    expect(ids(half)).toEqual(['high', 'low']);
  });

  it('跨两行的高格子和两行小格子排在一行里，先左后右', () => {
    const objects = [
      field('lower', 100, 40),
      field('tall', 0, 10, { height: 50 }),
      field('upper', 100, 12),
    ];
    expect(ids(objects)).toEqual(['tall', 'upper', 'lower']);
  });

  it('编过号的按编号排在前面，没编号的接在后面按位置', () => {
    const objects = [
      field('top', 0, 0),
      field('two', 0, 500, { tab: 2 }),
      field('one', 0, 700, { tab: 1 }),
      field('bottom', 0, 900),
    ];
    expect(ids(objects)).toEqual(['one', 'two', 'top', 'bottom']);
  });

  it('编号重复的按位置分先后', () => {
    const objects = [field('lower', 0, 50, { tab: 1 }), field('upper', 0, 10, { tab: 1 })];
    expect(ids(objects)).toEqual(['upper', 'lower']);
  });

  it('不是字段的不排', () => {
    const objects = [field('a', 0, 10), field('n', 0, 0, { kind: 'serial' })];
    expect(ids(objects)).toEqual(['a']);
  });

  it('依次点的换到前面，没点的按原来的先后接在后面', () => {
    expect(renumbered(['a', 'b', 'c', 'd'], ['c', 'a'])).toEqual(['c', 'a', 'b', 'd']);
    expect(renumbered(['a', 'b'], [])).toEqual(['a', 'b']);
    // 点过的那个删掉了：不算
    expect(renumbered(['a', 'b'], ['x', 'b'])).toEqual(['b', 'a']);
  });
});
