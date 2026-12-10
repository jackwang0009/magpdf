/**
 * 货代编号的校验（《货代业务规则》第 1 节），和引擎的 `engine/magpdf-components/src/freight.rs` 一一对应。
 * 对照表（箱型代码、航司、承运人）从引擎生成，在 `FREIGHT_TABLES` 里。
 */
import { FREIGHT_TABLES } from '@magpdf/protocol';

function lookup(table: readonly { code: string; name: string }[], code: string): string | null {
  return table.find((entry) => entry.code === code)?.name ?? null;
}

/** 箱型的 ISO 6346 尺寸类型代码；`other` 和表里没有的是 null。 */
export function isoSizeType(sizeType: string): string | null {
  return lookup(FREIGHT_TABLES.sizeTypes, sizeType);
}

export function airline(prefix: string): string | null {
  return lookup(FREIGHT_TABLES.airlines, prefix);
}

export function carrier(scac: string): string | null {
  return lookup(FREIGHT_TABLES.carriers, scac);
}

/** 去掉空格和连字符，字母转大写（只转 ASCII，和引擎一样）。 */
function compact(text: string): string {
  return text.replace(/[ -]/g, '').replace(/[a-z]/g, (c) => c.toUpperCase());
}

export interface ContainerNo {
  /** 11 位，如 `CSQU3054383`。 */
  readonly number: string;
  /** 按前 10 位算出来的校验位。 */
  readonly expected: number;
  /** 前 10 位除以 11 余 10，校验位按 0 算。 */
  readonly remainderTen: boolean;
}

/** ISO 6346 的字母取值：从 10 起，跳过 11 的倍数。 */
function letterValue(letter: string): number {
  const n = letter.charCodeAt(0) - 65;
  return 10 + n + Number(n >= 1) + Number(n >= 11) + Number(n >= 21);
}

/** 3 位箱主代码、1 位类别识别码（U、J、Z）、6 位序号、1 位校验位。格式不对时是 null。 */
export function parseContainerNo(text: string): ContainerNo | null {
  const number = compact(text);
  if (!/^[A-Z]{3}[UJZ][0-9]{7}$/.test(number)) return null;
  let sum = 0;
  for (let i = 0; i < 10; i += 1) {
    const c = number[i]!;
    sum += (/[0-9]/.test(c) ? Number(c) : letterValue(c)) * 2 ** i;
  }
  const remainder = sum % 11;
  return { number, expected: remainder % 10, remainderTen: remainder === 10 };
}

export function containerValid(found: ContainerNo): boolean {
  return Number(found.number[10]) === found.expected;
}

/** 换上正确校验位的箱号。 */
export function correctedContainerNo(found: ContainerNo): string {
  return `${found.number.slice(0, 10)}${found.expected}`;
}

export interface AwbNo {
  /** 3 位航司代码。 */
  readonly prefix: string;
  /** 8 位序号，最后一位是校验位。 */
  readonly serial: string;
  /** 序号前 7 位除以 7 的余数。 */
  readonly expected: number;
}

/** 11 位数字，空格和连字符可有可无。格式不对时是 null。 */
export function parseAwbNo(text: string): AwbNo | null {
  const digits = compact(text);
  if (!/^[0-9]{11}$/.test(digits)) return null;
  return {
    prefix: digits.slice(0, 3),
    serial: digits.slice(3),
    expected: Number(digits.slice(3, 10)) % 7,
  };
}

export function awbValid(found: AwbNo): boolean {
  return Number(found.serial[7]) === found.expected;
}

/** 按显示格式写：`dashSpace` 是 `999-1234 5675`，`dash` 是 `999-12345675`，`plain` 是 `99912345675`。 */
export function displayAwbNo(found: AwbNo, style: string): string {
  if (style === 'dash') return `${found.prefix}-${found.serial}`;
  if (style === 'plain') return `${found.prefix}${found.serial}`;
  return `${found.prefix}-${found.serial.slice(0, 4)} ${found.serial.slice(4)}`;
}

/** 换上正确校验位、按 `style` 写出的单号。 */
export function correctedAwbNo(found: AwbNo, style: string): string {
  return displayAwbNo({ ...found, serial: `${found.serial.slice(0, 7)}${found.expected}` }, style);
}

/** 提单号：4–20 位大写字母或数字（空格去掉、字母转大写之后）。格式不对时是 null。 */
export function parseBl(text: string): string | null {
  const number = text.replace(/ /g, '').replace(/[a-z]/g, (c) => c.toUpperCase());
  return /^[A-Z0-9]{4,20}$/.test(number) ? number : null;
}

/** 提单号开头是常见承运人的 SCAC 代码时，承运人的名字。 */
export function blCarrier(number: string): string | null {
  return number.length >= 4 ? carrier(number.slice(0, 4)) : null;
}

/** 封号：4–20 位字母或数字。 */
export function isSeal(text: string): boolean {
  return /^[A-Za-z0-9]{4,20}$/.test(text);
}
