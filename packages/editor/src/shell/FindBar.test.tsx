// @vitest-environment jsdom
// 查找条在外壳里：快捷键、菜单、键盘、每份文档各记各的；接的是假引擎和真的会话。匹配、取字在 `store/findSession.test.ts`。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { METHOD } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import type { FakeObject, FakePage } from '../engine/fakeEngine';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { EditorShell } from './EditorShell';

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
let session: EngineSession | null = null;

const store = editorStore;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    for (const id of [...store.getState().documentOrder]) store.getState().closeDocument(id);
  });
  session?.dispose();
  session = null;
});

function memoryStorage(): WorkspaceStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

async function settle(ms = 0) {
  await act(async () => {
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function textObject(id: number, content: string, y: number): FakeObject {
  return {
    id,
    kind: 'text',
    bbox: [20, y, 200, y + 12],
    text: { content, font: 'Helvetica', size: 12 },
  };
}

function page(pageId: number, objects: FakeObject[]): FakePage {
  return {
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects,
    checked: true,
  };
}

/** 两页，各一处 acme。 */
const twoPages = (): FakePage[] => [
  page(20, [textObject(1, 'ACME', 400), textObject(2, 'other', 300)]),
  page(21, [textObject(3, 'to acme', 400)]),
];

async function mount(documents: FakePage[][] = [twoPages()]) {
  const engine = new FakeEngine();
  const infos = documents.map((pages, i) => engine.open(`提单${i + 1}.pdf`, pages));
  session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve(infos),
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorShell store={store} storage={memoryStorage()} demoDocuments={false} host={session!} />,
    );
  });
  await act(async () => session!.attach());
  await settle();
  return { engine };
}

async function keydown(target: EventTarget, key: string, modifiers: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  await settle();
  return event;
}

const bar = () => document.querySelector<HTMLElement>('.mg-find-bar');
const input = () => document.querySelector<HTMLInputElement>('.mg-find-input')!;
const count = () => document.querySelector('.mg-find-count')!.textContent;
const buttons = () =>
  [...bar()!.querySelectorAll('button')].map((button) => ({
    label: button.getAttribute('aria-label'),
    title: button.title,
    disabled: button.disabled,
  }));
const doc = (id = 'engine-1') => store.getState().documents[id]!;

/** 在查找框里打字，停一下让它找完。 */
async function type(value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    set.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(260);
}

