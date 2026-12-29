import { COMPONENT_DEFS } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { hasFrozenObject } from '../tools/machine';
import type { ObjectRef } from '../tools/machine';
import { parseFigure } from './amountWords';
import { formatParamNumber } from './componentParams';
import type { ParamAdvice } from './componentParams';
import {
  COMPONENT_DEFAULTS,
  PLACEABLE_COMPONENTS,
  checkComponent,
  componentAdvice,
  componentDefaults,
  componentTitle,
  freightLines,
  mockComponentObject,
  serialText,
  textLines,
} from './components';
import type { ComponentValues, PlaceableComponent } from './components';
import sharedCases from '../../../../tests/components/param-checks.json';
import { DATE_FORMATS, formatDate, localDateValue } from './dates';
import type { PageObject, PageSnapshot } from './types';

interface SharedCase {
  readonly name: string;
  readonly kind: PlaceableComponent;
  readonly values: ComponentValues;
  readonly problem: { readonly key: string; readonly message: string } | null;
  /** 通过检查时的提示；没写的不核对。 */
  readonly advice?: readonly ParamAdvice[];
}

const shared = sharedCases as unknown as { readonly cases: readonly SharedCase[] };

describe('组件参数的检查（按参数定义，和引擎的 params::check 一致）', () => {
  it('能置入的组件都有参数定义，默认参数能生成', () => {
    expect(COMPONENT_DEFS.map((def) => def.kind)).toEqual(PLACEABLE_COMPONENTS);
    for (const kind of PLACEABLE_COMPONENTS) {
      expect(checkComponent(kind, componentDefaults(kind))).toBeNull();
    }
    expect(COMPONENT_DEFAULTS.checkbox.checkbox).toMatchObject({
      state: 'empty',
      labelSide: 'right',
      fontSize: 8,
    });
    expect(COMPONENT_DEFAULTS.checkbox.checkbox?.lineWidth).toBeCloseTo(mmToPt(0.25), 12);
    expect(COMPONENT_DEFAULTS.qr.size).toBeCloseTo(mmToPt(0.5), 12);
  });

  it.each(shared.cases.map((entry) => [entry.name, entry] as const))(
    '和引擎共用的例子（tests/components/param-checks.json）：%s',
    (_name, entry) => {
      expect(checkComponent(entry.kind, entry.values)).toEqual(entry.problem);
      if (entry.advice) expect(componentAdvice(entry.kind, entry.values)).toEqual(entry.advice);
    },
  );

  it('QR 码按 UTF-8 字节算容量', () => {
    const qr = { content: '中'.repeat(2363), size: mmToPt(0.5) };
    expect(checkComponent('qr', qr)).toBeNull();
    expect(checkComponent('qr', { ...qr, content: `${qr.content}中` })).toEqual({
      key: 'content',
      message: '内容太长了，最多 7089 个字节',
    });
  });

  it('显示用的数最多 4 位小数，和引擎一样', () => {
    expect(formatParamNumber(72 / 25.4 / (72 / 25.4))).toBe('1');
    expect(formatParamNumber(2 / 3)).toBe('0.6667');
    expect(formatParamNumber(-0)).toBe('0');
  });
});

