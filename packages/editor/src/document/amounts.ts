/**
 * 认数、求和、照原来的写法填回去：状态栏上“选中几个数就出合计”和两个面板里的“填入合计”用。加的多半是钱，
 * 不用浮点数：值记成“乘上 10^小数位数以后的整数”（`bigint`）。
 *
 * 认的写法是 `[正负号][前缀][正负号]整数部分[.小数部分][后缀]`，或者整个用括号括起来表示负数。全角的数字和符号
 * 当半角。整数部分可以带千分位，前面有多余的 0 的（`003`）不认。前缀是货币记号（带货币符号的，或者常见的货币
 * 代码），最多 4 个字符；别的字母开头的（箱号、型号）不是数。后缀是单位，最多 6 个字符，不含数字、空白和 `+-,()`，
 * 也不以别的标点开头（`37.`、`12:` 不算数）。
 */

/** 一个精确的小数：`scaled` ÷ 10^`decimals`。 */
export interface Exact {
  readonly scaled: bigint;
  readonly decimals: number;
}

/** 数前后的记号和单位，照原文写（原来是全角的还是全角）。 */
export interface AmountUnit {
  /** 前面的货币记号（`$`、`US$`、`￥`），没有是 '' */
  readonly prefix: string;
  /** 记号和数（或负号）之间的空白 */
  readonly prefixSpace: string;
  /** 数和单位之间的空白 */
  readonly suffixSpace: string;
  /** 后面的单位（`%`、`KG`、`元`），没有是 '' */
  readonly suffix: string;
}

/** 一段文字认成的一个数。 */
export interface Amount extends Exact, AmountUnit {
  /** 整数部分写了千分位 */
  readonly grouped: boolean;
  /** 负数是用括号写的 */
  readonly parens: boolean;
}

/** 几个单位一样的数的合计。记号、单位照第一个数的写。 */
export interface AmountTotal extends AmountUnit {
  readonly kind: 'total';
  readonly count: number;
  /** 合计和平均都是乘上 10^`decimals` 以后的整数 */
  readonly total: bigint;
  readonly average: bigint;
  /** 几个数里最多的小数位数 */
  readonly decimals: number;
  /** 几个数里有写了千分位的 */
  readonly grouped: boolean;
}

/** 单位不一样，加不出合计。 */
export interface MixedUnits {
  readonly kind: 'mixedUnits';
  /** 出现过的单位（前缀 + 后缀，照原文），按出现的先后；没有单位的是 '' */
  readonly units: readonly string[];
}

export type AmountSum = AmountTotal | MixedUnits;

/** 认出的一个数和原文按先后切开的其余各段（照它们拼回去，见 {@link fillLike}）。 */
interface Written {
  readonly amount: Amount;
  /** 整数部分有几位数字 */
  readonly digits: number;
  /** 首部的空白 */
  readonly lead: string;
  /** `(` 连同里面前面的空白；不是括号写法是 '' */
  readonly open: string;
  /** 记号前面的正负号和它后面的空白 */
  readonly sign1: string;
  readonly signSpace: string;
  /** 记号后面（紧挨着数）的正负号 */
  readonly sign2: string;
  /** 整数部分和小数部分 */
  readonly number: string;
  /** 里面后面的空白连同 `)` */
  readonly close: string;
  /** 尾部的空白 */
  readonly trail: string;
}

