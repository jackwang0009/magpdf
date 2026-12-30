import { describe, expect, it } from 'vitest';
import type { PrinterCapabilities, PrinterPaper } from '@magpdf/protocol';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { resolveRange } from './printRange';
import {
  checkPrint,
  copiesOf,
  countText,
  defaultFields,
  dpiText,
  fieldsAfterDriver,
  fieldsForPrinter,
  hasOffset,
  mmText,
  offsetOf,
  pagesPerSheet,
  paperLabel,
  percentOf,
  previewSettings,
  scaleOf,
  sheetsFor,
  shrinkPercent,
} from './printSettings';
import type { PrintFields } from './printSettings';

const A4: PrinterPaper = { id: 9, name: 'A4', width: mmToPt(210), height: mmToPt(297) };
const LETTER: PrinterPaper = { id: 1, name: 'Letter', width: mmToPt(215.9), height: mmToPt(279.4) };
const LABEL_100: PrinterPaper = { id: 256, name: '100×150 mm', width: 283.5, height: 425.2 };

function caps(patch: Partial<PrinterCapabilities> = {}): PrinterCapabilities {
  return {
    papers: [A4, LETTER],
    paperId: 9,
    dpi: [600, 600],
    duplex: true,
    color: true,
    collate: true,
    maxCopies: 999,
    label: false,
    devmode: 'ZGV2bW9kZQ==',
    remembered: { offsetMm: null, paper: null },
    ...patch,
  };
}

function fields(patch: Partial<PrintFields> = {}): PrintFields {
  return { ...defaultFields('all'), ...patch };
}

const ALL_PAGES = resolveRange('all', '', { pageCount: 3, currentPage: 0, selected: [] });

/** 点“打印”时交给宿主的设置（填的东西都对时）。 */
function checkedSettings(picked: PrintFields) {
  const check = checkPrint('P1', caps(), picked, ALL_PAGES);
  return check.ok ? check.settings : null;
}

describe('打印对话框的默认值', () => {
  it('没问到打印机时：全部、1 份、实际大小、文档和批注、彩色、单面', () => {
    expect(defaultFields('all')).toEqual({
      paperId: null,
      range: 'all',
      rangeText: '',
      copies: '1',
      collate: false,
      scale: 'actual',
      percent: '100',
      perSheet: 1,
      order: 'across',
      borders: false,
      duplex: 'none',
      color: 'color',
      annotations: 'docAndAnnots',
      label: false,
      asImage: false,
      offsetX: '0',
      offsetY: '0',
    });
    expect(defaultFields('selected').range).toBe('selected');
  });

  it('纸张：默认是驱动设置里现在的；这台打印机记住过纸张（按名字）就选记住的', () => {
    expect(fieldsForPrinter(fields(), caps()).paperId).toBe(9);
    const remembered = caps({ remembered: { offsetMm: null, paper: 'Letter' } });
    expect(fieldsForPrinter(fields(), remembered).paperId).toBe(1);
  });

  it('记住的纸张这台打印机已经没有了：回到驱动设置里的', () => {
    const gone = caps({ remembered: { offsetMm: null, paper: '已经没有的纸' } });
    expect(fieldsForPrinter(fields(), gone).paperId).toBe(9);
  });

  it('驱动设置里是自定义尺寸（不在纸张列表里）：纸张是 null，由驱动定', () => {
    const custom = caps({ paperId: null });
    expect(fieldsForPrinter(fields(), custom).paperId).toBeNull();
    // 编号不在列表里的也当自定义尺寸
    expect(fieldsForPrinter(fields(), caps({ paperId: 12345 })).paperId).toBeNull();
  });

  it('打印偏移：取这台打印机记住的，没有就是 0；小数最多两位', () => {
    expect(fieldsForPrinter(fields(), caps())).toMatchObject({ offsetX: '0', offsetY: '0' });
    const remembered = caps({ remembered: { offsetMm: [1.5, -0.333333], paper: null } });
    expect(fieldsForPrinter(fields(), remembered)).toMatchObject({
      offsetX: '1.5',
      offsetY: '-0.33',
    });
  });

  it('标签打印机默认按标签模式；别的打印机不是', () => {
    expect(fieldsForPrinter(fields(), caps({ label: true, dpi: [203, 203] })).label).toBe(true);
    expect(fieldsForPrinter(fields({ label: true }), caps()).label).toBe(false);
  });

  it('换了打印机：作为图像打印取消，范围、份数、缩放、批注是用户填的，留着', () => {
    const before = fields({
      asImage: true,
      range: 'custom',
      rangeText: '1-2',
      copies: '3',
      scale: 'fit',
      annotations: 'docOnly',
    });
    expect(fieldsForPrinter(before, caps())).toMatchObject({
      asImage: false,
      range: 'custom',
      rangeText: '1-2',
      copies: '3',
      scale: 'fit',
      annotations: 'docOnly',
    });
  });

  it('不支持的选项退回默认：不能双面是单面，黑白打印机只有灰度，不能逐份就不逐份', () => {
    const before = fields({ duplex: 'long', color: 'color', collate: true });
    const plain = caps({ duplex: false, color: false, collate: false });
    expect(fieldsForPrinter(before, plain)).toMatchObject({
      duplex: 'none',
      color: 'gray',
      collate: false,
    });
    expect(fieldsForPrinter(before, caps())).toMatchObject({
      duplex: 'long',
      color: 'color',
      collate: true,
    });
  });

  it('记住的偏移不是 0 时“高级”要展开让用户看见', () => {
    expect(hasOffset(caps())).toBe(false);
    expect(hasOffset(caps({ remembered: { offsetMm: [0, 0], paper: null } }))).toBe(false);
    expect(hasOffset(caps({ remembered: { offsetMm: [0, 0.004], paper: null } }))).toBe(false);
    expect(hasOffset(caps({ remembered: { offsetMm: [0, -0.5], paper: null } }))).toBe(true);
  });
});

