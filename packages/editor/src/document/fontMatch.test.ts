import type { SystemFont } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import {
  findSystemFont,
  fontHasStyle,
  matchPdfFont,
  searchFonts,
  stripSubsetPrefix,
  styleAfterFontChange,
} from './fontMatch';

function font(family: string, aliases: string[], extra: Partial<SystemFont> = {}): SystemFont {
  return { family, aliases, embeddable: true, cjk: false, bold: true, italic: true, ...extra };
}

const FONTS: readonly SystemFont[] = [
  font('微软雅黑', ['Microsoft YaHei', 'MicrosoftYaHei'], { cjk: true, italic: false }),
  font('宋体', ['SimSun', 'NSimSun'], { cjk: true, bold: false, italic: false }),
  font('Arial', []),
  font('Times New Roman', []),
  font('Courier New', []),
];

describe('PDF 字体名：去掉子集前缀', () => {
  it('六个大写字母加加号是子集前缀；别的加号、小写字母的不动', () => {
    expect(stripSubsetPrefix('ABCDEF+ArialMT')).toBe('ArialMT');
    expect(stripSubsetPrefix('  ABCDEF+Arial-BoldMT ')).toBe('Arial-BoldMT');
    expect(stripSubsetPrefix('Arial')).toBe('Arial');
    expect(stripSubsetPrefix('abcdef+Arial')).toBe('abcdef+Arial');
    expect(stripSubsetPrefix('ABCDE+Arial')).toBe('ABCDE+Arial');
  });
});

describe('按名字找系统字体', () => {
  it('族名、别名都认，不分大小写；对不上、空名字是 undefined', () => {
    expect(findSystemFont('arial', FONTS)?.family).toBe('Arial');
    expect(findSystemFont('SIMSUN', FONTS)?.family).toBe('宋体');
    expect(findSystemFont('microsoft yahei', FONTS)?.family).toBe('微软雅黑');
    expect(findSystemFont('宋体', FONTS)?.family).toBe('宋体');
    expect(findSystemFont('Helvetica', FONTS)).toBeUndefined();
    expect(findSystemFont('  ', FONTS)).toBeUndefined();
  });

  it('组件参数里存的族名按原样比，不吞空格和连字符（和引擎认族名的办法一样）', () => {
    expect(findSystemFont('TimesNewRoman', FONTS)).toBeUndefined();
    expect(findSystemFont('Times New Roman', FONTS)?.family).toBe('Times New Roman');
  });
});

describe('字体下拉里搜索', () => {
  it('按族名和别名找，不分大小写，保持引擎排好的顺序', () => {
    expect(searchFonts(FONTS, 'new').map((f) => f.family)).toEqual([
      'Times New Roman',
      'Courier New',
    ]);
    expect(searchFonts(FONTS, 'yahei').map((f) => f.family)).toEqual(['微软雅黑']);
    expect(searchFonts(FONTS, 'SIM').map((f) => f.family)).toEqual(['宋体']);
    expect(searchFonts(FONTS, '雅黑').map((f) => f.family)).toEqual(['微软雅黑']);
  });

  it('输入是空的（或者只有空格）时原样返回；没有对得上的是空列表', () => {
    expect(searchFonts(FONTS, '')).toBe(FONTS);
    expect(searchFonts(FONTS, '   ')).toBe(FONTS);
    expect(searchFonts(FONTS, 'zzz')).toEqual([]);
  });
});

