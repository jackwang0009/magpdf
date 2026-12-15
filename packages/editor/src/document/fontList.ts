import type { DocumentFont, FontState } from '@magpdf/protocol';
import { format, t } from '../i18n';

/** 字体面板一次问几页（`font.document` 一次最多 100 页，界面一批 20 页，一批回来再问下一批） */
export const FONT_SCAN_BATCH = 20;

/** 页码列表最多写几段（连续的页并成一段），再多就写前面几段加“等 n 页” */
export const FONT_PAGE_SEGMENTS = 6;

/** 一款字体：各页的结果按名字加状态合并起来 */
export interface FontRow {
  /** 列表里的标识：状态加名字 */
  readonly key: string;
  /** PDF 里的字体名，去掉了子集前缀；没有名字（Type3 之类）是空字符串 */
  readonly name: string;
  /** 名字对上的系统字体族名 */
  readonly family?: string;
  readonly state: FontState;
  /** 面板上写的名字：族名在前，PDF 里的名字在括号里；没有名字的写“没有名字的字体（Type3）” */
  readonly label: string;
  /** 用到它的页（页序号），从小到大 */
  readonly pages: readonly number[];
  /** 各页上用到它的文字对象个数的和 */
  readonly uses: number;
}

/** 面板上的排序：缺失的在最前，然后电脑上有的、标准字体、子集、已嵌入 */
const STATE_ORDER: Record<FontState, number> = {
  missing: 0,
  system: 1,
  standard: 2,
  subset: 3,
  embedded: 4,
};

/**
 * 逐批查字体的顺序（每批的页序号）：从当前页所在的那一批开始，再往后，最后回头查前面的，这样先看到眼前这几页的
 * 结果。批按页序号对齐（第 1 批是 0–19 页，第 2 批是 20–39 页……），最后一批可能不满。
 */
export function scanBatches(
  total: number,
  currentPage: number,
  size: number = FONT_SCAN_BATCH,
): number[][] {
  if (total <= 0 || size <= 0) return [];
  const count = Math.ceil(total / size);
  const current = Math.min(count - 1, Math.max(0, Math.floor(currentPage / size)));
  const order = [
    ...Array.from({ length: count - current }, (_, i) => current + i),
    ...Array.from({ length: current }, (_, i) => i),
  ];
  return order.map((batch) => {
    const from = batch * size;
    return Array.from({ length: Math.min(total, from + size) - from }, (_, i) => from + i);
  });
}

/** 面板上写的字体名：`family` 有而且和名字不一样时族名在前、PDF 里的名字在括号里；名字是空的写专门的一句 */
export function fontLabel(font: Pick<DocumentFont, 'name' | 'family'>): string {
  if (font.name === '') return t.fonts.unnamed;
  if (font.family && font.family !== font.name) {
    return format(t.fonts.nameWithFamily, { family: font.family, name: font.name });
  }
  return font.name;
}

/**
 * 把各页的结果合并成一款字体一行：名字和状态都相同的算一款，页码和个数合起来。
 * 排序：缺失的在最前，然后电脑上有的、标准字体、子集、已嵌入；同一组里按显示的名字排（简体中文的排序规则）。
 */
export function mergeFonts(pages: ReadonlyMap<number, readonly DocumentFont[]>): FontRow[] {
  const rows = new Map<
    string,
    { font: DocumentFont; family: string | undefined; pages: number[]; uses: number }
  >();
  const indexes = [...pages.keys()].sort((a, b) => a - b);
  for (const page of indexes) {
    for (const font of pages.get(page) ?? []) {
      const key = `${font.state}:${font.name}`;
      const row = rows.get(key);
      if (!row) {
        rows.set(key, { font, family: font.family, pages: [page], uses: font.uses });
        continue;
      }
      // 同一款字体在各页上的族名应该一样；万一有的页没给，用给了的
      row.family ??= font.family;
      if (row.pages.at(-1) !== page) row.pages.push(page);
      row.uses += font.uses;
    }
  }
  const merged = [...rows.entries()].map(([key, row]): FontRow => {
    const family = row.family;
    return {
      key,
      name: row.font.name,
      ...(family ? { family } : {}),
      state: row.font.state,
      label: fontLabel({ name: row.font.name, ...(family ? { family } : {}) }),
      pages: row.pages,
      uses: row.uses,
    };
  });
  return merged.sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      a.label.localeCompare(b.label, 'zh-CN') ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

/** 缺失的字体有几款 */
export function missingCount(rows: readonly FontRow[]): number {
  return rows.filter((row) => row.state === 'missing').length;
}

/**
 * 页码的写法（页序号从 0 起，显示从 1 起）：连续的页并成一段，“第 1–3、7 页”；
 * 超过 {@link FONT_PAGE_SEGMENTS} 段时写前几段加“等 n 页”（n 是一共几页）。
 */
export function formatPages(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const segments: string[] = [];
  for (let at = 0; at < sorted.length;) {
    let end = at;
    while (sorted[end + 1] === sorted[end]! + 1) end++;
    const first = sorted[at]! + 1;
    const last = sorted[end]! + 1;
    segments.push(end > at ? `${first}${t.fonts.rangeDash}${last}` : String(first));
    at = end + 1;
  }
  if (segments.length > FONT_PAGE_SEGMENTS) {
    return format(t.fonts.pagesMany, {
      pages: segments.slice(0, FONT_PAGE_SEGMENTS).join(t.fonts.pageSeparator),
      n: sorted.length,
    });
  }
  return format(t.fonts.pagesList, { pages: segments.join(t.fonts.pageSeparator) });
}

/**
 * 点一款字体翻到哪一页：用到它的页里离当前页最近的一页；当前页就用到它时不动（返回 null）。
 * 一样近的取后面的那一页。
 */
export function pageToShow(pages: readonly number[], currentPage: number): number | null {
  if (pages.length === 0 || pages.includes(currentPage)) return null;
  let best = pages[0]!;
  for (const page of pages) {
    const distance = Math.abs(page - currentPage);
    const bestDistance = Math.abs(best - currentPage);
    if (distance < bestDistance || (distance === bestDistance && page > best)) best = page;
  }
  return best;
}