describe('在驱动的属性里改过之后', () => {
  it('驱动里换了纸张：跟着换', () => {
    const before = caps();
    const after = caps({ paperId: 1, devmode: 'bmV3' });
    expect(fieldsAfterDriver(fields({ paperId: 9 }), after, before).paperId).toBe(1);
  });

  it('驱动里没换纸张：留着用户在对话框里选的', () => {
    const before = caps();
    const after = caps({ devmode: 'bmV3' });
    expect(fieldsAfterDriver(fields({ paperId: 1 }), after, before).paperId).toBe(1);
  });

  it('用户选的纸张新的设置里没有了：用驱动里的', () => {
    const before = caps({ papers: [A4, LETTER, LABEL_100] });
    const after = caps({ papers: [A4, LETTER], paperId: 9 });
    expect(fieldsAfterDriver(fields({ paperId: 256 }), after, before).paperId).toBe(9);
  });

  it('纸张是“驱动里的”（null）、驱动里没换：还是 null', () => {
    const before = caps({ paperId: null });
    const after = caps({ paperId: null, devmode: 'bmV3' });
    expect(fieldsAfterDriver(fields({ paperId: null }), after, before).paperId).toBeNull();
  });

  it('双面、颜色按新的能力收一收，别的选项不动', () => {
    const before = caps();
    const after = caps({ duplex: false, color: false });
    const next = fieldsAfterDriver(
      fields({ duplex: 'short', color: 'color', copies: '4', range: 'current' }),
      after,
      before,
    );
    expect(next).toMatchObject({ duplex: 'none', color: 'gray', copies: '4', range: 'current' });
  });
});

