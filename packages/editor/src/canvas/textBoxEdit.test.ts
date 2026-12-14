// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ENGINE_ASCENT_CJK,
  ENGINE_ASCENT_LATIN,
  TEXT_BOX_BORDER,
  TEXT_BOX_FONT,
  TextBoxField,
  boxFontFamily,
  engineAscentEm,
  estimateBaselineOffset,
  isDarkColor,
} from './textBoxEdit';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** jsdom 会把字体族里不必加引号的名字去掉引号：设成同一个值再读回来，和元素上读回来的比。 */
function cssFamily(family: string): string {
  const probe = document.createElement('div');
  probe.style.fontFamily = family;
  return probe.style.fontFamily;
}

describe('编辑框的第一行基线', () => {
  it('估算和 Edge 里量到的一致（Arial、行高 1.2 倍，字号 8 到 40 px）', () => {
    // [字号 px, 量到的基线离行顶多少 px]：用无头 Edge 把零尺寸的行内块放在行尾量出来的，墨迹底也是这个数
    const measured: readonly (readonly [number, number])[] = [
      [8, 7],
      [10, 9],
      [12, 11],
      [13.333, 12],
      [14.667, 13],
      [16, 15],
      [17.6, 16],
      [20, 19],
      [24, 22],
      [32, 30],
      [40, 38],
      [64, 60],
    ];
    for (const [fontPx, baseline] of measured) {
      expect(estimateBaselineOffset(fontPx, fontPx * 1.2)).toBe(baseline);
    }
  });
});

describe('引擎生成的“文本”组件：框顶在第一行基线之上多少个字号', () => {
  it('第一行全是 ASCII（或空白）取大写字母的高，有中文取黑体字形的高', () => {
    expect(engineAscentEm('Hello')).toBe(ENGINE_ASCENT_LATIN);
    expect(engineAscentEm('BL NO. 0042\n提单号')).toBe(ENGINE_ASCENT_LATIN);
    expect(engineAscentEm('提单号')).toBe(ENGINE_ASCENT_CJK);
    expect(engineAscentEm('No. 提单号\nHello')).toBe(ENGINE_ASCENT_CJK);
    expect(engineAscentEm('Café')).toBe(ENGINE_ASCENT_CJK);
  });

  it('第一行是空白的：引擎不给它画字，按 ASCII 算；换行符 \\r\\n 也认', () => {
    expect(engineAscentEm('\n提单号')).toBe(ENGINE_ASCENT_LATIN);
    expect(engineAscentEm('  　 \n提单号')).toBe(ENGINE_ASCENT_LATIN);
    expect(engineAscentEm('Hello\r\n提单号')).toBe(ENGINE_ASCENT_LATIN);
    expect(engineAscentEm('提单号\r\nHello')).toBe(ENGINE_ASCENT_CJK);
    expect(engineAscentEm('')).toBe(ENGINE_ASCENT_LATIN);
  });
});

