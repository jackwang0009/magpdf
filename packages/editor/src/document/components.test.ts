import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import { mmToPt } from '../geometry';
import { hasFrozenObject } from '../tools/machine';
import type { ObjectRef } from '../tools/machine';
import { COMPONENT_DEFAULTS, checkComponent, mockComponentObject } from './components';
import { DATE_FORMATS, formatDate, localDateValue } from './dates';
import type { PageObject, PageSnapshot } from './types';

describe('组件参数的检查（和引擎 component.rs 一致）', () => {
  it('默认参数能生成', () => {
    expect(checkComponent('text', COMPONENT_DEFAULTS.text)).toBeNull();
    expect(checkComponent('code128', COMPONENT_DEFAULTS.code128)).toBeNull();
    expect(checkComponent('qr', COMPONENT_DEFAULTS.qr)).toBeNull();
  });

  it('QR 码接受中文和换行，并校验模块尺寸、纠错等级和空字符', () => {
    const qr = { content: '提单号：0042\n第二行', size: mmToPt(0.5), ecLevel: 'Q' };
    expect(checkComponent('qr', qr)).toBeNull();
    expect(checkComponent('qr', { ...qr, size: mmToPt(0.1) })).toBeNull();
    expect(checkComponent('qr', { ...qr, size: mmToPt(10) })).toBeNull();
    expect(checkComponent('qr', { ...qr, size: mmToPt(0.05) })?.key).toBe('size');
    expect(checkComponent('qr', { ...qr, ecLevel: 'X' })?.key).toBe('ecLevel');
    expect(checkComponent('qr', { ...qr, content: 'A\0B' })?.message).toBe(t.componentChecks.qrNul);
  });

  it('内容：不能空；文本可以写中文、只有一行、最多 100 个字；条码只认 ASCII 32–126、最多 48 个字符', () => {
    expect(checkComponent('text', { content: '', size: 12 })).toEqual({
      key: 'content',
      message: t.componentChecks.empty,
    });
    expect(checkComponent('text', { content: '提单号：BL-0042', size: 12 })).toBeNull();
    expect(checkComponent('text', { content: '两\n行', size: 12 })?.message).toBe(
      t.componentChecks.textControl,
    );
    expect(checkComponent('text', { content: '字'.repeat(100), size: 12 })).toBeNull();
    expect(checkComponent('text', { content: '字'.repeat(101), size: 12 })?.key).toBe('content');
    expect(checkComponent('code128', { content: '提单', size: 36 })?.message).toBe(
      t.componentChecks.code128AsciiOnly,
    );
    expect(checkComponent('code128', { content: 'BL\t1', size: 36 })?.message).toBe(
      t.componentChecks.code128AsciiOnly,
    );
    expect(checkComponent('code128', { content: '9'.repeat(48), size: 36 })).toBeNull();
    expect(checkComponent('code128', { content: '9'.repeat(49), size: 36 })?.key).toBe('content');
  });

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
