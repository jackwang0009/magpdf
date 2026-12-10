// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../../document/documentEditor';
import type { OcrLine } from '../../document/ocr';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { RecognitionPanel } from './RecognitionPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'ocr-doc';
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  editorStore.getState().openDocument({
    id: ID,
    name: '扫描件.pdf',
    dirty: false,
    version: 0,
    pages: [
      { index: 0, width: 600, height: 800, objects: [] },
      { index: 1, width: 600, height: 800, objects: [] },
    ],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument(ID);
});

function render(host: EditorHost | null): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <RecognitionPanel />
      </EditorHostContext.Provider>,
    ),
  );
  return container;
}

function host(recognized: unknown[][]): EditorHost {
  return {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => ({}) as DocumentEditor,
    onNotice: () => () => undefined,
    recognizePage: (...args) => {
      recognized.push(args);
      return Promise.resolve();
    },
  };
}

function line(text: string, lowConfidence = false): OcrLine {
  return {
    text,
    quad: [
      { x: 10, y: 10 },
      { x: 90, y: 10 },
      { x: 90, y: 24 },
      { x: 10, y: 24 },
    ],
    confidence: lowConfidence ? 0.5 : 0.95,
    lowConfidence,
  };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const button = (view: HTMLElement, text: string) => {
  const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
  if (!found) throw new Error(`没有按钮 ${text}`);
  return found;
};

describe('识别面板', () => {
  it('识别当前页：按选的语言交给宿主', () => {
    const recognized: unknown[][] = [];
    const view = render(host(recognized));
    expect(view.querySelector('.mg-ocr-status')?.textContent).toBe(
      format(t.ocr.notRecognized, { n: 1 }),
    );
    act(() => editorStore.getState().setOcrLanguage('english'));
    act(() => button(view, t.ocr.recognize).click());
    expect(recognized).toEqual([[ID, 0, 'english']]);
    act(() => editorStore.getState().setOcrLanguage('mixed'));
  });

  it('列出识别出的行，查找命中的行在画布上高亮，Enter 换下一处；复制本页文字', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    act(() =>
      editorStore.getState().setOcrPage(ID, 0, {
        status: 'done',
        language: 'mixed',
        lines: [line('SHIPPER: MAGPDF'), line('收货人', true), line('shipper copy')],
        elapsedMs: 1234,
        stale: false,
      }),
    );
    const view = render(host([]));
    expect(view.querySelector('.mg-ocr-status')?.textContent).toBe(
      format(t.ocr.done, { n: 1, count: 3, seconds: '1.2' }),
    );
    const labels = [...view.querySelectorAll('.mg-ocr-line-label')].map((l) => l.textContent);
    expect(labels).toEqual(['SHIPPER: MAGPDF', '收货人', 'shipper copy']);
    expect(view.querySelectorAll('.mg-ocr-low')).toHaveLength(1);

    const input = view.querySelector<HTMLInputElement>('.mg-ocr-find input')!;
    type(input, 'shipper');
    expect(view.querySelector('.mg-ocr-find-count')?.textContent).toBe('1/2');
    expect(editorStore.getState().documents[ID]!.ocrHighlight).toEqual({
      query: 'shipper',
      focus: { page: 0, line: 0 },
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(view.querySelector('.mg-ocr-find-count')?.textContent).toBe('2/2');
    expect(editorStore.getState().documents[ID]!.ocrHighlight?.focus).toEqual({ page: 0, line: 2 });
    expect(view.querySelectorAll('.mg-ocr-line.mg-hit')).toHaveLength(2);

    act(() => button(view, t.ocr.copyPage).click());
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('SHIPPER: MAGPDF\n收货人\nshipper copy');
    expect(editorStore.getState().statusMessage?.text).toBe(format(t.ocr.copied, { count: 3 }));

    // 查找框清空：高亮也清掉
    type(input, '');
    expect(editorStore.getState().documents[ID]!.ocrHighlight).toBeUndefined();
  });

  it('取自识别缓存的结果状态里说一声；宿主能清空识别缓存时有按钮', () => {
    act(() =>
      editorStore.getState().setOcrPage(ID, 0, {
        status: 'done',
        language: 'mixed',
        lines: [line('A'), line('B')],
        elapsedMs: 30,
        cached: true,
        stale: false,
      }),
    );
    let cleared = 0;
    const view = render({
      ...host([]),
      clearOcrCache: () => {
        cleared++;
        return Promise.resolve();
      },
    });
    expect(view.querySelector('.mg-ocr-status')?.textContent).toBe(
      format(t.ocr.doneCached, { n: 1, count: 2 }),
    );
    act(() => button(view, t.ocr.clearCache).click());
    expect(cleared).toBe(1);
    act(() => root?.unmount());
    container?.remove();
    const without = render(host([]));
    expect(() => button(without, t.ocr.clearCache)).toThrow();
  });

  it('“保存时写入文字层”的勾选框改的是所有文档共用的设置；宿主不能写文字层时没有', () => {
    const view = render({ ...host([]), applyOcrLayer: () => Promise.resolve() });
    const box = view.querySelector<HTMLInputElement>('.mg-ocr-write-on-save input')!;
    expect(view.querySelector('.mg-ocr-write-on-save')?.textContent).toBe(t.ocr.writeOnSave);
    expect(box.checked).toBe(true);
    act(() => box.click());
    expect(editorStore.getState().ocrWriteOnSave).toBe(false);
    expect(box.checked).toBe(false);
    act(() => box.click());
    expect(editorStore.getState().ocrWriteOnSave).toBe(true);
    act(() => root?.unmount());
    container?.remove();
    expect(render(host([])).querySelector('.mg-ocr-write-on-save')).toBeNull();
  });

  it('改过的页提示结果可能过时；识别失败显示原因', () => {
    act(() =>
      editorStore.getState().setOcrPage(ID, 0, {
        status: 'done',
        language: 'mixed',
        lines: [line('A')],
        elapsedMs: 10,
        stale: true,
      }),
    );
    const view = render(host([]));
    expect(view.querySelector('.mg-ocr-stale')?.textContent).toBe(t.ocr.stale);
    act(() =>
      editorStore
        .getState()
        .setOcrPage(ID, 0, { status: 'failed', language: 'mixed', message: '模型不完整' }),
    );
    expect(view.querySelector('.mg-ocr-error')?.textContent).toBe(
      format(t.ocr.failed, { n: 1, reason: '模型不完整' }),
    );
  });

  it('写入文字层：交给宿主，写完之前不能再点；这一页已有文字层时改成更新', async () => {
    act(() =>
      editorStore.getState().setOcrPage(ID, 0, {
        status: 'done',
        language: 'mixed',
        lines: [line('INVOICE')],
        elapsedMs: 10,
        stale: false,
      }),
    );
    const written: unknown[][] = [];
    let finish: () => void = () => undefined;
    const view = render({
      ...host([]),
      applyOcrLayer: (...args) => {
        written.push(args);
        return new Promise<void>((resolve) => (finish = resolve));
      },
    });
    expect(view.querySelector('.mg-ocr-layer .mg-ocr-hint')?.textContent).toBe(t.ocr.layerHint);
    act(() => button(view, t.ocr.writeLayer).click());
    expect(written).toEqual([[ID, 0]]);
    expect(button(view, t.ocr.writingLayer).disabled).toBe(true);
    await act(async () => {
      finish();
      await Promise.resolve();
    });

    const snapshot = editorStore.getState().documents[ID]!.snapshot;
    act(() =>
      editorStore.getState().updateSnapshot(ID, {
        ...snapshot,
        pages: snapshot.pages.map((page) =>
          page.index === 0
            ? {
                ...page,
                objects: [
                  {
                    id: 'p0:1',
                    type: 'form',
                    name: t.ocr.layerName,
                    bbox: { x: 10, y: 10, width: 80, height: 14 },
                    pickable: false,
                    ocrText: true,
                  },
                ],
              }
            : page,
        ),
      }),
    );
    expect(button(view, t.ocr.updateLayer).disabled).toBe(false);
    expect(view.querySelector('.mg-ocr-layer .mg-ocr-hint')?.textContent).toBe(t.ocr.layerPresent);
  });

  it('宿主不能写文字层、或者还没有识别出文字时，没有写入按钮', () => {
    act(() =>
      editorStore.getState().setOcrPage(ID, 0, {
        status: 'done',
        language: 'mixed',
        lines: [line('INVOICE')],
        elapsedMs: 10,
        stale: false,
      }),
    );
    const view = render(host([]));
    expect(view.querySelector('.mg-ocr-layer')).toBeNull();
    act(() => editorStore.getState().setOcrPage(ID, 0, null));
    expect(view.querySelector('.mg-ocr-layer')).toBeNull();
  });

  it('这一页在识别时按钮不能点；别的页在识别时可以点（宿主排队）', () => {
    act(() => editorStore.getState().setOcrPage(ID, 1, { status: 'running', language: 'mixed' }));
    const view = render(host([]));
    expect(button(view, t.ocr.recognize).disabled).toBe(false);
    act(() => editorStore.getState().setOcrPage(ID, 0, { status: 'running', language: 'mixed' }));
    expect(button(view, t.ocr.recognizing).disabled).toBe(true);
  });

  it('后台自动识别：显示进度，可以暂停、继续；都识别过了只说一句', () => {
    const done = (lines: OcrLine[]) =>
      ({ status: 'done', language: 'mixed', lines, elapsedMs: 10, stale: false }) as const;
    act(() => {
      const store = editorStore.getState();
      store.setOcrScanPages(ID, [0, 1], true);
      store.setOcrPage(ID, 0, done([line('A')]));
      store.setOcrPage(ID, 1, { status: 'running', language: 'mixed' });
    });
    const view = render(host([]));
    const text = () => view.querySelector('.mg-ocr-auto-text')?.textContent;
    expect(text()).toBe(format(t.ocr.autoRunning, { done: 1, total: 2 }));

    act(() => button(view, t.ocr.pauseAuto).click());
    expect(editorStore.getState().documents[ID]!.ocrAuto?.paused).toBe(true);
    expect(text()).toBe(format(t.ocr.autoPaused, { done: 1, total: 2 }));
    act(() => button(view, t.ocr.resumeAuto).click());
    expect(editorStore.getState().documents[ID]!.ocrAuto?.paused).toBe(false);

    act(() => editorStore.getState().setOcrPage(ID, 1, done([])));
    expect(text()).toBe(format(t.ocr.autoDone, { total: 2 }));
    expect(view.querySelector('.mg-ocr-auto button')).toBeNull();
  });

  it('没有扫描页的文档不显示自动识别', () => {
    act(() => editorStore.getState().setOcrScanPages(ID, [], true));
    const view = render(host([]));
    expect(view.querySelector('.mg-ocr-auto')).toBeNull();
  });

  it('模拟文档不能识别', () => {
    const view = render(null);
    expect(view.querySelector('.mg-empty')?.textContent).toBe(t.ocr.unavailable);
    expect(button(view, t.ocr.recognize).disabled).toBe(true);
  });
});
