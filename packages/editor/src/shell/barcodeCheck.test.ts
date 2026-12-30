import type {
  BarcodeProblem,
  BarcodeSymbology,
  CheckedBarcode,
  PrintCheck,
  PrintSettings,
} from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import {
  AUTO_CHECK_MAX_PAGES,
  SHOWN_TEXT_CHARS,
  barcodeIds,
  checkHeadline,
  checkSignature,
  checkUnits,
  confirmMessage,
  describeIssues,
  issueLabel,
  pageText,
  positionOfIssue,
  problemText,
  problemsText,
  sheetMarks,
  shortText,
  startBarcodeCheck,
  startUnitCheck,
  summarizeChecks,
  symbologyName,
  uniquePages,
} from './barcodeCheck';
import type { CheckProgress, CheckSummary, PageCheck } from './barcodeCheck';

function barcode(patch: Partial<CheckedBarcode> = {}): CheckedBarcode {
  return {
    symbology: 'code128',
    text: 'ABC123',
    rect: [10, 20, 110, 60],
    moduleMm: 0.33,
    problems: [],
    ...patch,
  };
}

function found(...barcodes: CheckedBarcode[]): PrintCheck {
  return { barcodes, paper: [595, 842], placement: [0, 0, 595, 842] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 让已经完成的 Promise 的后续都跑完。 */
async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

const UNREADABLE: BarcodeProblem = { kind: 'unreadable' };
const CUT: BarcodeProblem = { kind: 'cut' };
const SMALL: BarcodeProblem = { kind: 'smallModule', moduleMm: 0.24, recommendedMm: 0.25 };

function summaryOf(...results: PageCheck[]): CheckSummary {
  return summarizeChecks(results);
}

function ok(page: number, ...barcodes: CheckedBarcode[]): PageCheck {
  return { ok: true, page, barcodes, placeholders: [] };
}

/** 一页还没换内容的模板：组件里写着这几个列名。 */
function templatePage(page: number, names: string[], ...barcodes: CheckedBarcode[]): PageCheck {
  return { ok: true, page, barcodes, placeholders: names };
}

function failed(page: number, reason: string): PageCheck {
  return { ok: false, page, reason };
}

describe('条码检查：一页一页地查', () => {
  it('一次只发一页，上一页回来了再发下一页，每查完一页报一次进度', async () => {
    const waits = [deferred<PrintCheck>(), deferred<PrintCheck>(), deferred<PrintCheck>()];
    const asked: number[] = [];
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [2, 0, 1],
      (page) => {
        asked.push(page);
        return waits[asked.length - 1]!.promise;
      },
      (value) => progress.push(value),
    );
    expect(run.total).toBe(3);
    // 马上发出去的只有第一页
    expect(asked).toEqual([2]);
    expect(progress).toEqual([]);

    waits[0]!.resolve(found(barcode({ text: 'A' })));
    await flush();
    expect(asked).toEqual([2, 0]);
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ total: 3, done: 1 });
    expect(progress[0]!.results.map((result) => result.page)).toEqual([2]);

    waits[1]!.resolve(found());
    await flush();
    expect(asked).toEqual([2, 0, 1]);
    waits[2]!.resolve(found(barcode({ text: 'C' })));
    await run.settled;
    expect(asked).toEqual([2, 0, 1]);
    expect(progress.map((value) => value.done)).toEqual([1, 2, 3]);
    expect(progress.at(-1)!.results.map((result) => result.page)).toEqual([2, 0, 1]);
  });

  it('重复的页只查一次，按第一次出现的先后', async () => {
    const asked: number[] = [];
    const run = startBarcodeCheck(
      [3, 1, 3, 1, 2],
      (page) => {
        asked.push(page);
        return Promise.resolve(found());
      },
      () => undefined,
    );
    expect(run.total).toBe(3);
    await run.settled;
    expect(asked).toEqual([3, 1, 2]);
    expect(uniquePages([5, 5, 4, 5, 4, 0])).toEqual([5, 4, 0]);
  });

  it('查完的页带着找到的条码（没问题的也在里面）', async () => {
    const plain = barcode({ text: '没问题' });
    const bad = barcode({ text: '有问题', problems: [UNREADABLE] });
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [0],
      () => Promise.resolve(found(plain, bad)),
      (value) => progress.push(value),
    );
    await run.settled;
    expect(progress).toEqual([{ total: 1, done: 1, results: [ok(0, plain, bad)] }]);
  });

  it('这一页是模板时列名跟着进结果；没有 placeholders 这一项的按没有', async () => {
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [0, 1],
      (page) => Promise.resolve(page === 0 ? { ...found(), placeholders: ['箱号'] } : found()),
      (value) => progress.push(value),
    );
    await run.settled;
    expect(progress.at(-1)?.results).toEqual([templatePage(0, ['箱号']), ok(1)]);
  });

  it('中途停：不再发新的一页，在路上的那一页回来了也不报进度', async () => {
    const waits = [deferred<PrintCheck>(), deferred<PrintCheck>(), deferred<PrintCheck>()];
    const asked: number[] = [];
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [0, 1, 2],
      (page) => {
        asked.push(page);
        return waits[page]!.promise;
      },
      (value) => progress.push(value),
    );
    waits[0]!.resolve(found());
    await flush();
    expect(progress).toHaveLength(1);
    expect(asked).toEqual([0, 1]);

    run.stop();
    waits[1]!.resolve(found(barcode({ problems: [UNREADABLE] })));
    await run.settled;
    expect(asked).toEqual([0, 1]);
    expect(progress).toHaveLength(1);
    // 停之后再停、再等都没事
    run.stop();
    await run.settled;
  });

  it('开始前就停：已经发出去的第一页回来了也不报', async () => {
    const wait = deferred<PrintCheck>();
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [0, 1],
      () => wait.promise,
      (value) => progress.push(value),
    );
    run.stop();
    wait.resolve(found());
    await run.settled;
    expect(progress).toEqual([]);
  });

  it('某一页查失败：记成没有检查成和原因，接着查下一页', async () => {
    const asked: number[] = [];
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [0, 1, 2, 3],
      (page) => {
        asked.push(page);
        if (page === 0) return Promise.reject({ code: 1001, message: '这一页读不出来' });
        if (page === 1) return Promise.reject(new Error('引擎忙'));
        if (page === 2) return Promise.reject(new Error(''));
        return Promise.resolve(found());
      },
      (value) => progress.push(value),
    );
    await run.settled;
    expect(asked).toEqual([0, 1, 2, 3]);
    expect(progress.at(-1)).toEqual({
      total: 4,
      done: 4,
      results: [
        failed(0, '这一页读不出来'),
        failed(1, '引擎忙'),
        failed(2, t.barcodeCheck.unknownReason),
        ok(3),
      ],
    });
  });

  it('请求一发出就抛错（不是返回 Promise）也算这一页没检查成', async () => {
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [0, 1],
      (page) => {
        if (page === 0) throw new Error('马上就坏了');
        return Promise.resolve(found());
      },
      (value) => progress.push(value),
    );
    await run.settled;
    expect(progress.at(-1)!.results).toEqual([failed(0, '马上就坏了'), ok(1)]);
  });

  it('已经有结果的页不再问，进度和结果里带着它们（暂停之后接着查）', async () => {
    const asked: number[] = [];
    const known = [ok(1, barcode({ text: '先前' })), failed(0, '先前没查成')];
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [0, 1, 2, 3],
      (page) => {
        asked.push(page);
        return Promise.resolve(found());
      },
      (value) => progress.push(value),
      known,
    );
    expect(run.total).toBe(4);
    await run.settled;
    expect(asked).toEqual([2, 3]);
    expect(progress.map((value) => [value.done, value.total])).toEqual([
      [3, 4],
      [4, 4],
    ]);
    expect(progress.at(-1)!.results.map((result) => result.page)).toEqual([1, 0, 2, 3]);
  });

  it('不在要查的页里的已有结果丢掉；全都有结果了就什么也不问', async () => {
    const asked: number[] = [];
    const progress: CheckProgress[] = [];
    const run = startBarcodeCheck(
      [0, 1],
      (page) => {
        asked.push(page);
        return Promise.resolve(found());
      },
      (value) => progress.push(value),
      [ok(0), ok(1), ok(7)],
    );
    await run.settled;
    expect(asked).toEqual([]);
    expect(progress).toEqual([]);
  });

  it('一页也没有：什么也不问，马上完成', async () => {
    const run = startBarcodeCheck(
      [],
      () => Promise.reject(new Error('不该问')),
      () => undefined,
    );
    expect(run.total).toBe(0);
    await run.settled;
  });
});

