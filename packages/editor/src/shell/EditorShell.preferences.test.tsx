// @vitest-environment jsdom
// 外壳和偏好设置接在一起：界面颜色写成 CSS 变量（试看、取消、确定、下次启动）；改过的快捷键管按键、菜单和提示。
import { palette, themes } from '@magpdf/ui';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { DEFAULT_SETTINGS } from '../settings';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { EditorShell } from './EditorShell';
import { SETTINGS_KEY } from './settings';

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
  const original = HTMLCanvasElement.prototype.getContext;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
    ...rest: unknown[]
  ) {
    if (contextId === 'webgl2') return null;
    return (original as (...args: unknown[]) => unknown).call(this, contextId, ...rest);
  } as unknown as HTMLCanvasElement['getContext']);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
/** 菜单栏、面板接的是全局的 store，测试也用它，测完设置改回默认。 */
const store = editorStore;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    store.getState().setSettings(DEFAULT_SETTINGS);
    store.getState().previewTheme(null);
    store.getState().setTool('select');
  });
});

function memoryStorage(): WorkspaceStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(storage: WorkspaceStorage) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<EditorShell store={store} storage={storage} demoDocuments={false} />);
  });
  await settle();
}

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => window.dispatchEvent(event));
  await settle();
  return event;
}

const dialog = () => document.querySelector<HTMLElement>('.mg-preferences-dialog');

async function click(element: HTMLElement) {
  await act(async () => element.click());
  await settle();
}

const button = (label: string) =>
  [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === label)!;
const radio = (label: string) =>
  [...dialog()!.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (input) => input.parentElement?.textContent === label,
  )!;
const panel = () => document.documentElement.style.getPropertyValue('--mg-panel');

describe('界面颜色', () => {
  it('试看马上换整个界面，取消换回去；确定存下来，下次启动还是它', async () => {
    const storage = memoryStorage();
    await mount(storage);
    expect(panel()).toBe(palette.panel);

    await press('k', { ctrlKey: true });
    await click(radio('浅灰'));
    expect(panel()).toBe(themes['dark-4'].panel);
    expect(document.documentElement.style.getPropertyValue('--mg-accent-text')).toBe(
      themes['dark-4'].accentText,
    );
    // “白”这一档连浏览器自带的部分也换成浅色
    const scheme = () => document.documentElement.style.getPropertyValue('--mg-color-scheme');
    expect(scheme()).toBe('dark');
    await click(radio('白'));
    expect(panel()).toBe(themes.light.panel);
    expect(scheme()).toBe('light');
    expect(store.getState().settings.theme).toBe('dark-2');
    await click(button(t.preferences.cancel));
    expect(dialog()).toBeNull();
    expect(panel()).toBe(palette.panel);

    await press('k', { ctrlKey: true });
    await click(radio('最深'));
    await click(button(t.preferences.ok));
    expect(dialog()).toBeNull();
    expect(panel()).toBe(themes['dark-1'].panel);
    expect(JSON.parse(storage.getItem(SETTINGS_KEY)!)).toMatchObject({ theme: 'dark-1' });

    // 重新启动：先是默认值，读到存的设置后换过去
    act(() => root?.unmount());
    container?.remove();
    act(() => store.getState().setSettings(DEFAULT_SETTINGS));
    await mount(storage);
    expect(panel()).toBe(themes['dark-1'].panel);
    await press('k', { ctrlKey: true });
    expect(radio('最深').checked).toBe(true);
  });
});

/** 菜单里这一项右边写的快捷键（打开菜单、读完收起） */
async function menuKey(menu: string, label: string) {
  const trigger = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (found) => found.textContent === menu,
  )!;
  await click(trigger);
  const item = [...document.querySelectorAll('.mg-menu-item')].find(
    (found) => found.querySelector('.mg-menu-label')?.textContent === label,
  )!;
  const key = item.querySelector('.mg-menu-key')!.textContent;
  await click(trigger);
  return key;
}

/** 偏好设置“快捷键”页：给 `name` 按一个键；撞了就“换过来” */
async function assign(name: string, key: string, init: KeyboardEventInit) {
  await click(
    dialog()!.querySelector<HTMLButtonElement>(`button[aria-label="给“${name}”添加快捷键"]`)!,
  );
  const capture = dialog()!.querySelector<HTMLInputElement>('.mg-shortcut-capture')!;
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => capture.dispatchEvent(event));
  await settle();
  if (button(t.shortcuts.replace)) await click(button(t.shortcuts.replace));
}

