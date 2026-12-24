import { describe, expect, it } from 'vitest';
import { menuPosition } from './menuPosition';

const view = { width: 1000, height: 800 };
const menu = { width: 200, height: 300 };

describe('右键菜单的位置', () => {
  it('放得下：左上角在指针上', () => {
    expect(menuPosition({ x: 100, y: 100 }, menu, view)).toEqual({ x: 100, y: 100 });
    expect(menuPosition({ x: 800, y: 500 }, menu, view)).toEqual({ x: 800, y: 500 });
  });

  it('下面放不下：整个放到指针上面；右边放不下：放到指针左边', () => {
    expect(menuPosition({ x: 100, y: 700 }, menu, view)).toEqual({ x: 100, y: 400 });
    expect(menuPosition({ x: 900, y: 100 }, menu, view)).toEqual({ x: 700, y: 100 });
    expect(menuPosition({ x: 900, y: 700 }, menu, view)).toEqual({ x: 700, y: 400 });
  });

  it('上下都放不下：贴着底边，往旁边让开，指针不压在菜单上', () => {
    const tall = { width: 200, height: 600 };
    expect(menuPosition({ x: 100, y: 400 }, tall, view)).toEqual({ x: 102, y: 200 });
    expect(menuPosition({ x: 900, y: 400 }, tall, view)).toEqual({ x: 698, y: 200 });
  });

  it('比窗口还大：从左上角开始', () => {
    expect(menuPosition({ x: 50, y: 60 }, { width: 1200, height: 900 }, view)).toEqual({
      x: 0,
      y: 0,
    });
  });
});
