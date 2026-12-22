import { CALIBRATION_CROSS_MM, CALIBRATION_MIN_PAPER_MM } from '@magpdf/protocol';
import type { PrintSettings, PrinterCapabilities } from '@magpdf/protocol';
import { ptToMm } from '../geometry';
import { MAX_OFFSET_MM } from './printSettings';
import type { PrintFields } from './printSettings';

/**
 * 打印校准页（《交互设计》6.4）里算的部分：量到的数怎么收、新的偏移、纸张够不够大、打校准页交给宿主的设置。
 */

/** 纸张下限留的余量（mm），和主进程一样：驱动报的尺寸是按点数换算来的，60 mm 的纸常常量出 59.9 mm。 */
const PAPER_SLACK_MM = 0.5;

/** 量到的数（mm）：按 0.1 mm 收。空的是还没量到；写错的、负的不是距离。这些都是 null。 */
export function measuredOf(text: string): number | null {
  if (!/^\s*\+?(?:\d+(?:\.\d*)?|\.\d+)\s*$/.test(text)) return null;
  return Math.round(Number(text) * 10) / 10;
}

/**
 * 新的偏移 = 现在填的偏移 + (20 − 量到的)，X、Y 分开算，偏移向右、向下为正。校准页上的十字线本该在离纸的左边、
 * 上边各 20 mm 处：量到 18 是打得偏左（上）了 2 mm，偏移要加 2；量到 23 是偏右（下）了 3 mm，偏移要减 3。
 * 有一个算出来超出 ±100 mm（多半是量到的数写错了）时是 null。
 */
export function correctedOffset(
  offset: readonly [number, number],
  measured: readonly [number, number],
): [number, number] | null {
  // 保留两位小数（偏移框里的写法、设置里存的精度），免得出现 3.2000000000000002；`|| 0` 把 -0 写成 0
  const next = (axis: 0 | 1) =>
    Math.round((offset[axis] + (CALIBRATION_CROSS_MM - measured[axis])) * 100) / 100 || 0;
  const x = next(0);
  const y = next(1);
  return Math.abs(x) <= MAX_OFFSET_MM && Math.abs(y) <= MAX_OFFSET_MM ? [x, y] : null;
}

/** 这张纸（宽、高，pt）能不能打校准页：宽和高都要有 60 mm（留 0.5 mm 余量，59.5 mm 起就能打）。 */
export function paperFitsCalibration(width: number, height: number): boolean {
  // 加一点点余量：从 mm 换成 pt 再换回来可能差在最后一位上
  return [width, height].every(
    (side) => ptToMm(side) + 1e-6 >= CALIBRATION_MIN_PAPER_MM - PAPER_SLACK_MM,
  );
}

/**
 * 打校准页交给宿主的设置：打印机、驱动设置、纸张、颜色、标签模式、偏移照对话框里现在的；缩放、份数、逐份、双面、
 * 批注、作为图像打印一律写成固定的（主进程也按这样改），那几项填错了不耽误打校准页。
 */
export function calibrationSettings(
  printer: string,
  caps: PrinterCapabilities,
  fields: PrintFields,
  offsetMm: [number, number],
): PrintSettings {
  return {
    printer,
    devmode: caps.devmode,
    paperId: fields.paperId,
    copies: 1,
    collate: false,
    scale: { mode: 'actual' },
    duplex: 'none',
    color: caps.color ? fields.color : 'gray',
    annotations: 'docOnly',
    offsetMm,
    asImage: false,
    label: fields.label,
  };
}
