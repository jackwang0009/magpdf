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

  it('写得不对、除以零是 null', () => {
    for (const bad of ['', '  ', 'abc', '1+', '(1', '1)', '2 3', '1e9', '1/0', '1,5', '5**2']) {
      expect(evaluate(bad)).toBeNull();
    }
    expect(evaluate(`${'('.repeat(200)}1${')'.repeat(200)}`)).toBeNull();
  });
});
