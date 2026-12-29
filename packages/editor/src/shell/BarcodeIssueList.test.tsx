// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { CheckedBarcode } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BarcodeIssueList } from './BarcodeIssueList';
import { summarizeChecks } from './barcodeCheck';
import type { BarcodeIssue, PageCheck } from './barcodeCheck';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function barcode(patch: Partial<CheckedBarcode> = {}): CheckedBarcode {
  return {
    symbology: 'code128',
    text: 'ABC123',
    rect: [10, 20, 110, 60],
    moduleMm: 0.2,
    problems: [{ kind: 'unreadable' }],
    ...patch,
  };
}

/** 查成了的一页（不是模板）。 */
function ok(page: number, ...barcodes: CheckedBarcode[]): PageCheck {
  return { ok: true, page, barcodes, placeholders: [] };
}

function render(
  issues: readonly BarcodeIssue[],
  options: { selected?: string | null; onSelect?: (issue: BarcodeIssue) => void } = {},
) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const onSelect = options.onSelect ?? (() => undefined);
  act(() =>
    root!.render(
      <BarcodeIssueList issues={issues} selected={options.selected ?? null} onSelect={onSelect} />,
    ),
  );
  const view = container;
  return {
    view,
    rows: () => [...view.querySelectorAll<HTMLButtonElement>('button.mg-barcode-issue')],
    list: () => view.querySelector<HTMLUListElement>('ul')!,
  };
}

/** 一行的两层：上一层（页码、码制、内容）各部分的文字，下一层（原因）的文字 */
function layers(row: HTMLElement) {
  const head = row.querySelector('.mg-barcode-issue-head');
  const reason = row.querySelector('.mg-barcode-issue-reason');
  return {
    head: [...(head?.children ?? [])].map((part) => part.textContent),
    reason: reason?.textContent ?? null,
    // 两层是这一行的直接子节点，上一层在前
    order: [...row.children].map((child) => child.className),
  };
}

