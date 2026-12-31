// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import { editorStore } from '../store/editorStore';
import { EditorHostContext } from './editorHost';
import type { EditorHost } from './editorHost';
import { StatusBar, statusMessageMs } from './StatusBar';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';
import { TEXT_NAMES_DELAY_MS } from './textNames';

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
  act(() => editorStore.getState().setStatusMessage(null));
});

// 状态栏只在点按钮时才用到命令，多数用例只看画出来的样子
function render(commands: Partial<ShellCommands> = {}, devTools?: boolean) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={commands as ShellCommands}>
        <StatusBar {...(devTools === undefined ? {} : { devTools })} />
      </ShellContext.Provider>,
    ),
  );
  return () => container!.querySelector<HTMLElement>('.mg-status-message');
}

describe('状态栏：结果提示的色调', () => {
  it('平常的结果没有 is-warning（绿字）', () => {
    const message = render();
    expect(message()).toBeNull();
    act(() => editorStore.getState().setStatusMessage('已保存'));
    expect(message()?.textContent).toBe('已保存');
    expect(message()?.classList.contains('is-warning')).toBe(false);
  });

  it('要注意的结果有 is-warning（黄字），文字照常显示', () => {
    const message = render();
    act(() =>
      editorStore
        .getState()
        .setStatusMessage('拆分完成，共 12 页，有 2 个条码可能扫不出', 'warning'),
    );
    expect(message()?.textContent).toBe('拆分完成，共 12 页，有 2 个条码可能扫不出');
    expect(message()?.classList.contains('is-warning')).toBe(true);
    expect(message()?.getAttribute('role')).toBe('status');
  });

  it('下一条平常的结果不沿用上一条的色调', () => {
    const message = render();
    act(() => editorStore.getState().setStatusMessage('有问题', 'warning'));
    expect(message()?.classList.contains('is-warning')).toBe(true);
    act(() => editorStore.getState().setStatusMessage('已保存'));
    expect(message()?.classList.contains('is-warning')).toBe(false);
  });
});

describe('状态栏：套打填了几项', () => {
  const text = () => container!.querySelector('.mg-status-fill')?.textContent ?? null;

  function open(backdrop: boolean, overflow: boolean) {
    const field = mockComponentObject(
      'f1',
      'text',
      { ...COMPONENT_DEFAULTS.text, content: '收货人' },
      { x: 100, y: 100 },
    );
    const empty = mockComponentObject(
      'f2',
      'text',
      { ...COMPONENT_DEFAULTS.text, content: '' },
      { x: 100, y: 200 },
    );
    const overflowing = {
      ...field,
      component: { ...field.component!, box: { size: 6, overflow: true, scale: 1 } },
    };
    act(() =>
      editorStore.getState().openDocument({
        id: 'fill',
        name: '套打.pdf',
        dirty: false,
        version: 0,
        pages: [
          {
            index: 0,
            width: 600,
            height: 800,
            objects: [
              ...(backdrop
                ? [
                    {
                      id: 'bg',
                      type: 'image' as const,
                      name: '套打底图',
                      bbox: { x: 0, y: 0, width: 600, height: 800 },
                      backdrop: true,
                    },
                  ]
                : []),
              overflow ? overflowing : field,
              empty,
            ],
          },
        ],
      }),
    );
  }

  afterEach(() => {
    act(() => editorStore.getState().closeDocument('fill'));
  });

  it('套打文档写已填几项，有放不下的再写几项超出格子', () => {
    render();
    open(true, false);
    expect(text()).toBe('已填 1 项，共 2 项');
    act(() => editorStore.getState().closeDocument('fill'));
    open(true, true);
    expect(text()).toBe('已填 1 项，共 2 项，1 项超出格子');
  });

  it('不是套打文档不写', () => {
    render();
    open(false, true);
    expect(text()).toBeNull();
  });
});

