/**
 * 占位符（《组件参数定义》2.3），和引擎的 `magpdf_components::template` 一致：`{n}` 是序号，`{N}` 是总数，花括号里
 * 别的名字是表格的列名（按表格批量生成时换成这一行这一列的字，没有表格时原样写出来）；字面的花括号写成
 * `{{`、`}}`。
 */

export type TemplateError =
  { readonly kind: 'unknown'; readonly text: string } | { readonly kind: 'stray' };

/** `column` 是列名，去掉了两头的空白。 */
type Piece = { readonly text: string } | 'n' | 'N' | { readonly column: string };

/**
 * 列名两头、键里面不算数的字，和引擎的 `is_blank` 同一套：Unicode 的 White_Space 加零宽的 U+200B、U+FEFF
 * （JS 的 `\s` 已经带 U+FEFF、U+00A0、U+3000，少 U+0085）。
 */
const EDGE_BLANKS = /^[\s\u0085\u200b]+|[\s\u0085\u200b]+$/g;
const BLANKS = /[\s\u0085\u200b]/g;

/** 花括号里的字是哪一种占位符；写错时是 null。 */
function placeholder(name: string): Piece | null {
  if (name === 'n' || name === 'N') return name;
  const trimmed = name.replace(EDGE_BLANKS, '');
  // 两头带空白的 n、N 多半是手误，不当列名
  if (trimmed === '' || trimmed === 'n' || trimmed === 'N') return null;
  // 引号开头的是 JSON（QR 码的内容常这么写），不是列名：当成列名的话页面上悄悄画成示例码，直接打印出来内容就错了
  if (trimmed.startsWith('"')) return null;
  return { column: trimmed };
}

function parse(template: string): Piece[] | TemplateError {
  const pieces: Piece[] = [];
  let text = '';
  const chars = [...template];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if ((c === '{' || c === '}') && chars[i + 1] === c) {
      text += c;
      i++;
      continue;
    }
    if (c === '}') return { kind: 'stray' };
    if (c !== '{') {
      text += c;
      continue;
    }
    let name = '';
    for (;;) {
      i++;
      const next = chars[i];
      if (next === '}') break;
      if (next === undefined || next === '{') return { kind: 'stray' };
      name += next;
    }
    const piece = placeholder(name);
    if (piece === null) return { kind: 'unknown', text: `{${name}}` };
    if (text) pieces.push({ text });
    text = '';
    pieces.push(piece);
  }
  if (text) pieces.push({ text });
  return pieces;
}

/** 写法对时是 null。 */
export function checkTemplate(template: string): TemplateError | null {
  const parsed = parse(template);
  return Array.isArray(parsed) ? null : parsed;
}

/** 用了 `{n}` 没有；写错的当作没用。 */
export function usesSerial(template: string): boolean {
  const parsed = parse(template);
  return Array.isArray(parsed) && parsed.includes('n');
}

/**
 * 列名归一成比较用的“键”，和引擎的 `column_key` 一个字符一个字符地一样：去掉所有空白和零宽字符
 * （U+200B、U+FEFF），全角的 ASCII（U+FF01–U+FF5E）换成半角，再转小写。`{po号}` 由此对得上表头“PO 号”“ＰＯ号”。
 */
export function columnKey(name: string): string {
  return name
    .replace(BLANKS, '')
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .toLowerCase();
}

/**
 * 模板里用到的列名（照写法，去掉两头空白），按出现的先后，键一样的只留第一个。写错的当作没用列名。
 */
export function templateColumns(template: string): string[] {
  const parsed = parse(template);
  if (!Array.isArray(parsed)) return [];
  const found = new Map<string, string>();
  for (const piece of parsed) {
    if (typeof piece !== 'object' || !('column' in piece)) continue;
    const key = columnKey(piece.column);
    if (!found.has(key)) found.set(key, piece.column);
  }
  return [...found.values()];
}

/** 模板里有没有列名占位符；写错的当作没有。 */
export function hasColumns(template: string): boolean {
  return templateColumns(template).length > 0;
}

/**
 * 占位符都拿掉以后剩下的固定文字（`{{`、`}}` 换成单个花括号），和引擎的 `literal_text` 一致。内容里写了列名时
 * 字符集只查这些字：换上什么要到批量生成时才知道。写错时是 null。
 */
export function literalText(template: string): string | null {
  const parsed = parse(template);
  if (!Array.isArray(parsed)) return null;
  return parsed
    .map((piece) => (typeof piece === 'object' && 'text' in piece ? piece.text : ''))
    .join('');
}

/**
 * 占位符换成 `n`、`total`，`{{`、`}}` 换成单个花括号；没有表格，列名占位符原样写出来（`{PO号}`）。写错时是
 * null。
 */
export function fillTemplate(template: string, n: string, total: string): string | null {
  const parsed = parse(template);
  if (!Array.isArray(parsed)) return null;
  return parsed
    .map((piece) => {
      if (piece === 'n') return n;
      if (piece === 'N') return total;
      return 'text' in piece ? piece.text : `{${piece.column}}`;
    })
    .join('');
}
