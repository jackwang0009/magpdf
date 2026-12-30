// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasController } from '../../canvas/canvasController';
import type { DocumentEditor } from '../../document/documentEditor';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { ShellContext } from '../shellContext';
import type { ShellCommands } from '../shellContext';
import { PagesPanel } from './PagesPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'pages-doc';
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let scrolledTo: number[] = [];

beforeEach(() => {
  scrolledTo = [];
  ran = [];
  editorStore.getState().openDocument({
    id: ID,
    name: '提单.pdf',
    dirty: false,
    version: 0,
    pages: [0, 1, 2, 3].map((index) => ({
      index,
      width: index === 3 ? 800 : 600,
      height: index === 3 ? 600 : 800,
      objects: [],
    })),
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument(ID);
  editorStore.getState().previewFontSize(null);
  vi.unstubAllGlobals();
});

interface FakeHost extends EditorHost {
  readonly thumbnails: { page: number; width: number; height: number }[];
  readonly recognized: unknown[][];
  readonly rotated: unknown[][];
  readonly deleted: unknown[][];
  readonly moved: unknown[][];
  readonly inserted: unknown[][];
  readonly insertedFiles: unknown[][];
  readonly extracted: unknown[][];
  readonly uncropped: unknown[][];
}

function fakeHost(editable = true): FakeHost {
  const thumbnails: FakeHost['thumbnails'] = [];
  const recognized: unknown[][] = [];
  const rotated: unknown[][] = [];
  const deleted: unknown[][] = [];
  const moved: unknown[][] = [];
  const inserted: unknown[][] = [];
  const insertedFiles: unknown[][] = [];
  const extracted: unknown[][] = [];
  const uncropped: unknown[][] = [];
  return {
    uncropped,
    thumbnails,
    recognized,
    rotated,
    deleted,
    moved,
    inserted,
    insertedFiles,
    extracted,
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => (editable ? ({} as DocumentEditor) : undefined),
    onNotice: () => () => undefined,
    pageThumbnail: (_documentId, page, width, height) => {
      thumbnails.push({ page, width, height });
      return Promise.resolve(`data:image/png;base64,page-${page}`);
    },
    recognizePage: (...args) => {
      recognized.push(args);
      return Promise.resolve();
    },
    rotatePages: (...args) => {
      rotated.push(args);
      return Promise.resolve();
    },
    resetCropBox: (...args) => {
      uncropped.push(args);
      return Promise.resolve(true);
    },
    // 像引擎会话一样：页面列表换成删过之后的，再完成
    deletePages: (documentId, pages) => {
      deleted.push([documentId, pages]);
      const state = editorStore.getState();
      const left = state.documents[documentId]!.snapshot.pages.filter(
        (page) => !pages.includes(page.index),
      );
      const moves = new Map(left.map((page, index) => [page.index, index]));
      state.remapPages(
        documentId,
        left.map((page, index) => ({ ...page, index })),
        (index) => moves.get(index) ?? null,
        (id) => id,
      );
      return Promise.resolve();
    },
    // 像引擎会话一样：页面列表换成挪过之后的，再完成
    movePages: (documentId, pages, to) => {
      moved.push([documentId, pages, to]);
      const state = editorStore.getState();
      const before = state.documents[documentId]!.snapshot.pages;
      const after = before.filter((page) => !pages.includes(page.index));
      after.splice(to, 0, ...before.filter((page) => pages.includes(page.index)));
      const moves = new Map(after.map((page, index) => [page.index, index]));
      state.remapPages(
        documentId,
        after.map((page, index) => ({ ...page, index })),
        (index) => moves.get(index) ?? null,
        (id) => id,
      );
      return Promise.resolve(true);
    },
    // 像引擎会话一样：页面列表里有了新页，再完成
    insertBlankPage: (documentId, at, width, height) => {
      inserted.push([documentId, at, width, height]);
      const state = editorStore.getState();
      const before = state.documents[documentId]!.snapshot.pages;
      const after = [...before];
      after.splice(at, 0, { index: at, width, height, objects: [] });
      state.remapPages(
        documentId,
        after.map((page, index) => ({ ...page, index })),
        (index) => (index < at ? index : index + 1),
        (id) => id,
      );
      return Promise.resolve(true);
    },
    extractPages: (...args) => {
      extracted.push(args);
      return Promise.resolve(true);
    },
    // 用户在对话框里选了一份两页的文件
    insertPagesFromFile: (documentId, at) => {
      insertedFiles.push([documentId, at]);
      const state = editorStore.getState();
      const after = [...state.documents[documentId]!.snapshot.pages];
      after.splice(
        at,
        0,
        ...[0, 1].map(() => ({ index: at, width: 500, height: 500, objects: [] })),
      );
      state.remapPages(
        documentId,
        after.map((page, index) => ({ ...page, index })),
        (index) => (index < at ? index : index + 2),
        (id) => id,
      );
      return Promise.resolve(true);
    },
  };
}

/** 打开着的右键菜单里，文字是 `label` 的那一项。 */
function menuItem(label: string): HTMLButtonElement {
  const items = [...document.querySelectorAll<HTMLButtonElement>('.mg-page-context-menu button')];
  const item = items.find((button) => button.textContent === label);
  if (!item) throw new Error(`菜单里没有“${label}”：${items.map((b) => b.textContent).join('、')}`);
  return item;
}

/** 面板经命令做的事（如拼版对话框由外壳开） */
let ran: string[] = [];
const commands = {
  run: (command) => {
    ran.push(command);
  },
  controller: () =>
    ({
      scrollToPage: (index: number) => {
        scrolledTo.push(index);
      },
    }) as unknown as CanvasController,
} as ShellCommands;

async function render(host: EditorHost | null): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ShellContext.Provider value={commands}>
        <EditorHostContext.Provider value={host}>
          <PagesPanel />
        </EditorHostContext.Provider>
      </ShellContext.Provider>,
    );
    await Promise.resolve();
  });
  return container;
}

