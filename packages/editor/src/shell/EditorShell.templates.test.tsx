// @vitest-environment jsdom
/** 外壳里的模板菜单项：从模板新建、导入模板、管理模板、存储为模板记住上次存到哪里（《交互设计》6.1）。 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../document/documentEditor';
import { t } from '../i18n';
import { createEditorStore, editorStore } from '../store/editorStore';
import type { EditorStore } from '../store/editorStore';
import { EditorShell } from './EditorShell';
import type {
  EditorHost,
  TemplateEntry,
  TemplateHost,
  TemplateImportResult,
  TemplateLibraryHost,
} from './editorHost';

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

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    for (const id of [...editorStore.getState().documentOrder]) {
      editorStore.getState().closeDocument(id);
    }
  });
});

async function settle() {
  await act(async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(host: EditorHost, store: EditorStore) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<EditorShell store={store} storage={null} demoDocuments={false} host={host} />);
  });
}

function entry(id: string, name: string): TemplateEntry {
  return {
    id,
    name,
    category: '货代',
    builtin: false,
    overlay: false,
    pageCount: 1,
    pageWidth: 283,
    pageHeight: 283,
    thumbnail: null,
    folder: null,
    pending: false,
    problem: null,
    locked: false,
  };
}

/** 能管理模板的宿主；`imports` 依次是“导入模板…”的结果，`stored` 记下存储为模板存到哪里。 */
function host(
  imports: (() => Promise<TemplateImportResult | null>)[] = [],
  engineIds: readonly string[] = [],
) {
  let importCalls = 0;
  const stored: (string | null | undefined)[] = [];
  const unused = () => Promise.reject(new Error('这个用例用不到'));
  const library: TemplateLibraryHost = {
    folders: () => Promise.resolve([{ id: 'shared-a', name: '公司', path: 'D:\\公司' }]),
    addFolder: unused,
    removeFolder: unused,
    sharedList: () => Promise.resolve({ templates: [], truncated: false }),
    preview: unused,
    update: unused,
    remove: unused,
    edit: unused,
    exportTemplate: unused,
    importTemplates: () => {
      importCalls += 1;
      return (imports.shift() ?? (() => Promise.resolve(null)))();
    },
  };
  const templates: TemplateHost = {
    list: () => Promise.resolve([entry('box', '箱唛')]),
    create: () => Promise.resolve(),
    store: (_documentId, name, _category, options) => {
      stored.push(options?.folder);
      return Promise.resolve(entry('new', name));
    },
    library,
  };
  const editorHost: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: (id) => (engineIds.includes(id) ? ({} as DocumentEditor) : undefined),
    onNotice: () => () => undefined,
    templates,
  };
  return { editorHost, stored, importCalls: () => importCalls };
}

function chooseFileMenu(label: string) {
  const menu = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu')].find(
    (button) => button.textContent === t.menu.file,
  )!;
  act(() => menu.click());
  const item = [...document.querySelectorAll<HTMLButtonElement>('.mg-menu-item')].find(
    (button) => button.querySelector('.mg-menu-label')?.textContent === label,
  )!;
  act(() => item.click());
}

const dialog = () => document.querySelector('dialog.mg-template-browser');
const checkedGroup = () =>
  document.querySelector('.mg-new-group:has(input:checked)')?.textContent ?? null;

