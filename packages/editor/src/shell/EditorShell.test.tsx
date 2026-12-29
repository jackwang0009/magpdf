// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type {
  CheckedBarcode,
  OverlayBase,
  OverlayBaseCut,
  PrinterCapabilities,
  PrinterInfo,
} from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { canvasRegistry } from '../canvas/canvasController';
import type { CanvasController } from '../canvas/canvasController';
import type { TileProvider } from '../canvas/tileProvider';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore, editorStore } from '../store/editorStore';
import type { EditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { summarizeChecks } from './barcodeCheck';
import { EditorShell } from './EditorShell';
import type {
  BarcodeIssueReport,
  EditorHost,
  NewDocumentSource,
  OverlayHost,
  PrintHost,
  TemplateEntry,
  TemplateHost,
} from './editorHost';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

/**
 * jsdom 没有 ResizeObserver、WebGL 和模态对话框；这里给最小桩，让外壳挂载路径（含画布控制器）走到
 * “WebGL2 不可用”的分支而不出错（和 `apps/desktop/src/App.test.tsx` 一样）。
 */
beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver ??= StubResizeObserver as unknown as typeof ResizeObserver;
  const original = HTMLCanvasElement.prototype.getContext;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
    ...rest: unknown[]
  ) {
    if (contextId === 'webgl2') return null;
    return (original as (...args: unknown[]) => unknown).call(this, contextId, ...rest);
  } as unknown as HTMLCanvasElement['getContext']);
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
  status: 'ready',
  toFile: false,
};
const CAPS: PrinterCapabilities = {
  papers: [{ id: 9, name: 'A4', width: 595.3, height: 841.9 }],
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

function fakePrint() {
  const asked = { printers: 0, starts: [] as { pages: readonly number[]; printer: string }[] };
  const print: PrintHost = {
    printers: () => {
      asked.printers++;
      return Promise.resolve([OFFICE, LABELER]);
    },
    capabilities: () => Promise.resolve(CAPS),
    properties: () => Promise.resolve(null),
    preview: () =>
      Promise.resolve({
        png: 'AAAA',
        paper: [595.3, 841.9],
        printable: [8, 8, 587, 834],
        placement: [8, 8, 587, 834],
        rotated: false,
        scale: 1,
        clipped: false,
        sizeMismatch: false,
        fitScale: 1,
      }),
    start: (_documentId, pages, settings) => {
      asked.starts.push({ pages, printer: settings.printer });
      return Promise.resolve(true);
    },
  };
  return { print, asked };
}

function snapshot(id: string, pages = 4) {
  return {
    id,
    name: `${id}.pdf`,
    dirty: false,
    version: 0,
    pages: Array.from({ length: pages }, (_, index) => ({
      index,
      width: 600,
      height: 800,
      objects: [],
    })),
  };
}

/** 挂上外壳：`engine` 是宿主认得（引擎打开）的文档 id。 */
async function mount(options: { host: EditorHost | undefined; store: EditorStore }) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorShell
        store={options.store}
        storage={null}
        demoDocuments={false}
        {...(options.host ? { host: options.host } : {})}
      />,
    );
  });
  return container;
}

function hostWith(print: PrintHost | undefined, engineIds: readonly string[]): EditorHost {
  return {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: (id) => (engineIds.includes(id) ? ({} as DocumentEditor) : undefined),
    onNotice: () => () => undefined,
    ...(print ? { print } : {}),
  };
}

/** 在窗口上按一次 Ctrl+P，返回这次按键有没有被外壳处理掉（拦下了浏览器自己的打印）。 */
async function pressPrint(): Promise<boolean> {
  const event = new KeyboardEvent('keydown', {
    key: 'p',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    window.dispatchEvent(event);
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return event.defaultPrevented;
}

const dialogs = () => document.querySelectorAll('.mg-print-dialog');

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('外壳：打印', () => {
  it('Ctrl+P 打开打印对话框：当前文档、当前页、页数都带进去；再按一次不会再开一个', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    store.getState().setCurrentPage('engine-1', 2);
    const { print, asked } = fakePrint();
    await mount({ host: hostWith(print, ['engine-1']), store });

    expect(await pressPrint()).toBe(true);
    await settle();
    expect(dialogs()).toHaveLength(1);
    expect(asked.printers).toBe(1);
    // 范围里写着页数和当前页
    const dialogText = dialogs()[0]!.textContent ?? '';
    expect(dialogText).toContain(t.print.title);
    expect(dialogText).toContain(format(t.print.rangeAll, { n: 4 }));
    expect(dialogText).toContain(format(t.print.rangeCurrent, { n: 3 }));

    expect(await pressPrint()).toBe(true);
    await settle();
    expect(dialogs()).toHaveLength(1);
    expect(asked.printers).toBe(1);
  });

  it('焦点在输入框里按 Ctrl+P：一样打开打印对话框，不落到浏览器自己的打印上', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    const { print } = fakePrint();
    await mount({ host: hostWith(print, ['engine-1']), store });
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    try {
      const event = new KeyboardEvent('keydown', {
        key: 'p',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        input.dispatchEvent(event);
        for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(event.defaultPrevented).toBe(true);
      await settle();
      expect(dialogs()).toHaveLength(1);

      // 输入框里别的快捷键还是留给输入框（Ctrl+A 全选文字，不是全选对象）
      const selectAll = new KeyboardEvent('keydown', {
        key: 'a',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(selectAll);
      expect(selectAll.defaultPrevented).toBe(false);
    } finally {
      input.remove();
    }
  });

  it('页面面板里选了不止一页：对话框里默认打印选中的页', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    store.getState().setPageSelection('engine-1', [3, 1]);
    const { print, asked } = fakePrint();
    await mount({ host: hostWith(print, ['engine-1']), store });
    await pressPrint();
    await settle();
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>('.mg-print-dialog button'),
    ].find((b) => b.textContent === t.print.start)!;
    act(() => button.click());
    await settle();
    expect(asked.starts).toEqual([{ pages: [1, 3], printer: 'Office' }]);
    expect(dialogs()).toHaveLength(0);
  });

  it('打印之后再开，先选上次用的打印机', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    const { print, asked } = fakePrint();
    await mount({ host: hostWith(print, ['engine-1']), store });
    await pressPrint();
    await settle();
    const select = document.querySelector<HTMLSelectElement>('.mg-print-dialog select')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(select, 'Label');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    const start = [...document.querySelectorAll<HTMLButtonElement>('.mg-print-dialog button')].find(
      (b) => b.textContent === t.print.start,
    )!;
    act(() => start.click());
    await settle();
    expect(asked.starts.map((call) => call.printer)).toEqual(['Label']);
    expect(dialogs()).toHaveLength(0);

    await pressPrint();
    await settle();
    expect(document.querySelector<HTMLSelectElement>('.mg-print-dialog select')?.value).toBe(
      'Label',
    );
  });

  it('取消：对话框关掉，不打印', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    const { print, asked } = fakePrint();
    await mount({ host: hostWith(print, ['engine-1']), store });
    await pressPrint();
    await settle();
    const cancel = [
      ...document.querySelectorAll<HTMLButtonElement>('.mg-print-dialog button'),
    ].find((b) => b.textContent === t.print.cancel)!;
    act(() => cancel.click());
    await settle();
    expect(dialogs()).toHaveLength(0);
    expect(asked.starts).toEqual([]);
  });

  it('宿主不能打印（没有打印通道）：不开对话框；按键照样拦下，不落到浏览器自己的打印上', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    await mount({ host: hostWith(undefined, ['engine-1']), store });
    expect(await pressPrint()).toBe(true);
    expect(dialogs()).toHaveLength(0);
  });

  it('文档是模拟的（宿主不认得）：不开对话框', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('mock-1'));
    const { print, asked } = fakePrint();
    await mount({ host: hostWith(print, ['engine-1']), store });
    expect(await pressPrint()).toBe(true);
    expect(dialogs()).toHaveLength(0);
    expect(asked.printers).toBe(0);
  });

  it('没有打开的文档：不开对话框', async () => {
    const { print, asked } = fakePrint();
    await mount({ host: hostWith(print, ['engine-1']), store: createEditorStore() });
    expect(await pressPrint()).toBe(true);
    expect(dialogs()).toHaveLength(0);
    expect(asked.printers).toBe(0);
  });

  it('没有宿主（浏览器里直接看界面）：不开对话框', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('mock-1'));
    await mount({ host: undefined, store });
    expect(await pressPrint()).toBe(true);
    expect(dialogs()).toHaveLength(0);
  });

  it('套打文档（有底图）告诉打印对话框：没记过偏移的打印机提一句先打校准页；别的文档不提', async () => {
    const backdrop: PageObject = {
      id: 'backdrop',
      type: 'image',
      name: t.overlay.backdropName,
      bbox: { x: 0, y: 0, width: 600, height: 800 },
      locked: true,
      backdrop: true,
    };
    const calibrating = (): PrintHost => ({
      ...fakePrint().print,
      calibrate: () => Promise.resolve(null),
      rememberOffset: () => Promise.resolve(),
    });
    for (const overlay of [true, false]) {
      const doc = snapshot('engine-1');
      const store = createEditorStore();
      store.getState().openDocument({
        ...doc,
        pages: doc.pages.map((page) => ({ ...page, objects: overlay ? [backdrop] : [] })),
      });
      await mount({ host: hostWith(calibrating(), ['engine-1']), store });
      await pressPrint();
      await settle();
      const text = dialogs()[0]!.textContent ?? '';
      expect(text.includes(t.print.calibration.suggest), String(overlay)).toBe(overlay);
      await act(async () => root!.unmount());
      root = null;
      container!.remove();
    }
  });
});

