import { describe, expect, it } from 'vitest';
import { findInPage, foldForSearch, pageNeedle, searchablePage } from './textSearch';

/** 在一页文字里找，命中的各处按原文取出来看（换行写成“⏎”，软连字符写成“¬”） */
function found(text: string, query: string): string[] {
  const ranges = findInPage(text, searchablePage(text), pageNeedle(query));
  const points = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < ranges.length; i += 2) {
    out.push(
      points
        .slice(ranges[i], ranges[i + 1])
        .join('')
        .replaceAll('\n', '⏎')
        .replaceAll('\u00ad', '¬'),
    );
  }
  return out;
}

describe('页面文字里查找', () => {
  it('不分大小写、全角半角', () => {
    expect(found('B/L NO. 42\nｂ／ｌ　ＮＯ．４３', 'b/l no')).toEqual(['B/L NO', 'ｂ／ｌ　ＮＯ']);
    expect(found('重量 ㎏', 'KG')).toEqual(['㎏']);
    expect(found('STRAẞE ΟΔΟΣ', 'οδοσ')).toEqual(['ΟΔΟΣ']);
  });

  it('各种横线当成“-”、弯引号当成直引号，查找词里的也一样', () => {
    for (const dash of '\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uff0d') {
      expect(found(`PO${dash}2026`, 'po-2026')).toEqual([`PO${dash}2026`]);
    }
    for (const quote of '\u2018\u2019\u02bc\uff07') {
      expect(found(`SHIPPER${quote}S`, "shipper's")).toEqual([`SHIPPER${quote}S`]);
    }
    for (const quote of '\u201c\u201d\uff02')
      expect(found(`6${quote}`, '6"')).toEqual([`6${quote}`]);
    expect(found("seller's no-1", 'SELLER’S NO–1')).toEqual(["seller's no-1"]);
    // 行尾断词的连字符当成“-”读时也一样
    expect(found('ship\u00ad\nment', 'ship\u2013ment')).toEqual(['ship¬⏎ment']);
  });

  it('不管空白：拉开写的字找得到，代价是跨词的也找到', () => {
    expect(found('收 货 人：张三', '收货人')).toEqual(['收 货 人']);
    expect(found('S H I P P I N G MARKS', 'shipping')).toEqual(['S H I P P I N G']);
    expect(found('hello world', 'low')).toEqual(['lo w']);
  });

  it('折到下一行的词找得到', () => {
    expect(found('发货人应当如实申\n报。', '申报')).toEqual(['申⏎报']);
    expect(found('GROSS\nWEIGHT 10', 'gross weight')).toEqual(['GROSS⏎WEIGHT']);
  });

  it('行尾断词的连字符两种读法：去掉它、当成“-”', () => {
    const text = 'ship\u00ad\nment of goods';
    expect(found(text, 'shipment')).toEqual(['ship¬⏎ment']);
    expect(found(text, 'ship-ment')).toEqual(['ship¬⏎ment']);
    expect(found(text, 'ment of')).toEqual(['ment of']);
    expect(found(text, 'pm')).toEqual(['p¬⏎m']);
    expect(found(text, '-')).toEqual(['¬']);
    // 原文里本来就是连字符的照常找
    expect(found('ship-\nment', 'ship-ment')).toEqual(['ship-⏎ment']);
    expect(found('ship-\nment', 'shipment')).toEqual([]);
  });

  it('两种读法找到同一段的只算一处', () => {
    const text = 'ship\u00ad\nment ship ship';
    expect(found(text, 'ship')).toEqual(['ship', 'ship', 'ship']);
    // 查找词里带进来的软连字符不算数
    expect(found(text, 'ship\u00adment')).toEqual(['ship¬⏎ment']);
    // 连着的几处在一种读法里首尾相接：重叠的只算一处，不重叠的照算
    expect(found('a\u00ad\naaa', 'aa')).toEqual(['a¬⏎a', 'aa']);
  });

  it('命中的位置按码位算：扩展区汉字、表情算一个字', () => {
    const ranges = findInPage('𠀀𠀀ab', searchablePage('𠀀𠀀ab'), pageNeedle('ab'));
    expect([...ranges]).toEqual([2, 4]);
    expect(found('😀ＡＢ', 'ab')).toEqual(['ＡＢ']);
  });

  it('找不到、查找词是空的：一处也没有', () => {
    expect(found('abc', 'x')).toEqual([]);
    expect(found('abc', '   ')).toEqual([]);
    expect(found('', 'a')).toEqual([]);
  });

  it('归一好的页面和原文一样的位置对得上', () => {
    const folded = foldForSearch('A㎏ ｶﾞ');
    expect(folded.text).toBe('akgガ');
    expect(folded.from).toEqual([0, 1, 1, 3]);
    expect(folded.to).toEqual([1, 2, 2, 5]);
  });
});
