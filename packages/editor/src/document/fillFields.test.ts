import { describe, expect, it } from 'vitest';
import { componentDefaults, mockComponentObject } from './components';
import type { ComponentValues, PlaceableComponent } from './components';
import { fillSummary, overflowingNames } from './fillFields';
import type { PageObject, PageSnapshot } from './types';

const backdrop: PageObject = {
  id: 'bg',
  type: 'image',
  name: '套打底图',
  bbox: { x: 0, y: 0, width: 600, height: 800 },
  backdrop: true,
};

function field(
  id: string,
  kind: PlaceableComponent,
  y: number,
  values: Partial<ComponentValues> = {},
  more: { name?: string; overflow?: boolean } = {},
): PageObject {
  const object = mockComponentObject(
    id,
    kind,
    { ...componentDefaults(kind), ...values },
    { x: 50, y },
  );
  return {
    ...object,
    component: {
      ...object.component!,
      ...(more.name ? { field: { name: more.name } } : {}),
      ...(more.overflow ? { box: { size: 6, overflow: true, scale: 1 } } : {}),
    },
  };
}

const page = (index: number, objects: readonly PageObject[]): PageSnapshot => ({
  index,
  width: 600,
  height: 800,
  objects,
});

describe('套打：状态栏计数、打印提醒', () => {
  it('内容是空的不算填了；勾选框、日期总算填了；序号不是字段', () => {
    const pages = [
      page(0, [
        backdrop,
        field('a', 'text', 100, { content: '收货人' }),
        field('b', 'text', 200, { content: '  ' }),
        field('c', 'checkbox', 300, { checkbox: { state: 'empty' } }),
        field('d', 'date', 400, { content: '' }),
        field('e', 'serial', 500),
      ]),
    ];
    expect(fillSummary(pages)).toEqual({ filled: 3, total: 4, overflow: 0 });
  });

  it('哪一页都没有底图时不是套打文档', () => {
    expect(fillSummary([page(0, [field('a', 'text', 100)])])).toBeNull();
  });

  it('放不下的数出来，名字按填写顺序', () => {
    const pages = [
      page(0, [
        backdrop,
        field('a', 'text', 300, { content: '甲' }, { name: '货物品名', overflow: true }),
        field('b', 'text', 100, { content: '乙' }),
        field('c', 'text', 200, { content: '丙' }, { overflow: true }),
      ]),
      page(1, [field('d', 'text', 100, { content: '丁' }, { name: '唛头', overflow: true })]),
    ];
    expect(fillSummary(pages)).toEqual({ filled: 4, total: 4, overflow: 3 });
    expect(overflowingNames(pages)).toEqual(['文本 2', '货物品名', '唛头']);
  });
});
