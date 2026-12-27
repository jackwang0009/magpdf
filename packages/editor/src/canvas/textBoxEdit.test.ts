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

/** 平常的编辑框是 `<textarea>`（有框又有首行缩进时才是可编辑的 `<div>`）。 */
const area = (field: TextBoxField) => field.element as HTMLTextAreaElement;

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
    area(field).value = '第一行\r\n第二行\r第三行';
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
    area(field).value = 'x';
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
    expect(area(field).selectionStart).toBe(6);
    area(field).setSelectionRange(2, 2);
    field.focus(false);
    expect(area(field).selectionStart).toBe(2);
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

  it('深色的字（默认的黑色）编辑框是白底；浅色的字另记一类，“白”那一档换深底', () => {
    const { field } = create('abc');
    const paper = () => field.element.classList.contains('mg-canvas-text-paper');
    const light = () => field.element.classList.contains('mg-canvas-text-light-ink');
    expect(paper()).toBe(false);
    expect(light()).toBe(false);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', color: '#000000' });
    expect(paper()).toBe(true);
    expect(light()).toBe(false);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', color: '#ffcc00' });
    expect(paper()).toBe(false);
    expect(light()).toBe(true);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left', color: '#2244aa' });
    expect(paper()).toBe(true);
    expect(light()).toBe(false);
    field.setFormat({ fontPx: 16, linePx: 19.2, align: 'left' });
    expect(paper()).toBe(false);
    expect(light()).toBe(false);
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

describe('TextBoxField：字距和首行缩进', () => {
  function create(value: string, wrapped = false) {
    const container = document.createElement('div');
    document.body.append(container);
    const field = new TextBoxField(container, '测试', value, wrapped);
    return { container, field };
  }

  const format = { fontPx: 20, linePx: 24, align: 'left' } as const;

  it('没有框：字距加在每个字后面；缩进让在左内边距里，每一行都缩进，框跟着加宽', () => {
    const { container, field } = create('abcd\nab');
    field.setFormat({ ...format, trackingPx: 4, indentPx: 30 });
    field.fit(1000);
    const style = field.element.style;
    expect(field.element.tagName).toBe('TEXTAREA');
    expect(style.letterSpacing).toBe('4px');
    expect(style.paddingLeft).toBe('33px');
    expect(style.paddingRight).toBe('5px');
    // jsdom 里按估的：abcd 4 × 11 px 加 4 个字距，左右边框内边距和给光标留的 10，再加缩进 30
    expect(parseFloat(style.width)).toBeCloseTo(44 + 16 + 10 + 30, 6);
    expect(container.querySelector<HTMLElement>('.mg-canvas-text-probe')!.style.letterSpacing).toBe(
      '4px',
    );
    // 都是 0：和没有这两项一样
    field.setFormat(format);
    field.fit(1000);
    expect([style.letterSpacing, style.paddingLeft, style.paddingRight]).toEqual(['', '', '5px']);
    expect(parseFloat(style.width)).toBeCloseTo(44 + 10, 6);
  });

  it('没有框：负字距时最后一个字伸出去一点，右边多留出来，原来的字盖得住', () => {
    const { field } = create('abcd');
    field.setFormat({ ...format, trackingPx: -3 });
    // 原来的外框 41 px（引擎量的，最后一个字后面没有字距）
    field.fit(1000, { width: 41, height: 24 });
    expect(field.element.style.paddingRight).toBe('8px');
    // 文字区 max(44 - 12, 2 em = 40, 41 - 3 = 38) = 40，加内外边距 10 和负字距的 3
    expect(parseFloat(field.element.style.width)).toBeCloseTo(40 + 10 + 3, 6);
  });

  it('有框：字距时文字区宽出一个字距（浏览器最后一个字后面也加），框的总宽不变或只多出多的部分', () => {
    const { field } = create('abc', true);
    field.setFormat({ ...format, trackingPx: 2 });
    field.fitWrapped(100, 24);
    expect(field.element.style.paddingRight).toBe('1px');
    expect(parseFloat(field.element.style.width)).toBe(102 + 3 + 1 + 2);
    field.setFormat({ ...format, trackingPx: -2 });
    field.fitWrapped(100, 24);
    expect(field.element.style.paddingRight).toBe('5px');
    expect(parseFloat(field.element.style.width)).toBe(98 + 3 + 5 + 2);
    field.setFormat(format);
    field.fitWrapped(100, 24);
    expect(field.element.style.paddingRight).toBe('');
    expect(parseFloat(field.element.style.width)).toBe(108);
  });

  it('有框又有首行缩进：换成可编辑的 div，每一段缩进；字、监听、出错标记带过去，去掉缩进换回来', () => {
    const { container, field } = create('第一段\n第二段', true);
    const inputs = vi.fn();
    field.listen('input', inputs);
    field.element.setAttribute('aria-invalid', 'true');
    field.element.title = '不能收';
    field.setFormat({ ...format, indentPx: 40 });
    const rich = field.element;
    expect(rich.tagName).toBe('DIV');
    expect(rich.getAttribute('contenteditable')).toBe('plaintext-only');
    expect(rich.getAttribute('role')).toBe('textbox');
    expect(rich.getAttribute('aria-multiline')).toBe('true');
    expect(rich.getAttribute('aria-label')).toBe('测试');
    expect(rich.getAttribute('aria-invalid')).toBe('true');
    expect(rich.title).toBe('不能收');
    expect(rich.className).toBe('mg-canvas-text-edit mg-canvas-text-box mg-canvas-text-wrap');
    expect(rich.style.textIndent).toBe('40px each-line');
    expect(container.querySelector<HTMLElement>('.mg-canvas-text-probe')!.style.textIndent).toBe(
      '40px each-line',
    );
    expect(container.querySelectorAll('textarea')).toHaveLength(0);
    expect(field.value).toBe('第一段\n第二段');
    rich.dispatchEvent(new Event('input'));
    expect(inputs).toHaveBeenCalledTimes(1);

    // 量不出（jsdom）时估高：缩进占第一行的地方，这两段各还是一行
    field.fitWrapped(200, 0);
    expect(parseFloat(rich.style.height)).toBeCloseTo(2 * 24 + 2 * TEXT_BOX_BORDER, 6);
    field.fitWrapped(80, 0);
    expect(parseFloat(rich.style.height)).toBeCloseTo(4 * 24 + 2 * TEXT_BOX_BORDER, 6);

    field.setFormat(format);
    expect(field.element.tagName).toBe('TEXTAREA');
    expect(area(field).value).toBe('第一段\n第二段');
    expect(field.element.style.textIndent).toBe('');
    field.element.dispatchEvent(new Event('input'));
    expect(inputs).toHaveBeenCalledTimes(2);
    field.destroy();
    expect(container.children).toHaveLength(0);
  });

  it('可编辑 div 里的字：结尾占位的换行读的时候去掉，本来就以换行结尾的不丢', () => {
    const { field } = create('a\n', true);
    field.setFormat({ ...format, indentPx: 10 });
    expect(field.element.textContent).toBe('a\n\n');
    expect(field.value).toBe('a\n');
    field.element.textContent = 'ab\ncd';
    expect(field.value).toBe('ab\ncd');
    field.element.textContent = '';
    expect(field.value).toBe('');
  });

  it('换元素时编辑框没有焦点不抢焦点，拿回焦点时光标还在原处', () => {
    const { field } = create('abcdef', true);
    field.focus();
    area(field).setSelectionRange(2, 4);
    const other = document.createElement('input');
    document.body.append(other);
    other.focus();
    field.setFormat({ ...format, indentPx: 40 });
    expect(document.activeElement).toBe(other);
    field.focus(false);
    expect(document.activeElement).toBe(field.element);
    const selection = window.getSelection()!;
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([2, 4]);
    // 换回 textarea 时选区一起带回去
    field.setFormat(format);
    expect([area(field).selectionStart, area(field).selectionEnd]).toEqual([2, 4]);
  });
});
