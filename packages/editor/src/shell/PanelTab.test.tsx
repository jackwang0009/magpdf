// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { PanelTab } from './PanelTab';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

describe('工具面板的标签', () => {
  it('“×”是按钮，中文的无障碍名字跟着标题，点了关面板', async () => {
    const close = vi.fn();
    let retitle: (title: string) => void = () => undefined;
    const api = {
      title: '图层',
      close,
      onDidTitleChange: (listener: (event: { title: string }) => void) => {
        retitle = (title) => listener({ title });
        return { dispose: () => undefined };
      },
    };
    const props = { api } as unknown as IDockviewPanelHeaderProps;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<PanelTab {...props} />));

    // 端到端脚本按标签里的文字找面板：文字只有名字
    expect(container.textContent).toBe('图层');
    const button = container.querySelector('button')!;
    expect(button.getAttribute('aria-label')).toBe('关闭图层面板');
    expect(button.getAttribute('title')).toBe('关闭图层面板');
    expect(button.tabIndex).toBe(0);
    // 按下时不让 dockview 换标签、开始拖动
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    act(() => void button.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    act(() => button.click());
    expect(close).toHaveBeenCalledTimes(1);

    act(() => retitle('页面'));
    expect(container.textContent).toBe('页面');
    expect(button.getAttribute('aria-label')).toBe('关闭页面面板');

    await act(async () => root.unmount());
    container.remove();
  });
});
