// @vitest-environment jsdom
// 形状工具在外壳里：快捷键、选项栏、工具栏的色块、组件面板的卡片、记住上次用的样子。接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CanvasController } from '../canvas/canvasController';
import { DEFAULT_SHAPE_SETTINGS } from '../document/shapes';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { EditorShell } from './EditorShell';
import { SHAPE_PREFS_KEY } from './shapePrefs';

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
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let session: EngineSession | null = null;

/** 菜单栏、面板接的是全局的 store，测试也用它，测完关掉文档、改回默认。 */
const store = editorStore;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    for (const id of [...store.getState().documentOrder]) store.getState().closeDocument(id);
    store.getState().setTool('select');
    store.getState().setShapeSettings(DEFAULT_SHAPE_SETTINGS);
  });
  session?.dispose();
  session = null;
});

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const storage: WorkspaceStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
  return { map, storage };
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 挂上外壳，打开一页的文档。 */
async function mount(storage: WorkspaceStorage = memoryStorage().storage) {
  const engine = new FakeEngine();
  const info = engine.open('提单.pdf', [
    { pageId: 20, width: 300, height: 440, rotate: 0, cropBox: [0, 0, 300, 440], objects: [] },
  ]);
  session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorShell store={store} storage={storage} demoDocuments={false} host={session!} />,
    );
  });
  await act(async () => session!.attach());
  await settle();
}

async function key(init: KeyboardEventInit, type: 'keydown' | 'keyup' = 'keydown') {
  const event = new KeyboardEvent(type, { ...init, bubbles: true, cancelable: true });
  await act(async () => {
    window.dispatchEvent(event);
  });
  return event;
}

const options = () => document.querySelector<HTMLElement>('.mg-options')!;
const optionInput = (label: string) =>
  options().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
const optionSelect = (label: string) =>
  options().querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
const swatches = () => document.querySelector<HTMLElement>('.mg-swatches')!;
const shape = () => store.getState().shapeSettings;

async function change(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype =
    element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')!.set!;
  await act(async () => {
    setter.call(element, value);
    const name = element instanceof HTMLSelectElement ? 'change' : 'input';
    element.dispatchEvent(new Event(name, { bubbles: true }));
  });
}

