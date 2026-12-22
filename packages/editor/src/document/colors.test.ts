import { describe, expect, it } from 'vitest';
import type { Swatch } from '@magpdf/protocol';
import {
  channelValues,
  channelsOf,
  cmykToRgb,
  colorFromValues,
  colorKey,
  colorName,
  editableNamed,
  hexToRgb,
  isSpot,
  mergeColors,
  modeOf,
  parseOriginal,
  rgbToCmyk,
  rgbToGray,
  rgbToHex,
  sameColor,
  swatchColor,
  usableColor,
  wireColor,
} from './colors';
import type { AppColor, UsedColorInfo } from './colors';

const CMYK: Swatch = {
  color: { space: 'cmyk', components: [1, 0.6, 0, 0.1] },
  rgb: [0, 92, 169],
};
const GRAY: Swatch = { color: { space: 'gray', components: [0.6] }, rgb: [153, 153, 153] };
const SPOT: Swatch = {
  color: { space: 'named', components: [0.8], id: 3 },
  rgb: [51, 102, 204],
  named: { kind: 'separation', colorants: ['PANTONE 286 C'] },
};
const INDEXED: Swatch = {
  color: { space: 'named', components: [2], id: 4 },
  rgb: [10, 20, 30],
  named: { kind: 'indexed', colorants: [] },
};

describe('颜色的换算', () => {
  it('RGB 和十六进制互相换', () => {
    expect(rgbToHex([26, 111, 208])).toBe('#1a6fd0');
    expect(rgbToHex([-4, 300, 12.6])).toBe('#00ff0d');
    expect(hexToRgb('#1A6FD0')).toEqual([26, 111, 208]);
    expect(hexToRgb('1a6fd0')).toEqual([26, 111, 208]);
    expect(hexToRgb('蓝色')).toBeNull();
  });

  it('CMYK 和 RGB：用 k = 1 - max 起头', () => {
    expect(rgbToCmyk([255, 0, 0])).toEqual([0, 1, 1, 0]);
    expect(rgbToCmyk([0, 0, 0])).toEqual([0, 0, 0, 1]);
    expect(rgbToCmyk([255, 255, 255])).toEqual([0, 0, 0, 0]);
    // 深一点的蓝：K 取 1 - 最大分量，别的再按剩下的分
    const [c, m, y, k] = rgbToCmyk([0, 102, 204]);
    expect([c, m, y, k]).toEqual([1, 0.5, 0, 0.2].map((value) => expect.closeTo(value, 6)));
    expect(cmykToRgb([c, m, y, k])).toEqual([0, 102, 204]);
    expect(cmykToRgb([0, 0, 0, 1])).toEqual([0, 0, 0]);
  });

  it('灰度按亮度算', () => {
    expect(rgbToGray([255, 255, 255])).toBeCloseTo(1, 6);
    expect(rgbToGray([0, 0, 0])).toBe(0);
    expect(rgbToGray([255, 0, 0])).toBeCloseTo(0.299, 6);
  });
});

