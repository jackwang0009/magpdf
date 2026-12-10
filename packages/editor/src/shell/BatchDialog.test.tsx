// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { BatchCheckResult } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import { BatchDialog } from './BatchDialog';
import type { BatchHost, BatchParams } from './editorHost';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom 没有模态对话框
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/** 像引擎那样回答：序号 n 的 Code 128 写 BOX{n}；序号超过 `limit` 时内容太长。 */
function answer(params: BatchParams | undefined, limit: number): BatchCheckResult {
  const { total, start, step } = params ?? { total: 120, start: 1, step: 1 };
  const numbers = [0, 1, 2, total - 1]
    .filter((k, index, all) => k >= 0 && k < total && all.indexOf(k) === index)
    .map((k) => start + k * step);
  const bad = Array.from({ length: total }, (_, k) => start + k * step).filter((n) => n > limit);
  return {
    total,
    start,
    step,
    pages: 1,
    columns: ['序号', 'Code 128'],
    preview: numbers.map((n) => ({ n, values: [`C/NO. ${n}/${total}`, `BOX${n}`] })),
    problems: bad.slice(0, 2).map((n) => ({
      n,
      page: 0,
      component: 'Code 128',
      key: 'content',
      message: '内容最多 48 个字',
    })),
    problemCount: bad.length,
  };
}

function setup({ limit = Infinity, refuse }: { limit?: number; refuse?: string } = {}) {
  const checks: (BatchParams | undefined)[] = [];
  const starts: BatchParams[] = [];
  let closed = 0;
  const batch: BatchHost = {
    check: (_documentId, params) => {
      checks.push(params);
      return Promise.resolve(answer(params, limit));
    },
    start: (_documentId, params) => {
      starts.push(params);
      return refuse ? Promise.reject(new Error(refuse)) : Promise.resolve();
    },
    cancel: () => undefined,
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(<BatchDialog batch={batch} documentId="engine-1" onClose={() => closed++} />),
  );
  const view = container;
  const button = (text: string) => {
    const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  const field = (label: string) => {
    const row = [...view.querySelectorAll('label')].find((l) => l.textContent?.startsWith(label));
    if (!row) throw new Error(`没有 ${label}`);
    return row.querySelector('input')!;
  };
  const rows = () =>
    [...view.querySelectorAll('tbody tr')].map((row) =>
      [...row.children].map((cell) => cell.textContent).join(' | '),
    );
  return { view, button, field, rows, checks, starts, closed: () => closed };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 等应答和改数后的停顿（250 ms）过去。 */
async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('批量生成对话框', () => {
  it('默认值取模板里的序号组件；预览前 3 张和最后一张，中间省略；改了数停一会儿再查', async () => {
    const { field, rows, button, checks, starts, closed } = setup();
    await settle();
    expect(checks).toEqual([undefined]);
    expect(field(t.batch.total).value).toBe('120');
    expect(field(t.batch.start).value).toBe('1');
    expect(field(t.batch.step).value).toBe('1');
    expect(rows()).toEqual([
      '1 | C/NO. 1/120 | BOX1',
      '2 | C/NO. 2/120 | BOX2',
      '3 | C/NO. 3/120 | BOX3',
      '…',
      '120 | C/NO. 120/120 | BOX120',
    ]);

    type(field(t.batch.total), '3');
    type(field(t.batch.total), '30');
    type(field(t.batch.step), '10');
    // 还没查到新的结果时不能生成
    expect(button(t.batch.generate).disabled).toBe(true);
    await settle(300);
    expect(checks).toEqual([undefined, { total: 30, start: 1, step: 10 }]);
    expect(rows().at(-1)).toBe('291 | C/NO. 291/30 | BOX291');
    expect(button(t.batch.generate).disabled).toBe(false);

    act(() => button(t.batch.generate).click());
    await settle();
    expect(starts).toEqual([{ total: 30, start: 1, step: 10 }]);
    expect(closed()).toBe(1);
  });

  it('有张数不能生成时列出来、不能点生成；填的不是整数时不查；开始时被拒绝把原因留在对话框里', async () => {
    const { view, field, button, checks, starts, closed } = setup({
      limit: 118,
      refuse: '序号 3 的文本：内容最多 48 个字',
    });
    await settle();
    const alert = () => view.querySelector('.mg-batch-problems')?.textContent ?? '';
    expect(alert()).toContain(format(t.batch.problems, { count: 2 }));
    expect(alert()).toContain(
      format(t.batch.problemLine, { n: 119, component: 'Code 128', message: '内容最多 48 个字' }),
    );
    expect(button(t.batch.generate).disabled).toBe(true);

    type(field(t.batch.total), '1.5');
    await settle(300);
    expect(checks).toHaveLength(1);
    expect(button(t.batch.generate).disabled).toBe(true);

    type(field(t.batch.total), '100');
    await settle(300);
    expect(alert()).toBe('');
    act(() => button(t.batch.generate).click());
    await settle();
    expect(starts).toEqual([{ total: 100, start: 1, step: 1 }]);
    expect(closed()).toBe(0);
    expect(view.querySelector('.mg-template-error')?.textContent).toBe(
      '序号 3 的文本：内容最多 48 个字',
    );
    act(() => button(t.batch.cancel).click());
    expect(closed()).toBe(1);
  });
});