describe('自定义快捷键', () => {
  const tool = () => store.getState().activeTool;
  const tooltip = (name: string) =>
    document.querySelector(`.mg-toolbar button[aria-label^="${name}"]`)?.getAttribute('aria-label');

  it('设置里改了、点“确定”：按键、菜单和提示跟着换，下次启动还是它', async () => {
    const storage = memoryStorage();
    await mount(storage);
    await press('k', { ctrlKey: true });
    await click(button(t.preferences.tabs.shortcuts));
    await assign('编组', 'g', { ctrlKey: true, altKey: true });
    await assign('创建副本', 'g', { ctrlKey: true });
    await assign('抓手', 'q', {});
    // 还没点“确定”，现在用的还是原来的
    expect(store.getState().shortcutMap.comboFor('object.group')).toBe('Ctrl+G');
    await click(button(t.preferences.ok));
    expect(dialog()).toBeNull();

    expect(store.getState().shortcutMap.combosFor('object.duplicate')).toEqual([
      'Ctrl+J',
      'Ctrl+G',
    ]);
    expect(await menuKey('对象', '编组')).toBe('Ctrl+Alt+G');
    expect(await menuKey('对象', '创建副本')).toBe('Ctrl+J');
    expect(tooltip('抓手')).toBe('抓手（H）');
    await press('q');
    expect(tool()).toBe('hand');
    expect(JSON.parse(storage.getItem(SETTINGS_KEY)!).shortcuts).toEqual({
      'object.group': ['Ctrl+Alt+G'],
      'object.duplicate': ['Ctrl+J', 'Ctrl+G'],
      'tool.hand': ['H', 'Q'],
    });

    act(() => root?.unmount());
    container?.remove();
    act(() => store.getState().setSettings(DEFAULT_SETTINGS));
    await mount(storage);
    expect(await menuKey('对象', '编组')).toBe('Ctrl+Alt+G');
  });

  it('外壳按现在的键做事：改走了的键不再管用；带字母的 Ctrl 组合没分出去也拦下', async () => {
    const storage = memoryStorage();
    storage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        shortcuts: {
          'view.toggleRulers': ['Ctrl+Alt+R'],
          'tool.hand': ['Q'],
          'tool.shape': ['K'],
          'view.zoomIn': [],
        },
      }),
    );
    await mount(storage);
    const rulers = () => store.getState().showRulers;
    const before = rulers();
    expect((await press('r', { ctrlKey: true, altKey: true })).defaultPrevented).toBe(true);
    expect(rulers()).toBe(!before);
    expect((await press('r', { ctrlKey: true })).defaultPrevented).toBe(true);
    expect(rulers()).toBe(!before);
    await press('r', { ctrlKey: true, altKey: true });
    // Ctrl+= 放大去掉了，仍然拦着 WebView 自己的缩放
    expect((await press('=', { ctrlKey: true })).defaultPrevented).toBe(true);

    act(() => store.getState().setTool('select'));
    await press('h');
    expect(tool()).toBe('select');
    await press('q');
    expect(tool()).toBe('hand');
    await press('k');
    expect(tool()).toBe('shape');
    const shape = () => store.getState().shapeSettings.shape;
    const first = shape();
    await press('K', { shiftKey: true });
    expect(shape()).not.toBe(first);
    expect(tooltip('形状')).toBe('形状（K）');
    expect(document.querySelector('.mg-shape-select')?.getAttribute('title')).toBe(
      'Shift+K 依次切换',
    );
  });

  it('输入框里只认打印、保存、另存为，打字的键照常打字', async () => {
    const storage = memoryStorage();
    storage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ shortcuts: { 'file.print': ['F2', 'Shift+P'] } }),
    );
    await mount(storage);
    const input = document.createElement('input');
    document.body.append(input);
    const typed = async (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
      await act(async () => input.dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(await typed('F2')).toBe(true);
    // 改走了的 Ctrl+P 也别让浏览器接着
    expect(await typed('p', { ctrlKey: true })).toBe(true);
    expect(await typed('P', { shiftKey: true })).toBe(false);
    expect(await typed('z', { ctrlKey: true })).toBe(false);
    expect(await typed('v')).toBe(false);
    input.remove();
  });
});
