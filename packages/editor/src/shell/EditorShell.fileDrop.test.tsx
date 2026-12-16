// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { EditorShell } from './EditorShell';
import type { DroppedFilesResult, EditorHost } from './editorHost';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

/** 和 `EditorShell.test.tsx` 一样：jsdom 没有的东西给最小桩，外壳才挂得上。 */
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

async function mount(host: EditorHost | undefined) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorShell
        store={createEditorStore()}
        storage={null}
        demoDocuments={false}
        {...(host ? { host } : {})}
      />,
    );
  });
}

function hostOpening(answer: (files: readonly File[]) => Promise<DroppedFilesResult>) {
  const batches: (readonly File[])[] = [];
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => undefined,
    onNotice: () => () => undefined,
    openDroppedFiles: (files) => {
      batches.push(files);
      return answer(files);
    },
  };
  return { host, batches };
}

function transferOf(...files: File[]) {
  return {
    types: ['Files'],
    items: files.map((file) => ({ kind: 'file', type: file.type })),
    files,
    dropEffect: 'none',
  };
}

function fire(type: string, transfer: ReturnType<typeof transferOf> | null): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  act(() => {
    // 落在菜单栏上：外壳里的任何地方都一样
    document.querySelector('.mg-menubar, .mg-shell')?.dispatchEvent(event);
  });
  return event;
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
const pdf = (name: string) => new File(['%PDF-1.7'], name, { type: 'application/pdf' });
const overlay = () => document.querySelector('.mg-file-drop');
const notice = () => document.querySelector('.mg-notice-message')?.textContent ?? null;

describe('外壳：把 PDF 拖进窗口', () => {
  it('拖着 PDF 在窗口上方出现提示层（盖在整个外壳上、不接鼠标），拖走就收', async () => {
    const { host } = hostOpening(() => Promise.resolve({ opened: 1, failures: [] }));
    await mount(host);
    const transfer = transferOf(pdf('a.pdf'));
    expect(fire('dragenter', transfer).defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('copy');
    expect(overlay()?.textContent).toBe(t.fileDrop.release);
    expect(overlay()?.closest('.mg-shell')).not.toBeNull();
    fire('dragleave', transfer);
    expect(overlay()).toBeNull();
  });

  it('松手：文件交给宿主；有没打开的，弹一条提示列出文件名和原因，点“知道了”收掉', async () => {
    const { host, batches } = hostOpening(() =>
      Promise.resolve({
        opened: 1,
        failures: [
          { name: '照片.png', message: '不是 PDF 文件' },
          { name: '资料', message: '这是文件夹' },
        ],
      }),
    );
    await mount(host);
    const dropped = [pdf('a.pdf'), new File(['x'], '照片.png', { type: 'image/png' })];
    fire('dragenter', transferOf(...dropped));
    fire('drop', transferOf(...dropped));
    await settle();
    expect(overlay()).toBeNull();
    expect(batches).toEqual([dropped]);
    expect(notice()).toBe('有 2 个文件没能打开：\n“照片.png”：不是 PDF 文件\n“资料”：这是文件夹');
    act(() => {
      document.querySelector<HTMLButtonElement>('.mg-notice button')?.click();
    });
    expect(notice()).toBeNull();
  });

  it('提示框开着的时候再拖文件进来：不让放，也不会再打开', async () => {
    const { host, batches } = hostOpening(() =>
      Promise.resolve({ opened: 0, failures: [{ name: 'x.png', message: '不是 PDF 文件' }] }),
    );
    await mount(host);
    fire('drop', transferOf(pdf('first.pdf')));
    await settle();
    expect(notice()).not.toBeNull();
    const transfer = transferOf(pdf('second.pdf'));
    expect(fire('dragover', transfer).defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('none');
    expect(overlay()).toBeNull();
    fire('drop', transfer);
    await settle();
    expect(batches).toHaveLength(1);
  });

  it('宿主打不开（太旧的 WebView2）：用“这个文件打不开”的格式说原因', async () => {
    const { host } = hostOpening(() => Promise.reject(new Error(t.fileDrop.webviewTooOld)));
    await mount(host);
    fire('drop', transferOf(pdf('a.pdf')));
    await settle();
    expect(notice()).toBe(`这个文件打不开：${t.fileDrop.webviewTooOld}`);
  });

  it('没有宿主（浏览器里看界面）：只拦下，页面不会被文件换掉', async () => {
    await mount(undefined);
    const transfer = transferOf(pdf('a.pdf'));
    expect(fire('dragenter', transfer).defaultPrevented).toBe(true);
    expect(fire('dragover', transfer).defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('none');
    expect(overlay()).toBeNull();
    expect(fire('drop', transfer).defaultPrevented).toBe(true);
    await settle();
    expect(notice()).toBeNull();
  });

  it('窗口里面的拖动（组件、图层、页面）不受影响', async () => {
    const { host, batches } = hostOpening(() => Promise.resolve({ opened: 0, failures: [] }));
    await mount(host);
    for (const type of [
      'application/x-magpdf-component',
      'application/x-magpdf-layers',
      'application/x-magpdf-pages',
    ]) {
      const transfer = { types: [type], items: [], files: [], dropEffect: 'move' };
      for (const name of ['dragenter', 'dragover', 'drop']) {
        expect(fire(name, transfer).defaultPrevented, `${type} ${name}`).toBe(false);
      }
    }
    expect(overlay()).toBeNull();
    expect(batches).toEqual([]);
  });
});
