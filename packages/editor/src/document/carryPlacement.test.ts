import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { imagePlaceholderBox, placeCarried, placedImageSize } from './carryPlacement';
import type { CarryPlacementInput } from './carryPlacement';
import type { ImageHeader } from './imageSize';

const page = { x: 0, y: 900, width: 600, height: 800 };
const box = { left: -2, top: -3, width: 50, height: 20 };

function place(input: Partial<CarryPlacementInput>) {
  return placeCarried({
    point: { x: 100, y: 1000 },
    box,
    anchor: 'center',
    page,
    snap: null,
    keepInPage: true,
    ...input,
  });
}

describe('拿着的东西放在哪', () => {
  it('拖着放：框的正中在鼠标上，放下的点是框左上角减去偏移', () => {
    expect(place({})).toEqual({
      rect: { x: 75, y: 990, width: 50, height: 20 },
      at: { x: 77, y: 993 },
    });
  });

  it('点了再点页面：放下的点在鼠标上，框按偏移摆', () => {
    expect(place({ anchor: 'at', keepInPage: false })).toEqual({
      rect: { x: 98, y: 997, width: 50, height: 20 },
      at: { x: 100, y: 1000 },
    });
  });

  it('靠着页边：整个框推进页里；点了再点页面时不推', () => {
    expect(place({ point: { x: 5, y: 902 } }).rect).toEqual({
      x: 0,
      y: 900,
      width: 50,
      height: 20,
    });
    expect(place({ point: { x: 598, y: 1698 } }).rect).toEqual({
      x: 550,
      y: 1680,
      width: 50,
      height: 20,
    });
    const free = place({ point: { x: 5, y: 902 }, anchor: 'at', keepInPage: false });
    expect(free.rect).toEqual({ x: 3, y: 899, width: 50, height: 20 });
  });

  it('哪个方向上比页面大，那个方向照原样', () => {
    const wide = { left: 0, top: 0, width: 700, height: 20 };
    expect(place({ box: wide, point: { x: 100, y: 902 } }).rect).toEqual({
      x: -250,
      y: 900,
      width: 700,
      height: 20,
    });
  });

  it('吸附：知道大小时整个框吸，吸完再收进页里', () => {
    const snap = { rect: () => ({ x: -80, y: 4 }), point: () => ({ x: 0, y: 0 }) };
    expect(place({ snap }).rect).toEqual({ x: 0, y: 994, width: 50, height: 20 });
  });

  it('还不知道大小：只吸鼠标那一点', () => {
    const snap = { rect: () => ({ x: 0, y: 0 }), point: () => ({ x: 120, y: 960 }) };
    expect(place({ box: null, snap })).toEqual({
      at: { x: 120, y: 960 },
      rect: { x: 120, y: 960, width: 0, height: 0 },
    });
  });
});

describe('图片类放下来多大', () => {
  const size = { width: 600, height: 800 };
  const header = (
    width: number,
    height: number,
    extra: Partial<ImageHeader> = {},
  ): ImageHeader => ({
    format: 'png',
    width,
    height,
    dpi: null,
    orientation: 1,
    ...extra,
  });

  it('还没选图时的虚线框：图片 40×30、印章 40×40、签名 30×15 mm；小页面放不下时等比缩小', () => {
    expect(imagePlaceholderBox('image', size)).toMatchObject({
      width: mmToPt(40),
      height: mmToPt(30),
    });
    expect(imagePlaceholderBox('seal', size)).toMatchObject({
      width: mmToPt(40),
      height: mmToPt(40),
    });
    expect(imagePlaceholderBox('signature', size)).toMatchObject({
      width: mmToPt(30),
      height: mmToPt(15),
    });
    const small = imagePlaceholderBox('image', { width: 100, height: 50 });
    expect(small.height).toBeCloseTo(50, 9);
    expect(small.width).toBeCloseTo((50 * 4) / 3, 9);
  });

  it('图片按文件里的分辨率，没写的按 150 dpi', () => {
    expect(placedImageSize(header(300, 150), 'image', size)).toEqual({ width: 144, height: 72 });
    const dpi = { x: 300, y: 300 };
    expect(placedImageSize(header(300, 150, { dpi }), 'image', size)).toEqual({
      width: 72,
      height: 36,
    });
  });

  it('印章宽 40 mm、签名宽 30 mm，高按像素比例，不看分辨率', () => {
    const dpi = { x: 600, y: 600 };
    const seal = placedImageSize(header(600, 600, { dpi }), 'seal', size);
    expect(seal.width).toBeCloseTo(mmToPt(40), 9);
    expect(seal.height).toBeCloseTo(mmToPt(40), 9);
    const signature = placedImageSize(header(600, 200), 'signature', size);
    expect(signature.width).toBeCloseTo(mmToPt(30), 9);
    expect(signature.height).toBeCloseTo(mmToPt(10), 9);
  });

  it('手机竖拍的照片按方向转正；比页面大时等比缩进页面', () => {
    expect(placedImageSize(header(300, 150, { orientation: 6 }), 'image', size)).toEqual({
      width: 72,
      height: 144,
    });
    const big = placedImageSize(header(3000, 1500), 'image', size);
    expect(big.width).toBeCloseTo(600, 9);
    expect(big.height).toBeCloseTo(300, 9);
  });
});