describe('各项填写的解析', () => {
  it('份数：1–999 的整数', () => {
    expect(copiesOf('1')).toBe(1);
    expect(copiesOf(' 12 ')).toBe(12);
    expect(copiesOf('999')).toBe(999);
    expect(copiesOf('0')).toBeNull();
    expect(copiesOf('1000')).toBeNull();
    expect(copiesOf('')).toBeNull();
    expect(copiesOf('2.5')).toBeNull();
    expect(copiesOf('-1')).toBeNull();
    expect(copiesOf('1e2')).toBeNull();
  });

  it('自定义比例：1–1000，可以带小数和 %', () => {
    expect(percentOf('100')).toBe(100);
    expect(percentOf('87.5')).toBe(87.5);
    expect(percentOf(' 50 % ')).toBe(50);
    expect(percentOf('1')).toBe(1);
    expect(percentOf('1000')).toBe(1000);
    expect(percentOf('0.5')).toBeNull();
    expect(percentOf('1000.5')).toBeNull();
    expect(percentOf('')).toBeNull();
    expect(percentOf('abc')).toBeNull();
    expect(percentOf('-20')).toBeNull();
  });

  it('打印偏移：两个都是 ±100 mm 以内的数才算数', () => {
    expect(offsetOf(fields({ offsetX: '1.5', offsetY: '-2' }))).toEqual([1.5, -2]);
    expect(offsetOf(fields({ offsetX: '.5', offsetY: '+3' }))).toEqual([0.5, 3]);
    expect(offsetOf(fields({ offsetX: '100', offsetY: '-100' }))).toEqual([100, -100]);
    expect(offsetOf(fields({ offsetX: '100.1', offsetY: '0' }))).toBeNull();
    expect(offsetOf(fields({ offsetX: '', offsetY: '0' }))).toBeNull();
    expect(offsetOf(fields({ offsetX: '0', offsetY: 'x' }))).toBeNull();
  });

  it('缩放：自定义比例填错了没有结果', () => {
    expect(scaleOf(fields({ scale: 'actual' }))).toEqual({ mode: 'actual' });
    expect(scaleOf(fields({ scale: 'fit' }))).toEqual({ mode: 'fit' });
    expect(scaleOf(fields({ scale: 'shrink' }))).toEqual({ mode: 'shrink' });
    expect(scaleOf(fields({ scale: 'custom', percent: '80' }))).toEqual({
      mode: 'custom',
      percent: 80,
    });
    expect(scaleOf(fields({ scale: 'custom', percent: '0' }))).toBeNull();
    // 不是自定义比例时，比例框里的字不管
    expect(scaleOf(fields({ scale: 'fit', percent: 'abc' }))).toEqual({ mode: 'fit' });
  });
});

describe('预览用的设置', () => {
  it('份数按 1 份、不逐份：改份数不会重画预览', () => {
    const a = previewSettings('P1', caps(), fields({ copies: '1' }));
    const b = previewSettings('P1', caps(), fields({ copies: '7', collate: true }));
    expect(a).not.toBeNull();
    expect(b).toEqual(a);
    expect(a).toMatchObject({ printer: 'P1', copies: 1, collate: false });
  });

  it('份数、范围填错了也能预览；缩放比例或偏移填错了没有预览', () => {
    expect(previewSettings('P1', caps(), fields({ copies: 'x' }))).not.toBeNull();
    expect(previewSettings('P1', caps(), fields({ scale: 'custom', percent: '0' }))).toBeNull();
    expect(previewSettings('P1', caps(), fields({ offsetX: 'x' }))).toBeNull();
  });

  it('带着驱动设置、纸张、颜色、偏移', () => {
    const settings = previewSettings(
      'P1',
      caps(),
      fields({
        paperId: 1,
        color: 'gray',
        offsetX: '2',
        offsetY: '-1',
        label: true,
        asImage: true,
      }),
    );
    expect(settings).toEqual({
      printer: 'P1',
      devmode: 'ZGV2bW9kZQ==',
      paperId: 1,
      copies: 1,
      collate: false,
      scale: { mode: 'actual' },
      duplex: 'none',
      color: 'gray',
      annotations: 'docAndAnnots',
      offsetMm: [2, -1],
      asImage: true,
      label: true,
    });
  });
});

