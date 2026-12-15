import { SEAM_SEAL_MAX_PAGES } from '@magpdf/protocol';
import type { SeamEdge } from '@magpdf/protocol';
import type { SeamSealRequest } from '../document/documentEditor';
import {
  SEAM_STRIP_MIN_MM,
  SEAM_STRIP_WARN_MM,
  SEAM_WIDTH_MAX_MM,
  SEAM_WIDTH_MIN_MM,
  seamStripColumns,
} from '../document/seamGeometry';
import { mmToPt, ptToMm } from '../geometry';
import { format, t } from '../i18n';
import { parsePageList } from './printRange';

/**
 * 「骑缝章」对话框里的逻辑（《交互设计》6.10）：默认值、页码范围的解析、每条的宽度分档、印章会不会比页面还高，
 * 以及最后发给修改入口的请求。都是纯函数，界面只管把结果画出来。
 */

/** 印章宽度、距页面顶部的默认值（mm）。 */
export const SEAM_WIDTH_DEFAULT_MM = 40;
export const SEAM_TOP_DEFAULT_MM = 20;

/** 页码范围：全部页，或者自己写的页码。 */
export type SeamRangeMode = 'all' | 'custom';

/** 对话框里填的东西（输入框里的文字原样记着，写没写对由 {@link evaluateSeamForm} 判断）。 */
export interface SeamFormFields {
  readonly rangeMode: SeamRangeMode;
  readonly rangeText: string;
  readonly edge: SeamEdge;
  /** 印章宽度（mm） */
  readonly width: string;
  /** 每一页上下居中；不勾时按 `top` 的距离 */
  readonly centered: boolean;
  /** 距页面顶部（mm） */
  readonly top: string;
}

/** 页码（页序号，从 0 数，从小到大）写成 `1-3, 5` 这样，连着的页合成一段。 */
export function formatPageList(pages: readonly number[]): string {
  const parts: string[] = [];
  let start = 0;
  while (start < pages.length) {
    let end = start;
    while (end + 1 < pages.length && pages[end + 1] === pages[end]! + 1) end++;
    parts.push(end > start ? `${pages[start]! + 1}-${pages[end]! + 1}` : String(pages[start]! + 1));
    start = end + 1;
  }
  return parts.join(', ');
}

/**
 * 打开对话框时填什么：页面面板里选中了不止一页，就填选中的页；否则是全部页，文档超过一次能盖的页数时
 * 改成页码范围 `1-200`。`selected` 是页面面板里选中的页（页序号，从小到大）。
 */
export function defaultSeamFields(pageCount: number, selected: readonly number[]): SeamFormFields {
  const picked = selected.filter((page) => page >= 0 && page < pageCount);
  const range: Pick<SeamFormFields, 'rangeMode' | 'rangeText'> =
    picked.length > 1
      ? { rangeMode: 'custom', rangeText: formatPageList(picked) }
      : pageCount > SEAM_SEAL_MAX_PAGES
        ? { rangeMode: 'custom', rangeText: `1-${SEAM_SEAL_MAX_PAGES}` }
        : { rangeMode: 'all', rangeText: '' };
  return {
    ...range,
    edge: 'right',
    width: String(SEAM_WIDTH_DEFAULT_MM),
    centered: true,
    top: String(SEAM_TOP_DEFAULT_MM),
  };
}

export type SeamPagesResult =
  | { readonly ok: true; readonly pages: readonly number[] }
  | { readonly ok: false; readonly problem: string };

/**
 * 解出要盖的页：页序号，不重复，按页面先后排（分片的先后就是页的先后，页码写的先后不算）。
 * 少于 2 页、多于一次能盖的页数、页码写得不对都给出可以直接显示的原因。
 */
export function resolveSeamPages(
  mode: SeamRangeMode,
  text: string,
  pageCount: number,
): SeamPagesResult {
  const parsed =
    mode === 'all'
      ? ({ ok: true, pages: Array.from({ length: pageCount }, (_, page) => page) } as const)
      : parsePageList(text, pageCount, t.seam.problems.rangeEmpty);
  if (!parsed.ok) return parsed;
  const pages = [...new Set(parsed.pages)].sort((a, b) => a - b);
  if (pages.length < 2) return { ok: false, problem: t.seam.problems.tooFew };
  if (pages.length > SEAM_SEAL_MAX_PAGES) {
    return {
      ok: false,
      problem: format(t.seam.problems.tooMany, { max: SEAM_SEAL_MAX_PAGES, n: pages.length }),
    };
  }
  return { ok: true, pages };
}

/** 一页显示出来的大小（pt）。 */
export interface SeamPageSize {
  readonly width: number;
  readonly height: number;
}

/** 印章图片的像素尺寸；还没选印章、读不出尺寸时是 null。 */
export interface SeamImageSize {
  readonly pixelWidth: number;
  readonly pixelHeight: number;
}