describe('外壳：拆分之后的条码检查结果', () => {
  function barcodeOf(text: string, patch: Partial<CheckedBarcode> = {}): CheckedBarcode {
    return {
      symbology: 'code128',
      text,
      rect: [10, 20, 110, 60],
      moduleMm: 0.2,
      problems: [{ kind: 'unreadable' }],
      ...patch,
    };
  }

  /** 宿主能报条码检查的结果：`report` 是宿主往外壳里报一份结果。 */
  function hostReporting(engineIds: readonly string[]) {
    let listener: ((report: BarcodeIssueReport) => void) | null = null;
    const host: EditorHost = {
      ...hostWith(undefined, engineIds),
      onBarcodeIssues: (next) => {
        listener = next;
        return () => {
          listener = null;
        };
      },
    };
    return {
      host,
      subscribed: () => listener !== null,
      report: (report: BarcodeIssueReport) => act(() => listener?.(report)),
    };
  }

  const issueReport = (documentId = 'engine-2'): BarcodeIssueReport => ({
    documentId,
    summary: summarizeChecks([
      { ok: true, page: 1, barcodes: [barcodeOf('AAA')], placeholders: [] },
      {
        ok: true,
        page: 3,
        barcodes: [barcodeOf('BBB'), barcodeOf('OK', { problems: [] })],
        placeholders: [],
      },
    ]),
  });

  const barcodeDialog = () => document.querySelector('.mg-barcode-dialog');
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.mg-barcode-issue')];

  /** 当前页在拆分出来的文档（engine-2）里，用户正看着别的文档（engine-1）。 */
  async function mountTwoDocuments() {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    store.getState().openDocument(snapshot('engine-2', 6));
    const reporting = hostReporting(['engine-1', 'engine-2']);
    await mount({ host: reporting.host, store });
    // 工作台挂载时会把最后建的标签页当成当前的：这里再切回第一份
    await act(async () => {
      store.getState().activateDocument('engine-1');
    });
    await settle();
    expect(store.getState().activeDocumentId).toBe('engine-1');
    return { store, ...reporting };
  }

  it('宿主报了问题：弹“条码检查”对话框，一句说明、问题数和清单', async () => {
    const { report } = await mountTwoDocuments();
    expect(barcodeDialog()).toBeNull();
    await report(issueReport());
    const dialog = barcodeDialog()!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-label')).toBe(t.barcodeCheck.title);
    expect(dialog.querySelector('.mg-dialog-title')?.textContent).toBe('条码检查');
    const text = dialog.textContent ?? '';
    expect(text).toContain(
      '按 203 dpi 的标签打印机、实际大小检查。打印时会按选的打印机再检查一遍。',
    );
    expect(text).toContain('有 2 个条码可能扫不出：');
    expect(rows().map((row) => row.getAttribute('aria-label'))).toEqual([
      '第 2 页\u3000Code 128\u3000“AAA”\u3000打印后可能扫不出',
      '第 4 页\u3000Code 128\u3000“BBB”\u3000打印后可能扫不出',
    ]);
    expect([...dialog.querySelectorAll('button')].some((b) => b.textContent === '关闭')).toBe(true);
  });

  it('拆出来的页还是没换内容的模板：对话框里说出来，点那一行翻到那一页', async () => {
    const { store, report } = await mountTwoDocuments();
    const summary = summarizeChecks([{ ok: true, page: 3, barcodes: [], placeholders: ['箱号'] }]);
    await report({ documentId: 'engine-2', summary });
    expect(barcodeDialog()!.textContent).toContain('有 1 页是还没换内容的模板：');
    expect(rows().map((row) => row.getAttribute('aria-label'))).toEqual([
      '第 4 页是还没换内容的模板：{箱号} 还没换成表格里的内容。要打印成品，先用“文件 > 批量生成…”',
    ]);
    act(() => rows()[0]!.click());
    await settle();
    expect(store.getState().documents['engine-2']!.currentPage).toBe(3);
    expect(barcodeDialog()).toBeNull();
  });

  it('点一行：编辑器切到那份文档、翻到那一页（当前页和画布都跟过去），对话框关掉', async () => {
    const { store, report } = await mountTwoDocuments();
    const scrollToPage = vi.fn();
    canvasRegistry.set('engine-2', { scrollToPage } as unknown as CanvasController);
    try {
      await report(issueReport());
      act(() => rows()[1]!.click());
      // 工作台随后才把标签页切过去，等它在 act 里做完
      await settle();
      expect(store.getState().activeDocumentId).toBe('engine-2');
      expect(store.getState().documents['engine-2']!.currentPage).toBe(3);
      expect(scrollToPage).toHaveBeenCalledWith(3);
      expect(barcodeDialog()).toBeNull();
    } finally {
      canvasRegistry.delete('engine-2');
    }
  });

  it('画布这一刻还没挂上（刚切过来的文档）：隔一会儿看一次，挂上了就滚到那一页', async () => {
    const { store, report } = await mountTwoDocuments();
    await report(issueReport());
    // 把工作台自己建的那个画布摘掉，模拟还没挂上
    const mounted = canvasRegistry.get('engine-2');
    canvasRegistry.delete('engine-2');
    act(() => rows()[0]!.click());
    expect(store.getState().activeDocumentId).toBe('engine-2');
    expect(store.getState().documents['engine-2']!.currentPage).toBe(1);
    const scrollToPage = vi.fn();
    canvasRegistry.set('engine-2', { scrollToPage } as unknown as CanvasController);
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
      expect(scrollToPage).toHaveBeenCalledWith(1);
    } finally {
      if (mounted) canvasRegistry.set('engine-2', mounted);
      else canvasRegistry.delete('engine-2');
    }
  });

  it('“关闭”按钮和 Esc 都只关对话框，不翻页', async () => {
    const { store, report } = await mountTwoDocuments();
    await report(issueReport());
    const close = [
      ...document.querySelectorAll<HTMLButtonElement>('.mg-barcode-dialog button'),
    ].find((b) => b.textContent === '关闭')!;
    act(() => close.click());
    expect(barcodeDialog()).toBeNull();
    expect(store.getState().activeDocumentId).toBe('engine-1');

    await report(issueReport());
    expect(barcodeDialog()).not.toBeNull();
    act(() => {
      barcodeDialog()!.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(barcodeDialog()).toBeNull();
    expect(store.getState().activeDocumentId).toBe('engine-1');
    expect(store.getState().documents['engine-2']!.currentPage).toBe(0);
  });

  it('文档在对话框开着时被关掉了：点一行不会切到不存在的文档', async () => {
    const { store, report } = await mountTwoDocuments();
    await report(issueReport());
    act(() => store.getState().closeDocument('engine-2'));
    // 工作台随后才把标签页摘掉，等它在 act 里做完
    await settle();
    act(() => rows()[0]!.click());
    await settle();
    expect(store.getState().activeDocumentId).toBe('engine-1');
    expect(barcodeDialog()).toBeNull();
  });

  it('外壳卸载之后不再订阅宿主的检查结果；宿主没有这一项时也能正常挂载', async () => {
    const { subscribed } = await mountTwoDocuments();
    expect(subscribed()).toBe(true);
    act(() => root?.unmount());
    root = null;
    expect(subscribed()).toBe(false);

    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    await mount({ host: hostWith(undefined, ['engine-1']), store });
    expect(barcodeDialog()).toBeNull();
  });
});

describe('外壳：新建对话框', () => {
  const CARTON: TemplateEntry = {
    id: 'builtin:carton-mark',
    name: '箱唛（主唛、侧唛）',
    category: '标签',
    builtin: true,
    overlay: false,
    pageCount: 2,
    pageWidth: 283.46,
    pageHeight: 283.46,
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  };

  /** 宿主的模板库：一个内置模板；`created` 记下新建的来源 */
  function hostWithTemplates() {
    const created: NewDocumentSource[] = [];
    const templates: TemplateHost = {
      list: () => Promise.resolve([CARTON]),
      create: (source) => {
        created.push(source);
        return Promise.resolve();
      },
      store: () => Promise.reject(new Error('这个用例用不到')),
    };
    const host: EditorHost = { ...hostWith(undefined, []), templates };
    return { host, created };
  }

  const newDialog = () => document.querySelector('.mg-new-dialog');

  async function pressNew() {
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true }),
      );
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function choose(group: string) {
    const label = [...document.querySelectorAll('.mg-new-group')].find(
      (l) => l.textContent === group,
    );
    act(() => label?.querySelector('input')?.click());
  }

  function submit() {
    const create = [...document.querySelectorAll<HTMLButtonElement>('.mg-new-dialog button')].find(
      (b) => b.textContent === t.templates.create,
    );
    act(() => create?.click());
  }

  it('Ctrl+N 开新建对话框；从内置模板新建成功后对话框关掉，状态栏说接下来怎么做（不带警告色）', async () => {
    const store = createEditorStore();
    const { host, created } = hostWithTemplates();
    await mount({ host, store });
    await pressNew();
    await settle();
    expect(newDialog()).not.toBeNull();

    choose('内置模板');
    submit();
    await settle();
    expect(created).toEqual([{ kind: 'template', id: 'builtin:carton-mark' }]);
    expect(newDialog()).toBeNull();
    const message = store.getState().statusMessage;
    expect(message?.text).toBe(
      '已从模板“箱唛（主唛、侧唛）”新建。改好内容后，用 文件 > 批量生成… 按件数生成。',
    );
    expect(message?.tone).toBeUndefined();
  });

  it('从空白文档新建：对话框关掉，状态栏什么也不说', async () => {
    const store = createEditorStore();
    const { host, created } = hostWithTemplates();
    await mount({ host, store });
    await pressNew();
    await settle();
    submit();
    await settle();
    expect(created).toMatchObject([{ kind: 'blank', pages: 1 }]);
    expect(newDialog()).toBeNull();
    expect(store.getState().statusMessage).toBeNull();
  });

  // 工作台里的“填写”页接的是全局的 store
  describe('套打模板', () => {
    afterEach(() => {
      act(() => {
        for (const id of [...editorStore.getState().documentOrder]) {
          editorStore.getState().closeDocument(id);
        }
        editorStore.getState().clearFillRequest();
      });
    });

    const entry = (id: string, overlay: boolean): TemplateEntry => ({
      ...CARTON,
      id,
      name: id,
      builtin: false,
      overlay,
    });

    /** 从模板新建出来的文档：有底图、两个有框的文本。 */
    function hostWithForms() {
      const boxed = (id: string, y: number): PageObject =>
        mockComponentObject(
          id,
          'text',
          { ...COMPONENT_DEFAULTS.text, content: '', extra: { boxWidth: 150 } },
          { x: 50, y },
        );
      const templates: TemplateHost = {
        list: () => Promise.resolve([entry('空运单', true), entry('合同', false)]),
        create: (source) => {
          const id = source.kind === 'template' ? source.id : 'blank';
          editorStore.getState().openDocument({
            id: `new-${id}`,
            name: id,
            dirty: false,
            version: 0,
            pages: [
              {
                index: 0,
                width: 600,
                height: 800,
                objects: [
                  {
                    id: 'bg',
                    type: 'image',
                    name: '套打底图',
                    bbox: { x: 0, y: 0, width: 600, height: 800 },
                    backdrop: true,
                  },
                  boxed('second', 300),
                  boxed('first', 100),
                ],
              },
            ],
          });
          return Promise.resolve();
        },
        store: () => Promise.reject(new Error('这个用例用不到')),
      };
      return { ...hostWith(undefined, []), templates } satisfies EditorHost;
    }

    const fillPanel = () => document.querySelector('.mg-fill-panel');
    const fields = () => [...document.querySelectorAll<HTMLElement>('[data-fill-key]')];

    async function createFrom(name: string, host: EditorHost = hostWithForms()) {
      await mount({ host, store: editorStore });
      await pressNew();
      await settle();
      choose(t.templates.groups.mine);
      const card = [...document.querySelectorAll<HTMLButtonElement>('.mg-template-card')].find(
        (button) => button.querySelector('.mg-template-card-name')?.textContent === name,
      );
      act(() => card!.click());
      submit();
      await settle();
    }

    it('从套打模板新建：切到“填写”，光标在第一项；在别处按 Tab 回到格子里，不收面板', async () => {
      await createFrom('空运单');
      await vi.waitFor(async () => {
        await settle();
        expect(document.activeElement).toBe(fields()[0]);
      });
      expect(fillPanel()).not.toBeNull();
      expect(fields()).toHaveLength(2);
      expect(editorStore.getState().documents['new-空运单']!.fillFocus).toBe('first');

      act(() => fields()[0]!.blur());
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      act(() => {
        document.body.dispatchEvent(tab);
      });
      await vi.waitFor(async () => {
        await settle();
        expect(document.activeElement).toBe(fields()[0]);
      });
      expect(tab.defaultPrevented).toBe(true);
      expect(editorStore.getState().panelsHidden).toBe(false);
    });

    it('“填写”页已经在最前面时再从套打模板新建一份，不会把它关掉', async () => {
      await createFrom('空运单');
      await vi.waitFor(async () => {
        await settle();
        expect(document.activeElement).toBe(fields()[0]);
      });
      await pressNew();
      await settle();
      choose(t.templates.groups.mine);
      const card = [...document.querySelectorAll<HTMLButtonElement>('.mg-template-card')].find(
        (button) => button.querySelector('.mg-template-card-name')?.textContent === '空运单',
      );
      act(() => card!.click());
      submit();
      await settle();
      await settle();
      expect(fillPanel()).not.toBeNull();
    });

    it('别的模板新建不切到“填写”', async () => {
      await createFrom('合同');
      expect(editorStore.getState().documentOrder).toEqual(['new-合同']);
      expect(fillPanel()).toBeNull();
      expect(editorStore.getState().fillRequest).toBeNull();
    });

    it('格子里写了一半时点窗口的关闭按钮：先把字交掉，再问要不要保存', async () => {
      let requestExit: () => void = () => undefined;
      const updates: unknown[] = [];
      let exited = false;
      const host: EditorHost = {
        ...hostWithForms(),
        documentEditor: () =>
          ({
            updateComponent: (id: string, values: object, feedback?: EditFeedback) => {
              updates.push(values);
              editorStore.getState().updateComponent('new-空运单', id, values);
              feedback?.done?.();
            },
          }) as unknown as DocumentEditor,
        saveDocument: () => Promise.resolve(true),
        onExitRequest: (listener) => {
          requestExit = listener;
          return () => undefined;
        },
        exit: () => {
          exited = true;
        },
      };
      await createFrom('空运单', host);
      await vi.waitFor(async () => {
        await settle();
        expect(document.activeElement).toBe(fields()[0]);
      });
      const input = fields()[0] as HTMLTextAreaElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(input, '收货人');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        requestExit();
        for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(updates).toEqual([{ content: '收货人' }]);
      expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
      expect(exited).toBe(false);
    });
  });
});

