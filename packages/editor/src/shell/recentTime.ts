/**
 * 最近打开的时间怎么写（《交互设计》6.1）：今天只写时刻，昨天写“昨天 14:05”，今年写“12 月 3 日”，更早的带年份。按本机
 * 时区算，写法固定，不跟系统的区域设置走。
 */
import { format, t } from '../i18n';

/** `at`、`now` 是 Unix 毫秒；`at` 不像个时间时是空串。 */
export function formatRecentTime(at: number, now: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date(now);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameDay(date, today)) return time;
  // 用日历算昨天：有夏令时的地方一天不一定是 24 小时
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (sameDay(date, yesterday)) return format(t.start.yesterday, { time });
  const parts = { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
  return format(
    parts.year === today.getFullYear() ? t.start.monthDay : t.start.yearMonthDay,
    parts,
  );
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}