/** 各组接起来正好是整段字，所以能按各组的长度切回原文。 */
const NUMBER =
  /^([+\-−]?)(\s*)([^\d\s+\-−.,()]{0,4})(\s*)([+\-−]?)(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(\s*)((?:[^\d\s.,:;()+\-−、。][^\d\s()+\-−,]{0,5})?)$/;

/** 前缀是不是货币记号：带货币符号（`$`、`US$`、`￥`、`€`），或者是常见的货币代码。 */
const CURRENCY =
  /\p{Sc}|^(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|TWD|KRW|SGD|AUD|CAD|CHF|NZD|THB|VND|MYR|IDR|PHP|INR|AED|SAR|RUB|BRL|MXN|ZAR|人民币)$/iu;

/** 全角的数字、字母、符号、空格当半角（一个换一个，位置不变），和式子里（`expression.ts`）的换法一样。 */
function toHalfWidth(text: string): string {
  return text
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

/** 把一段文字切成各段认出来；不是一个数时是 null。 */
function read(text: string): Written | null {
  const half = toHalfWidth(text);
  const start = half.length - half.trimStart().length;
  const end = half.trimEnd().length;
  if (end <= start || /[\r\n]/.test(half.slice(start, end))) return null;
  // 整个括起来的：认括号里面的
  let from = start;
  let to = end;
  const parens = half[start] === '(' && half[end - 1] === ')';
  if (parens) {
    const inner = half.slice(start + 1, end - 1);
    from = start + 1 + inner.length - inner.trimStart().length;
    to = from + inner.trim().length;
  }
  const match = NUMBER.exec(half.slice(from, to));
  if (!match) return null;
  const [, before = '', gap = '', mark = '', space = '', after = '', integer = '', point = ''] =
    match;
  if (mark && !CURRENCY.test(mark)) return null;
  const sign = before || after;
  if ((before && after) || (parens && sign)) return null;
  // “- 5”不算数；有记号时“- $5”可以
  if (!mark && before && gap + space !== '') return null;
  const digits = integer.replace(/,/g, '');
  if (digits.length > 1 && digits.startsWith('0')) return null;

  // 按各组的长度从原文里切：原来是全角的还是全角
  let at = from;
  const [
    sign1 = '',
    signSpace = '',
    prefix = '',
    prefixSpace = '',
    sign2 = '',
    whole = '',
    fraction = '',
    suffixSpace = '',
    suffix = '',
  ] = match.slice(1).map((group: string | undefined) => {
    const piece = text.slice(at, at + (group?.length ?? 0));
    at += piece.length;
    return piece;
  });

  const negative = parens || sign === '-' || sign === '−';
  const scaled = BigInt(digits + point.slice(1));
  return {
    amount: {
      scaled: negative ? -scaled : scaled,
      decimals: Math.max(0, point.length - 1),
      grouped: integer.includes(','),
      parens,
      prefix,
      prefixSpace,
      suffixSpace,
      suffix,
    },
    digits: digits.length,
    lead: text.slice(0, start),
    open: text.slice(start, from),
    sign1,
    signSpace,
    sign2,
    number: whole + fraction,
    close: text.slice(to, end),
    trail: text.slice(end),
  };
}

/** 一段文字是不是“一个数”（首尾的空白不算）；不是时是 null。 */
export function parseAmount(text: string): Amount | null {
  return read(text)?.amount ?? null;
}

/** 整数除法，四舍五入（0.5 往绝对值大的方向进）；`divisor` 是正数。 */
function divideRound(value: bigint, divisor: bigint): bigint {
  const size = value < 0n ? -value : value;
  const quotient = (size * 2n + divisor) / (divisor * 2n);
  return value < 0n ? -quotient : quotient;
}

/** `from` 位小数的值换成 `to` 位小数的（少了的四舍五入），都是乘上 10 的几次方以后的整数。 */
function rescale(scaled: bigint, from: number, to: number): bigint {
  return to >= from
    ? scaled * 10n ** BigInt(to - from)
    : divideRound(scaled, 10n ** BigInt(from - to));
}

/** 把精确的值写成 `decimals` 位小数（少了的四舍五入），`grouped` 时写千分位，负数前面写 `-`。 */
export function formatAmount(value: Exact, decimals: number, grouped: boolean): string {
  const scaled = rescale(value.scaled, value.decimals, decimals);
  const text = (scaled < 0n ? -scaled : scaled).toString().padStart(decimals + 1, '0');
  const integer = text.slice(0, text.length - decimals);
  const whole = grouped ? integer.replace(/\B(?=(\d{3})+$)/g, ',') : integer;
  const fraction = decimals > 0 ? `.${text.slice(text.length - decimals)}` : '';
  return (scaled < 0n ? '-' : '') + whole + fraction;
}

/**
 * 合计、平均（`value` 是 `sum.total` 或 `sum.average`）写在状态栏上、复制出去的样子：带上共同的记号和单位，
 * 负号放在最前面。
 */
export function writeSum(sum: AmountTotal, value: bigint): string {
  const number = formatAmount({ scaled: value, decimals: sum.decimals }, sum.decimals, sum.grouped);
  const sign = number.startsWith('-') ? '-' : '';
  const size = number.slice(sign.length);
  return sign + sum.prefix + sum.prefixSpace + size + sum.suffixSpace + sum.suffix;
}

/** 比单位用：全角的当半角（`￥` 就是 `¥`），不分大小写。记号、单位本身不带空白。 */
function unitKey({ prefix, suffix }: AmountUnit): string {
  return toHalfWidth(prefix + suffix)
    .replace(/￥/g, '¥')
    .replace(/￡/g, '£')
    .replace(/￠/g, '¢')
    .replace(/￦/g, '₩')
    .toLowerCase();
}

/**
 * 几个数的合计、个数、平均；不到两个是 null。单位（前缀 + 后缀）不全一样时不给合计，只说有哪几种单位。
 */
export function sumAmounts(amounts: readonly Amount[]): AmountSum | null {
  const [first] = amounts;
  if (!first || amounts.length < 2) return null;
  const units = new Map<string, string>();
  for (const amount of amounts) {
    const key = unitKey(amount);
    if (!units.has(key)) units.set(key, amount.prefix + amount.suffix);
  }
  if (units.size > 1) return { kind: 'mixedUnits', units: [...units.values()] };
  const decimals = amounts.reduce((most, amount) => Math.max(most, amount.decimals), 0);
  const total = amounts.reduce(
    (sum, amount) => sum + rescale(amount.scaled, amount.decimals, decimals),
    0n,
  );
  return {
    kind: 'total',
    count: amounts.length,
    total,
    average: divideRound(total, BigInt(amounts.length)),
    decimals,
    grouped: amounts.some((amount) => amount.grouped),
    prefix: first.prefix,
    prefixSpace: first.prefixSpace,
    suffixSpace: first.suffixSpace,
    suffix: first.suffix,
  };
}

/**
 * 状态栏认出合计时记下的“哪几个数”：一页上的几个文字对象。记的不是合计的值，要用的时候按它们现在的字现算
 * （`shell/useLastSum`），改了哪个数，合计跟着变。
 */
export interface SumSource {
  /** 那一页的标识：引擎的页面编号，模拟文档是页序号（页面挪了位置也认得） */
  readonly page: number;
  /** 认成数的那几个对象的编号，照状态栏里认出的先后 */
  readonly ids: readonly string[];
}

/** 是不是同一页的同样几个对象（记进仓库之前比一下，一样就不写）。 */
export function sameSource(a: SumSource, b: SumSource): boolean {
  return (
    a.page === b.page && a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i])
  );
}

