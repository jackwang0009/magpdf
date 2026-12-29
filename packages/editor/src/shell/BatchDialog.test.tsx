// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { ERROR_CODE } from '@magpdf/protocol';
import type { BatchCheckResult, BatchTableOptions } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_TABLE_FILE, FakeTableCommands } from '../engine/fakeEngine';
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
    placeholders: [],
  };
}

interface Setup {
  readonly limit?: number;
  readonly refuse?: string;
  /** 能按表格生成的宿主；模板里写的列名就是它的 `placeholders` */
  readonly tables?: FakeTableCommands;
  /** 沿用上一次的宿主（对话框关了再开） */
  readonly host?: BatchHost;
}

function setup({ limit = Infinity, refuse, tables, host }: Setup = {}) {
  const checks: (BatchParams | undefined)[] = [];
  const starts: BatchParams[] = [];
  let closed = 0;
  const batch: BatchHost = host ?? {
    check: (_documentId, params) => {
      checks.push(params);
      return Promise.resolve({
        ...answer(params, limit),
        placeholders: tables ? [...tables.placeholders] : [],
      });
    },
    start: (_documentId, params) => {
      starts.push(params);
      return refuse ? Promise.reject(new Error(refuse)) : Promise.resolve();
    },
    ...(tables
      ? {
          // 和编辑器一样带上是哪一份文档（引擎里的编号在这里写死 7）
          pickTable: (documentId: string) => tables.pickTable(documentId === 'engine-1' ? 7 : 0),
          checkTable: (_documentId: string, table: number, options: BatchTableOptions) =>
            tables.checkTable(7, table, options),
          startTable: (_documentId: string, table: number, options: BatchTableOptions) =>
            tables.startTable(7, table, options).then(() => undefined),
        }
      : {}),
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
  const tabs = () => [...view.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const selected = () =>
    tabs().find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent;
  const tab = (name: string) => tabs().find((entry) => entry.textContent === name)!;
  /** “生成”：灰着时停上去说的话 */
  const blocked = () => {
    const generate = button(t.batch.generate);
    return generate.disabled ? generate.title : null;
  };
  const select = (label: string) => {
    const row = [...view.querySelectorAll('label')].find((l) => l.textContent?.startsWith(label));
    if (!row) throw new Error(`没有 ${label}`);
    return row.querySelector('select')!;
  };
  const named = (name: string) =>
    view.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
  const unmount = () => {
    act(() => root?.unmount());
    container?.remove();
  };
  return {
    view,
    batch,
    button,
    field,
    rows,
    checks,
    starts,
    closed: () => closed,
    tabs,
    tab,
    selected,
    blocked,
    select,
    named,
    unmount,
  };
}

function choose(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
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
  // act 里攒下的改动在这一段结束时才生效（生效以后又可能发出新的请求），所以分几段等
  for (const wait of [ms, 0, 0]) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, wait));
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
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

/** 打开对话框（模板里写了 {PO号}、{箱号}，停在“按表格”），选一份假表格，等检查完。 */
async function withTable(tables = new FakeTableCommands()) {
  const dialog = setup({ tables });
  await settle();
  act(() => dialog.button(t.batch.table.choose).click());
  await settle();
  return { ...dialog, tables };
}

describe('批量生成对话框：按表格', () => {
  it('宿主不能按表格时没有页签；停上去说怎样才能生成', async () => {
    const { tabs, blocked, field } = setup({ limit: 118 });
    await settle();
    expect(tabs()).toEqual([]);
    expect(blocked()).toBe(format(t.batch.blocked.problems, { count: 2 }));
    type(field(t.batch.total), 'x');
    expect(blocked()).toBe(t.batch.blocked.integers);
    type(field(t.batch.total), '100');
    expect(blocked()).toBe(t.batch.blocked.checking);
    await settle(300);
    expect(blocked()).toBeNull();
  });

  it('模板里没写列名时停在按序号；换到按表格先说怎么用，页签能用左右键换', async () => {
    const tables = new FakeTableCommands();
    tables.placeholders = [];
    const { view, tab, selected, blocked } = setup({ tables });
    await settle();
    expect(selected()).toBe(t.batch.serialMode);
    act(() => tab(t.batch.tableMode).click());
    expect(view.textContent).toContain(t.batch.table.intro);
    expect(blocked()).toBe(t.batch.blocked.noTable);
    // 没选表格时不去检查
    await settle(300);
    expect(tables.calls).toEqual([]);

    const press = (key: string) =>
      act(() => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    tab(t.batch.tableMode).focus();
    press('ArrowLeft');
    expect(selected()).toBe(t.batch.serialMode);
    expect(document.activeElement).toBe(tab(t.batch.serialMode));
    press('ArrowRight');
    expect(selected()).toBe(t.batch.tableMode);
  });

  it('模板里写了列名时停在按表格，按序号生成不了时说到哪里生成；自己点过页签的不换', async () => {
    const first = setup({ tables: new FakeTableCommands(), limit: 0 });
    await settle();
    expect(first.selected()).toBe(t.batch.tableMode);
    first.unmount();

    const second = setup({ tables: new FakeTableCommands(), limit: 0 });
    act(() => second.tab(t.batch.serialMode).click());
    await settle();
    expect(second.selected()).toBe(t.batch.serialMode);
    expect(second.blocked()).toBe(format(t.batch.blocked.useTable, { names: '{PO号}、{箱号}' }));
  });

  it('选了表格马上检查：列、总数、预览、问题；勾了跳过能生成，照选项开始，对话框关掉', async () => {
    const tables = new FakeTableCommands();
    tables.next = null;
    const { view, button, rows, blocked, closed } = setup({ tables });
    await settle();
    // 取消了选择：还是没选的样子
    act(() => button(t.batch.table.choose).click());
    await settle();
    expect(view.textContent).toContain(t.batch.table.intro);
    // 选表格带上是哪一份文档，主进程的对话框从它旁边开始
    expect(tables.calls).toEqual([['batch_table_pick', 7]]);
    tables.next = FAKE_TABLE_FILE;
    act(() => button(t.batch.table.choose).click());
    await settle();
    expect(view.textContent).toContain(FAKE_TABLE_FILE);
    expect(tables.calls.at(-1)).toEqual([
      'batch_table_check',
      7,
      1,
      { numbering: 'continuous', skip: false },
    ]);
    expect([...view.querySelectorAll('option')].map((option) => option.textContent)).toContain(
      '订舱',
    );
    const chips = (selector: string) =>
      [...view.querySelectorAll(selector)].map((chip) => chip.textContent);
    expect(chips('.mg-batch-columns li')).toEqual(['PO 号', '箱号', '箱数', '目的港']);
    expect(chips('.mg-batch-columns li.mg-batch-used')).toEqual(['PO 号', '箱号']);
    expect(view.querySelector('.mg-batch-total')?.textContent).toBe('共 3 行，生成 3 张');
    expect(rows()).toEqual([
      '2 | 1 | PO: PO-1 | BOX-1',
      '3 | 2 | PO: PO-2 | BOX-2',
      '4 | 3 | PO: PO-3 | 箱三',
    ]);
    expect(view.querySelector('.mg-batch-problems')?.textContent).toContain(
      '第 4 行 · Code 128：内容只能是英文字母、数字和常见符号（ASCII 32–126）（填进去是“箱三”）',
    );
    expect(blocked()).toBe(format(t.batch.blocked.tableProblems, { count: 1 }));

    act(() => view.querySelector<HTMLInputElement>('.mg-batch-skip input')!.click());
    await settle();
    expect(blocked()).toBeNull();
    expect(view.querySelector('.mg-batch-problems')?.textContent).toContain(
      format(t.batch.table.problemsSkipped, { count: 1 }),
    );
    expect(view.querySelector('.mg-batch-total')?.textContent).toBe(
      '共 2 行，生成 2 张，跳过 1 行（1 张）',
    );

    act(() => button(t.batch.generate).click());
    await settle();
    expect(tables.calls.at(-1)).toEqual([
      'batch_table',
      7,
      1,
      { numbering: 'continuous', skip: true },
    ]);
    expect(closed()).toBe(1);
  });

  it('件数、编号、行号范围变了重查：点选的马上查，数字框停一会儿；填错的不查，说是哪个框', async () => {
    const { view, rows, blocked, select, named, field, tables } = await withTable();
    // 每行一张时不出两种编号
    expect(view.querySelector('[role="radiogroup"]')).toBeNull();
    choose(select(t.batch.table.quantity), 'C');
    await settle();
    expect(view.querySelector('.mg-batch-total')?.textContent).toBe('共 3 行，生成 6 张');
    expect(rows()).toEqual([
      '2 | 1 | PO: PO-1 | BOX-1',
      '2 | 2 | PO: PO-1 | BOX-1',
      '3 | 3 | PO: PO-2 | BOX-2',
      '…',
      '4 | 6 | PO: PO-3 | 箱三',
    ]);
    act(() => view.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click());
    await settle();
    expect(rows().at(-1)).toBe('4 | 1 | PO: PO-3 | 箱三');

    const before = tables.calls.length;
    type(named(t.batch.table.firstRow), '3');
    type(named(t.batch.table.lastRow), '3');
    expect(blocked()).toBe(t.batch.blocked.checking);
    await settle(300);
    expect(tables.calls.length).toBe(before + 1);
    expect(tables.calls.at(-1)).toEqual([
      'batch_table_check',
      7,
      1,
      { firstRow: 3, lastRow: 3, quantity: 'C', numbering: 'perRow', skip: false },
    ]);
    expect(blocked()).toBeNull();

    type(field(t.batch.start), '1.5');
    await settle(300);
    expect(tables.calls.length).toBe(before + 1);
    expect(blocked()).toBe(format(t.batch.blocked.whole, { field: t.batch.start }));
    type(field(t.batch.start), '100');
    await settle(300);
    expect(rows()[0]).toBe('3 | 100 | PO: PO-2 | BOX-2');

    // 换工作表：行号范围、件数列跟着清掉；缺的列标红，说第一条跳不过去的
    choose(select(t.batch.table.sheet), '订舱');
    await settle();
    // 件数列清掉了，“每行重新编号”跟着不算
    expect(tables.calls.at(-1)).toEqual([
      'batch_table_check',
      7,
      1,
      { sheet: '订舱', numbering: 'continuous', start: 100, skip: false },
    ]);
    expect(view.querySelector('.mg-batch-missing')?.textContent).toBe(
      format(t.batch.table.missing, { names: '{PO号}、{箱号}' }),
    );
    expect(blocked()).toBe('模板里写了 {PO号}，表格里没有这一列');
    expect(view.querySelector('.mg-batch-skip')).toBeNull();
  });

  it('对话框关了再开，记着上次的表格和选项', async () => {
    const first = await withTable();
    choose(first.select(t.batch.table.quantity), 'C');
    await settle();
    first.unmount();

    const again = setup({ host: first.batch });
    await settle();
    expect(again.selected()).toBe(t.batch.tableMode);
    expect(again.view.textContent).toContain(FAKE_TABLE_FILE);
    expect(again.select(t.batch.table.quantity).value).toBe('C');
    expect(first.tables.calls.at(-1)).toEqual([
      'batch_table_check',
      7,
      1,
      { quantity: 'C', numbering: 'continuous', skip: false },
    ]);
  });

  it('表格读不了时说原因、只剩“选择表格…”；编号失效时回到没选表格', async () => {
    const tables = new FakeTableCommands();
    const { view, button, blocked } = setup({ tables });
    await settle();
    const locked = '表格文件打不开，可能被别的程序占着';
    tables.checkError = { code: ERROR_CODE.E_TABLE_UNREADABLE, message: locked };
    act(() => button(t.batch.table.choose).click());
    await settle();
    const error = () => view.querySelector('.mg-template-error')?.textContent;
    expect(error()).toBe(locked);
    expect(blocked()).toBe(locked);
    expect(() => button(t.batch.table.reload)).toThrow();
    expect(view.querySelector('table')).toBeNull();

    act(() => button(t.batch.table.choose).click());
    await settle();
    expect(view.querySelector('table')).not.toBeNull();
    expect(error()).toBeUndefined();

    tables.checkError = { code: ERROR_CODE.E_TABLE_GONE, message: '请重新选择表格' };
    act(() => button(t.batch.table.reload).click());
    await settle();
    expect(view.textContent).toContain(t.batch.table.intro);
    expect(error()).toBe('请重新选择表格');
    expect(blocked()).toBe(t.batch.blocked.noTable);
  });

  it('换了表格、重开对话框，一上来就不认的选项回到默认再查，原因照说', async () => {
    const tables = new FakeTableCommands();
    const first = await withTable(tables);
    const { view, button, field, select, blocked } = first;
    const alert = () => view.querySelector('.mg-template-error')?.textContent;
    const fresh = { numbering: 'continuous', skip: false };
    type(field(t.batch.step), '5');
    await settle(300);
    // 换一份表格时步长带过去，引擎不认：还没读出结果、步长框还没出来，不回默认就改不了
    tables.checkError = { code: ERROR_CODE.E_INVALID_ARGUMENT, message: '步长要在 1–9999 之间' };
    act(() => button(t.batch.table.choose).click());
    await settle();
    expect(alert()).toBe('步长要在 1–9999 之间');
    expect(tables.calls.at(-1)).toEqual(['batch_table_check', 7, 2, fresh]);
    expect(field(t.batch.step).value).toBe('1');

    // 数字框里写错的，换表格时直接不带
    type(field(t.batch.step), '1.5');
    act(() => button(t.batch.table.choose).click());
    await settle();
    expect(tables.calls.at(-1)).toEqual(['batch_table_check', 7, 3, fresh]);
    // 停着的是表格里的问题，不是“步长要填正整数”
    expect(blocked()).toBe(format(t.batch.blocked.tableProblems, { count: 1 }));

    choose(select(t.batch.table.quantity), 'C');
    await settle();
    first.unmount();
    tables.checkError = { code: ERROR_CODE.E_INVALID_ARGUMENT, message: '表格里没有 “C” 列' };
    const again = setup({ host: first.batch });
    await settle();
    expect(again.view.querySelector('.mg-template-error')?.textContent).toBe('表格里没有 “C” 列');
    expect(tables.calls.at(-1)).toEqual(['batch_table_check', 7, 3, fresh]);
    expect(again.select(t.batch.table.quantity).value).toBe('');
  });

  it('开始时被拒绝，原因留在对话框里', async () => {
    const tables = new FakeTableCommands();
    const { view, button, blocked, closed } = await withTable(tables);
    act(() => view.querySelector<HTMLInputElement>('.mg-batch-skip input')!.click());
    await settle();
    expect(blocked()).toBeNull();
    // 检查以后模板又变了
    tables.placeholders = ['PO号', '箱号', '目的地'];
    act(() => button(t.batch.generate).click());
    await settle();
    expect(closed()).toBe(0);
    expect(view.querySelector('.mg-template-error')?.textContent).toBe(
      '模板里写了 {目的地}，表格里没有这一列',
    );
  });
});
