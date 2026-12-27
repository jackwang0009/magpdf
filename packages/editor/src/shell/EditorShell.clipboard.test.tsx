// @vitest-environment jsdom
// 复制、粘贴的入口：copy、cut、paste 事件，快捷键，编辑菜单，画布右键菜单；接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { METHOD } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLIPBOARD_TYPE, markerHtml } from '../document/clipboardData';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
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

/** 菜单栏、面板接的是全局的 store，测试也用它，测完关掉文档。 */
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
    store.getState().setSeamDeleteQuestion(null);
  });
  session?.dispose();
  session = null;
  Reflect.deleteProperty(document, 'execCommand');
  Reflect.deleteProperty(navigator, 'clipboard');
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

/** 一页，从下到上：色块 `p0-1`、文字 `p0-2`、骑缝章分片 `p0-3`。 */
async function mount() {
  const engine = new FakeEngine();
  const info = engine.open('提单.pdf', [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [
        { id: 1, kind: 'path', bbox: [10, 300, 110, 400] },
        {
          id: 2,
          kind: 'text',
          bbox: [20, 340, 200, 360],
          text: { content: 'SHIPPER', font: 'Helvetica', size: 12 },
        },
        {
          id: 3,
          kind: 'image',
          bbox: [280, 100, 300, 200],
          image: {
            kind: 'seal',
            name: '公章.png',
            pixelWidth: 10,
            pixelHeight: 50,
            dpi: 36,
            seam: { group: 'g1', index: 1, count: 2 },
          },
        },
      ],
    },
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
      <EditorShell store={store} storage={memoryStorage()} demoDocuments={false} host={session!} />,
    );
  });
  await act(async () => session!.attach());
  await settle();
  const ids = () =>
    store.getState().documents['engine-1']!.snapshot.pages[0]!.objects.map((o) => o.id);
  const selection = () => store.getState().documents['engine-1']!.selection;
  const select = async (...chosen: string[]) => {
    await act(async () => store.getState().setSelection('engine-1', chosen));
    await settle();
  };
  return { engine, ids, selection, select };
}

/** 系统剪贴板事件里的数据。 */
function clipboardData(files: File[] = []) {
  const map = new Map<string, string>();
  return {
    map,
    files,
    getData: (type: string) => map.get(type) ?? '',
    setData: (type: string, value: string) => void map.set(type, value),
  };
}

/** 脚本派发 `copy`、`cut`、`paste`；返回界面有没有接走它。 */
async function send(
  type: 'copy' | 'cut' | 'paste',
  data: ReturnType<typeof clipboardData>,
  target: Element = document.body,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: data });
  await act(async () => {
    target.dispatchEvent(event);
  });
  await settle();
  return event.defaultPrevented;
}

async function press(key: string, modifiers: KeyboardEventInit = {}) {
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
  return event.defaultPrevented;
}

const status = () => store.getState().statusMessage?.text;
const canvasMenu = () => document.querySelector<HTMLElement>('.mg-canvas-menu');
const menuItems = () => [
  ...(canvasMenu()?.querySelectorAll<HTMLButtonElement>(
    '[role="menuitem"], [role="menuitemcheckbox"]',
  ) ?? []),
];
/** 项上的字（不算右边的快捷键） */
const labelOf = (item: Element) =>
  item.querySelector('.mg-menu-label')?.textContent ?? item.textContent;
const menuItem = (label: string) => menuItems().find((item) => labelOf(item) === label)!;

async function openCanvasMenu(objects: readonly string[], blank = false) {
  await act(async () =>
    store.getState().setCanvasMenu({
      documentId: 'engine-1',
      x: 10,
      y: 10,
      objects,
      blank,
      at: { page: 0, point: { x: 150, y: 220 } },
    }),
  );
  await settle();
}

/** 点菜单栏里一个菜单的一项；返回那一项是不是灰的。 */
async function fromMenuBar(menu: string, item: string) {
  const open = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === menu,
  )!;
  await act(async () => open.click());
  const found = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup button')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === item,
  )!;
  const disabled = found.disabled;
  await act(async () => found.click());
  await settle();
  return disabled;
}

/** `execCommand('copy')`：像浏览器那样发一次 `copy` 事件，记下写进去的东西。 */
function stubCopyCommand() {
  const written = clipboardData();
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: (command: string) => {
      if (command !== 'copy') return false;
      const event = new Event('copy', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: written });
      document.body.dispatchEvent(event);
      return true;
    },
  });
  return written;
}