describe('外壳：模板', () => {
  it('“从模板新建…”开新建对话框，选在“我的模板”', async () => {
    await mount(host().editorHost, createEditorStore());
    chooseFileMenu('从模板新建…');
    await settle();
    expect(dialog()?.getAttribute('aria-label')).toBe('新建 PDF');
    expect(checkedGroup()).toBe('我的模板');
  });

  it('“管理模板…”开模板库', async () => {
    await mount(host().editorHost, createEditorStore());
    chooseFileMenu('管理模板…');
    await settle();
    expect(dialog()?.getAttribute('aria-label')).toBe('模板库');
  });

  it('“导入模板…”：取消了什么也不开；导进来了开模板库；系统对话框没回来时不弹第二个', async () => {
    let finish: (result: TemplateImportResult | null) => void = () => undefined;
    const fake = host([
      () => Promise.resolve(null),
      () => new Promise((resolve) => (finish = resolve)),
    ]);
    const store = createEditorStore();
    await mount(fake.editorHost, store);
    chooseFileMenu('导入模板…');
    await settle();
    expect(dialog()).toBeNull();
    chooseFileMenu('导入模板…');
    chooseFileMenu('导入模板…');
    expect(fake.importCalls()).toBe(2);
    await act(async () => {
      finish({ imported: [], failures: [{ name: '坏.pdf', message: '不是 PDF 文件' }] });
    });
    await settle();
    expect(dialog()?.getAttribute('aria-label')).toBe('模板库');
    expect(dialog()?.textContent).toContain('“坏.pdf”：不是 PDF 文件');
  });

  it('导入出错弹提示', async () => {
    await mount(
      host([() => Promise.reject(new Error('读不了这个文件'))]).editorHost,
      createEditorStore(),
    );
    chooseFileMenu('导入模板…');
    await settle();
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('读不了这个文件');
  });

  it('存储为模板记住上次存到哪里', async () => {
    const fake = host([], ['engine-1']);
    // 菜单项能不能点看的是全局的 store
    const store = editorStore;
    store.getState().openDocument({
      id: 'engine-1',
      name: '提单.pdf',
      dirty: false,
      version: 0,
      pages: [{ index: 0, width: 600, height: 800, objects: [] }],
    });
    await mount(fake.editorHost, store);
    const save = async () => {
      chooseFileMenu('存储为模板…');
      await settle();
      const select = document.querySelector<HTMLSelectElement>('.mg-template-fields select')!;
      const chosen = select.value;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(select, 'shared-a');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await settle();
      const button = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find(
        (b) => b.textContent === '存入模板库',
      )!;
      act(() => button.click());
      await settle();
      return chosen;
    };
    expect(await save()).toBe('');
    expect(await save()).toBe('shared-a');
    expect(fake.stored).toEqual(['shared-a', 'shared-a']);
    expect(store.getState().statusMessage?.text).toBe('已存储模板「提单」');
  });

  it('存模板之前写了文字层：状态栏说写了几页，有页没写进去时用警告的样子', async () => {
    const fake = host([], ['engine-1']);
    const templates = fake.editorHost.templates!;
    const editorHost: EditorHost = {
      ...fake.editorHost,
      templates: {
        ...templates,
        store: async (documentId, name, category) => ({
          ...(await templates.store(documentId, name, category)),
          writtenLayers: 2,
          skippedLayers: '第 3 页：改不了（识别文字层没有写进去）',
        }),
      },
    };
    const store = editorStore;
    store.getState().openDocument({
      id: 'engine-1',
      name: '提单.pdf',
      dirty: false,
      version: 0,
      pages: [{ index: 0, width: 600, height: 800, objects: [] }],
    });
    await mount(editorHost, store);
    chooseFileMenu('存储为模板…');
    await settle();
    const button = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find(
      (b) => b.textContent === '存入模板库',
    )!;
    await act(async () => button.click());
    await settle();
    expect(store.getState().statusMessage).toMatchObject({
      tone: 'warning',
      text: '已存储模板「提单」，写入了 2 页的文字层。第 3 页：改不了（识别文字层没有写进去）',
    });
  });

  it('编辑模板时按 Ctrl+S 直接存回模板：不开“存储为模板”对话框，不做检查', async () => {
    const check = vi.fn(() => Promise.resolve([]));
    const saved: [string, boolean][] = [];
    const editorHost: EditorHost = {
      ...host().editorHost,
      documentEditor: () =>
        ({
          checkFidelity: check,
          documentFonts: check,
          objectMarks: check,
        }) as unknown as DocumentEditor,
      saveDocument: (id, saveAs) => {
        saved.push([id, saveAs]);
        return Promise.resolve(true);
      },
    };
    const store = editorStore;
    store.getState().openDocument({
      id: 'engine-1',
      name: '提单.pdf',
      dirty: true,
      version: 1,
      pages: [{ index: 0, width: 600, height: 800, objects: [] }],
    });
    store.getState().setTemplate('engine-1', { name: '提单', shared: false });
    await mount(editorHost, store);
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await settle();
    expect(saved).toEqual([['engine-1', false]]);
    expect(document.querySelector('dialog')).toBeNull();
    expect(check).not.toHaveBeenCalled();
  });
});
