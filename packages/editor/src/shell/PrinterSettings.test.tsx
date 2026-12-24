// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import type { PrinterMemoryHost, PrinterRecord } from './editorHost';
import { PrinterSettings } from './PrinterSettings';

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

const OFFICE: PrinterRecord = {
  printer: 'Office',
  offsetMm: [1.2000000476837158, -0.5],
  paper: 'A4',
};
const LABEL: PrinterRecord = { printer: '标签机', offsetMm: null, paper: '100 × 150 mm' };
const PDF: PrinterRecord = { printer: 'PDF', offsetMm: [0, 0], paper: null };

/** `calls` 记下调过什么；`fail` 里的动作拒绝。 */
function fakeHost(records: PrinterRecord[] = [OFFICE, PDF, LABEL], fail: string[] = []) {
  let kept = records;
  const calls: unknown[][] = [];
  const host: PrinterMemoryHost = {
    list: () =>
      fail.includes('list') ? Promise.reject(new Error('读不了')) : Promise.resolve(kept),
    setOffset: (printer, offsetMm) => {
      calls.push(['set', printer, offsetMm]);
      return fail.includes('set') ? Promise.reject(new Error('磁盘满了')) : Promise.resolve();
    },
    forget: (printer) => {
      calls.push(['forget', printer]);
      if (fail.includes('forget')) return Promise.reject(new Error('拒绝访问'));
      kept = kept.filter((record) => record.printer !== printer);
      return Promise.resolve(kept);
    },
  };
  return { host, calls };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(host: PrinterMemoryHost) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<PrinterSettings host={host} />));
  await settle();
  return container;
}

const rows = (view: HTMLElement) =>
  [...view.querySelectorAll('tbody tr')].map((row) => [
    row.children[0]!.textContent,
    row.children[1]!.textContent,
    ...[...row.querySelectorAll('input')].map((input) => input.value),
  ]);
const input = (view: HTMLElement, label: string) =>
  view.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const remove = (view: HTMLElement, printer: string) =>
  view.querySelector<HTMLButtonElement>(
    `button[aria-label="${format(t.preferences.printers.removeName, { name: printer })}"]`,
  )!;
const alert = (view: HTMLElement) => view.querySelector('[role="alert"]')?.textContent;

function type(field: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    field.focus();
    setter.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function enter(field: HTMLInputElement) {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  await act(async () => field.dispatchEvent(event));
  await settle();
  return event;
}

async function blur(field: HTMLInputElement) {
  await act(async () => field.blur());
  await settle();
}

describe('偏好设置：打印', () => {
  it('一台一行：名字、纸张、两位小数的偏移', async () => {
    const view = await mount(fakeHost().host);
    expect(rows(view)).toEqual([
      ['Office', 'A4', '1.20', '-0.50'],
      ['PDF', '—', '0.00', '0.00'],
      ['标签机', '100 × 150 mm', '0.00', '0.00'],
    ]);
    expect(input(view, '“Office”的偏移 X（mm）')).not.toBeNull();
  });

  it('一台都没有时说明记录从哪来；读不出来说原因', async () => {
    const empty = await mount(fakeHost([]).host);
    expect(empty.textContent).toContain('打印过、或者校准过的打印机会记在这里');
    act(() => root?.unmount());
    container?.remove();
    const broken = await mount(fakeHost([], ['list']).host);
    expect(alert(broken)).toBe(format(t.preferences.printers.loadFailed, { reason: '读不了' }));
  });

  it('改偏移：离开输入框或回车就存两位小数，回车不冒到对话框上，没改不存', async () => {
    const { host, calls } = fakeHost();
    const view = await mount(host);
    const x = input(view, '“Office”的偏移 X（mm）');
    type(x, '2.345');
    const event = await enter(x);
    expect(event.defaultPrevented).toBe(true);
    await blur(x);
    expect(calls).toEqual([['set', 'Office', [2.35, -0.5]]]);
    expect(rows(view)[0]).toEqual(['Office', 'A4', '2.35', '-0.50']);

    const y = input(view, '“Office”的偏移 Y（mm）');
    type(y, '-0.5');
    await blur(y);
    expect(calls).toHaveLength(1);
    expect(y.value).toBe('-0.50');
    type(y, '-3');
    await blur(y);
    expect(calls.at(-1)).toEqual(['set', 'Office', [2.35, -3]]);
  });

  it('超出 ±100 或没填数：说原因，数字退回去', async () => {
    const { host, calls } = fakeHost();
    const view = await mount(host);
    const x = input(view, '“Office”的偏移 X（mm）');
    type(x, '100.5');
    await blur(x);
    expect(alert(view)).toBe(format(t.preferences.printers.invalid, { max: 100 }));
    expect(x.value).toBe('1.20');
    type(x, '');
    await blur(x);
    expect(x.value).toBe('1.20');
    expect(calls).toEqual([]);
  });

  it('存不成：说原因，数字退回去', async () => {
    const view = await mount(fakeHost([OFFICE], ['set']).host);
    const x = input(view, '“Office”的偏移 X（mm）');
    type(x, '5');
    await blur(x);
    expect(alert(view)).toBe(format(t.preferences.printers.saveFailed, { reason: '磁盘满了' }));
    expect(x.value).toBe('1.20');
  });

  it('删除：马上生效，焦点接到下一台、上一台，删光了放到说明上', async () => {
    const { host, calls } = fakeHost();
    const view = await mount(host);
    const press = async (printer: string) => {
      const button = remove(view, printer);
      await act(async () => {
        button.focus();
        button.click();
      });
      await settle();
    };
    await press('PDF');
    expect(rows(view).map((row) => row[0])).toEqual(['Office', '标签机']);
    expect(document.activeElement).toBe(remove(view, '标签机'));
    await press('标签机');
    expect(document.activeElement).toBe(remove(view, 'Office'));
    await press('Office');
    expect(view.textContent).toContain(t.preferences.printers.none);
    expect(document.activeElement?.textContent).toBe(t.preferences.printers.none);
    expect(calls).toEqual([
      ['forget', 'PDF'],
      ['forget', '标签机'],
      ['forget', 'Office'],
    ]);
  });

  it('删不掉：说原因，那一行还在', async () => {
    const view = await mount(fakeHost([OFFICE], ['forget']).host);
    await act(async () => remove(view, 'Office').click());
    await settle();
    expect(alert(view)).toBe(format(t.preferences.printers.removeFailed, { reason: '拒绝访问' }));
    expect(rows(view)).toHaveLength(1);
  });

  it('改了偏移接着点删除：先存后删，按先后交出去', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const host: PrinterMemoryHost = {
      list: () => Promise.resolve([OFFICE]),
      setOffset: () =>
        new Promise<void>((resolve) => {
          order.push('set 开始');
          release = () => {
            order.push('set 完成');
            resolve();
          };
        }),
      forget: () => {
        order.push('forget');
        return Promise.resolve([]);
      },
    };
    const view = await mount(host);
    type(input(view, '“Office”的偏移 X（mm）'), '3');
    await blur(input(view, '“Office”的偏移 X（mm）'));
    await act(async () => remove(view, 'Office').click());
    await settle();
    expect(order).toEqual(['set 开始']);
    await act(async () => release());
    await settle();
    expect(order).toEqual(['set 开始', 'set 完成', 'forget']);
    expect(rows(view)).toEqual([]);
  });
});