describe('外壳：编辑文字时的按键', () => {
  const textObject = () =>
    mockComponentObject(
      'c1',
      'text',
      { ...COMPONENT_DEFAULTS.text, content: '提单号\n第二行' },
      { x: 100, y: 200 },
    );
  const barcodeObject = () =>
    mockComponentObject('b1', 'code128', COMPONENT_DEFAULTS.code128, { x: 100, y: 400 });

  // 工作台里的画布接的是全局的 store，所以这一组也用它；每个用例做完把开着的文档关掉、工具放回选择工具
  afterEach(() => {
    act(() => {
      for (const id of [...editorStore.getState().documentOrder]) {
        editorStore.getState().closeDocument(id);
      }
      editorStore.getState().setTool('select');
    });
  });

  /**
   * 挂上外壳，换到文字工具。jsdom 里元素都没有尺寸，所以让所有元素量出来都是 800×600，画布才有地方放页面。
   * `tap` 在页面坐标 (x, y) 处点一下，`box` 是现在开着的多行编辑框。
   */
  async function mountTextTool(documentId: string, host: EditorHost | undefined) {
    const store = editorStore;
    store.getState().openDocument({
      id: documentId,
      name: `${documentId}.pdf`,
      dirty: false,
      version: 0,
      pages: [{ index: 0, width: 600, height: 800, objects: [textObject(), barcodeObject()] }],
    });
    const sized = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 800, 600));
    Object.assign(HTMLElement.prototype, {
      setPointerCapture: () => undefined,
      releasePointerCapture: () => undefined,
      hasPointerCapture: () => false,
    });
    // 瓦片一直“在画”、不真的画：jsdom 里没有 OffscreenCanvas，模拟来源会往控制台报错
    const tiles: TileProvider = { renderTile: () => new Promise(() => undefined) };
    await mount({
      host: { ...(host ?? hostWith(undefined, [])), tileProvider: () => tiles },
      store,
    });
    await settle();
    act(() => store.getState().setTool('text'));
    const controller = canvasRegistry.get(documentId)!;
    const overlay = document.querySelector<HTMLElement>('.mg-canvas-overlay')!;
    const tap = (x: number, y: number) => {
      const scale = cssPxPerPt(controller.view.zoom);
      const page = controller.pageLayout.pageRect(0);
      const point = {
        clientX: (page.x + x - controller.view.x) * scale + 20,
        clientY: (page.y + y - controller.view.y) * scale + 20,
      };
      act(() => {
        for (const type of ['pointerdown', 'pointerup']) {
          overlay.dispatchEvent(
            new MouseEvent(type, { ...point, bubbles: true, cancelable: true }),
          );
        }
      });
    };
    const box = () => document.querySelector<HTMLTextAreaElement>('textarea.mg-canvas-text-edit');
    return { store, tap, box, restore: () => sized.mockRestore() };
  }

  const pagesOf = (store: EditorStore, id: string) =>
    JSON.stringify(store.getState().documents[id]!.snapshot.pages);

  it('多行编辑框里按的键都留给编辑框：工具快捷键、删除、方向键、全选、撤销都不动页面', async () => {
    const { store, tap, box, restore } = await mountTextTool('doc', undefined);
    try {
      tap(110, 210);
      const edit = box()!;
      expect(edit).not.toBeNull();
      expect(store.getState().documents.doc!.selection).toEqual(['c1']);
      const before = pagesOf(store, 'doc');

      const keys: KeyboardEventInit[] = [
        { key: 'v' },
        { key: 't' },
        { key: 'h' },
        { key: 'z' },
        { key: ' ' },
        { key: 'Delete' },
        { key: 'Backspace' },
        { key: 'ArrowLeft' },
        { key: 'ArrowUp', shiftKey: true },
        { key: 'a', ctrlKey: true },
        { key: 'z', ctrlKey: true },
        { key: 'y', ctrlKey: true },
        { key: 'z', ctrlKey: true, shiftKey: true },
        { key: 'd', ctrlKey: true },
        { key: '0', ctrlKey: true },
      ];
      for (const init of keys) {
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        act(() => {
          edit.dispatchEvent(event);
        });
        // 没被拦下（浏览器照常在框里打字、移光标），也没触发任何命令
        expect(event.defaultPrevented, JSON.stringify(init)).toBe(false);
        expect(store.getState().activeTool, JSON.stringify(init)).toBe('text');
        expect(store.getState().documents.doc!.selection, JSON.stringify(init)).toEqual(['c1']);
      }
      expect(pagesOf(store, 'doc')).toBe(before);
      expect(box()).toBe(edit);

      // Esc 只放弃这次编辑：选中的东西不取消
      act(() => {
        edit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(box()).toBeNull();
      expect(store.getState().documents.doc!.selection).toEqual(['c1']);
      expect(store.getState().activeTool).toBe('text');

      // 对照：编辑框关了，同样的键在页面上就生效了
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'v', bubbles: true, cancelable: true }),
        );
      });
      expect(store.getState().activeTool).toBe('select');
    } finally {
      restore();
    }
  });

  it('新建文字的编辑框里按键也一样不外传；字还没写时按 Delete 不会删掉选着的东西', async () => {
    const { store, tap, box, restore } = await mountTextTool('doc', undefined);
    try {
      act(() => store.getState().setSelection('doc', ['b1']));
      tap(300, 600);
      const edit = box()!;
      expect(edit.getAttribute('aria-label')).toBe(t.canvas.newText);
      const before = pagesOf(store, 'doc');
      for (const init of [{ key: 'Delete' }, { key: 'a', ctrlKey: true }, { key: 'v' }]) {
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        act(() => {
          edit.dispatchEvent(event);
        });
        expect(event.defaultPrevented).toBe(false);
      }
      expect(pagesOf(store, 'doc')).toBe(before);
      expect(store.getState().activeTool).toBe('text');
      expect(store.getState().documents.doc!.selection).toEqual(['b1']);
    } finally {
      restore();
    }
  });

  it('编辑框里写着字时按 Ctrl+P：先把字交掉，再开打印对话框', async () => {
    const placed: { page: number; kind: string; values: unknown }[] = [];
    const editor = {
      placeComponent: (page: number, kind: string, _at: unknown, values: unknown) =>
        placed.push({ page, kind, values }),
    } as unknown as DocumentEditor;
    const { print } = fakePrint();
    const host: EditorHost = {
      ...hostWith(print, ['engine-1']),
      documentEditor: (id) => (id === 'engine-1' ? editor : undefined),
    };
    const { tap, box, restore } = await mountTextTool('engine-1', host);
    try {
      tap(300, 600);
      const edit = box()!;
      edit.value = '打印之前写的\n第二行';
      edit.dispatchEvent(new Event('input', { bubbles: true }));

      const event = new KeyboardEvent('keydown', {
        key: 'p',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        edit.dispatchEvent(event);
        for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(event.defaultPrevented).toBe(true);
      expect(placed).toEqual([
        { page: 0, kind: 'text', values: { content: '打印之前写的\n第二行', size: 12 } },
      ]);
      expect(box()).toBeNull();
      await settle();
      expect(dialogs()).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it('编辑框里写着字时按 Ctrl+S：先把字交掉，再保存', async () => {
    const calls: string[] = [];
    const editor = {
      placeComponent: (_page: number, _kind: string, _at: unknown, values: { content: string }) =>
        calls.push(`place:${values.content}`),
    } as unknown as DocumentEditor;
    const host: EditorHost = {
      ...hostWith(undefined, ['engine-1']),
      documentEditor: (id) => (id === 'engine-1' ? editor : undefined),
      saveDocument: (id, saveAs) => {
        calls.push(`save:${id}:${String(saveAs)}`);
        return Promise.resolve(true);
      },
    };
    const { tap, box, restore } = await mountTextTool('engine-1', host);
    try {
      tap(300, 600);
      const edit = box()!;
      edit.value = '保存之前写的';
      edit.dispatchEvent(new Event('input', { bubbles: true }));

      const event = new KeyboardEvent('keydown', {
        key: 's',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        edit.dispatchEvent(event);
        for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(event.defaultPrevented).toBe(true);
      expect(calls).toEqual(['place:保存之前写的', 'save:engine-1:false']);
      expect(box()).toBeNull();
    } finally {
      restore();
    }
  });

  it('面板的输入框里按 Ctrl+S：输入框先失焦再保存；对话框里的输入框不管', async () => {
    const calls: string[] = [];
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    const host: EditorHost = {
      ...hostWith(undefined, ['engine-1']),
      saveDocument: (id) => {
        calls.push(`save:${id}`);
        return Promise.resolve(true);
      },
    };
    await mount({ host, store });
    const input = document.createElement('input');
    input.addEventListener('blur', () => calls.push('blur'));
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const inDialog = document.createElement('input');
    dialog.append(inDialog);
    document.body.append(input, dialog);
    const press = async (target: HTMLElement) => {
      target.focus();
      const event = new KeyboardEvent('keydown', {
        key: 's',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        target.dispatchEvent(event);
        for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      });
      return event.defaultPrevented;
    };
    try {
      expect(await press(input)).toBe(true);
      expect(calls).toEqual(['blur', 'save:engine-1']);
      calls.length = 0;
      expect(await press(inDialog)).toBe(false);
      expect(calls).toEqual([]);
    } finally {
      input.remove();
      dialog.remove();
    }
  });

  it('面板的输入框里写了一半时点窗口的关闭按钮：先失焦再看有没有没保存的；对话框里的输入框不管', async () => {
    const calls: string[] = [];
    let requestExit: () => void = () => undefined;
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    const host: EditorHost = {
      ...hostWith(undefined, ['engine-1']),
      waitForEdits: () => {
        calls.push('wait');
        return Promise.resolve();
      },
      onExitRequest: (listener) => {
        requestExit = listener;
        return () => undefined;
      },
      exit: () => calls.push('exit'),
    };
    await mount({ host, store });
    const input = document.createElement('input');
    input.addEventListener('blur', () => calls.push('blur'));
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const inDialog = document.createElement('input');
    inDialog.addEventListener('blur', () => calls.push('dialog blur'));
    dialog.append(inDialog);
    document.body.append(input, dialog);
    const close = async (target: HTMLElement) => {
      target.focus();
      await act(async () => {
        requestExit();
        for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    try {
      await close(inDialog);
      expect(calls).toEqual(['wait', 'exit']);
      inDialog.blur();
      calls.length = 0;
      await close(input);
      expect(calls).toEqual(['blur', 'wait', 'exit']);
    } finally {
      input.remove();
      dialog.remove();
    }
  });

  describe('字符面板、段落面板', () => {
    /** 点菜单“文字”里的一项。 */
    function chooseTextMenu(label: string) {
      const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
        (button) => button.textContent === t.menu.text,
      )!;
      act(() => menu.click());
      const entry = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
        (button) => button.querySelector('.mg-menu-label')?.textContent === label,
      )!;
      act(() => entry.click());
    }

    const panel = (name: 'character' | 'paragraph') =>
      document.querySelectorAll<HTMLElement>(`.mg-${name}-panel`);

    it('菜单“文字 > 字符…、段落…”：折叠着的面板打开，里面是新建文字的样式；再点不会多开一个', async () => {
      const { store, restore } = await mountTextTool('doc', undefined);
      try {
        expect(store.getState().collapsedPanels).toEqual(
          expect.arrayContaining(['character', 'paragraph']),
        );
        expect(panel('character')).toHaveLength(0);

        chooseTextMenu(t.menuItems.character);
        await settle();
        expect(store.getState().collapsedPanels).not.toContain('character');
        expect(panel('character')).toHaveLength(1);
        expect(panel('character')[0]!.textContent).toContain(t.character.caption.newText);

        chooseTextMenu(t.menuItems.paragraph);
        await settle();
        expect(store.getState().collapsedPanels).not.toContain('paragraph');
        expect(panel('paragraph')).toHaveLength(1);
        expect(panel('paragraph')[0]!.textContent).toContain(t.paragraph.caption.newText);

        // 已经开着（默认工作区里它们是右上角属性面板旁边的标签页）：只是切过去，不再多开
        chooseTextMenu(t.menuItems.character);
        await settle();
        expect(panel('character')).toHaveLength(1);
        expect(panel('character')[0]!.textContent).toContain(t.character.caption.newText);
      } finally {
        restore();
      }
    });

    /** 先按下（画布控制器在按下那一刻判断点在了框外面还是面板上），再点击。 */
    function clickControl(control: HTMLElement) {
      act(() => {
        control.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
        control.click();
      });
    }

    function finishWithCtrlEnter(edit: HTMLTextAreaElement) {
      act(() => {
        edit.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
        );
      });
    }

    it('新建文字的编辑框开着：点字符面板里的控件，框不交；框里的字跟着变，交出去的组件带着样式', async () => {
      const { store, tap, box, restore } = await mountTextTool('doc', undefined);
      try {
        chooseTextMenu(t.menuItems.character);
        await settle();
        tap(300, 600);
        const edit = box()!;
        edit.value = '提单号';
        edit.dispatchEvent(new Event('input', { bubbles: true }));

        const bold = document.querySelector<HTMLButtonElement>(
          `.mg-character-panel button[aria-label="${t.character.bold}"]`,
        )!;
        clickControl(bold);
        expect(box()).toBe(edit);
        expect(store.getState().textBold).toBe(true);
        expect(edit.style.fontWeight).toBe('bold');
        expect(edit.value).toBe('提单号');

        finishWithCtrlEnter(edit);
        expect(box()).toBeNull();
        const created = store.getState().documents.doc!.snapshot.pages[0]!.objects.at(-1)!;
        expect(created.component).toMatchObject({
          kind: 'text',
          values: { content: '提单号', extra: { bold: true } },
        });
      } finally {
        restore();
      }
    });

    it('新建文字的编辑框开着：点段落面板里的控件，框不交；框里的字跟着变，交出去的组件带着样式', async () => {
      const { store, tap, box, restore } = await mountTextTool('doc', undefined);
      try {
        chooseTextMenu(t.menuItems.paragraph);
        await settle();
        tap(300, 600);
        const edit = box()!;
        edit.value = '提单号\n第二行';
        edit.dispatchEvent(new Event('input', { bubbles: true }));

        const center = document.querySelector<HTMLButtonElement>(
          `.mg-paragraph-panel button[aria-label="${t.paragraph.alignCenter}"]`,
        )!;
        clickControl(center);
        expect(box()).toBe(edit);
        expect(store.getState().textAlign).toBe('center');
        expect(edit.style.textAlign).toBe('center');
        expect(edit.value).toBe('提单号\n第二行');

        finishWithCtrlEnter(edit);
        expect(box()).toBeNull();
        const created = store.getState().documents.doc!.snapshot.pages[0]!.objects.at(-1)!;
        expect(created.component).toMatchObject({
          kind: 'text',
          values: { content: '提单号\n第二行', extra: { align: 'center' } },
        });
      } finally {
        restore();
      }
    });

    it('改“文本”组件的字时点字符面板里的控件（没有 data-keeps-text-edit）：先把写的字交掉，再改样式', async () => {
      const { store, tap, box, restore } = await mountTextTool('doc', undefined);
      try {
        chooseTextMenu(t.menuItems.character);
        await settle();
        tap(110, 210);
        const edit = box()!;
        expect(edit.getAttribute('aria-label')).toBe(t.canvas.editComponentText);
        edit.value = '改过的内容';
        edit.dispatchEvent(new Event('input', { bubbles: true }));

        // 现在选中的是组件，面板对着它
        const bold = document.querySelector<HTMLButtonElement>(
          `.mg-character-panel button[aria-label="${t.character.bold}"]`,
        )!;
        expect(document.querySelector('.mg-character-panel')!.textContent).toContain(
          t.character.caption.component,
        );
        clickControl(bold);
        expect(box()).toBeNull();
        const object = store
          .getState()
          .documents.doc!.snapshot.pages[0]!.objects.find((o) => o.id === 'c1')!;
        expect(object.component?.values.content).toBe('改过的内容');
        expect(object.component?.values.extra).toMatchObject({ bold: true });
        // 两步：先改内容、再改样式
        expect(store.getState().documents.doc!.history.slice(-2)).toEqual([
          t.history.updateComponent,
          t.history.updateComponent,
        ]);
      } finally {
        restore();
      }
    });
  });

  describe('字体面板', () => {
    /** 点菜单“窗口”里的一项。 */
    function chooseWindowMenu(label: string) {
      const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
        (button) => button.textContent === t.menu.window,
      )!;
      act(() => menu.click());
      const entry = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
        (button) => button.querySelector('.mg-menu-label')?.textContent === label,
      )!;
      act(() => entry.click());
    }

    /** 引擎打开的文档：查字体时每页回一款缺失的字体 */
    function fontsHost(): EditorHost {
      return {
        ...hostWith(undefined, []),
        documentEditor: () =>
          ({
            documentFonts: (pages: readonly number[]) =>
              Promise.resolve(
                pages.map((page) => ({
                  page,
                  fonts: [{ name: 'Foo-Regular', state: 'missing', uses: 1 }],
                })),
              ),
          }) as unknown as DocumentEditor,
      };
    }

    const stripButton = () =>
      document.querySelector<HTMLButtonElement>(
        `.mg-strip-btn[aria-label="${format(t.panelActions.openPanel, { name: t.panels.fonts })}"]`,
      );
    const panels = () => document.querySelectorAll<HTMLElement>('.mg-fonts-panel');

    it('图标条里有字体面板；菜单“窗口 > 字体”把它做成右下组里的一个标签打开，图标条里不再列它；在最前面时再点就关掉', async () => {
      const { store, restore } = await mountTextTool('doc', fontsHost());
      try {
        expect(store.getState().collapsedPanels).toContain('fonts');
        expect(stripButton()).not.toBeNull();
        expect(panels()).toHaveLength(0);

        chooseWindowMenu(t.panels.fonts);
        await settle();
        expect(panels()).toHaveLength(1);
        expect(store.getState().collapsedPanels).not.toContain('fonts');
        expect(stripButton()).toBeNull();
        // 和图层、页面、历史记录在同一个组里（组里的标签头列着它们）
        const tabs = panels()[0]!.closest('.dv-groupview')!.textContent ?? '';
        expect(tabs).toContain(t.panels.fonts);
        expect(tabs).toContain(t.panels.layers);
        // 面板挂上就开始查，列出这份文档用到的字体
        expect(document.querySelectorAll('.mg-fonts-row')).toHaveLength(1);
        expect(document.querySelector('.mg-fonts-summary')?.textContent).toBe(
          '共 1 款字体，1 款缺失',
        );

        chooseWindowMenu(t.panels.fonts);
        await settle();
        expect(panels()).toHaveLength(0);
        chooseWindowMenu(t.panels.fonts);
        await settle();
        expect(panels()).toHaveLength(1);
      } finally {
        restore();
      }
    });

    it('点图标条里的字体图标：和菜单一样，做成右下组里的标签', async () => {
      const { store, restore } = await mountTextTool('doc', fontsHost());
      try {
        act(() => stripButton()!.click());
        await settle();
        expect(panels()).toHaveLength(1);
        expect(store.getState().collapsedPanels).not.toContain('fonts');
        expect(panels()[0]!.closest('.dv-groupview')!.textContent).toContain(t.panels.layers);
      } finally {
        restore();
      }
    });

    it('点图标条里的信息图标：同样做成右下组里的标签，不在右边另开一列', async () => {
      const { store, restore } = await mountTextTool('doc', fontsHost());
      try {
        const groups = document.querySelectorAll('.dv-groupview').length;
        const name = format(t.panelActions.openPanel, { name: t.panels.info });
        const icon = document.querySelector<HTMLButtonElement>(
          `.mg-strip-btn[aria-label="${name}"]`,
        );
        act(() => icon!.click());
        await settle();
        const panel = document.querySelector('.mg-info');
        expect(panel!.closest('.dv-groupview')!.textContent).toContain(t.panels.layers);
        expect(document.querySelectorAll('.dv-groupview')).toHaveLength(groups);
        expect(store.getState().collapsedPanels).not.toContain('info');
      } finally {
        restore();
      }
    });

    it('模拟文档（宿主不认得）：打开字体面板说看不到字体', async () => {
      const { restore } = await mountTextTool('doc', undefined);
      try {
        chooseWindowMenu(t.panels.fonts);
        await settle();
        expect(panels()).toHaveLength(1);
        expect(panels()[0]!.querySelector('.mg-fonts-unavailable')?.textContent).toBe(
          t.fonts.unavailable,
        );
      } finally {
        restore();
      }
    });
  });
});

describe('外壳：删除骑缝章的分片', () => {
  // 工作台里的画布接的是全局的 store，所以这一组也用它；每个用例做完把开着的文档关掉
  afterEach(() => {
    act(() => {
      for (const id of [...editorStore.getState().documentOrder]) {
        editorStore.getState().closeDocument(id);
      }
    });
  });

  const box = { x: 20, y: 20, width: 30, height: 40 };
  const part = (id: string, index: number): PageObject => ({
    id,
    type: 'image',
    name: '公章.png',
    bbox: box,
    image: {
      kind: 'seal',
      name: '公章.png',
      pixelWidth: 10,
      pixelHeight: 10,
      dpi: 72,
      seam: { group: 'seam-1', index, count: 3 },
    },
  });

  /** 开着一份有一个框和两条骑缝章分片的文档；`calls` 是交给修改入口的删除 */
  async function mountSeamDocument() {
    const calls: (readonly unknown[])[] = [];
    // 属性面板选中一个对象时会问修改入口要颜色，所以别的方法也要有
    const editor: DocumentEditor = {
      transformObjects: () => undefined,
      deleteObjects: (...args: readonly unknown[]) => {
        calls.push(args);
      },
      placeComponent: () => undefined,
      updateComponent: () => undefined,
      readText: () => Promise.resolve(null),
      setText: () => undefined,
      readStyle: () => Promise.resolve({ fill: null, stroke: null }),
      setFill: () => undefined,
      reorder: () => undefined,
      undo: () => undefined,
      redo: () => undefined,
      jumpHistory: () => undefined,
    };
    const store = editorStore;
    store.getState().openDocument({
      id: 'doc',
      name: '合同.pdf',
      dirty: false,
      version: 0,
      pages: [
        {
          index: 0,
          width: 600,
          height: 800,
          objects: [{ id: 'a', type: 'path', name: '框', bbox: box }, part('s1', 1), part('s2', 2)],
        },
      ],
    });
    // 瓦片一直“在画”、不真的画：jsdom 里没有 OffscreenCanvas，模拟来源会往控制台报错
    const tiles: TileProvider = { renderTile: () => new Promise(() => undefined) };
    await mount({
      host: {
        ...hostWith(undefined, ['doc']),
        documentEditor: () => editor,
        tileProvider: () => tiles,
      },
      store,
    });
    await settle();
    const select = (...ids: string[]) => act(() => store.getState().setSelection('doc', ids));
    const pressDelete = () =>
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }),
        );
      });
    const dialog = () =>
      document.querySelector<HTMLElement>(
        `[role="alertdialog"][aria-label="${t.seam.delete.title}"]`,
      );
    const click = (selector: string) =>
      act(() => document.querySelector<HTMLButtonElement>(selector)!.click());
    return { store, calls, select, pressDelete, dialog, click };
  }

  it('Delete 键删分片：不马上删，弹出确认框，三个按钮；“全部删除”带 withSeamGroup 交给修改入口，框关掉', async () => {
    const { store, calls, select, pressDelete, dialog, click } = await mountSeamDocument();
    select('s1');
    pressDelete();
    expect(dialog()).not.toBeNull();
    expect(calls).toEqual([]);
    expect(dialog()!.textContent).toContain(t.seam.delete.one);
    expect([...dialog()!.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
      t.seam.delete.all,
      t.seam.delete.only,
      t.seam.delete.cancel,
    ]);

    click('.mg-seam-delete-all');
    expect(calls).toEqual([[['s1'], { withSeamGroup: true }]]);
    expect(dialog()).toBeNull();
    expect(store.getState().seamDeleteQuestion).toBeNull();
  });

  it('“只删这一条”：和平常的删除一样，不带别的参数', async () => {
    const { calls, select, pressDelete, dialog, click } = await mountSeamDocument();
    select('s2');
    pressDelete();
    click('.mg-seam-delete-only');
    expect(calls).toEqual([[['s2']]]);
    expect(dialog()).toBeNull();
  });

  it('取消和 Esc：什么也不删，框关掉；选中的还是那一条，再按 Delete 又会问', async () => {
    const { store, calls, select, pressDelete, dialog, click } = await mountSeamDocument();
    select('s1');
    pressDelete();
    click('.mg-seam-delete-cancel');
    expect(dialog()).toBeNull();
    expect(calls).toEqual([]);
    expect(store.getState().documents.doc!.selection).toEqual(['s1']);

    pressDelete();
    expect(dialog()).not.toBeNull();
    act(() => {
      document
        .querySelector('.mg-seam-delete-all')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();
    expect(calls).toEqual([]);
    pressDelete();
    expect(dialog()).not.toBeNull();
  });

  it('选中的不是分片：照旧马上删，不问', async () => {
    const { calls, select, pressDelete, dialog } = await mountSeamDocument();
    select('a');
    pressDelete();
    expect(dialog()).toBeNull();
    expect(calls).toEqual([[['a']]]);
  });

  it('分片和别的对象一起选中：框里补一句别的对象会一起删，第二个按钮写“只删选中的”，全删时一起交出去', async () => {
    const { calls, select, pressDelete, dialog, click } = await mountSeamDocument();
    select('a', 's1');
    pressDelete();
    expect(dialog()!.textContent).toContain(t.seam.delete.others);
    expect(document.querySelector('.mg-seam-delete-only')?.textContent).toBe(
      t.seam.delete.onlySelected,
    );
    click('.mg-seam-delete-all');
    expect(calls).toHaveLength(1);
    expect([...(calls[0]![0] as string[])].sort()).toEqual(['a', 's1']);
    expect(calls[0]![1]).toEqual({ withSeamGroup: true });
  });

  it('框开着时文档被关掉：框跟着没有，不会删到别的文档', async () => {
    const { store, calls, select, pressDelete, dialog } = await mountSeamDocument();
    select('s1');
    pressDelete();
    expect(dialog()).not.toBeNull();
    act(() => store.getState().closeDocument('doc'));
    expect(dialog()).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('外壳：拆开内容组', () => {
  // 工作台里的画布接的是全局的 store，所以这一组也用它；每个用例做完把开着的文档关掉
  afterEach(() => {
    act(() => {
      for (const id of [...editorStore.getState().documentOrder]) {
        editorStore.getState().closeDocument(id);
      }
    });
    editorStore.getState().setStatusMessage(null);
  });

  const box = { x: 20, y: 20, width: 30, height: 40 };

  /** 开着一份有一个内容组和一个路径的文档；`explodes` 是交给修改入口的拆开 */
  async function mountFormDocument() {
    const explodes: string[] = [];
    const editor: DocumentEditor = {
      transformObjects: () => undefined,
      deleteObjects: () => undefined,
      placeComponent: () => undefined,
      updateComponent: () => undefined,
      readText: () => Promise.resolve(null),
      setText: () => undefined,
      readStyle: () => Promise.resolve({ fill: null, stroke: null }),
      setFill: () => undefined,
      explodeForm: (id) => {
        explodes.push(id);
      },
      reorder: () => undefined,
      undo: () => undefined,
      redo: () => undefined,
      jumpHistory: () => undefined,
    };
    const store = editorStore;
    store.getState().openDocument({
      id: 'doc',
      name: '合同.pdf',
      dirty: false,
      version: 0,
      pages: [
        {
          index: 0,
          width: 600,
          height: 800,
          objects: [
            { id: 'f1', type: 'form', name: '内容组 1', bbox: box },
            { id: 'a', type: 'path', name: '框', bbox: box },
          ],
        },
      ],
    });
    // 瓦片一直“在画”、不真的画：jsdom 里没有 OffscreenCanvas，模拟来源会往控制台报错
    const tiles: TileProvider = { renderTile: () => new Promise(() => undefined) };
    await mount({
      host: {
        ...hostWith(undefined, ['doc']),
        documentEditor: () => editor,
        tileProvider: () => tiles,
      },
      store,
    });
    await settle();
    const select = (...ids: string[]) => act(() => store.getState().setSelection('doc', ids));
    /** 打开“对象”菜单（开着就不再点，再点会收起），返回里面的“拆开内容组” */
    const menuItem = () => {
      const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
        (button) => button.textContent === t.menu.object,
      )!;
      if (!document.querySelector('.mg-menu-popup')) act(() => menu.click());
      return [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
        (button) => button.querySelector('.mg-menu-label')?.textContent === t.menuItems.explodeForm,
      )!;
    };
    return { store, explodes, select, menuItem };
  }

  it('选中内容组，点“对象 > 拆开内容组”：交给修改入口拆开，状态栏说正在拆开', async () => {
    const { store, explodes, select, menuItem } = await mountFormDocument();
    select('f1');
    const item = menuItem();
    expect(item.disabled).toBe(false);
    act(() => item.click());
    expect(explodes).toEqual(['f1']);
    expect(store.getState().statusMessage?.text).toBe(t.form.exploding);
  });

  it('没选中、选的不是内容组：菜单项是灰的', async () => {
    const { explodes, select, menuItem } = await mountFormDocument();
    expect(menuItem().disabled).toBe(true);
    select('a');
    expect(menuItem().disabled).toBe(true);
    act(() => menuItem().click());
    expect(explodes).toEqual([]);
  });

  it('属性面板里的“拆开内容组”按钮：选中内容组时有，点了拆开；选中路径时没有', async () => {
    const { explodes, select } = await mountFormDocument();
    const button = () => document.querySelector<HTMLButtonElement>('.mg-props-action');
    select('a');
    expect(button()).toBeNull();
    select('f1');
    expect(button()?.textContent).toBe(t.menuItems.explodeForm);
    act(() => button()!.click());
    expect(explodes).toEqual(['f1']);
  });
});

describe('外壳：关于和诊断包', () => {
  const diagnosticsFor = (previews: (string | null)[], exports: (string | null)[]) => ({
    about: () =>
      Promise.resolve({
        name: 'MagPDF',
        version: '2.0.1',
        pdfium: '7001',
        copyright: 'MagPDF',
      }),
    thirdPartyLicenses: () => Promise.resolve<string | null>('许可全文'),
    preview: (documentId: string | null) => {
      previews.push(documentId);
      return Promise.resolve({
        items: [{ name: '运行日志', detail: '1 个文件', bytes: 2048 }],
        ...(documentId ? { document: { attachable: true, bytes: 4096 } } : {}),
      });
    },
    export: (attachDocumentId: string | null) => {
      exports.push(attachDocumentId);
      return Promise.resolve({ saved: true, bytes: 5 * 1024 });
    },
    reveal: () => Promise.resolve(),
  });

  /** 点开帮助菜单里的一项。 */
  async function chooseHelp(label: string) {
    const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.help,
    )!;
    act(() => menu.click());
    const entry = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
      (button) => button.querySelector('.mg-menu-label')?.textContent === label,
    )!;
    act(() => entry.click());
    await settle();
  }

  it('没有宿主（浏览器里看界面）：“关于 MagPDF”用替身，说是界面预览，没有第三方许可；导出诊断包灰着', async () => {
    await mount({ host: undefined, store: createEditorStore() });
    await chooseHelp(t.menuItems.about);
    const dialog = document.querySelector('.mg-about-dialog')!;
    expect(dialog.textContent).toContain(t.about.previewVersion);
    expect(dialog.textContent).not.toContain('PDFium');
    const licenses = [...dialog.querySelectorAll('button')].find(
      (button) => button.textContent === t.about.licenses,
    )!;
    act(() => licenses.click());
    await settle();
    expect(dialog.textContent).toContain('安装版里才有');
    const close = [...dialog.querySelectorAll('button')].find(
      (button) => button.textContent === t.about.close,
    )!;
    act(() => close.click());
    expect(document.querySelector('.mg-about-dialog')).toBeNull();
    const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.help,
    )!;
    act(() => menu.click());
    const diagnostics = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
      (button) => button.querySelector('.mg-menu-label')?.textContent === t.menuItems.diagnostics,
    )!;
    expect(diagnostics.disabled).toBe(true);
  });

  it('宿主有诊断包：“关于”显示宿主给的版本', async () => {
    const host = { ...hostWith(undefined, []), diagnostics: diagnosticsFor([], []) };
    await mount({ host, store: createEditorStore() });
    await chooseHelp(t.menuItems.about);
    const dialog = document.querySelector('.mg-about-dialog')!;
    expect(dialog.textContent).toContain('2.0.1');
    expect(dialog.textContent).toContain(format(t.about.pdfium, { version: '7001' }));
  });

  it('导出诊断包：把当前的引擎文档带进去，勾上附文档并导出，状态栏说一声', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    const previews: (string | null)[] = [];
    const exports: (string | null)[] = [];
    const host = {
      ...hostWith(undefined, ['engine-1']),
      diagnostics: diagnosticsFor(previews, exports),
    };
    await mount({ host, store });
    await chooseHelp(t.menuItems.diagnostics);
    const dialog = document.querySelector('.mg-diagnostics-dialog')!;
    expect(previews).toEqual(['engine-1']);
    expect(dialog.textContent).toContain('不含你的文档内容和文件名');
    act(() => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    const exportButton = [...dialog.querySelectorAll('button')].find(
      (button) => button.textContent === t.diagnostics.export,
    )!;
    act(() => exportButton.click());
    await settle();
    expect(exports).toEqual(['engine-1']);
    expect(store.getState().statusMessage?.text).toBe(
      format(t.diagnostics.saved, { size: '5 KB' }),
    );
    const finish = [...dialog.querySelectorAll('button')].find(
      (button) => button.textContent === t.diagnostics.finish,
    )!;
    act(() => finish.click());
    expect(document.querySelector('.mg-diagnostics-dialog')).toBeNull();
  });

  it('当前文档是模拟的（宿主不认得）：不带文档 id，没法附上', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('mock-1'));
    const previews: (string | null)[] = [];
    const host = { ...hostWith(undefined, []), diagnostics: diagnosticsFor(previews, []) };
    await mount({ host, store });
    await chooseHelp(t.menuItems.diagnostics);
    expect(previews).toEqual([null]);
    const checkbox = document.querySelector<HTMLInputElement>(
      '.mg-diagnostics-dialog input[type="checkbox"]',
    )!;
    expect(checkbox.disabled).toBe(true);
  });

  it('文档有没保存的修改：勾上“附上当前文档”时说附的是上次保存的样子', async () => {
    const store = createEditorStore();
    store.getState().openDocument({ ...snapshot('engine-1'), dirty: true });
    const host = { ...hostWith(undefined, ['engine-1']), diagnostics: diagnosticsFor([], []) };
    await mount({ host, store });
    await chooseHelp(t.menuItems.diagnostics);
    const dialog = document.querySelector('.mg-diagnostics-dialog')!;
    act(() => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(dialog.textContent).toContain(t.diagnostics.attachUnsaved);
  });
});