describe('PDF 字体名对系统字体', () => {
  const match = (name: string) => {
    const found = matchPdfFont(name, FONTS);
    return found && { family: found.font.family, bold: found.bold, italic: found.italic };
  };

  it('ABCDEF+ArialMT：去掉子集前缀和 MT，对上 Arial，粗体斜体都没有', () => {
    expect(match('ABCDEF+ArialMT')).toEqual({ family: 'Arial', bold: false, italic: false });
    expect(match('Arial')).toEqual({ family: 'Arial', bold: false, italic: false });
  });

  it('Arial-BoldMT、Arial,Bold、Arial-BoldItalicMT：样式后缀拆出来，推断粗体斜体', () => {
    expect(match('Arial-BoldMT')).toEqual({ family: 'Arial', bold: true, italic: false });
    expect(match('ABCDEF+Arial,Bold')).toEqual({ family: 'Arial', bold: true, italic: false });
    expect(match('Arial-ItalicMT')).toEqual({ family: 'Arial', bold: false, italic: true });
    expect(match('Arial-BoldItalicMT')).toEqual({ family: 'Arial', bold: true, italic: true });
    expect(match('Arial,BoldItalic')).toEqual({ family: 'Arial', bold: true, italic: true });
    expect(match('Arial-Oblique')).toEqual({ family: 'Arial', bold: false, italic: true });
  });

  it('TimesNewRomanPS-ItalicMT：族名里的空格、PS、MT 都不挡', () => {
    expect(match('TimesNewRomanPS-ItalicMT')).toEqual({
      family: 'Times New Roman',
      bold: false,
      italic: true,
    });
    expect(match('TimesNewRomanPSMT')).toEqual({
      family: 'Times New Roman',
      bold: false,
      italic: false,
    });
    expect(match('TimesNewRomanPS-BoldMT')).toEqual({
      family: 'Times New Roman',
      bold: true,
      italic: false,
    });
    expect(match('CourierNewPSMT')).toEqual({
      family: 'Courier New',
      bold: false,
      italic: false,
    });
  });

  it('SimSun 是宋体的别名；MicrosoftYaHei-Bold 是微软雅黑的粗体；大小写不论', () => {
    expect(match('SimSun')).toEqual({ family: '宋体', bold: false, italic: false });
    expect(match('simsun')).toEqual({ family: '宋体', bold: false, italic: false });
    expect(match('MicrosoftYaHei-Bold')).toEqual({ family: '微软雅黑', bold: true, italic: false });
    expect(match('Microsoft YaHei Bold')).toEqual({
      family: '微软雅黑',
      bold: true,
      italic: false,
    });
  });

  it('名字末尾直接连着样式词（ArialBold）也认', () => {
    expect(match('ArialBold')).toEqual({ family: 'Arial', bold: true, italic: false });
    expect(match('ArialBoldItalicMT')).toEqual({ family: 'Arial', bold: true, italic: true });
  });

  it('对不上的返回 null：系统里没有的字体、样式词之外的后缀、空名字', () => {
    expect(match('Helvetica')).toBeNull();
    expect(match('ABCDEF+Calibri-Bold')).toBeNull();
    expect(match('Arial-Black')).toBeNull();
    expect(match('Arial-Narrow')).toBeNull();
    expect(match('')).toBeNull();
    expect(match('ABCDEF+')).toBeNull();
    expect(matchPdfFont('Arial', [])).toBeNull();
  });
});

describe('换字体时粗体、斜体怎么办', () => {
  it('新字体没有的样式关掉，有的留着', () => {
    const [yahei, simsun, arial] = [FONTS[0]!, FONTS[1]!, FONTS[2]!];
    expect(styleAfterFontChange(yahei, { bold: true, italic: true })).toEqual({
      bold: true,
      italic: false,
    });
    expect(styleAfterFontChange(simsun, { bold: true, italic: true })).toEqual({
      bold: false,
      italic: false,
    });
    expect(styleAfterFontChange(arial, { bold: true, italic: false })).toEqual({
      bold: true,
      italic: false,
    });
  });

  it('换成“自动”或者对不上系统字体的名字（不知道有没有）：原样留着', () => {
    expect(styleAfterFontChange(undefined, { bold: true, italic: true })).toEqual({
      bold: true,
      italic: true,
    });
  });

  it('fontHasStyle 读族有没有粗体、斜体', () => {
    expect(fontHasStyle(FONTS[1]!, 'bold')).toBe(false);
    expect(fontHasStyle(FONTS[0]!, 'bold')).toBe(true);
    expect(fontHasStyle(FONTS[0]!, 'italic')).toBe(false);
  });
});
