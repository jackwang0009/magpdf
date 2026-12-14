import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import {
  DEFAULT_BLANK_FIELDS,
  PAPER_CHOICES,
  PAPER_PRESETS,
  blankSource,
  blankSummary,
  checkBlank,
  chooseOrientation,
  choosePaper,
  editPages,
  editSide,
  mmText,
  previewSize,
} from './blankPage';
import type { BlankFields } from './blankPage';

function fields(patch: Partial<BlankFields>): BlankFields {
  return { ...DEFAULT_BLANK_FIELDS, ...patch };
}

/** 自定义纸张，宽、高是输入框里的文字 */
function custom(width: string, height: string, pages = '1'): BlankFields {
  return choosePaper(fields({ width, height, pages }), 'custom');
}

describe('新建空白文档：尺寸预设', () => {
  it('默认是 A4、纵向、一页', () => {
    expect(DEFAULT_BLANK_FIELDS).toEqual({
      paper: 'a4',
      width: '210',
      height: '297',
      landscape: false,
      pages: '1',
    });
  });

  it('列出 A4、Letter、五种标签尺寸和自定义，自定义在最后', () => {
    expect(PAPER_CHOICES).toEqual([
      'a4',
      'letter',
      '100x150',
      '100x100',
      '4x6',
      '60x40',
      '50x30',
      'custom',
    ]);
    expect(PAPER_PRESETS.a4).toEqual({ width: 210, height: 297 });
    expect(PAPER_PRESETS.letter).toEqual({ width: 215.9, height: 279.4 });
    expect(PAPER_PRESETS['4x6']).toEqual({ width: 101.6, height: 152.4 });
  });

  it('选预设：宽高显示预设的数，方向取预设自然的方向，页数不动', () => {
    const letter = choosePaper(fields({ pages: '7' }), 'letter');
    expect(letter).toEqual({
      paper: 'letter',
      width: '215.9',
      height: '279.4',
      landscape: false,
      pages: '7',
    });
    const small = choosePaper(letter, '60x40');
    expect(small).toMatchObject({ paper: '60x40', width: '60', height: '40', landscape: true });
    expect(choosePaper(small, '50x30')).toMatchObject({
      width: '50',
      height: '30',
      landscape: true,
    });
    // 切回纵向的预设，方向也跟着回来
    expect(choosePaper(small, '100x150')).toMatchObject({
      width: '100',
      height: '150',
      landscape: false,
    });
  });

  it('选自定义：现在显示的宽、高、方向都留着，从这里接着改', () => {
    const landscape = chooseOrientation(choosePaper(DEFAULT_BLANK_FIELDS, '100x150'), true);
    expect(landscape).toMatchObject({ width: '150', height: '100', landscape: true });
    expect(choosePaper(landscape, 'custom')).toEqual({ ...landscape, paper: 'custom' });
  });
});

describe('新建空白文档：方向', () => {
  it('点另一个方向就是把宽高对调，预设的数也跟着换', () => {
    const portrait = choosePaper(DEFAULT_BLANK_FIELDS, '100x150');
    const landscape = chooseOrientation(portrait, true);
    expect(landscape).toMatchObject({
      paper: '100x150',
      width: '150',
      height: '100',
      landscape: true,
    });
    expect(chooseOrientation(landscape, false)).toEqual(portrait);
  });

  it('点的就是现在的方向：什么也不变', () => {
    const portrait = choosePaper(DEFAULT_BLANK_FIELDS, '100x150');
    expect(chooseOrientation(portrait, false)).toBe(portrait);
  });

  it('横向的预设（60×40）点“纵向”：变成 40×60', () => {
    const label = choosePaper(DEFAULT_BLANK_FIELDS, '60x40');
    expect(chooseOrientation(label, false)).toMatchObject({
      width: '40',
      height: '60',
      landscape: false,
    });
  });

  it('正方形两个方向都能点：宽高对调了也一样，方向的选择跟着点的走', () => {
    const square = choosePaper(DEFAULT_BLANK_FIELDS, '100x100');
    expect(square).toMatchObject({ width: '100', height: '100', landscape: false });
    const landscape = chooseOrientation(square, true);
    expect(landscape).toMatchObject({ width: '100', height: '100', landscape: true });
    expect(chooseOrientation(landscape, false)).toMatchObject({
      width: '100',
      height: '100',
      landscape: false,
    });
  });

  it('自定义：宽大于高就是横向，宽小于高就是纵向，一样大或者没填成数时方向不变', () => {
    const start = custom('80', '120');
    expect(editSide(start, 'width', '130')).toMatchObject({
      width: '130',
      height: '120',
      landscape: true,
    });
    const wide = editSide(start, 'width', '130');
    expect(editSide(wide, 'height', '200')).toMatchObject({ landscape: false });
    expect(editSide(wide, 'height', '130')).toMatchObject({ landscape: true });
    expect(editSide(wide, 'height', '')).toMatchObject({ height: '', landscape: true });
    expect(editSide(wide, 'width', 'abc')).toMatchObject({ width: 'abc', landscape: true });
  });

  it('自定义：点方向把填的宽高对调，没填成数的也跟着换', () => {
    const swapped = chooseOrientation(custom('80', '120'), true);
    expect(swapped).toMatchObject({ width: '120', height: '80', landscape: true });
    const broken = chooseOrientation(custom('abc', '120'), true);
    expect(broken).toMatchObject({ width: '120', height: 'abc', landscape: true });
  });

  it('页数只改页数', () => {
    expect(editPages(DEFAULT_BLANK_FIELDS, '12')).toEqual({ ...DEFAULT_BLANK_FIELDS, pages: '12' });
  });
});

