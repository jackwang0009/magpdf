import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { gridLines, gridSteps } from './grid';
import {
  guideCount,
  guidesOnPage,
  hitGuide,
  rekeyGuides,
  transformGuide,
  transformPageGuides,
  withGuide,
  withoutGuide,
} from './guides';
import type { Guide, GuideMap } from './guides';
import { composeMatrix, displayMatrix, invertMatrix } from './pageSpace';

const vertical: Guide = { id: 1, axis: 'x', position: 30 };
const horizontal: Guide = { id: 2, axis: 'y', position: 50 };

describe('参考线', () => {
  const page = { x: 100, y: 200, width: 300, height: 400 };

  it('离线不超过容差、在页面范围里才抓得住，几条都够得着时取最近的', () => {
    const guides = [vertical, horizontal];
    expect(hitGuide(guides, page, { x: 133, y: 300 }, 4)).toBe(vertical);
    expect(hitGuide(guides, page, { x: 140, y: 252 }, 4)).toBe(horizontal);
    expect(hitGuide(guides, page, { x: 140, y: 260 }, 4)).toBeNull();
    // 页面下面的延长线上抓不到
    expect(hitGuide(guides, page, { x: 130, y: 640 }, 4)).toBeNull();
    expect(hitGuide(guides, page, { x: 131, y: 251 }, 4)).toBe(horizontal);
  });

  it('按页记，页外的不算', () => {
    const map = withGuide(withGuide(undefined, 7, vertical), 7, { ...horizontal, position: 900 });
    expect(guidesOnPage(map, { key: 7, index: 0, width: 300, height: 400 })).toEqual([vertical]);
    expect(guidesOnPage(map, { key: 8, index: 0, width: 300, height: 400 })).toEqual([]);
    // 没有编号的页（模拟文档）按页序号
    expect(guidesOnPage(map, { index: 7, width: 300, height: 400 })).toEqual([vertical]);
    expect(guideCount(map)).toBe(2);
  });

  it('按编号换、删；删光的页从表里拿掉', () => {
    const one = withGuide(undefined, 1, vertical);
    const moved = withGuide(one, 1, { ...vertical, position: 99 });
    expect(moved.get(1)).toEqual([{ id: 1, axis: 'x', position: 99 }]);
    expect(withoutGuide(moved, 1, 1).has(1)).toBe(false);
  });

  it('页面旋转 90°：竖线变横线，跟着内容走', () => {
    const cropBox = [0, 0, 300, 400] as const;
    const before = displayMatrix({ cropBox, rotate: 0 });
    const after = displayMatrix({ cropBox, rotate: 90 });
    const change = composeMatrix(invertMatrix(before)!, after);
    // 页面坐标 (x, y) 顺时针转 90° 到 (400 − y, x)
    expect(transformGuide(vertical, change)).toEqual({ id: 1, axis: 'y', position: 30 });
    const turned = transformGuide(horizontal, change);
    expect(turned).toMatchObject({ id: 2, axis: 'x' });
    expect(turned.position).toBeCloseTo(350, 9);
    const map: GuideMap = new Map([[3, [vertical]]]);
    expect(transformPageGuides(map, 3, change).get(3)).toEqual([
      { id: 1, axis: 'y', position: 30 },
    ]);
    expect(transformPageGuides(map, 4, change)).toBe(map);
  });

  it('裁剪：位置跟着可见区域的左上角挪', () => {
    const before = displayMatrix({ cropBox: [0, 0, 300, 400], rotate: 0 });
    const after = displayMatrix({ cropBox: [10, 0, 300, 390], rotate: 0 });
    const change = composeMatrix(invertMatrix(before)!, after);
    expect(transformGuide(vertical, change).position).toBeCloseTo(20, 9);
    expect(transformGuide(horizontal, change).position).toBeCloseTo(40, 9);
  });

  it('页编号换了跟着换，没有对应的页的丢掉', () => {
    const map: GuideMap = new Map([
      [1, [vertical]],
      [2, [horizontal]],
    ]);
    expect([...rekeyGuides(map, (key) => (key === 1 ? 10 : null))]).toEqual([[10, [vertical]]]);
  });
});

describe('网格', () => {
  const settings = { spacing: 5, subdivisions: 5 };

  it('细线离得不到 6 px 时只画主线，主线也不到时全不画', () => {
    const minor = mmToPt(1);
    // 1 mm 在屏幕上 6 px 以上才画细线
    const fine = gridSteps(settings, 6 / minor)!;
    expect(fine.majorEvery).toBe(5);
    expect(fine.step).toBeCloseTo(minor, 9);
    expect(gridSteps(settings, 5.9 / minor)).toEqual({ step: mmToPt(5), majorEvery: 1 });
    expect(gridSteps(settings, 5.9 / mmToPt(5))).toBeNull();
    expect(gridSteps({ spacing: 10, subdivisions: 1 }, 1)).toEqual({
      step: mmToPt(10),
      majorEvery: 1,
    });
  });

  it('从页面左上角起，只给要画的那一段里的', () => {
    const lines = gridLines(100, { step: 10, majorEvery: 5 }, 35, 75);
    expect(lines.map((line) => line.at)).toEqual([40, 50, 60, 70]);
    expect(lines.filter((line) => line.major).map((line) => line.at)).toEqual([50]);
    // 不出页面
    expect(gridLines(45, { step: 10, majorEvery: 1 }, -5, 200).map((line) => line.at)).toEqual([
      0, 10, 20, 30, 40,
    ]);
  });
});