describe('状态栏：长度单位', () => {
  afterEach(() => {
    act(() => {
      editorStore.getState().setSettings(DEFAULT_SETTINGS);
      editorStore.getState().setPointer(null);
      editorStore.getState().closeDocument('units');
    });
  });

  it('页面尺寸和光标坐标按偏好设置的单位写', () => {
    act(() =>
      editorStore.getState().openDocument({
        id: 'units',
        name: '单位.pdf',
        dirty: false,
        version: 0,
        pages: [{ index: 0, width: 595.28, height: 841.89, objects: [] }],
      }),
    );
    render();
    act(() => editorStore.getState().setPointer({ page: 0, x: 72, y: 36 }));
    expect(container!.textContent).toContain('210×297 mm');
    expect(container!.querySelector('.mg-status-pointer')?.textContent).toBe('X 25.40  Y 12.70 mm');
    act(() => editorStore.getState().setSettings({ ...DEFAULT_SETTINGS, unit: 'pt' }));
    expect(container!.textContent).toContain('595×842 pt');
    expect(container!.querySelector('.mg-status-pointer')?.textContent).toBe('X 72.0  Y 36.0 pt');
    act(() => editorStore.getState().setSettings({ ...DEFAULT_SETTINGS, unit: 'px' }));
    expect(container!.textContent).toContain('794×1123 px');
    expect(container!.querySelector('.mg-status-pointer')?.textContent).toBe('X 96.0  Y 48.0 px');
  });
});

describe('状态栏：结果提示留多久', () => {
  it('短的留 4 秒', () => {
    expect(statusMessageMs('已保存')).toBe(4000);
    expect(statusMessageMs('拆分完成，共 12 页，没有找到条码')).toBe(4000);
  });

  it('长的按字数加长，最多 10 秒', () => {
    const created =
      '已从模板“箱唛（主唛、侧唛）”新建。改好内容后，用 文件 > 批量生成… 按件数生成。';
    expect(statusMessageMs(created)).toBe(Array.from(created).length * 150);
    expect(statusMessageMs(created)).toBeGreaterThan(6000);
    expect(statusMessageMs('字'.repeat(200))).toBe(10000);
  });

  it('完整的提示放在 title 里（窗口窄时文字会截成省略号）', () => {
    const message = render();
    act(() => editorStore.getState().setStatusMessage('已保存'));
    expect(message()?.title).toBe('已保存');
  });

  it('后面带按钮的按最长的留', () => {
    expect(statusMessageMs('已导出 2 张图', true)).toBe(10000);
  });
});

describe('状态栏：提示后面的按钮', () => {
  const button = () => container!.querySelector<HTMLButtonElement>('.mg-status-action');

  afterEach(() => vi.useRealTimers());

  it('带按钮的提示在后面画出按钮，点了做事；换一句不带的就没有了', () => {
    let runs = 0;
    const message = render();
    expect(button()).toBeNull();
    act(() =>
      editorStore
        .getState()
        .setStatusMessage('已导出 2 张图', undefined, { label: '打开文件夹', run: () => runs++ }),
    );
    expect(message()?.textContent).toBe('已导出 2 张图');
    expect(button()?.textContent).toBe('打开文件夹');
    act(() => button()!.click());
    expect(runs).toBe(1);
    act(() => editorStore.getState().setStatusMessage('已保存'));
    expect(button()).toBeNull();
  });

  it('提示和按钮一起留 10 秒', () => {
    vi.useFakeTimers();
    const message = render();
    act(() =>
      editorStore
        .getState()
        .setStatusMessage('已导出 2 张图', undefined, { label: '打开文件夹', run: () => {} }),
    );
    act(() => vi.advanceTimersByTime(9999));
    expect(button()).not.toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(message()).toBeNull();
    expect(button()).toBeNull();
  });
});

