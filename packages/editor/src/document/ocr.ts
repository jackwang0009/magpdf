import type { Point, Rect } from '../geometry';

/**
 * 识别文字（OCR，方案 6.1、6.2）在界面这边的记录。识别结果只在本次会话里有效：不写进文件，
 * 关掉文档就没了（写入文字层、缓存在后续里程碑）。
 */

/** 识别语言：中英文混排用多语言模型，纯英文单证用英文专用模型（方案 6.5、V09 的建议）。 */
export type OcrLanguage = 'mixed' | 'english';

/** 识别出的一行。`quad` 是页面坐标（pt，左上角为原点，y 向下）的四点框：左上、右上、右下、左下。 */
export interface OcrLine {
  readonly text: string;
  readonly quad: readonly [Point, Point, Point, Point];
  readonly confidence: number;
  /** 置信度低，界面提示用户核对 */
  readonly lowConfidence: boolean;
}

/** 一页的识别状态。 */
export type OcrPageState =
  | { readonly status: 'running'; readonly language: OcrLanguage }
  | {
      readonly status: 'done';
      readonly language: OcrLanguage;
      readonly lines: readonly OcrLine[];
      /** 从发出请求到拿到结果的毫秒数 */
      readonly elapsedMs: number;
      /** 识别之后这一页又改过：行框可能对不上了 */
      readonly stale: boolean;
    }
  | { readonly status: 'failed'; readonly language: OcrLanguage; readonly message: string };

/** 某一页的某一行。 */
export interface OcrLineRef {
  readonly page: number;
  readonly line: number;
}

/** 识别面板里的查找：画布高亮所有命中的行，`focus` 那一行另外描边。 */
export interface OcrHighlight {
  readonly query: string;
  readonly focus: OcrLineRef | null;
}

/** 查找时不管大小写、全角半角和空白：“ＮＯ. 123”能用“no.123”找到。 */
export function normalizeForSearch(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

/** 在识别出的文字里找 `query`，按页序、行序列出命中的行。查找词是空的就什么也不返回。 */
export function findOcrMatches(
  pages: Readonly<Record<number, OcrPageState>> | undefined,
  query: string,
): OcrLineRef[] {
  const needle = normalizeForSearch(query);
  if (!pages || needle.length === 0) return [];
  const matches: OcrLineRef[] = [];
  const indices = Object.keys(pages)
    .map(Number)
    .sort((a, b) => a - b);
  for (const page of indices) {
    const state = pages[page];
    if (state?.status !== 'done') continue;
    state.lines.forEach((line, index) => {
      if (normalizeForSearch(line.text).includes(needle)) matches.push({ page, line: index });
    });
  }
  return matches;
}

/** 复制用的文字：一行一段，行与行之间换行。 */
export function ocrText(lines: readonly OcrLine[]): string {
  return lines.map((line) => line.text).join('\n');
}

/** 四点框的外接矩形。 */
export function quadBounds(quad: readonly Point[]): Rect {
  const xs = quad.map((p) => p.x);
  const ys = quad.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

export function sameLineRef(a: OcrLineRef | null, b: OcrLineRef | null): boolean {
  return a === b || (a !== null && b !== null && a.page === b.page && a.line === b.line);
}