describe('TextBoxField：多行编辑框的 DOM', () => {
  function create(value = '') {
    const container = document.createElement('div');
    document.body.append(container);
    const field = new TextBoxField(container, '测试', value);
    return { container, field };
  }

  it('文字区和量具都放进容器；销毁时一起拿走', () => {
    const { container, field } = create('abc');
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(container.querySelector('.mg-canvas-text-probe')).not.toBeNull();
    expect(field.element.className).toBe('mg-canvas-text-edit mg-canvas-text-box');
    expect(field.element.getAttribute('aria-label')).toBe('测试');
    field.destroy();
    expect(container.children).toHaveLength(0);
  });

  it('value 把换行统一成 \\n', () => {
    const { field } = create();
    field.element.value = '第一行\r\n第二行\r第三行';
    expect(field.value).toBe('第一行\n第二行\n第三行');
  });

  it('没有版面（jsdom）：基线按公式估，宽按字数估；框高是行数乘行高加边框', () => {
    const { field } = create('Hello\n你好');
    field.setFormat({ fontPx: 32, linePx: 38.4, align: 'center' });
    expect(field.baselineOffset).toBe(30);
    field.fit(1000);
    const style = field.element.style;
    expect(style.fontSize).toBe('32px');
    expect(style.lineHeight).toBe('38.4px');
    expect(style.textAlign).toBe('center');
    expect(parseFloat(style.height)).toBeCloseTo(2 * 38.4 + 2 * TEXT_BOX_BORDER, 6);
    // “你好”2 个 em = 64 px，比 “Hello” 的 88 px 窄；最长的是 Hello：88 + 边框内边距和给光标留的 10
    expect(parseFloat(style.width)).toBeCloseTo(88 + 10, 6);
    // 靠右多留一块给光标，字区宽度正好是最长一行
    expect(style.paddingRight).toBe('5px');
  });

  it('有版面：基线、字宽都量真的；量出来对不上（行高不是设的那个）就退回估算', () => {
    const { container, field } = create('Hello');
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left' });
    const rect = (top: number, height: number, width: number): DOMRect =>
      new DOMRect(0, top, width, height);
    const probe = container.querySelector('.mg-canvas-text-probe');
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      // 零尺寸的行内块：底在基线上，量出来是 15；其余（整条量具）和设的行高一样高，宽 50
      function (this: HTMLElement) {
        return this.parentElement === probe ? rect(15, 0, 0) : rect(0, 19.2, 50);
      } as unknown as () => DOMRect,
    );
    expect(field.baselineOffset).toBe(15);
    field.fit(1000);
    expect(parseFloat(field.element.style.width)).toBeCloseTo(50 + 10, 6);

    // 同一个字号、行高只量一次
    const calls = spy.mock.calls.length;
    expect(field.baselineOffset).toBe(15);
    expect(spy.mock.calls.length).toBe(calls);

    // 量具的高度对不上（比如别的测试把 getBoundingClientRect 整个换了）：用公式
    field.setFormat({ fontPx: 20, linePx: 24, align: 'left' });
    spy.mockImplementation(() => new DOMRect(0, 0, 800, 600));
    expect(field.baselineOffset).toBe(estimateBaselineOffset(20, 24));
  });

  it('超过容器的宽度时封顶；内容变短、框撑大时把滚走的字滚回来', () => {
    const { field } = create('x'.repeat(100));
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left' });
    field.fit(200);
    expect(parseFloat(field.element.style.width)).toBe(200);
    field.element.value = 'x';
    field.element.scrollTop = 7;
    field.element.scrollLeft = 7;
    field.fit(200);
    // jsdom 里 scrollTop、scrollLeft 是可写的普通属性：滚回 0
    expect(field.element.scrollTop).toBe(0);
    expect(field.element.scrollLeft).toBe(0);
  });

  it('focus：默认光标放最后；focus(false) 不动光标', () => {
    const { field } = create('abcdef');
    field.focus();
    expect(document.activeElement).toBe(field.element);
    expect(field.element.selectionStart).toBe(6);
    field.element.setSelectionRange(2, 2);
    field.focus(false);
    expect(field.element.selectionStart).toBe(2);
  });

  it('没给字体：用现在的后备字体；选了具体字体：那个族名排第一，后面还是后备字体', () => {
    const { container, field } = create('abc');
    const probe = container.querySelector<HTMLElement>('.mg-canvas-text-probe')!;
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left' });
    expect(field.element.style.fontFamily).toBe(cssFamily(TEXT_BOX_FONT));
    expect(boxFontFamily('')).toBe(TEXT_BOX_FONT);
    expect(boxFontFamily('Segoe Script')).toBe(`"Segoe Script", ${TEXT_BOX_FONT}`);
    // 族名里有引号也安全
    expect(boxFontFamily('A"B')).toBe(`"A\\"B", ${TEXT_BOX_FONT}`);

    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', family: '黑体' });
    const family = field.element.style.fontFamily;
    expect(family).toContain('黑体');
    expect(family.indexOf('黑体')).toBeLessThan(family.indexOf('Arial'));
    expect(family).toContain('Helvetica');
    // 量具和编辑框同字体，量出来的字宽、基线才对得上
    expect(probe.style.fontFamily).toBe(family);
  });

  it('粗体、斜体、颜色照给的；没给粗体斜体就是正常字形', () => {
    const { container, field } = create('abc');
    const probe = container.querySelector<HTMLElement>('.mg-canvas-text-probe')!;
    field.setFormat({
      fontPx: 16,
      linePx: 19.2,
      align: 'left',
      bold: true,
      italic: true,
      color: '#cc0000',
    });
    expect(field.element.style.fontWeight).toBe('bold');
    expect(field.element.style.fontStyle).toBe('italic');
    expect(probe.style.fontWeight).toBe('bold');
    expect(probe.style.fontStyle).toBe('italic');
    expect(field.element.style.color).toBe('rgb(204, 0, 0)');

    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left' });
    expect(field.element.style.fontWeight).toBe('normal');
    expect(field.element.style.fontStyle).toBe('normal');
    expect(field.element.style.color).toBe('');
  });

  it('深色的字（默认的黑色）编辑框是白底，浅色的字留着界面的深色底', () => {
    const { field } = create('abc');
    const paper = () => field.element.classList.contains('mg-canvas-text-paper');
    expect(paper()).toBe(false);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', color: '#000000' });
    expect(paper()).toBe(true);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', color: '#ffcc00' });
    expect(paper()).toBe(false);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', color: '#2244aa' });
    expect(paper()).toBe(true);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left' });
    expect(paper()).toBe(false);
    expect(isDarkColor('#000000')).toBe(true);
    expect(isDarkColor('#ffffff')).toBe(false);
    expect(isDarkColor('黑色')).toBe(false);
  });

  it('量过的基线按字体分开记：换了字体、粗体不会用到别的字体量的值', () => {
    const { container, field } = create('Hello');
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left' });
    const probe = container.querySelector<HTMLElement>('.mg-canvas-text-probe')!;
    const spy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        // 零尺寸的行内块的底：Arial 量出 15，选了的字体量出 17；整条量具和设的行高一样高
        if (this.parentElement === probe) {
          return new DOMRect(0, probe.style.fontFamily.includes('Segoe') ? 17 : 15, 0, 0);
        }
        return new DOMRect(0, 0, 50, 19.2);
      } as unknown as () => DOMRect);
    expect(field.baselineOffset).toBe(15);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', family: 'Segoe Script' });
    expect(field.baselineOffset).toBe(17);
    // 换回去：各自记着的还在，不用再量
    const calls = spy.mock.calls.length;
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left' });
    expect(field.baselineOffset).toBe(15);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', family: 'Segoe Script' });
    expect(field.baselineOffset).toBe(17);
    expect(spy.mock.calls.length).toBe(calls);
  });
});