function rows(): HTMLElement[] {
  return [...container!.querySelectorAll<HTMLElement>('[role="option"]')];
}

function click(element: Element, init: MouseEventInit = {}) {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, ...init }));
  });
}

function key(name: string, init: KeyboardEventInit = {}) {
  const list = container!.querySelector('[role="listbox"]')!;
  act(() => {
    list.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, ...init }));
  });
}

function dragEvent(target: Element, type: string, clientY = 0) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clientY', { value: clientY });
  act(() => {
    target.dispatchEvent(event);
  });
}

/** 把第 `from` 行拖到第 `to` 行的上半边（下半边）放下。 */
async function drag(from: number, to: number, half: 'above' | 'below') {
  const source = rows()[from]!;
  const target = rows()[to]!;
  target.getBoundingClientRect = () => ({ top: 100, height: 40 }) as DOMRect;
  const y = half === 'above' ? 104 : 136;
  dragEvent(source, 'dragstart');
  dragEvent(target, 'dragover', y);
  dragEvent(target, 'drop', y);
  await act(async () => {
    dragEvent(source, 'dragend');
    await Promise.resolve();
  });
}

function doc() {
  return editorStore.getState().documents[ID]!;
}

describe('PagesPanel', () => {
  it('每页一张缩略图，按页面比例放进框里；当前页标出来', async () => {
    const host = fakeHost();
    await render(host);
    expect(rows()).toHaveLength(4);
    expect(rows()[0]!.getAttribute('aria-current')).toBe('page');
    expect(host.thumbnails.map((t) => t.page).sort()).toEqual([0, 1, 2, 3]);
    // 竖页 600×800 放进 96×128 正好填满；横页按宽度
    expect(host.thumbnails.find((t) => t.page === 0)).toMatchObject({ width: 96, height: 128 });
    expect(host.thumbnails.find((t) => t.page === 3)).toMatchObject({ width: 96, height: 72 });
    const image = rows()[1]!.querySelector('img');
    expect(image?.getAttribute('src')).toBe('data:image/png;base64,page-1');
  });

  it('页面改了（修订号变了）重新要缩略图', async () => {
    const host = fakeHost();
    await render(host);
    const before = host.thumbnails.length;
    await act(async () => {
      const snapshot = doc().snapshot;
      editorStore.getState().updateSnapshot(ID, {
        ...snapshot,
        pages: snapshot.pages.map((page) => (page.index === 2 ? { ...page, revision: 5 } : page)),
      });
      await Promise.resolve();
    });
    expect(host.thumbnails.slice(before).map((t) => t.page)).toEqual([2]);
  });

  it('点一页翻过去；Ctrl 点加选、减选；Shift 点选一段', async () => {
    await render(fakeHost());
    click(rows()[2]!);
    expect(doc().currentPage).toBe(2);
    expect(scrolledTo).toEqual([2]);
    expect(doc().pageSelection).toEqual([2]);

    click(rows()[0]!, { ctrlKey: true });
    expect(doc().pageSelection).toEqual([0, 2]);
    expect(scrolledTo).toEqual([2]);
    click(rows()[2]!, { ctrlKey: true });
    expect(doc().pageSelection).toEqual([0]);
    // Shift 点从最后点的那一页选起
    click(rows()[3]!, { shiftKey: true });
    expect(doc().pageSelection).toEqual([2, 3]);

    click(rows()[0]!);
    click(rows()[3]!, { shiftKey: true });
    expect(doc().pageSelection).toEqual([0, 1, 2, 3]);
    expect(rows().filter((row) => row.getAttribute('aria-selected') === 'true')).toHaveLength(4);
    expect(container!.textContent).toContain(format(t.pages.selected, { n: 4 }));
  });

  it('上下键换页，Shift 加上下键选一段，Ctrl+A 全选', async () => {
    await render(fakeHost());
    key('ArrowDown');
    expect(doc().currentPage).toBe(1);
    expect(doc().pageSelection).toEqual([1]);
    key('ArrowDown', { shiftKey: true });
    key('ArrowDown', { shiftKey: true });
    expect(doc().currentPage).toBe(3);
    expect(doc().pageSelection).toEqual([1, 2, 3]);
    key('Home');
    expect(doc().pageSelection).toEqual([0]);
    key('a', { ctrlKey: true });
    expect(doc().pageSelection).toEqual([0, 1, 2, 3]);
  });

  it('扫描页带标记，正在识别的那一页说明在识别', async () => {
    await render(fakeHost());
    act(() => {
      editorStore.getState().setOcrScanPages(ID, [1, 2], true);
      editorStore.getState().setOcrPage(ID, 2, { status: 'running', language: 'mixed' });
    });
    expect(rows()[0]!.querySelector('.mg-page-flag')).toBeNull();
    expect(rows()[1]!.getAttribute('aria-label')).toBe(
      `${format(t.pages.row, { n: 2 })}，${t.pages.scan}`,
    );
    expect(rows()[2]!.querySelector('.mg-page-flag.mg-busy')?.getAttribute('title')).toBe(
      t.pages.scanRecognizing,
    );
  });

  function openMenuOn(index: number) {
    act(() => {
      rows()[index]!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }),
      );
    });
  }

  it('面板标题上的“面板菜单”：对选中的页（没选过就是当前页）开右键菜单那几项，开着时再点收起', async () => {
    const host = fakeHost();
    await render(host);
    const button = () =>
      container!.querySelector<HTMLButtonElement>(`[aria-label="${t.panelActions.menu}"]`)!;
    const menu = () => document.querySelector('.mg-page-context-menu');
    expect(button().disabled).toBe(false);
    click(button());
    expect(button().getAttribute('aria-expanded')).toBe('true');
    click(menuItem(t.pages.rotateRight));
    expect(host.rotated).toEqual([[ID, [0], 90]]);
    expect(menu()).toBeNull();
    click(rows()[1]!);
    click(rows()[2]!, { ctrlKey: true });
    click(button());
    expect(menu()!.getAttribute('aria-label')).toBe(format(t.pages.menu, { n: 2 }));
    // 按下时菜单不先自己关掉（不然这一下点完又开了）
    act(() => {
      button().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(menu()).not.toBeNull();
    click(button());
    expect(menu()).toBeNull();
    expect(button().getAttribute('aria-expanded')).toBe('false');
  });

  it('右键菜单：选中的几页重新识别文字；右键没选中的页只对那一页', async () => {
    const host = fakeHost();
    await render(host);
    click(rows()[1]!);
    click(rows()[3]!, { ctrlKey: true });
    openMenuOn(3);
    click(menuItem(format(t.pages.recognizeSome, { n: 2 })));
    expect(host.recognized).toEqual([
      [ID, 1, 'mixed'],
      [ID, 3, 'mixed'],
    ]);
    expect(document.querySelector('.mg-page-context-menu')).toBeNull();

    openMenuOn(0);
    expect(doc().pageSelection).toEqual([0]);
    click(menuItem(t.pages.recognize));
    expect(host.recognized.at(-1)).toEqual([ID, 0, 'mixed']);
  });

  it('右键菜单：选中的几页顺时针、逆时针转 90°，转 180°', async () => {
    const host = fakeHost();
    await render(host);
    click(rows()[0]!);
    click(rows()[2]!, { shiftKey: true });
    openMenuOn(1);
    click(menuItem(t.pages.rotateRight));
    openMenuOn(1);
    click(menuItem(t.pages.rotateLeft));
    openMenuOn(3);
    click(menuItem(t.pages.rotateHalf));
    expect(host.rotated).toEqual([
      [ID, [0, 1, 2], 90],
      [ID, [0, 1, 2], -90],
      [ID, [3], 180],
    ]);
  });

  it('右键「取消裁剪」：选中的几页', async () => {
    const host = fakeHost();
    await render(host);
    click(rows()[0]!);
    click(rows()[2]!, { ctrlKey: true });
    openMenuOn(2);
    click(menuItem(format(t.pages.resetCropSome, { n: 2 })));
    openMenuOn(3);
    click(menuItem(t.pages.resetCrop));
    expect(host.uncropped).toEqual([
      [ID, [0, 2]],
      [ID, [3]],
    ]);
    expect(document.querySelector('.mg-page-context-menu')).toBeNull();
  });

  it('右键「删除页面」删掉选中的页，之后选中并翻到顶上那个位置的页；全选时不能删', async () => {
    const host = fakeHost();
    await render(host);
    click(rows()[1]!);
    click(rows()[2]!, { shiftKey: true });
    openMenuOn(2);
    await act(async () => {
      menuItem(format(t.pages.deletePages, { n: 2 })).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(host.deleted).toEqual([[ID, [1, 2]]]);
    expect(rows()).toHaveLength(2);
    expect(doc().pageSelection).toEqual([1]);
    expect(doc().currentPage).toBe(1);
    expect(scrolledTo.at(-1)).toBe(1);

    key('a', { ctrlKey: true });
    openMenuOn(0);
    expect(menuItem(format(t.pages.deletePages, { n: 2 })).disabled).toBe(true);
    key('Escape');
  });

  it('Delete 键删掉选中的页；全选时只在状态栏说一声', async () => {
    const host = fakeHost();
    await render(host);
    click(rows()[3]!);
    await act(async () => {
      key('Delete');
      await Promise.resolve();
    });
    expect(host.deleted).toEqual([[ID, [3]]]);
    // 删的是最后一页：停在新的最后一页
    expect(doc().pageSelection).toEqual([2]);
    key('a', { ctrlKey: true });
    key('Delete');
    expect(host.deleted).toHaveLength(1);
    expect(editorStore.getState().statusMessage?.text).toBe(t.pages.cannotDeleteAll);
  });

  it('右键在前面、后面插入空白页：和右键的那页一样大，插完选中新页并翻过去', async () => {
    const host = fakeHost();
    await render(host);
    openMenuOn(3);
    await act(async () => {
      menuItem(t.pages.insertBefore).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(host.inserted).toEqual([[ID, 3, 800, 600]]);
    expect(rows()).toHaveLength(5);
    expect(doc().pageSelection).toEqual([3]);
    expect(doc().currentPage).toBe(3);
    expect(scrolledTo.at(-1)).toBe(3);

    click(rows()[0]!);
    click(rows()[1]!, { shiftKey: true });
    openMenuOn(1);
    await act(async () => {
      menuItem(t.pages.insertAfter).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    // 选了几页时插在最后一页后面
    expect(host.inserted.at(-1)).toEqual([ID, 2, 600, 800]);
    expect(doc().pageSelection).toEqual([2]);
  });

  it('右键「从文件插入页面…」插在右键的页后面，插完选中插进来的第一页', async () => {
    const host = fakeHost();
    await render(host);
    openMenuOn(1);
    await act(async () => {
      menuItem(t.pages.insertFile).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(host.insertedFiles).toEqual([[ID, 2]]);
    expect(rows()).toHaveLength(6);
    expect(doc().pageSelection).toEqual([2]);
    expect(doc().currentPage).toBe(2);
  });

  it('右键「提取页面…」把选中的几页交给宿主，页面和选中都不变', async () => {
    const host = fakeHost();
    await render(host);
    click(rows()[3]!);
    click(rows()[1]!, { ctrlKey: true });
    openMenuOn(3);
    act(() => {
      menuItem(format(t.pages.extractPages, { n: 2 })).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(host.extracted).toEqual([[ID, [1, 3]]]);
    expect(rows()).toHaveLength(4);
    expect(doc().pageSelection).toEqual([1, 3]);
  });

  it('宿主能拼版时右键有「拼版…」，选了几页写几页，经 page.impose 命令开对话框', async () => {
    await render({ ...fakeHost(), impose: { start: () => Promise.resolve() } });
    openMenuOn(2);
    expect(menuItem(t.pages.impose).disabled).toBe(false);
    click(rows()[1]!);
    click(rows()[3]!, { ctrlKey: true });
    openMenuOn(3);
    act(() => {
      menuItem(format(t.pages.imposeSome, { n: 2 })).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(ran).toEqual(['page.impose']);
    expect(doc().pageSelection).toEqual([1, 3]);
  });

  it('拖动缩略图挪页：放在一页的上半边是它上面，下半边是它下面；放回原处什么也不做', async () => {
    // 每页高度不一样，好认出是哪一页
    const snapshot = doc().snapshot;
    editorStore.getState().updateSnapshot(ID, {
      ...snapshot,
      pages: snapshot.pages.map((page) => ({ ...page, height: 700 + page.index })),
    });
    const host = fakeHost();
    await render(host);
    const sizes = () => doc().snapshot.pages.map((page) => page.height);
    const original = sizes();
    click(rows()[0]!);
    click(rows()[1]!, { shiftKey: true });
    // 拖选中的第 1 页：带上第 1、2 页，放到第 4 页下半边（最后）
    await drag(0, 3, 'below');
    expect(host.moved).toEqual([[ID, [0, 1], 2]]);
    expect(sizes()).toEqual([original[2], original[3], original[0], original[1]]);
    expect(doc().pageSelection).toEqual([2, 3]);
    expect(doc().currentPage).toBe(2);
    // 拖没选中的第 1 页：只拖它，放到第 2 页上半边，等于没动
    await drag(0, 1, 'above');
    expect(doc().pageSelection).toEqual([0]);
    expect(host.moved).toHaveLength(1);
    // 放到第 3 页上半边：挪到第 2 页
    await drag(0, 2, 'above');
    expect(host.moved.at(-1)).toEqual([ID, [0], 1]);
    expect(doc().pageSelection).toEqual([1]);
  });

  it('拖到一页上面时画一条线，拖完去掉', async () => {
    await render(fakeHost());
    const target = rows()[2]!;
    target.getBoundingClientRect = () => ({ top: 100, height: 40 }) as DOMRect;
    dragEvent(rows()[0]!, 'dragstart');
    dragEvent(target, 'dragover', 104);
    expect(target.classList.contains('mg-drop-above')).toBe(true);
    dragEvent(target, 'dragover', 136);
    expect(rows()[3]!.classList.contains('mg-drop-above')).toBe(true);
    dragEvent(rows()[0]!, 'dragend');
    expect(container!.querySelector('.mg-drop-above, .mg-drop-below')).toBeNull();
  });

  it('Alt 加上下键把选中的页往上、往下挪一页；到头了不动', async () => {
    const host = fakeHost();
    await render(host);
    click(rows()[1]!);
    await act(async () => {
      key('ArrowDown', { altKey: true });
      await Promise.resolve();
    });
    expect(host.moved).toEqual([[ID, [1], 2]]);
    expect(doc().pageSelection).toEqual([2]);
    click(rows()[0]!);
    key('ArrowUp', { altKey: true });
    expect(host.moved).toHaveLength(1);
  });

  it('换字号、调窗口：停在原来看的那一页上，看着别的页时不拽回当前页', async () => {
    // jsdom 不排版：列表看得见多高、尺寸变了的通知都自己给
    const notify: (() => void)[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          notify.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    await render(fakeHost());
    const list = container!.querySelector<HTMLDivElement>('.mg-pages')!;
    let height = 400;
    Object.defineProperty(list, 'clientHeight', { get: () => height });
    const resize = (to: number) => {
      height = to;
      act(() => notify.forEach((callback) => callback()));
    };
    const scroll = (top: number) => {
      act(() => {
        list.scrollTop = top;
        list.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
    };
    const fontSize = (size: 'large' | null) => {
      act(() => editorStore.getState().previewFontSize(size));
    };
    resize(400);
    // 当前页是第 1 页，滚到第 3 页上看
    scroll(2 * 168 + 40);
    fontSize('large');
    expect(list.scrollTop).toBeCloseTo(((2 * 168 + 40) / 168) * 172);
    expect(rows()[0]!.style.height).toBe('172px');
    // 换字号时面板可能分两步变高矮：都不往当前页拽
    resize(392);
    resize(386);
    expect(list.scrollTop).toBeCloseTo(((2 * 168 + 40) / 168) * 172);
    fontSize(null);
    expect(list.scrollTop).toBeCloseTo(2 * 168 + 40);

    // 当前页整行看得见时，面板变矮了还是让它看得见
    scroll(0);
    click(rows()[1]!);
    expect(list.scrollTop).toBe(0);
    resize(200);
    expect(list.scrollTop).toBe(2 * 168 - 200);
  });

  it('不是宿主打开的文档时菜单项不能点；没有宿主时只画页框', async () => {
    await render(fakeHost(false));
    openMenuOn(0);
    for (const label of [
      t.pages.rotateRight,
      t.pages.rotateLeft,
      t.pages.resetCrop,
      t.pages.insertBefore,
      t.pages.insertAfter,
      t.pages.insertFile,
      t.pages.deletePage,
      t.pages.extractPage,
      t.pages.recognize,
    ]) {
      expect(menuItem(label).disabled).toBe(true);
    }
    act(() => root?.unmount());
    container?.remove();
    await render(null);
    expect(rows()).toHaveLength(4);
    expect(container!.querySelector('img')).toBeNull();
  });
});
