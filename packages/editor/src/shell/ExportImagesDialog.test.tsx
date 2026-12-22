// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ExportImagesStarted } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentSnapshot, PageObject } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import type { ExportScope } from '../store/editorStore';
import type { ExportImagesRequest } from './editorHost';
import { ExportImagesDialog } from './ExportImagesDialog';
import { DEFAULT_EXPORT_PREFS } from './exportPrefs';
import type { ExportPrefs } from './exportPrefs';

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

const shape = (id: string, patch: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x: 10, y: 10, width: 100, height: 50 },
  ...patch,
});

const second = shape('p0-2', { bbox: { x: 200, y: 60, width: 40, height: 40 } });

/**
 * 三页：第 1、3 页 288×144 pt（200 dpi 是 800×400 像素），第 2 页大一倍。第 1 页两个对象。
 */
function threePages(): DocumentSnapshot {
  return {
    id: 'engine-1',
    name: '单据.pdf',
    dirty: false,
    version: 0,
    pages: [
      { index: 0, width: 288, height: 144, objects: [shape('p0-1'), second] },
      { index: 1, width: 576, height: 288, objects: [shape('p1-3')] },
      { index: 2, width: 288, height: 144, objects: [] },
    ],
  };
}

/** 只有一页的文档。 */
function onePage(width: number, height: number, objects: PageObject[] = []): DocumentSnapshot {
  return {
    id: 'engine-1',
    name: '长条.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width, height, objects }],
  };
}

interface Setup {
  readonly snapshot?: DocumentSnapshot;
  readonly scope?: ExportScope;
  readonly initial?: ExportPrefs;
  readonly hidden?: readonly string[];
  /** 主进程怎么回答；不给就是开始了 */
  readonly answer?: () => Promise<ExportImagesStarted | null>;
}

const STARTED: ExportImagesStarted = { jobId: 7, files: 3, name: '单据' };
const WHOLE: ExportScope = { kind: 'pages', currentPage: 0, selected: [] };

function setup(options: Setup = {}) {
  const snapshot = options.snapshot ?? threePages();
  const store = createEditorStore();
  store.getState().openDocument(snapshot);
  if (options.hidden) store.getState().setHidden(snapshot.id, options.hidden, true);
  const requests: ExportImagesRequest[] = [];
  const exported: ExportPrefs[] = [];
  let closed = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ExportImagesDialog
        doc={store.getState().documents[snapshot.id]!}
        scope={options.scope ?? WHOLE}
        initial={options.initial ?? DEFAULT_EXPORT_PREFS}
        exportImages={(request) => {
          requests.push(request);
          return options.answer ? options.answer() : Promise.resolve(STARTED);
        }}
        onExported={(prefs) => exported.push(prefs)}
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
  const choice = (text: string) => {
    const found = [...view.querySelectorAll('label')].find((l) => l.textContent === text);
    const radio = found?.querySelector('input');
    if (!radio) throw new Error(`没有选项 ${text}`);
    return radio;
  };
  const field = (label: string) => {
    const found = [...view.querySelectorAll('label')].find((l) => l.textContent === label);
    if (!found) throw new Error(`没有 ${label}`);
    return document.getElementById(found.htmlFor)!;
  };
  const dpiSelect = () => field(t.exportImages.dpi) as HTMLSelectElement;
  const qualityInput = () => field(t.exportImages.quality) as HTMLInputElement;
  const customDpi = () =>
    view.querySelector<HTMLInputElement>(`input[aria-label="${t.exportImages.dpiValue}"]`);
  const rangeInput = () =>
    view.querySelector<HTMLInputElement>(`input[aria-label="${t.exportImages.rangeInput}"]`);
  const text = () => view.textContent ?? '';
  const sizeLine = () => view.querySelector('.mg-export-size')?.textContent ?? null;
  const hiddenNote = () => view.querySelector('.mg-export-hidden')?.textContent ?? null;
  const background = () => view.querySelector('.mg-export-background')?.textContent ?? null;
  const alert = () => view.querySelector('[role="alert"]')?.textContent ?? null;
  const start = () => button(t.exportImages.start);
  const click = (element: HTMLElement) => act(() => element.click());
  return {
    view,
    button,
    choice,
    field,
    dpiSelect,
    qualityInput,
    customDpi,
    rangeInput,
    text,
    sizeLine,
    hiddenNote,
    background,
    alert,
    start,
    click,
    requests,
    exported,
    closed: () => closed,
  };
}

