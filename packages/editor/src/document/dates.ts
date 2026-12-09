export const DATE_FORMATS = [
  'YYYY-MM-DD',
  'MMM. DD, YYYY',
  'DD MMM YYYY',
  'DD/MM/YYYY',
  'MM/DD/YYYY',
  'YYYY年M月D日',
] as const;

export const DEFAULT_DATE_FORMAT = DATE_FORMATS[0];

const MONTH_NAMES = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
];

export function localDateValue(now = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isDateValue(value: string): boolean {
  if (value.length !== 10 || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // 用 UTC 做日历校验，避免受本地时区或夏令时影响。比较原值可拒绝被 Date 进位的日期。
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function formatDate(value: string, format: string = DEFAULT_DATE_FORMAT): string {
  if (!isDateValue(value)) return value;
  const year = value.slice(0, 4);
  const month = value.slice(5, 7);
  const day = value.slice(8, 10);
  const monthName = MONTH_NAMES[Number(month) - 1];
  switch (format) {
    case 'MMM. DD, YYYY':
      return `${monthName}${month === '05' ? '' : '.'} ${day}, ${year}`;
    case 'DD MMM YYYY':
      return `${day} ${monthName} ${year}`;
    case 'DD/MM/YYYY':
      return `${day}/${month}/${year}`;
    case 'MM/DD/YYYY':
      return `${month}/${day}/${year}`;
    case 'YYYY年M月D日':
      return `${year}年${Number(month)}月${Number(day)}日`;
    default:
      return value;
  }
}
