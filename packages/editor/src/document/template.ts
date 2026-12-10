/**
 * 占位符（《组件参数定义》2.3），和引擎的 `magpdf_components::template` 一致：`{n}` 是序号，`{N}` 是总数，
 * 字面的花括号写成 `{{`、`}}`；别的名字都算写错（按表格批量的 `{列名}` 在 v1.1）。
 */

export type TemplateError =
  { readonly kind: 'unknown'; readonly text: string } | { readonly kind: 'stray' };

type Piece = { readonly text: string } | 'n' | 'N';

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
    if (name !== 'n' && name !== 'N') return { kind: 'unknown', text: `{${name}}` };
    if (text) pieces.push({ text });
    text = '';
    pieces.push(name);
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

/** 占位符换成 `n`、`total`，`{{`、`}}` 换成单个花括号；写错时是 null。 */
export function fillTemplate(template: string, n: string, total: string): string | null {
  const parsed = parse(template);
  if (!Array.isArray(parsed)) return null;
  return parsed.map((piece) => (piece === 'n' ? n : piece === 'N' ? total : piece.text)).join('');
}