describe('状态栏：任务进度', () => {
  afterEach(() => act(() => editorStore.getState().setRunningJob(null)));

  it('优化保存写“正在优化 3/12…”，点“取消”取消这个任务', () => {
    const cancelled: number[] = [];
    const host = { cancelJob: (jobId: number) => cancelled.push(jobId) } as unknown as EditorHost;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <ShellContext.Provider value={{} as ShellCommands}>
          <EditorHostContext.Provider value={host}>
            <StatusBar />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    act(() =>
      editorStore.getState().setRunningJob({ jobId: 7, kind: 'optimize', done: 3, total: 12 }),
    );
    const progress = () => container!.querySelector<HTMLElement>('.mg-status-batch');
    expect(progress()?.textContent).toBe(`正在优化 3/12…${t.batch.stop}`);
    act(() => progress()!.querySelector('button')!.click());
    expect(cancelled).toEqual([7]);
  });
});

describe('状态栏：开发用的按钮', () => {
  const buttons = () => [...container!.querySelectorAll<HTMLButtonElement>('button')];

  it('打包出来的程序里没有帧时间和性能基准两个按钮', () => {
    render();
    expect(buttons()).toHaveLength(0);
    expect(container!.textContent).not.toContain(t.status.frameStatsOff);
    expect(container!.textContent).not.toContain(t.menuItems.benchmark);
  });

  it('开发版里有，点了分别开帧时间统计、跑基准', () => {
    const calls: string[] = [];
    render(
      {
        toggleFrameStats: () => calls.push('stats'),
        runBenchmark: () => calls.push('benchmark'),
      },
      true,
    );
    const [stats, benchmark] = buttons();
    expect(stats!.textContent).toBe(t.status.frameStatsOff);
    expect(benchmark!.textContent).toBe(t.menuItems.benchmark);
    act(() => stats!.click());
    act(() => benchmark!.click());
    expect(calls).toEqual(['stats', 'benchmark']);
  });
});

