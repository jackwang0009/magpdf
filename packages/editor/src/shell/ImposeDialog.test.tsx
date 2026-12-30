// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ImposeLayout } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import type { WorkspaceStorage } from '../workspace/workspaces';
import type { ImposeHost } from './editorHost';
import { ImposeDialog } from './ImposeDialog';
import { IMPOSE_PREFS_KEY } from './imposePrefs';
import type { PageSize } from './splitGrid';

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

const label = (width: number, height: number): PageSize => ({
  width: mmToPt(width),
  height: mmToPt(height),
});

/** 3 页 100 × 60 mm 的小标签 */
const LABELS = [label(100, 60), label(100, 60), label(100, 60)];

function memoryStorage(): WorkspaceStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

interface Options {
  readonly sizes?: readonly PageSize[];
  readonly selected?: readonly number[];
  readonly storage?: WorkspaceStorage;
  readonly refuse?: string;
  /** 给缩略图（异步画上去，要的用例 `await settle()`） */
  readonly pictures?: boolean;
}

function setup(options: Options = {}) {
  const starts: [string, readonly number[], ImposeLayout][] = [];
  const thumbnails: [number, number, number][] = [];
  const storage = options.storage ?? memoryStorage();
  let closed = 0;
  const impose: ImposeHost = {
    start: (documentId, pages, layout) => {
      starts.push([documentId, pages, layout]);
      return options.refuse ? Promise.reject(new Error(options.refuse)) : Promise.resolve();
    },
  };
  act(() => root?.unmount());
  container?.remove();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ImposeDialog
        impose={impose}
        documentId="engine-1"
        pageSizes={options.sizes ?? LABELS}
        selectedPages={options.selected ?? []}
        storage={storage}
        {...(options.pictures
          ? {
              thumbnail: (page: number, width: number, height: number) => {
                thumbnails.push([page, width, height]);
                return Promise.resolve(`data:image/png;base64,PAGE${page}`);
              },
            }
          : {})}
        onClose={() => closed++}
      />,
    ),
  );
  const view = container;
  const buttons = (text: string) =>
    [...view.querySelectorAll('button')].filter((b) => b.textContent === text);
  const button = (text: string) => {
    const found = buttons(text).at(-1);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  const labelled = (text: string) =>
    [...view.querySelectorAll('label')].find((l) => l.textContent?.startsWith(text));
  const field = (text: string) => {
    const row = labelled(text);
    if (!row) throw new Error(`没有 ${text}`);
    return row.querySelector('input')!;
  };
  const named = (aria: string) => {
    const found = view.querySelector<HTMLInputElement & HTMLSelectElement>(
      `[aria-label="${aria}"]:is(input, select)`,
    );
    if (!found) throw new Error(`没有 ${aria}`);
    return found;
  };
  const has = (text: string) => labelled(text) !== undefined;
  const preset = () => named(t.impose.preset);
  const paper = () => named(t.impose.paper);
  const text = () => view.textContent ?? '';
  const alert = () => view.querySelector('[role="alert"]')?.textContent ?? null;
  const status = () => view.querySelector('[role="status"]')?.textContent ?? null;
  const submit = () => button(t.impose.submit);
  const numbers = () =>
    [...view.querySelectorAll('.mg-impose-number')].map((node) => node.textContent);
  const cells = () => view.querySelectorAll('.mg-impose-cell').length;
  return {
    view,
    button,
    buttons,
    field,
    named,
    has,
    preset,
    paper,
    text,
    alert,
    status,
    submit,
    numbers,
    cells,
    starts,
    thumbnails,
    storage,
    closed: () => closed,
  };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function choose(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const click = (element: HTMLElement) => act(() => element.click());

const summary = (n: number, sheets: number, per: number) =>
  format(t.impose.summary, { n, sheets, per });

describe('拼版对话框', () => {
  it('打开时是全部页、A4 等分 2×2、实际大小、按顺序排；示意图画出第一张纸上的每一页', async () => {
    const view = setup({ pictures: true });
    await settle();
    expect(view.field(format(t.impose.rangeAll, { n: 3 })).checked).toBe(true);
    // 页面面板里没选两页以上：没有“选中的页”这一项
    expect(view.has(t.impose.rangeSelected.slice(0, 4))).toBe(false);
    expect(view.preset().value).toBe('builtin:a4-2x2');
    expect([...view.preset().options].map((option) => option.textContent)).toContain(
      format(t.impose.builtinPreset, { cols: 3, rows: 8, w: '70', h: '37.1' }),
    );
    expect(view.paper().value).toBe('a4');
    expect(view.field(t.impose.portrait).checked).toBe(true);
    expect(view.text()).toContain(format(t.impose.cellSize, { w: '105', h: '148.5' }));
    expect(view.field(t.impose.actual).checked).toBe(true);
    expect(view.field(t.impose.rotate).checked).toBe(true);
    expect(view.field(t.impose.once).checked).toBe(true);
    expect(view.field(t.impose.start).value).toBe('1');
    expect(view.field(t.impose.across).checked).toBe(true);
    expect(view.field(t.impose.borders).checked).toBe(false);
    expect(view.field(t.impose.annotations).checked).toBe(true);
    expect(view.status()).toBe(summary(3, 1, 4));
    expect(view.submit().disabled).toBe(false);
    expect(view.cells()).toBe(4);
    expect(view.numbers()).toEqual(['1', '2', '3']);
    // 第一页画缩略图
    expect(view.thumbnails).toEqual([[0, 480, 480]]);
    expect(view.view.querySelector('image')?.getAttribute('href')).toContain('PAGE0');
    expect(view.view.querySelectorAll('image')).toHaveLength(1);
    // 范围换了第一页，缩略图跟着换
    type(view.named(t.impose.rangeInput), '3');
    await settle();
    expect(view.thumbnails.at(-1)).toEqual([2, 480, 480]);
    expect(view.view.querySelector('image')?.getAttribute('href')).toContain('PAGE2');
  });

  it('选预设换行列，再改一个数下拉就显示“自定义”', () => {
    const view = setup();
    choose(view.preset(), 'builtin:a4-3x8');
    expect(view.field(t.impose.cols).value).toBe('3');
    expect(view.field(t.impose.rows).value).toBe('8');
    expect(view.text()).toContain(format(t.impose.cellSize, { w: '70', h: '37.1' }));
    expect(view.preset().value).toBe('builtin:a4-3x8');
    type(view.field(t.impose.left), '2');
    expect(view.preset().value).toBe('custom');
    expect(view.preset().selectedOptions[0]?.textContent).toBe(t.impose.customPreset);
    // 改回去又对得上
    type(view.field(t.impose.left), '0');
    expect(view.preset().value).toBe('builtin:a4-3x8');
    // 放法、份数不算版面的数
    click(view.field(t.impose.fit));
    expect(view.preset().value).toBe('builtin:a4-3x8');
  });

  it('页面面板里选了两页以上就默认拼这几页；自己写页码时照写的先后，写得不对时说原因、点不了', () => {
    const view = setup({ sizes: [...LABELS, ...LABELS], selected: [1, 4] });
    expect(view.field(format(t.impose.rangeSelected, { n: 2 })).checked).toBe(true);
    expect(view.status()).toBe(summary(2, 1, 4));
    expect(view.numbers()).toEqual(['2', '5']);
    type(view.named(t.impose.rangeInput), '6, 1-2');
    expect(view.field(t.impose.rangeCustom).checked).toBe(true);
    expect(view.numbers()).toEqual(['6', '1', '2']);
    expect(view.status()).toBe(summary(3, 1, 4));

    type(view.named(t.impose.rangeInput), '');
    expect(view.alert()).toBe(t.impose.rangeEmpty);
    expect(view.submit().disabled).toBe(true);
    expect(view.submit().title).toBe(t.impose.rangeEmpty);
    type(view.named(t.impose.rangeInput), '1-9');
    expect(view.alert()).toBe(format(t.print.problems.rangeOutside, { n: '9', total: 6 }));
    type(view.named(t.impose.rangeInput), 'a');
    expect(view.alert()).toBe(format(t.print.problems.rangeSyntax, { text: 'a' }));

    click(view.field(format(t.impose.rangeAll, { n: 6 })));
    expect(view.status()).toBe(summary(6, 2, 4));
  });

  it('放不下时换成原因、“拼版”点不了并说原因；改成缩放就能拼了', () => {
    const view = setup();
    choose(view.preset(), 'builtin:a4-3x8');
    const problem = format(t.impose.problems.doesNotFit, {
      page: 1,
      w: '100',
      h: '60',
      cw: '70',
      ch: '37.1',
      also: format(t.impose.problems.alsoMore, { n: 2 }),
    });
    expect(view.alert()).toBe(problem);
    expect(view.submit().disabled).toBe(true);
    expect(view.submit().title).toBe(problem);
    expect(view.status()).toBeNull();
    // 画得出纸和格子，不画放不下的页
    expect(view.cells()).toBe(24);
    expect(view.numbers()).toEqual([]);
    click(view.field(t.impose.fit));
    expect(view.submit().disabled).toBe(false);
    expect(view.status()).toBe(summary(3, 1, 24));
    expect(view.view.querySelector('.mg-impose-warning')?.textContent).toBe(
      format(t.impose.shrink, { percent: 61 }),
    );
    expect(view.numbers()).toEqual(['1', '2', '3']);
  });

  it('数不在范围里、格子太小、份数不对时说是哪里；存预设在版面画不出来时点不了', () => {
    const view = setup();
    type(view.field(t.impose.cols), '21');
    const grid = format(t.impose.problems.grid, { max: 20 });
    expect(view.alert()).toBe(grid);
    expect(view.cells()).toBe(0);
    expect(view.button(t.impose.savePreset).disabled).toBe(true);
    expect(view.button(t.impose.savePreset).title).toBe(grid);
    // 每格多大也算不出来了
    expect(view.view.querySelector('.mg-impose-cell-size')).toBeNull();
    type(view.field(t.impose.cols), '2');
    type(view.field(t.impose.top), '');
    expect(view.alert()).toBe(t.impose.problems.marginsNotNumber);
    type(view.field(t.impose.top), '290');
    expect(view.alert()).toBe(
      format(t.impose.problems.cellTooSmall, { w: '105', h: '3.5', min: 5 }),
    );
    type(view.field(t.impose.top), '0');
    type(view.named(t.impose.copiesInput), '0');
    expect(view.field(t.impose.repeatBefore).checked).toBe(true);
    expect(view.alert()).toBe(format(t.impose.problems.copies, { max: 1000 }));
    expect(view.button(t.impose.savePreset).disabled).toBe(false);
    type(view.named(t.impose.copiesInput), '3');
    expect(view.status()).toBe(summary(3, 3, 4));
    type(view.field(t.impose.start), '5');
    expect(view.alert()).toBe(format(t.impose.problems.start, { max: 4 }));
  });

  it('每页铺满一张纸时不出“从第几格开始”和顺序', () => {
    const view = setup();
    click(view.field(t.impose.fill));
    expect(view.has(t.impose.start)).toBe(false);
    expect(view.has(t.impose.across)).toBe(false);
    expect(view.has(t.impose.down)).toBe(false);
    expect(view.status()).toBe(summary(3, 3, 4));
    expect(view.numbers()).toEqual(['1', '1', '1', '1']);
    click(view.field(t.impose.once));
    expect(view.has(t.impose.start)).toBe(true);
    expect(view.has(t.impose.across)).toBe(true);
  });

  it('确定时交出去的版面每一项都对：mm 换成 pt、横向换宽高、起始格从 0 数', async () => {
    const view = setup({ sizes: [label(40, 30), label(40, 30), label(40, 30), label(40, 30)] });
    click(view.field(t.impose.landscape));
    type(view.field(t.impose.cols), '4');
    type(view.field(t.impose.rows), '3');
    type(view.field(t.impose.top), '5');
    type(view.field(t.impose.right), '6');
    type(view.field(t.impose.bottom), '7');
    type(view.field(t.impose.left), '8');
    type(view.field(t.impose.gapX), '2');
    type(view.field(t.impose.gapY), '3');
    click(view.field(t.impose.fit));
    click(view.field(t.impose.rotate));
    click(view.field(t.impose.repeatBefore));
    type(view.named(t.impose.copiesInput), '3');
    type(view.field(t.impose.start), '3');
    click(view.field(t.impose.down));
    click(view.field(t.impose.borders));
    click(view.field(t.impose.annotations));
    type(view.named(t.impose.rangeInput), '4,2');
    click(view.submit());
    await settle();

    expect(view.starts).toHaveLength(1);
    const [documentId, pages, layout] = view.starts[0]!;
    expect(documentId).toBe('engine-1');
    expect(pages).toEqual([3, 1]);
    expect(layout).toMatchObject({
      cols: 4,
      rows: 3,
      scale: 'fit',
      rotate: false,
      copies: 3,
      fill: false,
      start: 2,
      order: 'down',
      borders: true,
      annotations: false,
    });
    expect(layout.sheet[0]).toBeCloseTo(mmToPt(297));
    expect(layout.sheet[1]).toBeCloseTo(mmToPt(210));
    expect(layout.margins.top).toBeCloseTo(mmToPt(5));
    expect(layout.margins.right).toBeCloseTo(mmToPt(6));
    expect(layout.margins.bottom).toBeCloseTo(mmToPt(7));
    expect(layout.margins.left).toBeCloseTo(mmToPt(8));
    expect(layout.gaps[0]).toBeCloseTo(mmToPt(2));
    expect(layout.gaps[1]).toBeCloseTo(mmToPt(3));
    expect(view.closed()).toBe(1);
  });

  it('开始不了时原因留在对话框里，不关', async () => {
    const view = setup({ refuse: '任务进程没有起来' });
    click(view.submit());
    await settle();
    expect(view.alert()).toBe('任务进程没有起来');
    expect(view.closed()).toBe(0);
    expect(view.submit().disabled).toBe(false);
  });

  it('记住上次的设置（范围不记），关掉对话框时记下；读回来的数不对的那一项用默认值', () => {
    const storage = memoryStorage();
    const first = setup({ storage, sizes: [...LABELS, ...LABELS] });
    choose(first.paper(), 'a3');
    type(first.field(t.impose.cols), '3');
    click(first.field(t.impose.fill));
    type(first.named(t.impose.rangeInput), '2');
    click(first.button(t.impose.cancel));
    expect(first.closed()).toBe(1);

    const again = setup({ storage });
    expect(again.paper().value).toBe('a3');
    expect(again.field(t.impose.cols).value).toBe('3');
    expect(again.field(t.impose.fill).checked).toBe(true);
    expect(again.field(format(t.impose.rangeAll, { n: 3 })).checked).toBe(true);
    expect(again.named(t.impose.rangeInput).value).toBe('');

    storage.map.set(
      IMPOSE_PREFS_KEY,
      JSON.stringify({ last: { paper: 'b4', cols: '99', rows: '3', mode: 'fill' } }),
    );
    const broken = setup({ storage });
    expect(broken.paper().value).toBe('a4');
    expect(broken.field(t.impose.cols).value).toBe('2');
    expect(broken.field(t.impose.rows).value).toBe('3');
    expect(broken.field(t.impose.fill).checked).toBe(true);
  });

  it('自定义纸张填上现在的宽高，点横向时对调', () => {
    const view = setup();
    expect(view.has(t.impose.paperWidth)).toBe(false);
    choose(view.paper(), 'custom');
    expect(view.field(t.impose.paperWidth).value).toBe('210');
    expect(view.field(t.impose.paperHeight).value).toBe('297');
    click(view.field(t.impose.landscape));
    expect(view.field(t.impose.paperWidth).value).toBe('297');
    expect(view.field(t.impose.paperHeight).value).toBe('210');
    type(view.field(t.impose.paperWidth), '100');
    // 宽小于高：方向跟着变成纵向
    expect(view.field(t.impose.portrait).checked).toBe(true);
    type(view.field(t.impose.paperWidth), '10');
    expect(view.alert()).toBe(format(t.impose.problems.paper, { min: 20, max: 2000 }));
  });

  it('存预设、重名时问要不要盖掉、删预设前确认', async () => {
    const storage = memoryStorage();
    const view = setup({ storage });
    // 自带的预设删不了：没有“删除预设”
    expect(view.buttons(t.impose.deletePreset)).toHaveLength(0);
    type(view.field(t.impose.left), '4');
    click(view.button(t.impose.savePreset));
    const name = () => view.field(t.impose.presetName);
    expect(view.button(t.impose.saveConfirm).disabled).toBe(true);
    expect(view.button(t.impose.saveConfirm).title).toBe(t.impose.presetNameEmpty);
    type(name(), '  三联标签 ');
    click(view.button(t.impose.saveConfirm));
    expect(view.preset().value).toBe('user:三联标签');
    expect(view.buttons(t.impose.deletePreset)).toHaveLength(1);

    // 重名：问要不要盖掉；取消回到起名字
    type(view.field(t.impose.cols), '3');
    expect(view.preset().value).toBe('custom');
    click(view.button(t.impose.savePreset));
    type(name(), '三联标签');
    click(view.button(t.impose.saveConfirm));
    expect(view.text()).toContain(format(t.impose.overwriteQuestion, { name: '三联标签' }));
    click(view.button(t.impose.cancel));
    expect(view.text()).not.toContain(format(t.impose.overwriteQuestion, { name: '三联标签' }));
    click(view.button(t.impose.saveConfirm));
    click(view.button(t.impose.overwrite));
    expect(view.preset().value).toBe('user:三联标签');
    const saved = JSON.parse(storage.map.get(IMPOSE_PREFS_KEY)!) as {
      presets: { name: string; geometry: { cols: number; left: number } }[];
    };
    expect(saved.presets.map((item) => item.name)).toEqual(['三联标签']);
    expect(saved.presets[0]!.geometry).toMatchObject({ cols: 3, left: 4 });

    // 关掉再开，预设还在；删掉前确认
    click(view.button(t.impose.cancel));
    const again = setup({ storage });
    choose(again.preset(), 'user:三联标签');
    expect(again.field(t.impose.left).value).toBe('4');
    click(again.button(t.impose.deletePreset));
    expect(again.text()).toContain(format(t.impose.deleteQuestion, { name: '三联标签' }));
    click(again.button(t.impose.deleteConfirm));
    await settle();
    expect(again.buttons(t.impose.deletePreset)).toHaveLength(0);
    expect([...again.preset().options].map((option) => option.value)).not.toContain(
      'user:三联标签',
    );
    expect(again.preset().value).toBe('custom');
    expect(JSON.parse(storage.map.get(IMPOSE_PREFS_KEY)!)).toMatchObject({ presets: [] });
  });
});
