import type { DocumentFont } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import {
  FONT_SCAN_BATCH,
  fontLabel,
  formatPages,
  mergeFonts,
  missingCount,
  pageToShow,
  scanBatches,
} from './fontList';

const font = (
  name: string,
  state: DocumentFont['state'],
  uses = 1,
  family?: string,
): DocumentFont => ({ name, state, uses, ...(family ? { family } : {}) });

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('逐批查字体的顺序', () => {
  it('一批 20 页；从当前页所在的那一批开始，再往后，最后回头查前面的', () => {
    expect(FONT_SCAN_BATCH).toBe(20);
    const batches = scanBatches(120, 45);
    expect(batches).toEqual([
      range(40, 59),
      range(60, 79),
      range(80, 99),
      range(100, 119),
      range(0, 19),
      range(20, 39),
    ]);
  });

  it('当前页在第一批：就是从头往后；在最后一批：先查最后一批，再从头', () => {
    expect(scanBatches(60, 3).map((batch) => batch[0])).toEqual([0, 20, 40]);
    expect(scanBatches(60, 59).map((batch) => batch[0])).toEqual([40, 0, 20]);
  });

  it('最后一批可以不满；每一页只出现一次', () => {
    const batches = scanBatches(45, 44);
    expect(batches.map((batch) => batch.length)).toEqual([5, 20, 20]);
    expect(batches.flat().sort((a, b) => a - b)).toEqual(range(0, 44));
  });

  it('当前页超出范围时收进最近的一批；没有页就没有批', () => {
    expect(scanBatches(30, 99)[0]).toEqual(range(20, 29));
    expect(scanBatches(30, -5)[0]).toEqual(range(0, 19));
    expect(scanBatches(0, 0)).toEqual([]);
  });
});

describe('字体名的写法', () => {
  it('系统里的族名和 PDF 里的名字不一样：族名在前，PDF 里的名字在括号里', () => {
    expect(fontLabel({ name: 'SimSun', family: '宋体' })).toBe('宋体（SimSun）');
  });

  it('族名和名字一样，或者没有族名：只写名字', () => {
    expect(fontLabel({ name: 'Arial', family: 'Arial' })).toBe('Arial');
    expect(fontLabel({ name: 'Foo-Regular' })).toBe('Foo-Regular');
  });

  it('名字是空的（Type3 之类）：写“没有名字的字体（Type3）”', () => {
    expect(fontLabel({ name: '' })).toBe('没有名字的字体（Type3）');
    expect(fontLabel({ name: '', family: '宋体' })).toBe(t.fonts.unnamed);
  });
});

