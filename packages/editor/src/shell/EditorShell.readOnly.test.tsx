// @vitest-environment jsdom
// 连添加内容都不行的页在外壳里：提示条、页面角标，菜单、右键、快捷键、粘贴事件这几条入口；接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { METHOD } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import { FAKE_READ_ONLY_REASON, FakeEngine } from '../engine/fakeEngine';
import type { FakePage } from '../engine/fakeEngine';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';
import { overlayOnlyMessage } from './DocumentBanner';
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
    store.getState().setStatusMessage(null);
    store.getState().setCanvasMenu(null);
  });
  session?.dispose();
  session = null;
  Reflect.deleteProperty(document, 'execCommand');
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
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function page(pageId: number, patch: Partial<FakePage>): FakePage {
  return {
    pageId,
    width: 300,
    height: 440,
    rotate: 0,
    cropBox: [0, 0, 300, 440],
    objects: [],
    checked: true,
    ...patch,
  };
}

/** 第 1 页连添加都不行：原有的文字 `p0-2`、以前加的图 `p0-4`；第 2 页正常：方框 `p1-3`。 */
function twoKinds(): FakePage[] {
  return [
    page(20, {
      readOnly: true,
      objects: [
        {
          id: 2,
          kind: 'text',
          bbox: [20, 340, 200, 360],
          text: { content: 'SHIPPER', font: 'Helvetica', size: 12 },
        },
        {
          id: 4,
          kind: 'image',
          bbox: [100, 100, 160, 160],
          image: { kind: 'image', name: 'a.png', pixelWidth: 60, pixelHeight: 60, dpi: 72 },
        },
      ],
    }),
    page(21, { objects: [{ id: 3, kind: 'path', bbox: [10, 300, 110, 400] }] }),
  ];
}

async function mount(pages: FakePage[] = twoKinds()) {
  const engine = new FakeEngine();
  const info = engine.open('提单.pdf', pages);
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
      <EditorShell store={store} storage={memoryStorage()} demoDocuments={false} host={session!} />,
    );
  });
  await act(async () => session!.attach());
  await settle();
  const select = async (...ids: string[]) => {
    await act(async () => store.getState().setSelection('engine-1', ids));
    await settle();
  };
  return { engine, select };
}

async function press(key: string, modifiers: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
  await act(async () => {
    window.dispatchEvent(event);
  });
  await settle();
}

async function paste(files: File[] = [], token = '') {
  const map = new Map<string, string>(
    token ? [['application/x-magpdf-clipboard', JSON.stringify({ token, title: '' })]] : [],
  );
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { files, getData: (type: string) => map.get(type) ?? '', setData: () => undefined },
  });
  await act(async () => {
    document.body.dispatchEvent(event);
  });
  await settle();
}

/** 菜单栏里一个菜单的一项；返回灰没灰、悬停说明。菜单开着就点空白处关上。 */
async function menuBarItem(menu: string, item: string) {
  const open = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === menu,
  )!;
  await act(async () => open.click());
  const found = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup button')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === item,
  )!;
  const result = { disabled: found.disabled, title: found.title };
  await act(async () => open.click());
  return result;
}

async function openCanvasMenu(objects: readonly string[], pageIndex: number) {
  await act(async () =>
    store.getState().setCanvasMenu({
      documentId: 'engine-1',
      x: 10,
      y: 10,
      objects,
      blank: objects.length === 0,
      at: { page: pageIndex, point: { x: 150, y: 220 } },
    }),
  );
  await settle();
}

const canvasItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.mg-canvas-menu [role="menuitem"]')].find(
    (item) => item.querySelector('.mg-menu-label')?.textContent === label,
  )!;

const status = () => store.getState().statusMessage;
const banners = () =>
  [...document.querySelectorAll('.mg-doc-banner')].map((banner) => banner.textContent);
const BLOCKED = format(t.overlayOnly.onPages, { pages: '1', reason: FAKE_READ_ONLY_REASON });

