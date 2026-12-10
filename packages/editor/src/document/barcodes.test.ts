import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import {
  ZINT_BARCODES,
  checkGtin,
  gs1CheckDigit,
  isCode39,
  isGs1,
  parseDpi,
  printerModule,
} from './barcodes';
import {
  COMPONENT_DEFAULTS,
  checkComponent,
  componentAdvice,
  mockComponentObject,
} from './components';

describe('交给 Zint 的条码', () => {
  it('GS1 模 10 校验位，EAN-13、UPC-A、ITF-14 可以少写校验位', () => {
    expect(gs1CheckDigit('590123412345')).toBe(7);
    expect(gs1CheckDigit('03600029145')).toBe(2);
    expect(gs1CheckDigit('1540014128876')).toBe(3);
    expect(checkGtin('590123412345', 13)).toBeNull();
    expect(checkGtin('5901234123457', 13)).toBeNull();
    expect(checkGtin('5901234123450', 13)).toEqual({
      kind: 'checkDigit',
      expected: 7,
      corrected: '5901234123457',
    });
    for (const bad of ['59012341234', '59012341234570', '5901234 23457', '', '590123412345A']) {
      expect(checkGtin(bad, 13), bad).toEqual({ kind: 'format' });
    }
  });

  it('Code 39 的字符集和 GS1 数据的写法，和引擎一样', () => {
    expect(isCode39('MAG-0001 $/+%.')).toBe(true);
    for (const bad of ['mag', 'A*B', '']) expect(isCode39(bad), bad).toBe(false);
    expect(isGs1('(00)123456789012345675')).toBe(true);
    expect(isGs1('(01)09501101530003(17)261231(10)AB-12')).toBe(true);
    for (const bad of [
      '00123',
      '(0)1',
      '(00012)1',
      '(0A)1',
      '(00)',
      '(00)12(',
      '(00)1)2',
      '(00)提单',
    ]) {
      expect(isGs1(bad), bad).toBe(false);
    }
  });

  it('模块尺寸按打印机分辨率取整到整数个点，至少 1 个点', () => {
    expect(printerModule(mmToPt(0.33), 203)).toBeCloseTo((3 * 72) / 203, 9);
    expect(printerModule(mmToPt(0.01), 300)).toBeCloseTo(72 / 300, 9);
    expect(printerModule(mmToPt(0.33), null)).toBe(mmToPt(0.33));
    expect(parseDpi('600')).toBe(600);
    expect(parseDpi('none')).toBeNull();
  });

  it('默认参数都能生成；模拟文档里按取整后的模块尺寸占位', () => {
    for (const kind of ZINT_BARCODES) {
      const values = COMPONENT_DEFAULTS[kind];
      expect(checkComponent(kind, values), kind).toBeNull();
      const object = mockComponentObject('z', kind, values, { x: 0, y: 0 });
      expect(object.bbox.width, kind).toBeGreaterThan(0);
      expect(object.bbox.height, kind).toBeGreaterThan(0);
    }
    const ean = mockComponentObject('e', 'ean13', COMPONENT_DEFAULTS.ean13, { x: 0, y: 0 });
    expect(ean.bbox.width).toBeCloseTo((113 * 3 * 72) / 203, 6);
    expect(componentAdvice('ean13', COMPONENT_DEFAULTS.ean13)).toEqual([
      {
        key: 'extra.moduleWidth',
        level: 'note',
        message: '按 203 dpi 的打印机取整，模块宽度实际是 0.3754 mm（3 个点）',
      },
    ]);
  });
});
