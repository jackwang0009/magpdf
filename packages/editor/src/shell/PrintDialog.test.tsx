// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type {
  PrintPreview,
  PrintSettings,
  PrinterCapabilities,
  PrinterInfo,
  PrinterPaper,
} from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { PrintDialog } from './PrintDialog';
import type { PrintHost } from './editorHost';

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

const A4: PrinterPaper = { id: 9, name: 'A4', width: mmToPt(210), height: mmToPt(297) };
const LETTER: PrinterPaper = { id: 1, name: 'Letter', width: mmToPt(215.9), height: mmToPt(279.4) };
const LABEL_PAPER: PrinterPaper = {
  id: 256,
  name: '100×150 mm',
  width: mmToPt(100),
  height: mmToPt(150),
};

const OFFICE: PrinterInfo = {
  name: 'Office',
  driver: 'Generic',
  isDefault: true,
  status: 'ready',
  toFile: false,
};
const LABELER: PrinterInfo = {
  name: 'Label',
  driver: 'ZDesigner',
  isDefault: false,
  status: 'offline',
  toFile: false,
};
const PDF: PrinterInfo = {
  name: 'Microsoft Print to PDF',
  driver: 'Microsoft',
  isDefault: false,
  status: 'ready',
  toFile: true,
};

const OFFICE_CAPS: PrinterCapabilities = {
  papers: [A4, LETTER],
  paperId: 9,
  dpi: [600, 600],
  duplex: true,
  color: true,
  collate: true,
  maxCopies: 999,
  label: false,
  devmode: 'T2ZmaWNl',
  remembered: { offsetMm: null, paper: null },
};
const LABEL_CAPS: PrinterCapabilities = {
  papers: [LABEL_PAPER],
  paperId: 256,
  dpi: [203, 203],
  duplex: false,
  color: false,
  collate: false,
  maxCopies: 999,
  label: true,
  devmode: 'TGFiZWw=',
  remembered: { offsetMm: null, paper: null },
};

