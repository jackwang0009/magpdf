import { format, t } from '../i18n';

/**
 * 打印范围（《交互设计》6.3、方案 9.4）：全部、当前页、页面面板里选中的页、自己写的页码。解出来的是页序号
 * （从 0 数）的数组，按打印的先后：自己写的页码照写的先后，`5-3` 倒着打，同一页写了两次就打两次。
 */
export type RangeChoice = 'all' | 'current' | 'selected' | 'custom';

/** 解范围要知道的：文档的页数、当前页、页面面板里选中的页（都是页序号，从 0 数，选中的从小到大）。 */
export interface RangeContext {
  readonly pageCount: number;
  readonly currentPage: number;
  readonly selected: readonly number[];
}

export type RangeResult =
  | { readonly ok: true; readonly pages: readonly number[] }
  | { readonly ok: false; readonly problem: string };

/**
 * 解自己写的页码，如 `1-3, 6`（页码从 1 数）。逗号可以是中文的（，、），也可以只用空格隔开；`-` 两边可以有空格，
 * 全角的数字和横线、`~` 也认。不认的写法、超出 1 到 `pageCount` 的页码给出可以直接显示的原因。什么也没写时的说法
 * 默认是打印用的，别的地方（盖骑缝章）用页码范围时给自己的。
 */
export function parsePageList(
  text: string,
  pageCount: number,
  emptyProblem: string = t.print.problems.rangeEmpty,
): RangeResult {
  // NFKC 把全角的数字、逗号、横线换成半角的
  const cleaned = text
    .normalize('NFKC')
    .replace(/[‐-―−〜~]/g, '-')
    .replace(/[、;]/g, ',')
    .replace(/\s*-\s*/g, '-');
  const tokens = cleaned.split(/[,\s]+/).filter((token) => token !== '');
  if (tokens.length === 0) return { ok: false, problem: emptyProblem };
  const pages: number[] = [];
  for (const token of tokens) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!match) {
      return { ok: false, problem: format(t.print.problems.rangeSyntax, { text: token }) };
    }
    const first = match[1]!;
    const last = match[2] ?? first;
    for (const digits of [first, last]) {
      const page = Number(digits);
      if (page < 1 || page > pageCount) {
        const shown = digits.replace(/^0+(?=\d)/, '');
        return {
          ok: false,
          problem: format(t.print.problems.rangeOutside, { n: shown, total: pageCount }),
        };
      }
    }
    const from = Number(first);
    const to = Number(last);
    const step = from <= to ? 1 : -1;
    for (let page = from; page !== to + step; page += step) pages.push(page - 1);
  }
  return { ok: true, pages };
}

/** 按选的范围解出要打印的页；自定义的看 `custom`。 */
export function resolveRange(
  choice: RangeChoice,
  custom: string,
  context: RangeContext,
): RangeResult {
  switch (choice) {
    case 'all':
      return context.pageCount > 0
        ? { ok: true, pages: Array.from({ length: context.pageCount }, (_, page) => page) }
        : { ok: false, problem: t.print.problems.rangeEmpty };
    case 'current':
      return { ok: true, pages: [context.currentPage] };
    case 'selected':
      return context.selected.length > 0
        ? { ok: true, pages: context.selected }
        : { ok: false, problem: t.print.problems.noSelection };
    case 'custom':
      return parsePageList(custom, context.pageCount);
  }
}