describe('和引擎之间的颜色', () => {
  it('RGB 没有原色；别的记下原色，named 记下来自哪份文档', () => {
    expect(
      swatchColor({ color: { space: 'rgb', components: [1, 0, 0] }, rgb: [255, 0, 0] }, 'a'),
    ).toEqual({ hex: '#ff0000' });
    expect(swatchColor(CMYK, 'a')).toEqual({
      hex: '#005ca9',
      original: { color: { space: 'cmyk', components: [1, 0.6, 0, 0.1] } },
    });
    expect(swatchColor(SPOT, 'a').original).toEqual({
      color: { space: 'named', components: [0.8], id: 3 },
      named: { kind: 'separation', colorants: ['PANTONE 286 C'] },
      documentId: 'a',
    });
  });

  it('named 的原色只在它来自的文档里能用，别处只剩看到的颜色', () => {
    const spot = swatchColor(SPOT, 'a');
    expect(usableColor(spot, 'a')).toBe(spot);
    expect(usableColor(spot, 'b')).toEqual({ hex: spot.hex });
    expect(usableColor(spot, null)).toEqual({ hex: spot.hex });
    const cmyk = swatchColor(CMYK, 'a');
    expect(usableColor(cmyk, 'b')).toBe(cmyk);
  });

  it('发给引擎：有原色发原色，没有发 RGB 的 0–1；只带协议里的字段', () => {
    expect(wireColor(swatchColor(SPOT, 'a'), 'a')).toEqual({
      space: 'named',
      components: [0.8],
      id: 3,
    });
    const elsewhere = wireColor(swatchColor(SPOT, 'a'), 'b');
    expect(elsewhere).toEqual({ space: 'rgb', components: [0.2, 0.4, 0.8] });
    expect(wireColor({ hex: '#ff0000' }, 'a')).toEqual({ space: 'rgb', components: [1, 0, 0] });
    expect(wireColor({ hex: 'red' }, 'a')).toBeNull();
  });

  it('同一种颜色按原色认：分量、编号、文档一样才算', () => {
    const spot = swatchColor(SPOT, 'a');
    expect(sameColor(spot, swatchColor({ ...SPOT, rgb: [1, 2, 3] }, 'a'))).toBe(true);
    expect(sameColor(spot, swatchColor(SPOT, 'b'))).toBe(false);
    expect(sameColor(spot, { hex: spot.hex })).toBe(false);
    expect(sameColor({ hex: '#ff0000' }, { hex: '#ff0000' })).toBe(true);
    expect(colorKey(swatchColor(CMYK, 'a'))).toBe(colorKey(swatchColor(CMYK, 'b')));
  });
});

describe('来路不明的原色', () => {
  it('写得对的认', () => {
    expect(parseOriginal({ color: { space: 'cmyk', components: [0, 0, 0, 1] } })).toEqual({
      color: { space: 'cmyk', components: [0, 0, 0, 1] },
    });
    expect(parseOriginal({ color: { space: 'gray', components: [0.5] } })).toEqual({
      color: { space: 'gray', components: [0.5] },
    });
    expect(parseOriginal(swatchColor(SPOT, 'a').original)).toEqual(swatchColor(SPOT, 'a').original);
  });

  it('个数不对、超范围、RGB、named 没有编号或文档的都不认', () => {
    for (const value of [
      null,
      'cmyk',
      {},
      { color: { space: 'rgb', components: [0, 0, 0] } },
      { color: { space: 'cmyk', components: [0, 0, 0] } },
      { color: { space: 'cmyk', components: [0, 0, 0, 2] } },
      { color: { space: 'gray', components: ['1'] } },
      { color: { space: 'gray', components: [Number.NaN] } },
      { color: { space: 'named', components: [1] }, documentId: 'a' },
      { color: { space: 'named', components: [1], id: 1 } },
    ]) {
      expect(parseOriginal(value), JSON.stringify(value)).toBeNull();
    }
  });
});

describe('颜色的名字', () => {
  it('各种写法叫什么', () => {
    expect(colorName({ hex: '#1a6fd0' })).toBe('#1A6FD0');
    expect(colorName(swatchColor(CMYK, 'a'))).toBe('CMYK 100/60/0/10');
    expect(colorName(swatchColor(GRAY, 'a'))).toBe('灰度 40%');
    expect(colorName(swatchColor(SPOT, 'a'))).toBe('专色 PANTONE 286 C（80%）');
    expect(colorName(swatchColor(INDEXED, 'a'))).toBe('索引颜色');
    expect(
      colorName(
        swatchColor(
          {
            color: { space: 'named', components: [0, 0.5, 1], id: 1 },
            rgb: [0, 127, 255],
            named: { kind: 'icc', colorants: [] },
          },
          'a',
        ),
      ),
    ).toBe('ICC RGB 0/50/100');
  });

  it('专色和 DeviceN 算专色；ICC、专色能改数值', () => {
    expect(isSpot(swatchColor(SPOT, 'a'))).toBe(true);
    expect(isSpot(swatchColor(CMYK, 'a'))).toBe(false);
    expect(editableNamed({ kind: 'separation', colorants: ['x'] })).toBe(true);
    expect(editableNamed({ kind: 'icc', colorants: [] })).toBe(true);
    for (const kind of ['lab', 'calibrated', 'indexed'] as const) {
      expect(editableNamed({ kind, colorants: [] })).toBe(false);
    }
  });
});

