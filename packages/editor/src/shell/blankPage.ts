import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import type { NewDocumentSource } from './editorHost';

/**
 * 新建空白文档时的纸张设置（方案 11.7、《交互设计》6.1）：尺寸预设或自定义的宽高、方向、页数，以及换算和检查。
 * 范围和主进程、引擎一致：一边 10–5080 mm（PDF 页面的上限 14400 pt），页数 1–500；主进程和引擎收到之后还会再查一遍。
 */
export const MIN_SIDE_MM = 10;
export const MAX_SIDE_MM = 5080;
export const MIN_PAGES = 1;
export const MAX_PAGES = 500;

export type PaperPresetId = 'a4' | 'letter' | '100x150' | '100x100' | '4x6' | '60x40' | '50x30';
/** 纸张的选择：一个预设，或者自定义宽高。 */
export type PaperChoice = PaperPresetId | 'custom';

/**
 * 尺寸预设：宽、高是自然方向下的 mm。60×40、50×30 的标签是横向的，其余纵向（100×100 是正方形）；
 * 选了预设之后点“横向”“纵向”只是把宽高对调。
 */
export const PAPER_PRESETS: Readonly<Record<PaperPresetId, { width: number; height: number }>> = {
  a4: { width: 210, height: 297 },
  letter: { width: 215.9, height: 279.4 },
  '100x150': { width: 100, height: 150 },
  '100x100': { width: 100, height: 100 },
  '4x6': { width: 101.6, height: 152.4 },
  '60x40': { width: 60, height: 40 },
  '50x30': { width: 50, height: 30 },
};

/** 对话框里列出的纸张，自定义在最后。 */
export const PAPER_CHOICES: readonly PaperChoice[] = [
  'a4',
  'letter',
  '100x150',
  '100x100',
  '4x6',
  '60x40',
  '50x30',
  'custom',
];

/**
 * 对话框里填的。宽、高、页数是输入框里的文字：填错了也得留着让用户改。选预设时宽、高显示预设的数（按现在的方向），
 * 输入框不能改；选自定义时才能填。
 */
export interface BlankFields {
  readonly paper: PaperChoice;
  /** 宽、高（mm） */
  readonly width: string;
  readonly height: string;
  /** 横向。自定义时跟着填的宽高变（宽大于高就是横向），宽高一样大时记着最后点的那个 */
  readonly landscape: boolean;
  readonly pages: string;
}

/** 数在输入框里的样子：最多两位小数，去掉多余的 0。 */
export function mmText(mm: number): string {
  return String(Math.round(mm * 100) / 100);
}

/** 选了预设：宽、高换成预设的数，方向取预设的自然方向；页数不动。选自定义：宽、高、方向都留着。 */
export function choosePaper(fields: BlankFields, paper: PaperChoice): BlankFields {
  if (paper === 'custom') return { ...fields, paper };
  const { width, height } = PAPER_PRESETS[paper];
  return {
    paper,
    width: mmText(width),
    height: mmText(height),
    landscape: width > height,
    pages: fields.pages,
  };
}

/** 一开始：A4、纵向、一页。 */
export const DEFAULT_BLANK_FIELDS: BlankFields = choosePaper(
  { paper: 'custom', width: '', height: '', landscape: false, pages: '1' },
  'a4',
);

/** 输入框里的文字是个数就取它；空的、不是数返回 null。 */
function numberOf(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** 改自定义的宽或高。方向跟着变：宽大于高是横向，宽小于高是纵向；一样大、或者还没填成数时不变。 */
export function editSide(fields: BlankFields, side: 'width' | 'height', text: string): BlankFields {
  const next = side === 'width' ? { ...fields, width: text } : { ...fields, height: text };
  const width = numberOf(next.width);
  const height = numberOf(next.height);
  if (width === null || height === null || width === height) return next;
  return { ...next, landscape: width > height };
}

export function editPages(fields: BlankFields, text: string): BlankFields {
  return { ...fields, pages: text };
}

/**
 * 点“纵向”“横向”：方向不一样就把宽、高对调（预设的数也跟着对调）。正方形对调了看不出区别，方向的选择照样跟着点的走。
 */
export function chooseOrientation(fields: BlankFields, landscape: boolean): BlankFields {
  if (landscape === fields.landscape) return fields;
  return { ...fields, width: fields.height, height: fields.width, landscape };
}

/** 每一项不合法的原因（给用户看的话）；合法的是 null。 */
export interface BlankProblems {
  readonly width: string | null;
  readonly height: string | null;
  readonly pages: string | null;
}

/** 检查的结果：填对了的几项（宽、高 mm）和页数；没填对的是 null，原因在 `problems` 里。 */
export interface BlankCheck {
  readonly width: number | null;
  readonly height: number | null;
  readonly pages: number | null;
  readonly problems: BlankProblems;
}

function checkSide(text: string, name: string): { value: number | null; problem: string | null } {
  const value = numberOf(text);
  if (value === null) {
    return { value: null, problem: format(t.templates.paper.sideNumber, { name }) };
  }
  if (value < MIN_SIDE_MM || value > MAX_SIDE_MM) {
    return {
      value: null,
      problem: format(t.templates.paper.sideRange, { name, min: MIN_SIDE_MM, max: MAX_SIDE_MM }),
    };
  }
  return { value, problem: null };
}

export function checkBlank(fields: BlankFields): BlankCheck {
  const width = checkSide(fields.width, t.templates.paper.widthName);
  const height = checkSide(fields.height, t.templates.paper.heightName);
  const count = numberOf(fields.pages);
  const pagesOk =
    count !== null && Number.isInteger(count) && count >= MIN_PAGES && count <= MAX_PAGES;
  return {
    width: width.value,
    height: height.value,
    pages: pagesOk ? count : null,
    problems: {
      width: width.problem,
      height: height.problem,
      pages: pagesOk
        ? null
        : format(t.templates.paper.pagesRange, { min: MIN_PAGES, max: MAX_PAGES }),
    },
  };
}

/** 填的都对时，交给宿主新建用的参数（宽、高换成 pt）；有一项不对是 null。 */
export function blankSource(
  check: BlankCheck,
): Extract<NewDocumentSource, { kind: 'blank' }> | null {
  const { width, height, pages } = check;
  if (width === null || height === null || pages === null) return null;
  return { kind: 'blank', width: mmToPt(width), height: mmToPt(height), pages };
}

/** 示意图下面的一行：“210 × 297 mm · 1 页”；还没填对的写成“—”。 */
export function blankSummary(check: BlankCheck): string {
  return format(t.templates.paper.summary, {
    w: check.width === null ? '—' : mmText(check.width),
    h: check.height === null ? '—' : mmText(check.height),
    pages: check.pages ?? '—',
  });
}

/** 示意图里页面的大小（像素）：长边画满 `box`，另一边按比例缩；细得看不见的页面也至少留 `MIN_PREVIEW` 像素。 */
export const MIN_PREVIEW = 3;

export function previewSize(
  width: number,
  height: number,
  box: number,
): { width: number; height: number } {
  const scale = box / Math.max(width, height);
  return {
    width: Math.max(MIN_PREVIEW, Math.round(width * scale)),
    height: Math.max(MIN_PREVIEW, Math.round(height * scale)),
  };
}
