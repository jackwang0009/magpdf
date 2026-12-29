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
 */

/** 拆分之后自动检查条码的页数上限（《交互设计》6.6）：再多就不查了，打印时会查。 */
export const AUTO_CHECK_MAX_PAGES = 200;

/** 问题清单里一行最多显示条码内容的多少个字符；完整的内容放在 `title` 里。 */
export const SHOWN_TEXT_CHARS = 24;

/** 模板页那一行最多写几个列名，多的写成“等 N 个”。 */
export const SHOWN_NAMES = 5;

/**
 * 一页的检查结果：查成了是这一页上找到的全部条码（没问题的也在里面）和组件里写着的列名占位符，没查成是原因。
 */
export type PageCheck =
  | {
      readonly ok: true;
      readonly page: number;
      readonly barcodes: readonly CheckedBarcode[];
      /** 组件里写着的列名（照写法）；不是空的说明这一页是还没换内容的模板 */
      readonly placeholders: readonly string[];
    }
  | { readonly ok: false; readonly page: number; readonly reason: string };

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
      readonly barcode: CheckedBarcode;
    }
  | {
      readonly kind: 'failed';
      readonly key: string;
      readonly page: number;
      readonly reason: string;
    };

export interface CheckSummary {
  /** 问题清单：按查的先后，一页里模板那一条在前，条码按引擎给的先后（从上到下、从左到右） */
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

/**
 * 一页一页地查：引擎同一时间只做一件事、A4 的一页要零点几秒，所以一次只问一页，上一页回来了再问下一页。每查完一页报
 * 一次进度。某一页查失败不停，记成“这一页没有检查成”和原因，接着查下一页。`stop()` 之后不再问新的一页，在路上的
 * 那一页回来了也不报。
 *
 * `known` 是已经有结果的页（暂停之后接着查用）：不再问这些页，进度和结果里带着它们。调用时第一页的请求就发出去了。
 */
export function startBarcodeCheck(
  pages: readonly number[],
  checkPage: (page: number) => Promise<PrintCheck>,
  onProgress: (progress: CheckProgress) => void,
  known: readonly PageCheck[] = [],
): BarcodeCheckRun {
  const wanted = uniquePages(pages);
  const wantedSet = new Set(wanted);
  const results: PageCheck[] = known.filter((result) => wantedSet.has(result.page));
  const have = new Set(results.map((result) => result.page));
  const queue = wanted.filter((page) => !have.has(page));
  let stopped = false;
  const loop = async (): Promise<void> => {
    for (const page of queue) {
      if (stopped) return;
      let result: PageCheck;
      try {
        const found = await checkPage(page);
        const placeholders = found.placeholders ?? [];
        result = { ok: true, page, barcodes: found.barcodes, placeholders };
      } catch (error) {
        result = { ok: false, page, reason: describeError(error) || t.barcodeCheck.unknownReason };
      }
      if (stopped) return;
      results.push(result);
      onProgress({ total: wanted.length, done: results.length, results: [...results] });
    }
  };
  return {
    total: wanted.length,
    stop: () => {
      stopped = true;
    },
    settled: loop(),
  };
}

/** 把各页的结果整理成问题清单，并数出一共找到多少个条码、多少个有问题、几页没检查成、几页是模板。 */
export function summarizeChecks(results: readonly PageCheck[]): CheckSummary {
  const issues: BarcodeIssue[] = [];
  let barcodes = 0;
  let problems = 0;
  let failedPages = 0;
  let templatePages = 0;
  for (const result of results) {
    if (!result.ok) {
      failedPages++;
      issues.push({
        kind: 'failed',
        key: `${result.page}:failed`,
        page: result.page,
        reason: result.reason,
      });
      continue;
    }
    if (result.placeholders.length > 0) {
      templatePages++;
      issues.push({
        kind: 'template',
        key: `${result.page}:template`,
        page: result.page,
        names: result.placeholders,
        withBarcodes: result.barcodes.length > 0,
      });
    }
    result.barcodes.forEach((barcode, index) => {
      barcodes++;
      if (barcode.problems.length === 0) return;
      problems++;
      issues.push({ kind: 'barcode', key: `${result.page}:${index}`, page: result.page, barcode });
    });
  }
  return { issues, barcodes, problems, failedPages, templatePages };
}

/**
 * 一次检查的“指纹”：只有会改变打出来的样子的设置在里面——打印机、驱动设置、纸张、缩放、偏移、批注、作为图像、
 * 标签模式，加上要查的页。份数、逐份、双面、颜色变了，打出来的条码还是那样，不用重新查。
 */
export function checkSignature(settings: PrintSettings, pages: readonly number[]): string {
  return JSON.stringify([
    settings.printer,
    settings.devmode,
    settings.paperId,
    settings.scale,
    settings.offsetMm,
    settings.annotations,
    settings.asImage,
    settings.label,
    uniquePages(pages),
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
