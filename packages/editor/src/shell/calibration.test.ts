import { describe, expect, it } from 'vitest';
import type { PrinterCapabilities } from '@magpdf/protocol';
import { mmToPt } from '../geometry';
import {
  calibrationSettings,
  correctedOffset,
  measuredOf,
  paperFitsCalibration,
} from './calibration';
import { defaultFields } from './printSettings';
import type { PrintFields } from './printSettings';

describe('打印校准页：量到的数', () => {
  it('按 0.1 mm 收，可以带小数、带 + 和前后空格', () => {
    expect(measuredOf('20')).toBe(20);
    expect(measuredOf('18.3')).toBe(18.3);
    expect(measuredOf('18.34')).toBe(18.3);
    expect(measuredOf('18.35001')).toBe(18.4);
    expect(measuredOf('.5')).toBe(0.5);
    expect(measuredOf('21.')).toBe(21);
    expect(measuredOf(' +19 ')).toBe(19);
    expect(measuredOf('0')).toBe(0);
  });

  it('空的是还没量到；负数、写错的数不算', () => {
    for (const text of ['', '  ', '-1', '-0.1', 'abc', '1,5', '1e2', '18mm', '.', 'Infinity']) {
      expect(measuredOf(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe('打印校准页：新的偏移 = 现在的偏移 + (20 − 量到的)', () => {
  it('量到 20 就是对的，偏移不变', () => {
    expect(correctedOffset([0, 0], [20, 20])).toEqual([0, 0]);
    expect(correctedOffset([1.5, -2], [20, 20])).toEqual([1.5, -2]);
  });

  it('打偏左、偏上（量到的比 20 小）：偏移往右、往下加', () => {
    expect(correctedOffset([0, 0], [18, 17])).toEqual([2, 3]);
  });

  it('打偏右、偏下（量到的比 20 大）：偏移往左、往上减', () => {
    expect(correctedOffset([0, 0], [23, 21.5])).toEqual([-3, -1.5]);
  });

  it('两个方向分开算，在现在的偏移上接着改', () => {
    expect(correctedOffset([1.5, -2], [18, 22])).toEqual([3.5, -4]);
    expect(correctedOffset([-4, 3], [23, 17])).toEqual([-7, 6]);
  });

  it('小数不带出一长串尾巴，减到 0 不是 -0', () => {
    expect(correctedOffset([1.5, 0], [18.3, 20])).toEqual([3.2, 0]);
    expect(correctedOffset([0.1, 0], [19.8, 20])).toEqual([0.3, 0]);
    expect(correctedOffset([1.25, 0], [18.3, 20])).toEqual([2.95, 0]);
    expect(Object.is(correctedOffset([0.1, -0.1], [20.1, 19.9])?.[0], -0)).toBe(false);
    expect(correctedOffset([0.1, -0.1], [20.1, 19.9])).toEqual([0, 0]);
  });

  it('算出来超出 ±100 mm 的没有结果（两个方向、两个轴）；正好 ±100 可以', () => {
    expect(correctedOffset([90, 0], [9.9, 20])).toBeNull();
    expect(correctedOffset([0, 0], [20, 121])).toBeNull();
    expect(correctedOffset([0, -100], [20, 20.1])).toBeNull();
    expect(correctedOffset([0, 0], [120.1, 20])).toBeNull();
    expect(correctedOffset([80, -80], [0, 40])).toEqual([100, -100]);
  });
});

describe('打印校准页：纸张大小', () => {
  it('宽和高都要有 60 mm，留 0.5 mm 余量（59.5 mm 起能打）', () => {
    expect(paperFitsCalibration(mmToPt(60), mmToPt(60))).toBe(true);
    expect(paperFitsCalibration(mmToPt(59.5), mmToPt(297))).toBe(true);
    // 203 dpi 下 60 mm 取整成 479 个像素
    expect(paperFitsCalibration((479 / 203) * 72, mmToPt(100))).toBe(true);
    expect(paperFitsCalibration(mmToPt(59.4), mmToPt(297))).toBe(false);
    expect(paperFitsCalibration(mmToPt(210), mmToPt(59.4))).toBe(false);
    expect(paperFitsCalibration(mmToPt(100), mmToPt(40))).toBe(false);
  });
});

describe('打印校准页：交给宿主的设置', () => {
  const caps: PrinterCapabilities = {
    papers: [],
    paperId: 9,
    dpi: [600, 600],
    duplex: true,
    color: true,
    collate: true,
    maxCopies: 999,
    label: false,
    devmode: 'ZGV2bW9kZQ==',
    remembered: { offsetMm: null, paper: null },
  };
  const fields: PrintFields = {
    ...defaultFields('custom'),
    paperId: 9,
    rangeText: '写错了',
    copies: '0',
    collate: true,
    scale: 'custom',
    percent: '',
    duplex: 'long',
    color: 'gray',
    annotations: 'docAndAnnots',
    label: true,
    asImage: true,
    offsetX: '写错了',
  };

  it('打印机、驱动设置、纸张、颜色、标签模式、偏移照旧，别的写成固定的（那几项填错了也不要紧）', () => {
    expect(calibrationSettings('Office', caps, fields, [1.5, -2])).toEqual({
      printer: 'Office',
      devmode: 'ZGV2bW9kZQ==',
      paperId: 9,
      copies: 1,
      collate: false,
      scale: { mode: 'actual' },
      duplex: 'none',
      color: 'gray',
      annotations: 'docOnly',
      offsetMm: [1.5, -2],
      asImage: false,
      label: true,
    });
  });

  it('黑白打印机写灰度', () => {
    const mono = { ...caps, color: false };
    expect(calibrationSettings('Label', mono, { ...fields, color: 'color' }, [0, 0]).color).toBe(
      'gray',
    );
  });
});
