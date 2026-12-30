import { describe, expect, it } from 'vitest';
import { barcodeBox, clippedPath, overlap, previewClipPath, sheetSize } from './previewGeometry';

/** A4 纸（pt），可打印区域四边各缩进 10。 */
const PAPER: [number, number] = [595, 842];
const PRINTABLE: [number, number, number, number] = [10, 10, 585, 832];

describe('矩形重叠', () => {
  it('有重叠：给出重叠的部分', () => {
    expect(overlap([0, 0, 10, 10], [5, 5, 20, 20])).toEqual([5, 5, 10, 10]);
    expect(overlap([0, 0, 100, 100], [10, 20, 30, 40])).toEqual([10, 20, 30, 40]);
  });

  it('没有重叠、只挨着边：没有', () => {
    expect(overlap([0, 0, 10, 10], [20, 20, 30, 30])).toBeNull();
    expect(overlap([0, 0, 10, 10], [10, 0, 20, 10])).toBeNull();
  });
});

describe('超出可打印区域的部分', () => {
  it('没有被裁掉：没有路径', () => {
    expect(
      clippedPath({
        paper: PAPER,
        printable: PRINTABLE,
        placement: [20, 20, 500, 700],
        clipped: false,
      }),
    ).toBeNull();
  });

  it('页面铺满整张纸：外框是整张纸，里面挖掉可打印区域', () => {
    expect(
      clippedPath({
        paper: PAPER,
        printable: PRINTABLE,
        placement: [0, 0, 595, 842],
        clipped: true,
      }),
    ).toBe('M0 0H595V842H0ZM10 10H585V832H10Z');
  });

  it('页面比纸大：只算落在纸上的部分', () => {
    expect(
      clippedPath({
        paper: PAPER,
        printable: PRINTABLE,
        placement: [-50, -50, 700, 900],
        clipped: true,
      }),
    ).toBe('M0 0H595V842H0ZM10 10H585V832H10Z');
  });

  it('整张纸都能打、页面比纸大：被裁掉的全在纸外，纸上没有可标的', () => {
    expect(
      clippedPath({
        paper: PAPER,
        printable: [0, 0, 595, 842],
        placement: [-900, -1200, 1500, 2100],
        clipped: true,
      }),
    ).toBeNull();
  });

  it('页面只有一部分在可打印区域里：外框是页面在纸上的部分，挖掉重叠的部分', () => {
    expect(
      clippedPath({
        paper: PAPER,
        printable: PRINTABLE,
        placement: [300, 300, 700, 900],
        clipped: true,
      }),
    ).toBe('M300 300H595V842H300ZM300 300H585V832H300Z');
  });

  it('页面整个在可打印区域外面：整块都标出来，不挖', () => {
    expect(
      clippedPath({
        paper: PAPER,
        printable: [200, 200, 400, 400],
        placement: [0, 0, 100, 100],
        clipped: true,
      }),
    ).toBe('M0 0H100V100H0Z');
  });

  it('页面整个在纸外面：没有路径', () => {
    expect(
      clippedPath({
        paper: PAPER,
        printable: PRINTABLE,
        placement: [700, 0, 900, 100],
        clipped: true,
      }),
    ).toBeNull();
  });
});