function previewOf(patch: Partial<PrintPreview> = {}): PrintPreview {
  const [width, height] = [mmToPt(210), mmToPt(297)];
  return {
    png: 'AAAA',
    paper: [width, height],
    printable: [8, 8, width - 8, height - 8],
    placement: [8, 8, width - 8, height - 8],
    rotated: false,
    scale: 1,
    clipped: false,
    sizeMismatch: false,
    fitScale: 1,
    ...patch,
  };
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

interface Setup {
  readonly printers?: readonly PrinterInfo[] | Error;
  readonly caps?: Readonly<Record<string, PrinterCapabilities | Error>>;
  /** “属性…”的结果：新的驱动设置；null 是用户取消 */
  readonly properties?: string | null | Error;
  /** 驱动设置变了之后，这台打印机的能力改成什么（按新的 devmode） */
  readonly capsAfter?: Readonly<Record<string, Partial<PrinterCapabilities>>>;
  readonly start?: boolean | Error;
  /** 预览怎么回答；不给就是马上回一张 */
  readonly preview?: (settings: PrintSettings, page: number) => Promise<PrintPreview>;
  readonly pageCount?: number;
  readonly currentPage?: number;
  readonly selected?: readonly number[];
  readonly initialPrinter?: string | null;
}

function setup(options: Setup = {}) {
  const {
    printers = [OFFICE, LABELER, PDF],
    caps = { Office: OFFICE_CAPS, Label: LABEL_CAPS, [PDF.name]: OFFICE_CAPS },
    properties = null,
    capsAfter = {},
    start = true,
    pageCount = 5,
    currentPage = 2,
    selected = [],
    initialPrinter = null,
  } = options;
  const capabilityCalls: [string, string | null][] = [];
  const propertyCalls: [string, string | null][] = [];
  const previews: { documentId: string; page: number; settings: PrintSettings; width: number }[] =
    [];
  const starts: { documentId: string; pages: readonly number[]; settings: PrintSettings }[] = [];
  const used: string[] = [];
  let closed = 0;
  const print: PrintHost = {
    printers: () =>
      printers instanceof Error ? Promise.reject(printers) : Promise.resolve(printers),
    capabilities: (printer, devmode) => {
      capabilityCalls.push([printer, devmode ?? null]);
      const found = caps[printer];
      if (!found) return Promise.reject(new Error(`没有 ${printer}`));
      if (found instanceof Error) return Promise.reject(found);
      // 和主进程一样：带了驱动设置就原样回在 devmode 里
      const changed = devmode ? capsAfter[printer] : undefined;
      return Promise.resolve({ ...found, ...changed, devmode: devmode ?? found.devmode });
    },
    properties: (printer, devmode) => {
      propertyCalls.push([printer, devmode ?? null]);
      return properties instanceof Error ? Promise.reject(properties) : Promise.resolve(properties);
    },
    preview: (documentId, page, settings, width) => {
      previews.push({ documentId, page, settings, width });
      return options.preview ? options.preview(settings, page) : Promise.resolve(previewOf());
    },
    start: (documentId, pages, settings) => {
      starts.push({ documentId, pages, settings });
      return start instanceof Error ? Promise.reject(start) : Promise.resolve(start);
    },
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <PrintDialog
        print={print}
        documentId="engine-1"
        pageCount={pageCount}
        currentPage={currentPage}
        selectedPages={selected}
        pageSizes={Array.from({ length: pageCount }, () => ({
          width: mmToPt(210),
          height: mmToPt(297),
        }))}
        initialPrinter={initialPrinter}
        onPrinterUsed={(printer) => used.push(printer)}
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
  const labelled = (label: string) => {
    const found = [...view.querySelectorAll('label')].find((l) => l.textContent === label);
    if (!found) throw new Error(`没有 ${label}`);
    return document.getElementById(found.htmlFor)!;
  };
  const select = (label: string) => labelled(label) as HTMLSelectElement;
  const input = (label: string) => labelled(label) as HTMLInputElement;
  const choice = (text: string) => {
    const found = [...view.querySelectorAll('.mg-print-choice > label')].find(
      (l) => l.textContent === text,
    );
    if (!found) throw new Error(`没有 ${text}`);
    return found.querySelector('input')!;
  };
  const check = (text: string) => {
    const found = [...view.querySelectorAll('label')].find(
      (l) => l.textContent?.startsWith(text) && l.querySelector('input[type="checkbox"]'),
    );
    if (!found) throw new Error(`没有选项 ${text}`);
    return found.querySelector('input')!;
  };
  const rangeInput = () =>
    view.querySelector<HTMLInputElement>(`input[aria-label="${t.print.rangeInput}"]`)!;
  const offsets = () => [...view.querySelectorAll<HTMLInputElement>('.mg-print-offset input')];
  const turn = (label: string) =>
    view.querySelector<HTMLButtonElement>(`.mg-print-pager button[aria-label="${label}"]`)!;
  const options_ = (select_: HTMLSelectElement) => [...select_.options].map((o) => o.textContent);
  const text = () => view.textContent ?? '';
  const alert = () => view.querySelector('[role="alert"]')?.textContent ?? null;
  const sheetImage = () => view.querySelector('.mg-print-sheet img')?.getAttribute('src') ?? null;
  const sheetMessage = () => view.querySelector('.mg-print-sheet-message')?.textContent ?? null;
  const warning = () => view.querySelector('.mg-print-warning')?.textContent ?? null;
  return {
    view,
    button,
    select,
    input,
    choice,
    check,
    rangeInput,
    offsets,
    turn,
    options: options_,
    text,
    alert,
    sheetImage,
    sheetMessage,
    warning,
    capabilityCalls,
    propertyCalls,
    previews,
    starts,
    used,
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

/** 等应答和改设置后的停顿（250 ms）过去。 */
async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const OFFICE_SETTINGS: PrintSettings = {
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

describe('打印对话框：打印机和默认值', () => {
  it('默认打印机先选中，纸张是驱动设置里的，范围是全部、1 份、实际大小；预览第一页', async () => {
    const found = setup();
    expect(found.text()).toContain(t.print.loadingPrinters);
    await settle();
    expect(found.select(t.print.printer).value).toBe('Office');
    expect(found.select(t.print.paper).value).toBe('9');
    expect(found.options(found.select(t.print.paper))).toEqual([
      'A4（210×297 mm）',
      'Letter（215.9×279.4 mm）',
    ]);
    expect(found.choice(format(t.print.rangeAll, { n: 5 })).checked).toBe(true);
    expect(found.input(t.print.copies).value).toBe('1');
    expect(found.select(t.print.scale).value).toBe('actual');
    expect(found.select(t.print.duplex).value).toBe('none');
    expect(found.select(t.print.color).value).toBe('color');
    expect(found.select(t.print.annotations).value).toBe('docAndAnnots');
    expect(found.text()).toContain(t.print.printerStatus.ready);
    expect(found.text()).toContain(format(t.print.rangeCount, { n: 5 }));
    expect(found.capabilityCalls).toEqual([['Office', null]]);
    expect(found.previews).toEqual([
      { documentId: 'engine-1', page: 0, settings: OFFICE_SETTINGS, width: 340 },
    ]);
    expect(found.sheetImage()).toBe('data:image/png;base64,AAAA');
    expect(found.button(t.print.start).disabled).toBe(false);
    expect(found.text()).toContain(t.print.background);
  });

  it('上次用的打印机还在就先选它', async () => {
    const found = setup({ initialPrinter: 'Label' });
    await settle();
    expect(found.select(t.print.printer).value).toBe('Label');
    expect(found.capabilityCalls).toEqual([['Label', null]]);
    expect(found.text()).toContain(t.print.printerStatus.offline);
  });

  it('上次用的打印机已经没有了：回到默认打印机', async () => {
    const found = setup({ initialPrinter: '拆掉的打印机' });
    await settle();
    expect(found.select(t.print.printer).value).toBe('Office');
  });

  it('这台打印机记住过纸张和偏移：选记住的纸张，偏移填进高级里并展开', async () => {
    const found = setup({
      caps: {
        Office: { ...OFFICE_CAPS, remembered: { paper: 'Letter', offsetMm: [1.5, -2] } },
      },
    });
    await settle();
    expect(found.select(t.print.paper).value).toBe('1');
    expect(found.offsets().map((field) => field.value)).toEqual(['1.5', '-2']);
    expect(found.text()).toContain(format(t.print.advanced, { x: '1.5', y: '-2' }));
    expect(found.previews[0]?.settings).toMatchObject({ paperId: 1, offsetMm: [1.5, -2] });
  });

  it('没有记住过偏移时高级折叠着，标题里写当前偏移是 0', async () => {
    const found = setup();
    await settle();
    expect(found.offsets()).toEqual([]);
    expect(found.text()).toContain(format(t.print.advanced, { x: '0', y: '0' }));
  });

  it('驱动里的纸张是自定义尺寸：多一项“驱动设置里的纸张”，选着它', async () => {
    const found = setup({ caps: { Office: { ...OFFICE_CAPS, paperId: null } } });
    await settle();
    expect(found.select(t.print.paper).value).toBe('');
    expect(found.options(found.select(t.print.paper))[0]).toBe(t.print.paperDriver);
    expect(found.previews[0]?.settings.paperId).toBeNull();
  });

  it('页面面板里选了不止一页：范围默认是选中的页，预览选中的第一页', async () => {
    const found = setup({ selected: [1, 3] });
    await settle();
    expect(found.choice(format(t.print.rangeSelected, { n: 2 })).checked).toBe(true);
    expect(found.text()).toContain(format(t.print.rangeCount, { n: 2 }));
    expect(found.previews[0]?.page).toBe(1);
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.pages).toEqual([1, 3]);
  });

  it('只选了一页或没选：选中的页不能选，没选时不写页数', async () => {
    const one = setup({ selected: [3] });
    await settle();
    expect(one.choice(format(t.print.rangeSelected, { n: 1 })).disabled).toBe(true);
    expect(one.choice(format(t.print.rangeAll, { n: 5 })).checked).toBe(true);
    act(() => root?.unmount());
    root = null;

    const none = setup();
    await settle();
    expect(none.choice(t.print.rangeSelectedNone).disabled).toBe(true);
    expect(none.choice(format(t.print.rangeAll, { n: 5 })).checked).toBe(true);
  });

  it('打印到文件的打印机：提示点打印后先选存到哪里', async () => {
    const found = setup({ initialPrinter: PDF.name });
    await settle();
    expect(found.text()).toContain(t.print.toFile);
  });

  it('不支持双面、只有灰度、不能逐份的打印机：这几项灰着，写的是单面和灰度', async () => {
    const found = setup({ initialPrinter: 'Label' });
    await settle();
    expect(found.select(t.print.duplex).disabled).toBe(true);
    expect(found.select(t.print.duplex).value).toBe('none');
    expect(found.select(t.print.color).disabled).toBe(true);
    expect(found.select(t.print.color).value).toBe('gray');
    type(found.input(t.print.copies), '2');
    expect(found.check(t.print.collate).disabled).toBe(true);
  });
});

describe('打印对话框：换打印机和驱动设置', () => {
  it('换打印机：重新问这台的能力，纸张、标签模式跟着换，预览按新的设置重画', async () => {
    const found = setup();
    await settle();
    choose(found.select(t.print.printer), 'Label');
    // 先等设置回来、界面更新，再等预览的停顿
    await settle();
    await settle(300);
    expect(found.capabilityCalls).toEqual([
      ['Office', null],
      ['Label', null],
    ]);
    expect(found.options(found.select(t.print.paper))).toEqual(['100×150 mm（100×150 mm）']);
    expect(found.select(t.print.paper).value).toBe('256');
    expect(found.text()).toContain(format(t.print.labelMode, { dpi: '203' }));
    expect(found.check(format(t.print.labelMode, { dpi: '203' })).checked).toBe(true);
    const last = found.previews.at(-1)!;
    expect(last.settings).toMatchObject({
      printer: 'Label',
      devmode: 'TGFiZWw=',
      paperId: 256,
      label: true,
      color: 'gray',
    });
  });

  it('换打印机：范围、份数这些和打印机无关的填写留着', async () => {
    const found = setup();
    await settle();
    type(found.input(t.print.copies), '3');
    act(() => found.choice(format(t.print.rangeCurrent, { n: 3 })).click());
    choose(found.select(t.print.printer), 'Label');
    await settle(300);
    expect(found.input(t.print.copies).value).toBe('3');
    expect(found.choice(format(t.print.rangeCurrent, { n: 3 })).checked).toBe(true);
  });

  it('标签打印机：默认按标签模式，可以取消勾选；取消后打印不带标签模式', async () => {
    const found = setup({ initialPrinter: 'Label' });
    await settle();
    const label = found.check(format(t.print.labelMode, { dpi: '203' }));
    expect(label.checked).toBe(true);
    act(() => label.click());
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.settings).toMatchObject({ printer: 'Label', label: false });
  });

  it('不是标签打印机：标签模式放在高级里，默认不勾', async () => {
    const found = setup();
    await settle();
    expect(found.text()).not.toContain(format(t.print.labelMode, { dpi: '600' }));
    act(() => found.button(format(t.print.advanced, { x: '0', y: '0' })).click());
    expect(found.check(format(t.print.labelMode, { dpi: '600' })).checked).toBe(false);
  });

  it('属性…：把当前的驱动设置交给宿主，改完后之后的能力查询、预览、打印都带着新的', async () => {
    const found = setup({
      properties: 'bmV3',
      capsAfter: { Office: { paperId: 1, duplex: false } },
    });
    await settle();
    act(() => found.button(t.print.properties).click());
    await settle();
    expect(found.propertyCalls).toEqual([['Office', null]]);
    expect(found.capabilityCalls).toEqual([
      ['Office', null],
      ['Office', 'bmV3'],
    ]);
    // 驱动里换了纸张就跟着换；不再支持双面的选项收回去
    expect(found.select(t.print.paper).value).toBe('1');
    expect(found.select(t.print.duplex).disabled).toBe(true);
    await settle(300);
    expect(found.previews.at(-1)?.settings).toMatchObject({ devmode: 'bmV3', paperId: 1 });
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.settings).toMatchObject({ devmode: 'bmV3', paperId: 1 });
    expect(found.propertyCalls).toHaveLength(1);
  });

  it('属性…：再点一次时带着上次改出来的驱动设置', async () => {
    const found = setup({ properties: 'bmV3' });
    await settle();
    act(() => found.button(t.print.properties).click());
    await settle();
    act(() => found.button(t.print.properties).click());
    await settle();
    expect(found.propertyCalls).toEqual([
      ['Office', null],
      ['Office', 'bmV3'],
    ]);
  });

  it('属性…：用户取消了就什么也不重新问；用户在对话框里选的纸张留着', async () => {
    const found = setup({ properties: null });
    await settle();
    choose(found.select(t.print.paper), '1');
    act(() => found.button(t.print.properties).click());
    await settle();
    expect(found.capabilityCalls).toEqual([['Office', null]]);
    expect(found.select(t.print.paper).value).toBe('1');
    expect(found.alert()).toBeNull();
  });

  it('属性…：驱动里没换纸张时，用户在对话框里选的纸张留着', async () => {
    const found = setup({ properties: 'bmV3' });
    await settle();
    choose(found.select(t.print.paper), '1');
    act(() => found.button(t.print.properties).click());
    await settle();
    expect(found.select(t.print.paper).value).toBe('1');
  });

  it('属性…：宿主出错时显示原因', async () => {
    const found = setup({ properties: new Error('打印机驱动没有响应') });
    await settle();
    act(() => found.button(t.print.properties).click());
    await settle();
    expect(found.alert()).toBe('打印机驱动没有响应');
    expect(found.button(t.print.properties).disabled).toBe(false);
  });

  it('没有打印机：说明原因，不能打印', async () => {
    const found = setup({ printers: [] });
    await settle();
    expect(found.text()).toContain(t.print.noPrinters);
    expect(found.button(t.print.start).disabled).toBe(true);
    expect(found.capabilityCalls).toEqual([]);
    expect(found.previews).toEqual([]);
    // 原因在左边写了，预览这里不再重复
    expect(found.sheetMessage()).toBeNull();
  });

  it('读不出打印机列表、读不出这台的设置：各自显示原因，不能打印', async () => {
    const lost = setup({ printers: new Error('打印后台服务没有运行') });
    await settle();
    expect(lost.text()).toContain(
      format(t.print.printersFailed, { reason: '打印后台服务没有运行' }),
    );
    expect(lost.button(t.print.start).disabled).toBe(true);
    act(() => root?.unmount());
    root = null;

    const broken = setup({ caps: { Office: new Error('打印机没有响应') } });
    await settle();
    expect(broken.text()).toContain(format(t.print.settingsFailed, { reason: '打印机没有响应' }));
    expect(broken.button(t.print.start).disabled).toBe(true);
  });
});

describe('打印对话框：范围、份数、缩放的填写', () => {
  it('自定义页码：写对了写明共打几页，按写的先后打；写错了说明哪里不对，不能打印', async () => {
    const found = setup();
    await settle();
    act(() => found.choice(t.print.rangeCustom).click());
    expect(found.alert()).toBe(t.print.problems.rangeEmpty);
    expect(found.button(t.print.start).disabled).toBe(true);

    type(found.rangeInput(), '9');
    expect(found.alert()).toBe(format(t.print.problems.rangeOutside, { n: '9', total: 5 }));
    expect(found.button(t.print.start).disabled).toBe(true);

    type(found.rangeInput(), '5-3，1');
    expect(found.alert()).toBeNull();
    expect(found.text()).toContain(format(t.print.rangeCount, { n: 4 }));
    await settle(300);
    // 预览的是要打的第一页
    expect(found.previews.at(-1)?.page).toBe(4);
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.pages).toEqual([4, 3, 2, 0]);
  });

  it('在页码框里写字就切到页码，不用先点单选', async () => {
    const found = setup();
    await settle();
    type(found.rangeInput(), '2-3');
    expect(found.choice(t.print.rangeCustom).checked).toBe(true);
    expect(found.text()).toContain(format(t.print.rangeCount, { n: 2 }));
  });

  it('当前页：只打当前页', async () => {
    const found = setup();
    await settle();
    act(() => found.choice(format(t.print.rangeCurrent, { n: 3 })).click());
    await settle(300);
    expect(found.previews.at(-1)?.page).toBe(2);
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.pages).toEqual([2]);
  });

  it('份数：1–999，填错了说明原因不能打印；多于 1 份时写明份数，可以逐份', async () => {
    const found = setup();
    await settle();
    for (const bad of ['0', '1000', '']) {
      type(found.input(t.print.copies), bad);
      expect(found.alert()).toBe(t.print.problems.copies);
      expect(found.button(t.print.start).disabled).toBe(true);
    }
    expect(found.check(t.print.collate).disabled).toBe(true);
    type(found.input(t.print.copies), '2');
    expect(found.alert()).toBeNull();
    expect(found.text()).toContain(format(t.print.rangeCountCopies, { n: 5, copies: 2 }));
    expect(found.check(t.print.collate).disabled).toBe(false);
    act(() => found.check(t.print.collate).click());
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.settings).toMatchObject({ copies: 2, collate: true });
  });

  it('改份数不重画预览', async () => {
    const found = setup();
    await settle();
    type(found.input(t.print.copies), '4');
    await settle(300);
    expect(found.previews).toHaveLength(1);
  });

  it('自定义比例：选了才出现比例框，填错了说明原因、不画预览，填对了按新的比例画', async () => {
    const found = setup();
    await settle();
    expect(found.view.querySelector(`input[aria-label="${t.print.percent}"]`)).toBeNull();
    choose(found.select(t.print.scale), 'custom');
    const percent = found.view.querySelector<HTMLInputElement>(
      `input[aria-label="${t.print.percent}"]`,
    )!;
    expect(percent.value).toBe('100');
    type(percent, '0');
    expect(found.alert()).toBe(t.print.problems.percent);
    expect(found.button(t.print.start).disabled).toBe(true);
    expect(found.sheetMessage()).toBe(t.print.previewWaiting);
    type(percent, '80');
    expect(found.alert()).toBeNull();
    await settle(300);
    expect(found.previews.at(-1)?.settings.scale).toEqual({ mode: 'custom', percent: 80 });
    expect(found.sheetImage()).toBe('data:image/png;base64,AAAA');
  });

  it('打印偏移和作为图像打印在高级里；偏移填错了说明原因不能打印', async () => {
    const found = setup();
    await settle();
    act(() => found.button(format(t.print.advanced, { x: '0', y: '0' })).click());
    act(() => found.check(t.print.asImage).click());
    const [x, y] = found.offsets();
    type(x!, '2');
    type(y!, '-1.5');
    expect(found.text()).toContain(format(t.print.advanced, { x: '2', y: '-1.5' }));
    type(x!, '101');
    expect(found.alert()).toBe(t.print.problems.offset);
    expect(found.button(t.print.start).disabled).toBe(true);
    type(x!, '2');
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.settings).toMatchObject({ asImage: true, offsetMm: [2, -1.5] });
  });

  it('批注、双面、颜色选了什么就交给宿主什么', async () => {
    const found = setup();
    await settle();
    choose(found.select(t.print.annotations), 'docOnly');
    choose(found.select(t.print.duplex), 'short');
    choose(found.select(t.print.color), 'gray');
    choose(found.select(t.print.scale), 'fit');
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.settings).toEqual({
      ...OFFICE_SETTINGS,
      annotations: 'docOnly',
      duplex: 'short',
      color: 'gray',
      scale: { mode: 'fit' },
    });
  });
});