async function enter(input: HTMLInputElement) {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

describe('外壳里的形状工具', () => {
  it('U 换到形状工具，在上面按 Shift+U 依次换形状；在别的工具上按只切过来', async () => {
    await mount();
    await key({ key: 'u' });
    expect(store.getState().activeTool).toBe('shape');
    expect(shape().shape).toBe('rect');
    for (const kind of ['roundRect', 'ellipse'] as const) {
      await key({ key: 'U', shiftKey: true });
      expect(shape().shape).toBe(kind);
    }
    await key({ key: 'v' });
    await key({ key: 'U', shiftKey: true });
    expect(store.getState().activeTool).toBe('shape');
    expect(shape().shape).toBe('ellipse');
  });

  it('选项栏改形状、填充、描边、线宽、线型、圆角；色块跟着变，改了就记下', async () => {
    const { map, storage } = memoryStorage();
    await mount(storage);
    await key({ key: 'u' });
    expect(swatches().title).toBe(
      format(t.toolbar.shapeColors, { fill: t.shapes.none, stroke: '#000000' }),
    );
    expect(optionInput(t.shapes.radius)).toBeNull();

    await change(optionSelect(t.shapes.kind), 'roundRect');
    await change(optionInput(t.shapes.radius)!, '5');
    const fill = optionInput(t.properties.fill)!;
    expect(fill.value).toBe('');
    await change(fill, '#FF0000');
    await enter(fill);
    await change(optionInput(t.shapes.thickness)!, '2.5');
    await change(optionSelect(t.shapes.dash), 'dashed');
    expect(shape()).toMatchObject({
      shape: 'roundRect',
      fillColor: '#ff0000',
      fillNone: false,
      lineWidth: 2.5,
      dash: 'dashed',
    });
    expect(shape().radius).toBeCloseTo((5 * 72) / 25.4, 6);
    expect(swatches().title).toBe(
      format(t.toolbar.shapeColors, { fill: '#ff0000', stroke: '#000000' }),
    );
    expect(JSON.parse(map.get(SHAPE_PREFS_KEY)!)).toMatchObject({
      shape: 'roundRect',
      lineWidth: 2.5,
    });

    // 描边去掉以后，填充就不能再去掉了
    const noStroke = options().querySelector<HTMLButtonElement>(
      `button[aria-label="${t.shapes.noStroke}"]`,
    )!;
    await act(async () => noStroke.click());
    expect(shape().strokeNone).toBe(true);
    expect(
      options().querySelector<HTMLButtonElement>(`button[aria-label="${t.shapes.noFill}"]`)!
        .disabled,
    ).toBe(true);

    // 直线没有填充，描边一直有
    await change(optionSelect(t.shapes.kind), 'line');
    expect(optionInput(t.properties.fill)).toBeNull();
    expect(optionInput(t.properties.stroke)!.value).toBe('#000000');
    expect(swatches().title).toBe(
      format(t.toolbar.shapeColors, { fill: t.shapes.none, stroke: '#000000' }),
    );
  });

  it('点工具栏的色块打开颜色面板、改点的那一样，和属性面板在一组里', async () => {
    await mount();
    const stroke = swatches().querySelector<HTMLButtonElement>('.mg-swatch-stroke')!;
    expect(stroke.getAttribute('aria-label')).toBe(
      format(t.toolbar.openStroke, { color: '#000000' }),
    );
    await act(async () => stroke.click());
    await settle();
    expect(store.getState().paintRole).toBe('stroke');
    const panel = document.querySelector<HTMLElement>('.mg-colors-panel')!;
    expect(panel.querySelector('.mg-colors-chip-stroke')!.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(panel.closest('.dv-groupview')!.textContent).toContain(t.panels.properties);
    expect(store.getState().collapsedPanels).not.toContain('swatches');
    act(() => store.getState().setPaintRole('fill'));
  });

  it('打开时读出上次用的样子；存的东西看不懂时用默认的', async () => {
    const saved = { shape: 'ellipse', lineWidth: 4, strokeColor: '#123456' };
    await mount(memoryStorage({ [SHAPE_PREFS_KEY]: JSON.stringify(saved) }).storage);
    expect(shape()).toEqual({ ...DEFAULT_SHAPE_SETTINGS, ...saved });
    act(() => root?.unmount());
    container?.remove();
    act(() => store.getState().setShapeSettings(DEFAULT_SHAPE_SETTINGS));
    await mount(memoryStorage({ [SHAPE_PREFS_KEY]: '{' }).storage);
    expect(shape()).toEqual(DEFAULT_SHAPE_SETTINGS);
  });

  it('组件面板的“线条”“矩形”：点了换到形状工具的对应形状', async () => {
    await mount();
    const card = (name: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.mg-comp-item')].find(
        (button) => button.querySelector('.mg-comp-name')?.textContent === name,
      )!;
    const line = card(t.components.items.line);
    expect(line.disabled).toBe(false);
    expect(line.classList.contains('mg-comp-draggable')).toBe(true);
    await act(async () => line.click());
    expect(store.getState().activeTool).toBe('shape');
    expect(shape().shape).toBe('line');
    expect(card(t.components.items.line).getAttribute('aria-pressed')).toBe('true');
    await act(async () => card(t.components.items.rect).click());
    expect(shape().shape).toBe('rect');
    expect(card(t.components.items.line).getAttribute('aria-pressed')).toBe('false');
  });

  it('按下、放开 Shift、Alt 告诉画布（拖着画时立刻生效）', async () => {
    const handle = vi.spyOn(CanvasController.prototype, 'handleModifiers');
    await mount();
    await key({ key: 'u' });
    const down = await key({ key: 'Alt', altKey: true });
    await key({ key: 'Shift' }, 'keyup');
    expect(handle).toHaveBeenCalledTimes(2);
    expect(down.defaultPrevented).toBe(true);
    handle.mockRestore();
  });
});