/** 填的东西查一遍的结果。 */
export interface SeamPlan {
  /** 要盖的页（页序号，按页面先后）；页码不对时为 null */
  readonly pages: readonly number[] | null;
  /** 印章宽度（mm）；没写对时为 null */
  readonly widthMm: number | null;
  /** 距页面顶部（mm）；上下居中或者没写对时为 null */
  readonly topMm: number | null;
  /** 每条平均多宽（mm）；页码或宽度不对时为 null */
  readonly stripMm: number | null;
  /** 每条窄到难以辨认：照样能盖，提醒一声 */
  readonly narrow: boolean;
  /** 整枚印章的高（mm）；没选印章或宽度不对时为 null */
  readonly heightMm: number | null;
  /** 各处的问题，没有问题的没有这一项；有任何一处，就不能盖 */
  readonly problems: {
    /** 页码范围 */
    readonly range?: string;
    /** 印章宽度 */
    readonly width?: string;
    /** 距页面顶部 */
    readonly top?: string;
    /** 每条太窄、图片太小，切不出这么多条 */
    readonly strip?: string;
    /** 印章比某一页还高，或者伸出了那一页的底边 */
    readonly fit?: string;
  };
  /** 一处问题也没有（还要选了印章才能盖） */
  readonly ok: boolean;
}

/** 输入框里的数：全角数字也认；不是数时为 null。 */
function parseNumber(text: string): number | null {
  const trimmed = text.normalize('NFKC').trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** 毫米，保留一位小数，用在提示里。 */
export function mmText(mm: number): string {
  return mm.toFixed(1);
}

/**
 * 查一遍对话框里填的东西。`pageSizes` 是文档每一页的显示尺寸（pt）；`image` 是选好的印章的像素尺寸，
 * 没选或者读不出尺寸时为 null（这时不查印章高、图片够不够切）。
 */
export function evaluateSeamForm(
  fields: SeamFormFields,
  pageSizes: readonly SeamPageSize[],
  image: SeamImageSize | null,
): SeamPlan {
  const problems: { -readonly [K in keyof SeamPlan['problems']]: string } = {};

  const range = resolveSeamPages(fields.rangeMode, fields.rangeText, pageSizes.length);
  const pages = range.ok ? range.pages : null;
  if (!range.ok) problems.range = range.problem;

  const width = parseNumber(fields.width);
  const widthMm =
    width !== null && width >= SEAM_WIDTH_MIN_MM && width <= SEAM_WIDTH_MAX_MM ? width : null;
  if (widthMm === null) {
    problems.width = format(t.seam.problems.width, {
      min: SEAM_WIDTH_MIN_MM,
      max: SEAM_WIDTH_MAX_MM,
    });
  }

  let topMm: number | null = null;
  if (!fields.centered) {
    const top = parseNumber(fields.top);
    if (top !== null && top >= 0) topMm = top;
    else problems.top = t.seam.problems.top;
  }

  let stripMm: number | null = null;
  let narrow = false;
  if (pages && widthMm !== null) {
    const count = pages.length;
    stripMm = widthMm / count;
    let narrowest = stripMm;
    if (image) {
      if (image.pixelWidth < count) {
        problems.strip = format(t.seam.problems.imageTooSmall, { n: count });
      } else {
        // 最窄的一条：图片按像素列切，各条差不多宽，差一列
        let columns = image.pixelWidth;
        for (let i = 0; i < count; i++) {
          const [from, to] = seamStripColumns(image.pixelWidth, count, i);
          columns = Math.min(columns, to - from);
        }
        narrowest = (widthMm * columns) / image.pixelWidth;
      }
    }
    if (!problems.strip && narrowest < SEAM_STRIP_MIN_MM) {
      problems.strip = t.seam.problems.tooNarrow;
    }
    narrow = !problems.strip && stripMm < SEAM_STRIP_WARN_MM;
  }

  let heightMm: number | null = null;
  if (widthMm !== null && image) {
    heightMm = (widthMm * image.pixelHeight) / image.pixelWidth;
    if (pages) {
      // 看最矮的那一页：它放得下，别的页都放得下
      let shortest = pages[0]!;
      for (const page of pages) {
        if ((pageSizes[page]?.height ?? Infinity) < (pageSizes[shortest]?.height ?? Infinity)) {
          shortest = page;
        }
      }
      const pageHeight = pageSizes[shortest]?.height;
      if (pageHeight !== undefined) {
        const shown = {
          n: shortest + 1,
          h: mmText(heightMm),
          p: mmText(ptToMm(pageHeight)),
        };
        if (fields.centered) {
          if (mmToPt(heightMm) > pageHeight) {
            problems.fit = format(t.seam.problems.tooTall, shown);
          }
        } else if (topMm !== null && mmToPt(topMm) + mmToPt(heightMm) > pageHeight) {
          problems.fit = format(t.seam.problems.topTooLow, { ...shown, top: mmText(topMm) });
        }
      }
    }
  }

  return {
    pages,
    widthMm,
    topMm,
    stripMm,
    narrow,
    heightMm,
    problems,
    ok: Object.keys(problems).length === 0,
  };
}

/**
 * 发给修改入口的请求：页序号、印章（文件名和 Base64）、盖在哪一边、宽度换成 pt、距页面顶部换成 pt
 * （上下居中是 null）。有问题时不能盖，返回 null。
 */
export function buildSeamRequest(
  fields: SeamFormFields,
  plan: SeamPlan,
  stamp: { readonly name: string; readonly data: string },
): SeamSealRequest | null {
  if (!plan.ok || !plan.pages || plan.widthMm === null) return null;
  if (!fields.centered && plan.topMm === null) return null;
  return {
    pages: plan.pages,
    name: stamp.name,
    data: stamp.data,
    edge: fields.edge,
    width: mmToPt(plan.widthMm),
    top: fields.centered || plan.topMm === null ? null : mmToPt(plan.topMm),
  };
}