describe('能不能打印', () => {
  it('填对了：给出交给宿主的设置和要打的页', () => {
    const check = checkPrint(
      'P1',
      caps(),
      fields({
        paperId: 1,
        copies: '3',
        collate: true,
        scale: 'custom',
        percent: '90',
        duplex: 'long',
        annotations: 'docOnly',
        offsetX: '1',
        offsetY: '2',
      }),
      ALL_PAGES,
    );
    expect(check).toEqual({
      ok: true,
      pages: [0, 1, 2],
      settings: {
        printer: 'P1',
        devmode: 'ZGV2bW9kZQ==',
        paperId: 1,
        copies: 3,
        collate: true,
        scale: { mode: 'custom', percent: 90 },
        duplex: 'long',
        color: 'color',
        annotations: 'docOnly',
        offsetMm: [1, 2],
        asImage: false,
        label: false,
      },
    });
  });

  it('一份时不逐份；打印机不支持逐份、双面时也不带过去；黑白打印机一律灰度', () => {
    const one = checkPrint('P1', caps(), fields({ copies: '1', collate: true }), ALL_PAGES);
    expect(one).toMatchObject({ ok: true, settings: { collate: false } });
    const plain = caps({ duplex: false, color: false, collate: false });
    const limited = checkPrint(
      'P1',
      plain,
      fields({ copies: '2', collate: true, duplex: 'long', color: 'color' }),
      ALL_PAGES,
    );
    expect(limited).toMatchObject({
      ok: true,
      settings: { collate: false, duplex: 'none', color: 'gray' },
    });
  });

  it('范围不对：原样给出范围的原因', () => {
    const range = resolveRange('custom', '9', { pageCount: 3, currentPage: 0, selected: [] });
    expect(checkPrint('P1', caps(), fields(), range)).toEqual({
      ok: false,
      problem: format(t.print.problems.rangeOutside, { n: '9', total: 3 }),
    });
  });

  it('范围里没有页：说要填页码', () => {
    expect(checkPrint('P1', caps(), fields(), { ok: true, pages: [] })).toEqual({
      ok: false,
      problem: t.print.problems.rangeEmpty,
    });
  });

  it('按范围、份数、缩放比例、偏移的先后报第一处不对', () => {
    const bad = fields({ copies: '0', scale: 'custom', percent: '0', offsetX: 'x' });
    expect(checkPrint('P1', caps(), bad, ALL_PAGES)).toEqual({
      ok: false,
      problem: t.print.problems.copies,
    });
    expect(checkPrint('P1', caps(), { ...bad, copies: '1' }, ALL_PAGES)).toEqual({
      ok: false,
      problem: t.print.problems.percent,
    });
    expect(checkPrint('P1', caps(), { ...bad, copies: '1', scale: 'fit' }, ALL_PAGES)).toEqual({
      ok: false,
      problem: t.print.problems.offset,
    });
  });
});

