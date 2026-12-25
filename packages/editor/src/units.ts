/**
 * 界面上长度的单位（偏好设置“单位”，《交互设计》6.8）。文件里、传给引擎的一律是 pt，只有显示和输入按这里换算——
 * 换算只写在这一处，各组件不自己乘。
 */
import { CSS_PX_PER_INCH, PT_PER_INCH, mmToPt, ptToMm } from './geometry';

export type LengthUnit = 'mm' | 'pt' | 'px';

export const LENGTH_UNITS: readonly LengthUnit[] = ['mm', 'pt', 'px'];

/** 一个单位是多少 pt。px 是 1/96 英寸。 */
export const PT_PER_UNIT: Readonly<Record<LengthUnit, number>> = {
  mm: mmToPt(1),
  pt: 1,
  px: PT_PER_INCH / CSS_PX_PER_INCH,
};

/** 显示几位小数。 */
export const UNIT_DECIMALS: Readonly<Record<LengthUnit, number>> = { mm: 2, pt: 1, px: 1 };

/** pt 换成 `unit` 里的数。 */
export function fromPt(pt: number, unit: LengthUnit): number {
  // mm 照原来的算法，免得默认单位下换算结果和原来差最后几位
  return unit === 'mm' ? ptToMm(pt) : pt / PT_PER_UNIT[unit];
}

/** `unit` 里的数换成 pt。 */
export function toPt(value: number, unit: LengthUnit): number {
  return unit === 'mm' ? mmToPt(value) : value * PT_PER_UNIT[unit];
}

/** 定几位小数写一个数；舍到零的极小负数不写成“-0.00”。 */
export function fixed(value: number, decimals: number): string {
  const text = value.toFixed(decimals);
  return /^-0(\.0*)?$/.test(text) ? text.slice(1) : text;
}

/** 一个长度（pt）按单位写成数（不带单位名）。 */
export function lengthNumber(pt: number, unit: LengthUnit): string {
  return fixed(fromPt(pt, unit), UNIT_DECIMALS[unit]);
}

/** 一个长度（pt）按单位写成“12.30 mm”。 */
export function lengthWithUnit(pt: number, unit: LengthUnit): string {
  return `${lengthNumber(pt, unit)} ${unit}`;
}
