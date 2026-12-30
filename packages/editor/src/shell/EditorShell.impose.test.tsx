// @vitest-environment jsdom
// 拼版在外壳里（《交互设计》6.18）：菜单里开对话框，页面面板里选中的页默认进范围，开始后交给主进程、进度在状态栏、
// 能取消，做完打开新文档。接的是假引擎和真的会话。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { EVENT } from '@magpdf/protocol';
import type { ImposeParams } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import type { FakePage } from '../engine/fakeEngine';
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
    store.getState().setStatusMessage(null);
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

async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function page(pageId: number): FakePage {
  return {
    pageId,
    width: 283.5,
    height: 170.1,
    rotate: 0,
    cropBox: [0, 0, 283.5, 170.1],
    objects: [],
  };
}

describe('拼版', () => {
  it('页面面板选了两页时从菜单开对话框、默认拼这两页；进度在状态栏、能取消', async () => {
    const engine = new FakeEngine();
    const info = engine.open('标签.pdf', [page(20), page(21), page(22)]);
    const started: ImposeParams[] = [];
    const cancelled: number[] = [];
    session = new EngineSession({
      transport: engine.transport,
      store,
      pickDocument: () => Promise.resolve(null),
      listDocuments: () => Promise.resolve([info]),
      startImpose: (params) => {
        started.push(params);
        return Promise.resolve(7);
      },
      cancelJob: (jobId) => {
        cancelled.push(jobId);
        return Promise.resolve();
      },
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <EditorShell
          store={store}
          storage={memoryStorage()}
          demoDocuments={false}
          host={session!}
        />,
      );
    });
    await act(async () => session!.attach());
    await settle();
    await act(async () => store.getState().setPageSelection('engine-1', [0, 2]));

    const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
      (button) => button.textContent === t.menu.page,
    )!;
    await act(async () => menu.click());
    const item = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-popup button')].find(
      (button) => button.querySelector('.mg-menu-label')?.textContent === t.menuItems.impose,
    )!;
    await act(async () => item.click());
    await settle();
    const dialog = document.querySelector('.mg-impose-dialog')!;
    expect(dialog.textContent).toContain(format(t.impose.rangeSelected, { n: 2 }));
    expect(dialog.textContent).toContain(format(t.impose.summary, { n: 2, sheets: 1, per: 4 }));

    const submit = [...dialog.querySelectorAll('button')].find(
      (button) => button.textContent === t.impose.submit,
    )!;
    await act(async () => submit.click());
    await settle();
    expect(document.querySelector('.mg-impose-dialog')).toBeNull();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ docId: info.docId, pageIds: [20, 22] });
    const status = () => document.querySelector('.mg-status-batch')?.textContent ?? '';
    expect(status()).toContain(format(t.impose.running, { done: 0, total: 1 }));
    await act(async () => {
      engine.transport.emit(EVENT.JOB_PROGRESS, { jobId: 7, kind: 'impose', done: 1, total: 1 });
    });
    expect(status()).toContain(format(t.impose.running, { done: 1, total: 1 }));
    const stop = document.querySelector<HTMLButtonElement>('.mg-status-batch button')!;
    await act(async () => stop.click());
    expect(cancelled).toEqual([7]);
    await act(async () => {
      engine.transport.emit(EVENT.JOB_FAILED, {
        jobId: 7,
        kind: 'impose',
        message: '已取消',
        cancelled: true,
      });
    });
    expect(store.getState().statusMessage?.text).toBe(t.impose.cancelled);
  });
});