describe('条码问题清单', () => {
  it('有问题的条码一行分两层：上一层页码、码制、“内容”，下一层原因', () => {
    const { issues } = summarizeChecks([ok(1, barcode({ text: '4006381333931' }))]);
    const { rows } = render(issues);
    expect(rows()).toHaveLength(1);
    expect(layers(rows()[0]!)).toEqual({
      head: ['第 2 页', 'Code 128', '“4006381333931”'],
      reason: '打印后可能扫不出',
      order: ['mg-barcode-issue-head', 'mg-barcode-issue-reason'],
    });
  });

  it('行按钮的名字是合起来的一句：页码、码制、“内容”、原因，中间隔着全角空格', () => {
    const { issues } = summarizeChecks([ok(1, barcode({ text: '4006381333931' }))]);
    const { rows } = render(issues);
    expect(rows()[0]!.getAttribute('aria-label')).toBe(
      '第 2 页\u3000Code 128\u3000“4006381333931”\u3000打印后可能扫不出',
    );
  });

  it('一个条码几种问题：原因用“；”连起来', () => {
    const { issues } = summarizeChecks([
      {
        ok: true,
        page: 0,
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
    const { rows } = render(issues);
    const row = rows()[0]!;
    expect(layers(row).reason).toBe(
      '有一部分在可打印区域外面，打不全；模块宽度 0.24 mm，低于建议的 0.26 mm',
    );
    expect(row.getAttribute('aria-label')).toBe(
      '第 1 页\u3000EAN-13\u3000“4006381333931”\u3000' +
        '有一部分在可打印区域外面，打不全；模块宽度 0.24 mm，低于建议的 0.26 mm',
    );
    // 每个问题是一块（放不下时只在问题之间换行），前一块的末尾带着“；”
    expect(
      [...row.querySelectorAll('.mg-barcode-problem')].map((part) => part.textContent),
    ).toEqual(['有一部分在可打印区域外面，打不全；', '模块宽度 0.24 mm，低于建议的 0.26 mm']);
  });

  it('“0.24 mm”这样的数字加单位包在不换行的一层里；行里的文字还是普通空格', () => {
    const { issues } = summarizeChecks([
      {
        ok: true,
        page: 0,
        placeholders: [],
        barcodes: [
          barcode({ problems: [{ kind: 'smallModule', moduleMm: 0.24, recommendedMm: 0.25 }] }),
        ],
      },
    ]);
    const { rows } = render(issues);
    const row = rows()[0]!;
    expect([...row.querySelectorAll('.mg-nowrap')].map((part) => part.textContent)).toEqual([
      '0.24 mm',
      '0.25 mm',
    ]);
    // 端到端测试按这句整句找（普通空格），不能换成不换行空格
    expect(row.textContent).toContain('模块宽度 0.24 mm，低于建议的 0.25 mm');
    expect(row.textContent).not.toContain('\u00a0');
  });

  it('内容最多显示 24 个字符，多的截断加省略号，完整的内容放在 title 里', () => {
    const text = '12345678901234567890123456789';
    const { issues } = summarizeChecks([ok(0, barcode({ text }))]);
    const { rows } = render(issues);
    const row = rows()[0]!;
    expect(layers(row).head[2]).toBe('“123456789012345678901234…”');
    expect(row.textContent).not.toContain(text);
    expect(row.getAttribute('aria-label')).not.toContain(text);
    expect(row.title).toBe(text);
  });

  it('条码没有内容（读不出文字）：这一部分不写，也没有 title', () => {
    const { issues } = summarizeChecks([ok(3, barcode({ text: '' }))]);
    const { rows } = render(issues);
    expect(layers(rows()[0]!).head).toEqual(['第 4 页', 'Code 128']);
    expect(rows()[0]!.getAttribute('aria-label')).toBe(
      '第 4 页\u3000Code 128\u3000打印后可能扫不出',
    );
    expect(rows()[0]!.hasAttribute('title')).toBe(false);
  });

  it('没检查成的页也是两层：上一层“第 3 页没有检查成”，下一层原因；按钮的名字是合起来的一句', () => {
    const { issues } = summarizeChecks([{ ok: false, page: 2, reason: '引擎正忙' }]);
    const { rows } = render(issues);
    expect(layers(rows()[0]!)).toEqual({
      head: ['第 3 页没有检查成'],
      reason: '引擎正忙',
      order: ['mg-barcode-issue-head', 'mg-barcode-issue-reason'],
    });
    expect(rows()[0]!.getAttribute('aria-label')).toBe('第 3 页没有检查成：引擎正忙');
  });

  it('模板页也是两层：上一层“第 1 页是还没换内容的模板”，下一层说哪些没换、怎样打成品；点一下交给回调', () => {
    const { issues } = summarizeChecks([
      { ok: true, page: 0, barcodes: [], placeholders: ['箱号', 'PO号'] },
    ]);
    const onSelect = vi.fn();
    const { rows } = render(issues, { onSelect });
    const detail = '{箱号}、{PO号} 还没换成表格里的内容。要打印成品，先用“文件 > 批量生成…”';
    expect(layers(rows()[0]!)).toEqual({
      head: ['第 1 页是还没换内容的模板'],
      reason: detail,
      order: ['mg-barcode-issue-head', 'mg-barcode-issue-reason'],
    });
    expect(rows()[0]!.getAttribute('aria-label')).toBe(`第 1 页是还没换内容的模板：${detail}`);
    expect(rows()[0]!.hasAttribute('title')).toBe(false);
    act(() => rows()[0]!.click());
    expect(onSelect).toHaveBeenCalledWith(issues[0]);
  });

  it('清单按给的顺序一条一行', () => {
    const { issues } = summarizeChecks([
      ok(0, barcode({ text: 'A' }), barcode({ text: 'B' })),
      { ok: false, page: 1, reason: '坏了' },
    ]);
    const { rows, list } = render(issues);
    expect(rows().map((row) => row.textContent?.includes('“A”'))).toEqual([true, false, false]);
    expect(rows()[1]!.textContent).toContain('“B”');
    expect(rows()[2]!.textContent).toContain('没有检查成');
    expect(list().getAttribute('aria-label')).toBe('有问题的条码');
  });

  it('点一行：把这一条交给回调', () => {
    const { issues } = summarizeChecks([
      ok(0, barcode({ text: 'A' })),
      ok(4, barcode({ text: 'B' })),
    ]);
    const onSelect = vi.fn();
    const { rows } = render(issues, { onSelect });
    act(() => rows()[1]!.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(issues[1]);
  });

  it('选中的那一行有 is-selected 和 aria-current，其余没有', () => {
    const { issues } = summarizeChecks([ok(0, barcode({ text: 'A' }), barcode({ text: 'B' }))]);
    const { rows } = render(issues, { selected: issues[1]!.key });
    expect(rows().map((row) => row.classList.contains('is-selected'))).toEqual([false, true]);
    expect(rows().map((row) => row.getAttribute('aria-current'))).toEqual([null, 'true']);
  });

  it('每一行是个按钮：键盘能用 Tab 走到，方向键、Home、End 在行之间移动', () => {
    const { issues } = summarizeChecks([
      {
        ok: true,
        page: 0,
        placeholders: [],
        barcodes: [barcode({ text: 'A' }), barcode({ text: 'B' }), barcode({ text: 'C' })],
      },
    ]);
    const { rows, list } = render(issues);
    expect(rows().every((row) => row.type === 'button' && !row.disabled)).toBe(true);
    const press = (key: string) =>
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
      });
    act(() => rows()[0]!.focus());
    press('ArrowDown');
    expect(document.activeElement).toBe(rows()[1]);
    press('ArrowDown');
    press('ArrowDown');
    // 到头了不转回去
    expect(document.activeElement).toBe(rows()[2]);
    press('ArrowUp');
    expect(document.activeElement).toBe(rows()[1]);
    press('Home');
    expect(document.activeElement).toBe(rows()[0]);
    press('End');
    expect(document.activeElement).toBe(rows()[2]);
    expect(list().contains(document.activeElement)).toBe(true);
  });

  it('没有问题时清单是空的', () => {
    const { rows } = render([]);
    expect(rows()).toEqual([]);
  });
});
