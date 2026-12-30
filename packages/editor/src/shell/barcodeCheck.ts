import type {
  BarcodeProblem,
  BarcodeReadProblem,
  BarcodeSymbology,
  CheckedBarcode,
  PrintCheck,
  PrintSettings,
} from '@magpdf/protocol';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';

/**
 * 打印前条码检查的界面逻辑（方案 11.5、《交互设计》6.3、6.6）：一页一页地问宿主（`PrintHost.check`），把结果整理成
 * 问题清单，再配上给用户看的说明文字。打印对话框和拆分之后的自动检查用的是同一份，不在两处各写一遍。
 * 页号都是页序号（从 0 数）；显示时加 1。
 *
 * 每张纸打印多页时检查的单位是（页，第几格）：同一页放在不同格子里倍数一样、位置不一样，要各查一次，框跟着格子走；
 * 清单里仍然按页列，同一页同一个条码只列一条。一页一张时格子恒为 0，和按页查一样。
 */

/** 拆分之后自动检查条码的页数上限（《交互设计》6.6）：再多就不查了，打印时会查。 */
export const AUTO_CHECK_MAX_PAGES = 200;

/** 问题清单里一行最多显示条码内容的多少个字符；完整的内容放在 `title` 里。 */
export const SHOWN_TEXT_CHARS = 24;

/** 模板页那一行最多写几个列名，多的写成“等 N 个”。 */
export const SHOWN_NAMES = 5;

/** 检查的一个单位：第几页（页序号）放在纸上第几格（按打印的先后从 0 数；一页一张时是 0）。 */
export interface CheckUnit {
  readonly page: number;
  readonly slot: number;
}

/**
 * 一个单位的检查结果：查成了是这一页上找到的全部条码（没问题的也在里面）和组件里写着的列名占位符，没查成是原因。
 * `slot` 是第几格，是 0 时不写。
 */
export type PageCheck =
  | {
      readonly ok: true;
      readonly page: number;
      readonly slot?: number;
      readonly barcodes: readonly CheckedBarcode[];
      /** 组件里写着的列名（照写法）；不是空的说明这一页是还没换内容的模板 */
      readonly placeholders: readonly string[];
    }
  | { readonly ok: false; readonly page: number; readonly slot?: number; readonly reason: string };

/** 问题清单里的一条：一页还没换内容的模板、一个有问题的条码，或者一页没检查成。`key` 在一次检查的结果里不重复。 */
export type BarcodeIssue =
  | {
      readonly kind: 'template';
      readonly key: string;
      readonly page: number;
      /** 列名（照写法，不带花括号） */
      readonly names: readonly string[];
      /** 这一页上有没有条码：有的话说一声写了列名的条码画的是示例 */
      readonly withBarcodes: boolean;
    }
  | {
      readonly kind: 'barcode';
      readonly key: string;
      readonly page: number;
      /** 这一页里哪一个条码（{@link barcodeIds}）：在预览上认出它 */
      readonly id: string;
      readonly barcode: CheckedBarcode;
    }
  | {
      readonly kind: 'failed';
      readonly key: string;
      readonly page: number;
      readonly reason: string;
    };

export interface CheckSummary {
  /** 问题清单：按页查的先后，一页里模板那一条在前，条码按引擎给的先后（从上到下、从左到右） */
  readonly issues: readonly BarcodeIssue[];
  /** 一共找到多少个条码（没检查成的页不算） */
  readonly barcodes: number;
  /** 其中有问题的 */
  readonly problems: number;
  /** 没检查成的页数 */
  readonly failedPages: number;
  /** 还没换内容的模板页数 */
  readonly templatePages: number;
}

/** 一次检查跑到哪里了。 */
export interface CheckProgress {
  /** 要查几页（重复的页只算一次） */
  readonly total: number;
  /** 已经查完几页（没检查成的也算） */
  readonly done: number;
  /** 查完的页，按查的先后 */
  readonly results: readonly PageCheck[];
}

export interface BarcodeCheckRun {
  /** 要查几页（重复的页只算一次） */
  readonly total: number;
  /**
   * 停下来：不再发新的一页；已经发出去的那一页回来了也不再报进度。停之后再调什么也不发生。
   */
  stop(): void;
  /** 查完（或者被停下）时完成。只有 `onProgress` 自己抛出时才会拒绝。 */
  readonly settled: Promise<void>;
}