describe('每张纸打多页时的斜线', () => {
  const page = (placement: [number, number, number, number], clipped: boolean) => ({
    placement,
    rotated: false,
    scale: 0.5,
    clipped,
  });

  it('逐页算：只标被切到的页，几条拼在一起', () => {
    const preview = {
      paper: PAPER,
      printable: PRINTABLE,
      placement: [0, 0, 100, 100] as [number, number, number, number],
      clipped: true,
      pages: [
        page([0, 0, 100, 100], true),
        page([200, 20, 300, 100], false),
        page([500, 700, 595, 842], true),
      ],
    };
    expect(previewClipPath(preview)).toBe(
      'M0 0H100V100H0ZM10 10H100V100H10Z' + 'M500 700H595V842H500ZM500 700H585V832H500Z',
    );
  });

  it('被切的全在纸外面、没有页被切：没有路径', () => {
    const preview = {
      paper: PAPER,
      printable: [0, 0, 595, 842] as [number, number, number, number],
      placement: [20, 20, 100, 100] as [number, number, number, number],
      clipped: true,
      pages: [page([700, 0, 900, 100], true), page([20, 20, 100, 100], false)],
    };
    expect(previewClipPath(preview)).toBeNull();
  });

  it('没有 pages（一页一张）：和 clippedPath 一样', () => {
    const preview = {
      paper: PAPER,
      printable: PRINTABLE,
      placement: [0, 0, 595, 842] as [number, number, number, number],
      clipped: true,
    };
    expect(previewClipPath(preview)).toBe(clippedPath(preview));
    expect(previewClipPath(preview)).not.toBeNull();
  });
});

describe('条码在预览上的框', () => {
  it('条码的矩形（纸张坐标，pt）就是预览上 SVG 层的坐标，不用换算', () => {
    expect(barcodeBox([100, 200, 300, 260], PAPER)).toEqual([100, 200, 300, 260]);
  });

  it('向四周放宽 pad，框线不压在条上', () => {
    expect(barcodeBox([100, 200, 300, 260], PAPER, 3)).toEqual([97, 197, 303, 263]);
  });

  it('放宽之后伸出纸外的部分裁掉', () => {
    expect(barcodeBox([1, 1, 50, 50], PAPER, 3)).toEqual([0, 0, 53, 53]);
    expect(barcodeBox([500, 800, 594, 841], PAPER, 5)).toEqual([495, 795, 595, 842]);
  });

  it('条码有一部分在纸外面（被裁掉的）：只框纸上的那一部分', () => {
    expect(barcodeBox([-20, 100, 80, 140], PAPER)).toEqual([0, 100, 80, 140]);
    expect(barcodeBox([550, 100, 650, 140], PAPER)).toEqual([550, 100, 595, 140]);
  });

  it('整个在纸外面、或者只挨着纸边：没有框', () => {
    expect(barcodeBox([600, 100, 700, 140], PAPER)).toBeNull();
    expect(barcodeBox([-50, -50, -10, -10], PAPER)).toBeNull();
    expect(barcodeBox([-50, 100, 0, 140], PAPER)).toBeNull();
  });

  it('左右、上下写反了的矩形先摆正', () => {
    expect(barcodeBox([300, 260, 100, 200], PAPER)).toEqual([100, 200, 300, 260]);
  });

  it('矩形里有不是数的：没有框，不出 NaN', () => {
    expect(barcodeBox([Number.NaN, 0, 10, 10], PAPER)).toBeNull();
    expect(barcodeBox([0, 0, Number.POSITIVE_INFINITY, 10], PAPER)).toBeNull();
  });

  it('没有宽或高的条码（量出来是一条线）加上 pad 也能画出来', () => {
    expect(barcodeBox([100, 100, 100, 100], PAPER, 2)).toEqual([98, 98, 102, 102]);
    expect(barcodeBox([100, 100, 100, 100], PAPER)).toBeNull();
  });
});

describe('预览里纸张的大小', () => {
  it('按比例放进框里：竖放的纸受高度限制，横放的受宽度限制', () => {
    expect(sheetSize([595, 842], 340, 400)).toEqual({ width: 283, height: 400 });
    expect(sheetSize([842, 595], 340, 400)).toEqual({ width: 340, height: 240 });
  });

  it('纸张的尺寸不对（0 或负数）时用整个框，不出 NaN', () => {
    expect(sheetSize([0, 0], 340, 400)).toEqual({ width: 340, height: 400 });
    expect(sheetSize([-1, 10], 340, 400)).toEqual({ width: 340, height: 400 });
  });

  it('很细长的纸也至少有几个像素', () => {
    const size = sheetSize([1, 10000], 340, 400);
    expect(size.width).toBeGreaterThanOrEqual(4);
    expect(size.height).toBe(400);
  });
});
