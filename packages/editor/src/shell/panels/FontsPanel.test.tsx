// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { DocumentFont } from '@magpdf/protocol';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { canvasRegistry } from '../../canvas/canvasController';
import type { CanvasController } from '../../canvas/canvasController';
import type { DocumentEditor, PageFontList } from '../../document/documentEditor';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { FontsPanel } from './FontsPanel';
import type { PanelVisibility } from './FontsPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'fonts-doc';
const OTHER = 'fonts-other';
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let scrolledTo: number[] = [];

function openDoc(id: string, count: number) {
  editorStore.getState().openDocument({
    id,
    name: `${id}.pdf`,
    dirty: false,
    version: 0,
    pages: Array.from({ length: count }, (_, index) => ({
      index,
      width: 600,
      height: 800,
      objects: [],
    })),
  });
}

beforeEach(() => {
  scrolledTo = [];
  canvasRegistry.set(ID, {
    scrollToPage: (index: number) => scrolledTo.push(index),
  } as unknown as CanvasController);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  canvasRegistry.delete(ID);
  editorStore.getState().closeDocument(ID);
  editorStore.getState().closeDocument(OTHER);
});

type Script = Readonly<Record<number, readonly DocumentFont[]>>;

const font = (
  name: string,
  state: DocumentFont['state'],
  uses = 1,
  family?: string,
): DocumentFont => ({ name, state, uses, ...(family ? { family } : {}) });

interface Hosted {
  readonly host: EditorHost;
  /** 问过的每一批 */
  readonly asked: (readonly number[])[];
}

/** 引擎打开的文档的宿主：按脚本回答，每份文档每页的字体在 `scriptOf` 里（没写的页没有字体） */
function hostWith(scriptOf: (documentId: string) => Script): Hosted {
  const asked: (readonly number[])[] = [];
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: (id) =>
      ({
        documentFonts: (pages: readonly number[]) => {
          asked.push(pages);
          return Promise.resolve(pages.map((page) => ({ page, fonts: scriptOf(id)[page] ?? [] })));
        },
      }) as unknown as DocumentEditor,
    onNotice: () => () => undefined,
  };
  return { host, asked };
}

/** 每份文档都是同一份脚本 */
const engineHost = (script: Script): Hosted => hostWith(() => script);

/** 一次问：问的页，以及由测试决定怎么回答 */
interface Pending {
  readonly pages: readonly number[];
  resolve(result: PageFontList[]): void;
  reject(error: unknown): void;
}

/** 回答由测试放行的宿主：看得到扫描中的样子 */
function slowHost() {
  const pending: Pending[] = [];
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () =>
      ({
        documentFonts: (pages: readonly number[]) =>
          new Promise<readonly PageFontList[]>((resolve, reject) => {
            pending.push({ pages, resolve, reject });
          }),
      }) as unknown as DocumentEditor,
    onNotice: () => () => undefined,
  };
  return { host, pending };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

async function render(host: EditorHost | null, api?: PanelVisibility): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorHostContext.Provider value={host}>
        <FontsPanel {...(api ? { api } : {})} />
      </EditorHostContext.Provider>,
    );
  });
  await settle();
  return container;
}

const rows = (view: HTMLElement) => [...view.querySelectorAll<HTMLButtonElement>('.mg-fonts-row')];
const text = (element: Element | null | undefined) => element?.textContent ?? '';

/** 五款字体，五种状态，分在两页上 */
const FIVE: Script = {
  0: [
    font('Arial', 'embedded', 1),
    font('Foo-Regular', 'missing', 2),
    font('Helvetica', 'standard', 3),
  ],
  1: [font('SimSun', 'system', 4, '宋体'), font('Georgia', 'subset', 5)],
};

