import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import {
  buildSeamRequest,
  defaultSeamFields,
  evaluateSeamForm,
  formatPageList,
  mmText,
  resolveSeamPages,
} from './seamSeal';
import type { SeamFormFields } from './seamSeal';

const A4 = { width: 595.28, height: 841.89 };

function pagesOf(count: number, size = A4) {
  return Array.from({ length: count }, () => size);
}

/** 默认填法（5 页的文档）上改几项。 */
function fields(extra: Partial<SeamFormFields> = {}): SeamFormFields {
  return { ...defaultSeamFields(5, []), ...extra };
}

describe('骑缝章：页码写成文字', () => {
  it('页序号写成页码，连着的页合成一段', () => {
    expect(formatPageList([])).toBe('');
    expect(formatPageList([0])).toBe('1');
    expect(formatPageList([0, 1, 2, 4])).toBe('1-3, 5');
    expect(formatPageList([1, 3, 5])).toBe('2, 4, 6');
    expect(formatPageList([7, 8])).toBe('8-9');
  });
});

describe('骑缝章：打开对话框时填什么', () => {
  it('没选页：全部页；盖在右边，印章宽 40 mm，上下居中，距页面顶部 20 mm 备着', () => {
    expect(defaultSeamFields(10, [])).toEqual({
      rangeMode: 'all',
      rangeText: '',
      edge: 'right',
      width: '40',
      centered: true,
      top: '20',
    });
  });

  it('页面面板里选了不止一页：填选中的页；只选了一页不算', () => {
    expect(defaultSeamFields(10, [2, 3, 5])).toMatchObject({
      rangeMode: 'custom',
      rangeText: '3-4, 6',
    });
    expect(defaultSeamFields(10, [4])).toMatchObject({ rangeMode: 'all', rangeText: '' });
    // 不在文档里的页序号不算
    expect(defaultSeamFields(10, [9, 12])).toMatchObject({ rangeMode: 'all' });
  });

  it('文档超过一次能盖的 200 页：默认改成页码范围 1-200；选了页的话仍然用选的', () => {
    expect(defaultSeamFields(300, [])).toMatchObject({ rangeMode: 'custom', rangeText: '1-200' });
    expect(defaultSeamFields(300, [1, 2])).toMatchObject({ rangeMode: 'custom', rangeText: '2-3' });
    expect(defaultSeamFields(200, [])).toMatchObject({ rangeMode: 'all' });
  });
});

describe('骑缝章：解出要盖的页', () => {
  it('全部页：页序号从 0 到最后一页', () => {
    expect(resolveSeamPages('all', '', 4)).toEqual({ ok: true, pages: [0, 1, 2, 3] });
  });

  it('页码范围：去掉重复的，按页面先后排，倒着写的范围也行，全角的数字也认', () => {
    expect(resolveSeamPages('custom', '3, 1-2, 2', 5)).toEqual({ ok: true, pages: [0, 1, 2] });
    expect(resolveSeamPages('custom', '5-3', 5)).toEqual({ ok: true, pages: [2, 3, 4] });
    expect(resolveSeamPages('custom', '１－３', 5)).toEqual({ ok: true, pages: [0, 1, 2] });
  });

  it('少于两页：骑缝章没法跨页', () => {
    const problem = { ok: false, problem: t.seam.problems.tooFew };
    expect(resolveSeamPages('custom', '2', 5)).toEqual(problem);
    expect(resolveSeamPages('custom', '2, 2', 5)).toEqual(problem);
    expect(resolveSeamPages('all', '', 1)).toEqual(problem);
  });

  it('多于一次能盖的 200 页：说选了多少页；正好 200 页可以', () => {
    expect(resolveSeamPages('custom', '1-250', 300)).toEqual({
      ok: false,
      problem: format(t.seam.problems.tooMany, { max: 200, n: 250 }),
    });
    expect(resolveSeamPages('all', '', 250)).toMatchObject({ ok: false });
    expect(resolveSeamPages('custom', '1-200', 300)).toMatchObject({ ok: true });
  });

  it('没写、写得不对、超出文档的页码：给出能直接显示的原因，没写的用自己的说法', () => {
    expect(resolveSeamPages('custom', '  ', 5)).toEqual({
      ok: false,
      problem: t.seam.problems.rangeEmpty,
    });
    expect(resolveSeamPages('custom', '1-x', 5)).toEqual({
      ok: false,
      problem: format(t.print.problems.rangeSyntax, { text: '1-x' }),
    });
    expect(resolveSeamPages('custom', '1-9', 5)).toEqual({
      ok: false,
      problem: format(t.print.problems.rangeOutside, { n: '9', total: 5 }),
    });
  });
});