describe('外壳：新建套打模板', () => {
  const BASE: OverlayBase = {
    name: '提单.pdf',
    first: {
      pageCount: 1,
      page: 0,
      pageWidth: 600,
      pageHeight: 800,
      sizeGuessed: false,
      width: 6,
      height: 8,
      png: 'AAAA',
    },
  };

  function overlayHost(pick: () => Promise<OverlayBase | null>) {
    const cuts: OverlayBaseCut[] = [];
    const overlay: OverlayHost = {
      pickBase: pick,
      basePage: () => Promise.reject(new Error('这个用例用不到')),
      create: (cut) => {
        cuts.push(cut);
        return Promise.resolve();
      },
    };
    return { overlay, cuts };
  }

  /** 点开“文件”菜单里的“新建套打模板…”。 */
  async function chooseNewOverlay() {
    const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.file,
    )!;
    act(() => menu.click());
    const entry = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
      (button) => button.querySelector('.mg-menu-label')?.textContent === t.menuItems.newOverlay,
    )!;
    act(() => entry.click());
    await settle();
  }

  const overlayDialog = () => document.querySelector('.mg-overlay-dialog');

  it('正在编辑的文字先提交，选好底图弹出对话框；建好之后展开组件面板、状态栏说底图不打印', async () => {
    const store = createEditorStore();
    store.getState().openDocument(snapshot('engine-1'));
    const { overlay, cuts } = overlayHost(() => Promise.resolve(BASE));
    await mount({ host: { ...hostWith(undefined, ['engine-1']), overlay }, store });
    act(() => store.getState().setComponentPanelMode('collapsed'));
    const commit = vi.fn();
    canvasRegistry.set('engine-1', { commitTextEdit: commit } as unknown as CanvasController);

    await chooseNewOverlay();
    canvasRegistry.delete('engine-1');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(overlayDialog()?.textContent).toContain('提单.pdf');

    const create = overlayDialog()!.querySelector<HTMLButtonElement>(
      '.mg-overlay-actions button[type="submit"]',
    )!;
    act(() => create.click());
    await settle();
    expect(cuts).toEqual([{ page: 0, crop: [0, 0, 600, 800], scale: 1 }]);
    expect(overlayDialog()).toBeNull();
    expect(store.getState().componentPanelMode).toBe('expanded');
    expect(store.getState().statusMessage?.text).toBe(t.overlay.created);
  });

  it('在系统对话框里取消什么也不弹；文件读不了时弹出原因', async () => {
    let answer: () => Promise<OverlayBase | null> = () => Promise.resolve(null);
    const { overlay } = overlayHost(() => answer());
    await mount({ host: { ...hostWith(undefined, []), overlay }, store: createEditorStore() });
    await chooseNewOverlay();
    expect(overlayDialog()).toBeNull();
    expect(document.querySelector('.mg-notice')).toBeNull();

    const reason = '这份 PDF 设了打开密码，不能当底图';
    answer = () => Promise.reject({ code: 2002, message: reason });
    await chooseNewOverlay();
    expect(overlayDialog()).toBeNull();
    expect(document.querySelector('.mg-notice-message')?.textContent).toBe(reason);
  });

  it('系统对话框还没返回时再点菜单，不会开第二个', async () => {
    let picks = 0;
    const { overlay } = overlayHost(() => {
      picks++;
      return new Promise<OverlayBase | null>(() => undefined);
    });
    await mount({ host: { ...hostWith(undefined, []), overlay }, store: createEditorStore() });
    await chooseNewOverlay();
    await chooseNewOverlay();
    expect(picks).toBe(1);
  });
});
