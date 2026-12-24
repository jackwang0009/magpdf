/**
 * 扫描页放倒、放歪的提示和「纠偏」（《交互设计》5.6）：识别结果里的方向、哪几页放倒了、哪些页不能纠偏。识别面板、
 * 文档顶部的提示条、页面菜单、页面面板右键都走这里；做的那一步在宿主里（`EditorHost.turnPages`、`deskewPages`）。
 */
import type { OcrPageResult } from '@magpdf/protocol';
import type { OcrPageState, PageTurn } from '../document/ocr';
import type { PageSnapshot } from '../document/types';
import { format, t } from '../i18n';
import type { DocumentState } from './editorStore';
import { documentRestriction, pageReason, readOnlyReason } from './pageAccess';

/** 图像盖住页面这么大比例以上才算扫描页，和引擎认扫描页的数（`scan_page.rs`）一样 */
const SCAN_COVERAGE = 0.6;
/** 一句话里最多列出几个页码，再多就只说几页 */
const LISTED_PAGES = 5;

/** 识别结果里说的方向，放进识别记录。 */
export function tiltOf(result: Pick<OcrPageResult, 'turn' | 'skew'>): {
  turn?: PageTurn;
  skew?: number;
} {
  const { turn, skew } = result;
  return {
    ...(turn === 90 || turn === 180 || turn === 270 ? { turn } : {}),
    ...(skew !== undefined && skew !== 0 ? { skew } : {}),
  };
}

/**
 * 这一页放得不正的样子：放倒了（`turn`）只说放倒，否则说歪了多少（`skew`）。正着的、没识别过的、识别之后又改过
 * 的（结果对不上现在的样子）是 null。
 */
export function pageTilt(
  state: OcrPageState | undefined,
): { readonly turn: PageTurn } | { readonly skew: number } | null {
  if (state?.status !== 'done' || state.stale) return null;
  if (state.turn !== undefined) return { turn: state.turn };
  return state.skew !== undefined ? { skew: state.skew } : null;
}

/** 认出放倒了的页（页序号，从小到大）。 */
export function turnedPages(ocr: DocumentState['ocr']): number[] {
  return Object.entries(ocr ?? {})
    .filter(([, state]) => state.status === 'done' && !state.stale && state.turn !== undefined)
    .map(([index]) => Number(index))
    .sort((a, b) => a - b);
}

/** 提示里说哪几页（页序号从 0 开始）：“第 3、5 页”，多了说“有 12 页”。 */
export function pageList(indices: readonly number[]): string {
  if (indices.length > LISTED_PAGES) return format(t.tilt.manyPages, { n: indices.length });
  const pages = [...indices]
    .sort((a, b) => a - b)
    .map((index) => index + 1)
    .join(t.overlayOnly.pageSeparator);
  return format(t.tilt.pages, { pages });
}

/** 按页面快照记着：菜单每次 store 变了（鼠标一动）都来问，页上对象多时不重算 */
const notScan = new WeakMap<PageSnapshot, boolean>();

/**
 * 看对象就知道这一页不是扫描页：页上的图像和内容组（扫描软件常把整页图包在内容组里）盖不到页面的六成。后来放上去
 * 的文字、图形不影响。套打底图是拿来对位置的，不算。对象还没取来、空白的页说不准，当作可能是，交给引擎判断。
 */
export function surelyNotScan(page: PageSnapshot): boolean {
  let known = notScan.get(page);
  if (known === undefined) {
    known = page.objects.length > 0 && imageCoverage(page) < SCAN_COVERAGE;
    notScan.set(page, known);
  }
  return known;
}

function imageCoverage(page: PageSnapshot): number {
  let covered = 0;
  for (const object of page.objects) {
    if ((object.type !== 'image' && object.type !== 'form') || object.backdrop) continue;
    const { x, y, width, height } = object.bbox;
    const w = Math.min(x + width, page.width) - Math.max(x, 0);
    const h = Math.min(y + height, page.height) - Math.max(y, 0);
    if (w > 0 && h > 0) covered += w * h;
  }
  return covered / (page.width * page.height);
}

/**
 * 这几页为什么不能纠偏（菜单、右键、识别面板的按钮灰着，悬停写这一句）；能做是 null。纠偏改的是页上的内容：整份
 * 文档不许修改、只能添加内容的页、不是扫描页的都做不了。有一页做不了整个都不做。
 */
export function deskewBlocked(
  doc: DocumentState | undefined,
  pages: readonly number[],
): string | null {
  if (!doc) return null;
  const restricted = documentRestriction(doc, 'modify');
  if (restricted !== null) return restricted;
  const frozen = pages.filter((index) => doc.snapshot.pages[index]?.overlayOnly !== undefined);
  if (frozen.length > 0) {
    const locked = frozen.filter((index) => readOnlyReason(doc.snapshot.pages[index]) !== null);
    if (locked.length > 0) {
      return pageReason(locked, readOnlyReason(doc.snapshot.pages[locked[0]!])!);
    }
    return format(t.tilt.onlyAddContent, { pages: pageList(frozen) });
  }
  const scans = new Set(doc.ocrAuto?.scanPages);
  const others = pages.filter((index) => {
    const page = doc.snapshot.pages[index];
    return page !== undefined && !scans.has(index) && surelyNotScan(page);
  });
  return others.length > 0 ? format(t.tilt.notScan, { pages: pageList(others) }) : null;
}
