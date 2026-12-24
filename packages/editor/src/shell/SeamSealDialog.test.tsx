// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { ERROR_CODE, MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { canvasRegistry } from '../canvas/canvasController';
import type { CanvasController } from '../canvas/canvasController';
import type { DocumentEditor, EditFeedback, SeamSealRequest } from '../document/documentEditor';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import { EditorHostContext } from './editorHost';
import type { EditorHost, StampEntry, StampLibrary, StampSource } from './editorHost';
import { SeamSealDialog } from './SeamSealDialog';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom 没有模态对话框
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
  const state = editorStore.getState();
  if (state.documents['seam-doc']) state.closeDocument('seam-doc');
  state.setStatusMessage(null);
  state.restoreComponentPrefs([], {});
  canvasRegistry.delete('seam-doc');
});

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** 只有文件头的 PNG（够读出宽高）。 */
function pngBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  const header = [0x49, 0x48, 0x44, 0x52];
  return Uint8Array.from([...PNG_SIGNATURE, ...u32(13), ...header, ...u32(width), ...u32(height)]);
}

function pngBase64(width: number, height: number): string {
  return btoa(String.fromCharCode(...pngBytes(width, height)));
}

const SEAL_200_100 = pngBase64(200, 100);

function entry(id: string, name: string, kind: StampEntry['kind'] = 'seal'): StampEntry {
  return { id, name, kind, thumbnail: 'AAAA', protected: false };
}

/** 设了密码的一枚。 */
function lockedEntry(id: string, name: string): StampEntry {
  return { ...entry(id, name), protected: true };
}

function source(name: string, data: string): StampSource {
  return { name, mime: 'image/png', data };
}

interface SetupOptions {
  /** 文档的页数，默认 5 页 */
  readonly pages?: number;
  /** 每页显示的大小（pt），默认 600×800 */
  readonly size?: { readonly width: number; readonly height: number };
  /** 页面面板里选中的页 */
  readonly selection?: readonly number[];
  readonly currentPage?: number;
  /** 印章库里有什么；不给就是宿主没有印章库 */
  readonly entries?: readonly StampEntry[];
  /** 印章库里每枚印章读出来是什么，按编号 */
  readonly sources?: Readonly<Record<string, StampSource>>;
  /** 换掉印章库的读法 */
  readonly read?: StampLibrary['read'];
  /** 印章库列表读不出来 */
  readonly listFails?: string;
  /** 修改入口没有“盖骑缝章” */
  readonly noPlaceSeamSeal?: boolean;
}

