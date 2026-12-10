/**
 * 大写数量与金额的数值（《货代业务规则》第 4 节），和引擎的 `engine/magpdf-components/src/amount_words.rs`
 * 的 `parse_figure` 一致：界面只检查，转换由引擎做。币种表从引擎生成，在 `AMOUNT_TABLES` 里。
 */
import { AMOUNT_TABLES } from '@magpdf/protocol';

export interface Figure {
  readonly integer: number;
  /** 分，0–99。 */
  readonly cents: number;
  /** 写了小数点。 */
  readonly point: boolean;
}

/** 千位分隔符（逗号）和空格去掉；整数部分至少一位数字，小数最多两位，整数部分最多 12 位。 */
export function parseFigure(text: string): Figure | 'notNumber' | 'tooLarge' {
  const compact = text.replace(/[, ]/g, '');
  const match = /^([0-9]+)(?:\.([0-9]+))?$/.exec(compact);
  const [, integer, fraction] = match ?? [];
  if (integer === undefined || (fraction !== undefined && fraction.length > 2)) return 'notNumber';
  const significant = integer.replace(/^0+/, '');
  if (significant.length > 12) return 'tooLarge';
  const cents = fraction === undefined ? 0 : Number(fraction.padEnd(2, '0'));
  return { integer: Number(significant || '0'), cents, point: fraction !== undefined };
}

/** 这种币种有没有小数位；表里没有的按有算。 */
export function currencyHasCents(code: string): boolean {
  return AMOUNT_TABLES.currencies.find((currency) => currency.code === code)?.cents ?? true;
}