describe('条码检查：问题清单', () => {
  it('每个有问题的条码一条，没问题的不进清单，但算在找到的条码里', () => {
    const summary = summaryOf(
      ok(0, barcode({ text: 'A' }), barcode({ text: 'B', problems: [UNREADABLE] })),
      ok(1),
      ok(2, barcode({ text: 'C', problems: [CUT, SMALL] })),
    );
    expect(summary.barcodes).toBe(3);
    expect(summary.problems).toBe(2);
    expect(summary.failedPages).toBe(0);
    expect(summary.issues.map((issue) => [issue.kind, issue.page])).toEqual([
      ['barcode', 0],
      ['barcode', 2],
    ]);
    const first = summary.issues[0]!;
    expect(first.kind === 'barcode' && first.barcode.text).toBe('B');
  });

  it('没检查成的页也进清单，不算找到的条码', () => {
    const summary = summaryOf(
      ok(0, barcode({ problems: [UNREADABLE] })),
      failed(1, '引擎忙'),
      ok(2),
    );
    expect(summary.barcodes).toBe(1);
    expect(summary.problems).toBe(1);
    expect(summary.failedPages).toBe(1);
    expect(summary.issues).toHaveLength(2);
    expect(summary.issues[1]).toMatchObject({ kind: 'failed', page: 1, reason: '引擎忙' });
  });

  it('清单按查的先后排，每一条的 key 都不重复', () => {
    const summary = summaryOf(
      ok(
        4,
        barcode({ problems: [UNREADABLE] }),
        barcode({ problems: [CUT] }),
        barcode({ problems: [SMALL] }),
      ),
      failed(1, 'x'),
      ok(0, barcode({ problems: [UNREADABLE] })),
    );
    expect(summary.issues.map((issue) => issue.page)).toEqual([4, 4, 4, 1, 0]);
    const keys = summary.issues.map((issue) => issue.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('模板页进清单：一页一条，排在这一页的条码问题前面，数出几页是模板', () => {
    const bad = barcode({ problems: [UNREADABLE] });
    const summary = summaryOf(
      templatePage(0, ['箱号', 'PO号'], barcode(), bad),
      ok(1, bad),
      templatePage(2, ['箱号']),
    );
    expect(summary).toMatchObject({ barcodes: 3, problems: 2, failedPages: 0, templatePages: 2 });
    expect(summary.issues.map((issue) => [issue.kind, issue.page])).toEqual([
      ['template', 0],
      ['barcode', 0],
      ['barcode', 1],
      ['template', 2],
    ]);
    expect(summary.issues[0]).toMatchObject({ names: ['箱号', 'PO号'], withBarcodes: true });
    expect(summary.issues[3]).toMatchObject({ names: ['箱号'], withBarcodes: false });
    const keys = summary.issues.map((issue) => issue.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('什么都没查到：清单是空的，数都是 0', () => {
    const nothing = { issues: [], barcodes: 0, problems: 0, failedPages: 0, templatePages: 0 };
    expect(summaryOf()).toEqual(nothing);
    expect(summaryOf(ok(0), ok(1))).toEqual(nothing);
  });
});

describe('条码检查：说明文字', () => {
  it('三种问题各一句话', () => {
    expect(problemText(UNREADABLE)).toBe('打印后可能扫不出');
    expect(problemText(CUT)).toBe('有一部分在可打印区域外面，打不全');
    expect(problemText(SMALL)).toBe('模块宽度 0.24 mm，低于建议的 0.25 mm');
  });

  it('模块宽度写两位小数，建议值 0.264 写成 0.26', () => {
    expect(problemText({ kind: 'smallModule', moduleMm: 0.2, recommendedMm: 0.264 })).toBe(
      '模块宽度 0.20 mm，低于建议的 0.26 mm',
    );
    expect(problemText({ kind: 'smallModule', moduleMm: 0.2449, recommendedMm: 0.25 })).toBe(
      '模块宽度 0.24 mm，低于建议的 0.25 mm',
    );
  });

  it('两位小数写出来两个数一样时各多写一位，免得写成“低于建议的”同一个数', () => {
    // 0.259 比 0.264 小 0.005，算小了；两位小数都是 0.26
    expect(problemText({ kind: 'smallModule', moduleMm: 0.259, recommendedMm: 0.264 })).toBe(
      '模块宽度 0.259 mm，低于建议的 0.264 mm',
    );
  });

  it('一个条码有几种问题时用“；”连起来，按给的先后', () => {
    expect(problemsText([UNREADABLE, CUT])).toBe(
      '打印后可能扫不出；有一部分在可打印区域外面，打不全',
    );
    expect(problemsText([SMALL, UNREADABLE, CUT])).toBe(
      '模块宽度 0.24 mm，低于建议的 0.25 mm；打印后可能扫不出；有一部分在可打印区域外面，打不全',
    );
    expect(problemsText([CUT])).toBe('有一部分在可打印区域外面，打不全');
    expect(problemsText([])).toBe('');
  });

  it('码制的名字', () => {
    const names: Record<BarcodeSymbology, string> = {
      code128: 'Code 128',
      code39: 'Code 39',
      code93: 'Code 93',
      codabar: 'Codabar',
      ean13: 'EAN-13',
      ean8: 'EAN-8',
      upcA: 'UPC-A',
      upcE: 'UPC-E',
      itf: 'ITF',
      dataBar: 'GS1 DataBar',
      qrCode: 'QR 码',
      microQrCode: 'Micro QR 码',
      dataMatrix: 'Data Matrix',
      pdf417: 'PDF417',
      aztec: 'Aztec',
      maxiCode: 'MaxiCode',
      other: '条码',
    };
    for (const [symbology, name] of Object.entries(names)) {
      expect(symbologyName(symbology as BarcodeSymbology)).toBe(name);
    }
    // 引擎以后加了新的码制、界面还不认得：写“条码”
    expect(symbologyName('newCode' as BarcodeSymbology)).toBe('条码');
  });

  it('页码从 1 数', () => {
    expect(pageText(0)).toBe('第 1 页');
    expect(pageText(11)).toBe('第 12 页');
  });

  it('条码内容最多显示 24 个字符，多的截断、末尾加省略号；按字符数，不拆开一个字', () => {
    expect(SHOWN_TEXT_CHARS).toBe(24);
    expect(shortText('ABC123')).toBe('ABC123');
    expect(shortText('1234567890123456789012345')).toBe('123456789012345678901234…');
    expect(shortText('1234567890123456789012345').length).toBe(25);
    // 恰好 24 个不截
    expect(shortText('123456789012345678901234')).toBe('123456789012345678901234');
    // 一个字符占两个 UTF-16 单元的（emoji）算一个
    const emoji = '😀'.repeat(24);
    expect(shortText(emoji)).toBe(emoji);
    expect(shortText(`${emoji}😀`)).toBe(`${emoji}…`);
    expect(shortText('')).toBe('');
  });

  it('清单里一行完整的一句话：页码、码制、“内容”、原因，中间隔着全角空格', () => {
    const { issues } = summarizeChecks([
      {
        ok: true,
        page: 1,
        placeholders: [],
        barcodes: [
          barcode({
            symbology: 'ean13',
            text: '4006381333931',
            problems: [
              { kind: 'cut' },
              { kind: 'smallModule', moduleMm: 0.24, recommendedMm: 0.264 },
            ],
          }),
        ],
      },
    ]);
    expect(issueLabel(issues[0]!)).toBe(
      '第 2 页\u3000EAN-13\u3000“4006381333931”\u3000' +
        '有一部分在可打印区域外面，打不全；模块宽度 0.24 mm，低于建议的 0.26 mm',
    );
  });

  it('一行完整的一句话里内容也最多 24 个字符；条码没有内容就不写这一段', () => {
    const { issues } = summarizeChecks([
      {
        ok: true,
        page: 0,
        placeholders: [],
        barcodes: [
          barcode({ text: '1234567890123456789012345', problems: [{ kind: 'unreadable' }] }),
          barcode({ text: '', problems: [{ kind: 'unreadable' }] }),
        ],
      },
    ]);
    expect(issueLabel(issues[0]!)).toBe(
      '第 1 页\u3000Code 128\u3000“123456789012345678901234…”\u3000打印后可能扫不出',
    );
    expect(issueLabel(issues[1]!)).toBe('第 1 页\u3000Code 128\u3000打印后可能扫不出');
  });

  it('没检查成的页：一句话是“第 3 页没有检查成：原因”', () => {
    const { issues } = summarizeChecks([{ ok: false, page: 2, reason: '引擎正忙' }]);
    expect(issueLabel(issues[0]!)).toBe('第 3 页没有检查成：引擎正忙');
  });

  it('几类问题放在一句里：先说扫不出的条码，再说没检查成的页', () => {
    const bad = barcode({ problems: [UNREADABLE] });
    expect(describeIssues(summaryOf(ok(0, bad), ok(1, bad)))).toBe('有 2 个条码可能扫不出');
    expect(describeIssues(summaryOf(failed(0, 'x')))).toBe('有 1 页没有检查成');
    expect(describeIssues(summaryOf(ok(0, bad, bad), failed(1, 'x'), failed(2, 'y')))).toBe(
      '有 2 个条码可能扫不出，另有 2 页没有检查成',
    );
    expect(describeIssues(summaryOf(ok(0, barcode())))).toBe('');
  });

  it('模板页的说明：列名、怎样打成品；没有条码时不提示例；列名超过 5 个写前 5 个加总数', () => {
    const [withCode] = summaryOf(templatePage(2, ['箱号', 'PO号'], barcode())).issues;
    expect(issueLabel(withCode!)).toBe(
      '第 3 页是还没换内容的模板：{箱号}、{PO号} 还没换成表格里的内容，写了列名的条码画的是示例。' +
        '要打印成品，先用“文件 > 批量生成…”',
    );
    const [many] = summaryOf(templatePage(0, ['a', 'b', 'c', 'd', 'e', 'f', 'g'])).issues;
    expect(issueLabel(many!)).toBe(
      '第 1 页是还没换内容的模板：{a}、{b}、{c}、{d}、{e} 等 7 个还没换成表格里的内容。' +
        '要打印成品，先用“文件 > 批量生成…”',
    );
    const [five] = summaryOf(templatePage(0, ['a', 'b', 'c', 'd', 'e'])).issues;
    expect(issueLabel(five!)).toContain('{e} 还没换成');
  });

  it('模板页放在一句里：排在最前面，第一类写“有”，后面的写“另有”', () => {
    const bad = barcode({ problems: [UNREADABLE] });
    const template = templatePage(0, ['箱号']);
    expect(describeIssues(summaryOf(template))).toBe('有 1 页是还没换内容的模板');
    expect(describeIssues(summaryOf(template, templatePage(1, ['箱号'])))).toBe(
      '有 2 页是还没换内容的模板',
    );
    expect(describeIssues(summaryOf(templatePage(0, ['箱号'], bad), ok(1, bad)))).toBe(
      '有 1 页是还没换内容的模板，另有 2 个条码可能扫不出',
    );
    expect(describeIssues(summaryOf(template, failed(1, 'x')))).toBe(
      '有 1 页是还没换内容的模板，另有 1 页没有检查成',
    );
    expect(describeIssues(summaryOf(templatePage(0, ['箱号'], bad), failed(1, 'x')))).toBe(
      '有 1 页是还没换内容的模板，另有 1 个条码可能扫不出，另有 1 页没有检查成',
    );
    expect(checkHeadline(1, 1, summaryOf(template))).toBe('有 1 页是还没换内容的模板：');
    expect(confirmMessage(1, 1, summaryOf(template))).toBe(
      '有 1 页是还没换内容的模板。仍然打印吗？',
    );
    expect(confirmMessage(1, 3, summaryOf(template))).toBe(
      '有 1 页是还没换内容的模板，另外条码检查还没有做完（已检查 1/3 页）。仍然打印吗？',
    );
  });

  it('预览下面的第一行：在查、没有条码、通过、有问题', () => {
    const bad = barcode({ problems: [UNREADABLE] });
    // 在查：写进度；查的过程中发现了问题，这一行还是进度
    expect(checkHeadline(3, 12, summaryOf())).toBe('正在检查条码 3/12…');
    expect(checkHeadline(0, 12, summaryOf())).toBe('正在检查条码 0/12…');
    expect(checkHeadline(3, 12, summaryOf(ok(0, bad)))).toBe('正在检查条码 3/12…');
    // 查完
    expect(checkHeadline(12, 12, summaryOf(ok(0), ok(1)))).toBe('没有找到条码。');
    expect(checkHeadline(2, 2, summaryOf(ok(0, barcode()), ok(1, barcode(), barcode())))).toBe(
      '条码检查通过，共 3 个条码。',
    );
    expect(checkHeadline(2, 2, summaryOf(ok(0, bad), ok(1, bad)))).toBe('有 2 个条码可能扫不出：');
    expect(checkHeadline(3, 3, summaryOf(ok(0), failed(1, 'x'), ok(2)))).toBe(
      '有 1 页没有检查成：',
    );
  });

  it('点“打印”时再确认的话：有问题、没查完、两样都有', () => {
    const bad = barcode({ problems: [UNREADABLE] });
    expect(confirmMessage(12, 12, summaryOf(ok(0, bad), ok(1, bad)))).toBe(
      '有 2 个条码可能扫不出。仍然打印吗？',
    );
    expect(confirmMessage(3, 12, summaryOf())).toBe(
      '条码检查还没有做完（已检查 3/12 页）。现在就打印吗？',
    );
    expect(confirmMessage(3, 12, summaryOf(ok(0, bad), ok(1, bad)))).toBe(
      '有 2 个条码可能扫不出，另外条码检查还没有做完（已检查 3/12 页）。仍然打印吗？',
    );
  });

  it('没检查成的页也要确认：单独一类、和没查完放在一起都说得通', () => {
    expect(confirmMessage(3, 3, summaryOf(failed(0, 'x')))).toBe('有 1 页没有检查成。仍然打印吗？');
    expect(confirmMessage(1, 3, summaryOf(failed(0, 'x')))).toBe(
      '有 1 页没有检查成，另外条码检查还没有做完（已检查 1/3 页）。仍然打印吗？',
    );
  });

  it('自动检查的页数上限是 200', () => {
    expect(AUTO_CHECK_MAX_PAGES).toBe(200);
  });

  it('文案都在 zh-CN 里：占位符能填满', () => {
    expect(format(t.barcodeCheck.page, { n: 3 })).toBe('第 3 页');
    expect(format(t.barcodeCheck.pageFailed, { n: 3, reason: '原因' })).toBe(
      '第 3 页没有检查成：原因',
    );
    expect(format(t.barcodeCheck.content, { text: '内容' })).toBe('“内容”');
  });
});

describe('条码检查：什么时候要重新查', () => {
  const settings: PrintSettings = {
    printer: 'Office',
    devmode: 'T2ZmaWNl',
    paperId: 9,
    copies: 1,
    collate: false,
    scale: { mode: 'actual' },
    duplex: 'none',
    color: 'color',
    annotations: 'docAndAnnots',
    offsetMm: [0, 0],
    asImage: false,
    label: false,
  };

  it('份数、逐份、双面、颜色变了，打出来的条码还是那样，指纹不变', () => {
    const base = checkSignature(settings, [0, 1, 2]);
    expect(checkSignature({ ...settings, copies: 5 }, [0, 1, 2])).toBe(base);
    expect(checkSignature({ ...settings, collate: true }, [0, 1, 2])).toBe(base);
    expect(checkSignature({ ...settings, duplex: 'long' }, [0, 1, 2])).toBe(base);
    expect(checkSignature({ ...settings, color: 'gray' }, [0, 1, 2])).toBe(base);
  });

  it('打印机、驱动设置、纸张、缩放、偏移、批注、作为图像、标签模式、页变了，指纹就变', () => {
    const base = checkSignature(settings, [0, 1, 2]);
    const changed: PrintSettings[] = [
      { ...settings, printer: 'Label' },
      { ...settings, devmode: 'TGFiZWw=' },
      { ...settings, paperId: 1 },
      { ...settings, scale: { mode: 'fit' } },
      { ...settings, scale: { mode: 'custom', percent: 80 } },
      { ...settings, offsetMm: [1.5, 0] },
      { ...settings, annotations: 'docOnly' },
      { ...settings, asImage: true },
      { ...settings, label: true },
    ];
    for (const next of changed) expect(checkSignature(next, [0, 1, 2])).not.toBe(base);
    expect(checkSignature(settings, [0, 1])).not.toBe(base);
    expect(checkSignature(settings, [2, 1, 0])).not.toBe(base);
  });

  it('要打的页里重复的页不影响指纹（只查一次）', () => {
    expect(checkSignature(settings, [0, 1, 1, 0, 2])).toBe(checkSignature(settings, [0, 1, 2]));
  });

  const four: PrintSettings = {
    ...settings,
    scale: { mode: 'fit' },
    perSheet: { pages: 4, order: 'across', borders: false },
  };

  it('每张几页、顺序变了指纹就变；边框不算（不改页面放在哪里）', () => {
    const pages = [0, 1, 2, 3, 4];
    const base = checkSignature(four, pages);
    const perSheet = four.perSheet!;
    expect(checkSignature({ ...four, perSheet: { ...perSheet, pages: 2 } }, pages)).not.toBe(base);
    expect(checkSignature({ ...four, perSheet: { ...perSheet, order: 'down' } }, pages)).not.toBe(
      base,
    );
    expect(checkSignature(settings, pages)).not.toBe(base);
    expect(checkSignature({ ...four, perSheet: { ...perSheet, borders: true } }, pages)).toBe(base);
  });

  it('多页时第几格跟着打印顺序：同样的页换了位置、换了第一页，指纹就变', () => {
    const base = checkSignature(four, [0, 1, 2, 3]);
    expect(checkSignature(four, [1, 0, 2, 3])).not.toBe(base);
    expect(checkSignature(four, [0, 1, 2])).not.toBe(base);
    // 一页多放一次：多了一个（页，第几格）
    expect(checkSignature(four, [0, 1, 2, 3, 0, 1])).toBe(base);
    expect(checkSignature(four, [0, 1, 2, 3, 1, 0])).not.toBe(base);
  });
});

describe('条码检查：每张纸打印多页', () => {
  const four = (page: number) => ({ page, slot: 0 });

  it('要查的单位是（页，第几格）：第 i 个放第 i mod 每张几页 格，同一页同一格只查一次', () => {
    expect(checkUnits([0, 1, 1, 0], 1)).toEqual([four(0), four(1)]);
    expect(checkUnits([0, 1, 2, 3, 4, 5], 4)).toEqual([
      { page: 0, slot: 0 },
      { page: 1, slot: 1 },
      { page: 2, slot: 2 },
      { page: 3, slot: 3 },
      { page: 4, slot: 0 },
      { page: 5, slot: 1 },
    ]);
    // 一页打四次：四格各查一次；第五次又回到第 1 格，不用再查
    expect(checkUnits([7, 7, 7, 7, 7], 4)).toEqual([
      { page: 7, slot: 0 },
      { page: 7, slot: 1 },
      { page: 7, slot: 2 },
      { page: 7, slot: 3 },
    ]);
  });

  it('一个单位一个单位地查；进度按页数，一页的格子都查完才算查完', async () => {
    const asked: string[] = [];
    const progress: CheckProgress[] = [];
    const run = startUnitCheck(
      checkUnits([3, 3, 5], 2),
      ({ page, slot }) => {
        asked.push(`${page}/${slot}`);
        return Promise.resolve(found(barcode()));
      },
      (value) => progress.push(value),
    );
    expect(run.total).toBe(2);
    await run.settled;
    expect(asked).toEqual(['3/0', '3/1', '5/0']);
    expect(progress.map((value) => [value.done, value.total])).toEqual([
      [0, 2],
      [1, 2],
      [2, 2],
    ]);
    // 第几格是 0 时不写
    expect(progress.at(-1)!.results.map((result) => result.slot)).toEqual([
      undefined,
      1,
      undefined,
    ]);
  });

  it('暂停之后接着查：查过的单位不重来，别的单位的结果丢掉', async () => {
    const asked: string[] = [];
    const progress: CheckProgress[] = [];
    const run = startUnitCheck(
      checkUnits([1, 1, 2], 4),
      ({ page, slot }) => {
        asked.push(`${page}/${slot}`);
        return Promise.resolve(found());
      },
      (value) => progress.push(value),
      [
        { ok: true, page: 1, slot: 1, barcodes: [], placeholders: [] },
        { ok: true, page: 9, barcodes: [], placeholders: [] },
      ],
    );
    await run.settled;
    expect(asked).toEqual(['1/0', '2/2']);
    const last = progress.at(-1)!;
    expect(last.done).toBe(2);
    expect(last.results.map((result) => `${result.page}/${result.slot ?? 0}`)).toEqual([
      '1/1',
      '1/0',
      '2/2',
    ]);
  });

  it('同一页放在几格里：清单里同一个条码只列一条，问题合起来，数也只数一次', () => {
    const first = barcode({ text: 'A', rect: [0, 0, 10, 10] });
    const second = barcode({ text: 'A', rect: [100, 0, 110, 10], problems: [CUT] });
    const third = barcode({ text: 'A', rect: [200, 0, 210, 10], problems: [UNREADABLE] });
    const summary = summaryOf(
      ok(0, first, barcode({ text: 'B' })),
      { ...ok(0, second, barcode({ text: 'B' })), slot: 1 },
      { ...ok(0, third, barcode({ text: 'B' })), slot: 2 },
    );
    expect(summary).toMatchObject({ barcodes: 2, problems: 1 });
    expect(summary.issues).toHaveLength(1);
    const [issue] = summary.issues;
    expect(issue!.kind === 'barcode' && issue!.barcode.problems).toEqual([UNREADABLE, CUT]);
    // 位置取第一个有问题的那一格
    expect(issue!.kind === 'barcode' && issue!.barcode.rect).toEqual(second.rect);
  });

  it('一页上两个一样的条码认得出是两个', () => {
    const twice = [barcode({ text: 'A' }), barcode({ text: 'A' }), barcode({ text: 'B' })];
    const ids = barcodeIds(twice);
    expect(new Set(ids).size).toBe(3);
    const summary = summaryOf(
      ok(0, barcode({ text: 'A', problems: [CUT] }), barcode({ text: 'A' })),
      { ...ok(0, barcode({ text: 'A' }), barcode({ text: 'A', problems: [SMALL] })), slot: 1 },
    );
    expect(summary).toMatchObject({ barcodes: 2, problems: 2 });
    expect(
      summary.issues.map((issue) => issue.kind === 'barcode' && issue.barcode.problems),
    ).toEqual([[CUT], [SMALL]]);
  });

  it('模板页、没检查成的页按页算，各格的结果不重复列', () => {
    const summary = summaryOf(
      templatePage(0, ['箱号']),
      { ...templatePage(0, ['箱号']), slot: 1 },
      failed(1, '引擎忙'),
      { ...failed(1, '引擎忙'), slot: 2 },
    );
    expect(summary).toMatchObject({ templatePages: 1, failedPages: 1 });
    expect(summary.issues.map((issue) => [issue.kind, issue.page])).toEqual([
      ['template', 0],
      ['failed', 1],
    ]);
  });

  it('点清单翻到哪里：这一页确实有这个问题的第一个位置；找不到时是它第一次出现的位置', () => {
    const bad = barcode({ text: 'A', problems: [CUT] });
    const good = barcode({ text: 'A' });
    const results: PageCheck[] = [ok(4, good), { ...ok(4, bad), slot: 1 }, ok(2)];
    const [issue] = summaryOf(...results).issues;
    // 打印顺序 2、4、4：第 4 页放在第 1 格（打印顺序里第 2 个）时被切
    expect(positionOfIssue(issue!, [2, 4, 4], 2, results)).toBe(1);
    // 一页一张：就是它第一次出现的地方
    expect(positionOfIssue(issue!, [2, 4, 4], 1, [ok(4, bad)])).toBe(1);
    expect(positionOfIssue(issue!, [2, 4], 2, [])).toBe(1);
    expect(positionOfIssue(issue!, [2], 2, results)).toBe(-1);
    const failure = summaryOf({ ...failed(2, 'x'), slot: 1 }).issues[0]!;
    expect(positionOfIssue(failure, [2, 2], 2, [ok(2), { ...failed(2, 'x'), slot: 1 }])).toBe(1);
  });

  it('框跟着格子走：第 j 格上的页用它放在第 j 格时查到的位置；点中的那一条出现几次就加重几个', () => {
    const at = (x: number, problems = [CUT]) =>
      barcode({ text: 'A', rect: [x, 0, x + 10, 10], problems });
    const results: PageCheck[] = [
      ok(0, at(1), barcode({ text: 'B' })),
      { ...ok(0, at(2)), slot: 1 },
      { ...ok(1, barcode({ text: 'C', problems: [UNREADABLE] })), slot: 2 },
      { ...ok(0, at(4, [])), slot: 3 },
    ];
    const [issue] = summaryOf(...results).issues;
    // 这一张上是第 0、0、1、0 页：第 3 格的那一个条码没问题，不框
    const marks = sheetMarks(results, [0, 0, 1, 0], issue!);
    expect(marks.map((mark) => [mark.rect[0], mark.selected])).toEqual([
      [1, true],
      [2, true],
      [10, false],
    ]);
    expect(new Set(marks.map((mark) => mark.key)).size).toBe(3);
    expect(sheetMarks(results, [0], null).map((mark) => mark.selected)).toEqual([false]);
    // 没查过的格子没有框
    expect(sheetMarks(results, [1], null)).toEqual([]);
  });
});
