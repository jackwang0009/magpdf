import { describe, expect, it } from 'vitest';
import { findOcrMatches, normalizeForSearch, ocrText, quadBounds } from './ocr';
import type { OcrLine, OcrPageState } from './ocr';

function line(text: string, x = 0): OcrLine {
  return {
    text,
    quad: [
      { x, y: 10 },
      { x: x + 40, y: 12 },
      { x: x + 38, y: 30 },
      { x: x - 2, y: 28 },
    ],
    confidence: 0.95,
    lowConfidence: false,
  };
}

function done(...texts: string[]): OcrPageState {
  return {
    status: 'done',
    language: 'mixed',
    lines: texts.map((t) => line(t)),
    elapsedMs: 1,
    stale: false,
  };
}

describe('识别文字：查找', () => {
  it('不管大小写、全角半角和空白', () => {
    expect(normalizeForSearch('ＮＯ. 12 3')).toBe('no.123');
    expect(findOcrMatches({ 0: done('B/L ＮＯ. 123') }, 'no.123')).toEqual([{ page: 0, line: 0 }]);
  });

  it('按页序、行序列出命中的行；没识别完的页跳过；查找词是空的不返回', () => {
    const pages: Record<number, OcrPageState> = {
      3: done('SHIPPER 甲', '收货人'),
      1: done('shipper 乙'),
      2: { status: 'running', language: 'mixed' },
      4: { status: 'failed', language: 'english', message: '失败' },
    };
    expect(findOcrMatches(pages, 'Shipper')).toEqual([
      { page: 1, line: 0 },
      { page: 3, line: 0 },
    ]);
    expect(findOcrMatches(pages, '  ')).toEqual([]);
    expect(findOcrMatches(undefined, 'a')).toEqual([]);
  });
});

describe('识别文字：复制和行框', () => {
  it('一行一段', () => {
    expect(ocrText([line('第一行'), line('第二行')])).toBe('第一行\n第二行');
  });

  it('四点框的外接矩形', () => {
    expect(quadBounds(line('x', 10).quad)).toEqual({ x: 8, y: 10, width: 42, height: 20 });
  });
});
