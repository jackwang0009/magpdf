// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { DiagnosticsExportResult, DiagnosticsPreview } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { format, t } from '../i18n';
import { DiagnosticsDialog } from './DiagnosticsDialog';
import type { DiagnosticsHost } from './editorHost';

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

const PREVIEW: DiagnosticsPreview = {
  items: [
    { name: '说明', detail: '1 个文件', bytes: 600 },
    { name: '系统信息', detail: '1 个文件', bytes: 1800 },
    { name: '运行日志', detail: '3 个文件', bytes: 2 * 1024 * 1024 },
    { name: '崩溃转储', detail: '没有', bytes: 0 },
  ],
  document: { attachable: true, bytes: 3 * 1024 * 1024 },
};

interface Calls {
  readonly previews: (string | null)[];
  readonly exports: (string | null)[];
  reveals: number;
  readonly exported: DiagnosticsExportResult[];
  closed: number;
}

function setup(
  options: {
    preview?: DiagnosticsPreview | Error;
    result?: DiagnosticsExportResult | Error;
    documentId?: string | null;
    unsaved?: boolean;
    reveal?: () => Promise<void>;
  } = {},
) {
  const calls: Calls = { previews: [], exports: [], reveals: 0, exported: [], closed: 0 };
  const preview = options.preview ?? PREVIEW;
  const result = options.result ?? { saved: true, bytes: 123_456 };
  const host: DiagnosticsHost = {
    about: () => Promise.reject(new Error('用不到')),
    thirdPartyLicenses: () => Promise.resolve(null),
    preview: (documentId) => {
      calls.previews.push(documentId);
      return preview instanceof Error ? Promise.reject(preview) : Promise.resolve(preview);
    },
    export: (attach) => {
      calls.exports.push(attach);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    reveal:
      options.reveal ??
      (() => {
        calls.reveals++;
        return Promise.resolve();
      }),
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <DiagnosticsDialog
        host={host}
        documentId={options.documentId === undefined ? 'doc-1' : options.documentId}
        unsaved={options.unsaved ?? false}
        onExported={(next) => calls.exported.push(next)}
        onClose={() => calls.closed++}
      />,
    ),
  );
  const view = container;
  const button = (text: string) => {
    const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  const checkbox = () => view.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  return { view, button, checkbox, calls };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('导出诊断包对话框', () => {
  it('列出诊断包里有什么、各多大，并说明不含文档内容和文件名', async () => {
    const { view, calls } = setup();
    expect(calls.previews).toEqual(['doc-1']);
    expect(view.textContent).toContain(t.diagnostics.loading);
    await settle();
    expect(view.textContent).toContain('不含你的文档内容和文件名');
    const rows = [...view.querySelectorAll('.mg-diagnostics-items tr')].map((row) =>
      [...row.querySelectorAll('td')].map((cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ['说明', '1 个文件', '600 字节'],
      ['系统信息', '1 个文件', '2 KB'],
      ['运行日志', '3 个文件', '2.0 MB'],
      ['崩溃转储', '没有', '0 字节'],
    ]);
  });

  it('“附上当前文档”默认不勾；勾上才说里面有文档的全部内容，不勾时导出不附', async () => {
    const { view, button, checkbox, calls } = setup();
    await settle();
    expect(checkbox().checked).toBe(false);
    expect(checkbox().disabled).toBe(false);
    expect(view.textContent).not.toContain(t.diagnostics.attachWarning);
    act(() => button(t.diagnostics.export).click());
    await settle();
    expect(calls.exports).toEqual([null]);
  });

  it('勾上：说里面有这份文档的全部内容，导出时附上它', async () => {
    const { view, button, checkbox, calls } = setup();
    await settle();
    act(() => checkbox().click());
    expect(checkbox().checked).toBe(true);
    expect(view.textContent).toContain(t.diagnostics.attachWarning);
    expect(view.textContent).toContain('全部内容');
    expect(view.textContent).not.toContain(t.diagnostics.attachUnsaved);
    act(() => button(t.diagnostics.export).click());
    await settle();
    expect(calls.exports).toEqual(['doc-1']);
  });

  it('文档有没保存的修改：勾上时说附的是上次保存的样子', async () => {
    const { view, checkbox } = setup({ unsaved: true });
    await settle();
    expect(view.textContent).not.toContain(t.diagnostics.attachUnsaved);
    act(() => checkbox().click());
    expect(view.textContent).toContain(t.diagnostics.attachUnsaved);
    expect(view.textContent).toContain('上次保存');
  });

  it('从没存过盘的新文档附不了：框灰着，说明原因，导出不附', async () => {
    const reason = '这份文档还没有保存过，磁盘上没有它的文件，没法附上。';
    const { view, button, checkbox, calls } = setup({
      preview: { items: PREVIEW.items, document: { attachable: false, reason, bytes: 0 } },
    });
    await settle();
    expect(checkbox().disabled).toBe(true);
    expect(checkbox().checked).toBe(false);
    expect(view.textContent).toContain(reason);
    // 停在灰着的框上也说这一句
    expect(checkbox().title).toBe(reason);
    act(() => button(t.diagnostics.export).click());
    await settle();
    expect(calls.exports).toEqual([null]);
  });

  it('没有当前文档：框灰着，说没有打开的文档', async () => {
    const { view, checkbox, calls } = setup({
      documentId: null,
      preview: { items: PREVIEW.items },
    });
    await settle();
    expect(calls.previews).toEqual([null]);
    expect(checkbox().disabled).toBe(true);
    expect(view.textContent).toContain(t.diagnostics.noDocument);
    expect(checkbox().title).toBe(t.diagnostics.noDocument);
  });

  it('导出成功：换成结果和「打开所在文件夹」，告诉外壳；「打开所在文件夹」交给宿主', async () => {
    const { view, button, calls } = setup();
    await settle();
    act(() => button(t.diagnostics.export).click());
    await settle();
    expect(calls.exported).toEqual([{ saved: true, bytes: 123_456 }]);
    expect(view.querySelector('.mg-dialog-title')?.textContent).toBe(t.diagnostics.doneTitle);
    expect(view.textContent).toContain(format(t.diagnostics.done, { size: '121 KB' }));
    act(() => button(t.diagnostics.reveal).click());
    await settle();
    expect(calls.reveals).toBe(1);
    act(() => button(t.diagnostics.finish).click());
    expect(calls.closed).toBe(1);
  });

  it('用户在保存对话框里取消：什么也没写，对话框还在，可以再点', async () => {
    const { view, button, calls } = setup({ result: { saved: false, bytes: 0 } });
    await settle();
    act(() => button(t.diagnostics.export).click());
    await settle();
    expect(calls.exported).toEqual([]);
    expect(calls.closed).toBe(0);
    expect(view.querySelector('.mg-dialog-title')?.textContent).toBe(t.diagnostics.title);
    expect(button(t.diagnostics.export).disabled).toBe(false);
  });

  it('导出出错：说明原因，对话框还在', async () => {
    const { view, button } = setup({ result: new Error('磁盘满了') });
    await settle();
    act(() => button(t.diagnostics.export).click());
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.diagnostics.failed, { reason: '磁盘满了' }),
    );
    expect(button(t.diagnostics.export).disabled).toBe(false);
  });

  it('统计内容出错：说明原因，不能导出', async () => {
    const { view, button } = setup({ preview: new Error('日志目录读不了') });
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.diagnostics.previewFailed, { reason: '日志目录读不了' }),
    );
    expect(button(t.diagnostics.export).disabled).toBe(true);
  });

  it('写好之后“打开所在文件夹”失败：说明原因', async () => {
    const { view, button } = setup({ reveal: () => Promise.reject(new Error('打不开')) });
    await settle();
    act(() => button(t.diagnostics.export).click());
    await settle();
    act(() => button(t.diagnostics.reveal).click());
    await settle();
    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      format(t.diagnostics.revealFailed, { reason: '打不开' }),
    );
  });

  it('「取消」和 Esc 关闭', async () => {
    const { view, button, calls } = setup();
    await settle();
    act(() => button(t.diagnostics.cancel).click());
    expect(calls.closed).toBe(1);
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      view.querySelector('dialog')!.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(calls.closed).toBe(2);
  });
});
