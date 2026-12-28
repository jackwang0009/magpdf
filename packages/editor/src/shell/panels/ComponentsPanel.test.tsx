// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { canvasRegistry } from '../../canvas/canvasController';
import type { CanvasController } from '../../canvas/canvasController';
import type { RecentComponentId } from '../../document/componentUse';
import type { DocumentEditor } from '../../document/documentEditor';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { ShellContext } from '../shellContext';
import type { ShellCommands } from '../shellContext';
import { ComponentsPanel } from './ComponentsPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // 骑缝章的对话框是模态的，jsdom 没有
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  // jsdom 没有按坐标找元素（拖着时找指针底下是什么）
  document.elementFromPoint ??= () => document.body;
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
  editorStore.getState().restoreComponentPrefs([], {});
  editorStore.getState().setComponentPanelMode('expanded');
  if (editorStore.getState().documents['comp-doc'])
    editorStore.getState().closeDocument('comp-doc');
});

/** jsdom 没有 PointerEvent 的坐标：用 MouseEvent 派同名的事件。 */
function pointer(target: EventTarget, type: string, x: number, y: number): void {
  const buttons = type === 'pointerup' ? 0 : 1;
  const init = { clientX: x, clientY: y, button: 0, buttons, bubbles: true, cancelable: true };
  act(() => void target.dispatchEvent(new MouseEvent(type, init)));
}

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

/** 按钮用 `aria-describedby` 指着的那段说明。 */
function description(button: HTMLButtonElement): string {
  const id = button.getAttribute('aria-describedby') ?? '';
  return document.getElementById(id)?.textContent ?? '';
}

describe('组件面板', () => {
  it('分类显示实际组件数量，收起后切换列表视图仍保持收起', () => {
    const view = render();
    const groups = [...view.querySelectorAll<HTMLDetailsElement>('.mg-comp-group')];
    const barcode = groups.find((group) =>
      group.querySelector('summary')?.textContent?.startsWith(t.components.categories.barcode),
    )!;
    expect(barcode.open).toBe(true);
    // “标志”还没有素材，不留空分类
    expect(groups.map((group) => group.querySelector('summary')!.textContent)).not.toContainEqual(
      expect.stringContaining(t.components.categories.marks),
    );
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
    // 说明不放在 title 里（停上去出大图），读屏用 aria-describedby 念
    expect(code128!.title).toBe('');
    expect(description(code128!)).toBe(
      `${format(t.components.placeHint, { name: 'Code 128' })}；默认尺寸：条高 36 pt`,
    );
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
        expect(description(button)).toBe(format(t.components.imageNeedsPdf, { name }));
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
      expect(description(button!)).toBe(format(t.components.imageHint, { name }));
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

  it('按住卡片挪过几像素就拖起来，记下拿着的是哪一种；松手就放开（不用浏览器自带的拖放）', () => {
    const view = render();
    const [text] = items(view, t.components.items.text);
    expect(text!.draggable).toBe(false);
    expect(text!.classList.contains('mg-comp-draggable')).toBe(true);
    pointer(text!, 'pointerdown', 10, 10);
    pointer(window, 'pointermove', 40, 10);
    expect(editorStore.getState().carrying).toBe('text');
    pointer(window, 'pointerup', 40, 10);
    expect(editorStore.getState().carrying).toBeNull();
    expect(editorStore.getState().statusMessage?.text).toBe(t.components.notDropped);
  });
});

describe('组件面板：图标条', () => {
  it('点分类图标：展开面板、打开那个分类、滚到它那里，别的分类开合不变', () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const commands = {
      setComponentsPanel: (mode: 'expanded' | 'collapsed' | 'hidden') =>
        editorStore.getState().setComponentPanelMode(mode),
    } as unknown as ShellCommands;
    act(() =>
      root!.render(
        <ShellContext.Provider value={commands}>
          <ComponentsPanel />
        </ShellContext.Provider>,
      ),
    );
    const view = container;
    act(() => {
      editorStore.getState().setComponentGroupOpen('stamp', false);
      editorStore.getState().setComponentGroupOpen('freight', false);
      editorStore.getState().setComponentPanelMode('collapsed');
    });

    // jsdom 不排版：给分类和面板正文假的位置，记下滚到哪
    const scrolled = new WeakMap<Element, number>();
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get(this: Element) {
        return scrolled.get(this) ?? 0;
      },
      set(this: Element, value: number) {
        scrolled.set(this, value);
      },
    });
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      const top = this.getAttribute('data-category') === 'freight' ? 300 : 100;
      return { top } as DOMRect;
    });
    try {
      act(() =>
        view
          .querySelector<HTMLButtonElement>(
            `.mg-strip-btn[aria-label="${t.components.categories.freight}"]`,
          )!
          .click(),
      );
      expect(editorStore.getState().componentPanelMode).toBe('expanded');
      const group = (id: string) =>
        view.querySelector<HTMLDetailsElement>(`.mg-comp-group[data-category="${id}"]`)!;
      expect(group('freight').open).toBe(true);
      expect(group('stamp').open).toBe(false);
      expect(group('barcode').open).toBe(true);
      expect(view.querySelector<HTMLElement>('.mg-panel-body')!.scrollTop).toBe(200);
    } finally {
      rect.mockRestore();
      delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop;
    }
  });
});