/** 在一份假的文档上打开对话框；`requests` 是对话框交给修改入口的请求（和它给的回调）。 */
function setup(options: SetupOptions = {}) {
  const { pages = 5, size = { width: 600, height: 800 } } = options;
  const state = editorStore.getState();
  state.openDocument({
    id: 'seam-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: Array.from({ length: pages }, (_, index) => ({ index, ...size, objects: [] })),
  });
  if (options.selection) state.setPageSelection('seam-doc', options.selection);
  if (options.currentPage) state.setCurrentPage('seam-doc', options.currentPage);

  const requests: { request: SeamSealRequest; feedback: EditFeedback<{ pages: number }> }[] = [];
  const editor = {
    ...(options.noPlaceSeamSeal
      ? {}
      : {
          placeSeamSeal: (request: SeamSealRequest, feedback?: EditFeedback<{ pages: number }>) =>
            requests.push({ request, feedback: feedback! }),
        }),
  } as unknown as DocumentEditor;
  const reads: string[] = [];
  const library: StampLibrary = {
    list: () =>
      options.listFails !== undefined
        ? Promise.reject(new Error(options.listFails))
        : Promise.resolve(options.entries ?? []),
    import: () => Promise.reject(new Error('不该导入')),
    read:
      options.read ??
      ((kind, id) => {
        reads.push(`${kind}/${id}`);
        const found = options.sources?.[id];
        return found ? Promise.resolve(found) : Promise.reject(new Error('文件不见了'));
      }),
    setPassword: () => Promise.reject(new Error('不该设密码')),
    remove: () => Promise.reject(new Error('不该删')),
  };
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
    ...(options.entries !== undefined || options.listFails !== undefined
      ? { stampLibrary: library }
      : {}),
  };
  let closed = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <SeamSealDialog documentId="seam-doc" onClose={() => closed++} />
      </EditorHostContext.Provider>,
    ),
  );
  const view = container;
  const dialog = view.querySelector('dialog')!;
  const button = (text: string) => {
    const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  /** 单选框、复选框：按它旁边的文字找 */
  const choice = (text: string) => {
    const label = [...view.querySelectorAll('label')].find((l) => l.textContent === text);
    if (!label) throw new Error(`没有选项 ${text}`);
    return label.querySelector('input')!;
  };
  const stamps = () => [...view.querySelectorAll<HTMLButtonElement>('.mg-seam-stamp')];
  /** 底部的提交按钮：盖的时候字变成“正在盖…”，所以不按字找 */
  const confirm = () =>
    view.querySelector<HTMLButtonElement>('.mg-template-actions button[type="submit"]')!;
  const range = () => view.querySelector<HTMLInputElement>('.mg-seam-range')!;
  const width = () => {
    const label = [...view.querySelectorAll<HTMLLabelElement>('label.mg-seam-caption')].find(
      (l) => l.textContent === t.seam.width,
    )!;
    return document.getElementById(label.htmlFor) as HTMLInputElement;
  };
  const top = () => view.querySelector<HTMLInputElement>(`input[aria-label="${t.seam.top}"]`);
  const problems = () => [...view.querySelectorAll('.mg-seam-problem')].map((p) => p.textContent);
  const summary = () => view.querySelector('.mg-seam-summary')!;
  const failure = () => view.querySelector('.mg-template-error');
  return {
    view,
    dialog,
    button,
    choice,
    stamps,
    confirm,
    range,
    width,
    top,
    problems,
    summary,
    failure,
    requests,
    reads,
    closed: () => closed,
  };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 等应答和随后的更新过去。 */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 等到条件成立（读文件要等 FileReader）：每隔一会儿让 React 把更新做完再查一次。 */
async function until(check: () => void) {
  await vi.waitFor(
    async () => {
      await settle();
      check();
    },
    { timeout: 2000 },
  );
}

/** 像用户在文件对话框里选了一个文件那样。 */
async function chooseFile(view: HTMLElement, file: File) {
  const input = view.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/** 点印章库里的第 n 枚，等读出来。 */
async function pickStamp(stamps: () => HTMLButtonElement[], index = 0) {
  await act(async () => {
    stamps()[index]!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 一枚 200×100 的印章在印章库里，点上它。 */
async function withStamp(options: SetupOptions = {}) {
  const found = setup({
    entries: [entry('s1', '公章')],
    sources: { s1: source('公章.png', SEAL_200_100) },
    ...options,
  });
  await settle();
  await pickStamp(found.stamps);
  return found;
}

describe('骑缝章对话框：样子', () => {
  it('模态对话框：标题、左边设置、右边预览、取消和确定；一开始没选印章，“确定”不能点，提示先选一枚', async () => {
    const { view, dialog, button, confirm } = setup({ entries: [entry('s1', '公章')] });
    await settle();
    expect(dialog.className).toBe('mg-dialog mg-template-dialog mg-seam-dialog');
    expect(dialog.getAttribute('aria-label')).toBe(t.seam.title);
    expect(dialog.open).toBe(true);
    expect(view.querySelector('.mg-dialog-title')?.textContent).toBe(t.seam.title);
    const body = view.querySelector('.mg-seam-body')!;
    expect([...body.children].map((child) => child.className)).toEqual([
      'mg-seam-settings',
      'mg-seam-preview',
    ]);
    expect(body.querySelector('figure.mg-seam-preview')?.getAttribute('aria-label')).toBe(
      t.seam.preview,
    );
    expect(
      [...view.querySelectorAll('.mg-seam-row > .mg-seam-caption')].map((c) => c.textContent),
    ).toEqual([t.seam.stamp, t.seam.pages, t.seam.edge, t.seam.width, t.seam.position]);
    expect(
      [...view.querySelectorAll('.mg-template-actions button')].map((b) => b.textContent),
    ).toEqual([t.seam.cancel, t.seam.confirm]);
    expect(button(t.seam.cancel).type).toBe('button');
    expect(confirm().type).toBe('submit');
    expect(confirm().disabled).toBe(true);
    expect(confirm().title).toBe(t.seam.needStamp);
  });

  it('默认填法：全部页、盖在右边、宽 40 mm、上下居中（没有“距页面顶部”这一栏）', () => {
    const { choice, width, top, range } = setup();
    expect(choice(format(t.seam.rangeAll, { n: 5 })).checked).toBe(true);
    expect(choice(t.seam.rangeCustom).checked).toBe(false);
    expect(range().value).toBe('');
    expect(range().placeholder).toBe(t.seam.rangePlaceholder);
    expect(choice(t.seam.edgeRight).checked).toBe(true);
    expect(choice(t.seam.edgeLeft).checked).toBe(false);
    expect(width().value).toBe('40');
    expect(choice(t.seam.centered).checked).toBe(true);
    expect(top()).toBeNull();
  });

  it('对话框里按的键不往外传，不会触发外面的快捷键', () => {
    const { dialog } = setup();
    let reachedWindow = 0;
    const onWindowKey = () => reachedWindow++;
    window.addEventListener('keydown', onWindowKey);
    try {
      act(() => {
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
      });
    } finally {
      window.removeEventListener('keydown', onWindowKey);
    }
    expect(reachedWindow).toBe(0);
  });
});

describe('骑缝章对话框：选印章', () => {
  it('印章库：只列印章（签名不列）；点一枚读出来选上，“确定”可以点了', async () => {
    const { stamps, confirm, reads } = setup({
      entries: [entry('s1', '公章'), entry('g1', '张三', 'signature'), entry('s2', '合同章')],
      sources: { s1: source('公章.png', SEAL_200_100) },
    });
    // 读印章库的时候先写“正在读取”
    expect(document.body.textContent).toContain(t.seam.libraryLoading);
    await settle();
    expect(stamps().map((b) => b.querySelector('.mg-seam-stamp-name')?.textContent)).toEqual([
      '公章',
      '合同章',
    ]);
    expect(stamps().map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
    expect(stamps()[0]!.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/png;base64,AAAA',
    );
    await pickStamp(stamps);
    expect(reads).toEqual(['seal/s1']);
    expect(stamps().map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(confirm().disabled).toBe(false);
    expect(confirm().title).toBe('');
  });

  it('印章库里没有印章：说一声，还可以从文件选', async () => {
    const { view, stamps, button } = setup({ entries: [] });
    await settle();
    expect(stamps()).toEqual([]);
    expect(view.textContent).toContain(t.seam.libraryEmpty);
    expect(button(t.seam.chooseFile).disabled).toBe(false);
  });

  it('宿主没有印章库：不列印章，也不报错，只有“从文件选…”', () => {
    const { view, stamps, button } = setup();
    expect(stamps()).toEqual([]);
    expect(view.querySelector('.mg-seam-library')).toBeNull();
    expect(view.textContent).not.toContain(t.seam.libraryEmpty);
    expect(button(t.seam.chooseFile)).toBeDefined();
  });

  it('印章库读不出来：写原因，还可以从文件选', async () => {
    const { view, button } = setup({ listFails: '库坏了' });
    await settle();
    expect(view.querySelector('.mg-seam-note[role="alert"]')?.textContent).toBe(
      format(t.seam.libraryFailed, { reason: '库坏了' }),
    );
    expect(button(t.seam.chooseFile).disabled).toBe(false);
  });

  it('读不出点中的那枚印章：说明原因，没选上，“确定”还是不能点', async () => {
    const { stamps, confirm, failure } = setup({ entries: [entry('s1', '公章')] });
    await settle();
    await pickStamp(stamps);
    expect(failure()?.textContent).toBe(format(t.seam.readFailed, { reason: '文件不见了' }));
    expect(stamps()[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(confirm().disabled).toBe(true);
  });

  it('先后点了两枚：只认最后点的，先点的那枚晚读回来也不改选择', async () => {
    let finishFirst: (value: StampSource) => void = () => undefined;
    const slow = new Promise<StampSource>((resolve) => {
      finishFirst = resolve;
    });
    const { stamps, view } = setup({
      entries: [entry('s1', '甲章'), entry('s2', '乙章')],
      read: (_kind, id) =>
        id === 's1' ? slow : Promise.resolve(source('乙章.png', pngBase64(100, 100))),
    });
    await settle();
    await act(async () => {
      stamps()[0]!.click();
      stamps()[1]!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      finishFirst(source('甲章.png', SEAL_200_100));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(stamps().map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
    // 预览里是后选的那枚的图
    expect(view.querySelector('.mg-seam-strip img')?.getAttribute('src')).toBe(
      `data:image/png;base64,${pngBase64(100, 100)}`,
    );
  });

  it('从文件选：只收 PNG、JPEG；读完显示文件名，“确定”可以点了', async () => {
    const { view, confirm } = setup();
    const input = view.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toBe('image/png,image/jpeg,.png,.jpg,.jpeg');
    expect(input.hidden).toBe(true);
    await chooseFile(view, new File([pngBytes(200, 100)], '合同章.png', { type: 'image/png' }));
    await until(() =>
      expect(view.querySelector('.mg-seam-file-name')?.textContent).toBe('合同章.png'),
    );
    expect(view.querySelector('.mg-seam-file-thumb')?.getAttribute('src')).toBe(
      `data:image/png;base64,${SEAL_200_100}`,
    );
    expect(confirm().disabled).toBe(false);
  });

  it('文件太大：不读，写原因，没选上', async () => {
    const { view, confirm, failure } = setup();
    const huge = new File(['x'], 'huge.png');
    Object.defineProperty(huge, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    await chooseFile(view, huge);
    await until(() => expect(failure()).not.toBeNull());
    expect(failure()?.textContent).toBe(
      format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) }),
    );
    expect(view.querySelector('.mg-seam-file-name')).toBeNull();
    expect(confirm().disabled).toBe(true);
  });
});

describe('骑缝章对话框：设了密码的印章', () => {
  const SECRET = 'seam-secret';
  const WRONG = { code: ERROR_CODE.E_SEAL_PASSWORD, message: '密码不对' };
  const LOCKED_DATA = pngBase64(100, 100);

  /** 一枚没设密码的“公章”、一枚设了密码的“合同章”；`slow` 让公章读得慢，手动给结果。 */
  function withLocked(options: { readonly slow?: Promise<StampSource> } = {}) {
    const calls: (string | undefined)[][] = [];
    const found = setup({
      entries: [entry('s1', '公章'), lockedEntry('s2', '合同章')],
      read: (kind, id, password) => {
        calls.push(password === undefined ? [kind, id] : [kind, id, password]);
        if (id === 's1') {
          return options.slow ?? Promise.resolve(source('公章.png', SEAL_200_100));
        }
        return password === SECRET
          ? Promise.resolve(source('合同章.png', LOCKED_DATA))
          : Promise.reject(WRONG);
      },
    });
    const password = () => found.view.querySelector<HTMLDialogElement>('.mg-stamp-password');
    const enter = async (value: string) => {
      type(password()!.querySelector('input')!, value);
      await act(async () => {
        password()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const pressed = () => found.stamps().map((b) => b.getAttribute('aria-pressed'));
    const preview = () => found.view.querySelector('.mg-seam-strip img')?.getAttribute('src');
    return { ...found, calls, password, enter, pressed, preview };
  }

  it('缩略图带锁、放大铺满，悬停和读屏说“设了密码”；没设的和以前一样', async () => {
    const { stamps } = withLocked();
    await settle();
    const [plain, locked] = stamps();
    expect(plain!.title).toBe('公章');
    expect(plain!.hasAttribute('aria-label')).toBe(false);
    expect(plain!.querySelector('.mg-stamp-lock')).toBeNull();
    expect(plain!.querySelector<HTMLElement>('.mg-seam-stamp-thumb')!.dataset.protected).toBe(
      undefined,
    );
    expect(locked!.title).toBe('合同章（设了密码）');
    expect(locked!.getAttribute('aria-label')).toBe('合同章（设了密码）');
    expect(locked!.querySelector<HTMLElement>('.mg-seam-stamp-thumb')!.dataset.protected).toBe(
      'true',
    );
    expect(locked!.querySelector('.mg-stamp-lock')).not.toBeNull();
    expect(locked!.querySelector('.mg-seam-stamp-name')?.textContent).toBe('合同章');
  });

  it('点它先弹密码框，还不算选中；输对了才选上，焦点回到那一枚', async () => {
    const { stamps, password, enter, pressed, preview, confirm, calls } = withLocked();
    await settle();
    const locked = stamps()[1]!;
    locked.focus();
    await pickStamp(stamps, 1);
    expect(password()?.getAttribute('aria-label')).toBe('输入「合同章」的密码');
    expect(calls).toEqual([]);
    expect(pressed()).toEqual(['false', 'false']);
    expect(confirm().disabled).toBe(true);

    await enter(SECRET);
    expect(calls).toEqual([['seal', 's2', SECRET]]);
    expect(password()).toBeNull();
    expect(pressed()).toEqual(['false', 'true']);
    expect(preview()).toBe(`data:image/png;base64,${LOCKED_DATA}`);
    expect(confirm().disabled).toBe(false);
    expect(document.activeElement).toBe(locked);
  });

  it('密码不对框留着；取消的话原来选的不变', async () => {
    const { view, stamps, password, enter, pressed, preview, calls, closed } = withLocked();
    await settle();
    await pickStamp(stamps, 0);
    await pickStamp(stamps, 1);
    await enter('wrong-pass');
    expect(password()?.querySelector('[role="alert"]')?.textContent).toBe('密码不对');
    expect(pressed()).toEqual(['true', 'false']);
    await act(async () => {
      [...password()!.querySelectorAll('button')]
        .find((b) => b.textContent === t.stampPassword.cancel)!
        .click();
    });
    expect(password()).toBeNull();
    expect(pressed()).toEqual(['true', 'false']);
    expect(preview()).toBe(`data:image/png;base64,${SEAL_200_100}`);
    expect(view.querySelector('.mg-template-error')).toBeNull();
    expect(calls).toEqual([
      ['seal', 's1'],
      ['seal', 's2', 'wrong-pass'],
    ]);
    expect(closed()).toBe(0);
  });

  it('密码框里按 Esc 只关它，骑缝章对话框留着', async () => {
    const { stamps, password, closed } = withLocked();
    await settle();
    await pickStamp(stamps, 1);
    act(() => {
      password()!.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(password()).toBeNull();
    expect(closed()).toBe(0);
  });

  it('解开过、还选着的这一枚再点一次不用再输', async () => {
    const { stamps, password, enter, pressed, calls } = withLocked();
    await settle();
    await pickStamp(stamps, 1);
    await enter(SECRET);
    await pickStamp(stamps, 1);
    expect(password()).toBeNull();
    expect(pressed()).toEqual(['false', 'true']);
    expect(calls).toEqual([['seal', 's2', SECRET]]);
    // 换过别的再点回来，要重新输
    await pickStamp(stamps, 0);
    await pickStamp(stamps, 1);
    expect(password()).not.toBeNull();
  });

  it('只认最后选的：先点的那枚读得慢，解开设了密码的之后它才读回来，不改选择', async () => {
    let finishFirst: (value: StampSource) => void = () => undefined;
    const slow = new Promise<StampSource>((resolve) => {
      finishFirst = resolve;
    });
    const { stamps, enter, pressed, preview, confirm } = withLocked({ slow });
    await settle();
    await pickStamp(stamps, 0);
    await pickStamp(stamps, 1);
    await enter(SECRET);
    await act(async () => {
      finishFirst(source('公章.png', SEAL_200_100));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(pressed()).toEqual(['false', 'true']);
    expect(preview()).toBe(`data:image/png;base64,${LOCKED_DATA}`);
    expect(confirm().disabled).toBe(false);
  });

  it('盖的是解开读出来的那一枚', async () => {
    const { stamps, enter, confirm, requests } = withLocked();
    await settle();
    await pickStamp(stamps, 1);
    await enter(SECRET);
    act(() => confirm().click());
    expect(requests.map((r) => [r.request.name, r.request.data])).toEqual([
      ['合同章.png', LOCKED_DATA],
    ]);
  });
});

describe('骑缝章对话框：填页码、边、宽度、位置', () => {
  it('页码范围：写了就按写的盖，去重、按页面先后排', async () => {
    const { range, confirm, choice, requests } = await withStamp();
    type(range(), '4, 2-3, 2');
    expect(choice(t.seam.rangeCustom).checked).toBe(true);
    act(() => confirm().click());
    expect(requests.map((r) => r.request.pages)).toEqual([[1, 2, 3]]);
  });

  it('页码写得不对（超出文档、只有一页、没写）：红字写原因，“确定”不能点，改对了就好', async () => {
    const { range, confirm, problems, choice } = await withStamp();
    act(() => choice(t.seam.rangeCustom).click());
    expect(problems()).toEqual([t.seam.problems.rangeEmpty]);
    expect(confirm().disabled).toBe(true);
    type(range(), '9');
    expect(problems()).toEqual([format(t.print.problems.rangeOutside, { n: '9', total: 5 })]);
    expect(range().getAttribute('aria-invalid')).toBe('true');
    type(range(), '2');
    expect(problems()).toEqual([t.seam.problems.tooFew]);
    type(range(), '2-3');
    expect(problems()).toEqual([]);
    expect(range().getAttribute('aria-invalid')).toBe('false');
    expect(confirm().disabled).toBe(false);
  });

  it('页面面板里选了几页：打开时就填这几页', async () => {
    const { range, choice, confirm, requests } = await withStamp({
      pages: 6,
      selection: [1, 2, 4],
    });
    expect(choice(t.seam.rangeCustom).checked).toBe(true);
    expect(range().value).toBe('2-3, 5');
    act(() => confirm().click());
    expect(requests.map((r) => r.request.pages)).toEqual([[1, 2, 4]]);
  });

  it('文档超过 200 页：默认填 1-200，改成全部页就提示一次最多盖 200 页', async () => {
    const { range, choice, problems } = setup({ pages: 250 });
    expect(range().value).toBe('1-200');
    expect(choice(t.seam.rangeCustom).checked).toBe(true);
    expect(problems()).toEqual([]);
    act(() => choice(format(t.seam.rangeAll, { n: 250 })).click());
    expect(problems()).toEqual([format(t.seam.problems.tooMany, { max: 200, n: 250 })]);
  });

  it('只有一页的文档：页码范围提示至少要盖两页', () => {
    const { problems, confirm } = setup({ pages: 1 });
    expect(problems()).toEqual([t.seam.problems.tooFew]);
    expect(confirm().disabled).toBe(true);
  });

  it('盖在左边、改宽度、取消上下居中改写距页面顶部：请求里换成 pt', async () => {
    const { choice, width, top, confirm, requests } = await withStamp();
    act(() => choice(t.seam.edgeLeft).click());
    type(width(), '55.5');
    act(() => choice(t.seam.centered).click());
    // 距页面顶部有默认值
    expect(top()!.value).toBe('20');
    type(top()!, '30');
    act(() => confirm().click());
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request).toEqual({
      pages: [0, 1, 2, 3, 4],
      name: '公章.png',
      data: SEAL_200_100,
      edge: 'left',
      width: mmToPt(55.5),
      top: mmToPt(30),
    });
  });

  it('上下居中时请求里 top 是 null；勾回居中时填了不对的距离也不碍事', async () => {
    const { choice, top, confirm, requests } = await withStamp();
    act(() => choice(t.seam.centered).click());
    type(top()!, '-3');
    expect(confirm().disabled).toBe(true);
    act(() => choice(t.seam.centered).click());
    expect(top()).toBeNull();
    expect(confirm().disabled).toBe(false);
    act(() => confirm().click());
    expect(requests[0]!.request.top).toBeNull();
  });

  it('印章宽度不在 20–100 mm 之间、不是数：红字写原因，“确定”不能点；两头的值可以', async () => {
    const { width, problems, confirm } = await withStamp();
    for (const bad of ['19', '101', '', 'abc']) {
      type(width(), bad);
      expect(problems(), bad).toEqual([format(t.seam.problems.width, { min: 20, max: 100 })]);
      expect(width().getAttribute('aria-invalid')).toBe('true');
      expect(confirm().disabled).toBe(true);
    }
    for (const good of ['20', '100']) {
      type(width(), good);
      expect(problems(), good).toEqual([]);
      expect(confirm().disabled).toBe(false);
    }
  });

  it('距页面顶部是负数、不是数：红字写原因', async () => {
    const { choice, top, problems, confirm } = await withStamp();
    act(() => choice(t.seam.centered).click());
    type(top()!, '-1');
    expect(problems()).toEqual([t.seam.problems.top]);
    expect(top()!.getAttribute('aria-invalid')).toBe('true');
    expect(confirm().disabled).toBe(true);
    type(top()!, '0');
    expect(problems()).toEqual([]);
  });
});

describe('骑缝章对话框：预览和每条的宽度', () => {
  it('预览下面说共几页、每条多宽', () => {
    const { summary } = setup();
    expect(summary().textContent).toBe(format(t.seam.summary, { n: 5, w: '8.0' }));
    expect(summary().className).toBe('mg-seam-summary');
  });

  it('每条不到 1.5 mm：变成提醒，照样能盖', async () => {
    const { summary, confirm } = await withStamp({ pages: 30 });
    expect(summary().textContent).toBe(format(t.seam.narrow, { w: '1.3' }));
    expect(summary().classList.contains('mg-seam-warn')).toBe(true);
    expect(confirm().disabled).toBe(false);
  });

  it('每条不到 0.5 mm：写成错误，不能盖', async () => {
    const { summary, confirm } = await withStamp({ pages: 100 });
    expect(summary().textContent).toBe(t.seam.problems.tooNarrow);
    expect(summary().classList.contains('mg-seam-bad')).toBe(true);
    expect(confirm().disabled).toBe(true);
  });

  it('页码不对时预览下面是空的', () => {
    const { summary, range, choice } = setup();
    act(() => choice(t.seam.rangeCustom).click());
    type(range(), '1');
    expect(summary().textContent).toBe('');
  });

  it('没选印章：预览里第一条是灰色的占位；选了印章换成印章上对应的那一条', async () => {
    const { view, stamps, choice } = setup({
      entries: [entry('s1', '公章')],
      sources: { s1: source('公章.png', SEAL_200_100) },
    });
    await settle();
    const page = () => view.querySelector<HTMLElement>('.mg-seam-page')!;
    const strip = () => view.querySelector<HTMLElement>('.mg-seam-strip')!;
    expect(strip().querySelector('img')).toBeNull();
    // 页面 600×800 缩到放得进框里
    const pageWidth = parseFloat(page().style.width);
    expect(pageWidth / parseFloat(page().style.height)).toBeCloseTo(600 / 800, 3);

    await pickStamp(stamps);
    const image = strip().querySelector('img')!;
    expect(image.getAttribute('src')).toBe(`data:image/png;base64,${SEAL_200_100}`);
    // 盖在右边：这一条贴着页面的右边，第 1 页是印章最左边的一条
    expect(strip().dataset.edge).toBe('right');
    expect(parseFloat(strip().style.left) + parseFloat(strip().style.width)).toBeCloseTo(
      pageWidth,
      2,
    );
    expect(parseFloat(image.style.marginLeft) || 0).toBe(0);

    // 盖在左边：贴着页面的左边，第 1 页是印章最右边的一条，图片往左挪出去
    act(() => choice(t.seam.edgeLeft).click());
    expect(strip().dataset.edge).toBe('left');
    expect(parseFloat(strip().style.left)).toBe(0);
    expect(parseFloat(strip().querySelector('img')!.style.marginLeft)).toBeLessThan(0);
  });

  it('不上下居中：预览里的一条放在距页面顶部那么远的地方', async () => {
    const { view, choice, top } = await withStamp();
    const strip = () => view.querySelector<HTMLElement>('.mg-seam-strip')!;
    const page = view.querySelector<HTMLElement>('.mg-seam-page')!;
    const scale = parseFloat(page.style.width) / 600;
    // 居中：印章高 40 × 100 / 200 = 20 mm
    const stampHeight = mmToPt(20);
    expect(parseFloat(strip().style.top)).toBeCloseTo(((800 - stampHeight) / 2) * scale, 2);
    act(() => choice(t.seam.centered).click());
    type(top()!, '30');
    expect(parseFloat(strip().style.top)).toBeCloseTo(mmToPt(30) * scale, 2);
  });

  it('图片的像素列比页数还少：切不成这么多条，写原因，不能盖', async () => {
    const { stamps, problems, summary, confirm } = setup({
      entries: [entry('s1', '小图')],
      sources: { s1: source('小图.png', pngBase64(4, 4)) },
    });
    await settle();
    await pickStamp(stamps);
    expect(problems()).toEqual([]);
    expect(summary().textContent).toBe(format(t.seam.problems.imageTooSmall, { n: 5 }));
    expect(summary().classList.contains('mg-seam-bad')).toBe(true);
    expect(confirm().disabled).toBe(true);
  });

  it('印章比页面还高：写原因，不能盖，调小宽度就好', async () => {
    const { stamps, width, problems, confirm } = setup({
      entries: [entry('s1', '长图')],
      sources: { s1: source('长图.png', pngBase64(100, 1000)) },
    });
    await settle();
    await pickStamp(stamps);
    // 页面 600×800 pt 高 282.2 mm，印章 40 mm 宽、400 mm 高
    expect(problems()).toEqual([format(t.seam.problems.tooTall, { h: '400.0', n: 1, p: '282.2' })]);
    expect(confirm().disabled).toBe(true);
    type(width(), '20');
    expect(problems()).toEqual([]);
    expect(confirm().disabled).toBe(false);
  });

  it('读不出图片的尺寸（文件头不认得）：不拦着，预览按正方形画，交给引擎查', async () => {
    const { view, stamps, problems, confirm, requests } = setup({
      entries: [entry('s1', '怪图')],
      sources: { s1: source('怪图.png', 'QUJD') },
    });
    await settle();
    await pickStamp(stamps);
    expect(problems()).toEqual([]);
    expect(view.querySelector('.mg-seam-strip img')).not.toBeNull();
    expect(confirm().disabled).toBe(false);
    act(() => confirm().click());
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request.data).toBe('QUJD');
  });
});

describe('骑缝章对话框：盖', () => {
  it('确定：把页序号、印章、边、宽度（pt）交给修改入口；盖的时候按钮和输入都不能动，Esc 也关不了', async () => {
    const { view, dialog, button, confirm, requests, closed, stamps, range } = await withStamp();
    act(() => confirm().click());
    expect(requests).toHaveLength(1);
    expect(requests[0]!.request).toEqual({
      pages: [0, 1, 2, 3, 4],
      name: '公章.png',
      data: SEAL_200_100,
      edge: 'right',
      width: mmToPt(40),
      top: null,
    });
    // 盖的时候
    expect(confirm().textContent).toBe(t.seam.stamping);
    expect(confirm().disabled).toBe(true);
    expect(button(t.seam.cancel).disabled).toBe(true);
    expect(stamps().every((b) => b.disabled)).toBe(true);
    expect(button(t.seam.chooseFile).disabled).toBe(true);
    expect(range().disabled).toBe(true);
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(closed()).toBe(0);
    // 连按 Esc 时浏览器会不理 cancel 上的拦截：Esc 在 keydown 上就拦住，别的键不拦。
    // 盖的时候按钮都禁用了，焦点可能已经不在对话框里：按键落在 body 上也要拦住
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    const letter = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(escape);
      document.body.dispatchEvent(letter);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(letter.defaultPrevented).toBe(false);
    // 万一还是被关了：马上再打开
    const shown = vi.spyOn(dialog, 'showModal').mockImplementation(() => undefined);
    dialog.removeAttribute('open');
    act(() => {
      dialog.dispatchEvent(new Event('close'));
    });
    expect(shown).toHaveBeenCalledTimes(1);
    shown.mockRestore();
    dialog.setAttribute('open', '');
    expect(closed()).toBe(0);
    // 一次只盖一回：这时再提交（输入框里按回车）也不会发第二次
    act(() => {
      view
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(requests).toHaveLength(1);
  });

  it('盖成了：状态栏说盖了几页，对话框关掉；画布已经在第一个盖的页，不翻页', async () => {
    const scrollToPage = vi.fn();
    canvasRegistry.set('seam-doc', { scrollToPage } as unknown as CanvasController);
    const { confirm, requests, closed } = await withStamp();
    act(() => confirm().click());
    act(() => requests[0]!.feedback.done?.({ pages: 5 }));
    expect(editorStore.getState().statusMessage?.text).toBe(format(t.seam.done, { n: 5 }));
    expect(closed()).toBe(1);
    expect(scrollToPage).not.toHaveBeenCalled();
    expect(editorStore.getState().documents['seam-doc']!.currentPage).toBe(0);
    // 盖好了记进组件面板的“最近使用”
    expect(editorStore.getState().recentComponents[0]).toBe('seamseal');
  });

  it('盖成了而当前页不是第一个盖的页：翻到那一页，画布也滚过去', async () => {
    const scrollToPage = vi.fn();
    canvasRegistry.set('seam-doc', { scrollToPage } as unknown as CanvasController);
    const { range, confirm, requests, closed } = await withStamp({ currentPage: 4 });
    type(range(), '2-4');
    act(() => confirm().click());
    expect(requests[0]!.request.pages).toEqual([1, 2, 3]);
    act(() => requests[0]!.feedback.done?.({ pages: 3 }));
    expect(editorStore.getState().documents['seam-doc']!.currentPage).toBe(1);
    expect(scrollToPage).toHaveBeenCalledWith(1);
    expect(editorStore.getState().statusMessage?.text).toBe(format(t.seam.done, { n: 3 }));
    expect(closed()).toBe(1);
  });

  it('引擎不收：对话框留着，底部写引擎说的原因，按钮恢复；改了东西，原因就收起来，可以再试', async () => {
    const { confirm, button, requests, closed, failure, width } = await withStamp();
    act(() => confirm().click());
    act(() => requests[0]!.feedback.failed('印章图片太小，切不成 5 条'));
    expect(editorStore.getState().recentComponents).toEqual([]);
    expect(failure()?.textContent).toBe('印章图片太小，切不成 5 条');
    expect(failure()?.getAttribute('role')).toBe('alert');
    expect(closed()).toBe(0);
    expect(confirm().textContent).toBe(t.seam.confirm);
    expect(confirm().disabled).toBe(false);
    expect(button(t.seam.cancel).disabled).toBe(false);
    expect(editorStore.getState().statusMessage).toBeNull();

    type(width(), '50');
    expect(failure()).toBeNull();
    act(() => confirm().click());
    expect(requests).toHaveLength(2);
    expect(requests[1]!.request.width).toBe(mmToPt(50));
  });

  it('取消按钮和 Esc 都关掉对话框，什么也不盖', async () => {
    const { button, dialog, closed, requests } = await withStamp();
    act(() => button(t.seam.cancel).click());
    expect(closed()).toBe(1);
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(closed()).toBe(2);
    expect(requests).toEqual([]);
  });

  it('文档在对话框开着时关掉了：对话框跟着关', () => {
    const { closed } = setup();
    expect(closed()).toBe(0);
    act(() => editorStore.getState().closeDocument('seam-doc'));
    expect(closed()).toBe(1);
  });

  it('修改入口不会盖骑缝章（模拟文档）：选好了印章也不能点“确定”', async () => {
    const { confirm } = await withStamp({ noPlaceSeamSeal: true });
    expect(confirm().disabled).toBe(true);
  });
});
