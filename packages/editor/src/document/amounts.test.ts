import { describe, expect, it } from 'vitest';
import { fillLike, formatAmount, parseAmount, sumAmounts, writeSum } from './amounts';
import type { AmountTotal } from './amounts';

/** 认出来的值写回字（小数位照原文），认不出是 null。 */
function value(text: string): string | null {
  const amount = parseAmount(text);
  return amount && formatAmount(amount, amount.decimals, false);
}

/** 这几段字的合计（它们要都是数、单位一样）。 */
function total(...texts: string[]): AmountTotal {
  const sum = sumAmounts(texts.map((text) => parseAmount(text)!));
  if (sum?.kind !== 'total') throw new Error(`没有合计：${texts.join(' ')}`);
  return sum;
}

/** 合计写在状态栏上的样子。 */
const shown = (...texts: string[]) => {
  const sum = total(...texts);
  return writeSum(sum, sum.total);
};

describe('认数', () => {
  it('整数、小数、千分位、正负号和括号', () => {
    expect(value('0')).toBe('0');
    expect(value('0.50')).toBe('0.50');
    expect(value('1204')).toBe('1204');
    expect(value('1,204.35')).toBe('1204.35');
    expect(value('-5')).toBe('-5');
    expect(value('−5.5')).toBe('-5.5');
    expect(value('+5')).toBe('5');
    expect(value('(53.40)')).toBe('-53.40');
    expect(value('( 1,000 )')).toBe('-1000');
    expect(parseAmount('1,204.35')).toMatchObject({
      scaled: 120435n,
      decimals: 2,
      grouped: true,
      parens: false,
    });
    expect(parseAmount('1204.35')?.grouped).toBe(false);
  });

  it('首尾的空白（补位的空格）不算', () => {
    expect(value('      8,650.96')).toBe('8650.96');
    expect(value(' 0.00 ')).toBe('0.00');
    expect(value('\u00a012\u3000')).toBe('12');
  });

  it('货币记号和单位：前后都行，和数之间可以有空白', () => {
    expect(parseAmount('US$ 1,000.00')).toMatchObject({ prefix: 'US$', prefixSpace: ' ' });
    expect(parseAmount('$-5.00')).toMatchObject({ prefix: '$', scaled: -500n });
    expect(parseAmount('- $5')).toMatchObject({ prefix: '$', scaled: -5n });
    expect(parseAmount('USD12')).toMatchObject({ prefix: 'USD', suffix: '' });
    expect(parseAmount('CNY 3,000')).toMatchObject({ prefix: 'CNY' });
    expect(parseAmount('usd 1')).toMatchObject({ prefix: 'usd' });
    expect(parseAmount('人民币100')).toMatchObject({ prefix: '人民币' });
    expect(parseAmount('HK$5')).toMatchObject({ prefix: 'HK$' });
    expect(parseAmount('€5')).toMatchObject({ prefix: '€' });
    expect(parseAmount('3264.00 KG')).toMatchObject({ suffix: 'KG', suffixSpace: ' ' });
    expect(parseAmount('38.2%')).toMatchObject({ suffix: '%', suffixSpace: '' });
    expect(parseAmount('98 CTN')).toMatchObject({ suffix: 'CTN' });
    expect(parseAmount('3264 KGS.')).toMatchObject({ suffix: 'KGS.' });
    expect(parseAmount('12元')).toMatchObject({ suffix: '元' });
    expect(parseAmount('(38.2%)')).toMatchObject({ suffix: '%', scaled: -382n });
  });

  it('全角的数字和符号当半角，记号、单位照原文', () => {
    expect(value('１，２０４．３５')).toBe('1204.35');
    expect(value('－５')).toBe('-5');
    expect(value('（５３．４０）')).toBe('-53.40');
    expect(parseAmount('￥１００')).toMatchObject({ prefix: '￥' });
    expect(parseAmount('５０％')).toMatchObject({ suffix: '％' });
    expect(parseAmount('１，０００')?.grouped).toBe(true);
  });

  it('编码、带前导 0 的行号、日期、时间、分数、写错的千分位都不是数', () => {
    for (const text of [
      '003',
      '0123',
      '00.5',
      '7706.02.63',
      '2026-12-02',
      '2026/12/02',
      '12/02/2026',
      'Dec 2, 2026',
      '2026年12月',
      '12:30',
      '1/2',
      '1,23',
      '12,3456',
      '1.234,50',
      '.5',
      '5.',
      '37.',
      '12:',
      '1 000',
      '- 5',
      '--5',
      '-$-5',
      '-(1)',
      '(-1)',
      '(1',
      '12.50-',
      'Total 12',
      // 字母开头的不是货币记号：箱号、型号、纸张
      'CSQU3054383',
      'A4',
      'NO5',
      '#5',
      'CTNS',
      '$',
      '',
      '   ',
      '1\n2',
    ]) {
      expect(parseAmount(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe('求和', () => {
  const sum = (...texts: string[]) => sumAmounts(texts.map((text) => parseAmount(text)!));

  it('不到两个数不求和', () => {
    expect(sum()).toBeNull();
    expect(sum('5')).toBeNull();
  });

  it('不用浮点数：0.1 + 0.2 就是 0.3', () => {
    expect(shown('0.1', '0.2')).toBe('0.3');
  });

  it('合计、个数、平均；有一个写了千分位合计就写', () => {
    const found = total('8,650.96', '0.00', '53.40');
    expect(found).toMatchObject({ count: 3, total: 870436n, decimals: 2, grouped: true });
    expect(writeSum(found, found.total)).toBe('8,704.36');
    expect(writeSum(found, found.average)).toBe('2,901.45');
    expect(shown('600', '500')).toBe('1100');
  });

  it('小数位取最多的', () => {
    expect(shown('1.5', '2.25')).toBe('3.75');
    expect(shown('1', '2.000')).toBe('3.000');
  });

  it('负数和括号负数', () => {
    expect(shown('100.00', '-30.50')).toBe('69.50');
    expect(shown('(100.00)', '30.00')).toBe('-70.00');
    expect(shown('1.00', '−1.00')).toBe('0.00');
    expect(shown('-$5.00', '-$6.00')).toBe('-$11.00');
  });

  it('平均四舍五入到合计的小数位，0.5 往绝对值大的方向进', () => {
    const up = total('1.00', '1.01');
    expect(writeSum(up, up.average)).toBe('1.01');
    const down = total('-1.00', '-1.01');
    expect(writeSum(down, down.average)).toBe('-1.01');
    const whole = total('1', '2');
    expect(writeSum(whole, whole.average)).toBe('2');
  });

  it('超过 2^53 也不丢位', () => {
    expect(shown('9007199254740993', '1')).toBe('9007199254740994');
    expect(shown('90,071,992,547,409,930.01', '0.02')).toBe('90,071,992,547,409,930.03');
  });

  it('单位一样（不分大小写、全角半角）照加，记号、单位照第一个数的写', () => {
    expect(shown('3264.00 KG', '98 kg')).toBe('3362.00 KG');
    expect(shown('38.2%', '12.5％')).toBe('50.7%');
    expect(shown('US$ 1.00', 'us$2.00')).toBe('US$ 3.00');
    expect(shown('¥1', '￥2')).toBe('¥3');
  });

  it('单位不一样：只说有哪几种，不给合计', () => {
    expect(sum('1 KG', '2 CTN', '3 kg', '4')).toEqual({
      kind: 'mixedUnits',
      units: ['KG', 'CTN', ''],
    });
    expect(sum('$1', '¥2')).toEqual({ kind: 'mixedUnits', units: ['$', '¥'] });
    expect(sum('100', '100%')).toEqual({ kind: 'mixedUnits', units: ['', '%'] });
  });
});

describe('写成字', () => {
  it('小数位比值的少时四舍五入，0.5 往绝对值大的方向进', () => {
    const price = { scaled: 12345n, decimals: 3 };
    expect(formatAmount(price, 2, false)).toBe('12.35');
    expect(formatAmount({ scaled: -12345n, decimals: 3 }, 2, false)).toBe('-12.35');
    expect(formatAmount(price, 0, false)).toBe('12');
    expect(formatAmount(price, 4, false)).toBe('12.3450');
    expect(formatAmount({ scaled: -1n, decimals: 3 }, 2, false)).toBe('0.00');
  });

  it('千分位', () => {
    expect(formatAmount({ scaled: 1234567n, decimals: 0 }, 0, true)).toBe('1,234,567');
    expect(formatAmount({ scaled: 100000n, decimals: 2 }, 2, true)).toBe('1,000.00');
    expect(formatAmount({ scaled: 100n, decimals: 0 }, 0, true)).toBe('100');
  });
});

describe('照原来的写法填回去', () => {
  const sum = total('8,650.96', '0.00', '53.40');

  it('首尾的空白原样留着', () => {
    expect(fillLike(' 8,650.96', sum)).toBe(' 8,704.36');
    expect(fillLike('  1,000.00  ', sum)).toBe('  8,704.36  ');
  });

  it('千分位：原来四位以上照原来的，不到四位照合计的', () => {
    expect(fillLike('1000.00', sum)).toBe('8704.36');
    expect(fillLike('1,000.00', sum)).toBe('8,704.36');
    expect(fillLike('999.00', sum)).toBe('8,704.36');
    expect(fillLike('999.00', total('8000', '704'))).toBe('8704.00');
  });

  it('小数位照原来的，多出来的位四舍五入', () => {
    expect(fillLike('1', sum)).toBe('8,704');
    expect(fillLike('0.0', sum)).toBe('8,704.4');
    expect(fillLike('0.000', sum)).toBe('8,704.360');
    expect(fillLike('0.00', total('2.345', '0'))).toBe('2.35');
  });

  it('记号、单位和中间的空白照原来的', () => {
    expect(fillLike('US$ 1.00', sum)).toBe('US$ 8,704.36');
    expect(fillLike('￥1,000', sum)).toBe('￥8,704');
    expect(fillLike('0.00 元', sum)).toBe('8,704.36 元');
    expect(fillLike('9.9%', total('38.2%', '12.5%'))).toBe('50.7%');
    expect(fillLike('0.00 KG', total('1,020.00 KG', '280.00 KG'))).toBe('1,300.00 KG');
  });

  it('单位和合计的不一样不填；有一边没有单位照样填', () => {
    const weight = total('1 KG', '2 KG');
    expect(fillLike('9%', weight)).toBeNull();
    expect(fillLike('9', weight)).toBe('3');
    expect(fillLike('9 kg', weight)).toBe('3 kg');
  });

  it('负数照原来用括号还是负号，没有负号的放最前面', () => {
    const minus = total('-2.00', '-3.00');
    expect(fillLike('1.00', minus)).toBe('-5.00');
    expect(fillLike('(1.00)', minus)).toBe('(5.00)');
    expect(fillLike(' ( 1.00 ) ', minus)).toBe(' ( 5.00 ) ');
    expect(fillLike('$1.00', minus)).toBe('-$5.00');
    expect(fillLike('$-1.00', minus)).toBe('$-5.00');
    expect(fillLike('- $1.00', minus)).toBe('- $5.00');
    expect(fillLike('−1.00', minus)).toBe('−5.00');
    expect(fillLike('+1.00', minus)).toBe('-5.00');
    expect(fillLike('$+1.00', minus)).toBe('$-5.00');
  });

  it('合计不是负的：去掉原来的负号、括号，加号留着', () => {
    const plus = total('2.00', '3.00');
    expect(fillLike('-1.00', plus)).toBe('5.00');
    expect(fillLike('( 1.00 )', plus)).toBe('5.00');
    expect(fillLike('- $1.00', plus)).toBe('$5.00');
    expect(fillLike('$-1.00', plus)).toBe('$5.00');
    expect(fillLike('+1.00', plus)).toBe('+5.00');
  });

  it('原来是全角的数字，填进去也是全角', () => {
    expect(fillLike('１，０００．００', sum)).toBe('８，７０４．３６');
    expect(fillLike('９９９', sum)).toBe('８，７０４');
    expect(fillLike('￥０．００', sum)).toBe('￥８，７０４．３６');
  });

  it('目标不是数：不填', () => {
    expect(fillLike('7706.02.63', sum)).toBeNull();
    expect(fillLike('003', sum)).toBeNull();
    expect(fillLike('Total', sum)).toBeNull();
    expect(fillLike('', sum)).toBeNull();
  });
});
