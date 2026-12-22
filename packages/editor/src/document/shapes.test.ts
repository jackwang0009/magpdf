import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import {
  cornerRadius,
  dashPattern,
  DEFAULT_SHAPE_SETTINGS,
  DEFAULT_SHAPE_SIZE,
  defaultShapeGeometry,
  dragGeometry,
  mergeShapeSettings,
  nextShape,
  shapeColor,
  shapeColorPatch,
  shapePaint,
  shapeRequest,
  tooSmallShape,
} from './shapes';
import type { ShapeSettings } from './shapes';

const page = { x: 0, y: 0, width: 200, height: 100 };
const free = { shift: false, alt: false };

describe('形状的几何', () => {
  it('不按修饰键：两个对角是按下的地方和指针，出了页面贴着页边', () => {
    expect(dragGeometry('rect', { x: 20, y: 20 }, { x: 80, y: 50 }, free, page)).toEqual({
      from: { x: 20, y: 20 },
      to: { x: 80, y: 50 },
    });
    expect(dragGeometry('ellipse', { x: 20, y: 20 }, { x: -50, y: 500 }, free, page)).toEqual({
      from: { x: 20, y: 20 },
      to: { x: 0, y: 100 },
    });
  });

  it('Shift：正方形、圆按长的一边，往哪个方向拖就往哪边长；页面放不下时两边一起收短', () => {
    const shift = { shift: true, alt: false };
    expect(dragGeometry('rect', { x: 100, y: 50 }, { x: 80, y: 40 }, shift, page).to).toEqual({
      x: 80,
      y: 30,
    });
    // 往右下拖得很远：高只剩 50，宽也跟着收成 50
    expect(dragGeometry('ellipse', { x: 100, y: 50 }, { x: 190, y: 60 }, shift, page).to).toEqual({
      x: 150,
      y: 100,
    });
  });

  it('Alt：按下的地方是中心，两头都在页里；和 Shift 一起按也行', () => {
    const alt = { shift: false, alt: true };
    expect(dragGeometry('rect', { x: 100, y: 50 }, { x: 130, y: 60 }, alt, page)).toEqual({
      from: { x: 70, y: 40 },
      to: { x: 130, y: 60 },
    });
    // 左右各只能伸 30，上下各只能伸 50
    expect(dragGeometry('rect', { x: 30, y: 50 }, { x: 150, y: 80 }, alt, page)).toEqual({
      from: { x: 0, y: 20 },
      to: { x: 60, y: 80 },
    });
    expect(
      dragGeometry('rect', { x: 100, y: 50 }, { x: 110, y: 90 }, { shift: true, alt: true }, page),
    ).toEqual({ from: { x: 60, y: 10 }, to: { x: 140, y: 90 } });
  });

  it('直线按 Shift 吸到水平、竖直、45°，长度取指针在这个方向上的投影；出页面时沿着线收短', () => {
    const shift = { shift: true, alt: false };
    const start = { x: 50, y: 50 };
    expect(dragGeometry('line', start, { x: 90, y: 55 }, shift, page).to).toEqual({ x: 90, y: 50 });
    expect(dragGeometry('line', start, { x: 47, y: 20 }, shift, page).to).toEqual({ x: 50, y: 20 });
    const diagonal = dragGeometry('line', start, { x: 80, y: 84 }, shift, page).to;
    expect(diagonal.x).toBeCloseTo(82, 6);
    expect(diagonal.y).toBeCloseTo(82, 6);
    // 45° 往右下拖得很远：下边只剩 50，右边跟着停在 100
    const clipped = dragGeometry('line', start, { x: 400, y: 390 }, shift, page).to;
    expect(clipped.x).toBeCloseTo(100, 6);
    expect(clipped.y).toBeCloseTo(100, 6);
    // 不按 Shift 时指到哪画到哪
    expect(dragGeometry('line', start, { x: 90, y: 55 }, free, page).to).toEqual({ x: 90, y: 55 });
  });

  it('太小：直线看长度，别的看宽和高，都是不到 3 屏幕像素', () => {
    expect(tooSmallShape('line', { x: 0, y: 0 }, { x: 2.9, y: 0 })).toBe(true);
    expect(tooSmallShape('line', { x: 0, y: 0 }, { x: 3, y: 0 })).toBe(false);
    expect(tooSmallShape('rect', { x: 0, y: 0 }, { x: 50, y: 2 })).toBe(true);
    expect(tooSmallShape('ellipse', { x: 0, y: 0 }, { x: 3, y: -3 })).toBe(false);
  });

  it('默认尺寸：矩形 30×20 mm、直线 30 mm，左上角在放下的地方，放不下时往里挪', () => {
    expect(DEFAULT_SHAPE_SIZE).toEqual({ width: mmToPt(30), height: mmToPt(20) });
    const size = { width: 595, height: 842 };
    expect(defaultShapeGeometry('rect', { x: 10, y: 20 }, size)).toEqual({
      from: { x: 10, y: 20 },
      to: { x: 10 + mmToPt(30), y: 20 + mmToPt(20) },
    });
    const flat = defaultShapeGeometry('line', { x: 590, y: 840 }, size);
    expect(flat.from).toEqual({ x: 595 - mmToPt(30), y: 840 });
    expect(flat.to.x).toBeCloseTo(595, 9);
    expect(flat.to.y).toBe(840);
    // 页面比默认尺寸还小
    expect(defaultShapeGeometry('rect', { x: 5, y: 5 }, { width: 40, height: 30 })).toEqual({
      from: { x: 0, y: 0 },
      to: { x: 40, y: 30 },
    });
  });

  it('圆角半径最多是短边的一半', () => {
    expect(cornerRadius(8, 100, 40)).toBe(8);
    expect(cornerRadius(80, 100, 40)).toBe(20);
    expect(cornerRadius(80, -30, -40)).toBe(15);
  });
});