describe('骑缝章：查一遍填的东西', () => {
  it('默认的填法在 5 页的文档上没有问题：每条 8 mm，不提醒', () => {
    const plan = evaluateSeamForm(fields(), pagesOf(5), null);
    expect(plan).toEqual({
      pages: [0, 1, 2, 3, 4],
      widthMm: 40,
      topMm: null,
      stripMm: 8,
      narrow: false,
      heightMm: null,
      problems: {},
      ok: true,
    });
  });

  it('印章宽度要在 20–100 mm 之间，两头都包括；不是数也不行，全角数字认', () => {
    const wrong = format(t.seam.problems.width, { min: 20, max: 100 });
    for (const width of ['19.9', '100.1', '', 'abc', '-5', '0']) {
      const plan = evaluateSeamForm(fields({ width }), pagesOf(5), null);
      expect(plan.problems.width, width).toBe(wrong);
      expect(plan.ok).toBe(false);
      expect(plan.widthMm).toBeNull();
      expect(plan.stripMm).toBeNull();
    }
    for (const [width, mm] of [
      ['20', 20],
      ['100', 100],
      ['55.5', 55.5],
      ['８０', 80],
    ] as const) {
      const plan = evaluateSeamForm(fields({ width }), pagesOf(5), null);
      expect(plan.ok, width).toBe(true);
      expect(plan.widthMm).toBe(mm);
    }
  });

  it('距页面顶部：上下居中时不看；不勾居中时要是不小于 0 的数', () => {
    expect(evaluateSeamForm(fields({ centered: true, top: 'abc' }), pagesOf(5), null).ok).toBe(
      true,
    );
    for (const top of ['-1', 'abc', '']) {
      const plan = evaluateSeamForm(fields({ centered: false, top }), pagesOf(5), null);
      expect(plan.problems.top, top).toBe(t.seam.problems.top);
      expect(plan.ok).toBe(false);
    }
    expect(evaluateSeamForm(fields({ centered: false, top: '0' }), pagesOf(5), null).topMm).toBe(0);
    expect(evaluateSeamForm(fields({ centered: false, top: '12.5' }), pagesOf(5), null).topMm).toBe(
      12.5,
    );
    expect(evaluateSeamForm(fields({ centered: true }), pagesOf(5), null).topMm).toBeNull();
  });

  it('页码不对：没有页、没有每条的宽度，也不能盖', () => {
    const plan = evaluateSeamForm(
      fields({ rangeMode: 'custom', rangeText: '1' }),
      pagesOf(5),
      null,
    );
    expect(plan.pages).toBeNull();
    expect(plan.stripMm).toBeNull();
    expect(plan.problems.range).toBe(t.seam.problems.tooFew);
    expect(plan.ok).toBe(false);
  });

  it('每条的宽度分三档：1.5 mm 以上没事，0.5–1.5 mm 照样能盖只提醒，不到 0.5 mm 不能盖', () => {
    const at = (count: number) => evaluateSeamForm(fields(), pagesOf(count), null);
    // 40 mm 分 26 条是 1.54 mm
    expect(at(26)).toMatchObject({ ok: true, narrow: false });
    // 27 条是 1.48 mm：提醒
    expect(at(27)).toMatchObject({ ok: true, narrow: true });
    expect(at(27).problems).toEqual({});
    expect(at(27).stripMm).toBeCloseTo(40 / 27, 9);
    // 80 条正好 0.5 mm：还能盖
    expect(at(80)).toMatchObject({ ok: true, narrow: true, stripMm: 0.5 });
    // 81 条不到 0.5 mm：不能盖
    const tooNarrow = at(81);
    expect(tooNarrow.problems.strip).toBe(t.seam.problems.tooNarrow);
    expect(tooNarrow).toMatchObject({ ok: false, narrow: false });
  });

  it('选好印章图片后：最窄的一条按像素列算，平均够宽但有一条只有一列，也不能盖', () => {
    const average = evaluateSeamForm(fields(), pagesOf(80), null);
    expect(average.ok).toBe(true);
    // 83 列分 80 条，最窄的一条只有 1 列：40 × 1 / 83 = 0.48 mm
    const plan = evaluateSeamForm(fields(), pagesOf(80), { pixelWidth: 83, pixelHeight: 10 });
    expect(plan.stripMm).toBe(0.5);
    expect(plan.problems.strip).toBe(t.seam.problems.tooNarrow);
    expect(plan.ok).toBe(false);
  });

  it('图片的像素列比页数还少：切不成这么多条', () => {
    const plan = evaluateSeamForm(fields(), pagesOf(5), { pixelWidth: 4, pixelHeight: 4 });
    expect(plan.problems.strip).toBe(format(t.seam.problems.imageTooSmall, { n: 5 }));
    expect(plan.ok).toBe(false);
    expect(
      evaluateSeamForm(fields(), pagesOf(5), { pixelWidth: 5, pixelHeight: 4 }).problems.strip,
    ).toBeUndefined();
  });

  it('印章的高按图片的高宽比；没选印章（读不出尺寸）时不查高度', () => {
    const plan = evaluateSeamForm(fields(), pagesOf(5), { pixelWidth: 200, pixelHeight: 100 });
    expect(plan.heightMm).toBe(20);
    expect(plan.ok).toBe(true);
    expect(evaluateSeamForm(fields(), pagesOf(5), null).heightMm).toBeNull();
  });

  it('上下居中：印章比最矮的那一页还高，指出是第几页', () => {
    const sizes = [A4, { width: 200, height: 200 }, A4];
    const plan = evaluateSeamForm(fields({ width: '100' }), sizes, {
      pixelWidth: 100,
      pixelHeight: 100,
    });
    expect(plan.heightMm).toBe(100);
    expect(plan.problems.fit).toBe(
      format(t.seam.problems.tooTall, { h: '100.0', n: 2, p: mmText((200 * 25.4) / 72) }),
    );
    expect(plan.ok).toBe(false);
    // 这一页没选上就不管它
    const without = evaluateSeamForm(
      fields({ width: '100', rangeMode: 'custom', rangeText: '1, 3' }),
      sizes,
      { pixelWidth: 100, pixelHeight: 100 },
    );
    expect(without.problems.fit).toBeUndefined();
  });

  it('指定了距页面顶部：加上印章的高伸出了最矮那一页的底边，说清楚两个数', () => {
    const image = { pixelWidth: 100, pixelHeight: 100 };
    const low = evaluateSeamForm(
      fields({ width: '100', centered: false, top: '250' }),
      pagesOf(5),
      image,
    );
    expect(low.problems.fit).toBe(
      format(t.seam.problems.topTooLow, {
        top: '250.0',
        h: '100.0',
        n: 1,
        p: mmText((A4.height * 25.4) / 72),
      }),
    );
    expect(
      evaluateSeamForm(fields({ width: '100', centered: false, top: '150' }), pagesOf(5), image)
        .problems.fit,
    ).toBeUndefined();
  });

  it('毫米保留一位小数', () => {
    expect(mmText(1.538)).toBe('1.5');
    expect(mmText(8)).toBe('8.0');
  });
});

describe('骑缝章：发给修改入口的请求', () => {
  const stamp = { name: '公章.png', data: 'QUJD' };

  it('页序号、印章、边、宽度换成 pt；上下居中时 top 是 null', () => {
    const form = fields({ edge: 'left', width: '50' });
    const request = buildSeamRequest(form, evaluateSeamForm(form, pagesOf(5), null), stamp);
    expect(request).toEqual({
      pages: [0, 1, 2, 3, 4],
      name: '公章.png',
      data: 'QUJD',
      edge: 'left',
      width: mmToPt(50),
      top: null,
    });
  });

  it('指定了距页面顶部：换成 pt；页码按页面先后排好，不是写的先后', () => {
    const form = fields({
      rangeMode: 'custom',
      rangeText: '4, 2-3',
      centered: false,
      top: '30',
    });
    const request = buildSeamRequest(form, evaluateSeamForm(form, pagesOf(5), null), stamp);
    expect(request).toMatchObject({ pages: [1, 2, 3], top: mmToPt(30), edge: 'right' });
  });

  it('有问题的不生成请求', () => {
    const form = fields({ width: '5' });
    expect(buildSeamRequest(form, evaluateSeamForm(form, pagesOf(5), null), stamp)).toBeNull();
  });
});