describe('组件面板：最近使用', () => {
  const groups = (view: HTMLElement) => [
    ...view.querySelectorAll<HTMLDetailsElement>('.mg-comp-group'),
  ];
  const title = (group: Element) => group.querySelector('summary')?.textContent ?? '';
  /** “最近使用”这一组里的组件名字；没有这一组时是 null */
  const recent = (view: HTMLElement) => {
    const group = groups(view).find((item) =>
      title(item).startsWith(t.components.categories.recent),
    );
    if (!group) return null;
    return [...group.querySelectorAll('.mg-comp-name')].map((n) => n.textContent);
  };
  const used = (...ids: RecentComponentId[]) =>
    act(() => {
      for (const id of ids) editorStore.getState().noteComponentUsed(id);
    });
  const names = t.components.items;

  it('一个都没用过时没有这一组；用过的排在最前面那一组，新的在前', () => {
    const view = render();
    expect(recent(view)).toBeNull();
    expect(groups(view).map(title)[0]).toContain(t.components.categories.basic);

    used('code128', 'seal');
    expect(title(groups(view)[0]!)).toBe(`${t.components.categories.recent}2`);
    expect(recent(view)).toEqual([names.seal, names.code128]);
    // 同一个又用一次：挪到最前面，不重复
    used('code128');
    expect(recent(view)).toEqual([names.code128, names.seal]);
  });

  it('最多 6 个，挤掉最早用的', () => {
    const view = render();
    used('text', 'date', 'qr', 'line', 'rect', 'seamseal', 'signature');
    expect(recent(view)).toEqual([
      names.signature,
      names.seamseal,
      names.rect,
      names.line,
      names.qr,
      names.date,
    ]);
  });

  it('手里拿着组件时不重排，放下以后再排', () => {
    const view = render();
    used('text', 'date');
    act(() => editorStore.getState().setPlacing('qr'));
    used('qr');
    expect(recent(view)).toEqual([names.date, names.text]);
    act(() => editorStore.getState().setPlacing(null));
    expect(recent(view)).toEqual([names.qr, names.date, names.text]);
  });

  it('正从面板往外拖时不重排，拖完再排', () => {
    const view = render();
    used('text', 'date');
    const [button] = items(view, names.code128);
    pointer(button!, 'pointerdown', 10, 10);
    pointer(window, 'pointermove', 40, 10);
    used('code128');
    expect(recent(view)).toEqual([names.date, names.text]);
    pointer(window, 'pointerup', 40, 10);
    expect(recent(view)).toEqual([names.code128, names.date, names.text]);
  });

  it('折叠成图标条时用过的，展开以后也在', () => {
    // 图标条上的按钮要外壳的命令
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <ShellContext.Provider value={{} as ShellCommands}>
          <ComponentsPanel />
        </ShellContext.Provider>,
      ),
    );
    const view = container;
    act(() => editorStore.getState().setComponentPanelMode('collapsed'));
    used('qr');
    act(() => editorStore.getState().setComponentPanelMode('expanded'));
    expect(recent(view)).toEqual([names.qr]);
  });

  it('各分类开没开着记在 store 里：第一次都开着，点过的照记下的', () => {
    const view = render();
    used('qr');
    expect(groups(view).map((group) => group.open)).toEqual([true, true, true, true, true]);
    act(() => groups(view)[0]!.querySelector('summary')!.click());
    act(() => groups(view).at(-1)!.querySelector('summary')!.click());
    expect(editorStore.getState().componentGroupsOpen).toEqual({ recent: false, freight: false });
    expect(groups(view).map((group) => group.open)).toEqual([false, true, true, true, false]);
  });
});

/** 开着一份 `pages` 页的文档，修改入口会（或者不会）盖骑缝章时的组件面板。 */
function renderWithSeamDocument(options: { pages?: number; seam?: boolean } = {}): HTMLDivElement {
  const { pages = 5, seam = true } = options;
  editorStore.getState().openDocument({
    id: 'comp-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: Array.from({ length: pages }, (_, index) => ({
      index,
      width: 600,
      height: 800,
      objects: [],
    })),
  });
  const editor = (seam ? { placeSeamSeal: () => undefined } : {}) as unknown as DocumentEditor;
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => editor,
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

