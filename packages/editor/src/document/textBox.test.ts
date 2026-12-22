import { describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import type { ParamValue } from './componentParams';
import { COMPONENT_DEFAULTS } from './components';
import type { ComponentValues } from './components';
import {
  boxSettings,
  estimateTextBox,
  newlyOverflowing,
  overflowStatus,
  overflowText,
  roundBoxLength,
} from './textBox';
import { mmToPt, ptToMm } from '../geometry';
import type { PageObject } from './types';

const values = (content: string, extra: Record<string, ParamValue> = {}): ComponentValues => ({
  ...COMPONENT_DEFAULTS.text,
  content,
  size: 12,
  extra: { boxWidth: 100, ...extra },
});

const object = (
  content: string,
  extra: Record<string, ParamValue>,
  box: { size: number; overflow: boolean },
  name?: string,
): PageObject => ({
  id: 'a',
  type: 'component',
  name: '文本',
  bbox: { x: 0, y: 0, width: 100, height: 20 },
  component: {
    kind: 'text',
    values: values(content, extra),
    box: { ...box, scale: 1 },
    ...(name ? { field: { name } } : {}),
  },
});

describe('有框的文本', () => {
  it('框宽大于 0 才有框', () => {
    expect(boxSettings(values('a', { boxWidth: 0 }))).toBeNull();
    expect(boxSettings({ content: 'a', size: 12 })).toBeNull();
    expect(boxSettings(values('a'))).toEqual({
      width: 100,
      height: 0,
      overflow: 'none',
      minSize: 6,
    });
    expect(estimateTextBox({ content: 'a', size: 12 })).toBeNull();
  });

  it('按框宽换行：英文词之间断，中文字之间断；手动换行照旧；不限高时高是排出来的高', () => {
    // 12 pt：英文字母估 6.6 pt 一个，汉字 12 pt 一个
    expect(estimateTextBox(values('CONSIGNEE NOTIFY PARTY'))!.lines).toEqual([
      'CONSIGNEE',
      'NOTIFY PARTY',
    ]);
    const chinese = estimateTextBox(values('收货人名称和详细地址\n电话'))!;
    expect(chinese.lines).toEqual(['收货人名称和详细', '地址', '电话']);
    expect(chinese.height).toBeCloseTo(3 * 1.2 * 12, 6);
    expect(chinese).toMatchObject({ size: 12, overflow: false });
  });

  it('缩小字号缩到放得下；到最小字号还放不下算超出；只提醒不缩；不处理不算超出', () => {
    const long = '很长'.repeat(12);
    const shrunk = estimateTextBox(values(long, { boxHeight: 20, overflow: 'shrink' }))!;
    expect(shrunk).toMatchObject({ overflow: false, height: 20 });
    expect(shrunk.size).toBeLessThan(12);
    const stuck = estimateTextBox(
      values(long.repeat(5), { boxHeight: 20, overflow: 'shrink', minSize: 8 }),
    )!;
    expect(stuck).toMatchObject({ size: 8, overflow: true });
    const warned = estimateTextBox(values(long, { boxHeight: 20, overflow: 'warn' }))!;
    expect(warned).toMatchObject({ size: 12, overflow: true });
    expect(estimateTextBox(values(long, { boxHeight: 20 }))).toMatchObject({ overflow: false });
  });

  it('放不下时说的话：缩小字号的写实际字号，只提醒的写超出；带上名称或内容开头', () => {
    const shrunk = object(
      '收货人名称和详细地址电话传真邮箱',
      { overflow: 'shrink' },
      {
        size: 6,
        overflow: true,
      },
    );
    expect(overflowText(shrunk)).toBe(format(t.field.shrunk, { size: '6' }));
    expect(overflowStatus(shrunk)).toBe(
      format(t.field.shrunkStatus, { name: '收货人名称和详细地址电话…', size: '6' }),
    );
    const warned = object('abc', { overflow: 'warn' }, { size: 12, overflow: true }, '提单号');
    expect(overflowText(warned)).toBe(t.field.overflowed);
    expect(overflowStatus(warned)).toBe(format(t.field.overflowedStatus, { name: '提单号' }));
  });

  it('拖出来的框宽取整到 0.01 mm', () => {
    expect(ptToMm(roundBoxLength(mmToPt(60.0004)))).toBeCloseTo(60, 9);
    expect(ptToMm(roundBoxLength(mmToPt(33.337)))).toBeCloseTo(33.34, 9);
  });

  it('只报这次新出现的超出：原来就超出、字和参数没变的不报', () => {
    const over = object('abc', { overflow: 'warn' }, { size: 12, overflow: true });
    const fits = object('abc', { overflow: 'warn' }, { size: 12, overflow: false });
    expect(newlyOverflowing([fits], [over])).toBe(over);
    expect(newlyOverflowing([], [over])).toBe(over);
    expect(newlyOverflowing([over], [over])).toBeNull();
    // 引擎给的参数先后不一样不算变
    const reordered = {
      ...over,
      component: {
        ...over.component!,
        values: {
          ...over.component!.values,
          extra: { overflow: 'warn', boxWidth: 100 },
        },
      },
    };
    expect(newlyOverflowing([over], [reordered])).toBeNull();
    const edited = object('abcd', { overflow: 'warn' }, { size: 12, overflow: true });
    expect(newlyOverflowing([over], [edited])).toBe(edited);
  });
});