describe('打印对话框：预览', () => {
  it('在要打的页之间翻页，翻一页重画一次；两头的按钮灰着', async () => {
    const found = setup();
    await settle();
    expect(found.text()).toContain(format(t.print.pager, { i: 1, n: 5 }));
    expect(found.turn(t.print.previous).disabled).toBe(true);
    act(() => found.turn(t.print.next).click());
    await settle(300);
    expect(found.text()).toContain(format(t.print.pager, { i: 2, n: 5 }));
    expect(found.previews.map((call) => call.page)).toEqual([0, 1]);
    for (let i = 0; i < 5; i++) act(() => found.turn(t.print.next).click());
    expect(found.turn(t.print.next).disabled).toBe(true);
    await settle(300);
    expect(found.previews.at(-1)?.page).toBe(4);
    act(() => found.turn(t.print.previous).click());
    await settle(300);
    expect(found.previews.at(-1)?.page).toBe(3);
  });

  it('设置连着改几次，停一会儿只按最后的设置问一次', async () => {
    const found = setup();
    await settle();
    choose(found.select(t.print.scale), 'custom');
    const percent = found.view.querySelector<HTMLInputElement>(
      `input[aria-label="${t.print.percent}"]`,
    )!;
    type(percent, '81');
    type(percent, '82');
    type(percent, '83');
    expect(found.previews).toHaveLength(1);
    await settle(300);
    expect(found.previews).toHaveLength(2);
    expect(found.previews[1]?.settings.scale).toEqual({ mode: 'custom', percent: 83 });
  });

  it('旧的应答晚到，不能盖掉新的', async () => {
    const pending: ReturnType<typeof deferred<PrintPreview>>[] = [];
    const found = setup({
      preview: () => {
        const next = deferred<PrintPreview>();
        pending.push(next);
        return next.promise;
      },
    });
    await settle();
    expect(pending).toHaveLength(1);
    expect(found.sheetMessage()).toBe(t.print.previewLoading);
    choose(found.select(t.print.scale), 'fit');
    await settle(300);
    expect(pending).toHaveLength(2);
    pending[1]!.resolve(previewOf({ png: 'BBBB' }));
    await settle();
    expect(found.sheetImage()).toBe('data:image/png;base64,BBBB');
    pending[0]!.resolve(previewOf({ png: 'AAAA' }));
    await settle();
    expect(found.sheetImage()).toBe('data:image/png;base64,BBBB');
    expect(found.sheetMessage()).toBeNull();
  });

  it('新的预览还在路上时，旧的留着压暗显示，不闪成空白', async () => {
    const pending: ReturnType<typeof deferred<PrintPreview>>[] = [];
    const found = setup({
      preview: () => {
        const next = deferred<PrintPreview>();
        pending.push(next);
        return next.promise;
      },
    });
    await settle();
    pending[0]!.resolve(previewOf({ png: 'AAAA' }));
    await settle();
    choose(found.select(t.print.scale), 'shrink');
    await settle(300);
    expect(found.sheetImage()).toBe('data:image/png;base64,AAAA');
    expect(found.view.querySelector('.mg-print-stale')).not.toBeNull();
    expect(found.sheetMessage()).toBe(t.print.previewLoading);
  });

  it('预览出错时显示原因，换了设置再试；不拦着打印', async () => {
    let fail = true;
    const found = setup({
      preview: () =>
        fail ? Promise.reject(new Error('这一页画不出来')) : Promise.resolve(previewOf()),
    });
    await settle();
    expect(found.sheetMessage()).toBe(format(t.print.previewFailed, { reason: '这一页画不出来' }));
    expect(found.sheetImage()).toBeNull();
    expect(found.button(t.print.start).disabled).toBe(false);
    fail = false;
    choose(found.select(t.print.scale), 'fit');
    await settle(300);
    expect(found.sheetMessage()).toBeNull();
    expect(found.sheetImage()).toBe('data:image/png;base64,AAAA');
  });

  it('页面超出可打印区域：红色斜线标出来，提示条写需要缩小到多少，按钮改成缩小过大的页面', async () => {
    const [width, height] = [mmToPt(210), mmToPt(297)];
    const found = setup({
      preview: (settings) =>
        Promise.resolve(
          settings.scale.mode === 'shrink'
            ? previewOf({ scale: 0.9, fitScale: 0.9 })
            : previewOf({
                clipped: true,
                fitScale: 0.9,
                placement: [0, 0, width, height],
              }),
        ),
    });
    await settle();
    expect(found.view.querySelector('.mg-print-clipped')?.getAttribute('d')).toBeTruthy();
    expect(found.view.querySelector('.mg-print-printable')).not.toBeNull();
    expect(found.text()).toContain(t.print.clippedNote);
    expect(found.warning()).toContain(format(t.print.needShrink, { percent: 90 }));

    act(() => found.button(t.print.useShrink).click());
    expect(found.select(t.print.scale).value).toBe('shrink');
    await settle(300);
    expect(found.previews.at(-1)?.settings.scale).toEqual({ mode: 'shrink' });
    expect(found.view.querySelector('.mg-print-clipped')).toBeNull();
    expect(found.warning()).toBeNull();
    expect(found.options(found.select(t.print.scale))).toContain(
      format(t.print.scaleApplied, { name: t.print.scaleModes.shrink, percent: 90 }),
    );
    // 没有选中的那一项后面不写比例
    expect(found.options(found.select(t.print.scale))).toContain(t.print.scaleModes.fit);
  });

  it('缩放已经是适合纸张时，被裁掉也不再提示缩小', async () => {
    const found = setup({
      // 页面铺满整张纸，四边伸进了打不到的地方
      preview: () =>
        Promise.resolve(
          previewOf({
            clipped: true,
            fitScale: 0.9,
            scale: 0.9,
            placement: [0, 0, mmToPt(210), mmToPt(297)],
          }),
        ),
    });
    await settle();
    choose(found.select(t.print.scale), 'fit');
    await settle(300);
    expect(found.warning()).toBeNull();
    expect(found.view.querySelector('.mg-print-clipped')).not.toBeNull();
  });

  it('页面和纸张不一样大：提示条写两边的尺寸（mm）', async () => {
    const found = setup({
      preview: () =>
        Promise.resolve(previewOf({ sizeMismatch: true, paper: [mmToPt(215.9), mmToPt(279.4)] })),
    });
    await settle();
    expect(found.warning()).toContain(
      format(t.print.sizeMismatch, { pw: '210', ph: '297', w: '215.9', h: '279.4' }),
    );
    // 没有被裁掉，不用建议缩小
    expect(found.view.querySelector('.mg-print-warning button')).toBeNull();
  });

  it('没有超出、尺寸一致：没有提示条', async () => {
    const found = setup();
    await settle();
    expect(found.warning()).toBeNull();
    expect(found.view.querySelector('.mg-print-clipped')).toBeNull();
  });
});