describe('组件面板：骑缝章', () => {
  const name = t.components.items.seamseal;
  const seamDialog = () => document.body.querySelector<HTMLDialogElement>('dialog.mg-seam-dialog');

  it('在“印章”这一组里，排在文字章后面，和别的组件一样有缩略图和名字', () => {
    const view = render();
    const stampGroup = [...view.querySelectorAll<HTMLDetailsElement>('.mg-comp-group')].find(
      (group) =>
        group.querySelector('summary')?.textContent?.startsWith(t.components.categories.stamp),
    )!;
    expect(
      [...stampGroup.querySelectorAll('.mg-comp-item .mg-comp-name')].map((n) => n.textContent),
    ).toEqual([
      t.components.items.seal,
      t.components.items.signature,
      t.components.items.textstamp,
      name,
    ]);
    expect(stampGroup.querySelector('.mg-comp-count')?.textContent).toBe('4');
    const [button] = items(stampGroup, name);
    expect(button!.querySelector('svg.mg-comp-preview')).not.toBeNull();
    // 不是拖出去放的组件
    expect(button!.classList.contains('mg-comp-draggable')).toBe(false);
  });

  it('没有打开 PDF，或者文档不是引擎打开的（修改入口不会盖骑缝章）：不能点，提示里说明原因', () => {
    const view = render();
    const [none] = items(view, name);
    expect(none!.disabled).toBe(true);
    expect(description(none!)).toBe(format(t.components.imageNeedsPdf, { name }));
  });

  it('模拟文档：修改入口不会盖骑缝章，不能点', () => {
    const view = renderWithSeamDocument({ seam: false });
    const [button] = items(view, name);
    expect(button!.disabled).toBe(true);
    expect(description(button!)).toBe(format(t.components.imageNeedsPdf, { name }));
  });

  it('文档只有一页：不能点，提示至少要两页', () => {
    const view = renderWithSeamDocument({ pages: 1 });
    const [button] = items(view, name);
    expect(button!.disabled).toBe(true);
    expect(description(button!)).toBe(t.components.seamNeedsTwoPages);
  });

  it('点一下：先把正在编辑的文字交掉，再开“骑缝章”对话框（挂在页面最外层）；对话框里取消就关掉', () => {
    const commitTextEdit = vi.fn(() => expect(seamDialog()).toBeNull());
    canvasRegistry.set('comp-doc', { commitTextEdit } as unknown as CanvasController);
    try {
      const view = renderWithSeamDocument();
      const [button] = items(view, name);
      expect(button!.disabled).toBe(false);
      expect(description(button!)).toBe(format(t.components.seamHint, { name }));
      expect(seamDialog()).toBeNull();
      act(() => button!.click());
      expect(commitTextEdit).toHaveBeenCalledTimes(1);
      const dialog = seamDialog()!;
      expect(dialog.getAttribute('aria-label')).toBe(t.seam.title);
      expect(dialog.parentElement).toBe(document.body);
      // 不进入“点页面放置”的状态
      expect(editorStore.getState().placing).toBeNull();
      const cancel = [...dialog.querySelectorAll('button')].find(
        (b) => b.textContent === t.seam.cancel,
      )!;
      act(() => cancel.click());
      expect(seamDialog()).toBeNull();
    } finally {
      canvasRegistry.delete('comp-doc');
    }
  });
});

describe('组件面板：搜索', () => {
  const type = (view: HTMLElement, text: string) => {
    const input = view.querySelector<HTMLInputElement>('.mg-panel-search-input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const names = (view: HTMLElement) =>
    [...view.querySelectorAll('.mg-comp-item .mg-comp-name')].map((n) => n.textContent);

  it('写了字就不分类，平铺显示名字对得上的组件；同一个组件只出现一次', () => {
    const view = render();
    expect(view.querySelectorAll('.mg-comp-group')).toHaveLength(4);
    type(view, '印章');
    expect(view.querySelectorAll('.mg-comp-group')).toHaveLength(0);
    expect(view.querySelectorAll('.mg-comp-results')).toHaveLength(1);
    expect(names(view)).toEqual([t.components.items.seal]);
    type(view, '骑缝');
    expect(names(view)).toEqual([t.components.items.seamseal]);
  });

  it('拼音首字母也行，大小写不分', () => {
    const view = render();
    type(view, 'qfz');
    expect(names(view)).toEqual([t.components.items.seamseal]);
    type(view, 'QM');
    expect(names(view)).toEqual([t.components.items.signature]);
    // 序号和箱号首字母一样
    type(view, 'xh');
    expect(names(view)).toEqual([t.components.items.serial, t.components.items.container]);
  });

  it('对不上：说一声；清掉或者按 Esc 又回到分类', () => {
    const view = render();
    type(view, '不存在的组件');
    expect(view.querySelector('.mg-empty')?.textContent).toBe(t.components.noMatch);
    expect(names(view)).toEqual([]);
    act(() => {
      view
        .querySelector('.mg-panel-search-input')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(view.querySelector<HTMLInputElement>('.mg-panel-search-input')!.value).toBe('');
    expect(view.querySelectorAll('.mg-comp-group')).toHaveLength(4);
    expect(view.querySelector('.mg-empty')).toBeNull();
  });

  it('搜出来的组件和分类里的一样用：点一下进入放置状态，骑缝章开对话框', () => {
    const view = renderWithSeamDocument();
    type(view, 'code128');
    act(() => items(view, t.components.items.code128)[0]!.click());
    expect(editorStore.getState().placing).toBe('code128');
    act(() => editorStore.getState().setPlacing(null));
    type(view, 'qfz');
    act(() => items(view, t.components.items.seamseal)[0]!.click());
    expect(document.body.querySelector('dialog.mg-seam-dialog')).not.toBeNull();
  });
});
