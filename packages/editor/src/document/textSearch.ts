/**
 * 查找的匹配规则（《交互设计》6.17，识别面板的查找也用）：不分大小写、全角半角，不管空白，各种横线、弯引号当成键盘上的
 * 那个。页面里的字（`text.page`）另外认行尾断词的连字符：`ship-⏎ment` 用“shipment”“ship-ment”都找得到。
 */

/** 这些字要和前一个字合起来做 NFKC：组合记号、半角的浊点和半浊点、谚文的中声和终声。 */
const JOINS_PREVIOUS = /[\p{M}\uFF9E\uFF9F\u1160-\u11FF]/u;
const SPACE = /\s/;

/**
 * 键盘上打不出来的横线、引号读成键盘上的那个（全角的 NFKC 已经会转）：单据里“PO-2026-001”这样的号码，文件里常是
 * 别的横线；弯引号也一样。
 */
const AS_TYPED: ReadonlyMap<string, string> = new Map([
  // U+2010–U+2015 各种连字符、破折号，U+2212 减号
  ...[...'\u2010\u2011\u2012\u2013\u2014\u2015\u2212'].map((c) => [c, '-'] as const),
  // 弯单引号、字母撇号
  ...[...'\u2018\u2019\u02bc'].map((c) => [c, "'"] as const),
  // 弯双引号
  ...[...'\u201c\u201d'].map((c) => [c, '"'] as const),
]);

/** 软连字符：`text.page` 里行尾断词的连字符写成它。 */
export const SOFT_HYPHEN = '\u00ad';

/** 软连字符怎么读：照原样、当它不在（断开的两半接起来）、当成“-”。 */
export type SoftHyphen = 'keep' | 'drop' | 'dash';

/** 归一成查找用的样子的文字，每个编码单元记着它原来是第几个字到第几个字（码位，不含 `to`）。 */
export interface FoldedText {
  readonly text: string;
  readonly from: readonly number[];
  readonly to: readonly number[];
}

/**
 * 查找时不管大小写、全角半角和空白：NFKC、转小写、去掉空白，横线、引号按 {@link AS_TYPED}。NFKC 会把一个字变成几个
 * （“㎏”成“kg”），也会把几个字合成一个（“ｶﾞ”成“ガ”），所以归一出来的每个单元记下它原来的位置。
 */
export function foldForSearch(source: string, softHyphen: SoftHyphen = 'keep'): FoldedText {
  // 攒成数组最后一次拼起来：一个字一个字往字符串上加的话，长页面要留着一长串拼接记录
  const units: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  const add = (piece: string, start: number, end: number) => {
    const read =
      softHyphen !== 'keep' && piece.includes(SOFT_HYPHEN)
        ? piece.split(SOFT_HYPHEN).join(softHyphen === 'dash' ? '-' : '')
        : piece;
    for (let i = 0; i < read.length; i++) {
      const unit = read.charAt(i);
      if (SPACE.test(unit)) continue;
      units.push(AS_TYPED.get(unit) ?? unit);
      from.push(start);
      to.push(end);
    }
  };
  const points = Array.from(source);
  if (source.normalize('NFKC') === source) {
    // 本来就是归一好的（中文、英文大多如此）：逐字转小写就行
    points.forEach((point, index) => add(point.toLowerCase(), index, index + 1));
  } else {
    for (let start = 0; start < points.length;) {
      let end = start + 1;
      while (end < points.length && JOINS_PREVIOUS.test(points[end]!)) end++;
      const single = end === start + 1 && points[start]!.charCodeAt(0) < 0x80;
      const piece = single ? points[start]! : points.slice(start, end).join('').normalize('NFKC');
      add(piece.toLowerCase(), start, end);
      start = end;
    }
  }
  return { text: units.join(''), from, to };
}

/** 查找词归一后的样子：“ＮＯ. 123”能用“no.123”找到。 */
export function normalizeForSearch(text: string): string {
  return foldForSearch(text).text;
}

/** 在页面文字里找时的查找词：和页面文字一样归一，贴进来的软连字符不算数。 */
export function pageNeedle(query: string): string {
  return foldForSearch(query, 'drop').text;
}

/**
 * 一页文字整理成查找用的样子。只留整理好的字符串，不留每个字原来的位置：几百页的文档那张表太大，有命中时才重新算。
 */
export interface SearchablePage {
  /** 软连字符当它不在 */
  readonly joined: string;
  /** 软连字符当成“-”；页上没有软连字符时是 null（和 `joined` 一样） */
  readonly dashed: string | null;
}

export function searchablePage(text: string): SearchablePage {
  return {
    joined: foldForSearch(text, 'drop').text,
    dashed: text.includes(SOFT_HYPHEN) ? foldForSearch(text, 'dash').text : null,
  };
}

const NO_RANGES = new Uint32Array(0);

/** 一种读法里命中的各段，写成 [from0, to0, from1, to1, …]（原文的码位序号）。 */
function rangesOf(
  text: string,
  reading: 'drop' | 'dash',
  folded: string,
  needle: string,
): number[] {
  const hits: number[] = [];
  for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, at + needle.length)) {
    hits.push(at);
  }
  if (hits.length === 0) return hits;
  const { from, to } = foldForSearch(text, reading);
  return hits.flatMap((at) => [from[at]!, to[at + needle.length - 1]!]);
}

/** 两种读法的命中按先后并起来：找到同一段（有重叠）的只算一处。 */
function mergeRanges(a: readonly number[], b: readonly number[]): number[] {
  const merged: number[] = [];
  let i = 0;
  let j = 0;
  let end = 0;
  while (i < a.length || j < b.length) {
    const takeA = j >= b.length || (i < a.length && (a[i]! - b[j]! || a[i + 1]! - b[j + 1]!) <= 0);
    const [from, to] = takeA ? [a[i]!, a[i + 1]!] : [b[j]!, b[j + 1]!];
    if (takeA) i += 2;
    else j += 2;
    if (from < end) continue;
    merged.push(from, to);
    end = to;
  }
  return merged;
}

/**
 * `needle`（{@link pageNeedle}）在一页上命中的各段，按先后写成 [from0, to0, from1, to1, …]：`text.page` 的文字里
 * 第几个字到第几个字（码位，不含 `to`）。一处命中占两个数，不给每一处建对象（“e”这样的词能有十几万处）。
 */
export function findInPage(text: string, page: SearchablePage, needle: string): Uint32Array {
  if (needle.length === 0) return NO_RANGES;
  let ranges = rangesOf(text, 'drop', page.joined, needle);
  if (page.dashed !== null) {
    ranges = mergeRanges(ranges, rangesOf(text, 'dash', page.dashed, needle));
  }
  return ranges.length === 0 ? NO_RANGES : Uint32Array.from(ranges);
}
