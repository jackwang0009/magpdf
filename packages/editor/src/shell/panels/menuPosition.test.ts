import { describe, expect, it } from 'vitest';
import { menuPosition, submenuPosition } from './menuPosition';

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

describe('子菜单的位置', () => {
  const item = (left: number, top: number) => ({
    left,
    right: left + 220,
    top,
    bottom: top + 24,
  });
  const sub = { width: 200, height: 150 };

  it('放得下：贴着父菜单右边，第一项和父项对齐', () => {
    expect(submenuPosition(item(100, 100), sub, view)).toEqual({ x: 320, y: 95 });
  });

  it('右边放不下翻到左边；下面放不下往上挪到下端和父项对齐', () => {
    expect(submenuPosition(item(700, 100), sub, view)).toEqual({ x: 500, y: 95 });
    expect(submenuPosition(item(100, 700), sub, view)).toEqual({ x: 320, y: 579 });
    expect(submenuPosition(item(700, 776), sub, view)).toEqual({ x: 500, y: 650 });
    // 父项在窗口上边：往上挪不出窗口
    expect(submenuPosition(item(100, 0), sub, view)).toEqual({ x: 320, y: 0 });
  });

  it('比窗口还大：从左上角开始', () => {
    expect(submenuPosition(item(100, 100), { width: 900, height: 900 }, view)).toEqual({
      x: 0,
      y: 0,
    });
  });
});
