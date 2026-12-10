import { COMPONENT_DEFS } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { hasFrozenObject } from '../tools/machine';
import type { ObjectRef } from '../tools/machine';
import { formatParamNumber } from './componentParams';
import {
  COMPONENT_DEFAULTS,
  PLACEABLE_COMPONENTS,
  checkComponent,
  componentDefaults,
  mockComponentObject,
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
