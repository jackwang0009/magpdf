// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type {
  CheckedBarcode,
  PlacedPage,
  PrintCheck,
  PrintPreview,
  PrintSettings,
  PrinterCapabilities,
  PrinterInfo,
  PrinterPaper,
} from '@magpdf/protocol';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { BARCODE_CHECK_DELAY_MS, PrintDialog } from './PrintDialog';
import type {
  CalibrationOptions,
  CalibrationRun,
  CheckSlot,
  PreviewSheet,
  PrintHost,
} from './editorHost';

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

/** 假的多页版面：这一张上的页照 2 × 2 排在 A4 上，够画面和斜线用（位置由引擎算，界面不算）。 */
function placedPages(count: number, patch: Partial<PlacedPage> = {}): PlacedPage[] {
  const [width, height] = [mmToPt(210), mmToPt(297)];
  return Array.from({ length: count }, (_, index) => {
    const x = (index % 2) * (width / 2);
    const y = Math.floor(index / 2) * (height / 2);
    return {
      placement: [x + 10, y + 10, x + width / 2 - 10, y + height / 2 - 10],
      rotated: false,
      scale: 0.49,
      clipped: false,
      ...patch,
    };
  });
}

/** 这一张上几页的预览（每张纸打多页时）。 */
function sheetOf(sheet: PreviewSheet, patch: Partial<PrintPreview> = {}): PrintPreview {
  const pages = placedPages(sheet.pages.length);
  return previewOf({
    placement: pages[0]!.placement,
    scale: 0.49,
    fitScale: 0.49,
    pages,
    ...patch,
  });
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
  readonly start?: boolean | Error | Promise<boolean>;
  /** 条码检查怎么回答；不给就是宿主没有条码检查 */
  readonly check?: (
    page: number,
    settings: PrintSettings | null,
    slot?: CheckSlot,
  ) => Promise<PrintCheck>;
  /** 预览怎么回答；不给就是马上回一张 */
  readonly preview?: (
    settings: PrintSettings,
    page: number,
    sheet?: PreviewSheet,
  ) => Promise<PrintPreview>;
  readonly pageCount?: number;
  readonly currentPage?: number;
  readonly selected?: readonly number[];
  readonly initialPrinter?: string | null;
  /** 放不下的格子（套打） */
  readonly overflowing?: readonly string[];
  /** 套打文档 */
  readonly overlay?: boolean;
  /** 作者只许低质量打印 */
  readonly lowQuality?: boolean;
  /** 文件里有能填的表单域 */
  readonly formFields?: boolean;
  /** 每一页藏着几个对象 */
  readonly hiddenPerPage?: readonly number[];
  /** 数每一页上设为不打印的对象 */
  readonly countNoPrint?: (page: number) => Promise<number>;
  /** 给了宿主才能打校准页、记偏移；两个各怎么回答 */
  readonly calibration?: {
    readonly calibrate?: () => Promise<CalibrationRun | null>;
    readonly remember?: () => Promise<void>;
  };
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
  const previews: {
    documentId: string;
    page: number;
    settings: PrintSettings;
    width: number;
    sheet?: PreviewSheet | undefined;
  }[] = [];
  const starts: { documentId: string; pages: readonly number[]; settings: PrintSettings }[] = [];
  const checks: {
    documentId: string;
    page: number;
    settings: PrintSettings | null;
    slot?: CheckSlot | undefined;
  }[] = [];
  const used: string[] = [];
  const calibrations: { settings: PrintSettings; options: CalibrationOptions }[] = [];
  const offsetsRemembered: [string, [number, number]][] = [];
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
    preview: (documentId, page, settings, width, sheet) => {
      previews.push({ documentId, page, settings, width, sheet });
      if (options.preview) return options.preview(settings, page, sheet);
      return Promise.resolve(sheet ? sheetOf(sheet) : previewOf());
    },
    start: (documentId, pages, settings) => {
      starts.push({ documentId, pages, settings });
      return start instanceof Error ? Promise.reject(start) : Promise.resolve(start);
    },
    ...(options.check
      ? {
          check: (
            documentId: string,
            page: number,
            settings: PrintSettings | null,
            slot?: CheckSlot,
          ) => {
            checks.push({ documentId, page, settings, slot });
            return options.check!(page, settings, slot);
          },
        }
      : {}),
    ...(options.calibration
      ? {
          calibrate: (settings: PrintSettings, calibration: CalibrationOptions) => {
            calibrations.push({ settings, options: calibration });
            return options.calibration!.calibrate?.() ?? Promise.resolve(null);
          },
          rememberOffset: (printer: string, offsetMm: [number, number]) => {
            offsetsRemembered.push([printer, offsetMm]);
            return options.calibration!.remember?.() ?? Promise.resolve();
          },
        }
      : {}),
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
        {...(options.overflowing ? { overflowing: options.overflowing } : {})}
        {...(options.overlay === undefined ? {} : { overlay: options.overlay })}
        {...(options.hiddenPerPage ? { hiddenPerPage: options.hiddenPerPage } : {})}
        {...(options.countNoPrint ? { countNoPrint: options.countNoPrint } : {})}
        {...(options.lowQuality === undefined ? {} : { lowQuality: options.lowQuality })}
        {...(options.formFields === undefined ? {} : { formFields: options.formFields })}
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
  const hiddenNote = () => view.querySelector('.mg-print-hidden')?.textContent ?? null;
  /** 预览下面“不会打印的”几行 */
  const unprintedNotes = () =>
    [...view.querySelectorAll('.mg-print-hidden')].map((note) => note.textContent);
  const checkBlock = () => view.querySelector('.mg-print-check');
  const checkHeadline = () => view.querySelector('.mg-print-check-headline')?.textContent ?? null;
  const issueRows = () => [
    ...view.querySelectorAll<HTMLButtonElement>('.mg-print-check .mg-barcode-issue'),
  ];
  const marks = () => [...view.querySelectorAll<SVGRectElement>('.mg-print-barcode-mark')];
  const confirmBar = () => view.querySelector('.mg-print-confirm');
  const pagerText = () => view.querySelector('.mg-print-pager span')?.textContent ?? null;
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
    hiddenNote,
    unprintedNotes,
    checkBlock,
    checkHeadline,
    issueRows,
    marks,
    confirmBar,
    pagerText,
    capabilityCalls,
    propertyCalls,
    previews,
    starts,
    checks,
    used,
    calibrations,
    offsetsRemembered,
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

/**
 * 等到 `ready()` 成立。预览是设置变了停一会儿才画的；换打印机还要先问到它的纸张，机器忙的时候固定等 300 ms
 * 不一定够（CI 上出过一次还没画就去比的）。
 */
async function until(ready: () => boolean, what: string) {
  for (let round = 0; round < 150 && !ready(); round++) await settle(20);
  if (!ready()) throw new Error(`没等到：${what}`);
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
    expect(found.select(t.print.content).value).toBe('docAndAnnots');
    expect(found.text()).toContain(t.print.printerStatus.ready);
    // 状态词（“就绪”）有固定的类名，样式上不折行
    expect(found.view.querySelector('.mg-print-status.mg-print-status-ready')?.textContent).toBe(
      t.print.printerStatus.ready,
    );
    expect(found.text()).toContain(format(t.print.rangeCount, { n: 5 }));
    expect(found.capabilityCalls).toEqual([['Office', null]]);
    expect(found.previews).toEqual([
      { documentId: 'engine-1', page: 0, settings: OFFICE_SETTINGS, width: 340 },
    ]);
    expect(found.sheetImage()).toBe('data:image/png;base64,AAAA');
    expect(found.button(t.print.start).disabled).toBe(false);
    expect(found.text()).toContain(t.print.background);
  });

  it('“内容”三项；没有表单域时“仅表单域内容”灰着并写原因', async () => {
    const found = setup();
    await settle();
    const content = found.select(t.print.content);
    expect([...content.options].map((option) => option.textContent)).toEqual([
      '文档和批注',
      '仅文档',
      '仅表单域内容',
    ]);
    const formsOnly = content.options[2]!;
    expect(formsOnly.disabled).toBe(true);
    expect(formsOnly.title).toBe(t.print.noFormFields);
    expect(content.options[0]!.title).toBe('');
  });

  it('有表单域时可以只打表单域内容：预览和打印都照这个设置', async () => {
    const found = setup({ formFields: true });
    await settle();
    const content = found.select(t.print.content);
    expect(content.options[2]!.disabled).toBe(false);
    choose(content, 'formsOnly');
    await settle(300);
    expect(found.previews.at(-1)!.settings.annotations).toBe('formsOnly');
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts.at(-1)!.settings.annotations).toBe('formsOnly');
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
    expect(none.choice(t.print.rangeSelectedNone).title).toBe(t.print.selectedNeedsTwo);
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
    expect([found.select(t.print.duplex).title, found.select(t.print.color).title]).toEqual([
      t.print.noDuplex,
      t.print.noColor,
    ]);
    type(found.input(t.print.copies), '2');
    expect(found.check(t.print.collate).disabled).toBe(true);
    expect(found.check(t.print.collate).title).toBe(t.print.noCollate);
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

describe('打印对话框：套打放不下的格子', () => {
  it('顶上提醒一句，名字最多列 3 个，不拦着打印；没有放不下的不提醒', async () => {
    const found = setup({ overflowing: ['货物品名', '托运人', '收货人', '唛头'] });
    await settle();
    expect(found.view.querySelector('.mg-print-overflow')!.textContent).toBe(
      '有 4 个格子的内容放不下：货物品名、托运人、收货人等。',
    );
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts).toHaveLength(1);
  });

  it('只有一两个时全列出来', async () => {
    const found = setup({ overflowing: ['货物品名'] });
    await settle();
    expect(found.view.querySelector('.mg-print-overflow')!.textContent).toBe(
      '有 1 个格子的内容放不下：货物品名。',
    );
    act(() => root?.unmount());
    container?.remove();
    const none = setup();
    await settle();
    expect(none.view.querySelector('.mg-print-overflow')).toBeNull();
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

  it('只许低质量打印：写明一句，不按标签模式，“作为图像打印”勾着、不能取消', async () => {
    const found = setup({ initialPrinter: 'Label', lowQuality: true });
    await settle();
    expect(found.view.querySelector('.mg-print-restricted')?.textContent).toBe(
      t.permission.lowPrintNote,
    );
    expect(found.text()).not.toContain(format(t.print.labelMode, { dpi: '203' }));
    act(() => found.button(format(t.print.advanced, { x: '0', y: '0' })).click());
    const image = found.check(t.print.asImage);
    expect([image.checked, image.disabled]).toEqual([true, true]);
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]?.settings).toMatchObject({ asImage: true });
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
    choose(found.select(t.print.content), 'docOnly');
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

describe('打印对话框：隐藏的对象', () => {
  const note = (n: number) => format(t.print.hiddenObjects, { n });

  it('要打的页上有隐藏的对象时写明有几个不会打印，数的是所选范围里的页', async () => {
    // 第 1 页藏 2 个、第 3 页藏 1 个，当前页是第 3 页
    const found = setup({ hiddenPerPage: [2, 0, 1, 0, 0] });
    await settle();
    expect(found.hiddenNote()).toBe(note(3));
    act(() => found.choice(format(t.print.rangeCurrent, { n: 3 })).click());
    expect(found.hiddenNote()).toBe(note(1));
    // 同一页写两次只算一次
    type(found.rangeInput(), '1,1');
    expect(found.hiddenNote()).toBe(note(2));
    type(found.rangeInput(), '2,4-5');
    expect(found.hiddenNote()).toBeNull();
    // 页码填错了没法打印，也就不说
    type(found.rangeInput(), '9');
    expect(found.hiddenNote()).toBeNull();
  });

  it('没有隐藏的对象时不写这一行', async () => {
    const none = setup();
    await settle();
    expect(none.hiddenNote()).toBeNull();
  });
});

describe('打印对话框：设为不打印的对象', () => {
  const note = (n: number) => format(t.print.noPrintObjects, { n });

  it('数所选范围里的页，一页问一次；和隐藏的那一行各一行', async () => {
    const perPage = [2, 0, 1, 0, 0];
    const countNoPrint = vi.fn((page: number) => Promise.resolve(perPage[page]!));
    const found = setup({ countNoPrint, hiddenPerPage: [0, 1, 0, 0, 0] });
    await settle();
    expect(found.unprintedNotes()).toEqual([format(t.print.hiddenObjects, { n: 1 }), note(3)]);
    act(() => found.choice(format(t.print.rangeCurrent, { n: 3 })).click());
    await settle();
    expect(found.unprintedNotes()).toEqual([note(1)]);
    type(found.rangeInput(), '2,4-5');
    await settle();
    expect(found.unprintedNotes()).toEqual([format(t.print.hiddenObjects, { n: 1 })]);
    expect(countNoPrint.mock.calls.map(([page]) => page)).toEqual([0, 1, 2, 3, 4]);
  });

  it('没有设为不打印的对象时不写这一行；数不出来的页不算', async () => {
    const found = setup({ countNoPrint: () => Promise.reject(new Error('引擎重启')) });
    await settle();
    expect(found.unprintedNotes()).toEqual([]);
  });
});

describe('打印对话框：预览', () => {
  it('在要打的页之间翻页，翻一页重画一次；两头的按钮灰着，停上去说已经到头', async () => {
    const found = setup();
    await settle();
    expect(found.text()).toContain(format(t.print.pager, { i: 1, n: 5 }));
    expect(found.turn(t.print.previous).disabled).toBe(true);
    expect(found.turn(t.print.previous).title).toBe(t.print.atFirst);
    expect(found.turn(t.print.next).title).toBe(t.print.next);
    act(() => found.turn(t.print.next).click());
    await settle(300);
    expect(found.text()).toContain(format(t.print.pager, { i: 2, n: 5 }));
    expect(found.previews.map((call) => call.page)).toEqual([0, 1]);
    for (let i = 0; i < 5; i++) act(() => found.turn(t.print.next).click());
    expect(found.turn(t.print.next).disabled).toBe(true);
    expect(found.turn(t.print.next).title).toBe(t.print.atLast);
    expect(found.turn(t.print.previous).title).toBe(t.print.previous);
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

function barcodeOf(patch: Partial<CheckedBarcode> = {}): CheckedBarcode {
  return {
    symbology: 'code128',
    text: 'ABC123',
    rect: [100, 200, 300, 260],
    moduleMm: 0.33,
    problems: [],
    ...patch,
  };
}

/** 扫不出的条码。 */
function unreadable(patch: Partial<CheckedBarcode> = {}): CheckedBarcode {
  return barcodeOf({ problems: [{ kind: 'unreadable' }], ...patch });
}

function resultOf(...barcodes: CheckedBarcode[]): PrintCheck {
  const paper: [number, number] = [mmToPt(210), mmToPt(297)];
  return { barcodes, paper, placement: [0, 0, paper[0], paper[1]] };
}

/** 条码检查一页一页地等着，由测试放行。 */
function gate() {
  const waiting = new Map<number, ReturnType<typeof deferred<PrintCheck>>>();
  return {
    check: (page: number): Promise<PrintCheck> => {
      const entry = deferred<PrintCheck>();
      waiting.set(page, entry);
      return entry.promise;
    },
    async answer(page: number, value: PrintCheck | Error): Promise<void> {
      const entry = waiting.get(page);
      if (!entry) throw new Error(`第 ${page} 页还没有问过`);
      await act(async () => {
        if (value instanceof Error) entry.reject(value);
        else entry.resolve(value);
        await vi.advanceTimersByTimeAsync(0);
      });
    },
  };
}

describe('打印对话框：条码检查', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 时间往前走 ms 毫秒：先让已经回来的应答画出来、effect 跑完（新的定时器是在 effect 里设的），再走。 */
  async function advance(ms: number) {
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
  }

  /** 打开对话框，等打印机的设置回来、停顿过去，检查开始。 */
  async function opened(options: Setup) {
    const found = setup(options);
    await advance(BARCODE_CHECK_DELAY_MS);
    return found;
  }

  it('能力问到了、设置和范围都填对了之后，停 400 ms 才开始查；范围里的每一页一页页地查', async () => {
    expect(BARCODE_CHECK_DELAY_MS).toBe(400);
    const found = setup({ check: () => Promise.resolve(resultOf()) });
    await advance(BARCODE_CHECK_DELAY_MS - 50);
    expect(found.checks).toEqual([]);
    expect(found.checkHeadline()).toBe('正在检查条码 0/5…');
    await advance(50);
    expect(found.checks.map((call) => call.page)).toEqual([0, 1, 2, 3, 4]);
    expect(found.checks.every((call) => call.documentId === 'engine-1')).toBe(true);
    // 交给宿主的是和预览同一份设置（份数按 1 份）
    expect(found.checks.every((call) => call.settings?.printer === 'Office')).toBe(true);
    expect(found.checks[0]!.settings).toEqual(OFFICE_SETTINGS);
  });

  it('一次只问一页：上一页回来了再问下一页；在查时写进度', async () => {
    const pages = gate();
    const found = await opened({ check: pages.check });
    expect(found.checks.map((call) => call.page)).toEqual([0]);
    expect(found.checkHeadline()).toBe('正在检查条码 0/5…');
    await pages.answer(0, resultOf());
    expect(found.checks.map((call) => call.page)).toEqual([0, 1]);
    expect(found.checkHeadline()).toBe('正在检查条码 1/5…');
    await pages.answer(1, resultOf());
    await pages.answer(2, resultOf());
    expect(found.checks.map((call) => call.page)).toEqual([0, 1, 2, 3]);
    expect(found.checkHeadline()).toBe('正在检查条码 3/5…');
  });

  it('查完一个条码也没有：写“没有找到条码。”，没有清单', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf()) });
    expect(found.checkHeadline()).toBe('没有找到条码。');
    expect(found.issueRows()).toEqual([]);
    expect(found.checkBlock()?.getAttribute('aria-busy')).toBe('false');
  });

  it('查完都没问题：写“条码检查通过，共 5 个条码。”，没有清单', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf(barcodeOf())) });
    expect(found.checkHeadline()).toBe('条码检查通过，共 5 个条码。');
    expect(found.issueRows()).toEqual([]);
  });

  it('有问题：写“有 2 个条码可能扫不出：”，清单里一个条码一行（页码、码制、内容、原因）', async () => {
    const found = await opened({
      check: (page) =>
        Promise.resolve(
          page === 1 || page === 3
            ? resultOf(barcodeOf({ text: 'OK' }), unreadable({ text: `P${page + 1}` }))
            : resultOf(),
        ),
    });
    expect(found.checkHeadline()).toBe('有 2 个条码可能扫不出：');
    // 每行分两层：上一层页码、码制、内容，下一层原因；按钮的名字是合起来的一句
    const rows = found.issueRows();
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual([
      '第 2 页\u3000Code 128\u3000“P2”\u3000打印后可能扫不出',
      '第 4 页\u3000Code 128\u3000“P4”\u3000打印后可能扫不出',
    ]);
    expect(
      rows.map((row) =>
        [...row.querySelector('.mg-barcode-issue-head')!.children].map((c) => c.textContent),
      ),
    ).toEqual([
      ['第 2 页', 'Code 128', '“P2”'],
      ['第 4 页', 'Code 128', '“P4”'],
    ]);
    expect(rows.map((row) => row.querySelector('.mg-barcode-issue-reason')?.textContent)).toEqual([
      '打印后可能扫不出',
      '打印后可能扫不出',
    ]);
  });

  it('查的过程中发现了问题就先列出来，不用等查完；这时上面一行还是进度', async () => {
    const pages = gate();
    const found = await opened({ check: pages.check });
    await pages.answer(0, resultOf(unreadable({ text: '第一个' })));
    expect(found.checkHeadline()).toBe('正在检查条码 1/5…');
    expect(found.issueRows()).toHaveLength(1);
    expect(found.issueRows()[0]!.textContent).toContain('“第一个”');
  });

  it('有的页没检查成：清单里列出来，算作有问题', async () => {
    const found = await opened({
      check: (page) =>
        page === 2 ? Promise.reject(new Error('引擎正忙')) : Promise.resolve(resultOf(barcodeOf())),
    });
    expect(found.checkHeadline()).toBe('有 1 页没有检查成：');
    const [row] = found.issueRows();
    expect(found.issueRows()).toHaveLength(1);
    expect(row!.getAttribute('aria-label')).toBe('第 3 页没有检查成：引擎正忙');
    expect(row!.querySelector('.mg-barcode-issue-head')?.textContent).toBe('第 3 页没有检查成');
    expect(row!.querySelector('.mg-barcode-issue-reason')?.textContent).toBe('引擎正忙');
  });

  it('范围里重复的页只查一次', async () => {
    const found = setup({ check: () => Promise.resolve(resultOf(barcodeOf())) });
    await advance(0);
    type(found.rangeInput(), '2, 2, 1');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks.map((call) => call.page)).toEqual([1, 0]);
    expect(found.checkHeadline()).toBe('条码检查通过，共 2 个条码。');
  });

  it('还没换内容的模板页：清单里一行说哪些列名没换；点一下预览翻到这一页，不另外画框', async () => {
    const found = await opened({
      check: (page) =>
        Promise.resolve(
          page === 2
            ? { ...resultOf(barcodeOf()), placeholders: ['箱号', 'PO号'] }
            : resultOf(barcodeOf()),
        ),
    });
    expect(found.checkHeadline()).toBe('有 1 页是还没换内容的模板：');
    const [row] = found.issueRows();
    expect(found.issueRows()).toHaveLength(1);
    expect(row!.querySelector('.mg-barcode-issue-head')?.textContent).toBe(
      '第 3 页是还没换内容的模板',
    );
    expect(row!.querySelector('.mg-barcode-issue-reason')?.textContent).toBe(
      '{箱号}、{PO号} 还没换成表格里的内容，写了列名的条码画的是示例。要打印成品，先用“文件 > 批量生成…”',
    );
    act(() => row!.click());
    expect(row!.getAttribute('aria-current')).toBe('true');
    await advance(300);
    expect(found.previews.at(-1)!.page).toBe(2);
    expect(found.marks()).toEqual([]);
  });

  it('宿主没有条码检查：没有这一块，打印照旧直接打', async () => {
    const found = setup();
    await advance(BARCODE_CHECK_DELAY_MS + 100);
    expect(found.checkBlock()).toBeNull();
    act(() => found.button(t.print.start).click());
    await advance(0);
    expect(found.confirmBar()).toBeNull();
    expect(found.starts).toHaveLength(1);
    expect(found.closed()).toBe(1);
  });

  it('点清单里的一行：预览翻到这一页，把页上有问题的条码都框出来，点中的加重', async () => {
    const rect: [number, number, number, number] = [100, 200, 300, 260];
    const found = await opened({
      check: (page) =>
        Promise.resolve(
          page === 3
            ? resultOf(
                unreadable({ text: 'X', rect }),
                unreadable({ text: 'Y', rect: [100, 400, 300, 460] }),
                barcodeOf({ text: 'Z', rect: [100, 600, 200, 650] }),
              )
            : resultOf(unreadable({ text: `其他${page}` })),
        ),
    });
    // 预览现在是第 1 页，第 1 页上有一个有问题的条码
    expect(found.pagerText()).toBe(format(t.print.pager, { i: 1, n: 5 }));
    expect(found.marks()).toHaveLength(1);
    expect(found.marks()[0]!.classList.contains('is-selected')).toBe(false);

    const row = found.issueRows().find((entry) => entry.textContent?.includes('“Y”'))!;
    act(() => row.click());
    expect(row.classList.contains('is-selected')).toBe(true);
    await advance(300);
    expect(found.pagerText()).toBe(format(t.print.pager, { i: 4, n: 5 }));
    expect(found.previews.at(-1)!.page).toBe(3);
    // 这一页上有问题的两个都有框（没问题的 Z 没有），点中的 Y 加重
    expect(found.marks()).toHaveLength(2);
    expect(found.marks().map((mark) => mark.classList.contains('is-selected'))).toEqual([
      false,
      true,
    ]);
    // 框是条码的矩形（纸张坐标）向外放宽一点
    const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((name) =>
      Number(found.marks()[1]!.getAttribute(name)),
    ) as [number, number, number, number];
    expect(x).toBeLessThan(100);
    expect(x).toBeGreaterThan(90);
    expect(y).toBeLessThan(400);
    expect(y).toBeGreaterThan(390);
    expect(x + width).toBeGreaterThan(300);
    expect(y + height).toBeGreaterThan(460);
    expect(width).toBeLessThan(220);
  });

  it('清单里点的页在打印顺序里排第几，预览就翻到第几个；页码自己写的、顺序倒着时也对', async () => {
    const found = setup({
      check: (page) =>
        Promise.resolve(page === 1 ? resultOf(unreadable({ text: 'P2' })) : resultOf()),
    });
    await advance(0);
    type(found.rangeInput(), '4, 2, 1');
    await advance(BARCODE_CHECK_DELAY_MS);
    act(() => found.issueRows()[0]!.click());
    await advance(300);
    expect(found.pagerText()).toBe(format(t.print.pager, { i: 2, n: 3 }));
    expect(found.previews.at(-1)!.page).toBe(1);
    expect(found.marks()).toHaveLength(1);
  });

  it('没检查成的页也能点：预览翻到这一页，行加重，没有框', async () => {
    const found = await opened({
      check: (page) =>
        page === 2 ? Promise.reject(new Error('坏了')) : Promise.resolve(resultOf()),
    });
    const row = found.issueRows()[0]!;
    act(() => row.click());
    await advance(300);
    expect(found.pagerText()).toBe(format(t.print.pager, { i: 3, n: 5 }));
    expect(found.issueRows()[0]!.classList.contains('is-selected')).toBe(true);
    expect(found.marks()).toEqual([]);
  });

  it('翻到别的页，选中就取消，翻回来也不再选中', async () => {
    const found = await opened({
      check: (page) =>
        Promise.resolve(
          page === 1 ? resultOf(unreadable({ text: 'A' }), unreadable({ text: 'B' })) : resultOf(),
        ),
    });
    act(() => found.issueRows()[1]!.click());
    await advance(300);
    expect(found.marks().map((mark) => mark.classList.contains('is-selected'))).toEqual([
      false,
      true,
    ]);
    act(() => found.turn(t.print.next).click());
    await advance(300);
    expect(found.marks()).toEqual([]);
    expect(found.issueRows().some((row) => row.classList.contains('is-selected'))).toBe(false);
    act(() => found.turn(t.print.previous).click());
    await advance(300);
    expect(found.marks()).toHaveLength(2);
    expect(found.marks().some((mark) => mark.classList.contains('is-selected'))).toBe(false);
    expect(found.issueRows().some((row) => row.classList.contains('is-selected'))).toBe(false);
  });

  it('设置变了，选中就取消', async () => {
    const found = await opened({
      check: (page) =>
        Promise.resolve(page === 0 ? resultOf(unreadable({ text: 'A' })) : resultOf()),
    });
    act(() => found.issueRows()[0]!.click());
    expect(found.issueRows()[0]!.classList.contains('is-selected')).toBe(true);
    choose(found.select(t.print.scale), 'fit');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.issueRows()).toHaveLength(1);
    expect(found.issueRows()[0]!.classList.contains('is-selected')).toBe(false);
    await advance(300);
    expect(found.marks().some((mark) => mark.classList.contains('is-selected'))).toBe(false);
  });

  it('预览和现在的设置对不上时（新的还在路上）不画框', async () => {
    const found = await opened({
      check: (page) => Promise.resolve(page === 0 ? resultOf(unreadable()) : resultOf()),
    });
    expect(found.marks()).toHaveLength(1);
    // 改了份数以外的设置：预览要重画，检查要重查；这中间框先撤掉
    choose(found.select(t.print.content), 'docOnly');
    expect(found.marks()).toEqual([]);
    await advance(BARCODE_CHECK_DELAY_MS + 300);
    expect(found.marks()).toHaveLength(1);
  });

  it('份数、逐份、双面、颜色变了不重新查', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf(unreadable())) });
    expect(found.checks).toHaveLength(5);
    type(found.input(t.print.copies), '3');
    act(() => found.check(t.print.collate).click());
    choose(found.select(t.print.duplex), 'long');
    choose(found.select(t.print.color), 'gray');
    await advance(BARCODE_CHECK_DELAY_MS + 300);
    expect(found.checks).toHaveLength(5);
    expect(found.checkHeadline()).toBe('有 5 个条码可能扫不出：');
  });

  it('打印机、纸张、范围、缩放、内容变了就重新查（清单先清掉，停 400 ms 没再变才开始）', async () => {
    const found = await opened({
      check: () => Promise.resolve(resultOf(unreadable())),
      caps: { Office: OFFICE_CAPS, Label: LABEL_CAPS },
      printers: [OFFICE, LABELER],
    });
    let expected = 5;
    expect(found.checks).toHaveLength(expected);

    const changes: [string, () => void][] = [
      ['缩放', () => choose(found.select(t.print.scale), 'fit')],
      ['纸张', () => choose(found.select(t.print.paper), '1')],
      ['内容', () => choose(found.select(t.print.content), 'docOnly')],
      ['范围', () => type(found.rangeInput(), '1-2')],
      ['打印机', () => choose(found.select(t.print.printer), 'Label')],
    ];
    for (const [name, change] of changes) {
      change();
      // 马上清掉旧结果，写进度
      await advance(0);
      expect(found.issueRows(), name).toEqual([]);
      expect(found.checkHeadline(), name).toMatch(/^正在检查条码 0\//);
      await advance(BARCODE_CHECK_DELAY_MS - 50);
      expect(found.checks, name).toHaveLength(expected);
      await advance(50);
      expect(found.checks.length, name).toBeGreaterThan(expected);
      expected = found.checks.length;
    }
    // 最后一次是换了打印机：之后的检查都是按标签打印机的设置查的
    expect(found.checks.at(-1)!.settings?.printer).toBe('Label');
  });

  it('设置连着改几次，停 400 ms 没再变才开始，按最后的设置查', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf()) });
    expect(found.checks).toHaveLength(5);
    choose(found.select(t.print.scale), 'fit');
    await advance(300);
    choose(found.select(t.print.scale), 'shrink');
    await advance(300);
    expect(found.checks).toHaveLength(5);
    await advance(100);
    expect(found.checks).toHaveLength(10);
    expect(found.checks.slice(5).every((call) => call.settings?.scale.mode === 'shrink')).toBe(
      true,
    );
  });

  it('设置变了：在路上的旧应答不算数，不会混进新的清单', async () => {
    const pages = gate();
    const found = await opened({ check: pages.check });
    expect(found.checks.map((call) => call.page)).toEqual([0]);
    choose(found.select(t.print.scale), 'fit');
    await advance(0);
    // 旧的那一页现在才回来，带着问题
    await pages.answer(0, resultOf(unreadable({ text: '旧的' })));
    expect(found.issueRows()).toEqual([]);
    expect(found.checkHeadline()).toBe('正在检查条码 0/5…');
    // 旧的检查没有再往下问
    expect(found.checks.map((call) => call.page)).toEqual([0]);
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks.map((call) => call.page)).toEqual([0, 0]);
  });

  it('缩放比例没填对时不查、这一块先不显示；填对了才开始', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf()) });
    expect(found.checks).toHaveLength(5);
    choose(found.select(t.print.scale), 'custom');
    await advance(0);
    const percent = () =>
      found.view.querySelector<HTMLInputElement>(`input[aria-label="${t.print.percent}"]`)!;
    type(percent(), '');
    await advance(BARCODE_CHECK_DELAY_MS + 100);
    expect(found.checkBlock()).toBeNull();
    expect(found.checks).toHaveLength(5);
    type(percent(), '80');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks).toHaveLength(10);
    expect(found.checks.at(-1)!.settings?.scale).toEqual({ mode: 'custom', percent: 80 });
    expect(found.checkBlock()).not.toBeNull();
  });

  it('对话框关掉之后不再发请求，路上的应答也不处理', async () => {
    const pages = gate();
    const found = await opened({ check: pages.check });
    expect(found.checks.map((call) => call.page)).toEqual([0]);
    act(() => root?.unmount());
    root = null;
    await pages.answer(0, resultOf(unreadable()));
    await advance(BARCODE_CHECK_DELAY_MS * 3);
    expect(found.checks.map((call) => call.page)).toEqual([0]);
  });

  it('还没开始查（停顿里）就关掉：一个请求也不发', async () => {
    const found = setup({ check: () => Promise.resolve(resultOf()) });
    await advance(BARCODE_CHECK_DELAY_MS - 100);
    act(() => root?.unmount());
    root = null;
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks).toEqual([]);
  });

  /** 第 `slot` 格上那个扫不出的条码：位置跟着格子走。 */
  const slotBarcode = (slot = 0) =>
    resultOf(unreadable({ text: 'A', rect: [40 + 120 * slot, 100, 120 + 120 * slot, 160] }));
  const markLefts = (found: ReturnType<typeof setup>) =>
    found.marks().map((mark) => Math.round(Number(mark.getAttribute('x')) / 10) * 10);

  it('每张纸打多页时按每页放在第几格查，带着任务的第一页；重复的页同一格只查一次', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf()) });
    expect(found.checks.map((call) => call.slot)).toEqual(Array(5).fill(undefined));
    choose(found.select(t.print.perSheet), '4');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks.slice(5).map((call) => [call.page, call.slot])).toEqual([
      [0, { firstPage: 0, slot: 0 }],
      [1, { firstPage: 0, slot: 1 }],
      [2, { firstPage: 0, slot: 2 }],
      [3, { firstPage: 0, slot: 3 }],
      [4, { firstPage: 0, slot: 0 }],
    ]);
    expect(found.checks.at(-1)!.settings?.perSheet).toEqual({
      pages: 4,
      order: 'across',
      borders: false,
    });
    type(found.rangeInput(), '3, 3, 3');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks.slice(10).map((call) => [call.page, call.slot?.slot])).toEqual([
      [2, 0],
      [2, 1],
      [2, 2],
    ]);
    expect(found.checks.at(-1)!.slot?.firstPage).toBe(2);
    expect(found.checkHeadline()).toBe(t.barcodeCheck.noBarcodes);
  });

  it('换每张几页、顺序要重查；画边框不用', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf()) });
    choose(found.select(t.print.perSheet), '4');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks).toHaveLength(10);
    act(() => found.check(t.print.pageBorders).click());
    await advance(BARCODE_CHECK_DELAY_MS + 300);
    expect(found.checks).toHaveLength(10);
    expect(found.previews.at(-1)!.settings.perSheet?.borders).toBe(true);
    choose(found.select(t.print.order), 'down');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks).toHaveLength(15);
    choose(found.select(t.print.perSheet), '2');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks).toHaveLength(20);
    // 改回一页一张：又按页查，不带第几格
    choose(found.select(t.print.perSheet), '1');
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks.slice(20).map((call) => call.slot)).toEqual(Array(5).fill(undefined));
  });

  it('同一页放在几格里：清单只列一条；预览这一张上每一格的框在它自己的位置，点中的都加重', async () => {
    const found = setup({
      check: (page, _settings, slot) =>
        Promise.resolve(page === 0 ? slotBarcode(slot?.slot) : resultOf()),
    });
    await advance(0);
    choose(found.select(t.print.perSheet), '4');
    type(found.rangeInput(), '2, 1, 1, 1, 1, 1');
    await advance(BARCODE_CHECK_DELAY_MS + 300);
    expect(found.checkHeadline()).toBe('有 1 个条码可能扫不出：');
    expect(found.issueRows()).toHaveLength(1);
    expect(found.issueRows()[0]!.textContent).toContain(format(t.barcodeCheck.page, { n: 1 }));
    // 第 1 张：第 2 页（没问题）和放在第 2–4 格的第 1 页
    expect(markLefts(found)).toEqual([160, 280, 400]);
    act(() => found.issueRows()[0]!.click());
    expect(found.marks().every((mark) => mark.classList.contains('is-selected'))).toBe(true);
    // 翻到第 2 张（第 1、1 页放在第 1、2 格）：框在那两格上，选中还在（这一张上有第 1 页）
    act(() => found.turn(t.print.sheetPager.next).click());
    await advance(300);
    expect(markLefts(found)).toEqual([40, 160]);
    expect(found.marks().every((mark) => mark.classList.contains('is-selected'))).toBe(true);
  });

  it('点清单里的一行翻到这一页第一次出现的那一张；翻到没有这一页的那一张，选中取消', async () => {
    const found = setup({
      check: (page) => Promise.resolve(page === 4 ? resultOf(unreadable()) : resultOf()),
    });
    await advance(0);
    choose(found.select(t.print.perSheet), '2');
    await advance(BARCODE_CHECK_DELAY_MS + 300);
    act(() => found.issueRows()[0]!.click());
    await advance(300);
    expect(found.pagerText()).toBe(format(t.print.sheetPager.pager, { i: 3, n: 3 }));
    expect(found.previews.at(-1)!.sheet).toEqual({ firstPage: 0, pages: [4] });
    expect(found.marks()).toHaveLength(1);
    expect(found.issueRows()[0]!.classList.contains('is-selected')).toBe(true);
    act(() => found.turn(t.print.sheetPager.previous).click());
    await advance(300);
    expect(found.marks()).toEqual([]);
    expect(found.issueRows()[0]!.classList.contains('is-selected')).toBe(false);
  });
});