describe('外壳里的复制、粘贴', () => {
  it('copy 事件：复制到引擎，记号和字写进事件里；paste 事件认出记号就粘，接着粘再错开', async () => {
    const { engine, select, ids, selection } = await mount();
    await select('p0-1', 'p0-2');
    const data = clipboardData();
    await send('copy', data);
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toEqual([{ docId: 1, ids: [1, 2] }]);
    expect(JSON.parse(data.map.get(CLIPBOARD_TYPE)!)).toMatchObject({ title: '提单.pdf' });
    expect(data.map.get('text/plain')).toBe('SHIPPER');
    expect(status()).toBe(format(t.clipboard.copied, { n: 2 }));

    expect(await send('paste', data)).toBe(true);
    expect(status()).toBe(format(t.clipboard.pasted, { n: 2 }));
    expect(ids()).toHaveLength(5);
    expect(selection()).toEqual(ids().slice(-2));
    await send('paste', data);
    const sent = engine.transport.sent(METHOD.EDIT_PASTE) as { at: [number, number] }[];
    expect(sent).toHaveLength(2);
    // 外框中心往右下挪：PDF 用户空间里 x 变大、y 变小
    expect(sent[1]!.at[0]).toBeGreaterThan(sent[0]!.at[0]);
    expect(sent[1]!.at[1]).toBeLessThan(sent[0]!.at[1]);
  });

  it('剪切：cut 事件复制完删掉', async () => {
    const { engine, select, ids } = await mount();
    await select('p0-1');
    await send('cut', clipboardData());
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toHaveLength(1);
    expect(engine.transport.sent(METHOD.EDIT_DELETE)).toHaveLength(1);
    expect(ids()).toEqual(['p0-2', 'p0-3']);
    expect(status()).toBe(format(t.clipboard.cut, { n: 1 }));
  });

  it('剪切里有骑缝章的分片：先问，回答之后再剪', async () => {
    const { engine, select, ids } = await mount();
    await select('p0-3');
    await send('cut', clipboardData());
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toEqual([]);
    const only = document.querySelector<HTMLButtonElement>('.mg-seam-delete-only')!;
    await act(async () => only.click());
    await settle();
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toHaveLength(1);
    expect(ids()).toEqual(['p0-1', 'p0-2']);
  });

  it('剪贴板里是图片就置入；认不得的说没有可以粘贴的', async () => {
    const { engine } = await mount();
    const image = new File(['x'], 'a.png', { type: 'image/png' });
    await send('paste', clipboardData([image]));
    expect(engine.transport.sent(METHOD.COMP_PLACE_IMAGE)).toHaveLength(1);
    const other = clipboardData();
    other.setData('text/plain', '别的软件复制的字');
    await send('paste', other);
    expect(status()).toBe(t.clipboard.nothing);
    expect(engine.transport.sent(METHOD.EDIT_PASTE)).toEqual([]);
  });

  it('焦点在输入框里、开着对话框时不抢', async () => {
    const { engine, select } = await mount();
    await select('p0-1');
    const input = document.createElement('input');
    container!.append(input);
    input.focus();
    await send('copy', clipboardData(), input);
    expect(await send('paste', clipboardData(), input)).toBe(false);
    input.remove();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    container!.append(dialog);
    await send('copy', clipboardData());
    dialog.remove();
    expect(engine.transport.sent(METHOD.CLIPBOARD_COPY)).toEqual([]);
  });

  it('Ctrl+C、Ctrl+X、Ctrl+V 不拦（让浏览器发事件）；Ctrl+J 复制一份', async () => {
    const { engine, select, ids } = await mount();
    await select('p0-1');
    for (const key of ['c', 'x', 'v']) expect(await press(key, { ctrlKey: true })).toBe(false);
    expect(await press('j', { ctrlKey: true })).toBe(true);
    expect(engine.transport.sent(METHOD.EDIT_DUPLICATE)).toHaveLength(1);
    expect(ids()).toHaveLength(4);
  });

  it('编辑菜单的复制写系统剪贴板；粘贴读不到系统剪贴板时用本软件的；原位粘贴不带位置', async () => {
    const { engine, select } = await mount();
    const written = stubCopyCommand();
    await select('p0-1');
    expect(await fromMenuBar(t.menu.edit, t.menuItems.copy)).toBe(false);
    expect(written.map.get(CLIPBOARD_TYPE)).toBeDefined();
    await fromMenuBar(t.menu.edit, t.menuItems.paste);
    expect(await press('V', { ctrlKey: true, shiftKey: true })).toBe(true);
    const sent = engine.transport.sent(METHOD.EDIT_PASTE) as object[];
    expect(sent).toHaveLength(2);
    expect(sent[0]).toHaveProperty('at');
    expect(sent[1]).not.toHaveProperty('at');
  });

  it('菜单里的粘贴读系统剪贴板：别的软件换过内容就不再粘本软件的', async () => {
    const { engine, select } = await mount();
    stubCopyCommand();
    await select('p0-1');
    await fromMenuBar(t.menu.edit, t.menuItems.copy);
    const item = {
      types: ['text/html'],
      getType: () =>
        Promise.resolve(new Blob([markerHtml({ token: '旧的', title: '', text: '' })])),
    };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { read: () => Promise.resolve([item]) },
    });
    await fromMenuBar(t.menu.edit, t.menuItems.paste);
    expect(engine.transport.sent(METHOD.EDIT_PASTE)).toEqual([]);
    expect(status()).toBe(t.clipboard.nothing);
  });
});

