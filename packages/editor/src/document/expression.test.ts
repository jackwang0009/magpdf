import { describe, expect, it } from 'vitest';
import { evaluate } from './expression';

describe('数值框的算式', () => {
  it('加减乘除、括号、正负号，先乘除后加减', () => {
    expect(evaluate('120+10')).toBe(130);
    expect(evaluate(' 2 + 3 * 4 ')).toBe(14);
    expect(evaluate('(2+3)*4')).toBe(20);
    expect(evaluate('10/4')).toBe(2.5);
    expect(evaluate('-5+2')).toBe(-3);
    expect(evaluate('3*-2')).toBe(-6);
    expect(evaluate('.5+1.')).toBe(1.5);
    expect(evaluate('-0')).toBe(0);
  });

  it('全角的字符和框里的单位照样认', () => {
    expect(evaluate('１２０＋１０')).toBe(130);
    expect(evaluate('（1＋2）×4÷2')).toBe(6);
    expect(evaluate('50mm')).toBe(50);
    expect(evaluate('50 %')).toBe(50);
    expect(evaluate('90°')).toBe(90);
    expect(evaluate('12。5')).toBe(12.5);
  });

  it('长度框：每个数、括号后面可以带单位，换成框里的单位；不带的按框里的单位', () => {
    expect(evaluate('10mm+3pt', 'mm')).toBeCloseTo(10 + (3 * 25.4) / 72, 9);
    expect(evaluate('2px', 'mm')).toBeCloseTo((2 * 25.4) / 96, 9);
    expect(evaluate('100+10', 'pt')).toBe(110);
    expect(evaluate('10mm*2', 'pt')).toBeCloseTo((20 * 72) / 25.4, 9);
    expect(evaluate('(10+5)mm', 'pt')).toBeCloseTo((15 * 72) / 25.4, 9);
    expect(evaluate('10毫米', 'mm')).toBe(10);
    expect(evaluate('１０ＭＭ', 'mm')).toBe(10);
    expect(evaluate('72pt', 'px')).toBe(96);
    expect(evaluate('50 %', 'mm')).toBe(50);
    for (const bad of ['mm', '10 m', '10cm', '10mmm', 'pt10']) {
      expect(evaluate(bad, 'mm'), bad).toBeNull();
    }
    // 别的框照旧：只认末尾的单位
    expect(evaluate('10pt')).toBeNull();
    expect(evaluate('10mm+3')).toBeNull();
  });

  it('写得不对、除以零是 null', () => {
    for (const bad of ['', '  ', 'abc', '1+', '(1', '1)', '2 3', '1e9', '1/0', '1,5', '5**2']) {
      expect(evaluate(bad)).toBeNull();
    }
    expect(evaluate(`${'('.repeat(200)}1${')'.repeat(200)}`)).toBeNull();
  });
});