describe('新建空白文档：检查', () => {
  it('默认的 A4 通过，宽高换成 pt', () => {
    const check = checkBlank(DEFAULT_BLANK_FIELDS);
    expect(check).toMatchObject({ width: 210, height: 297, pages: 1 });
    expect(check.problems).toEqual({ width: null, height: null, pages: null });
    const source = blankSource(check);
    expect(source).toMatchObject({ kind: 'blank', pages: 1 });
    expect(source?.width).toBeCloseTo(595.28, 1);
    expect(source?.height).toBeCloseTo(841.89, 1);
  });

  it('一边在 10 到 5080 mm 之间都行，边界上的也行；5080 mm 就是 PDF 的上限 14400 pt', () => {
    for (const side of ['10', '10.1', '57.15', '5079.9', '5080']) {
      const check = checkBlank(custom(side, '100'));
      expect(check.problems.width, `宽 ${side}`).toBeNull();
      expect(blankSource(checkBlank(custom('100', side)))).not.toBeNull();
    }
    expect(blankSource(checkBlank(custom('5080', '5080')))).toMatchObject({
      width: expect.closeTo(14400, 6) as number,
      height: expect.closeTo(14400, 6) as number,
    });
    expect(blankSource(checkBlank(custom('10', '10')))?.width).toBeCloseTo(mmToPt(10), 9);
  });

  it('一边小于 10 mm、大于 5080 mm、是 0 或负数：说明写在宽（高）下面，不能新建', () => {
    for (const side of ['9.9', '9', '0', '-5', '5080.1', '6000']) {
      const wide = checkBlank(custom(side, '100'));
      expect(wide.problems.width, `宽 ${side}`).toBe('宽度要在 10 到 5080 mm 之间');
      expect(wide.problems.height).toBeNull();
      expect(blankSource(wide)).toBeNull();
      const tall = checkBlank(custom('100', side));
      expect(tall.problems.height, `高 ${side}`).toBe('高度要在 10 到 5080 mm 之间');
      expect(tall.problems.width).toBeNull();
      expect(blankSource(tall)).toBeNull();
    }
  });

  it('宽、高是空的或者不是数：要求填数字', () => {
    for (const side of ['', '  ', 'abc', '1,5', '1.2.3']) {
      const check = checkBlank(custom(side, 'x'));
      expect(check.problems.width, `宽 “${side}”`).toBe('宽度要填数字，单位是 mm');
      expect(check.problems.height).toBe('高度要填数字，单位是 mm');
      expect(check.width).toBeNull();
      expect(blankSource(check)).toBeNull();
    }
  });

  it('页数要是 1 到 500 的整数', () => {
    for (const pages of ['1', '2', '499', '500', ' 3 ']) {
      expect(checkBlank(fields({ pages })).problems.pages, `页数 ${pages}`).toBeNull();
    }
    for (const pages of ['0', '501', '-1', '1.5', '', 'abc', '1e3']) {
      const check = checkBlank(fields({ pages }));
      expect(check.problems.pages, `页数 “${pages}”`).toBe('页数要填 1 到 500 之间的整数');
      expect(check.pages).toBeNull();
      expect(blankSource(check)).toBeNull();
    }
    expect(blankSource(checkBlank(fields({ pages: '500' })))).toMatchObject({ pages: 500 });
  });

  it('有一项不对，其他对的几项照样算出来（示意图和说明用）', () => {
    const check = checkBlank(custom('9', '120', '3'));
    expect(check).toMatchObject({ width: null, height: 120, pages: 3 });
    expect(blankSummary(check)).toBe('— × 120 mm · 3 页');
  });

  it('选预设的宽高（含横向、对调之后的）总是合法的', () => {
    for (const choice of PAPER_CHOICES) {
      if (choice === 'custom') continue;
      const preset = choosePaper(DEFAULT_BLANK_FIELDS, choice);
      expect(blankSource(checkBlank(preset)), choice).not.toBeNull();
      expect(
        blankSource(checkBlank(chooseOrientation(preset, !preset.landscape))),
        choice,
      ).not.toBeNull();
    }
  });

  it('选预设再切横向：交给宿主的宽高是 pt，已经按方向换好', () => {
    const source = blankSource(
      checkBlank(chooseOrientation(choosePaper(DEFAULT_BLANK_FIELDS, '100x150'), true)),
    );
    expect(source?.width).toBeCloseTo(mmToPt(150), 6);
    expect(source?.height).toBeCloseTo(mmToPt(100), 6);
  });
});

describe('新建空白文档：说明和示意图', () => {
  it('示意图下面一行写尺寸和页数；数最多留两位小数', () => {
    expect(blankSummary(checkBlank(DEFAULT_BLANK_FIELDS))).toBe('210 × 297 mm · 1 页');
    expect(blankSummary(checkBlank(choosePaper(fields({ pages: '3' }), 'letter')))).toBe(
      '215.9 × 279.4 mm · 3 页',
    );
    expect(blankSummary(checkBlank(custom('80.123', '120', '2')))).toBe('80.12 × 120 mm · 2 页');
    expect(mmText(210)).toBe('210');
    expect(mmText(101.6)).toBe('101.6');
    expect(mmText(57.15)).toBe('57.15');
  });

  it('示意图按比例画：长边画满，另一边按比例缩，细得看不见的页面至少留几个像素', () => {
    expect(previewSize(100, 150, 120)).toEqual({ width: 80, height: 120 });
    expect(previewSize(150, 100, 120)).toEqual({ width: 120, height: 80 });
    expect(previewSize(100, 100, 120)).toEqual({ width: 120, height: 120 });
    expect(previewSize(210, 297, 120)).toEqual({ width: 85, height: 120 });
    expect(previewSize(10, 5080, 120)).toEqual({ width: 3, height: 120 });
  });
});