describe('字体面板：列表', () => {
  it('五种状态：标签的字和悬停说明照约定，缺失的带警告图标；排序是缺失、电脑上有、标准字体、子集、已嵌入', async () => {
    openDoc(ID, 2);
    const view = await render(engineHost(FIVE).host);
    const list = rows(view);
    expect(list.map((row) => row.dataset.state)).toEqual([
      'missing',
      'system',
      'standard',
      'subset',
      'embedded',
    ]);
    expect(list.map((row) => text(row.querySelector('.mg-fonts-name')))).toEqual([
      'Foo-Regular',
      '宋体（SimSun）',
      'Helvetica',
      'Georgia',
      'Arial',
    ]);
    const tags = list.map((row) => row.querySelector<HTMLElement>('.mg-fonts-state')!);
    expect(tags.map((tag) => tag.textContent)).toEqual([
      '缺失',
      '未嵌入 · 电脑上有',
      '未嵌入 · 标准字体',
      '已嵌入（子集）',
      '已嵌入',
    ]);
    expect(tags.map((tag) => tag.title)).toEqual([
      '文档里没有带这款字体，这台电脑上也没有，现在显示用的是替代字体，打印出来、别人打开时可能不一样。',
      '文档里没有带这款字体，现在用的是这台电脑上的；别的电脑上没有的话显示会不一样。',
      '文档里没有带这款字体，阅读器都自带相近的字体，显示基本一致。',
      '文档里只有用到的那些字；用这款字体改字、加字时，没有的字会换一款字体。',
      '字体在文档里，换一台电脑也是这个样子。',
    ]);
    // 只有缺失的标签带警告图标和警告样式
    expect(tags.map((tag) => tag.querySelector('svg') !== null)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(tags.map((tag) => tag.classList.contains('is-missing'))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(list[0]!.classList.contains('is-missing')).toBe(true);
  });

  it('名字：有族名而且和名字不一样，族名在前、PDF 里的名字在括号里；名字是空的写“没有名字的字体（Type3）”；全名在 title 里', async () => {
    openDoc(ID, 1);
    const view = await render(
      engineHost({
        0: [
          font('SimSun', 'system', 1, '宋体'),
          font('Arial', 'system', 1, 'Arial'),
          font('', 'embedded', 1),
          font('Some-Very-Long-Font-Name-That-Does-Not-Fit-In-The-Panel', 'missing'),
        ],
      }).host,
    );
    const names = rows(view).map((row) => row.querySelector<HTMLElement>('.mg-fonts-name')!);
    // 缺失的在最前，嵌入了的（Type3）在最后；中间两款电脑上有的谁先谁后由排序规则定
    expect(names[0]!.textContent).toBe('Some-Very-Long-Font-Name-That-Does-Not-Fit-In-The-Panel');
    expect(names[3]!.textContent).toBe('没有名字的字体（Type3）');
    expect(
      names
        .slice(1, 3)
        .map((name) => name.textContent)
        .sort(),
    ).toEqual(['Arial', '宋体（SimSun）'].sort());
    expect(names.map((name) => name.title)).toEqual(names.map((name) => name.textContent));
  });

  it('第二行：用在哪些页，连续的页并成一段；文字对象的个数不显示', async () => {
    openDoc(ID, 8);
    const view = await render(
      engineHost({
        0: [font('Arial', 'embedded', 5)],
        1: [font('Arial', 'embedded', 3)],
        2: [font('Arial', 'embedded', 2)],
        6: [font('Arial', 'embedded', 2)],
      }).host,
    );
    const [row] = rows(view);
    expect(text(row!.querySelector('.mg-fonts-usage'))).toBe('第 1–3、7 页');
  });

  it('同一款字体在各页的结果合成一行：名字和状态都相同才算一款', async () => {
    openDoc(ID, 3);
    const view = await render(
      engineHost({
        0: [font('SimSun', 'embedded', 1)],
        1: [font('SimSun', 'system', 1, '宋体')],
        2: [font('SimSun', 'embedded', 1)],
      }).host,
    );
    expect(
      rows(view).map((row) => [row.dataset.state, text(row.querySelector('.mg-fonts-usage'))]),
    ).toEqual([
      ['system', '第 2 页'],
      ['embedded', '第 1、3 页'],
    ]);
  });

  it('行是按钮，Tab 能走到；列表有名字', async () => {
    openDoc(ID, 2);
    const view = await render(engineHost(FIVE).host);
    for (const row of rows(view)) {
      expect(row.tagName).toBe('BUTTON');
      expect(row.type).toBe('button');
      expect(row.tabIndex).toBe(0);
    }
    expect(view.querySelector('ul.mg-fonts-list')?.getAttribute('aria-label')).toBe(t.fonts.list);
  });

  it('焦点在行上时 Tab、空格不传到窗口（外壳在那里把它们当画布快捷键拦掉）；别的键照传', async () => {
    openDoc(ID, 2);
    const view = await render(engineHost(FIVE).host);
    const [row] = rows(view);
    const seen: string[] = [];
    const listen = (event: KeyboardEvent) => seen.push(event.key);
    window.addEventListener('keydown', listen);
    try {
      for (const key of ['Tab', ' ', 'Enter', 'v']) {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        act(() => {
          row!.dispatchEvent(event);
        });
        // 行自己不拦默认行为：Tab 走焦点、空格触发点击都是浏览器做的
        expect(event.defaultPrevented).toBe(false);
      }
      expect(seen).toEqual(['Enter', 'v']);
    } finally {
      window.removeEventListener('keydown', listen);
    }
  });
});

describe('字体面板：顶上一行和缺失的说明', () => {
  it('查完了：共几款字体；有缺失的加“，1 款缺失”，缺失那几个字单独一块（警告色）', async () => {
    openDoc(ID, 2);
    const view = await render(engineHost(FIVE).host);
    const summary = view.querySelector('.mg-fonts-summary')!;
    expect(summary.classList.contains('is-done')).toBe(true);
    expect(text(summary.querySelector('.mg-fonts-summary-text'))).toBe('共 5 款字体');
    expect(text(summary.querySelector('.mg-fonts-summary-missing'))).toBe('，1 款缺失');
    expect(summary.textContent).toBe('共 5 款字体，1 款缺失');
  });

  it('没有缺失的：只有“共 n 款字体”，也没有说明', async () => {
    openDoc(ID, 1);
    const view = await render(
      engineHost({ 0: [font('Arial', 'embedded'), font('Helvetica', 'standard')] }).host,
    );
    expect(view.querySelector('.mg-fonts-summary')?.textContent).toBe('共 2 款字体');
    expect(view.querySelector('.mg-fonts-summary-missing')).toBeNull();
    expect(view.querySelector('.mg-fonts-notice')).toBeNull();
  });

  it('有 1 款缺失：列表下面的说明和约定的一字不差，带警告图标', async () => {
    openDoc(ID, 2);
    const view = await render(engineHost(FIVE).host);
    const notice = view.querySelector('.mg-fonts-notice')!;
    expect(notice.textContent).toBe(
      '有 1 款字体缺失：显示用的是替代字体。要让别的电脑上看到的一样，需要在这台电脑上装上这款字体，或者让发文件的人把字体嵌进去。',
    );
    expect(notice.querySelector('svg')).not.toBeNull();
    // 说明在列表的下面
    const list = view.querySelector('.mg-fonts-list')!;
    expect(list.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('缺失的不止一款：几款都写上，“装上这几款字体”', async () => {
    openDoc(ID, 1);
    const view = await render(engineHost({ 0: [font('A', 'missing'), font('B', 'missing')] }).host);
    expect(view.querySelector('.mg-fonts-notice')?.textContent).toBe(
      format(t.fonts.missingNoticeMany, { count: 2 }),
    );
    expect(view.querySelector('.mg-fonts-summary')?.textContent).toBe('共 2 款字体，2 款缺失');
    expect(view.querySelector('.mg-fonts-notice')?.textContent).toContain('装上这几款字体');
  });
});

describe('字体面板：扫描中、没有字体、读不出来', () => {
  it('扫描中：写已查几页，带细进度条；一批回来了更新；查完了换成汇总，进度条没了', async () => {
    openDoc(ID, 45);
    const { host, pending } = slowHost();
    const view = await render(host);
    const summary = () => view.querySelector('.mg-fonts-summary')!;
    expect(summary().classList.contains('is-scanning')).toBe(true);
    expect(text(summary().querySelector('.mg-fonts-summary-text'))).toBe('已查 0 / 45 页…');
    const bar = () => view.querySelector<HTMLElement>('.mg-fonts-progress')!;
    expect(bar().getAttribute('role')).toBe('progressbar');
    expect(bar().getAttribute('aria-valuenow')).toBe('0');
    expect(bar().getAttribute('aria-valuemax')).toBe('45');
    // 还没有结果：不说“没有用到字体”
    expect(view.querySelector('.mg-fonts-none')).toBeNull();
    expect(view.querySelector('.mg-fonts-list')).toBeNull();

    await act(async () => {
      pending[0]!.resolve(
        pending[0]!.pages.map((page) => ({ page, fonts: [font('Arial', 'embedded', 1)] })),
      );
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(text(summary().querySelector('.mg-fonts-summary-text'))).toBe('已查 20 / 45 页…');
    expect(bar().getAttribute('aria-valuenow')).toBe('20');
    expect(bar().querySelector<HTMLElement>('.mg-fonts-progress-bar')!.style.width).toBe('44%');
    // 旁边已经有结果了：先列出来
    expect(rows(view)).toHaveLength(1);
    expect(text(rows(view)[0]!.querySelector('.mg-fonts-usage'))).toBe('第 1–20 页');

    for (let i = 1; i < 3; i++) {
      await act(async () => {
        pending[i]!.resolve(
          pending[i]!.pages.map((page) => ({ page, fonts: [font('Arial', 'embedded', 1)] })),
        );
        for (let n = 0; n < 8; n++) await Promise.resolve();
      });
    }
    expect(summary().classList.contains('is-done')).toBe(true);
    expect(summary().textContent).toBe('共 1 款字体');
    expect(view.querySelector('.mg-fonts-progress')).toBeNull();
    expect(text(rows(view)[0]!.querySelector('.mg-fonts-usage'))).toBe('第 1–45 页');
  });

  it('扫完了，整份文档没有文字：说“这份文档里没有用到字体”，没有列表', async () => {
    openDoc(ID, 3);
    const view = await render(engineHost({}).host);
    expect(text(view.querySelector('.mg-fonts-none'))).toBe('这份文档里没有用到字体');
    expect(view.querySelector('.mg-fonts-list')).toBeNull();
    expect(view.querySelector('.mg-fonts-summary')).toBeNull();
    expect(view.querySelector('.mg-fonts-notice')).toBeNull();
  });

  it('没有查成：说“字体列表读不出来”，带“重试”；点重试重新查，查成了列出来', async () => {
    openDoc(ID, 2);
    const { host, pending } = slowHost();
    const view = await render(host);
    await act(async () => {
      pending[0]!.reject({ code: 9001, message: '引擎没有回应' });
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    const failed = view.querySelector('.mg-fonts-failed')!;
    expect(failed.getAttribute('role')).toBe('alert');
    expect(text(failed.querySelector('.mg-fonts-failed-text'))).toBe('字体列表读不出来');
    // 原因放在悬停说明里
    expect(failed.querySelector<HTMLElement>('.mg-fonts-failed-text')!.title).toBe('引擎没有回应');
    const retry = failed.querySelector<HTMLButtonElement>('button.mg-fonts-retry')!;
    expect(retry.textContent).toBe('重试');
    expect(view.querySelector('.mg-fonts-list')).toBeNull();
    expect(view.querySelector('.mg-fonts-summary')).toBeNull();

    act(() => retry.click());
    expect(pending).toHaveLength(2);
    expect(view.querySelector('.mg-fonts-failed')).toBeNull();
    expect(text(view.querySelector('.mg-fonts-summary-text'))).toBe('已查 0 / 2 页…');
    await act(async () => {
      pending[1]!.resolve([
        { page: 0, fonts: [font('Arial', 'system', 1, 'Arial')] },
        { page: 1, fonts: [] },
      ]);
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(view.querySelector('.mg-fonts-failed')).toBeNull();
    expect(rows(view)).toHaveLength(1);
    expect(view.querySelector('.mg-fonts-summary')?.textContent).toBe('共 1 款字体');
  });
});

describe('字体面板：没有文档、模拟文档', () => {
  it('没有打开的文档：照别的面板的空状态', async () => {
    const view = await render(engineHost({}).host);
    expect(text(view.querySelector('.mg-empty'))).toBe(t.fonts.noDocument);
    expect(view.querySelector('.mg-fonts-summary')).toBeNull();
  });

  it('模拟文档（宿主不认得，没有修改入口）：说不是引擎打开的，看不到字体；不查', async () => {
    openDoc(ID, 3);
    const host: EditorHost = {
      openDocument: () => Promise.resolve(),
      tileProvider: () => undefined,
      documentEditor: () => undefined,
      onNotice: () => () => undefined,
    };
    const view = await render(host);
    const message = view.querySelector('.mg-fonts-unavailable')!;
    expect(message.classList.contains('mg-empty')).toBe(true);
    expect(message.textContent).toContain('这份文档不是引擎打开的，看不到字体');
    expect(view.querySelector('.mg-fonts-summary')).toBeNull();
    expect(view.querySelector('.mg-fonts-list')).toBeNull();
  });

  it('没有宿主（只有模拟文档的开发页面）：一样的说法', async () => {
    openDoc(ID, 3);
    const view = await render(null);
    expect(text(view.querySelector('.mg-fonts-unavailable'))).toBe(t.fonts.unavailable);
  });

  it('宿主给的修改入口不会查字体：也是同样的说法', async () => {
    openDoc(ID, 3);
    const host: EditorHost = {
      openDocument: () => Promise.resolve(),
      tileProvider: () => undefined,
      documentEditor: () => ({}) as DocumentEditor,
      onNotice: () => () => undefined,
    };
    const view = await render(host);
    expect(view.querySelector('.mg-fonts-unavailable')).not.toBeNull();
  });
});

describe('字体面板：点一行翻页', () => {
  /** 当前页是第 1 页（页序号 0）：Arial 用在第 4、8 页，Verdana 用在第 1 页，Georgia 用在第 6 页 */
  const SCRIPT: Script = {
    0: [font('Verdana', 'system', 2, 'Verdana')],
    3: [font('Arial', 'embedded', 1)],
    5: [font('Georgia', 'embedded', 1)],
    7: [font('Arial', 'embedded', 1)],
  };

  const rowOf = (view: HTMLElement, name: string) =>
    rows(view).find((row) => text(row.querySelector('.mg-fonts-name')).startsWith(name))!;

  it('翻到用它的页里离当前页最近的一页；当前页就有它就不动', async () => {
    openDoc(ID, 8);
    const view = await render(engineHost(SCRIPT).host);
    expect(editorStore.getState().documents[ID]!.currentPage).toBe(0);

    // 当前页（第 1 页）就用着 Verdana：不动
    act(() => rowOf(view, 'Verdana').click());
    expect(editorStore.getState().documents[ID]!.currentPage).toBe(0);
    expect(scrolledTo).toEqual([]);

    // Arial 用在第 4、8 页：最近的是第 4 页（页序号 3）
    act(() => rowOf(view, 'Arial').click());
    expect(editorStore.getState().documents[ID]!.currentPage).toBe(3);
    expect(scrolledTo).toEqual([3]);

    // 现在在第 4 页（页序号 3）：Arial 就在这一页，不动；Georgia 用在第 6 页，翻过去
    act(() => rowOf(view, 'Arial').click());
    expect(scrolledTo).toEqual([3]);
    act(() => rowOf(view, 'Georgia').click());
    expect(editorStore.getState().documents[ID]!.currentPage).toBe(5);
    expect(scrolledTo).toEqual([3, 5]);

    // 现在在第 6 页（页序号 5）：Arial 在第 4、8 页，一样近，取后面的第 8 页
    act(() => rowOf(view, 'Arial').click());
    expect(editorStore.getState().documents[ID]!.currentPage).toBe(7);
    expect(scrolledTo).toEqual([3, 5, 7]);
  });

  it('点过的那一行高亮（is-selected、aria-current）；点另一行高亮换过去', async () => {
    openDoc(ID, 8);
    const view = await render(engineHost(SCRIPT).host);
    expect(rows(view).some((row) => row.classList.contains('is-selected'))).toBe(false);
    act(() => rowOf(view, 'Arial').click());
    expect(rowOf(view, 'Arial').classList.contains('is-selected')).toBe(true);
    expect(rowOf(view, 'Arial').getAttribute('aria-current')).toBe('true');
    expect(rowOf(view, 'Georgia').getAttribute('aria-current')).toBeNull();
    // 点另一行：高亮换到它身上，前一行的去掉
    act(() => rowOf(view, 'Verdana').click());
    expect(rows(view).filter((row) => row.classList.contains('is-selected'))).toEqual([
      rowOf(view, 'Verdana'),
    ]);
  });

  it('没有画布控制器（画布还没挂上）：页照样记下来，不出错', async () => {
    openDoc(ID, 8);
    canvasRegistry.delete(ID);
    const view = await render(engineHost(SCRIPT).host);
    act(() => rowOf(view, 'Arial').click());
    expect(editorStore.getState().documents[ID]!.currentPage).toBe(3);
  });
});

describe('字体面板：面板被盖住、换文档', () => {
  function fakeApi(initial: boolean) {
    let visible = initial;
    const listeners = new Set<(event: { readonly isVisible: boolean }) => void>();
    const api: PanelVisibility = {
      get isVisible() {
        return visible;
      },
      onDidVisibilityChange: (listener) => {
        listeners.add(listener);
        return { dispose: () => void listeners.delete(listener) };
      },
    };
    return {
      api,
      set(next: boolean) {
        visible = next;
        for (const listener of [...listeners]) listener({ isVisible: next });
      },
      get listeners() {
        return listeners.size;
      },
    };
  }

  it('标签页被别的标签盖住时不查；露出来了才开始查', async () => {
    openDoc(ID, 2);
    const { host, asked } = engineHost(FIVE);
    const panel = fakeApi(false);
    const view = await render(host, panel.api);
    expect(asked).toEqual([]);
    expect(rows(view)).toHaveLength(0);

    await act(async () => panel.set(true));
    await settle();
    expect(asked).toEqual([[0, 1]]);
    expect(rows(view)).toHaveLength(5);
  });

  it('卸载时不再听标签页的变化', async () => {
    openDoc(ID, 2);
    const panel = fakeApi(true);
    await render(engineHost(FIVE).host, panel.api);
    expect(panel.listeners).toBe(1);
    act(() => root!.unmount());
    root = null;
    expect(panel.listeners).toBe(0);
  });

  it('换了当前文档：列表换成那份文档的字体，点过的那一行不再算选中', async () => {
    openDoc(ID, 4);
    openDoc(OTHER, 4);
    editorStore.getState().activateDocument(ID);
    const scripts: Record<string, Script> = {
      [ID]: { 1: [font('Arial', 'embedded')] },
      [OTHER]: { 2: [font('Arial', 'embedded'), font('Zapf', 'missing')] },
    };
    const { host } = hostWith((id) => scripts[id] ?? {});
    const view = await render(host);
    expect(rows(view)).toHaveLength(1);
    act(() => rows(view)[0]!.click());
    expect(rows(view)[0]!.classList.contains('is-selected')).toBe(true);

    await act(async () => editorStore.getState().activateDocument(OTHER));
    await settle();
    expect(rows(view).map((row) => text(row.querySelector('.mg-fonts-name')))).toEqual([
      'Zapf',
      'Arial',
    ]);
    expect(rows(view).some((row) => row.classList.contains('is-selected'))).toBe(false);
  });
});
