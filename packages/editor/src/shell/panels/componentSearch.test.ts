import { describe, expect, it } from 'vitest';
import type { ComponentId } from './ComponentPreview';
import { componentMatches } from './componentSearch';

const ALL: readonly ComponentId[] = [
  'text',
  'date',
  'serial',
  'checkbox',
  'image',
  'code128',
  'qr',
  'gs1128',
  'code39',
  'ean13',
  'upca',
  'itf14',
  'datamatrix',
  'pdf417',
  'seal',
  'signature',
  'textstamp',
  'seamseal',
  'container',
  'blno',
  'awb',
  'amountwords',
];

function found(query: string): ComponentId[] {
  return ALL.filter((id) => componentMatches(id, query));
}

describe('组件搜索', () => {
  it('什么也没写：全部都对得上', () => {
    expect(found('')).toEqual(ALL);
    expect(found('  ')).toEqual(ALL);
  });

  it('按名字找：名字里含有就算，英文名不分大小写、不看空格', () => {
    expect(found('骑缝')).toEqual(['seamseal']);
    expect(found('骑缝章')).toEqual(['seamseal']);
    expect(found('code 128')).toEqual(['code128']);
    expect(found('CODE128')).toEqual(['code128']);
    expect(found('data matrix')).toEqual(['datamatrix']);
    expect(found('印章')).toEqual(['seal']);
  });

  it('按拼音首字母找，大小写都行', () => {
    expect(found('qfz')).toEqual(['seamseal']);
    expect(found('QFZ')).toEqual(['seamseal']);
    expect(found('yz')).toEqual(['seal']);
    expect(found('qm')).toEqual(['signature']);
    expect(found('wzz')).toEqual(['textstamp']);
    // 电放章是文字章里的预设：《交互设计》5.1 的例子
    expect(found('dfz')).toEqual(['textstamp']);
    expect(found('tp')).toEqual(['image']);
    expect(found('dxslyje')).toEqual(['amountwords']);
    // 序号和箱号首字母一样
    expect(found('xh')).toEqual(['serial', 'container']);
  });

  it('按组件编号找；对不上的什么也找不到', () => {
    expect(found('seam')).toEqual(['seamseal']);
    expect(found('pdf')).toEqual(['pdf417']);
    expect(found('不存在的组件')).toEqual([]);
    expect(found('zzzz')).toEqual([]);
  });
});