describe('外壳里连添加都不行的页', () => {
  it('提示条两种页各一条，这一种的那条说引擎的原因', async () => {
    await mount([...twoKinds(), page(22, { overlayOnly: true })]);
    expect(banners()).toEqual([overlayOnlyMessage([2]), BLOCKED]);
  });

  it('整份文档都只能查看时只有一条提示，不列页码', async () => {
    await mount([page(20, { readOnly: true }), page(21, { readOnly: true })]);
    expect(banners()).toEqual([FAKE_READ_ONLY_REASON]);
  });

  it('当前页只能查看：编辑菜单的粘贴、对象菜单的创建副本灰着并写原因', async () => {
    const { select } = await mount();
    await select('p0-4');
    expect(await menuBarItem(t.menu.edit, t.menuItems.paste)).toEqual({
      disabled: true,
      title: BLOCKED,
    });
    expect(await menuBarItem(t.menu.edit, t.menuItems.pasteInPlace)).toEqual({
      disabled: true,
      title: `${t.commandHints['edit.pasteInPlace']}\n${BLOCKED}`,
    });
    expect(await menuBarItem(t.menu.object, t.menuItems.duplicate)).toEqual({
      disabled: true,
      title: BLOCKED,
    });
    // 复制照常（只读）
    expect((await menuBarItem(t.menu.edit, t.menuItems.copy)).disabled).toBe(false);
    // 复制对象看的是选中对象所在的页
    await select('p1-3');
    expect((await menuBarItem(t.menu.object, t.menuItems.duplicate)).disabled).toBe(false);
  });

  it('当前页能加东西时，别的页只能查看不影响菜单里的粘贴', async () => {
    await mount([page(20, {}), page(21, { readOnly: true })]);
    expect((await menuBarItem(t.menu.edit, t.menuItems.paste)).disabled).toBe(false);
  });

  it('右键菜单：这一页的粘贴、创建副本灰着写原因，别的页照常', async () => {
    const { select } = await mount();
    await select('p0-4');
    await openCanvasMenu(['p0-4'], 0);
    expect(canvasItem(t.menuItems.paste).disabled).toBe(true);
    expect(canvasItem(t.menuItems.paste).title).toBe(BLOCKED);
    expect(canvasItem(t.menuItems.duplicate).disabled).toBe(true);
    expect(canvasItem(t.menuItems.duplicate).title).toBe(BLOCKED);
    expect(canvasItem(t.menuItems.delete).disabled).toBe(true);
    await openCanvasMenu([], 1);
    expect(canvasItem(t.menuItems.paste).disabled).toBe(false);
  });

  it('Ctrl+J、粘贴事件（图片、别的页复制的对象）：说原因，引擎收不到命令', async () => {
    const { engine, select } = await mount();
    await select('p0-4');
    await press('j', { ctrlKey: true });
    expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });

    await act(async () => store.getState().setStatusMessage(null));
    await paste([new File(['x'], 'a.png', { type: 'image/png' })]);
    expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });

    // 第 2 页上复制，回到第 1 页粘
    await select('p1-3');
    await press('j', { ctrlKey: true });
    expect(engine.transport.sent(METHOD.EDIT_DUPLICATE)).toHaveLength(1);
    await act(async () => {
      store.getState().setClipboard({
        token: 'other',
        count: 1,
        documentId: 'engine-1',
        pageKey: 21,
        bounds: { x: 10, y: 40, width: 100, height: 100 },
        pastes: 0,
      });
      store.getState().setCurrentPage('engine-1', 0);
      store.getState().setStatusMessage(null);
    });
    await settle();
    await paste([], 'other');
    expect(status()).toMatchObject({ text: BLOCKED, tone: 'warning' });
    expect(engine.transport.sent(METHOD.EDIT_PASTE)).toEqual([]);
    expect(engine.transport.sent(METHOD.COMP_PLACE_IMAGE)).toEqual([]);
  });
});
