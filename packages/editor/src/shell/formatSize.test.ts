import { describe, expect, it } from 'vitest';
import { formatSize } from './formatSize';

describe('文件大小的说法', () => {
  it('不到 1 KB 写字节，之后按 KB、MB、GB', () => {
    expect(formatSize(0)).toBe('0 字节');
    expect(formatSize(1023)).toBe('1023 字节');
    expect(formatSize(1024)).toBe('1 KB');
    expect(formatSize(1536)).toBe('2 KB');
    expect(formatSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatSize(5.5 * 1024 * 1024)).toBe('5.5 MB');
    expect(formatSize(3 * 1024 * 1024 * 1024)).toBe('3.0 GB');
  });

  it('负数当 0', () => {
    expect(formatSize(-5)).toBe('0 字节');
  });
});