describe('打印对话框：开始打印', () => {
  it('点打印：页序号和设置交给宿主，关掉对话框，记下用的打印机', async () => {
    const found = setup();
    await settle();
    act(() => found.button(t.print.start).click());
    expect(found.button(t.print.start).disabled).toBe(true);
    await settle();
    expect(found.starts).toEqual([
      { documentId: 'engine-1', pages: [0, 1, 2, 3, 4], settings: OFFICE_SETTINGS },
    ]);
    expect(found.closed()).toBe(1);
    expect(found.used).toEqual(['Office']);
  });

  it('打印到文件时用户取消了选存到哪里：对话框还开着，可以再点', async () => {
    const found = setup({ initialPrinter: PDF.name, start: false });
    await settle();
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts).toHaveLength(1);
    expect(found.closed()).toBe(0);
    expect(found.used).toEqual([]);
    expect(found.alert()).toBeNull();
    expect(found.button(t.print.start).disabled).toBe(false);
  });

  it('宿主拒绝时显示原因，对话框还开着，可以再点', async () => {
    const found = setup({ start: new Error('这台打印机脱机') });
    await settle();
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.alert()).toBe('这台打印机脱机');
    expect(found.closed()).toBe(0);
    expect(found.button(t.print.start).disabled).toBe(false);
  });

  it('这台打印机的设置还没问到时不能打印', async () => {
    const found = setup();
    // 打印机的设置还没回来
    expect(found.button(t.print.start).disabled).toBe(true);
    await settle();
    expect(found.button(t.print.start).disabled).toBe(false);
  });

  it('取消：关掉对话框，不打印；按 Esc 也一样', async () => {
    const found = setup();
    await settle();
    act(() => found.button(t.print.cancel).click());
    expect(found.closed()).toBe(1);
    const dialog = found.view.querySelector('dialog')!;
    act(() => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(found.closed()).toBe(2);
    expect(found.starts).toEqual([]);
  });

  it('开着时再按 Ctrl+P：不让浏览器打印网页，也不传给外面的快捷键', async () => {
    const found = setup();
    await settle();
    const seen: KeyboardEvent[] = [];
    const listener = (event: KeyboardEvent) => seen.push(event);
    window.addEventListener('keydown', listener);
    try {
      const event = new KeyboardEvent('keydown', {
        key: 'p',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        found.input(t.print.copies).dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(seen).toEqual([]);
    } finally {
      window.removeEventListener('keydown', listener);
    }
  });
});