/** 要查的页：去掉重复的，按第一次出现的先后。 */
export function uniquePages(pages: readonly number[]): number[] {
  return [...new Set(pages)];
}

/** 单位的记号，用来认同一个单位。 */
function unitKey({ page, slot }: { readonly page: number; readonly slot?: number }): string {
  return `${page}/${slot ?? 0}`;
}

/** 去掉重复的单位，按第一次出现的先后。 */
function uniqueUnits(units: readonly CheckUnit[]): CheckUnit[] {
  return [...new Map(units.map((unit) => [unitKey(unit), unit])).values()];
}

/**
 * 按打印顺序 `pages`、每张纸 `perSheet` 页要查哪些单位：第 i 个放在第 i mod `perSheet` 格，同一页放在同一格的
 * 只查一次。
 */
export function checkUnits(pages: readonly number[], perSheet = 1): CheckUnit[] {
  return uniqueUnits(pages.map((page, index) => ({ page, slot: index % perSheet })));
}

/**
 * 一页里每个条码的记号：码制、内容，同样的码制和内容出现几次按先后编号。同一页放在不同格子里各查一次，引擎给的
 * 先后一样（只是整体挪了位置），所以能认出是同一个条码。
 */
export function barcodeIds(barcodes: readonly CheckedBarcode[]): string[] {
  const seen = new Map<string, number>();
  return barcodes.map(({ symbology, text }) => {
    const same = JSON.stringify([symbology, text]);
    const nth = seen.get(same) ?? 0;
    seen.set(same, nth + 1);
    return `${same}${nth}`;
  });
}

/**
 * 一个单位一个单位地查：引擎同一时间只做一件事、A4 的一页要零点几秒，所以一次只问一个，上一个回来了再问下一个。
 * 每查完一个报一次进度（进度按页数：一页的单位都查完了才算查完）。某一个查失败不停，记成“这一页没有检查成”和原因，
 * 接着查下一个。`stop()` 之后不再问新的，在路上的那一个回来了也不报。
 *
 * `known` 是已经有结果的单位（暂停之后接着查用）：不再问它们，进度和结果里带着它们。调用时第一个请求就发出去了。
 */
export function startUnitCheck(
  units: readonly CheckUnit[],
  checkUnit: (unit: CheckUnit) => Promise<PrintCheck>,
  onProgress: (progress: CheckProgress) => void,
  known: readonly PageCheck[] = [],
): BarcodeCheckRun {
  const wanted = uniqueUnits(units);
  const wantedKeys = new Set(wanted.map(unitKey));
  const results: PageCheck[] = known.filter((result) => wantedKeys.has(unitKey(result)));
  const have = new Set(results.map(unitKey));
  const queue = wanted.filter((unit) => !have.has(unitKey(unit)));
  const total = uniquePages(wanted.map((unit) => unit.page)).length;
  // 每一页还有几个单位没查完
  const left = new Map<number, number>();
  for (const { page } of queue) left.set(page, (left.get(page) ?? 0) + 1);
  let stopped = false;
  const loop = async (): Promise<void> => {
    for (const unit of queue) {
      if (stopped) return;
      const { page, slot } = unit;
      const at = slot === 0 ? {} : { slot };
      let result: PageCheck;
      try {
        const found = await checkUnit(unit);
        const placeholders = found.placeholders ?? [];
        result = { ok: true, page, ...at, barcodes: found.barcodes, placeholders };
      } catch (error) {
        const reason = describeError(error) || t.barcodeCheck.unknownReason;
        result = { ok: false, page, ...at, reason };
      }
      if (stopped) return;
      results.push(result);
      const rest = (left.get(page) ?? 1) - 1;
      if (rest > 0) left.set(page, rest);
      else left.delete(page);
      onProgress({ total, done: total - left.size, results: [...results] });
    }
  };
  return {
    total,
    stop: () => {
      stopped = true;
    },
    settled: loop(),
  };
}

/** 一页一张时的检查（{@link startUnitCheck} 的特例）：按页查，重复的页只查一次。拆分之后的自动检查用。 */
export function startBarcodeCheck(
  pages: readonly number[],
  checkPage: (page: number) => Promise<PrintCheck>,
  onProgress: (progress: CheckProgress) => void,
  known: readonly PageCheck[] = [],
): BarcodeCheckRun {
  return startUnitCheck(checkUnits(pages), ({ page }) => checkPage(page), onProgress, known);
}

