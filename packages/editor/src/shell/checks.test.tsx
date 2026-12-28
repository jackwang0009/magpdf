// @vitest-environment jsdom
// 条码检查结果、编号检查、解散组件在界面上的样子和入口。
import { METHOD } from '@magpdf/protocol';
import type { BarcodeRead, BarcodeReadProblem } from '@magpdf/protocol';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { attachChecks, flush, FOUND_QR } from '../engine/checksFixture';
import { format, t } from '../i18n';
import { readStamp } from '../store/barcodeReads';
import { editorStore } from '../store/editorStore';
import { numberPageKey, numberStamp } from '../store/numberCheck';
import { CanvasContextMenu } from './CanvasContextMenu';
import { EditorHostContext } from './editorHost';
import type { EditorHost } from './editorHost';
import { MenuBar } from './MenuBar';
import { InfoPanel } from './panels/InfoPanel';
import { LayersPanel } from './panels/LayersPanel';
import { PropertiesPanel } from './panels/PropertiesPanel';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let dispose: (() => void) | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  for (const id of Object.keys(editorStore.getState().documents)) {
    editorStore.getState().closeDocument(id);
  }
  dispose?.();
  dispose = null;
  editorStore.getState().setViewAids({ markNumbers: true });
  editorStore.getState().setStatusMessage(null);
  editorStore.getState().dropPermissionResume();
  vi.restoreAllMocks();
});

/** 在全局的 store 里接进假引擎的那份文档。 */
async function attach(options: Parameters<typeof attachChecks>[0] = {}) {
  const fixture = await attachChecks({ ...options, store: editorStore });
  dispose = () => fixture.session.dispose();
  return fixture;
}

function render(element: ReactNode, host: EditorHost): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={{ run: () => undefined } as unknown as ShellCommands}>
        <EditorHostContext.Provider value={host}>{element}</EditorHostContext.Provider>
      </ShellContext.Provider>,
    ),
  );
  return container;
}

const settle = () => act(async () => flush());

function select(...ids: string[]) {
  act(() => editorStore.getState().setSelection(editorStore.getState().activeDocumentId!, ids));
}

/** 直接记下读条码的结果（监视选区那一段在 store/barcodeReads.test.ts 里测）。 */
function read(id: string, result: Partial<BarcodeRead>) {
  const state = editorStore.getState();
  const documentId = state.activeDocumentId!;
  const stamp = readStamp(state.documents[documentId]!, id)!;
  act(() =>
    state.setBarcodeRead(documentId, id, {
      stamp,
      result: { version: 0, barcodes: [], ...result },
    }),
  );
}

const lines = (view: HTMLElement, selector = '.mg-check-line') =>
  [...view.querySelectorAll(selector)].map((line) => line.textContent?.trim());

