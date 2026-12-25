/**
 * 数值框里写的式子（《交互设计》第 1 节，例如 `120+10`）：数、加减乘除、括号、正负号，全角的数字和符号当半角。
 * 末尾带着框里的单位（mm、%、°）也认。长度框（X、Y、宽、高、参考线位置）里每个数、每个括号后面可以各带单位
 * （`10mm+3pt`、`2px`），换成框里现在的单位算；不带单位的就按框里的单位。
 */
import { PT_PER_UNIT } from '../units';
import type { LengthUnit } from '../units';

/** 框里写得下的式子不会更长；也免得括号套得太深。 */
const MAX_LENGTH = 100;

const UNIT = /(mm|毫米|%|°|度)$/i;
/** 长度框里单位由算式自己换，只去掉末尾别的几种 */
const NOT_LENGTH = /(%|°|度)$/;
/** 长度框里能跟在数后面的单位 */
const LENGTH_SUFFIX: ReadonlyMap<string, LengthUnit> = new Map([
  ['mm', 'mm'],
  ['毫米', 'mm'],
  ['pt', 'pt'],
  ['px', 'px'],
]);

function normalize(text: string, length: boolean): string {
  return (
    text
      // 全角的数字、字母、符号、空格换成半角
      .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, ' ')
      .replace(/[×]/g, '*')
      .replace(/[÷]/g, '/')
      .replace(/−/g, '-')
      .replace(/。/g, '.')
      .trim()
      .replace(length ? NOT_LENGTH : UNIT, '')
  );
}

/**
 * 算出式子的值；写得不对、除以零、结果不是有限的数时是 null。给了 `unit`（长度框现在的单位）时，数和括号后面
 * 可以带长度单位，换成 `unit` 里的数。
 */
export function evaluate(text: string, unit?: LengthUnit): number | null {
  const source = normalize(text, unit !== undefined);
  if (source.length === 0 || source.length > MAX_LENGTH) return null;
  const tokens = source
    .match(/\d+(\.\d*)?|\.\d+|mm|毫米|pt|px|[()+\-*/]|\s+|./gi)!
    .filter((s) => s.trim() !== '');
  let at = 0;

  const sum = (): number => {
    let value = product();
    for (;;) {
      const op = tokens[at];
      if (op !== '+' && op !== '-') return value;
      at++;
      const next = product();
      value = op === '+' ? value + next : value - next;
    }
  };
  const product = (): number => {
    let value = factor();
    for (;;) {
      const op = tokens[at];
      if (op !== '*' && op !== '/') return value;
      at++;
      const next = factor();
      value = op === '*' ? value * next : value / next;
    }
  };
  const factor = (): number => {
    const token = tokens[at++];
    if (token === '-') return -factor();
    if (token === '+') return factor();
    if (token === '(') {
      const value = sum();
      return tokens[at++] === ')' ? suffixed(value) : Number.NaN;
    }
    return token !== undefined && /^[\d.]/.test(token) ? suffixed(Number(token)) : Number.NaN;
  };
  /** 后面跟着长度单位的话换成框里的单位 */
  const suffixed = (value: number): number => {
    const suffix = unit && LENGTH_SUFFIX.get(tokens[at]?.toLowerCase() ?? '');
    if (!unit || !suffix) return value;
    at++;
    return suffix === unit ? value : (value * PT_PER_UNIT[suffix]) / PT_PER_UNIT[unit];
  };

  const value = sum();
  // 剩下没用上的字说明写错了；-0 写成 0
  return at === tokens.length && Number.isFinite(value) ? value || 0 : null;
}