describe('颜色面板的几种改法', () => {
  it('缺省用原来的那一种；RGB 和换了文档的专色按 RGB', () => {
    expect(modeOf(swatchColor(CMYK, 'a'))).toBe('cmyk');
    expect(modeOf(swatchColor(GRAY, 'a'))).toBe('gray');
    expect(modeOf(swatchColor(SPOT, 'a'))).toBe('named');
    expect(modeOf({ hex: '#000000' })).toBe('rgb');
    expect(modeOf(usableColor(swatchColor(SPOT, 'a'), 'b'))).toBe('rgb');
    expect(modeOf(null)).toBe('rgb');
  });

  it('数值框的个数和名字', () => {
    expect(channelsOf('rgb', null).map((c) => [c.label, c.max])).toEqual([
      ['R', 255],
      ['G', 255],
      ['B', 255],
    ]);
    expect(channelsOf('cmyk', null)).toHaveLength(4);
    expect(channelsOf('gray', null)).toHaveLength(1);
    expect(channelsOf('named', swatchColor(SPOT, 'a'))).toEqual([
      { label: 'PANTONE 286 C', max: 100 },
    ]);
    expect(channelsOf('named', { hex: '#000000' })).toEqual([]);
  });

  it('换模式只换读法：原色按原来的读，没有的按公式换', () => {
    const cmyk = swatchColor(CMYK, 'a');
    expect(channelValues('cmyk', cmyk)).toEqual([100, 60, 0, 10]);
    expect(channelValues('rgb', cmyk)).toEqual([0, 92, 169]);
    expect(channelValues('cmyk', { hex: '#ff0000' })).toEqual([0, 100, 100, 0]);
    expect(channelValues('gray', swatchColor(GRAY, 'a'))).toEqual([40]);
    expect(channelValues('named', swatchColor(SPOT, 'a'))).toEqual([80]);
  });

  it('改数值写出新颜色，原色按改法记', () => {
    expect(colorFromValues('rgb', [26, 111, 208], null)).toEqual({ hex: '#1a6fd0' });
    expect(colorFromValues('cmyk', [100, 60, 0, 10], null)).toEqual({
      hex: '#005ce6',
      original: { color: { space: 'cmyk', components: [1, 0.6, 0, 0.1] } },
    });
    expect(colorFromValues('gray', [40], null)).toEqual({
      hex: '#999999',
      original: { color: { space: 'gray', components: [0.6] } },
    });
    const spot = swatchColor(SPOT, 'a');
    const half = colorFromValues('named', [40], spot)!;
    expect(half.original).toEqual({
      ...spot.original,
      color: { ...spot.original!.color, components: [0.4] },
    });
    // 浓度减半，看到的颜色往纸白靠一半
    expect(half.hex).toBe('#99b3e6');
    expect(colorFromValues('named', [40], { hex: '#000000' })).toBeNull();
  });
});

describe('文档里的颜色', () => {
  const used = (color: AppColor, count: number): UsedColorInfo => ({ color, count });

  it('几页上的同一种颜色合在一起，用得多的在前', () => {
    const red = { hex: '#ff0000' };
    const spot = swatchColor(SPOT, 'a');
    const merged = mergeColors(
      new Map([
        [1, [used(red, 1), used(spot, 2)]],
        [0, [used(swatchColor(CMYK, 'a'), 2), used(red, 2)]],
      ]),
    );
    expect(merged.map((entry) => [colorName(entry.color), entry.count])).toEqual([
      ['#FF0000', 3],
      ['CMYK 100/60/0/10', 2],
      ['专色 PANTONE 286 C（80%）', 2],
    ]);
  });
});