describe('状态栏：选中几个数的合计', () => {
  const DOC = 'sum';
  /** 换掉的系统剪贴板：写进来的字记在这里，不碰真的剪贴板。 */
  let writeText = vi.fn<(text: string) => Promise<void>>();

  beforeEach(() => {
    writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  afterEach(() => {
    act(() => {
      editorStore.getState().setPlacing(null);
      editorStore.getState().clearPermissionRequest();
      editorStore.getState().closeDocument(DOC);
    });
    Reflect.deleteProperty(navigator, 'clipboard');
    vi.useRealTimers();
  });

  const textObject = (id: string, value?: string): PageObject => ({
    id,
    type: 'text',
    name: '文字',
    bbox: { x: 10, y: 10, width: 60, height: 12 },
    ...(value === undefined
      ? {}
      : { appearance: { kind: 'text', text: value, fontSize: 9, color: '#000' } }),
  });

  /** 开一份模拟文档，一页上几段字（`t0`、`t1`……），全选上。 */
  function open(values: readonly string[], extra: Partial<PageObject> = {}) {
    act(() => {
      const state = editorStore.getState();
      state.openDocument({
        id: DOC,
        name: '金额.pdf',
        dirty: false,
        version: 0,
        pages: [
          {
            index: 0,
            width: 600,
            height: 800,
            objects: values.map((value, i) => ({ ...textObject(`t${i}`, value), ...extra })),
          },
        ],
      });
      state.setSelection(
        DOC,
        values.map((_, i) => `t${i}`),
      );
    });
  }

  const select = (...ids: string[]) => act(() => editorStore.getState().setSelection(DOC, ids));
  const sum = () => container!.querySelector<HTMLElement>('.mg-status-sum');
  const sumText = () => sum()?.textContent ?? null;
  const button = () => container!.querySelector<HTMLButtonElement>('.mg-status-total');
  const recorded = () => editorStore.getState().documents[DOC]!.lastSum;
  const status = () => editorStore.getState().statusMessage;

  it('选中三个数：“已选 n 个对象”后面接合计、个数、平均', () => {
    render();
    open(['      8,650.96', '0.00', ' 53.40']);
    expect(container!.textContent).toContain('已选 3 个对象合计 8,704.36 · 3 个数 · 平均 2,901.45');
    expect(button()!.textContent).toBe('合计 8,704.36');
    expect(button()!.title).toBe(t.status.sumCopyHint);
    expect(sum()!.classList.contains('mg-status-stale')).toBe(false);
  });

  it('选中的东西里不是数的（标题、编码、行号、图片）不算', () => {
    render();
    open(['Total', '7706.02.63', '8,650.96', '53.40', '003']);
    expect(sumText()).toBe('合计 8,704.36 · 2 个数 · 平均 4,352.18');
    expect(container!.textContent).toContain('已选 5 个对象');
  });

  it('认出的数不到两个：什么也不加', () => {
    render();
    open(['8,650.96', 'Duty', '37.']);
    expect(sum()).toBeNull();
    expect(recorded()).toBeUndefined();
    select('t0');
    expect(sum()).toBeNull();
  });

  it('带单位的照单位写', () => {
    render();
    open(['3264.00 KG', '98 kg']);
    expect(sumText()).toBe('合计 3362.00 KG · 2 个数 · 平均 1681.00 KG');
    act(() => editorStore.getState().closeDocument(DOC));
    open(['38.2%', '12.5%']);
    expect(sumText()).toBe('合计 50.7% · 2 个数 · 平均 25.4%');
  });

  it('单位不一样：不给合计，说有哪几种（最多三个）', () => {
    render();
    open(['3264 KG', '98 CTN']);
    expect(sumText()).toBe('选中的数单位不一样（KG、CTN），没有合计');
    expect(button()).toBeNull();
    expect(recorded()).toBeUndefined();
    act(() => editorStore.getState().closeDocument(DOC));
    open(['1', '2 KG', '3 CTN', '4%']);
    expect(sumText()).toBe('选中的数单位不一样（无单位、KG、CTN等），没有合计');
  });

  it('选中的是编组、正在放组件时不加', () => {
    render();
    open(['1.00', '2.00'], { groups: [{ id: 'aaaaaaaa' }] });
    expect(container!.textContent).toContain('已选 1 个编组（2 个对象）');
    expect(sum()).toBeNull();
    act(() => editorStore.getState().closeDocument(DOC));
    open(['1.00', '2.00']);
    expect(sum()).not.toBeNull();
    act(() => editorStore.getState().setPlacing('text'));
    expect(sum()).toBeNull();
  });

  it('点合计：写进剪贴板（不带“合计”两个字），状态栏提示', async () => {
    render();
    open(['8,650.96', '53.40']);
    await act(async () => button()!.click());
    expect(writeText).toHaveBeenCalledWith('8,704.36');
    expect(status()?.text).toBe('已复制合计 8,704.36');
    expect(status()?.tone).toBeUndefined();
  });

  it('写不进剪贴板：状态栏用黄字说原因', async () => {
    render();
    open(['1 KG', '2 KG']);
    writeText.mockRejectedValueOnce(new Error('被别的程序占着'));
    await act(async () => button()!.click());
    expect(status()).toMatchObject({ text: '没能复制合计：被别的程序占着', tone: 'warning' });
    Reflect.deleteProperty(navigator, 'clipboard');
    await act(async () => button()!.click());
    expect(status()?.text).toBe(`没能复制合计：${t.ocr.noClipboard}`);
  });

  it('不许复制的文档：点合计弹权限密码框，不写剪贴板', async () => {
    render();
    open(['1.00', '2.00']);
    act(() =>
      editorStore.getState().setProtection(DOC, {
        permissions: { modify: true, assemble: true, copy: false, print: 'full' },
      }),
    );
    await act(async () => button()!.click());
    expect(writeText).not.toHaveBeenCalled();
    expect(editorStore.getState().permissionRequest).toMatchObject({
      documentId: DOC,
      need: 'copy',
    });
  });

  it('认出合计时记下是哪一页的哪几个数：选别的东西以后还在，不算改了文档', () => {
    render();
    open(['8,650.96', '0.00', '53.40', 'Duty']);
    // 只记认成数的那几个
    expect(recorded()).toEqual({ page: 0, ids: ['t0', 't1', 't2'] });
    select('t3');
    select();
    expect(sum()).toBeNull();
    expect(recorded()).toEqual({ page: 0, ids: ['t0', 't1', 't2'] });
    const doc = editorStore.getState().documents[DOC]!;
    expect([doc.snapshot.dirty, doc.snapshot.version]).toEqual([false, 0]);
    // 同样的几个数不重复写
    const before = recorded();
    select('t0', 't1', 't2');
    expect(recorded()).toBe(before);
    select('t0', 't2');
    expect(recorded()).toEqual({ page: 0, ids: ['t0', 't2'] });
  });

  it('引擎的文档：读回字以后才出；版本变了、新的字读回来之前不露出旧的合计，也不记', async () => {
    vi.useFakeTimers();
    const pending: ((names: ReadonlyMap<string, string>) => void)[] = [];
    const textNames = vi.fn(
      () => new Promise<ReadonlyMap<string, string>>((resolve) => pending.push(resolve)),
    );
    const editor = { textNames } as unknown as DocumentEditor;
    const host = { documentEditor: () => editor } as unknown as EditorHost;
    const answer = (names: Record<string, string>) =>
      act(async () => pending.shift()!(new Map(Object.entries(names))));
    act(() =>
      editorStore.getState().openDocument({
        id: DOC,
        name: '金额.pdf',
        dirty: false,
        version: 0,
        pages: [
          {
            index: 0,
            key: 7,
            width: 600,
            height: 800,
            objects: ['p0-1', 'p0-2', 'p0-3'].map((id) => textObject(id)),
          },
        ],
      }),
    );
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <ShellContext.Provider value={{} as ShellCommands}>
          <EditorHostContext.Provider value={host}>
            <StatusBar />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    await act(async () => editorStore.getState().setSelection(DOC, ['p0-1', 'p0-2']));
    expect(textNames).toHaveBeenCalledTimes(1);
    expect(sum()).toBeNull();
    await answer({ 'p0-1': '1,000.00', 'p0-2': '2.50', 'p0-3': '4.00' });
    expect(sumText()).toContain('合计 1,002.50');
    // 页按引擎的页面编号记
    expect(recorded()).toEqual({ page: 7, ids: ['p0-1', 'p0-2'] });

    // 第一个数改了：文档版本变了，选区也换了，手上还是旧的字
    await act(async () => {
      const state = editorStore.getState();
      const { snapshot } = state.documents[DOC]!;
      state.updateSnapshot(DOC, { ...snapshot, version: 1 });
      state.setSelection(DOC, ['p0-1', 'p0-3']);
    });
    expect(sum()!.classList.contains('mg-status-stale')).toBe(true);
    expect(recorded()).toEqual({ page: 7, ids: ['p0-1', 'p0-2'] });
    await act(async () => void vi.advanceTimersByTime(TEXT_NAMES_DELAY_MS));
    await answer({ 'p0-1': '10.00', 'p0-2': '2.50', 'p0-3': '4.00' });
    expect(sum()!.classList.contains('mg-status-stale')).toBe(false);
    expect(sumText()).toContain('合计 14.00');
    expect(recorded()).toEqual({ page: 7, ids: ['p0-1', 'p0-3'] });

    // 版本变了、字没变：读回来以后照样露出来
    await act(async () => {
      const state = editorStore.getState();
      const { snapshot } = state.documents[DOC]!;
      state.updateSnapshot(DOC, { ...snapshot, version: 2 });
    });
    expect(sum()!.classList.contains('mg-status-stale')).toBe(true);
    await act(async () => void vi.advanceTimersByTime(TEXT_NAMES_DELAY_MS));
    await answer({ 'p0-1': '10.00', 'p0-2': '2.50', 'p0-3': '4.00' });
    expect(sum()!.classList.contains('mg-status-stale')).toBe(false);
  });
});
