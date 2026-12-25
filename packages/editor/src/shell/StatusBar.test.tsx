// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import { t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import { editorStore } from '../store/editorStore';
import { EditorHostContext } from './editorHost';
import type { EditorHost } from './editorHost';
import { StatusBar, statusMessageMs } from './StatusBar';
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