describe('合并各页的结果', () => {
  it('名字和状态都相同的合成一款：页码从小到大，个数加起来', () => {
    const pages = new Map<number, readonly DocumentFont[]>([
      [6, [font('Arial', 'system', 2, 'Arial')]],
      [0, [font('Arial', 'system', 5, 'Arial'), font('Foo', 'missing', 1)]],
      [1, [font('Arial', 'system', 3, 'Arial')]],
      [2, [font('Arial', 'system', 2, 'Arial')]],
    ]);
    const rows = mergeFonts(pages);
    expect(rows.map((row) => [row.name, row.state, row.pages, row.uses])).toEqual([
      ['Foo', 'missing', [0], 1],
      ['Arial', 'system', [0, 1, 2, 6], 12],
    ]);
  });

  it('名字一样、状态不一样的是两款：嵌入了的和没嵌入的分开列', () => {
    const pages = new Map<number, readonly DocumentFont[]>([
      [0, [font('SimSun', 'embedded')]],
      [1, [font('SimSun', 'system', 1, '宋体')]],
    ]);
    const rows = mergeFonts(pages);
    expect(rows.map((row) => `${row.state}:${row.name}`)).toEqual([
      'system:SimSun',
      'embedded:SimSun',
    ]);
    expect(rows[0]).toMatchObject({
      key: 'system:SimSun',
      family: '宋体',
      label: '宋体（SimSun）',
    });
    expect(rows[1]).toMatchObject({ pages: [0], label: 'SimSun' });
    expect(rows[1]).not.toHaveProperty('family');
  });

  it('族名只有部分页给了：用给了的那个', () => {
    const pages = new Map<number, readonly DocumentFont[]>([
      [0, [font('SimSun', 'system')]],
      [1, [font('SimSun', 'system', 1, '宋体')]],
    ]);
    expect(mergeFonts(pages)[0]).toMatchObject({ family: '宋体', label: '宋体（SimSun）' });
  });

  it('排序：缺失的在最前，然后电脑上有、标准字体、子集、已嵌入；同一组里按显示的名字排', () => {
    const pages = new Map<number, readonly DocumentFont[]>([
      [
        0,
        [
          font('Zeta', 'embedded'),
          font('Alpha', 'embedded'),
          font('Mid', 'subset'),
          font('Helvetica', 'standard'),
          font('Verdana', 'system', 1, 'Verdana'),
          font('Arial', 'system', 1, 'Arial'),
          font('Zzz', 'missing'),
          font('Aaa', 'missing'),
        ],
      ],
    ]);
    expect(mergeFonts(pages).map((row) => `${row.state}:${row.label}`)).toEqual([
      'missing:Aaa',
      'missing:Zzz',
      'system:Arial',
      'system:Verdana',
      'standard:Helvetica',
      'subset:Mid',
      'embedded:Alpha',
      'embedded:Zeta',
    ]);
  });

  it('同一组里按显示的名字排，用简体中文的排序规则：汉字按拼音，宋体在微软雅黑前', () => {
    const labels = ['微软雅黑（MSYH）', '宋体（SimSun）', 'Verdana', 'Arial'];
    const pages = new Map<number, readonly DocumentFont[]>([
      [
        0,
        [
          font('MSYH', 'system', 1, '微软雅黑'),
          font('SimSun', 'system', 1, '宋体'),
          font('Verdana', 'system', 1, 'Verdana'),
          font('Arial', 'system', 1, 'Arial'),
        ],
      ],
    ]);
    const sorted = mergeFonts(pages).map((row) => row.label);
    // 汉字和英文谁在前由排序规则定（不同的系统可能不一样），这里只要求和 localeCompare 一致
    expect(sorted).toEqual([...labels].sort((a, b) => a.localeCompare(b, 'zh-CN')));
    expect(sorted.indexOf('宋体（SimSun）')).toBeLessThan(sorted.indexOf('微软雅黑（MSYH）'));
    expect(sorted.indexOf('Arial')).toBeLessThan(sorted.indexOf('Verdana'));
  });

  it('没有结果、页上没有字体：没有行', () => {
    expect(mergeFonts(new Map())).toEqual([]);
    expect(mergeFonts(new Map([[0, []]]))).toEqual([]);
  });

  it('缺失有几款', () => {
    const rows = mergeFonts(
      new Map<number, readonly DocumentFont[]>([
        [0, [font('A', 'missing'), font('B', 'missing'), font('C', 'embedded')]],
      ]),
    );
    expect(missingCount(rows)).toBe(2);
    expect(missingCount([])).toBe(0);
  });
});

describe('页码的写法', () => {
  it('连续的页并成一段，页码从 1 起：第 1–3、7 页', () => {
    expect(formatPages([0, 1, 2, 6])).toBe('第 1–3、7 页');
  });

  it('一页；两页连着也并成一段；不连着的分开写', () => {
    expect(formatPages([4])).toBe('第 5 页');
    expect(formatPages([0, 1])).toBe('第 1–2 页');
    expect(formatPages([0, 2, 4])).toBe('第 1、3、5 页');
  });

  it('没排好序、有重复也一样', () => {
    expect(formatPages([6, 2, 0, 1, 1, 6])).toBe('第 1–3、7 页');
  });

  it('正好 6 段全写；超过 6 段写前 6 段加“等 n 页”（n 是一共几页）', () => {
    expect(formatPages([0, 2, 4, 6, 8, 10])).toBe('第 1、3、5、7、9、11 页');
    expect(formatPages([0, 2, 4, 6, 8, 10, 12])).toBe('第 1、3、5、7、9、11 等 7 页');
    // 连着的页算一段：前 6 段是 1–3、5、7、9、11、13，一共 9 页
    expect(formatPages([0, 1, 2, 4, 6, 8, 10, 12, 14])).toBe('第 1–3、5、7、9、11、13 等 9 页');
  });

  it('整份文档都用到：一段', () => {
    expect(formatPages(range(0, 119))).toBe('第 1–120 页');
  });
});

describe('点一款字体翻到哪一页', () => {
  it('当前页就用到它：不动', () => {
    expect(pageToShow([2, 5, 9], 5)).toBeNull();
  });

  it('用到它的页里离当前页最近的一页', () => {
    expect(pageToShow([2, 5, 9], 7)).toBe(9);
    expect(pageToShow([2, 5, 9], 3)).toBe(2);
    expect(pageToShow([40], 0)).toBe(40);
    expect(pageToShow([0, 40], 30)).toBe(40);
  });

  it('前后一样近：取后面的那一页', () => {
    expect(pageToShow([3, 7], 5)).toBe(7);
  });

  it('没有页：不动', () => {
    expect(pageToShow([], 3)).toBeNull();
  });
});
