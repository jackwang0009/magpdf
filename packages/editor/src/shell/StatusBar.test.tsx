// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import { editorStore } from '../store/editorStore';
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

function render() {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  // 状态栏只在点按钮时才用到命令，这里只看画出来的样子
  const commands = {} as ShellCommands;
  act(() =>
    root!.render(
      <ShellContext.Provider value={commands}>
        <StatusBar />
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
});
