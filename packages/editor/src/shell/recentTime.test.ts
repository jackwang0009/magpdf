import { describe, expect, it } from 'vitest';
import { formatRecentTime } from './recentTime';

describe('最近打开的时间', () => {
  // 按本机时区写：用本地时间造时刻，换个时区跑结果一样
  const now = new Date(2026, 11, 24, 9, 30).getTime();
  const at = (year: number, month: number, day: number, hour = 14, minute = 5) =>
    formatRecentTime(new Date(year, month - 1, day, hour, minute).getTime(), now);

  it('今天只写时刻，昨天写“昨天 14:05”', () => {
    expect(at(2026, 12, 24, 8, 7)).toBe('08:07');
    expect(at(2026, 12, 24, 0, 0)).toBe('00:00');
    expect(at(2026, 12, 23)).toBe('昨天 14:05');
    expect(at(2026, 12, 23, 0, 0)).toBe('昨天 00:00');
  });

  it('今年写几月几日，更早的带年份', () => {
    expect(at(2026, 12, 22)).toBe('12 月 22 日');
    expect(at(2026, 1, 3)).toBe('1 月 3 日');
    expect(at(2025, 12, 31)).toBe('2025 年 12 月 31 日');
  });

  it('跨年、跨月的昨天', () => {
    const newYear = new Date(2027, 0, 1, 0, 10).getTime();
    expect(formatRecentTime(new Date(2026, 11, 31, 23, 50).getTime(), newYear)).toBe('昨天 23:50');
    const march = new Date(2027, 2, 1, 12, 0).getTime();
    expect(formatRecentTime(new Date(2027, 1, 28, 12, 0).getTime(), march)).toBe('昨天 12:00');
  });

  it('不像个时间的写空', () => {
    expect(formatRecentTime(Number.NaN, now)).toBe('');
  });
});
