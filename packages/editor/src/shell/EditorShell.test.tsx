// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { CheckedBarcode, PrinterCapabilities, PrinterInfo } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { canvasRegistry } from '../canvas/canvasController';
import type { CanvasController } from '../canvas/canvasController';
import type { DocumentEditor } from '../document/documentEditor';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import type { EditorStore } from '../store/editorStore';
import { summarizeChecks } from './barcodeCheck';
import { EditorShell } from './EditorShell';
import type {
  BarcodeIssueReport,
  EditorHost,
  NewDocumentSource,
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
      { ok: true, page: 1, barcodes: [barcodeOf('AAA')] },
      { ok: true, page: 3, barcodes: [barcodeOf('BBB'), barcodeOf('OK', { problems: [] })] },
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
    pageCount: 2,
    pageWidth: 283.46,
    pageHeight: 283.46,
    thumbnail: null,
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
});
