/**
 * 存为模板时的检查（方案 10.3，《交互设计》6.2）：把查到的东西说成对话框里的几行，以及存好以后状态栏说的话。
 * 只提示，不拦着存。怎么查见 `useTemplateChecks`。
 */
import type { DocumentFont } from '@magpdf/protocol';
import type { PageEditability, PageObjectMarks } from '../document/documentEditor';
import { mergeFonts } from '../document/fontList';
import type { FontRow } from '../document/fontList';
import type { OcrAutoState, OcrPageState } from '../document/ocr';
import { format, t } from '../i18n';
import type { StatusTone } from '../store/editorStore';
import type { StoredTemplate } from './editorHost';
import type { PageScan } from './panels/usePageScan';

/** 在查、没问题、要注意、只是说明 */
export type CheckState = 'busy' | 'ok' | 'warn' | 'info';

export interface CheckLine {
  readonly text: string;
  /** 页码、字体名没写全时，悬停说明里的全部 */
  readonly title?: string;
}

export interface CheckRow {
  readonly id: 'pages' | 'fonts' | 'locks';
  readonly state: CheckState;
  readonly lines: readonly CheckLine[];
}

export interface ScanRow {
  readonly id: 'scan';
  readonly state: CheckState;
  readonly lines: readonly CheckLine[];
  /** 还没识别好的扫描页（页序号）；有的话给「识别这几页」 */
  readonly pending: readonly number[];
  /** 点过「识别这几页」、还在识别时：点的那几页做完几页、一共几页 */
  readonly progress: { readonly done: number; readonly total: number } | null;
}

/** 一种按页查的结果（{@link PageScan}）里用到的部分 */
type Scanned<T> = Pick<PageScan<T>, 'status' | 'pages' | 'scanned' | 'total' | 'error'>;

/** 页码超过这么多页时，只写前 {@link SHOWN_PAGES} 页和总数 */
const LISTED_PAGES = 8;
const SHOWN_PAGES = 3;
/** 字体超过这么多款时，只写前这么多款和总数 */
const LISTED_FONTS = 6;

/** 几页（页序号）的说法：“第 3、7 页”；多于 8 页时“第 3、7、9…等 12 页”，全部放在 `title` 里 */
export function pageList(pages: readonly number[]): CheckLine {
  const { check } = t.templates;
  const numbers = pages.map((page) => page + 1);
  const all = format(check.pages, { pages: numbers.join(check.listSeparator) });
  if (numbers.length <= LISTED_PAGES) return { text: all };
  const first = numbers.slice(0, SHOWN_PAGES).join(check.listSeparator);
  return { text: format(check.manyPages, { pages: first, n: numbers.length }), title: all };
}

/** 几款字体的说法：“宋体、黑体”；多于 6 款时只写前 6 款和总数，全部放在 `title` 里 */
export function fontList(names: readonly string[]): CheckLine {
  const { check } = t.templates;
  const all = names.join(check.listSeparator);
  if (names.length <= LISTED_FONTS) return { text: all };
  const first = names.slice(0, LISTED_FONTS).join(check.listSeparator);
  return { text: format(check.manyFonts, { fonts: first, n: names.length }), title: all };
}

/** 把页码、字体名填进一句话里 */
function listed(
  template: string,
  key: 'pages' | 'fonts',
  list: CheckLine,
  values: Record<string, string> = {},
): CheckLine {
  return {
    text: format(template, { ...values, [key]: list.text }),
    ...(list.title === undefined ? {} : { title: list.title }),
  };
}

/** 还没查完（`busy` 里可以写 `{done}`、`{total}`）或者没查成时的那一行 */
function unfinished<T>(id: CheckRow['id'], scan: Scanned<T>, busy: string): CheckRow {
  if (scan.status === 'failed') {
    const text = format(t.templates.check.failed, { reason: scan.error ?? '' });
    return { id, state: 'warn', lines: [{ text }] };
  }
  const text = format(busy, { done: scan.scanned, total: scan.total });
  return { id, state: 'busy', lines: [{ text }] };
}

/** 页面能不能改原有的内容 */
export function pagesRow(scan: Scanned<PageEditability['editable']>): CheckRow {
  const { check } = t.templates;
  if (scan.status !== 'done') return unfinished('pages', scan, check.checkingPages);
  const pagesThat = (editable: PageEditability['editable']) =>
    [...scan.pages]
      .filter(([, value]) => value === editable)
      .map(([page]) => page)
      .sort((a, b) => a - b);
  const addOnly = pagesThat('addOnly');
  const viewOnly = pagesThat('viewOnly');
  const lines = [
    ...(addOnly.length > 0 ? [listed(check.pagesAddOnly, 'pages', pageList(addOnly))] : []),
    ...(viewOnly.length > 0 ? [listed(check.pagesViewOnly, 'pages', pageList(viewOnly))] : []),
  ];
  return lines.length > 0
    ? { id: 'pages', state: 'warn', lines }
    : { id: 'pages', state: 'ok', lines: [{ text: check.pagesEditable }] };
}

