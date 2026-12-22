// @vitest-environment jsdom
// 打开有密码的文档：几份排队、错了重输、取消、和别的框的先后；接的是假引擎和真的会话，主进程是这里的替身。
import { ERROR_CODE } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import type { EngineSessionOptions } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import { t } from '../i18n';
import { editorStore } from '../store/editorStore';
import { EditorShell } from './EditorShell';
import type { PasswordRequest } from './editorHost';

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
  });
  session?.dispose();
  session = null;
});

async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const PASSWORD = '提单 密码-9';

/** 主进程的替身：记着在等密码的文件和它们的密码。 */
function fakeMain(engine: FakeEngine) {
  const waiting = new Map<number, string>();
  const calls: unknown[][] = [];
  let listener: ((request: PasswordRequest) => void) | undefined;
  let next = 0;
  const passwords: NonNullable<EngineSessionOptions['passwords']> = {
    listen: (handler) => {
      listener = handler;
      return Promise.resolve(() => {
        listener = undefined;
      });
    },
    pending: () => Promise.resolve([...waiting].map(([token, name]) => ({ token, name }))),
    open: (token, password) => {
      calls.push(['open', token, password]);
      const name = waiting.get(token);
      if (name === undefined || password !== PASSWORD) {
        return Promise.reject({ code: ERROR_CODE.E_PASSWORD_WRONG, message: '密码错误' });
      }
      waiting.delete(token);
      return Promise.resolve(
        engine.open(name, [
          { pageId: 1, width: 300, height: 440, rotate: 0, cropBox: [0, 0, 300, 440], objects: [] },
        ]),
      );
    },
    cancel: (token) => {
      calls.push(['cancel', token]);
      waiting.delete(token);
      return Promise.resolve();
    },
  };
  /** 主进程打开 `name` 时发现要密码（没窗口时只记下，界面启动时问）。 */
  const lock = (name: string, announce = true) => {
    const token = ++next;
    waiting.set(token, name);
    if (announce) listener?.({ token, name });
    return token;
  };
  /** 同一份再报一次（比如又打开了它）。 */
  const announceAgain = (token: number) => listener?.({ token, name: waiting.get(token)! });
  return { passwords, calls, lock, announceAgain };
}

async function mount(options: Partial<EngineSessionOptions> = {}, before?: string[]) {
  const engine = new FakeEngine();
  const main = fakeMain(engine);
  for (const name of before ?? []) main.lock(name, false);
  session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([]),
    passwords: main.passwords,
    ...options,
  });
  await session.attach();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorShell store={store} host={session!} demoDocuments={false} storage={null} />,
    );
  });
  await settle();
  return { engine, ...main };
}

const dialogs = () => [...document.querySelectorAll<HTMLDialogElement>('.mg-document-password')];
const dialog = () => dialogs()[0] ?? null;
const message = () => dialog()?.querySelector('.mg-document-password-message')?.textContent ?? null;
const alert = () => dialog()?.querySelector('[role="alert"]')?.textContent ?? null;
const opened = () =>
  store.getState().documentOrder.map((id) => store.getState().documents[id]!.snapshot.name);

async function submit(password: string) {
  const input = dialog()!.querySelector('input')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, password);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => {
    dialog()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();
}

/** 点 `within` 里写着 `label` 的按钮。 */
async function click(label: string, within: ParentNode = document) {
  const button = [...within.querySelectorAll('button')].find((b) => b.textContent === label);
  if (!button) throw new Error(`没有按钮 ${label}`);
  act(() => button.click());
  await settle();
}

const cancelPassword = () => click(t.documentPassword.cancel, dialog()!);

describe('外壳：打开有密码的文档', () => {
  it('启动时（和界面重新加载时）问主进程还在等的，一份一份问；取消只跳过这一份', async () => {
    const main = await mount({}, ['提单.pdf', '箱单.pdf']);
    expect(dialogs()).toHaveLength(1);
    expect(message()).toBe('“提单.pdf”设了打开密码。');
    await cancelPassword();
    expect(message()).toBe('“箱单.pdf”设了打开密码。');
    await submit(PASSWORD);
    expect(dialog()).toBeNull();
    expect(opened()).toEqual(['箱单.pdf']);
    expect(main.calls).toEqual([
      ['cancel', 1],
      ['open', 2, PASSWORD],
    ]);
    // 取消不算失败：没有错误提示
    expect(document.querySelector('.mg-notice-message')).toBeNull();
  });

  it('运行中来的请求接着排队，同一份只问一次', async () => {
    const main = await mount();
    expect(dialog()).toBeNull();
    let first = 0;
    act(() => {
      first = main.lock('a.pdf');
      main.lock('b.pdf');
      main.announceAgain(first);
    });
    await settle();
    expect(message()).toBe('“a.pdf”设了打开密码。');
    await submit(PASSWORD);
    expect(message()).toBe('“b.pdf”设了打开密码。');
    await cancelPassword();
    expect(dialog()).toBeNull();
    expect(opened()).toEqual(['a.pdf']);
  });

  it('输错了框不关、选中原来输的；输对了文档打开，密码不进 store', async () => {
    const main = await mount();
    act(() => void main.lock('提单.pdf'));
    await settle();
    await submit('不对的密码');
    expect(alert()).toBe('密码不对，请重新输入');
    const input = dialog()!.querySelector('input')!;
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, '不对的密码'.length]);
    expect(opened()).toEqual([]);
    await submit(PASSWORD);
    expect(dialog()).toBeNull();
    expect(opened()).toEqual(['提单.pdf']);
    expect(store.getState().activeDocumentId).toBe(store.getState().documentOrder[0]);
    const kept = JSON.stringify(store.getState());
    expect(kept).not.toContain(PASSWORD);
    expect(kept).not.toContain('不对的密码');
    expect(document.body.innerHTML).not.toContain(PASSWORD);
  });

  it('“上次没有正常退出”答复之前不问密码', async () => {
    const answers: (readonly string[])[] = [];
    await mount(
      {
        recoverableDocuments: () =>
          Promise.resolve([{ id: '0', name: 'x.pdf', modifiedMs: 1, unsaved: true }]),
        recoverDocuments: (ids) => {
          answers.push(ids);
          return Promise.resolve([]);
        },
      },
      ['提单.pdf'],
    );
    expect(document.querySelector('.mg-recovery')).not.toBeNull();
    expect(dialog()).toBeNull();
    await click(t.recovery.discard);
    expect(answers).toEqual([[]]);
    expect(message()).toBe('“提单.pdf”设了打开密码。');
  });

  it('关窗前问“要不要保存”时密码框先收起来，取消关窗后接着问', async () => {
    let requestExit: () => void = () => undefined;
    const exit = vi.fn();
    const main = await mount({
      exitRequests: (listener) => {
        requestExit = listener;
        return () => undefined;
      },
      exitApp: exit,
    });
    act(() => void main.lock('a.pdf'));
    await settle();
    await submit(PASSWORD);
    // 打开的那一份有没保存的修改
    const id = store.getState().documentOrder[0]!;
    act(() =>
      store
        .getState()
        .updateSnapshot(id, { ...store.getState().documents[id]!.snapshot, dirty: true }),
    );
    act(() => void main.lock('b.pdf'));
    await settle();
    expect(message()).toBe('“b.pdf”设了打开密码。');
    act(() => requestExit());
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(dialog()).toBeNull();
    await click(t.unsaved.cancel, document.querySelector('[role="alertdialog"]')!);
    expect(message()).toBe('“b.pdf”设了打开密码。');
    expect(exit).not.toHaveBeenCalled();
  });
});