describe('形状的样子', () => {
  const settings = (patch: Partial<ShapeSettings>): ShapeSettings => ({
    ...DEFAULT_SHAPE_SETTINGS,
    ...patch,
  });

  it('默认：矩形、不填充、黑色描边 1 pt 实线、圆角 3 mm', () => {
    expect(DEFAULT_SHAPE_SETTINGS).toEqual({
      shape: 'rect',
      fillColor: '#ffffff',
      fillNone: true,
      strokeColor: '#000000',
      strokeNone: false,
      lineWidth: 1,
      dash: 'solid',
      radius: mmToPt(3),
    });
  });

  it('直线只有描边；别的填充、描边至少有一样', () => {
    const filled = settings({ fillNone: false, fillColor: '#ff0000', strokeNone: true });
    expect(shapePaint(filled)).toEqual({ fill: '#ff0000', stroke: null });
    expect(shapePaint({ ...filled, shape: 'line' })).toEqual({ fill: null, stroke: '#000000' });
    // 两样都选了“无”（直线上去掉过填充再换成矩形之类）时照描边画
    expect(shapePaint(settings({ fillNone: true, strokeNone: true }))).toEqual({
      fill: null,
      stroke: '#000000',
    });
  });

  it('发给修改入口的内容：圆角半径只给圆角矩形', () => {
    const from = { x: 1, y: 2 };
    const to = { x: 30, y: 40 };
    expect(shapeRequest(settings({ shape: 'ellipse', lineWidth: 2 }), from, to)).toEqual({
      shape: 'ellipse',
      from,
      to,
      fill: null,
      stroke: '#000000',
      lineWidth: 2,
      dash: 'solid',
    });
    expect(shapeRequest(settings({ shape: 'roundRect', radius: 6 }), from, to).radius).toBe(6);
  });

  it('虚线是线宽的 4 倍实 2 倍空，点线是线宽 2 倍一个的圆点', () => {
    expect(dashPattern('solid', 3)).toEqual([]);
    expect(dashPattern('dashed', 3)).toEqual([12, 6]);
    expect(dashPattern('dotted', 3)).toEqual([0, 6]);
  });

  it('改设置：写错的项不收，什么也没变时返回原来的那一份', () => {
    const base = DEFAULT_SHAPE_SETTINGS;
    expect(mergeShapeSettings(base, {})).toBe(base);
    expect(mergeShapeSettings(base, { shape: 'rect', lineWidth: 1 })).toBe(base);
    const bad = {
      shape: 'star',
      fillColor: 'red',
      fillNone: 'yes',
      lineWidth: 80,
      dash: 'custom',
      radius: -1,
    };
    expect(mergeShapeSettings(base, bad)).toBe(base);
    expect(
      mergeShapeSettings(base, {
        shape: 'line',
        strokeColor: '1A6FD0',
        lineWidth: 0.1,
        dash: 'dotted',
        radius: 0,
      }),
    ).toEqual({
      ...base,
      shape: 'line',
      strokeColor: '#1a6fd0',
      lineWidth: 0.1,
      dash: 'dotted',
      radius: 0,
    });
  });

  it('Shift+U 按矩形、圆角矩形、椭圆、直线的先后换', () => {
    expect(nextShape('rect')).toBe('roundRect');
    expect(nextShape('roundRect')).toBe('ellipse');
    expect(nextShape('ellipse')).toBe('line');
    expect(nextShape('line')).toBe('rect');
  });

  const cyan = { color: { space: 'cmyk' as const, components: [1, 0, 0, 0] } };
  const spot = {
    color: { space: 'named' as const, components: [1], id: 2 },
    named: { kind: 'separation' as const, colorants: ['Orange'] },
    documentId: 'doc',
  };

  it('原色跟着颜色走：只给了 #rrggbb 的清掉，给了原色的记下，写错的原色不收', () => {
    const cmyk = mergeShapeSettings(DEFAULT_SHAPE_SETTINGS, {
      fillColor: '#00ffff',
      fillNone: false,
      fillOriginal: cyan,
    });
    expect(cmyk.fillOriginal).toEqual(cyan);
    // 和原来一样时还是原来的那一份
    expect(mergeShapeSettings(cmyk, { fillColor: '#00ffff', fillOriginal: cyan })).toBe(cmyk);
    // 选项栏里只给 #rrggbb：原色清掉
    const rgb = mergeShapeSettings(cmyk, { fillColor: '#00ffff' });
    expect(rgb).not.toBe(cmyk);
    expect('fillOriginal' in rgb).toBe(false);
    // 去掉填充不动原色，取消“无”时换回来的还是原来的颜色
    expect(mergeShapeSettings(cmyk, { fillNone: true }).fillOriginal).toEqual(cyan);
    // 描边的互不相干
    expect(mergeShapeSettings(cmyk, { strokeColor: '#ff0000' }).fillOriginal).toEqual(cyan);
    expect(
      'fillOriginal' in
        mergeShapeSettings(cmyk, {
          fillColor: '#00ffff',
          fillOriginal: { color: { space: 'cmyk', components: [1, 0] } },
        }),
    ).toBe(false);
  });

  it('发给修改入口的内容带上原色；不画的那一样不带', () => {
    const settings = mergeShapeSettings(DEFAULT_SHAPE_SETTINGS, {
      fillColor: '#00ffff',
      fillNone: false,
      fillOriginal: cyan,
      strokeColor: '#ff6600',
      strokeOriginal: spot,
    });
    const from = { x: 0, y: 0 };
    const to = { x: 10, y: 10 };
    expect(shapeRequest(settings, from, to)).toMatchObject({
      fill: '#00ffff',
      fillOriginal: cyan,
      stroke: '#ff6600',
      strokeOriginal: spot,
    });
    const line = shapeRequest({ ...settings, shape: 'line' }, from, to);
    expect(line.fill).toBeNull();
    expect('fillOriginal' in line).toBe(false);
    expect(line.strokeOriginal).toEqual(spot);
  });

  it('形状工具的颜色：读出来、换掉；换颜色时“无”取消', () => {
    const color = { hex: '#ff6600', original: spot };
    const next = mergeShapeSettings(DEFAULT_SHAPE_SETTINGS, shapeColorPatch('fill', color));
    expect(next.fillNone).toBe(false);
    expect(shapeColor(next, 'fill')).toEqual(color);
    expect(shapeColor(next, 'stroke')).toEqual({ hex: '#000000' });
    const back = mergeShapeSettings(next, shapeColorPatch('fill', { hex: '#123456' }));
    expect(shapeColor(back, 'fill')).toEqual({ hex: '#123456' });
  });
});
