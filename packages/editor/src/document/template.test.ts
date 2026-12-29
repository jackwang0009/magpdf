import { describe, expect, it } from 'vitest';
import {
  checkTemplate,
  columnKey,
  fillTemplate,
  hasColumns,
  literalText,
  templateColumns,
  usesSerial,
} from './template';

describe('占位符（和引擎的 magpdf_components::template 一致）', () => {
  it('{n}、{N} 换成序号和总数，{{、}} 是花括号本身', () => {
    expect(fillTemplate('C/NO. {n}/{N}', '007', '120')).toBe('C/NO. 007/120');
    expect(fillTemplate('{{n}} {n}', '1', '1')).toBe('{n} 1');
    expect(fillTemplate('{{"po":"A{n}"}}', '3', '9')).toBe('{"po":"A3"}');
    expect(fillTemplate('没有占位符', '1', '1')).toBe('没有占位符');
    expect(usesSerial('NO. {n}')).toBe(true);
    expect(usesSerial('{N} 箱')).toBe(false);
    expect(usesSerial('{{n}}')).toBe(false);
  });

  it('花括号里别的名字是列名；没有表格时原样写出来，带一对花括号', () => {
    expect(checkTemplate('PO: {PO号}')).toBeNull();
    expect(fillTemplate('PO: {PO号} NO. {n}', '7', '9')).toBe('PO: {PO号} NO. 7');
    // 两头的空白（连零宽的）去掉，中间的留着
    expect(fillTemplate('{ PO 号 }', '1', '1')).toBe('{PO 号}');
    expect(fillTemplate('{\u200b\ufeffPO号\u0085}', '1', '1')).toBe('{PO号}');
    expect(fillTemplate('{{PO}} {PO}', '1', '1')).toBe('{PO} {PO}');
    expect(usesSerial('{n} {箱号}')).toBe(true);
    expect(usesSerial('{箱号}')).toBe(false);
  });

  it('{}、只有空白的、两头带空白的 n 和 N 还是写错', () => {
    for (const [template, text] of [
      ['{}', '{}'],
      ['{ }', '{ }'],
      ['a{\u3000}', '{\u3000}'],
      ['{ n}', '{ n}'],
      ['{N }', '{N }'],
      ['{\u00a0n\u00a0}', '{\u00a0n\u00a0}'],
      ['{n\u200b}', '{n\u200b}'],
      ['{\n}', '{\n}'],
      ['{\u0085}', '{\u0085}'],
    ] as const) {
      expect(checkTemplate(template), template).toEqual({ kind: 'unknown', text });
      expect(fillTemplate(template, '1', '1'), template).toBeNull();
    }
    expect(usesSerial('{n} {}')).toBe(false);
  });

  it('引号开头的是 JSON，不当列名：花括号要写两遍', () => {
    for (const [template, text] of [
      ['{"sku":"A1"}', '{"sku":"A1"}'],
      ['{ "a": 1 }', '{ "a": 1 }'],
      ['{\n"a":1}', '{\n"a":1}'],
    ] as const) {
      expect(checkTemplate(template), template).toEqual({ kind: 'unknown', text });
      expect(fillTemplate(template, '1', '1'), template).toBeNull();
      expect(hasColumns(template), template).toBe(false);
    }
    // 写了两遍的照旧；引号不在开头的（英寸符号）还是列名
    expect(fillTemplate('{{"sku":"A{n}"}}', '1', '1')).toBe('{"sku":"A1"}');
    expect(templateColumns('{尺寸"}')).toEqual(['尺寸"']);
  });

  it('落单的花括号是写错', () => {
    for (const bad of ['a}', '{n', '{a{n}}', '{', '{PO号', '{PO{号}}']) {
      expect(checkTemplate(bad), bad).toEqual({ kind: 'stray' });
    }
    expect(checkTemplate('{{}}')).toBeNull();
  });

  it('用到的列名照写法，键一样的只留第一个', () => {
    expect(templateColumns('{PO号} / {箱号} / {po 号} / {ＰＯ号} {n}')).toEqual(['PO号', '箱号']);
    expect(templateColumns('{ 目的港 }-{目的港}')).toEqual(['目的港']);
    expect(templateColumns('{n}/{N} {{PO}}')).toEqual([]);
    expect(templateColumns('{PO号} }')).toEqual([]);
    expect(hasColumns('A{B}C')).toBe(true);
    expect(hasColumns('A{{B}}C {n}')).toBe(false);
    expect(hasColumns('A{B}C {')).toBe(false);
  });

  it('列名归一成键：去掉空白和零宽字符，全角 ASCII 换半角，转小写', () => {
    const pairs: readonly (readonly [string, string])[] = [
      ['PO号', 'po号'],
      ['PO 号', 'po号'],
      ['ＰＯ号', 'po号'],
      ['PO\n号', 'po号'],
      ['PO\r\n号', 'po号'],
      ['\tPO\u3000号 ', 'po号'],
      ['PO\u00a0号', 'po号'],
      ['PO\u2028号', 'po号'],
      ['P\u200bO\ufeff号', 'po号'],
      ['ｗｅｉｇｈｔ（ＫＧ）', 'weight(kg)'],
      ['！～', '!~'],
      ['Qty./Ctn', 'qty./ctn'],
      ['目的港', '目的港'],
      ['ÄÉ', 'äé'],
      ['', ''],
      ['  ', ''],
    ];
    for (const [name, key] of pairs) expect(columnKey(name), JSON.stringify(name)).toBe(key);
    // 全角空格以外的全角标点不在 FF01–FF5E 里的不动
    expect(columnKey('、。')).toBe('、。');
  });

  it('占位符都拿掉以后剩下的固定文字', () => {
    expect(literalText('箱:{箱号}-{n}/{N}{{}}')).toBe('箱:-/{}');
    expect(literalText('{PO号}')).toBe('');
    expect(literalText('')).toBe('');
    expect(literalText('箱 {号')).toBeNull();
  });
});
