import { describe, expect, it } from 'vitest';
import { firstLineName, isSeamPart, layerLabel, objectLabel } from './objectLabel';
import type { PageObject } from './types';

const bbox = { x: 0, y: 0, width: 10, height: 10 };
const image = { kind: 'seal', name: '公章.png', pixelWidth: 10, pixelHeight: 10, dpi: 72 };

function object(extra: Partial<PageObject> = {}): PageObject {
  return { id: 'o', type: 'image', name: '公章.png', bbox, ...extra };
}

describe('对象的显示名', () => {
  it('骑缝章的分片写“骑缝章 第几条/一共几条”，不用各条都一样的文件名', () => {
    const part = object({
      image: { ...image, seam: { group: 'g1', index: 2, count: 5 } },
    });
    expect(objectLabel(part)).toBe('骑缝章 2/5');
    expect(isSeamPart(part)).toBe(true);
  });

  it('别的对象就是它自己的名字', () => {
    expect(objectLabel(object({ image }))).toBe('公章.png');
    expect(objectLabel(object({ type: 'path', name: '框 a' }))).toBe('框 a');
    expect(isSeamPart(object({ image }))).toBe(false);
    expect(isSeamPart(object())).toBe(false);
  });
});

describe('图层、右键清单、属性面板标题里的名字', () => {
  const text = object({ type: 'text', name: '文字 43' });

  it('按起的名字、字段名、文字内容、原来的名字的先后', () => {
    const field = {
      kind: 'textstamp' as const,
      values: { content: '', size: 10 },
      field: { name: '发货人' },
    };
    expect(layerLabel(text, '提单号')).toBe('提单号');
    expect(layerLabel(text)).toBe('文字 43');
    expect(layerLabel(text, '')).toBe('文字 43');
    expect(layerLabel({ ...text, customName: '抬头' }, '提单号')).toBe('抬头');
    expect(layerLabel({ ...text, component: field }, '提单号')).toBe('发货人');
  });

  it('模拟文档的字取第一行，空白收成一个，最多 40 个字', () => {
    expect(firstLineName('  收货人： \t 上海\n地址')).toBe('收货人： 上海');
    expect(firstLineName('\n\n')).toBe('');
    expect(Array.from(firstLineName('𠮷'.repeat(50)))).toHaveLength(40);
    expect(firstLineName(`${'a'.repeat(39)} b`)).toBe('a'.repeat(39));
  });
});
