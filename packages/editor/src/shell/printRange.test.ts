import { describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import { parsePageList, resolveRange } from './printRange';
import type { RangeContext } from './printRange';

/** 解出来的页序号；解不出来就让测试失败。 */
function pagesOf(text: string, pageCount = 10): readonly number[] {
  const result = parsePageList(text, pageCount);
  if (!result.ok) throw new Error(`应该能解出来：${result.problem}`);
  return result.pages;
}

/** 解不出来的原因；解得出来就让测试失败。 */
function problemOf(text: string, pageCount = 10): string {
  const result = parsePageList(text, pageCount);
  if (result.ok) throw new Error('应该解不出来');
  return result.problem;
}

describe('自己写的页码', () => {
  it('单页和范围：页码从 1 数，结果是从 0 数的页序号', () => {
    expect(pagesOf('3')).toEqual([2]);
    expect(pagesOf('1-3')).toEqual([0, 1, 2]);
    expect(pagesOf('1-3, 6')).toEqual([0, 1, 2, 5]);
    expect(pagesOf('1,3,5-7')).toEqual([0, 2, 4, 5, 6]);
  });

  it('可以写到最后一页，也可以只有第一页', () => {
    expect(pagesOf('10', 10)).toEqual([9]);
    expect(pagesOf('1', 1)).toEqual([0]);
    expect(pagesOf('1-10', 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('逗号可以是中文的，也可以只用空格隔开，横线两边可以有空格', () => {
    expect(pagesOf('1-3，6')).toEqual([0, 1, 2, 5]);
    expect(pagesOf('1-3、6')).toEqual([0, 1, 2, 5]);
    expect(pagesOf('1 3 5')).toEqual([0, 2, 4]);
    expect(pagesOf('  2 - 4 ,  7  ')).toEqual([1, 2, 3, 6]);
    expect(pagesOf('1-3;6')).toEqual([0, 1, 2, 5]);
  });

  it('全角的数字、逗号和横线也认', () => {
    expect(pagesOf('１－３，６')).toEqual([0, 1, 2, 5]);
    expect(pagesOf('２～４')).toEqual([1, 2, 3]);
    expect(pagesOf('2—4')).toEqual([1, 2, 3]);
  });

  it('重复的页照写的次数打；先后照写的先后', () => {
    expect(pagesOf('1-3, 2')).toEqual([0, 1, 2, 1]);
    expect(pagesOf('2, 2, 2')).toEqual([1, 1, 1]);
    expect(pagesOf('6, 1-2')).toEqual([5, 0, 1]);
    expect(pagesOf('1-2, 1-2')).toEqual([0, 1, 0, 1]);
  });

  it('倒序的范围倒着打', () => {
    expect(pagesOf('5-3')).toEqual([4, 3, 2]);
    expect(pagesOf('3-3')).toEqual([2]);
    expect(pagesOf('10-9, 1')).toEqual([9, 8, 0]);
  });

  it('前面带 0 的页码按数字算', () => {
    expect(pagesOf('01-03')).toEqual([0, 1, 2]);
    expect(pagesOf('007')).toEqual([6]);
  });

  it('什么也没写：说要写页码', () => {
    expect(problemOf('')).toBe(t.print.problems.rangeEmpty);
    expect(problemOf('   ')).toBe(t.print.problems.rangeEmpty);
    expect(problemOf(' , ，')).toBe(t.print.problems.rangeEmpty);
  });

  it('写法不对：指出哪一段', () => {
    expect(problemOf('abc')).toBe(format(t.print.problems.rangeSyntax, { text: 'abc' }));
    expect(problemOf('1-3, x')).toBe(format(t.print.problems.rangeSyntax, { text: 'x' }));
    expect(problemOf('1--3')).toBe(format(t.print.problems.rangeSyntax, { text: '1--3' }));
    expect(problemOf('-3')).toBe(format(t.print.problems.rangeSyntax, { text: '-3' }));
    expect(problemOf('3-')).toBe(format(t.print.problems.rangeSyntax, { text: '3-' }));
    expect(problemOf('1-2-3')).toBe(format(t.print.problems.rangeSyntax, { text: '1-2-3' }));
    expect(problemOf('1.5')).toBe(format(t.print.problems.rangeSyntax, { text: '1.5' }));
  });

  it('超出页数：说页码和一共几页', () => {
    expect(problemOf('11', 10)).toBe(format(t.print.problems.rangeOutside, { n: '11', total: 10 }));
    expect(problemOf('0')).toBe(format(t.print.problems.rangeOutside, { n: '0', total: 10 }));
    expect(problemOf('8-12', 10)).toBe(
      format(t.print.problems.rangeOutside, { n: '12', total: 10 }),
    );
    expect(problemOf('12-8', 10)).toBe(
      format(t.print.problems.rangeOutside, { n: '12', total: 10 }),
    );
  });

  it('很长的数字不会算成别的页', () => {
    expect(problemOf('99999999999999999999', 10)).toBe(
      format(t.print.problems.rangeOutside, { n: '99999999999999999999', total: 10 }),
    );
  });

  it('同一个说法里第一处不对的先报', () => {
    expect(problemOf('1, 99, x')).toBe(
      format(t.print.problems.rangeOutside, { n: '99', total: 10 }),
    );
    expect(problemOf('x, 99')).toBe(format(t.print.problems.rangeSyntax, { text: 'x' }));
  });
});

describe('打印范围', () => {
  const context: RangeContext = { pageCount: 6, currentPage: 2, selected: [1, 3, 4] };

  it('全部：每一页，从头到尾', () => {
    expect(resolveRange('all', '', context)).toEqual({ ok: true, pages: [0, 1, 2, 3, 4, 5] });
  });

  it('当前页：只有当前页', () => {
    expect(resolveRange('current', '', context)).toEqual({ ok: true, pages: [2] });
  });

  it('选中的页：页面面板里选的那些，写的页码不管', () => {
    expect(resolveRange('selected', '9', context)).toEqual({ ok: true, pages: [1, 3, 4] });
  });

  it('没有选中的页：说明原因', () => {
    expect(resolveRange('selected', '', { ...context, selected: [] })).toEqual({
      ok: false,
      problem: t.print.problems.noSelection,
    });
  });

  it('自定义：按页数解析', () => {
    expect(resolveRange('custom', '6-5, 1', context)).toEqual({ ok: true, pages: [5, 4, 0] });
    expect(resolveRange('custom', '7', context)).toEqual({
      ok: false,
      problem: format(t.print.problems.rangeOutside, { n: '7', total: 6 }),
    });
  });

  it('没有页的文档：全部也说不出要打哪些页', () => {
    expect(resolveRange('all', '', { pageCount: 0, currentPage: 0, selected: [] })).toEqual({
      ok: false,
      problem: t.print.problems.rangeEmpty,
    });
  });
});
