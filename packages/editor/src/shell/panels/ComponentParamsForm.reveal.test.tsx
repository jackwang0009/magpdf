// @vitest-environment jsdom
// 画布右键“编辑参数…”：参数区收到请求后滚过去、焦点进第一个能改的参数。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../../document/components';
import { editorStore } from '../../store/editorStore';
import { ComponentParamsForm } from './ComponentParamsForm';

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

const frame = () =>
  act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

function mount(kind: 'qr' | 'text') {
  const object = mockComponentObject('c', kind, COMPONENT_DEFAULTS[kind], { x: 0, y: 0 });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ComponentParamsForm component={object.component!} readOnly={false} apply={() => {}} />,
    ),
  );
}

describe('组件参数区：“编辑参数…”', () => {
  it('收到请求后焦点在第一个能改的参数上，重新挂载不再抢焦点', async () => {
    mount('qr');
    await frame();
    expect(document.activeElement).toBe(document.body);
    act(() => editorStore.getState().requestComponentParams());
    await frame();
    expect(document.activeElement?.id).toBe('mg-comp-content');
    act(() => root?.unmount());
    container?.remove();
    mount('qr');
    await frame();
    expect(document.activeElement).toBe(document.body);
  });

  it('面板刚打开时请求已经在了：挂上就进第一个参数（文本组件也是）', async () => {
    act(() => editorStore.getState().requestComponentParams());
    mount('text');
    await frame();
    expect(document.activeElement?.id).toBe('mg-comp-content');
  });
});