describe('属性面板：条码检查结果', () => {
  it('条码组件：先是“正在检查…”，全过两行绿勾，有问题一条一行（红的、黄的）', async () => {
    const { host } = await attach();
    select('p0-1');
    const view = render(<PropertiesPanel />, host);
    const status = () => view.querySelector('.mg-barcode-checks[role="status"]')!;
    expect(status().textContent).toBe(t.barcodeRead.checking);

    read('p0-1', { checks: [] });
    expect(lines(view, '.mg-barcode-checks .mg-check-line')).toEqual([
      `${t.barcodeRead.passed} ${t.properties.readbackPassed}`,
      `${t.barcodeRead.passed} ${t.properties.sizeChecksPassed}`,
    ]);
    expect(status().querySelector('svg[role="img"] title')!.textContent).toBe(t.barcodeRead.passed);

    const problems: BarcodeReadProblem[] = [
      { kind: 'mismatch' },
      { kind: 'smallModule', moduleMm: 0.2, recommendedMm: 0.264 },
    ];
    read('p0-1', { checks: problems });
    expect(status().querySelector('.mg-bad')!.textContent).toContain(
      t.barcodeRead.problems.mismatch,
    );
    const warning = status().querySelector('.mg-warn')!;
    expect(warning.textContent).toContain(
      format(t.barcodeCheck.problems.smallModule, { module: '0.20', recommended: '0.26' }),
    );
    expect(warning.querySelector('title')!.textContent).toBe(t.barcodeRead.warning);
  });

  it('别的对象：读到了才出“条码”一节，有码制、内容、问题，“复制”写进剪贴板', async () => {
    const { host } = await attach();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    select('p0-3');
    const view = render(<PropertiesPanel />, host);
    await settle();
    const heading = () =>
      [...view.querySelectorAll('h3')].find((h) => h.textContent === t.barcodeRead.section);
    expect(heading()).toBeUndefined();

    read('p0-3', {
      barcodes: [{ symbology: 'qrCode', text: FOUND_QR, problems: [{ kind: 'color' }] }],
    });
    const section = heading()!.closest('section')!;
    expect(section.textContent).toContain(t.barcodeCheck.symbologies.qrCode);
    expect(section.querySelector('.mg-barcode-content')!.textContent).toBe(FOUND_QR);
    expect(section.querySelector('[role="status"] .mg-warn')!.textContent).toContain(
      t.barcodeRead.problems.color,
    );
    const copy = [...section.querySelectorAll('button')].find(
      (button) => button.textContent === t.barcodeRead.copy,
    )!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith(FOUND_QR);
    expect(editorStore.getState().statusMessage?.text).toBe(t.barcodeRead.copied);
  });

  it('不许复制的文档：点“复制”弹权限密码框，不写剪贴板', async () => {
    const { host } = await attach({
      protection: {
        permissions: { modify: true, assemble: true, copy: false, print: 'full' },
        ownerPassword: 'x',
      },
    });
    const writeText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    select('p0-3');
    const view = render(<PropertiesPanel />, host);
    await settle();
    read('p0-3', { barcodes: [{ symbology: 'code128', text: 'A1', problems: [] }] });
    const copy = [...view.querySelectorAll('button')].find(
      (button) => button.textContent === t.barcodeRead.copy,
    )!;
    act(() => copy.click());
    expect(writeText).not.toHaveBeenCalled();
    expect(editorStore.getState().permissionRequest?.need).toBe('copy');
  });

  it('引擎没有这个功能：什么也不显示', async () => {
    const { host } = await attach();
    select('p0-1');
    const view = render(<PropertiesPanel />, host);
    act(() => editorStore.getState().setBarcodeReadOff(editorStore.getState().activeDocumentId!));
    expect(view.querySelector('.mg-barcode-checks')).toBeNull();
  });
});

describe('图层面板：条码问题的标记', () => {
  it('只标查过、有问题的那一行：错误红圆点，提醒黄三角', async () => {
    const { host } = await attach();
    const view = render(<LayersPanel />, host);
    expect(view.querySelector('.mg-layer-mark')).toBeNull();
    read('p0-1', { checks: [{ kind: 'unreadable' }] });
    read('p0-3', {
      barcodes: [{ symbology: 'qrCode', text: FOUND_QR, problems: [{ kind: 'color' }] }],
    });
    const marks = [...view.querySelectorAll('.mg-layer-mark')];
    expect(marks).toHaveLength(2);
    const error = view.querySelector('.mg-layer-mark.mg-bad')!;
    expect(error.getAttribute('role')).toBe('img');
    expect(error.getAttribute('aria-label')).toBe(
      format(t.barcodeRead.mark, { problems: t.barcodeRead.problems.unreadable }),
    );
    expect(view.querySelector('.mg-layer-mark.mg-warn title')!.textContent).toContain(
      t.barcodeRead.problems.color,
    );
    read('p0-1', { checks: [] });
    expect(view.querySelectorAll('.mg-layer-mark')).toHaveLength(1);
  });
});

