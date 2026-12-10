import { describe, expect, it } from 'vitest';
import { checkTemplate, fillTemplate, usesSerial } from './template';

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

  it('别的名字和落单的花括号都是写错', () => {
    expect(checkTemplate('{PO号}')).toEqual({ kind: 'unknown', text: '{PO号}' });
    expect(checkTemplate('{}')).toEqual({ kind: 'unknown', text: '{}' });
    for (const bad of ['a}', '{n', '{a{n}}', '{']) {
      expect(checkTemplate(bad), bad).toEqual({ kind: 'stray' });
    }
    expect(checkTemplate('{{}}')).toBeNull();
    expect(fillTemplate('{m}', '1', '1')).toBeNull();
    expect(usesSerial('{n} {m}')).toBe(false);
  });
});