describe('各组件的参数', () => {
  it('日期按本地日历取值，校验闰日并转换六种显示格式', () => {
    expect(localDateValue(new Date(2024, 1, 29, 23, 59))).toBe('2024-02-29');
    const date = { content: '2024-02-29', size: 12 };
    expect(checkComponent('date', date)).toBeNull();
    expect(checkComponent('date', { ...date, content: '2025-02-29' })?.key).toBe('content');
    expect(checkComponent('date', { ...date, dateFormat: 'invalid' })?.key).toBe('dateFormat');
    expect(DATE_FORMATS.map((entry) => formatDate(date.content, entry))).toEqual([
      '2024-02-29',
      'FEB. 29, 2024',
      '29 FEB 2024',
      '29/02/2024',
      '02/29/2024',
      '2024年2月29日',
    ]);
    expect(formatDate('2026-05-06', 'MMM. DD, YYYY')).toBe('MAY 06, 2026');
  });

  it('校验文字章的多行内容、颜色和边框', () => {
    const stamp = { ...COMPONENT_DEFAULTS.textstamp, content: '装船\n2026-12-07' };
    expect(checkComponent('textstamp', stamp)).toBeNull();
    expect(checkComponent('textstamp', { ...stamp, content: ' \n\t ' })?.key).toBe('content');
    expect(checkComponent('textstamp', { ...stamp, content: '装船\u0000' })?.key).toBe('content');
    expect(checkComponent('textstamp', { ...stamp, color: '#xxx' })?.key).toBe('color');
    expect(checkComponent('textstamp', { ...stamp, border: 'circle' })?.key).toBe('border');
  });

  it('勾选框接受空说明和边长端点，校验嵌套的状态、位置和线宽', () => {
    const box = COMPONENT_DEFAULTS.checkbox;
    expect(checkComponent('checkbox', box)).toBeNull();
    expect(checkComponent('checkbox', { ...box, size: mmToPt(2) })).toBeNull();
    expect(checkComponent('checkbox', { ...box, size: mmToPt(10) })).toBeNull();
    expect(checkComponent('checkbox', { ...box, size: mmToPt(1.9) })?.key).toBe('size');
    expect(checkComponent('checkbox', { ...box, content: '两\n行' })?.key).toBe('content');
    expect(checkComponent('checkbox', { ...box, checkbox: { state: 'disabled' } })?.key).toBe(
      'checkbox.state',
    );
    expect(checkComponent('checkbox', { ...box, checkbox: { labelSide: 'top' } })?.key).toBe(
      'checkbox.labelSide',
    );
    expect(checkComponent('checkbox', { ...box, checkbox: { lineWidth: box.size / 3 } })?.key).toBe(
      'checkbox.lineWidth',
    );
  });

  it('尺寸：文本字号 4–200 pt，条高 10–300 pt', () => {
    expect(checkComponent('text', { content: 'a', size: 3 })).toEqual({
      key: 'size',
      message: '字号要在 4–200 pt 之间',
    });
    expect(checkComponent('code128', { content: 'a', size: 5 })?.message).toBe(
      '条高要在 10–300 pt 之间',
    );
    expect(checkComponent('code128', { content: 'a', size: Number.NaN })?.key).toBe('size');
    expect(checkComponent('code128', { content: 'a', size: 300 })).toBeNull();
  });
});

describe('多行文本', () => {
  it('和引擎一样拆行：统一换行符，制表符换成 4 个空格，去掉行尾空白，空行留着', () => {
    expect(textLines('SHIPPER:\r\n  MAGPDF CO.  \rTEL\t1\n\n')).toEqual([
      'SHIPPER:',
      '  MAGPDF CO.',
      'TEL    1',
      '',
      '',
    ]);
  });

  it('模拟文档按行排，宽按最长的一行，高是行数乘行距', () => {
    const values: ComponentValues = {
      ...COMPONENT_DEFAULTS.text,
      content: 'A\nBBBB\n',
      size: 10,
      extra: { align: 'right', lineHeight: 2 },
    };
    const object = mockComponentObject('t', 'text', values, { x: 5, y: 6 });
    expect(object.appearance).toMatchObject({
      kind: 'text',
      text: 'A\nBBBB\n',
      align: 'right',
      lineHeight: 20,
    });
    expect(object.bbox).toEqual({ x: 5, y: 6, width: 4 * 10 * 0.55, height: 60 });
    expect(checkComponent('text', values)).toBeNull();
  });
});