describe('查找条', () => {
  it('Ctrl+F 打开、焦点在查找框里；输入后出计数；Enter、Shift+Enter、F3 翻', async () => {
    await mount();
    const opened = await keydown(window, 'f', { ctrlKey: true });
    expect(opened.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input());
    expect(input().getAttribute('aria-label')).toBe(t.find.label);
    expect(input().placeholder).toBe(t.find.placeholder);
    expect(count()).toBe('');
    await type('acme');
    expect(count()).toBe('1/2');
    await keydown(input(), 'Enter');
    expect(count()).toBe('2/2');
    await keydown(input(), 'Enter', { shiftKey: true });
    expect(count()).toBe('1/2');
    await keydown(input(), 'F3');
    expect(count()).toBe('2/2');
    // 焦点回到画布以后 F3 照样翻
    await act(async () => input().blur());
    await keydown(window, 'F3', { shiftKey: true });
    expect(count()).toBe('1/2');
    await keydown(window, 'F3');
    expect(count()).toBe('2/2');
  });

  it('Esc 收起、焦点回画布；再按 Ctrl+F 原来的词全选', async () => {
    await mount();
    await keydown(window, 'f', { ctrlKey: true });
    await type('acme');
    await keydown(input(), 'Escape');
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(document.body);
    await keydown(window, 'f', { ctrlKey: true });
    expect(input().value).toBe('acme');
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 4]);
    // 开着时再按一次：查找框里、画布上都回到查找框、全选
    input().setSelectionRange(1, 1);
    await keydown(input(), 'f', { ctrlKey: true });
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 4]);
    await act(async () => input().blur());
    input().setSelectionRange(2, 2);
    await keydown(window, 'f', { ctrlKey: true });
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 4]);
  });

  it('关闭按钮也收起；F3 在查找条关着时等于“查找…”', async () => {
    await mount();
    await keydown(window, 'F3');
    expect(document.activeElement).toBe(input());
    await type('acme');
    const close = [...bar()!.querySelectorAll('button')].at(-1)!;
    expect(close.getAttribute('aria-label')).toBe(t.find.close);
    await act(async () => close.click());
    expect(bar()).toBeNull();
    await keydown(window, 'F3', { shiftKey: true });
    expect(input().value).toBe('acme');
    expect(count()).toBe('1/2');
  });

  it('没有输入字、没有找到时上一处下一处灰着并说原因', async () => {
    await mount();
    await keydown(window, 'f', { ctrlKey: true });
    expect(buttons()).toEqual([
      { label: t.find.previous, title: `${t.find.previous}\n${t.find.typeFirst}`, disabled: true },
      { label: t.find.next, title: `${t.find.next}\n${t.find.typeFirst}`, disabled: true },
      { label: t.find.close, title: t.find.close, disabled: false },
    ]);
    await type('zebra');
    expect(count()).toBe(t.find.noMatches);
    expect(buttons()[1]).toEqual({
      label: t.find.next,
      title: `${t.find.next}\n${t.find.noMatches}`,
      disabled: true,
    });
    await type('to');
    expect(buttons()[1]!.disabled).toBe(false);
  });

  it('还没找完时计数后面带省略号，停上去说找了几页', async () => {
    const { engine } = await mount();
    const release = engine.transport.hold(METHOD.TEXT_PAGE);
    await keydown(window, 'f', { ctrlKey: true });
    await type('acme');
    expect(count()).toBe(format(t.find.unfinished, { count: '0/0' }));
    const counter = document.querySelector<HTMLElement>('.mg-find-count')!;
    expect(counter.title).toBe(format(t.find.progress, { searched: 0, pages: 2 }));
    expect(counter.getAttribute('aria-live')).toBe('polite');
    expect(buttons()[0]!.title).toBe(`${t.find.previous}\n${t.find.stillSearching}`);
    await act(async () => release());
    await settle();
    expect(count()).toBe('1/2');
    expect(counter.title).toBe('');
  });

  it('查找框里的 Delete、Ctrl+A 归查找框，不动页面上选中的对象', async () => {
    const { engine } = await mount();
    await act(async () => store.getState().setSelection('engine-1', ['p0-2']));
    await keydown(window, 'f', { ctrlKey: true });
    await keydown(input(), 'Delete');
    await keydown(input(), 'a', { ctrlKey: true });
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toEqual([]);
    expect(doc().selection).toEqual(['p0-2']);
    // Esc 只收起查找条，不取消选择
    await keydown(input(), 'Escape');
    expect(doc().selection).toEqual(['p0-2']);
  });

  it('每份文档各记各的；换回来不抢焦点', async () => {
    await mount([twoPages(), [page(30, [textObject(1, 'nothing', 400)])]]);
    await act(async () => store.getState().activateDocument('engine-1'));
    await settle();
    await keydown(window, 'f', { ctrlKey: true });
    await type('acme');
    await keydown(input(), 'Enter');
    await act(async () => input().blur());
    await act(async () => store.getState().activateDocument('engine-2'));
    await settle();
    expect(doc('engine-2').find).toBeUndefined();
    await keydown(window, 'f', { ctrlKey: true });
    expect(doc('engine-2').find).toMatchObject({ open: true, query: '' });
    await act(async () => store.getState().activateDocument('engine-1'));
    await settle();
    expect(doc('engine-1').find).toMatchObject({ open: true, query: 'acme' });
    const inputs = [...document.querySelectorAll<HTMLInputElement>('.mg-find-input')];
    expect(inputs.map((each) => each.value)).toContain('acme');
    const counts = [...document.querySelectorAll('.mg-find-count')].map((c) => c.textContent);
    expect(counts).toContain('2/2');
  });

  it('编辑菜单里三项：没有文档时灰着说原因，有文档时能按', async () => {
    await mount();
    const items = [t.menuItems.find, t.menuItems.findNext, t.menuItems.findPrevious];
    const read = async () => {
      const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
        (button) => button.textContent === t.menu.edit,
      )!;
      await act(async () => menu.click());
      const found = items.map((item) => {
        const button = [
          ...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup button'),
        ].find((each) => each.querySelector('.mg-menu-label')?.textContent === item)!;
        return { disabled: button.disabled, title: button.title };
      });
      await act(async () => menu.click());
      return found;
    };
    expect((await read()).map((item) => item.disabled)).toEqual([false, false, false]);
    await act(async () => store.getState().closeDocument('engine-1'));
    await settle();
    for (const item of await read()) {
      expect(item.disabled).toBe(true);
      expect(item.title).toContain(t.unavailable.noDocument);
    }
  });
});