describe('每张纸打多页', () => {
  const multi = { perSheet: 4, order: 'down', borders: true } as const;

  it('带上每张几页、顺序、边框；缩放固定送“适合纸张”，不管缩放那一项选的、填的是什么', () => {
    const picked = fields({ ...multi, scale: 'custom', percent: '37' });
    for (const settings of [previewSettings('P1', caps(), picked), checkedSettings(picked)]) {
      expect(settings).toMatchObject({
        perSheet: { pages: 4, order: 'down', borders: true },
        scale: { mode: 'fit' },
      });
    }
  });

  it('一页一张时不带 perSheet，缩放照选的', () => {
    const settings = previewSettings('P1', caps(), fields({ scale: 'custom', percent: '37' }));
    expect(settings).not.toHaveProperty('perSheet');
    expect(settings!.scale).toEqual({ mode: 'custom', percent: 37 });
  });

  it('藏起来的百分比框里写错了，也不挡预览和打印', () => {
    const bad = fields({ ...multi, scale: 'custom', percent: 'x' });
    expect(previewSettings('P1', caps(), bad)).not.toBeNull();
    expect(checkPrint('P1', caps(), bad, ALL_PAGES).ok).toBe(true);
    // 改回一页一张（缩放那一行又出来了），照样要填对
    expect(previewSettings('P1', caps(), { ...bad, perSheet: 1 })).toBeNull();
    expect(checkPrint('P1', caps(), { ...bad, perSheet: 1 }, ALL_PAGES)).toEqual({
      ok: false,
      problem: t.print.problems.percent,
    });
  });

  it('标签模式下一页一张：标签要 1:1，选过的几页留着但不带过去，缩放照选的', () => {
    const labelled = fields({ ...multi, label: true, scale: 'actual' });
    expect(pagesPerSheet(labelled)).toBe(1);
    expect(labelled.perSheet).toBe(4);
    const settings = previewSettings('P1', caps(), labelled);
    expect(settings).not.toHaveProperty('perSheet');
    expect(settings!.scale).toEqual({ mode: 'actual' });
    expect(pagesPerSheet({ ...labelled, label: false })).toBe(4);
  });

  it('换打印机、在驱动属性里改过之后：选的每张几页、顺序、边框都留着', () => {
    const before = fields(multi);
    expect(fieldsForPrinter(before, caps())).toMatchObject(multi);
    expect(fieldsAfterDriver(before, caps(), caps())).toMatchObject(multi);
  });

  it('排成几张：最后一张排不满也算一张', () => {
    expect([1, 4, 5, 8, 9].map((pages) => sheetsFor(pages, 4))).toEqual([1, 1, 2, 2, 3]);
    expect(sheetsFor(0, 4)).toBe(0);
    expect(sheetsFor(3, 1)).toBe(3);
  });

  it('范围下面写的：单面写几张纸；双面写几面、几张纸（一张纸两面）；多于 1 份时带上份数', () => {
    expect(countText(5, 1, 1, false)).toBe('共打印 5 页');
    expect(countText(5, 3, 1, true)).toBe('共打印 5 页，3 份');
    expect(countText(5, 1, 4, false)).toBe('共打印 5 页，排成 2 张纸');
    expect(countText(8, 1, 4, false)).toBe('共打印 8 页，排成 2 张纸');
    expect(countText(9, 1, 4, true)).toBe('共打印 9 页，排成 3 面，2 张纸');
    expect(countText(16, 1, 4, true)).toBe('共打印 16 页，排成 4 面，2 张纸');
    expect(countText(3, 1, 4, true)).toBe('共打印 3 页，排成 1 面，1 张纸');
    expect(countText(5, 2, 2, false)).toBe('共打印 5 页，排成 3 张纸，2 份');
    // 份数填错了（null）不写份数
    expect(countText(5, null, 2, false)).toBe('共打印 5 页，排成 3 张纸');
  });
});

describe('显示用的文字', () => {
  it('pt 换成 mm：一位小数，整数不带小数点', () => {
    expect(mmText(mmToPt(210))).toBe('210');
    expect(mmText(mmToPt(215.9))).toBe('215.9');
    expect(mmText(mmToPt(297))).toBe('297');
  });

  it('纸张下拉里写名字和宽×高（mm）', () => {
    expect(paperLabel(A4)).toBe('A4（210×297 mm）');
    expect(paperLabel(LETTER)).toBe('Letter（215.9×279.4 mm）');
  });

  it('分辨率：横纵一样写一个数，不一样写 203×300', () => {
    expect(dpiText([203, 203])).toBe('203');
    expect(dpiText([203, 300])).toBe('203×300');
  });

  it('缩小到多少：向下取整，写出来的比例一定放得下', () => {
    expect(shrinkPercent(0.985)).toBe(98);
    expect(shrinkPercent(0.9999)).toBe(99);
    expect(shrinkPercent(0.5)).toBe(50);
    // 浮点误差不会少一个百分点（0.29 × 100 是 28.999999999999996）
    expect(shrinkPercent(0.29)).toBe(29);
    expect(shrinkPercent(0.57)).toBe(57);
    expect(shrinkPercent(0.001)).toBe(1);
  });
});
