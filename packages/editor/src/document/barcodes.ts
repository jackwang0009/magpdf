/**
 * 交给 Zint 的几种条码（GS1-128、Code 39、EAN-13、UPC-A、ITF-14、Data Matrix、PDF417）在界面上要用的规则，
 * 和引擎的 `magpdf_components::barcode` 一致：GS1 模 10 校验位、Code 39 的字符集、GS1 数据的写法、按打印机
 * 分辨率取整的模块尺寸。编码在引擎里（Zint），浏览器的模拟文档只画占位。
 */

/** 交给 Zint 的条码组件，按参数定义里的顺序。 */
export const ZINT_BARCODES = [
  'gs1128',
  'code39',
  'ean13',
  'upca',
  'itf14',
  'datamatrix',
  'pdf417',
] as const;
export type ZintBarcode = (typeof ZINT_BARCODES)[number];

export function isZintBarcode(kind: string): kind is ZintBarcode {
  return (ZINT_BARCODES as readonly string[]).includes(kind);
}

/** GS1 模 10 校验位：从右往左权重 3、1 交替。`digits` 是不含校验位的数字。 */
export function gs1CheckDigit(digits: string): number {
  let sum = 0;
  [...digits].reverse().forEach((digit, index) => {
    sum += Number(digit) * (index % 2 === 0 ? 3 : 1);
  });
  return (10 - (sum % 10)) % 10;
}

export type GtinProblem =
  | { readonly kind: 'format' }
  | { readonly kind: 'checkDigit'; readonly expected: number; readonly corrected: string };

/** EAN-13、UPC-A、ITF-14：`length - 1` 位（Zint 补校验位）或 `length` 位且校验位对时是 null。 */
export function checkGtin(text: string, length: number): GtinProblem | null {
  if (!/^[0-9]*$/.test(text)) return { kind: 'format' };
  if (text.length + 1 === length) return null;
  if (text.length !== length) return { kind: 'format' };
  const digits = text.slice(0, -1);
  const expected = gs1CheckDigit(digits);
  return Number(text.at(-1)) === expected
    ? null
    : { kind: 'checkDigit', expected, corrected: `${digits}${expected}` };
}

/** Code 39 能编的字符：数字、大写字母、`- . 空格 $ / + %`。 */
export function isCode39(text: string): boolean {
  return /^[0-9A-Z\-. $/+%]+$/.test(text);
}

/**
 * GS1 数据的写法：一段或几段“括号里 2–4 位数字的应用标识符 + 数据”，数据是可打印的 ASCII、不含括号。
 * 哪些应用标识符、数据多长、校验位对不对由引擎（Zint）查。
 */
export function isGs1(text: string): boolean {
  return /^(\([0-9]{2,4}\)[\x20-\x27\x2a-\x7e]+)+$/.test(text);
}

/** 按打印机分辨率把模块尺寸（pt）取整到整数个点，至少 1 个点；`dpi` 为 null 时不取整。 */
export function printerModule(module: number, dpi: number | null): number {
  if (!dpi || dpi <= 0) return module;
  const dot = 72 / dpi;
  return Math.max(1, Math.round(module / dot)) * dot;
}

/** `extra.printerDpi` 的值：`203`、`300`、`600`；`none` 不取整，是 null。 */
export function parseDpi(text: string): number | null {
  return /^[0-9]+$/.test(text) ? Number(text) : null;
}