describe('货代编号组件', () => {
  it('箱号按版式排：带标签、一行、分行，写箱型代码或不写箱型', () => {
    const container = (extra: NonNullable<ComponentValues['extra']>) =>
      freightLines('container', { content: 'csqu 305438-3', size: 10, extra });
    expect(container({})).toEqual(['CNTR NO.: CSQU3054383  TYPE: 40HQ']);
    expect(container({ sealNo: 'ml1234567' })).toEqual([
      'CNTR NO.: CSQU3054383  SEAL NO.: ML1234567  TYPE: 40HQ',
    ]);
    expect(container({ sealNo: 'ML1234567', layout: 'inline', showIsoCode: true })).toEqual([
      'CSQU3054383/ML1234567/45G1',
    ]);
    expect(container({ layout: 'inline', sizeType: 'other' })).toEqual(['CSQU3054383']);
    expect(container({ layout: 'stacked', sealNo: 'ML1234567' })).toEqual([
      'CSQU3054383',
      'ML1234567',
      '40HQ',
    ]);
  });

  it('运单号按显示格式写，提单号规整成大写；前缀文字可以清空', () => {
    expect(freightLines('awb', COMPONENT_DEFAULTS.awb)).toEqual(['MAWB NO. 999-1234 5675']);
    expect(
      freightLines('awb', { content: '99912345675', size: 10, extra: { display: 'dash' } }),
    ).toEqual(['MAWB NO. 999-12345675']);
    expect(
      freightLines('awb', {
        content: '999-1234 5675',
        size: 10,
        extra: { display: 'plain', label: ' ' },
      }),
    ).toEqual(['99912345675']);
    expect(
      freightLines('blno', { content: 'maeu 123456789', size: 10, extra: { label: 'HB/L NO.' } }),
    ).toEqual(['HB/L NO. MAEU123456789']);
    // 套打的空格子没有内容，不写后面的点
    expect(componentTitle('text', { content: '', size: 12 })).toBe('文本');
    expect(componentTitle('container', { content: 'csqu3054383', size: 10 })).toBe(
      '箱号 · CSQU3054383',
    );
  });

  it('默认参数：箱号 40HQ、带标签，运单号 MAWB NO.，不带条码', () => {
    expect(COMPONENT_DEFAULTS.container.extra).toMatchObject({
      sealNo: '',
      sizeType: '40HQ',
      showIsoCode: false,
      layout: 'labeled',
      barcode: 'none',
    });
    expect(COMPONENT_DEFAULTS.container.extra?.barHeight).toBeCloseTo(mmToPt(10), 12);
    expect(COMPONENT_DEFAULTS.awb.extra).toMatchObject({ label: 'MAWB NO.', display: 'dashSpace' });
    expect(componentAdvice('container', COMPONENT_DEFAULTS.container)).toEqual([]);
  });

  it('模拟文档里画文字，条码的位置留出来', () => {
    const at = { x: 10, y: 20 };
    const plain = mockComponentObject('1', 'container', COMPONENT_DEFAULTS.container, at);
    const withBars = mockComponentObject(
      '2',
      'container',
      { ...COMPONENT_DEFAULTS.container, extra: { barcode: 'code128' } },
      at,
    );
    expect(plain.appearance).toMatchObject({
      kind: 'text',
      text: 'CNTR NO.: CSQU3054383  TYPE: 40HQ',
    });
    expect(withBars.bbox.height - plain.bbox.height).toBeCloseTo(3 + mmToPt(10), 6);
  });
});

describe('大写数量与金额', () => {
  it('数值不经过浮点数读：千位分隔符、最多两位小数、整数部分最多 12 位，和引擎一样', () => {
    expect(parseFigure('1,234.56')).toEqual({ integer: 1234, cents: 56, point: true });
    expect(parseFigure(' 0.5 ')).toEqual({ integer: 0, cents: 50, point: true });
    expect(parseFigure('007')).toEqual({ integer: 7, cents: 0, point: false });
    expect(parseFigure('999,999,999,999.99')).toMatchObject({ integer: 999_999_999_999 });
    expect(parseFigure('1000000000000')).toBe('tooLarge');
    for (const bad of ['', '.5', '1.234', '1e3', '-5', '12.', '１２', '1.2.3']) {
      expect(parseFigure(bad), bad).toBe('notNumber');
    }
  });

  it('默认是英文数量 20 CARTONS，能生成', () => {
    expect(COMPONENT_DEFAULTS.amountwords.content).toBe('20');
    expect(COMPONENT_DEFAULTS.amountwords.extra).toMatchObject({
      mode: 'qtyEn',
      unit: 'CARTONS',
      opening: 'auto',
      maxWidth: 0,
    });
    expect(checkComponent('amountwords', COMPONENT_DEFAULTS.amountwords)).toBeNull();
    expect(componentTitle('amountwords', COMPONENT_DEFAULTS.amountwords)).toBe(
      '大写数量与金额 · 20',
    );
  });
});