/** 问题的先后和引擎一样：扫不出、被切掉、模块太窄。 */
const PROBLEM_ORDER: readonly BarcodeProblem['kind'][] = ['unreadable', 'cut', 'smallModule'];

/** 两次查到的问题合在一起，同一种只留一个。 */
function mergeProblems(
  a: readonly BarcodeProblem[],
  b: readonly BarcodeProblem[],
): BarcodeProblem[] {
  const byKind = new Map([...b, ...a].map((problem) => [problem.kind, problem]));
  return PROBLEM_ORDER.flatMap((kind) => byKind.get(kind) ?? []);
}

/**
 * 一页放在几格里查到的条码合起来（按 {@link barcodeIds} 认同一个）：问题取并集；位置取第一个有问题的那一格的。
 */
function mergeBarcodes(
  checks: readonly Extract<PageCheck, { ok: true }>[],
): [string, CheckedBarcode][] {
  const merged = new Map<string, CheckedBarcode>();
  for (const check of checks) {
    const ids = barcodeIds(check.barcodes);
    check.barcodes.forEach((barcode, index) => {
      const id = ids[index]!;
      const before = merged.get(id);
      if (!before) merged.set(id, barcode);
      else if (barcode.problems.length > 0) {
        const base = before.problems.length > 0 ? before : barcode;
        merged.set(id, { ...base, problems: mergeProblems(before.problems, barcode.problems) });
      }
    });
  }
  return [...merged];
}

/**
 * 把查到的结果整理成问题清单，并数出一共找到多少个条码、多少个有问题、几页没检查成、几页是模板。同一页的几个单位
 * （放在几格里）合起来算一页：同一个条码只列一条。
 */
export function summarizeChecks(results: readonly PageCheck[]): CheckSummary {
  const pages = new Map<number, PageCheck[]>();
  for (const result of results) {
    const list = pages.get(result.page);
    if (list) list.push(result);
    else pages.set(result.page, [result]);
  }
  const issues: BarcodeIssue[] = [];
  let barcodes = 0;
  let problems = 0;
  let failedPages = 0;
  let templatePages = 0;
  for (const [page, checks] of pages) {
    const good = checks.flatMap((check) => (check.ok ? [check] : []));
    const merged = mergeBarcodes(good);
    const names = [...new Set(good.flatMap((check) => check.placeholders))];
    if (names.length > 0) {
      templatePages++;
      issues.push({
        kind: 'template',
        key: `${page}:template`,
        page,
        names,
        withBarcodes: merged.length > 0,
      });
    }
    merged.forEach(([id, barcode], index) => {
      barcodes++;
      if (barcode.problems.length === 0) return;
      problems++;
      issues.push({ kind: 'barcode', key: `${page}:${index}`, page, id, barcode });
    });
    const failed = checks.find((check) => !check.ok);
    if (failed && !failed.ok) {
      failedPages++;
      issues.push({ kind: 'failed', key: `${page}:failed`, page, reason: failed.reason });
    }
  }
  return { issues, barcodes, problems, failedPages, templatePages };
}

/** 这个单位的结果里有没有清单上这一条说的问题。 */
function shows(result: PageCheck | undefined, issue: BarcodeIssue): boolean {
  if (!result) return false;
  if (issue.kind === 'failed') return !result.ok;
  if (!result.ok) return false;
  if (issue.kind === 'template') return result.placeholders.length > 0;
  const ids = barcodeIds(result.barcodes);
  return result.barcodes.some(
    (barcode, index) => ids[index] === issue.id && barcode.problems.length > 0,
  );
}

/**
 * 点清单里的一条要翻到打印顺序 `pages` 里的第几个：这一页放在那一格时确实有这个问题的第一个位置（一页一张时就是它
 * 第一次出现的地方）；找不到时是它第一次出现的位置，这一页不在要打的页里是 -1。
 */
export function positionOfIssue(
  issue: BarcodeIssue,
  pages: readonly number[],
  perSheet: number,
  results: readonly PageCheck[],
): number {
  const byUnit = new Map(results.map((result) => [unitKey(result), result]));
  const at = pages.findIndex(
    (page, index) =>
      page === issue.page && shows(byUnit.get(unitKey({ page, slot: index % perSheet })), issue),
  );
  return at >= 0 ? at : pages.indexOf(issue.page);
}

