// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { EditorShell } from './EditorShell';
import type { EditorHost } from './editorHost';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

/** 和 `EditorShell.test.tsx` 一样：jsdom 没有的东西给最小桩，外壳才挂得上。 */
beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver ??= StubResizeObserver as unknown as typeof ResizeObserver;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function mount(openManual: () => Promise<void>) {
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => undefined,
    onNotice: () => () => undefined,
    openManual,
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<EditorShell store={createEditorStore()} demoDocuments={false} host={host} />);
  });
}

/** 点“帮助 > 用户手册”。 */
async function openManualFromMenu() {
  const help = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === t.menu.help,
  )!;
  await act(async () => help.click());
  const item = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
    (found) => found.querySelector('.mg-menu-label')?.textContent === t.menuItems.manual,
  )!;
  await act(async () => item.click());
}

const notice = () => document.querySelector('.mg-notice-message')?.textContent ?? null;

describe('外壳里的用户手册', () => {
  it('帮助菜单里点开，打得开时什么提示也没有', async () => {
    const openManual = vi.fn(() => Promise.resolve());
    await mount(openManual);
    await openManualFromMenu();
    expect(openManual).toHaveBeenCalledOnce();
    expect(notice()).toBeNull();
  });

  it('打不开时把主进程给的原因告诉用户', async () => {
    await mount(() => Promise.reject({ code: 2001, message: '没有找到用户手册' }));
    await openManualFromMenu();
    expect(notice()).toBe('没有找到用户手册');
  });
});
