// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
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