/** 预览上要框出来的一个条码。 */
export interface SheetMark {
  readonly key: string;
  /** 条码的外接矩形：左、上、右、下，纸张坐标（pt） */
  readonly rect: CheckedBarcode['rect'];
  readonly selected: boolean;
}

/**
 * 预览这一张上要框出来的条码：第 j 格上的页取它放在第 j 格时查到的结果（同一页放在不同格子里，框跟着格子走）。
 * 清单里点中的那一条（同一页的同一个条码）在这一张上出现几次就加重几个。`sheetPages` 是这一张上的页。
 */
export function sheetMarks(
  results: readonly PageCheck[],
  sheetPages: readonly number[],
  selected: BarcodeIssue | null,
): SheetMark[] {
  const byUnit = new Map(results.map((result) => [unitKey(result), result]));
  return sheetPages.flatMap((page, slot) => {
    const result = byUnit.get(unitKey({ page, slot }));
    if (!result?.ok) return [];
    const ids = barcodeIds(result.barcodes);
    return result.barcodes.flatMap((barcode, index) =>
      barcode.problems.length === 0
        ? []
        : [
            {
              key: `${slot}:${page}:${index}`,
              rect: barcode.rect,
              selected:
                selected?.kind === 'barcode' &&
                selected.page === page &&
                selected.id === ids[index],
            },
          ],
    );
  });
}

/**
 * 一次检查的“指纹”：只有会改变打出来的样子的设置在里面——打印机、驱动设置、纸张、缩放、偏移、批注、作为图像、
 * 标签模式、每张几页和顺序，加上要查的单位（页和它放在第几格；第一个单位就是整个任务的第一页，纸竖着读还是横着读
 * 照它定）。份数、逐份、双面、颜色、边框变了，打出来的条码还是那样，不用重新查。
 */
export function checkSignature(settings: PrintSettings, pages: readonly number[]): string {
  const { perSheet } = settings;
  return JSON.stringify([
    settings.printer,
    settings.devmode,
    settings.paperId,
    settings.scale,
    settings.offsetMm,
    settings.annotations,
    settings.asImage,
    settings.label,
    perSheet ? [perSheet.pages, perSheet.order] : null,
    checkUnits(pages, perSheet?.pages ?? 1).map(({ page, slot }) => [page, slot]),
  ]);
}

/** 码制的名字；认不出的是“条码”。 */
export function symbologyName(symbology: BarcodeSymbology): string {
  return t.barcodeCheck.symbologies[symbology] ?? t.barcodeCheck.symbologies.other;
}

/** 第几页（页序号从 0 数，显示从 1 数）。 */
export function pageText(page: number): string {
  return format(t.barcodeCheck.page, { n: page + 1 });
}

/** 条码内容在清单里显示的样子：最多 24 个字符，多的截断、末尾加“…”。 */
export function shortText(text: string): string {
  const chars = Array.from(text);
  return chars.length > SHOWN_TEXT_CHARS ? `${chars.slice(0, SHOWN_TEXT_CHARS).join('')}…` : text;
}

/**
 * 模块宽度（mm）写两位小数；量出来的和建议的取整之后一样（0.259 和 0.264 都是 0.26）时各多写一位，免得写成
 * “0.26 mm，低于建议的 0.26 mm”。
 */
function moduleTexts(
  measured: number,
  recommended: number,
): { module: string; recommended: string } {
  const shown = measured.toFixed(2);
  const advised = recommended.toFixed(2);
  if (shown !== advised) return { module: shown, recommended: advised };
  const precise = (value: number) => String(Math.round(value * 1000) / 1000);
  return { module: precise(measured), recommended: precise(recommended) };
}

/** 一种问题的说明。 */
export function problemText(problem: BarcodeProblem): string {
  switch (problem.kind) {
    case 'unreadable':
      return t.barcodeCheck.problems.unreadable;
    case 'cut':
      return t.barcodeCheck.problems.cut;
    case 'smallModule': {
      const shown = moduleTexts(problem.moduleMm, problem.recommendedMm);
      return format(t.barcodeCheck.problems.smallModule, shown);
    }
  }
}

/** 一个条码所有问题的说明，几种问题用“；”连起来。 */
export function problemsText(problems: readonly BarcodeProblem[]): string {
  return problems.map(problemText).join(t.barcodeCheck.problemSeparator);
}