/** 原来的数字是全角的，新写的数字、逗号、小数点也用全角。 */
function writeLike(original: string, number: string): string {
  if (!/[０-９]/.test(original)) return number;
  const comma = original.includes(',') ? ',' : '，';
  const dot = original.includes('.') ? '.' : '．';
  return number.replace(/./g, (c) =>
    c === ',' ? comma : c === '.' ? dot : String.fromCharCode(c.charCodeAt(0) + 0xfee0),
  );
}

/**
 * 把合计照 `target`（那个文字对象现在完整的文字）的写法写出来：首尾的空白、记号、单位和中间的空白原样；小数位
 * 照它的；整数部分有四位以上时千分位照它的，不到四位照合计的；负数照它原来用括号还是负号，没有负号的放最前面。
 * `target` 不是数、单位和合计的不一样时是 null；两边有一边没有单位时照样填，单位照 `target` 的。
 */
export function fillLike(target: string, sum: AmountTotal): string | null {
  const written = read(target);
  if (!written) return null;
  const { amount } = written;
  const own = unitKey(amount);
  const theirs = unitKey(sum);
  if (own && theirs && own !== theirs) return null;
  const grouped = written.digits >= 4 ? amount.grouped : sum.grouped;
  const value = formatAmount(
    { scaled: sum.total, decimals: sum.decimals },
    amount.decimals,
    grouped,
  );
  const negative = value.startsWith('-');
  const number = writeLike(written.number, negative ? value.slice(1) : value);

  let { open, close, sign1, signSpace, sign2 } = written;
  const sign = sign1 || sign2;
  if (amount.parens) {
    if (!negative) [open, close] = ['', ''];
  } else if (!sign) {
    if (negative) sign1 = '-';
  } else if (sign === '+' || sign === '＋') {
    // 原来写着加号：合计是负的换成减号
    if (negative) [sign1, sign2] = sign1 ? ['-', ''] : ['', '-'];
  } else if (!negative) {
    [sign1, signSpace, sign2] = ['', '', ''];
  }
  return (
    written.lead +
    open +
    sign1 +
    signSpace +
    amount.prefix +
    amount.prefixSpace +
    sign2 +
    number +
    amount.suffixSpace +
    amount.suffix +
    close +
    written.trail
  );
}
