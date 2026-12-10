// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { COMPONENT_DRAG_TYPE } from '../../document/components';
import type { DocumentEditor } from '../../document/documentEditor';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { ComponentsPanel } from './ComponentsPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().setPlacing(null);
  editorStore.getState().setStatusMessage(null);
  editorStore.getState().setComponentView('grid');
  if (editorStore.getState().documents['comp-doc'])
    editorStore.getState().closeDocument('comp-doc');
});

function render(): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<ComponentsPanel />));
  return container;
}

/** 开着一份宿主打开的文档（能置入图片）时的组件面板。 */
function renderWithDocument(): HTMLDivElement {
  editorStore.getState().openDocument({
    id: 'comp-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [] }],
  });
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => ({ placeImage: () => undefined }) as unknown as DocumentEditor,
    onNotice: () => () => undefined,
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <ComponentsPanel />
      </EditorHostContext.Provider>,
    ),
  );
  return container;
}

/** 像用户在文件对话框里选了一个文件那样。 */
function choose(button: HTMLButtonElement, file: File) {
  const input = button.parentElement!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  act(() => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function items(view: HTMLElement, name: string): HTMLButtonElement[] {
  return [...view.querySelectorAll<HTMLButtonElement>('.mg-comp-item')].filter(
    (b) => b.querySelector('.mg-comp-name')?.textContent === name,
  );
}

describe('组件面板', () => {
  it('分类显示实际组件数量，收起后切换列表视图仍保持收起', () => {
    const view = render();
    const groups = [...view.querySelectorAll<HTMLDetailsElement>('.mg-comp-group')];
    const barcode = groups.find((group) =>
      group.querySelector('summary')?.textContent?.startsWith(t.components.categories.barcode),
    )!;
    const marks = groups.at(-1)!;
    expect(barcode.open).toBe(true);
    expect(marks.open).toBe(false);
    expect(barcode.querySelector('.mg-comp-count')?.textContent).toBe(
      String(barcode.querySelectorAll('.mg-comp-item').length),
    );
    act(() => barcode.querySelector('summary')!.click());
    expect(barcode.open).toBe(false);
    act(() =>
      view.querySelector<HTMLButtonElement>(`[aria-label="${t.panelActions.listView}"]`)!.click(),
    );
    expect(view.querySelector('.mg-comp-items')?.getAttribute('data-view')).toBe('list');
    expect(barcode.open).toBe(false);
  });

  it('可用的组件能切换放置状态，未实现的码制仍禁用', () => {
    const view = render();
    const [code128] = items(view, t.components.items.code128);
    expect(code128!.disabled).toBe(false);
    expect(code128!.title).toBe(format(t.components.placeHint, { name: 'Code 128' }));
    act(() => code128!.click());
    expect(editorStore.getState().placing).toBe('code128');
    // 同一个组件出现在几个分类里，都亮起来
    for (const button of items(view, t.components.items.code128)) {
      expect(button.getAttribute('aria-pressed')).toBe('true');
    }
    act(() => items(view, t.components.items.text)[0]!.click());
    expect(editorStore.getState().placing).toBe('text');
    act(() => items(view, t.components.items.text)[0]!.click());
    expect(editorStore.getState().placing).toBeNull();

    const [qr] = items(view, t.components.items.qr);
    expect(qr!.disabled).toBe(false);
    act(() => qr!.click());
    expect(editorStore.getState().placing).toBe('qr');
    const [stamp] = items(view, t.components.items.textstamp);
    expect(stamp!.disabled).toBe(false);
    act(() => stamp!.click());
    expect(editorStore.getState().placing).toBe('textstamp');
    const [date] = items(view, t.components.items.date);
    expect(date!.disabled).toBe(false);
    act(() => date!.click());
    expect(editorStore.getState().placing).toBe('date');
    const [checkbox] = items(view, t.components.items.checkbox);
    expect(checkbox!.disabled).toBe(false);
    act(() => checkbox!.click());
    expect(editorStore.getState().placing).toBe('checkbox');
    // 交给 Zint 的条码都能放
    for (const kind of [
      'gs1128',
      'code39',
      'ean13',
      'upca',
      'itf14',
      'datamatrix',
      'pdf417',
    ] as const) {
      const [button] = items(view, t.components.items[kind]);
      expect(button!.disabled).toBe(false);
      act(() => button!.click());
      expect(editorStore.getState().placing).toBe(kind);
    }
  });

  it('没有打开 PDF 时图片、印章、签名不能选，提示里说明原因', () => {
    const view = render();
    for (const kind of ['image', 'seal', 'signature'] as const) {
      const name = t.components.items[kind];
      for (const button of items(view, name)) {
        expect(button.disabled).toBe(true);
        expect(button.title).toBe(format(t.components.imageNeedsPdf, { name }));
      }
    }
  });

  it('图片、印章、签名：选好文件后等着放到页面上，带着种类；再点一下取消', () => {
    const view = renderWithDocument();
    const file = new File(['png'], 'seal.png', { type: 'image/png' });
    for (const kind of ['image', 'seal', 'signature'] as const) {
      const name = t.components.items[kind];
      const [button] = items(view, name);
      expect(button!.disabled).toBe(false);
      expect(button!.title).toBe(format(t.components.imageHint, { name }));
      choose(button!, file);
      expect(editorStore.getState().placing).toEqual({ documentId: 'comp-doc', file, kind });
      // 同一个组件出现在几个分类里，都亮起来；别的图片类按钮不亮
      for (const other of ['image', 'seal', 'signature'] as const) {
        for (const same of items(view, t.components.items[other])) {
          expect(same.getAttribute('aria-pressed')).toBe(String(other === kind));
        }
      }
    }
    act(() => items(view, t.components.items.signature)[0]!.click());
    expect(editorStore.getState().placing).toBeNull();
  });

  it('图片超过大小上限：不进入放置状态，状态栏说明', () => {
    const view = renderWithDocument();
    const huge = new File(['x'], 'huge.png');
    Object.defineProperty(huge, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    choose(items(view, t.components.items.seal)[0]!, huge);
    expect(editorStore.getState().placing).toBeNull();
    expect(editorStore.getState().statusMessage?.text).toBe(
      format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) }),
    );
  });

  it('拖出去的时候带上组件种类', () => {
    const view = render();
    const [text] = items(view, t.components.items.text);
    expect(text!.draggable).toBe(true);
    const data = new Map<string, string>();
    const event = new Event('dragstart', { bubbles: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { setData: (k: string, v: string) => data.set(k, v), effectAllowed: '' },
    });
    act(() => text!.dispatchEvent(event));
    expect(data.get(COMPONENT_DRAG_TYPE)).toBe('text');
  });
});