describe('序号', () => {
  it('默认 C/NO. {n}/{N}，按预览序号、补零位数和总数显示；只补序号，总数不补', () => {
    const values = COMPONENT_DEFAULTS.serial;
    expect(values.content).toBe('C/NO. {n}/{N}');
    expect(values.extra).toMatchObject({ start: 1, step: 1, pad: 0, total: 1, preview: 1 });
    expect(checkComponent('serial', values)).toBeNull();
    expect(serialText(values)).toBe('C/NO. 1/1');
    const padded = { ...values, extra: { ...values.extra, pad: 3, preview: 7, total: 120 } };
    expect(serialText(padded)).toBe('C/NO. 007/120');
    expect(componentTitle('serial', padded)).toBe('序号 · C/NO. 007/120');
    expect(mockComponentObject('s', 'serial', padded, { x: 0, y: 0 }).appearance).toMatchObject({
      kind: 'text',
      text: 'C/NO. 007/120',
    });
  });

  it('格式里要有 {n}；补零位数、步长要是整数；内容里可以写占位符的组件也查占位符', () => {
    const values = COMPONENT_DEFAULTS.serial;
    expect(checkComponent('serial', { ...values, content: 'TOTAL {N}' })).toMatchObject({
      key: 'content',
    });
    expect(
      checkComponent('serial', { ...values, extra: { ...values.extra, pad: 1.5 } }),
    ).toMatchObject({ key: 'extra.pad', message: '补零位数要是整数' });
    expect(
      checkComponent('code128', { ...COMPONENT_DEFAULTS.code128, content: 'BOX{n}' }),
    ).toBeNull();
    // 别的名字是表格的列名；两头带空白的 n、N 还是写错
    expect(checkComponent('text', { ...COMPONENT_DEFAULTS.text, content: 'PO {PO号}' })).toBeNull();
    expect(
      checkComponent('text', { ...COMPONENT_DEFAULTS.text, content: 'PO { n}' }),
    ).toMatchObject({ key: 'content' });
    // 文字章的内容不是模板，花括号照写
    expect(
      checkComponent('textstamp', { ...COMPONENT_DEFAULTS.textstamp, content: '{n}' }),
    ).toBeNull();
  });
});

describe('内容里写了列名（按表格批量生成时换掉）', () => {
  it('条码画这种组件默认的内容当示例，名字里照样写着列名；文本原样画列名', () => {
    const at = { x: 0, y: 0 };
    const code128 = { ...COMPONENT_DEFAULTS.code128, content: '{箱号}' };
    const placed = mockComponentObject('c', 'code128', code128, at);
    expect(placed.appearance).toMatchObject({ content: COMPONENT_DEFAULTS.code128.content });
    expect(placed.name).toContain('{箱号}');

    // EAN-13 这一类交给 Zint 的：大小按示例估
    const ean = { ...COMPONENT_DEFAULTS.ean13, content: '{货号}' };
    expect(mockComponentObject('e', 'ean13', ean, at).bbox).toEqual(
      mockComponentObject('e', 'ean13', COMPONENT_DEFAULTS.ean13, at).bbox,
    );
    expect(checkComponent('ean13', ean)).toBeNull();
    // 打印机取整的提示照给
    expect(componentAdvice('ean13', ean).map((entry) => entry.message)).toEqual([
      '批量生成时，{货号} 换成表格里这一列的内容；这里画的是示例',
      expect.stringContaining('打印机取整'),
    ]);

    const text = { ...COMPONENT_DEFAULTS.text, content: 'PO: {PO号}' };
    expect(mockComponentObject('t', 'text', text, at).appearance).toMatchObject({
      text: 'PO: {PO号}',
    });
    expect(componentAdvice('text', text)).toMatchObject([
      { level: 'note', message: '批量生成时，{PO号} 换成表格里这一列的内容' },
    ]);
  });
});

describe('只能叠加内容的页上，新加的组件可以改', () => {
  const original: PageObject = {
    id: 'p0-1',
    type: 'path',
    name: 'a',
    bbox: { x: 0, y: 0, width: 10, height: 10 },
  };
  const placed = mockComponentObject('p0-2', 'code128', COMPONENT_DEFAULTS.code128, {
    x: 20,
    y: 20,
  });
  const page: PageSnapshot = {
    index: 0,
    width: 100,
    height: 100,
    objects: [original, placed],
    overlayOnly: { reason: '测试' },
  };
  const ctx = {
    pages: [page],
    objectById: (id: string): ObjectRef | undefined => {
      const object = page.objects.find((o) => o.id === id);
      return object ? { page: 0, object, docRect: object.bbox } : undefined;
    },
  };

  it('原有的对象冻结；新加的不冻结；两个一起选还是冻结', () => {
    expect(hasFrozenObject(ctx, ['p0-1'])).toBe(true);
    expect(hasFrozenObject(ctx, ['p0-2'])).toBe(false);
    expect(hasFrozenObject(ctx, ['p0-2', 'p0-1'])).toBe(true);
  });
});