describe('画布右键菜单', () => {
  it('最上面列出光标下的对象，选中的打勾；点一个选中它，按着 Shift 加选', async () => {
    const { select, selection } = await mount();
    await select('p0-2');
    await openCanvasMenu(['p0-2', 'p0-1']);
    const rows = () => [...canvasMenu()!.querySelectorAll('[role="menuitemcheckbox"]')];
    expect(rows().map((row) => row.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    // 打开时焦点在第一项上，画布描出它
    expect(store.getState().canvasMenu?.highlight).toBe('p0-2');
    await act(async () => {
      rows()[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    });
    expect(selection()).toEqual(['p0-2', 'p0-1']);
    expect(canvasMenu()).toBeNull();
    await openCanvasMenu(['p0-2', 'p0-1']);
    await act(async () => (rows()[1] as HTMLButtonElement).click());
    expect(selection()).toEqual(['p0-1']);
  });

  it('上下键在项之间走，走到哪个对象描哪个，Esc 关掉', async () => {
    const { select } = await mount();
    await select('p0-2');
    await openCanvasMenu(['p0-2', 'p0-1']);
    const key = async (name: string) => {
      await act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }),
        );
      });
    };
    expect(document.activeElement).toBe(menuItems()[0]);
    await key('ArrowDown');
    expect(document.activeElement).toBe(menuItems()[1]);
    expect(store.getState().canvasMenu?.highlight).toBe('p0-1');
    await key('ArrowUp');
    await key('ArrowUp');
    expect(document.activeElement).toBe(
      menuItems()
        .filter((item) => !item.disabled)
        .at(-1),
    );
    await key('Escape');
    expect(canvasMenu()).toBeNull();
  });

  it('对象上：剪切、复制、粘贴、创建副本、删除、隐藏、排列；粘贴放在点的地方', async () => {
    const { engine, select } = await mount();
    stubCopyCommand();
    await select('p0-1');
    await openCanvasMenu(['p0-1']);
    for (const label of [
      t.menuItems.cut,
      t.menuItems.copy,
      t.menuItems.paste,
      t.menuItems.duplicate,
      t.menuItems.delete,
      t.layers.hide,
      t.menuItems.arrangeMenu,
      t.menuItems.exportImages,
    ]) {
      expect(menuItem(label), label).toBeDefined();
    }
    await act(async () => menuItem(t.menuItems.arrangeMenu).click());
    expect(menuItem(t.menuItems.bringToFront)).toBeDefined();
    expect(menuItem(t.menuItems.sendToBack)).toBeDefined();
    await act(async () => menuItem(t.menuItems.copy).click());
    await settle();
    await openCanvasMenu(['p0-1']);
    await act(async () => menuItem(t.menuItems.paste).click());
    await settle();
    // 页面坐标 (150, 220) 换到用户空间
    expect(engine.transport.sent(METHOD.EDIT_PASTE)).toMatchObject([{ at: [150, 220] }]);
    await openCanvasMenu(['p0-1']);
    const chosen = store.getState().documents['engine-1']!.selection;
    await act(async () => menuItem(t.layers.hide).click());
    expect(store.getState().documents['engine-1']!.hidden).toEqual(chosen);
  });

  it('右键的原位粘贴不带点的地方：和复制时的位置一样', async () => {
    const { engine, select } = await mount();
    stubCopyCommand();
    await select('p0-1');
    await openCanvasMenu(['p0-1']);
    await act(async () => menuItem(t.menuItems.copy).click());
    await settle();
    await openCanvasMenu([], true);
    await act(async () => menuItem(t.menuItems.pasteInPlace).click());
    await settle();
    const sent = engine.transport.sent(METHOD.EDIT_PASTE) as object[];
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('at');
  });

  it('空白处只有粘贴、原位粘贴、全选、参考线的两项和页面属性', async () => {
    const { selection } = await mount();
    await openCanvasMenu([], true);
    expect(menuItems().map(labelOf)).toEqual([
      t.menuItems.paste,
      t.menuItems.pasteInPlace,
      t.menuItems.selectAll,
      t.menuItems.showGuides,
      t.menuItems.lockGuides,
      t.menuItems.pageProperties,
    ]);
    await act(async () => menuItem(t.menuItems.selectAll).click());
    await settle();
    expect(selection()).toHaveLength(3);
  });
});
