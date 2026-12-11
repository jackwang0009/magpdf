// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { SplitGuess } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { SplitDialog } from './SplitDialog';
import type { SplitGrid, SplitHost } from './editorHost';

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

const A4 = { width: mmToPt(210), height: mmToPt(297) };

function setup({ guess = null, refuse }: { guess?: SplitGuess | null; refuse?: string } = {}) {
  const detects: [string, number][] = [];
  const starts: [string, readonly number[], SplitGrid][] = [];
  const thumbnails: [number, number][] = [];
  let closed = 0;
  const split: SplitHost = {
    detect: (documentId, page) => {
      detects.push([documentId, page]);
      return Promise.resolve(guess);
    },
    start: (documentId, pages, grid) => {
      starts.push([documentId, pages, grid]);
      return refuse ? Promise.reject(new Error(refuse)) : Promise.resolve();
    },
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <SplitDialog
        split={split}
        documentId="engine-1"
        pages={[2, 3]}
        sizes={[A4, A4]}
        thumbnail={(width, height) => {
          thumbnails.push([width, height]);
          return Promise.resolve('data:image/png;base64,AAAA');
        }}
        onClose={() => closed++}
      />,
    ),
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
  const cells = () => view.querySelectorAll('.mg-split-cell').length;
  const text = () => view.textContent ?? '';
  const alert = () => view.querySelector('[role="alert"]')?.textContent ?? null;
  return {
    view,
    button,
    field,
    cells,
    text,
    alert,
    detects,
    starts,
    thumbnails,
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

describe('按网格拆分对话框', () => {
  it('预览第一页、画出格子；点预设换行列，改了数网格线跟着变', async () => {
    const { view, button, field, cells, text, thumbnails } = setup();
    await settle();
    expect(view.querySelector('.mg-split-page img')?.getAttribute('src')).toContain('data:image');
    expect(thumbnails).toHaveLength(1);
    expect(text()).toContain(format(t.split.previewOf, { n: 3 }));
    expect(cells()).toBe(4);
    expect(text()).toContain(format(t.split.summary, { n: 8, w: '105.0', h: '148.5' }));

    act(() => button(format(t.split.preset, { cols: 2, rows: 3 })).click());
    expect(field(t.split.cols).value).toBe('2');
    expect(field(t.split.rows).value).toBe('3');
    expect(cells()).toBe(6);
    expect(button(format(t.split.preset, { cols: 2, rows: 3 })).getAttribute('aria-pressed')).toBe(
      'true',
    );

    type(field(t.split.cols), '3');
    expect(cells()).toBe(9);
    expect(text()).toContain(format(t.split.summary, { n: 18, w: '70.0', h: '99.0' }));
  });

  it('填错了不画网格、不能拆，说明哪里不对', () => {
    const { button, field, cells, alert } = setup();
    type(field(t.split.rows), '0');
    expect(cells()).toBe(0);
    expect(alert()).toBe(t.split.badCount);
    expect(button(t.split.start).disabled).toBe(true);
    type(field(t.split.rows), '2');
    type(field(t.split.top), '-3');
    expect(alert()).toBe(t.split.badMargin);
    type(field(t.split.top), '0');
    expect(alert()).toBeNull();
    expect(button(t.split.start).disabled).toBe(false);
  });

  it('自动检测按第一页的空白带填行列和页边距；认不出来时请用户手动设置', async () => {
    const guess = {
      cols: 2,
      rows: 3,
      margins: { top: mmToPt(4), right: mmToPt(5), bottom: mmToPt(4), left: mmToPt(5) },
    };
    const found = setup({ guess });
    act(() => found.button(t.split.detect).click());
    await settle();
    expect(found.detects).toEqual([['engine-1', 2]]);
    expect(found.field(t.split.cols).value).toBe('2');
    expect(found.field(t.split.rows).value).toBe('3');
    expect(found.field(t.split.top).value).toBe('4');
    expect(found.field(t.split.left).value).toBe('5');
    expect(found.text()).toContain(format(t.split.detected, { cols: 2, rows: 3 }));
    expect(found.cells()).toBe(6);
    act(() => root?.unmount());
    root = null;

    const missing = setup({ guess: null });
    act(() => missing.button(t.split.detect).click());
    await settle();
    expect(missing.text()).toContain(t.split.notDetected);
    expect(missing.field(t.split.cols).value).toBe('2');
  });

  it('选标签尺寸，拆分交给宿主后关掉；宿主拒绝时显示原因', async () => {
    const done = setup();
    const select = done.view.querySelector('select')!;
    choose(select, 'custom');
    type(done.field(t.split.labelWidth), '100');
    type(done.field(t.split.labelHeight), '100');
    // 格子 105×148.5 mm 放进 100×100：按高缩放
    expect(done.text()).toContain(
      format(t.split.scaled, { percent: Math.round((100 / 148.5) * 100) }),
    );
    act(() => done.button(t.split.start).click());
    await settle();
    expect(done.starts).toHaveLength(1);
    const [documentId, pages, grid] = done.starts[0]!;
    expect([documentId, pages, grid.cols, grid.rows]).toEqual(['engine-1', [2, 3], 2, 2]);
    expect(grid.labelSize![0]).toBeCloseTo(mmToPt(100));
    expect(done.closed()).toBe(1);
    act(() => root?.unmount());
    root = null;

    const refused = setup({ refuse: '当前文档暂时不能拆分' });
    act(() => refused.button(t.split.start).click());
    await settle();
    expect(refused.alert()).toBe('当前文档暂时不能拆分');
    expect(refused.closed()).toBe(0);
    expect(refused.button(t.split.start).disabled).toBe(false);
  });
});