function type(field: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function choose(field: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(field, value);
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/** 等主进程的回答走完。 */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const sizeText = (template: string, n: number, w: number, h: number) =>
  format(template, { n, w, h });

describe('导出为图片对话框：整页', () => {
  it('默认是上次用的格式、分辨率、质量，范围是全部页', () => {
    const found = setup({ initial: { format: 'jpeg', dpi: 150, quality: 75 } });
    expect(found.choice(format(t.print.rangeAll, { n: 3 })).checked).toBe(true);
    expect(found.choice(t.exportImages.formats.jpeg).checked).toBe(true);
    expect(found.dpiSelect().value).toBe('150');
    expect(found.qualityInput().value).toBe('75');
    expect([...found.dpiSelect().options].map((o) => o.textContent)).toEqual([
      ...[72, 96, 150, 200, 300, 600].map((n) => format(t.exportImages.dpiOption, { n })),
      t.exportImages.dpiCustom,
    ]);
    expect(found.start().disabled).toBe(false);
  });

  it('上次填的分辨率不是预设的：选自定义、填回去', () => {
    const found = setup({ initial: { format: 'png', dpi: 250, quality: 90 } });
    expect(found.dpiSelect().value).toBe('custom');
    expect(found.customDpi()!.value).toBe('250');
  });

  it('页面面板里选了几页时默认导选中的', () => {
    const found = setup({ scope: { kind: 'pages', currentPage: 0, selected: [1, 2] } });
    expect(found.choice(format(t.print.rangeSelected, { n: 2 })).checked).toBe(true);
    expect(found.sizeLine()).toBe(sizeText(t.exportImages.sizeLargest, 2, 1600, 800));
  });

  it('写要导出几张、每张多少像素；各页不一样时写最大的', () => {
    const found = setup();
    expect(found.sizeLine()).toBe(sizeText(t.exportImages.sizeLargest, 3, 1600, 800));
    found.click(found.choice(format(t.print.rangeCurrent, { n: 1 })));
    expect(found.sizeLine()).toBe(sizeText(t.exportImages.size, 1, 800, 400));
    choose(found.dpiSelect(), '72');
    expect(found.sizeLine()).toBe(sizeText(t.exportImages.size, 1, 288, 144));
  });

  it('自定义分辨率要在 36–1200 之间', () => {
    const found = setup();
    choose(found.dpiSelect(), 'custom');
    // 换成自定义时先填着刚才的数
    expect(found.customDpi()!.value).toBe('200');
    for (const wrong of ['', '35', '1201', '100.5']) {
      type(found.customDpi()!, wrong);
      expect(found.alert()).toBe(t.exportImages.dpiInvalid);
      expect(found.sizeLine()).toBeNull();
      expect(found.start().disabled).toBe(true);
    }
    type(found.customDpi()!, '36');
    expect(found.alert()).toBeNull();
    expect(found.sizeLine()).toBe(sizeText(t.exportImages.sizeLargest, 3, 288, 144));
    expect(found.start().disabled).toBe(false);
  });

  it('质量只有 JPEG 有，要填 1–100', () => {
    const found = setup();
    expect(found.view.textContent).not.toContain(t.exportImages.quality);
    found.click(found.choice(t.exportImages.formats.jpeg));
    expect(found.qualityInput().value).toBe('90');
    for (const wrong of ['', '0', '101', '9.5']) {
      type(found.qualityInput(), wrong);
      expect(found.alert()).toBe(t.exportImages.qualityInvalid);
      expect(found.start().disabled).toBe(true);
    }
    // 换回 PNG 不受填错的质量影响
    found.click(found.choice(t.exportImages.formats.png));
    expect(found.alert()).toBeNull();
    expect(found.start().disabled).toBe(false);
  });

  it('页码写了两次只导一张，按文档先后；看不懂的页码说清楚、不能导出', async () => {
    const found = setup();
    found.click(found.choice(t.print.rangeCustom));
    expect(found.alert()).toBe(t.exportImages.rangeEmpty);
    expect(found.start().disabled).toBe(true);
    type(found.rangeInput()!, '9');
    expect(found.start().disabled).toBe(true);
    type(found.rangeInput()!, '3,1,1-2');
    expect(found.sizeLine()).toBe(sizeText(t.exportImages.sizeLargest, 3, 1600, 800));
    type(found.rangeInput()!, '3,3');
    expect(found.sizeLine()).toBe(sizeText(t.exportImages.size, 1, 800, 400));
    type(found.rangeInput()!, '3,1,1');
    found.click(found.start());
    await settle();
    expect(found.requests.map((request) => request.pages)).toEqual([[0, 2]]);
  });

  it('超过上限时当场说第几页太大、分辨率最多填多少，导出点不了', () => {
    const snapshot = threePages();
    const big = { ...snapshot.pages[1]!, width: 2000, height: 2000 };
    const found = setup({
      snapshot: { ...snapshot, pages: [snapshot.pages[0]!, big, snapshot.pages[2]!] },
      initial: { format: 'png', dpi: 600, quality: 90 },
    });
    expect(found.alert()).toBe(
      format(t.exportImages.tooBig, {
        what: format(t.exportImages.tooBigPage, { n: 2 }),
        size: format(t.exportImages.tooManyPixels, { w: 16667, h: 16667, max: 7000 }),
        advice: format(t.exportImages.maxDpi, { dpi: 301 }),
      }),
    );
    expect(found.start().disabled).toBe(true);
    // 正好是那个数就行，再高一点就不行
    choose(found.dpiSelect(), 'custom');
    type(found.customDpi()!, '301');
    expect(found.alert()).toBeNull();
    expect(found.start().disabled).toBe(false);
    type(found.customDpi()!, '302');
    expect(found.start().disabled).toBe(true);
    // 太大的那一页不在要导出的里面就没事
    found.click(found.choice(format(t.print.rangeCurrent, { n: 1 })));
    expect(found.alert()).toBeNull();
    expect(found.start().disabled).toBe(false);
  });

  it('JPEG 每边不超过 65535 像素：说清楚、建议改用 PNG', () => {
    // 14400×36 pt 的长条：600 dpi 是 120000×300 像素，总数没超
    const found = setup({
      snapshot: onePage(14400, 36),
      initial: { format: 'jpeg', dpi: 600, quality: 90 },
    });
    expect(found.alert()).toBe(
      format(t.exportImages.tooBig, {
        what: format(t.exportImages.tooBigPage, { n: 1 }),
        size: format(t.exportImages.tooWide, { n: 120000, max: 65535 }),
        advice: format(t.exportImages.maxDpi, { dpi: 327 }),
      }) + t.exportImages.orPng,
    );
    found.click(found.choice(t.exportImages.formats.png));
    expect(found.alert()).toBeNull();
    expect(found.start().disabled).toBe(false);
  });

  it('开始导出：参数逐项对，记下这次的设置，对话框关掉', async () => {
    const found = setup();
    found.click(found.choice(t.print.rangeCustom));
    type(found.rangeInput()!, '1,3');
    found.click(found.choice(t.exportImages.formats.jpeg));
    type(found.qualityInput(), '70');
    choose(found.dpiSelect(), '150');
    found.click(found.start());
    await settle();
    expect(found.requests).toEqual([
      { pages: [0, 2], format: 'jpeg', dpi: 150, quality: 70, backdrop: false },
    ]);
    expect(found.requests[0]).not.toHaveProperty('only');
    expect(found.exported).toEqual([{ format: 'jpeg', dpi: 150, quality: 70 }]);
    expect(found.closed()).toBe(1);
  });

  it('开始导出的途中：设置和按钮都不能动，重复点不会发两次', async () => {
    let answer!: (value: ExportImagesStarted | null) => void;
    const found = setup({
      answer: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    found.click(found.start());
    expect(found.start().disabled).toBe(true);
    expect(found.button(t.exportImages.cancel).disabled).toBe(true);
    expect(found.choice(t.exportImages.formats.jpeg).disabled).toBe(true);
    expect(found.dpiSelect().disabled).toBe(true);
    found.click(found.start());
    expect(found.requests).toHaveLength(1);
    await act(async () => answer(STARTED));
    await settle();
    expect(found.closed()).toBe(1);
  });

  it('用户在选位置那一步取消了：回到对话框，什么也不记', async () => {
    const found = setup({ answer: () => Promise.resolve(null) });
    found.click(found.start());
    await settle();
    expect(found.closed()).toBe(0);
    expect(found.exported).toEqual([]);
    expect(found.alert()).toBeNull();
    expect(found.start().disabled).toBe(false);
    expect(found.button(t.exportImages.cancel).disabled).toBe(false);
  });

  it('主进程拒绝时原因写在对话框里，改了设置就收起来', async () => {
    const found = setup({
      answer: () => Promise.reject({ code: 3005, message: '这个位置不能保存，请换一个文件夹' }),
    });
    found.click(found.start());
    await settle();
    expect(found.alert()).toBe('这个位置不能保存，请换一个文件夹');
    expect(found.closed()).toBe(0);
    expect(found.start().disabled).toBe(false);
    choose(found.dpiSelect(), '300');
    expect(found.alert()).toBeNull();
  });

  it('取消按钮关掉对话框，不发请求', () => {
    const found = setup();
    found.click(found.button(t.exportImages.cancel));
    expect(found.closed()).toBe(1);
    expect(found.requests).toEqual([]);
  });

  it('藏着对象时说有几个不会导出，只算要导出的那几页', () => {
    const found = setup({ hidden: ['p0-1', 'p1-3'] });
    expect(found.hiddenNote()).toBe(format(t.exportImages.hiddenObjects, { n: 2 }));
    found.click(found.choice(format(t.print.rangeCurrent, { n: 1 })));
    expect(found.hiddenNote()).toBe(format(t.exportImages.hiddenObjects, { n: 1 }));
    found.click(found.choice(t.print.rangeCustom));
    type(found.rangeInput()!, '3');
    expect(found.hiddenNote()).toBeNull();
  });

  it('没有套打底图时没有“包括底图”', async () => {
    const found = setup();
    expect(found.text()).not.toContain(t.exportImages.backdrop);
    found.click(found.start());
    await settle();
    expect(found.requests[0]?.backdrop).toBe(false);
  });

  it('有套打底图时多一个“包括底图”，默认不勾；勾了才带上', async () => {
    const snapshot = onePage(288, 144, [shape('p0-1', { backdrop: true }), shape('p0-2')]);
    const found = setup({ snapshot, answer: () => Promise.resolve(null) });
    const box = found.choice(t.exportImages.backdrop);
    expect(box.type).toBe('checkbox');
    expect(box.checked).toBe(false);
    expect(found.text()).toContain(t.exportImages.backdropHint);
    found.click(found.start());
    await settle();
    found.click(box);
    found.click(found.start());
    await settle();
    expect(found.requests.map((request) => request.backdrop)).toEqual([false, true]);
  });
});

describe('导出为图片对话框：选中的对象', () => {
  const chosen: ExportScope = { kind: 'objects', page: 0, ids: ['p0-1', 'p0-2'] };

  it('没有范围那一栏，说选中了几个、背景透明还是白色、约多大', () => {
    const found = setup({ scope: chosen, hidden: ['p1-3'] });
    expect(found.text()).toContain(format(t.exportImages.selection, { n: 2 }));
    expect(found.text()).not.toContain(t.print.rangeCustom);
    expect(found.background()).toBe(t.exportImages.transparent);
    // 两个外框的并集是 x 10–240、y 10–100（pt），200 dpi，四边各多 1 像素
    expect(found.sizeLine()).toBe(format(t.exportImages.sizeSelection, { w: 642, h: 253 }));
    // 选中的里面不会有隐藏的，别处藏着的不用说
    expect(found.hiddenNote()).toBeNull();
    expect(found.text()).not.toContain(t.exportImages.backdrop);
    found.click(found.choice(t.exportImages.formats.jpeg));
    expect(found.background()).toBe(t.exportImages.white);
  });

  it('画的图形连伸出外框的描边一起算大小', () => {
    const line = shape('p0-1', { bbox: { x: 20, y: 50, width: 72, height: 0 }, outset: 9 });
    const found = setup({
      snapshot: onePage(288, 144, [line]),
      scope: { kind: 'objects', page: 0, ids: ['p0-1'] },
    });
    // 连描边是 x 11–101、y 41–59（pt），200 dpi 往外取到整像素是 251×51，四边各多 1 像素
    expect(found.sizeLine()).toBe(format(t.exportImages.sizeSelection, { w: 253, h: 53 }));
  });

  it('开始导出：只带选中的几个和它们那一页', async () => {
    const found = setup({ scope: chosen });
    found.click(found.start());
    await settle();
    expect(found.requests).toEqual([
      {
        pages: [0],
        only: ['p0-1', 'p0-2'],
        format: 'png',
        dpi: 200,
        quality: 90,
        backdrop: false,
      },
    ]);
    expect(found.closed()).toBe(1);
  });

  it('选中的里有套打底图时要画底图，不然导出来是空的', async () => {
    const snapshot = onePage(288, 144, [shape('p0-1', { backdrop: true }), shape('p0-2')]);
    const found = setup({ snapshot, scope: { kind: 'objects', page: 0, ids: ['p0-1'] } });
    found.click(found.start());
    await settle();
    expect(found.requests[0]?.backdrop).toBe(true);
  });

  it('选中的太大时说的是选中的内容', () => {
    const snapshot = onePage(2000, 2000, [
      shape('p0-1', { bbox: { x: 0, y: 0, width: 2000, height: 2000 } }),
    ]);
    const found = setup({
      snapshot,
      scope: { kind: 'objects', page: 0, ids: ['p0-1'] },
      initial: { format: 'png', dpi: 600, quality: 90 },
    });
    expect(found.alert()).toContain(t.exportImages.tooBigSelection);
    expect(found.start().disabled).toBe(true);
  });

  it('选中的对象已经不在了：不能导出', () => {
    const found = setup({ scope: { kind: 'objects', page: 0, ids: ['p0-9'] } });
    expect(found.sizeLine()).toBeNull();
    expect(found.start().disabled).toBe(true);
  });
});
