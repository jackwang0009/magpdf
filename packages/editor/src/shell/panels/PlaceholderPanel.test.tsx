// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { t } from '../../i18n';
import { PlaceholderPanel } from './PlaceholderPanels';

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
});

function render(name: string, phase?: string): string {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<PlaceholderPanel name={name} {...(phase ? { phase } : {})} />));
  return container.textContent ?? '';
}

describe('占位面板', () => {
  it('方案里排了阶段的面板说在哪个阶段做（颜色和色板在 P3）', () => {
    expect(render(t.panels.swatches, 'P3')).toBe('色板面板在 P3 实现');
  });

  it('没排阶段的面板（导航器、信息）只说还没有做，不编一个阶段', () => {
    expect(render(t.panels.navigator)).toBe('导航器面板还没有做');
    act(() => root?.unmount());
    container?.remove();
    expect(render(t.panels.info)).toBe('信息面板还没有做');
  });
});
