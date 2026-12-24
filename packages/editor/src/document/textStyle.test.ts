import { describe, expect, it } from 'vitest';
import { componentDefaults, TEXT_SIZE_DEFAULT } from './components';
import {
  newTextValues,
  sameTextStyle,
  shownSubstitutedChars,
  SUBSTITUTED_CHARS_SHOWN,
  TEXT_INDENT_MAX,
  TEXT_INDENT_STEP_MM,
  TEXT_LINE_HEIGHT_MAX,
  TEXT_LINE_HEIGHT_MIN,
  TEXT_LINE_HEIGHT_STEP,
  TEXT_STYLE_DEFAULT,
  TEXT_TRACKING_MAX,
  TEXT_TRACKING_MIN,
  TEXT_TRACKING_STEP,
  textStyleOf,
  textStyleValues,
} from './textStyle';

describe('文本组件的样式', () => {
  it('默认样式就是参数定义里的默认值：自动字体、不加粗不倾斜、黑色、靠左、行距 1.2、不加字距不缩进', () => {
    expect(TEXT_STYLE_DEFAULT).toEqual({
      font: '',
      bold: false,
      italic: false,
      size: TEXT_SIZE_DEFAULT,
      color: '#000000',
      align: 'left',
      lineHeight: 1.2,
      tracking: 0,
      indent: 0,
    });
    expect(textStyleOf(componentDefaults('text'))).toEqual(TEXT_STYLE_DEFAULT);
  });

  it('参数里给了的用给了的，没给的、写得不对的用默认值；颜色规整成小写 #rrggbb', () => {
    expect(
      textStyleOf({
        content: 'x',
        size: 20,
        color: '#AA3300',
        extra: { font: ' Arial ', bold: true, italic: true, align: 'right', lineHeight: 1.5 },
      }),
    ).toEqual({
      font: 'Arial',
      bold: true,
      italic: true,
      size: 20,
      color: '#aa3300',
      align: 'right',
      lineHeight: 1.5,
      tracking: 0,
      indent: 0,
    });
    expect(
      textStyleOf({
        content: 'x',
        size: 12,
        color: '红色',
        extra: {
          font: 5,
          bold: 'yes',
          align: 'justify',
          lineHeight: -1,
          tracking: 'x',
          indent: -3,
        },
      }),
    ).toEqual(TEXT_STYLE_DEFAULT);
    const spaced = textStyleOf({ content: 'x', size: 12, extra: { tracking: -50, indent: 28.35 } });
    expect([spaced.tracking, spaced.indent]).toEqual([-50, 28.35]);
  });

  it('行距的范围照参数定义，上下键一次走 0.1', () => {
    expect([TEXT_LINE_HEIGHT_MIN, TEXT_LINE_HEIGHT_MAX]).toEqual([0.8, 3]);
    expect(TEXT_LINE_HEIGHT_STEP).toBe(0.1);
  });

  it('字距、缩进的范围照参数定义：-200–500 千分之一字号、0–100 mm；上下键走 10 和 1 mm', () => {
    expect([TEXT_TRACKING_MIN, TEXT_TRACKING_MAX, TEXT_TRACKING_STEP]).toEqual([-200, 500, 10]);
    expect(TEXT_INDENT_MAX).toBeCloseTo((100 * 72) / 25.4, 9);
    expect(TEXT_INDENT_STEP_MM).toBe(1);
  });

  it('两份样式一样不一样：九项都比', () => {
    expect(sameTextStyle(TEXT_STYLE_DEFAULT, { ...TEXT_STYLE_DEFAULT })).toBe(true);
    for (const change of [
      { font: 'Arial' },
      { bold: true },
      { italic: true },
      { size: 13 },
      { color: '#ff0000' },
      { align: 'center' as const },
      { lineHeight: 1.3 },
      { tracking: 10 },
      { indent: 10 },
    ]) {
      expect(sameTextStyle(TEXT_STYLE_DEFAULT, { ...TEXT_STYLE_DEFAULT, ...change })).toBe(false);
    }
  });
});

describe('样式换成组件参数', () => {
  it('只放给了的项：字号、颜色在外面，字体、粗斜体、对齐、行距、字距、缩进在 extra 里', () => {
    expect(textStyleValues({ size: 20 })).toEqual({ size: 20 });
    expect(textStyleValues({ color: '#ff0000' })).toEqual({ color: '#ff0000' });
    expect(textStyleValues({ font: 'Arial', bold: false })).toEqual({
      extra: { font: 'Arial', bold: false },
    });
    expect(textStyleValues({ align: 'center', lineHeight: 1.5 })).toEqual({
      extra: { align: 'center', lineHeight: 1.5 },
    });
    expect(textStyleValues({ tracking: 100 })).toEqual({ extra: { tracking: 100 } });
    expect(textStyleValues({ indent: 0 })).toEqual({ extra: { indent: 0 } });
    expect(textStyleValues({})).toEqual({});
  });

  it('“自动”是空字符串，也要发出去（从具体字体改回自动）', () => {
    expect(textStyleValues({ font: '' })).toEqual({ extra: { font: '' } });
  });
});

describe('新建文字的参数', () => {
  it('样式都是默认值：只带内容和字号，别的不带', () => {
    expect(newTextValues('提单号', TEXT_STYLE_DEFAULT)).toEqual({ content: '提单号', size: 12 });
    expect(Object.keys(newTextValues('x', { ...TEXT_STYLE_DEFAULT, size: 20 }))).toEqual([
      'content',
      'size',
    ]);
  });

  it('不是默认值的项带上：颜色在外面，字体、粗斜体、对齐、行距、字距、缩进在 extra 里', () => {
    expect(
      newTextValues('x', {
        font: '黑体',
        bold: true,
        italic: false,
        size: 18,
        color: '#ff0000',
        align: 'center',
        lineHeight: 1.5,
        tracking: 200,
        indent: 28.35,
      }),
    ).toEqual({
      content: 'x',
      size: 18,
      color: '#ff0000',
      extra: {
        font: '黑体',
        bold: true,
        align: 'center',
        lineHeight: 1.5,
        tracking: 200,
        indent: 28.35,
      },
    });
  });
});

describe('“字体已替换”里写出的字', () => {
  it(`最多 ${SUBSTITUTED_CHARS_SHOWN} 个，刚好这么多不加“等”`, () => {
    expect(shownSubstitutedChars('')).toBe('');
    expect(shownSubstitutedChars('甲乙丙')).toBe('甲乙丙');
    expect(shownSubstitutedChars('甲乙丙丁戊己庚辛壬癸')).toBe('甲乙丙丁戊己庚辛壬癸');
  });

  it('多了截到前 10 个，后面加“等”；按字数算，一个占两个 UTF-16 单元的字不拆开', () => {
    expect(shownSubstitutedChars('甲乙丙丁戊己庚辛壬癸子')).toBe('甲乙丙丁戊己庚辛壬癸等');
    const rare = Array.from({ length: 11 }, (_, i) => String.fromCodePoint(0x20000 + i)).join('');
    expect(rare.length).toBe(22);
    expect(shownSubstitutedChars(rare)).toBe(`${rare.slice(0, 20)}等`);
  });
});