describe('信息面板：编号检查', () => {
  it('进度、结果列表、开关；点一条跳过去选中那一行字', async () => {
    const { host, editor, engine } = await attach();
    const view = render(<InfoPanel />, host);
    const section = () => view.querySelector<HTMLElement>('.mg-number-check')!;
    expect(section().textContent).toContain(format(t.numberCheck.scanning, { done: 0, total: 3 }));
    for (const index of [0, 1, 2]) {
      const result = await editor.checkNumbers!(index);
      const state = editorStore.getState();
      const doc = state.documents[state.activeDocumentId!]!;
      const page = doc.snapshot.pages[index]!;
      act(() =>
        state.setNumberPage(doc.snapshot.id, numberPageKey(page), {
          stamp: numberStamp(doc, index),
          numbers: result!.numbers,
        }),
      );
    }
    expect(section().textContent).not.toContain('已查');
    const items = [...section().querySelectorAll<HTMLButtonElement>('.mg-number-list button')];
    expect(items.map((item) => item.textContent)).toEqual([
      '第 1 页：箱号 CSQU3054380，校验位应为 3',
      '第 1 页：空运单号 160-12345670，校验位应为 5',
    ]);
    const toggle = section().querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(toggle.checked).toBe(true);
    act(() => toggle.click());
    expect(editorStore.getState().viewAids.markNumbers).toBe(false);

    await act(async () => items[1]!.click());
    await settle();
    expect(engine.transport.sent(METHOD.TEXT_LINE)).toHaveLength(1);
    const state = editorStore.getState();
    expect(state.documents[state.activeDocumentId!]!.selection).toEqual(['p0-5']);
  });

  it('查完一个也没有：说没有发现', async () => {
    const { host } = await attach();
    const view = render(<InfoPanel />, host);
    const state = editorStore.getState();
    const doc = state.documents[state.activeDocumentId!]!;
    act(() => {
      doc.snapshot.pages.forEach((page, index) => {
        const stamp = numberStamp(doc, index);
        state.setNumberPage(doc.snapshot.id, numberPageKey(page), { stamp, numbers: [] });
      });
    });
    expect(view.querySelector('.mg-number-check [role="status"]')!.textContent).toBe(
      t.numberCheck.none,
    );
  });
});

/** 打开“编辑”菜单。 */
function editMenu(host: EditorHost) {
  const view = render(<MenuBar workspace="freight" showRulers showFrameStats={false} />, host);
  const edit = [...view.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === t.menu.edit,
  )!;
  act(() => edit.click());
  return () =>
    [...view.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
      (button) => button.querySelector('.mg-menu-label')?.textContent === t.menuItems.dissolve,
    );
}

const menuItem = (label: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (button) => button.textContent === label,
  );

describe('“解散组件”的入口', () => {
  it('编辑菜单：选中的里有组件才出现；做不了时灰着写原因', async () => {
    const { host } = await attach();
    select('p0-4');
    const item = editMenu(host);
    expect(item()).toBeUndefined();
    select('p0-1', 'p0-4');
    expect(item()!.disabled).toBe(false);
    // 锁定的会从选区里拿掉；图层面板里能再选中它
    act(() =>
      editorStore.getState().setLocked(editorStore.getState().activeDocumentId!, ['p0-1'], true),
    );
    select('p0-1', 'p0-4');
    expect(item()!.disabled).toBe(true);
    expect(item()!.title).toBe(`${t.commandHints['object.dissolve']}\n${t.dissolve.locked}`);
  });

  it('画布右键：有组件才有这一项，点了执行命令', async () => {
    const { host, editor } = await attach();
    const run = vi.fn();
    const menu = () => {
      const state = editorStore.getState();
      const doc = state.documents[state.activeDocumentId!]!;
      return (
        <CanvasContextMenu
          store={editorStore}
          menu={{ documentId: doc.snapshot.id, x: 10, y: 10 }}
          doc={doc}
          editor={editor}
          canExport={false}
          canExportOriginal={false}
          run={run}
          paste={() => undefined}
          openPanel={() => undefined}
        />
      );
    };
    select('p0-3');
    render(menu(), host);
    expect(menuItem(t.menuItems.dissolve)).toBeUndefined();
    select('p0-2');
    act(() => root!.render(menu()));
    act(() => menuItem(t.menuItems.dissolve)!.click());
    expect(run).toHaveBeenCalledWith('object.dissolve');
  });

  it('图层右键：有组件才有这一项，点了解散', async () => {
    const { host, engine } = await attach();
    const view = render(<LayersPanel />, host);
    const open = (li: Element) =>
      act(() => li.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    const rows = [...view.querySelectorAll<HTMLLIElement>('.mg-layers li')];
    expect(rows).toHaveLength(5);
    // 从上到下：5、4、3（图片）、2（日期）、1（Code 128）
    open(rows[2]!);
    expect(menuItem(t.menuItems.dissolve)).toBeUndefined();
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    open(rows[3]!);
    act(() => menuItem(t.menuItems.dissolve)!.click());
    await settle();
    expect(engine.transport.sent(METHOD.COMP_DISSOLVE)).toEqual([
      { docId: 1, baseVersion: 0, ids: [2] },
    ]);
    expect(editorStore.getState().statusMessage?.text).toBe(
      format(t.dissolve.done, { n: 1, undo: '，Ctrl+Z 撤销' }),
    );
  });
});
