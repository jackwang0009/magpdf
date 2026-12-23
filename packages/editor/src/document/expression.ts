/**
 * 数值框里写的式子（《交互设计》第 1 节，例如 `120+10`）：数、加减乘除、括号、正负号，全角的数字和符号当半角。
 * 末尾带着框里的单位（mm、%、°）也认。
 */

/** 框里写得下的式子不会更长；也免得括号套得太深。 */
const MAX_LENGTH = 100;

const UNIT = /(mm|毫米|%|°|度)$/i;

function normalize(text: string): string {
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
      .replace(UNIT, '')
  );
}

/** 算出式子的值；写得不对、除以零、结果不是有限的数时是 null。 */
export function evaluate(text: string): number | null {
  const source = normalize(text);
  if (source.length === 0 || source.length > MAX_LENGTH) return null;
  const tokens = source.match(/\d+(\.\d*)?|\.\d+|[()+\-*/]|\s+|./g)!.filter((s) => s.trim() !== '');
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
      return tokens[at++] === ')' ? value : Number.NaN;
    }
    return token !== undefined && /^[\d.]/.test(token) ? Number(token) : Number.NaN;
  };

  const value = sum();
  // 剩下没用上的字说明写错了；-0 写成 0
  return at === tokens.length && Number.isFinite(value) ? value || 0 : null;
}