describe('打印对话框：条码有问题或者没查完时点“打印”要再确认', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function advance(ms: number) {
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
  }

  async function opened(options: Setup) {
    const found = setup(options);
    await advance(BARCODE_CHECK_DELAY_MS);
    return found;
  }

  /** 第 2、4 页各有一个扫不出的条码 */
  const twoProblems = (page: number) =>
    Promise.resolve(page === 1 || page === 3 ? resultOf(unreadable()) : resultOf(barcodeOf()));

  it('有问题：不直接打，在按钮上面出确认条；“仍然打印”才真的开始打印', async () => {
    const found = await opened({ check: twoProblems });
    act(() => found.button(t.print.start).click());
    const bar = found.confirmBar()!;
    expect(bar.getAttribute('role')).toBe('alertdialog');
    expect(bar.textContent).toContain('有 2 个条码可能扫不出。仍然打印吗？');
    expect(found.starts).toEqual([]);
    expect(found.closed()).toBe(0);
    // 确认条盖在“取消”“打印”那一排上（和那一排在同一个外层里），那一排藏起来，对话框的大小不变
    const footer = found.view.querySelector('footer')!;
    expect(bar.parentElement).toBe(footer.parentElement);
    expect(bar.parentElement!.classList.contains('mg-print-bottom')).toBe(true);
    expect(footer.classList.contains('is-covered')).toBe(true);

    act(() => found.button('仍然打印').click());
    await advance(0);
    expect(found.starts).toEqual([
      { documentId: 'engine-1', pages: [0, 1, 2, 3, 4], settings: OFFICE_SETTINGS },
    ]);
    expect(found.closed()).toBe(1);
    expect(found.confirmBar()).toBeNull();
  });

  it('确认条盖在“取消”“打印”那一排上：那一排一直在（对话框不变高），收起来就露出来', async () => {
    const found = await opened({ check: twoProblems });
    const footer = found.view.querySelector('footer')!;
    const covered = () => footer.classList.contains('is-covered');
    expect(covered()).toBe(false);
    act(() => found.button(t.print.start).click());
    expect(covered()).toBe(true);
    // 那一排还在页面上（只是藏起来、被盖住），确认条是叠上去的，不另占一行
    expect(footer.isConnected).toBe(true);
    expect(footer.contains(found.button(t.print.start))).toBe(true);
    expect(footer.contains(found.confirmBar())).toBe(false);
    act(() => found.button('返回').click());
    expect(covered()).toBe(false);
    // 设置变了收起来、按 Esc 收起来，那一排同样露出来
    act(() => found.button(t.print.start).click());
    expect(covered()).toBe(true);
    type(found.input(t.print.copies), '2');
    expect(covered()).toBe(false);
    act(() => found.button(t.print.start).click());
    expect(covered()).toBe(true);
    act(() => {
      found.view.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(covered()).toBe(false);
  });

  it('确认条一出来，焦点在“返回”上；点“返回”收起来，不打印，焦点回到“打印”', async () => {
    const found = await opened({ check: twoProblems });
    act(() => found.button(t.print.start).click());
    expect(document.activeElement).toBe(found.button('返回'));
    act(() => found.button('返回').click());
    expect(found.confirmBar()).toBeNull();
    expect(found.starts).toEqual([]);
    expect(document.activeElement).toBe(found.button(t.print.start));
    // 再点一次还是会问
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()).not.toBeNull();
  });

  it('有的页是还没换内容的模板：点“打印”要确认，话里带上这一项', async () => {
    const found = await opened({
      check: (page) =>
        Promise.resolve(page === 0 ? { ...resultOf(), placeholders: ['箱号'] } : resultOf()),
    });
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()!.textContent).toContain('有 1 页是还没换内容的模板。仍然打印吗？');
    expect(found.starts).toEqual([]);
    act(() => found.button('仍然打印').click());
    await advance(0);
    expect(found.starts).toHaveLength(1);
  });

  it('还没查完：写“条码检查还没有做完（已检查 d/5 页）。现在就打印吗？”，数字跟着进度走', async () => {
    const pages = gate();
    const found = await opened({ check: pages.check });
    await pages.answer(0, resultOf());
    await pages.answer(1, resultOf());
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()!.textContent).toContain(
      '条码检查还没有做完（已检查 2/5 页）。现在就打印吗？',
    );
    await pages.answer(2, resultOf());
    expect(found.confirmBar()!.textContent).toContain('已检查 3/5 页');
    expect(found.starts).toEqual([]);
  });

  it('有问题而且没查完：一句话说两件事', async () => {
    const pages = gate();
    const found = await opened({ check: pages.check });
    await pages.answer(0, resultOf(unreadable()));
    await pages.answer(1, resultOf(unreadable()));
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()!.textContent).toContain(
      '有 2 个条码可能扫不出，另外条码检查还没有做完（已检查 2/5 页）。仍然打印吗？',
    );
  });

  it('有的页没检查成也要确认', async () => {
    const found = await opened({
      check: (page) =>
        page === 4 ? Promise.reject(new Error('坏了')) : Promise.resolve(resultOf()),
    });
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()!.textContent).toContain('有 1 页没有检查成。仍然打印吗？');
  });

  it('还没开始查（停顿里）就点打印：也说没查完，已检查 0 页', async () => {
    const found = setup({ check: () => Promise.resolve(resultOf()) });
    await advance(100);
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()!.textContent).toContain(
      '条码检查还没有做完（已检查 0/5 页）。现在就打印吗？',
    );
    expect(found.starts).toEqual([]);
  });

  it('查完没问题：直接打印，不问', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf(barcodeOf())) });
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()).toBeNull();
    await advance(0);
    expect(found.starts).toHaveLength(1);
    expect(found.closed()).toBe(1);
  });

  it('查完一个条码也没有：也直接打印', async () => {
    const found = await opened({ check: () => Promise.resolve(resultOf()) });
    act(() => found.button(t.print.start).click());
    await advance(0);
    expect(found.confirmBar()).toBeNull();
    expect(found.starts).toHaveLength(1);
  });

  it('确认条开着时设置变了：收起来', async () => {
    const found = await opened({ check: twoProblems });
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()).not.toBeNull();
    type(found.input(t.print.copies), '2');
    expect(found.confirmBar()).toBeNull();
    // 重新点还是会问
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()).not.toBeNull();
    choose(found.select(t.print.scale), 'fit');
    expect(found.confirmBar()).toBeNull();
  });

  it('确认条因为设置变了自己收起来：焦点留在用户正在改的地方，不抢到“打印”上', async () => {
    const found = await opened({ check: twoProblems });
    act(() => found.button(t.print.start).click());
    expect(document.activeElement).toBe(found.button('返回'));
    const copies = found.input(t.print.copies);
    act(() => copies.focus());
    type(copies, '2');
    expect(found.confirmBar()).toBeNull();
    expect(document.activeElement).toBe(copies);
  });

  it('确认条开着时换了打印机：收起来', async () => {
    const found = await opened({
      check: twoProblems,
      caps: { Office: OFFICE_CAPS, Label: LABEL_CAPS },
      printers: [OFFICE, LABELER],
    });
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()).not.toBeNull();
    choose(found.select(t.print.printer), 'Label');
    expect(found.confirmBar()).toBeNull();
    // 新打印机的设置回来、预览画出来
    await advance(300);
  });

  it('确认条开着时检查变成没问题（查完了没有问题）：收起来，之后也不会自己冒出来', async () => {
    const pages = gate();
    const found = await opened({ check: pages.check });
    for (const page of [0, 1, 2, 3]) await pages.answer(page, resultOf(barcodeOf()));
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()!.textContent).toContain('已检查 4/5 页');
    await pages.answer(4, resultOf(barcodeOf()));
    expect(found.confirmBar()).toBeNull();
    expect(found.checkHeadline()).toBe('条码检查通过，共 5 个条码。');
    expect(found.starts).toEqual([]);
    // 再点，没有问题了，直接打印
    act(() => found.button(t.print.start).click());
    await advance(0);
    expect(found.starts).toHaveLength(1);
  });

  it('确认条开着时按 Esc：先收起确认条，再按一次才关对话框', async () => {
    const found = await opened({ check: twoProblems });
    act(() => found.button(t.print.start).click());
    const dialog = found.view.querySelector('dialog')!;
    act(() => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(found.confirmBar()).toBeNull();
    expect(found.closed()).toBe(0);
    expect(document.activeElement).toBe(found.button(t.print.start));
    act(() => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(found.closed()).toBe(1);
    expect(found.starts).toEqual([]);
  });

  it('确认之后打印被宿主拒绝：显示原因，确认条已收起，可以再点', async () => {
    const found = await opened({ check: twoProblems, start: new Error('这台打印机脱机') });
    act(() => found.button(t.print.start).click());
    act(() => found.button('仍然打印').click());
    await advance(0);
    expect(found.alert()).toBe('这台打印机脱机');
    expect(found.confirmBar()).toBeNull();
    expect(found.closed()).toBe(0);
    act(() => found.button(t.print.start).click());
    expect(found.confirmBar()).not.toBeNull();
  });

  it('开始打印之后不再往下查；打印到文件时用户取消了，从没查的页接着查，查过的不重来', async () => {
    const pages = gate();
    const started = deferred<boolean>();
    const found = await opened({ check: pages.check, start: started.promise });
    await pages.answer(0, resultOf(unreadable()));
    await pages.answer(1, resultOf());
    expect(found.checks.map((call) => call.page)).toEqual([0, 1, 2]);
    act(() => found.button(t.print.start).click());
    act(() => found.button('仍然打印').click());
    await advance(0);
    expect(found.starts).toHaveLength(1);
    // 打印开始了：在路上的第 3 页回来了也不处理，不再问第 4 页
    await pages.answer(2, resultOf());
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.checks.map((call) => call.page)).toEqual([0, 1, 2]);
    expect(found.checkHeadline()).toBe('正在检查条码 2/5…');
    // 用户取消了“存到哪里”：对话框还开着，接着查
    await act(async () => {
      started.resolve(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(BARCODE_CHECK_DELAY_MS);
    expect(found.closed()).toBe(0);
    expect(found.checks.map((call) => call.page)).toEqual([0, 1, 2, 2]);
    expect(found.checkHeadline()).toBe('正在检查条码 2/5…');
    // 之前查出的问题还在
    expect(found.issueRows()).toHaveLength(1);
    await pages.answer(2, resultOf());
    await pages.answer(3, resultOf());
    await pages.answer(4, resultOf());
    expect(found.checks.map((call) => call.page)).toEqual([0, 1, 2, 2, 3, 4]);
    expect(found.checkHeadline()).toBe('有 1 个条码可能扫不出：');
  });
});

/** 打印校准页那一小节的文字。 */
const CAL = t.print.calibration;

/** 一张在打的校准页：什么时候结束由测试说了算。 */
function calibrationRun() {
  const finished = deferred<boolean>();
  let cancelled = 0;
  const run: CalibrationRun = { finished: finished.promise, cancel: () => cancelled++ };
  return { run, finished, cancelled: () => cancelled };
}

/** 打开对话框，展开“高级”和打印校准页。 */
async function calibrating(options: Setup = {}) {
  const found = setup({ calibration: {}, ...options });
  await settle();
  const advanced = () => found.view.querySelector<HTMLButtonElement>('.mg-print-advanced-toggle')!;
  if (advanced().getAttribute('aria-expanded') !== 'true') act(() => advanced().click());
  act(() => found.button(CAL.open).click());
  const section = () => found.view.querySelector('.mg-print-calibration');
  const measured = (label: string) =>
    found.view.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  return {
    ...found,
    advanced,
    section,
    left: () => measured(CAL.measuredLeft),
    top: () => measured(CAL.measuredTop),
    /** 这一节里第一条写着的原因 */
    reason: () => section()?.querySelector('.mg-print-error')?.textContent ?? null,
    offsetValues: () => found.offsets().map((field) => field.value),
  };
}

describe('打印对话框：打印校准页', () => {
  it('宿主不能打校准页、记偏移时没有“打印校准页…”', async () => {
    const found = setup();
    await settle();
    act(() => found.view.querySelector<HTMLButtonElement>('.mg-print-advanced-toggle')!.click());
    expect(found.offsets()).toHaveLength(2);
    expect(found.text()).not.toContain(CAL.open);
    expect(found.view.querySelector('.mg-print-calibration')).toBeNull();
  });

  it('点“打印校准页…”展开这一小节，再点收起；收起“高级”也不丢填过的数', async () => {
    const found = setup({ calibration: {} });
    await settle();
    const advanced = () =>
      found.view.querySelector<HTMLButtonElement>('.mg-print-advanced-toggle')!;
    const section = () => found.view.querySelector('.mg-print-calibration');
    const left = () =>
      found.view.querySelector<HTMLInputElement>(`input[aria-label="${CAL.measuredLeft}"]`)!;
    act(() => advanced().click());
    const toggle = () => found.button(CAL.open);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(section()).toBeNull();
    act(() => toggle().click());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(section()!.id).toBe(toggle().getAttribute('aria-controls'));
    expect(section()!.textContent).toContain(CAL.intro);
    expect(section()!.textContent).toContain(format(CAL.verify, { mm: 20 }));
    expect(left().value).toBe('20');
    type(left(), '18');
    act(() => toggle().click());
    expect(section()).toBeNull();
    act(() => toggle().click());
    expect(left().value).toBe('18');
    // 收起“高级”这一节跟着不见，再展开还开着、数还在
    act(() => advanced().click());
    expect(section()).toBeNull();
    act(() => advanced().click());
    expect(left().value).toBe('18');
  });

  it('打一张：交给宿主现在的打印机、驱动设置、纸张和偏移，别的写成固定的；对话框不关', async () => {
    const running = calibrationRun();
    const found = await calibrating({
      calibration: { calibrate: () => Promise.resolve(running.run) },
    });
    // 份数写错了不耽误打校准页
    type(found.input(t.print.copies), '0');
    type(found.offsets()[0]!, '1.5');
    type(found.offsets()[1]!, '-2');
    act(() => found.button(CAL.print).click());
    await settle();
    expect(found.calibrations.map((call) => call.settings)).toEqual([
      { ...OFFICE_SETTINGS, annotations: 'docOnly', offsetMm: [1.5, -2] },
    ]);
    expect(found.calibrations[0]!.options.toFile).toBe(false);
    expect(found.used).toEqual(['Office']);
    expect(found.closed()).toBe(0);
    expect(found.starts).toEqual([]);
  });

  it('在打的时候写着“正在打印校准页…”，按钮灰着，能取消；打完恢复', async () => {
    const running = calibrationRun();
    const found = await calibrating({
      calibration: { calibrate: () => Promise.resolve(running.run) },
    });
    act(() => found.button(CAL.print).click());
    await settle();
    expect(found.section()!.textContent).toContain(CAL.running);
    expect(found.button(CAL.print).disabled).toBe(true);
    // 对话框没有忙住，能关
    expect(found.button(t.print.cancel).disabled).toBe(false);
    act(() => found.button(CAL.stop).click());
    expect(running.cancelled()).toBe(1);
    running.finished.resolve(false);
    await settle();
    expect(found.section()!.textContent).not.toContain(CAL.running);
    expect(found.button(CAL.print).disabled).toBe(false);
    expect(found.alert()).toBeNull();
  });

  it('打不成：原因写在对话框底下，可以再打', async () => {
    const running = calibrationRun();
    const found = await calibrating({
      calibration: { calibrate: () => Promise.resolve(running.run) },
    });
    act(() => found.button(CAL.print).click());
    await settle();
    running.finished.reject(new Error('打印机脱机'));
    await settle();
    expect(found.alert()).toBe(format(t.print.failed, { reason: '打印机脱机' }));
    expect(found.section()!.textContent).not.toContain(CAL.running);
    expect(found.button(CAL.print).disabled).toBe(false);
  });

  it('开始不了（主进程不收）：原因写在对话框底下，对话框留着', async () => {
    const found = await calibrating({
      calibration: { calibrate: () => Promise.reject(new Error('这台打印机脱机')) },
    });
    act(() => found.button(CAL.print).click());
    await settle();
    expect(found.alert()).toBe('这台打印机脱机');
    expect(found.closed()).toBe(0);
    expect(found.used).toEqual([]);
    expect(found.button(CAL.print).disabled).toBe(false);
  });

  it('开着“存到哪里”时对话框忙着；打到文件时取消了选文件，什么也没发生', async () => {
    const pending = deferred<CalibrationRun | null>();
    const found = await calibrating({
      initialPrinter: PDF.name,
      calibration: { calibrate: () => pending.promise },
    });
    act(() => found.button(CAL.print).click());
    expect(found.calibrations[0]!.options.toFile).toBe(true);
    expect(found.button(CAL.print).disabled).toBe(true);
    expect(found.button(t.print.cancel).disabled).toBe(true);
    expect(found.button(t.print.start).disabled).toBe(true);
    pending.resolve(null);
    await settle();
    expect(found.section()!.textContent).not.toContain(CAL.running);
    expect(found.button(CAL.print).disabled).toBe(false);
    expect(found.button(t.print.cancel).disabled).toBe(false);
    expect(found.used).toEqual([]);
    expect(found.alert()).toBeNull();
  });

  it('对话框关掉时告诉宿主（之后打不成由宿主弹提示）', async () => {
    const running = calibrationRun();
    const found = await calibrating({
      calibration: { calibrate: () => Promise.resolve(running.run) },
    });
    act(() => found.button(CAL.print).click());
    await settle();
    const { watching } = found.calibrations[0]!.options;
    expect(watching.aborted).toBe(false);
    act(() => root?.unmount());
    root = null;
    expect(watching.aborted).toBe(true);
  });

  it('按钮灰着并写原因：纸张太小（留 0.5 mm 余量）、偏移写错了', async () => {
    const small: PrinterPaper = { id: 300, name: '60×40', width: mmToPt(60), height: mmToPt(40) };
    const rounded: PrinterPaper = {
      id: 301,
      name: '59.9×100',
      width: mmToPt(59.9),
      height: mmToPt(100),
    };
    const found = await calibrating({
      caps: { Office: { ...OFFICE_CAPS, papers: [A4, small, rounded] } },
    });
    choose(found.select(t.print.paper), '300');
    expect(found.button(CAL.print).disabled).toBe(true);
    expect(found.reason()).toBe(format(CAL.problems.paperSmall, { mm: 60 }));
    choose(found.select(t.print.paper), '301');
    expect(found.button(CAL.print).disabled).toBe(false);
    expect(found.reason()).toBeNull();
    type(found.offsets()[0]!, '200');
    expect(found.button(CAL.print).disabled).toBe(true);
    expect(found.reason()).toBe(t.print.problems.offset);
    expect(found.button(CAL.apply).disabled).toBe(true);
  });

  it('纸张是驱动里的自定义尺寸：按预览用的那张纸看大小', async () => {
    const found = await calibrating({
      caps: { Office: { ...OFFICE_CAPS, paperId: null } },
      preview: () => Promise.resolve(previewOf({ paper: [mmToPt(50), mmToPt(80)] })),
    });
    await settle();
    expect(found.button(CAL.print).disabled).toBe(true);
    expect(found.reason()).toBe(format(CAL.problems.paperSmall, { mm: 60 }));
  });

  it('没有打印机时按钮灰着，写明先选打印机', async () => {
    const found = await calibrating({ printers: [] });
    expect(found.button(CAL.print).disabled).toBe(true);
    expect(found.button(CAL.apply).disabled).toBe(true);
    expect(found.reason()).toBe(CAL.problems.noPrinter);
  });

  it('算偏移：现在的偏移 + (20 − 量到的)，正负、小数都算对；填进偏移框，马上记给这台打印机', async () => {
    const remembered = { paper: null, offsetMm: [1.5, -2] as [number, number] };
    const found = await calibrating({ caps: { Office: { ...OFFICE_CAPS, remembered } } });
    expect(found.offsetValues()).toEqual(['1.5', '-2']);
    // 十字线离左边只有 18（打偏左 2 mm，X 要加 2），离上边 23.4（打偏下 3.4 mm，Y 要减 3.4）
    type(found.left(), '18');
    type(found.top(), '23.4');
    act(() => found.button(CAL.apply).click());
    await settle();
    expect(found.offsetValues()).toEqual(['3.5', '-5.4']);
    expect(found.offsetsRemembered).toEqual([['Office', [3.5, -5.4]]]);
    expect(found.text()).toContain(format(t.print.advanced, { x: '3.5', y: '-5.4' }));
    expect(found.section()!.textContent).toContain(format(CAL.applied, { x: '3.5', y: '-5.4' }));
    // 量到的框回到 20：再点一下偏移不会又改一遍
    expect([found.left().value, found.top().value]).toEqual(['20', '20']);
    act(() => found.button(CAL.apply).click());
    await settle();
    expect(found.offsetValues()).toEqual(['3.5', '-5.4']);
    // 改了偏移框，“已记到这台打印机”那一句不再写着
    type(found.offsets()[0]!, '4');
    expect(found.section()!.textContent).not.toContain('已记到');
  });

  it('量到的数没填、写错、算出来超出 ±100 mm：按钮灰着写原因，什么也不记', async () => {
    const found = await calibrating();
    type(found.left(), '');
    expect(found.button(CAL.apply).disabled).toBe(true);
    expect(found.reason()).toBe(CAL.problems.measured);
    type(found.left(), '-3');
    expect(found.button(CAL.apply).disabled).toBe(true);
    expect(found.reason()).toBe(CAL.problems.measured);
    // 95 + (20 − 10) = 105
    type(found.left(), '10');
    type(found.offsets()[0]!, '95');
    expect(found.button(CAL.apply).disabled).toBe(true);
    expect(found.reason()).toBe(CAL.problems.outOfRange);
    act(() => found.button(CAL.apply).click());
    await settle();
    expect(found.offsetsRemembered).toEqual([]);
    expect(found.offsetValues()).toEqual(['95', '0']);
    type(found.left(), '16');
    expect(found.button(CAL.apply).disabled).toBe(false);
    expect(found.reason()).toBeNull();
  });

  it('记不下来：偏移照样填上，原因写在对话框底下', async () => {
    const found = await calibrating({
      calibration: { remember: () => Promise.reject(new Error('磁盘满了')) },
    });
    type(found.left(), '19');
    act(() => found.button(CAL.apply).click());
    await settle();
    expect(found.offsetValues()).toEqual(['1', '0']);
    expect(found.alert()).toBe(format(CAL.notRemembered, { reason: '磁盘满了' }));
    expect(found.section()!.textContent).not.toContain('已记到');
  });

  it('在量到的框里按回车是算偏移，不把文档打出来', async () => {
    const found = await calibrating();
    type(found.left(), '18');
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => {
      found.left().dispatchEvent(enter);
    });
    await settle();
    // 默认动作（提交表单，也就是“打印”）拦下了
    expect(enter.defaultPrevented).toBe(true);
    expect(found.offsetValues()).toEqual(['2', '0']);
    expect(found.starts).toEqual([]);
  });

  it('套打文档、这台打印机还没记过偏移：“高级”自动展开，提一句先打校准页；记下之后不提了', async () => {
    const found = setup({ overlay: true, calibration: {} });
    await settle();
    expect(found.offsets()).toHaveLength(2);
    expect(found.text()).toContain(CAL.suggest);
    // 校准那一小节不自动展开
    expect(found.view.querySelector('.mg-print-calibration')).toBeNull();
    act(() => found.button(CAL.open).click());
    act(() => found.button(CAL.apply).click());
    await settle();
    expect(found.offsetsRemembered).toEqual([['Office', [0, 0]]]);
    expect(found.text()).not.toContain(CAL.suggest);
  });

  it('记过偏移（哪怕是 0）、不是套打文档、宿主不能打校准页：不自动展开，也不提', async () => {
    const zero = { paper: null, offsetMm: [0, 0] as [number, number] };
    const cases: Setup[] = [
      { overlay: true, calibration: {}, caps: { Office: { ...OFFICE_CAPS, remembered: zero } } },
      { overlay: false, calibration: {} },
      { overlay: true },
    ];
    for (const [index, options] of cases.entries()) {
      const found = setup(options);
      await settle();
      expect(found.offsets(), `第 ${index + 1} 种`).toEqual([]);
      expect(found.text()).not.toContain(CAL.suggest);
      act(() => root?.unmount());
      root = null;
      container?.remove();
    }
  });

  it('收起了自动展开的“高级”：改驱动设置不会又展开；换一台没记过的打印机才展开', async () => {
    const found = setup({ overlay: true, calibration: {}, properties: 'bmV3' });
    await settle();
    const advanced = () =>
      found.view.querySelector<HTMLButtonElement>('.mg-print-advanced-toggle')!;
    act(() => advanced().click());
    expect(found.offsets()).toEqual([]);
    act(() => found.button(t.print.properties).click());
    await settle();
    expect(found.capabilityCalls).toEqual([
      ['Office', null],
      ['Office', 'bmV3'],
    ]);
    expect(advanced().getAttribute('aria-expanded')).toBe('false');
    choose(found.select(t.print.printer), 'Label');
    await settle();
    expect(advanced().getAttribute('aria-expanded')).toBe('true');
    expect(found.text()).toContain(CAL.suggest);
  });
});

describe('打印对话框：每张纸打多页', () => {
  const perSheetSelect = (found: ReturnType<typeof setup>) =>
    [...found.view.querySelectorAll('label')].find(
      (label) => label.textContent === t.print.perSheet,
    );
  const scaleLabel = (found: ReturnType<typeof setup>) =>
    [...found.view.querySelectorAll('label')].find((label) => label.textContent === t.print.scale);
  const perScale = (found: ReturnType<typeof setup>) =>
    found.view.querySelector('.mg-print-per-scale')?.textContent ?? null;
  const countLine = (found: ReturnType<typeof setup>) =>
    found.view.querySelector('.mg-print-count')?.textContent ?? null;

  it('默认 1 页；选 4 页：缩放那一行换成“顺序”和“画出每页的边框”，下拉旁写每页约多少', async () => {
    const found = setup();
    await settle();
    const select = found.select(t.print.perSheet);
    expect(select.value).toBe('1');
    expect(found.options(select)).toEqual(['1 页', '2 页', '4 页', '6 页', '9 页', '16 页']);
    expect(found.view.querySelector('.mg-print-pager span')?.textContent).toBe('第 1 / 5 页');
    expect(perScale(found)).toBeNull();
    choose(select, '4');
    await settle(300);
    expect(scaleLabel(found)).toBeUndefined();
    expect(found.select(t.print.order).value).toBe('across');
    expect(found.options(found.select(t.print.order))).toEqual(['先横后竖', '先竖后横']);
    expect(found.check(t.print.pageBorders).checked).toBe(false);
    expect(perScale(found)).toBe('每页约 49%');
    // 选回 1 页：缩放行回来，顺序和边框不出
    choose(found.select(t.print.perSheet), '1');
    expect(scaleLabel(found)).toBeDefined();
    expect(found.text()).not.toContain(t.print.pageBorders);
    expect(perScale(found)).toBeNull();
  });

  it('单页文档也有这一项；范围写 1,1,1,1 就是一张纸四个一样的', async () => {
    const found = setup({ pageCount: 1, currentPage: 0 });
    await settle();
    choose(found.select(t.print.perSheet), '4');
    type(found.rangeInput(), '1,1,1,1');
    await settle(300);
    expect(countLine(found)).toBe('共打印 4 页，排成 1 张纸');
    expect(found.previews.at(-1)!.sheet).toEqual({ firstPage: 0, pages: [0, 0, 0, 0] });
    expect(found.pagerText()).toBe(format(t.print.sheetPager.pager, { i: 1, n: 1 }));
  });

  it('标签模式下不出这一行（标签要 1:1）：标签打印机默认就是标签模式，取消勾选才有', async () => {
    const found = setup({ initialPrinter: 'Label' });
    await settle();
    expect(perSheetSelect(found)).toBeUndefined();
    act(() => found.check(format(t.print.labelMode, { dpi: '203' })).click());
    expect(perSheetSelect(found)).toBeDefined();
    choose(found.select(t.print.perSheet), '4');
    await settle(300);
    expect(found.previews.at(-1)!.settings.perSheet?.pages).toBe(4);
    // 再勾上：这一行收起来，预览、打印都是一页一张
    act(() => found.check(format(t.print.labelMode, { dpi: '203' })).click());
    await settle(300);
    expect(perSheetSelect(found)).toBeUndefined();
    expect(found.previews.at(-1)!.settings).not.toHaveProperty('perSheet');
    expect(found.previews.at(-1)!.sheet).toBeUndefined();
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]!.settings).not.toHaveProperty('perSheet');
  });

  it('换到标签打印机时选过的几页不带过去，换回来还在', async () => {
    const found = setup();
    await settle();
    choose(found.select(t.print.perSheet), '6');
    choose(found.select(t.print.printer), 'Label');
    // 比的是换到标签打印机以后画的那一张，不是换之前留下的
    await until(() => found.previews.at(-1)?.settings.printer === 'Label', '标签打印机的预览');
    expect(perSheetSelect(found)).toBeUndefined();
    expect(found.previews.at(-1)!.settings).not.toHaveProperty('perSheet');
    choose(found.select(t.print.printer), 'Office');
    await until(() => perSheetSelect(found) !== undefined, '换回来以后的“每张纸打印”');
    expect(found.select(t.print.perSheet).value).toBe('6');
  });

  it('预览一次画一张纸，带上这一张上的页和任务的第一页；翻页按张', async () => {
    const found = setup();
    await settle();
    expect(found.previews.at(-1)!.sheet).toBeUndefined();
    choose(found.select(t.print.perSheet), '4');
    await settle(300);
    expect(found.previews.at(-1)).toMatchObject({
      page: 0,
      sheet: { firstPage: 0, pages: [0, 1, 2, 3] },
    });
    expect(found.pagerText()).toBe('第 1 / 2 张');
    expect(found.view.querySelector('.mg-print-sheet img')?.getAttribute('alt')).toBe(
      '第 1 张的打印预览',
    );
    expect(found.turn(t.print.sheetPager.previous).disabled).toBe(true);
    act(() => found.turn(t.print.sheetPager.next).click());
    await settle(300);
    expect(found.previews.at(-1)).toMatchObject({
      page: 4,
      sheet: { firstPage: 0, pages: [4] },
    });
    expect(found.pagerText()).toBe('第 2 / 2 张');
    expect(found.turn(t.print.sheetPager.next).disabled).toBe(true);
    expect(found.turn(t.print.sheetPager.next).title).toBe('已经是最后一张');
    expect(found.turn(t.print.sheetPager.previous).title).toBe('上一张');
  });

  it('只排成一张时不出翻页的箭头，只写第 1 / 1 张', async () => {
    const found = setup();
    await settle();
    choose(found.select(t.print.perSheet), '9');
    await settle(300);
    expect(found.pagerText()).toBe('第 1 / 1 张');
    expect(found.view.querySelectorAll('.mg-print-pager button').length).toBe(0);
    choose(found.select(t.print.perSheet), '4');
    await settle(300);
    expect(found.view.querySelectorAll('.mg-print-pager button').length).toBe(2);
  });

  it('双面时一张纸两面：翻页按面，范围下面写几面、几张纸', async () => {
    const found = setup({ pageCount: 9 });
    await settle();
    choose(found.select(t.print.perSheet), '2');
    await settle(300);
    expect(countLine(found)).toBe('共打印 9 页，排成 5 张纸');
    choose(found.select(t.print.duplex), 'long');
    expect(countLine(found)).toBe('共打印 9 页，排成 5 面，3 张纸');
    expect(found.pagerText()).toBe('第 1 / 5 面');
    expect(found.turn(t.print.sidePager.next).title).toBe('下一面');
    type(found.input(t.print.copies), '2');
    expect(countLine(found)).toBe('共打印 9 页，排成 5 面，3 张纸，2 份');
  });

  it('改每张几页：预览停在原来看着的那一页所在的那一张', async () => {
    const found = setup({ pageCount: 9 });
    await settle();
    for (let i = 0; i < 6; i++) act(() => found.turn(t.print.next).click());
    await settle(300);
    expect(found.previews.at(-1)!.page).toBe(6);
    choose(found.select(t.print.perSheet), '4');
    await settle(300);
    expect(found.pagerText()).toBe('第 2 / 3 张');
    expect(found.previews.at(-1)!.sheet).toEqual({ firstPage: 0, pages: [4, 5, 6, 7] });
    // 没翻过就改回一页一张：还是原来那一页
    choose(found.select(t.print.perSheet), '1');
    await settle(300);
    expect(found.previews.at(-1)!.page).toBe(6);
    // 按张翻过以后改回来：这一张的第一页
    choose(found.select(t.print.perSheet), '4');
    act(() => found.turn(t.print.sheetPager.next).click());
    choose(found.select(t.print.perSheet), '1');
    await settle(300);
    expect(found.previews.at(-1)!.page).toBe(8);
    // 范围一改从头看起
    type(found.rangeInput(), '3-9');
    await settle(300);
    expect(found.previews.at(-1)!.page).toBe(2);
  });

  it('多页时每页自动缩放到格子里：不提示尺寸不一致、需要缩小；被切的页逐页画斜线', async () => {
    const found = setup({
      preview: (_settings, _page, sheet) =>
        Promise.resolve(
          sheet
            ? sheetOf(sheet, {
                sizeMismatch: true,
                clipped: true,
                fitScale: 0.5,
                pages: placedPages(sheet.pages.length, {
                  clipped: true,
                  placement: [0, 0, 100, 100],
                }),
              })
            : previewOf({ sizeMismatch: true, clipped: true, fitScale: 0.5 }),
        ),
    });
    await settle();
    expect(found.warning()).not.toBeNull();
    choose(found.select(t.print.perSheet), '2');
    await settle(300);
    expect(found.warning()).toBeNull();
    expect(
      found.view.querySelector('.mg-print-clipped')?.getAttribute('d')?.match(/M/g),
    ).toHaveLength(4);
    expect(found.text()).toContain(t.print.clippedNote);
  });

  it('点打印：设置里带每张几页、顺序、边框，缩放固定适合纸张；缩放框里填错了也照样能打', async () => {
    const found = setup();
    await settle();
    choose(found.select(t.print.scale), 'custom');
    type(
      found.view.querySelector<HTMLInputElement>(`input[aria-label="${t.print.percent}"]`)!,
      '0',
    );
    expect(found.alert()).toBe(t.print.problems.percent);
    expect(found.button(t.print.start).disabled).toBe(true);
    choose(found.select(t.print.perSheet), '9');
    expect(found.alert()).toBeNull();
    choose(found.select(t.print.order), 'down');
    act(() => found.check(t.print.pageBorders).click());
    await settle(300);
    act(() => found.button(t.print.start).click());
    await settle();
    expect(found.starts[0]!.pages).toEqual([0, 1, 2, 3, 4]);
    expect(found.starts[0]!.settings).toEqual({
      ...OFFICE_SETTINGS,
      scale: { mode: 'fit' },
      perSheet: { pages: 9, order: 'down', borders: true },
    });
  });
});
