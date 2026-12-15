import { describe, expect, it } from 'vitest';
import { isSeamPart, objectLabel } from './objectLabel';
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