export interface ScanInput {
  readonly auto: OcrAutoState | undefined;
  readonly results: Readonly<Record<number, OcrPageState>> | undefined;
  /** 这一页已经有识别文字层 */
  readonly layered: (page: number) => boolean;
  /** 偏好设置“保存时写入文字层” */
  readonly writeOnSave: boolean;
  /** 这几页要是写不进文字层，哪几页、为什么（`addBlockedOnPages`）；都写得进是 null */
  readonly blocked: (pages: readonly number[]) => string | null;
  /** 点过「识别这几页」的页 */
  readonly requested: readonly number[];
}

/**
 * 扫描页的文字识别了没有。没有扫描页时没有这一行。识别之后页面改过的（`stale`）算没识别。识别好了的还要看存的时候
 * 写不写得进去：偏好设置关了（手动写过文字层的页不算）、页面只能查看、文档不许修改时写不进。
 */
export function scanRow(input: ScanInput): ScanRow | null {
  const { check } = t.templates;
  const { auto, results = {}, requested } = input;
  const idle = { pending: [], progress: null };
  if (!auto?.checked) {
    return { id: 'scan', state: 'busy', lines: [{ text: check.checkingScans }], ...idle };
  }
  if (auto.scanPages.length === 0) return null;
  const pending = auto.scanPages.filter((page) => {
    const result = results[page];
    return !(result?.status === 'done' && !result.stale);
  });
  if (pending.length > 0) {
    // 失败原因一样的几页合成一句
    const failures = new Map<string, number[]>();
    for (const page of pending) {
      const result = results[page];
      if (result?.status !== 'failed') continue;
      failures.set(result.message, [...(failures.get(result.message) ?? []), page]);
    }
    const running = requested.filter((page) => results[page]?.status === 'running').length;
    const progress =
      running > 0 ? { done: requested.length - running, total: requested.length } : null;
    return {
      id: 'scan',
      state: progress ? 'busy' : 'warn',
      lines: [
        listed(check.scansMissing, 'pages', pageList(pending)),
        ...[...failures].map(([reason, pages]) =>
          listed(check.recognizeFailed, 'pages', pageList(pages), { reason }),
        ),
      ],
      pending,
      progress,
    };
  }
  const unwritten = auto.scanPages.filter((page) => {
    const result = results[page];
    return result?.status === 'done' && result.lines.length > 0 && !input.layered(page);
  });
  let warning: string | null = null;
  if (unwritten.length > 0) {
    if (!input.writeOnSave) warning = check.scansNotWritten;
    else {
      const blocked = input.blocked(unwritten);
      if (blocked !== null) warning = format(check.scansBlocked, { blocked });
    }
  }
  return {
    id: 'scan',
    state: warning === null ? 'ok' : 'warn',
    lines: [{ text: warning ?? check.scansDone }],
    ...idle,
  };
}

/** 字体：缺失的、只嵌了子集的（这台电脑上有没有同名字体分开说） */
export function fontsRow(scan: Scanned<readonly DocumentFont[]>): CheckRow {
  const { check } = t.templates;
  if (scan.status !== 'done') return unfinished('fonts', scan, check.checkingFonts);
  const rows = mergeFonts(scan.pages);
  // 同名的合成一个
  const names = (matches: (row: FontRow) => boolean) => [
    ...new Set(rows.filter(matches).map((row) => row.label)),
  ];
  const missing = names((row) => row.state === 'missing');
  const elsewhere = names((row) => row.state === 'subset' && row.family === undefined);
  const local = names((row) => row.state === 'subset' && row.family !== undefined);
  const lines = [
    ...(missing.length > 0 ? [listed(check.fontsMissing, 'fonts', fontList(missing))] : []),
    ...(elsewhere.length > 0
      ? [listed(check.fontsSubsetElsewhere, 'fonts', fontList(elsewhere))]
      : []),
    ...(local.length > 0 ? [listed(check.fontsSubsetLocal, 'fonts', fontList(local))] : []),
  ];
  if (lines.length === 0) return { id: 'fonts', state: 'ok', lines: [{ text: check.fontsFine }] };
  return { id: 'fonts', state: missing.length + elsewhere.length > 0 ? 'warn' : 'info', lines };
}

/** 锁定了几个对象（只是说明） */
export function locksRow(scan: Scanned<PageObjectMarks>): CheckRow {
  const { check } = t.templates;
  if (scan.status !== 'done') return unfinished('locks', scan, check.checkingLocks);
  let locked = 0;
  for (const marks of scan.pages.values()) locked += marks.locked;
  const text = locked > 0 ? format(check.locked, { n: locked }) : check.nothingLocked;
  return { id: 'locks', state: 'info', lines: [{ text }] };
}

/** 存好以后状态栏说的话；有页写不进识别文字时用警告的样子 */
export function storedStatus(stored: StoredTemplate): { text: string; tone?: StatusTone } {
  const { name, writtenLayers, skippedLayers } = stored;
  const saved = writtenLayers
    ? format(t.templates.savedWithLayers, { name, n: writtenLayers })
    : format(t.templates.saved, { name });
  if (skippedLayers === undefined) return { text: saved };
  return {
    text: format(t.host.savedLayersSkipped, { saved, skipped: skippedLayers }),
    tone: 'warning',
  };
}