/** 选中对象读出的条码的一种问题（`barcode.read`）的说明。 */
export function readProblemText(problem: BarcodeReadProblem): string {
  if (problem.kind === 'smallModule') {
    const shown = moduleTexts(problem.moduleMm, problem.recommendedMm);
    return format(t.barcodeCheck.problems.smallModule, shown);
  }
  return t.barcodeRead.problems[problem.kind];
}

/** 读不出来、读出来和填的不一样算错误（红色），别的是提醒（黄色）。 */
export function isReadError(problem: BarcodeReadProblem): boolean {
  return problem.kind === 'unreadable' || problem.kind === 'mismatch';
}

/** 清单里一行的各部分之间的空隙：全角空格 */
const GAP = '\u3000';

/** 模板页那一行的说明：哪些列名还没换（多于 {@link SHOWN_NAMES} 个时写前几个加“等 N 个”）、怎样打成品。 */
export function templateDetail(issue: Extract<BarcodeIssue, { kind: 'template' }>): string {
  const { names, withBarcodes } = issue;
  const listed = names
    .slice(0, SHOWN_NAMES)
    .map((name) => `{${name}}`)
    .join('、');
  const { templateDetail: all, templateDetailMore: more, templateSample } = t.barcodeCheck;
  return format(names.length > SHOWN_NAMES ? more : all, {
    names: listed,
    n: names.length,
    sample: withBarcodes ? templateSample : '',
  });
}

/**
 * 清单里一行完整的一句话：页码、码制、“内容”（最多 24 个字符）、原因，之间隔一个全角空格；没检查成的页是“第 3 页
 * 没有检查成：原因”，模板页是“第 3 页是还没换内容的模板：说明”。清单里一行是分两层画的，读屏软件读的是这一句
 * （行按钮的 `aria-label`）。
 */
export function issueLabel(issue: BarcodeIssue): string {
  if (issue.kind === 'failed') {
    return format(t.barcodeCheck.pageFailed, { n: issue.page + 1, reason: issue.reason });
  }
  if (issue.kind === 'template') {
    const detail = templateDetail(issue);
    return format(t.barcodeCheck.templatePage, { n: issue.page + 1, detail });
  }
  const parts = [pageText(issue.page), symbologyName(issue.barcode.symbology)];
  if (issue.barcode.text) {
    parts.push(format(t.barcodeCheck.content, { text: shortText(issue.barcode.text) }));
  }
  parts.push(problemsText(issue.barcode.problems));
  return parts.join(GAP);
}

/**
 * 几页是还没换内容的模板、几个条码可能扫不出、几页没检查成，按这个先后写成一句，第一类写“有 …”，后面的写
 * “另有 …”：“有 1 页是还没换内容的模板，另有 2 个条码可能扫不出”。都没有时是空的。
 */
export function describeIssues(summary: CheckSummary): string {
  const parts: string[] = [];
  if (summary.templatePages > 0) {
    parts.push(format(t.barcodeCheck.someTemplates, { n: summary.templatePages }));
  }
  const add = (n: number, first: string, also: string) => {
    if (n > 0) parts.push(format(parts.length > 0 ? also : first, { n }));
  };
  add(summary.problems, t.barcodeCheck.someProblems, t.barcodeCheck.alsoProblems);
  add(summary.failedPages, t.barcodeCheck.someFailed, t.barcodeCheck.alsoFailed);
  return parts.join(t.barcodeCheck.comma);
}

/** 打印对话框里预览下面那一块的第一行。 */
export function checkHeadline(done: number, total: number, summary: CheckSummary): string {
  if (done < total) return format(t.barcodeCheck.checking, { done, total });
  if (summary.issues.length > 0) {
    return format(t.barcodeCheck.heading, { issues: describeIssues(summary) });
  }
  if (summary.barcodes === 0) return t.barcodeCheck.noBarcodes;
  return format(t.barcodeCheck.passed, { n: summary.barcodes });
}

/** 有问题或者没查完时点“打印”，再确认一次问的话。 */
export function confirmMessage(done: number, total: number, summary: CheckSummary): string {
  const parts: string[] = [];
  const issues = describeIssues(summary);
  if (issues) parts.push(issues);
  if (done < total) {
    const template = parts.length > 0 ? t.barcodeCheck.alsoUnfinished : t.barcodeCheck.unfinished;
    parts.push(format(template, { done, total }));
  }
  const ask = summary.issues.length > 0 ? t.barcodeCheck.askPrint : t.barcodeCheck.askPrintNow;
  return parts.join(t.barcodeCheck.comma) + ask;
}
