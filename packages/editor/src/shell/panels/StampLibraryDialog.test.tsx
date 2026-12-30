// @vitest-environment jsdom
import { ERROR_CODE } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../../document/documentEditor';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost, StampEntry, StampKind, StampLibrary } from '../editorHost';
import { StampLibraryDialog } from './StampLibraryDialog';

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
  if (state.documents['stamp-doc']) state.closeDocument('stamp-doc');
  state.setPlacing(null);
  state.setStatusMessage(null);
  localStorage.clear();
  vi.restoreAllMocks();
});

const SECRET = 'seal-密码-7788';
const WRONG = { code: ERROR_CODE.E_SEAL_PASSWORD, message: '密码不对' };

/** 假的印章库里的一条：`password` 是它设的密码。缩略图用不同的字样区分清楚的和模糊的。 */
interface Stored {
  readonly id: string;
  readonly name: string;
  readonly kind: StampKind;
  readonly password?: string;
}

const CLEAR = 'Q0xFQVI=';
const BLURRED = 'QkxVUg==';

function asEntry(stored: Stored): StampEntry {
  const locked = stored.password !== undefined;
  return {
    id: stored.id,
    name: stored.name,
    kind: stored.kind,
    thumbnail: locked ? BLURRED : CLEAR,
    protected: locked,
  };
}

/** 读出来的内容随编号变，置入的是哪一枚一看便知。 */
const pixels = (id: string) => btoa(`pixels-${id}`);

function fakeLibrary(initial: readonly Stored[]) {
  const stored = new Map(initial.map((item) => [item.id, item]));
  const find = (id: string) => {
    const found = stored.get(id);
    if (!found) throw new Error(`库里没有 ${id}`);
    return found;
  };
  return {
    list: vi.fn<StampLibrary['list']>(() => Promise.resolve([...stored.values()].map(asEntry))),
    import: vi.fn<StampLibrary['import']>(() => Promise.reject(new Error('不该导入'))),
    read: vi.fn<StampLibrary['read']>((_kind, id, password) => {
      const item = find(id);
      if (item.password !== undefined && password !== item.password) {
        return Promise.reject(WRONG);
      }
      return Promise.resolve({ name: item.name, mime: 'image/png', data: pixels(id) });
    }),
    setPassword: vi.fn<StampLibrary['setPassword']>((_kind, id, change) => {
      const item = find(id);
      if (item.password !== undefined && change.current !== item.password) {
        return Promise.reject(WRONG);
      }
      const updated: Stored = {
        id: item.id,
        name: item.name,
        kind: item.kind,
        ...(change.next === undefined ? {} : { password: change.next }),
      };
      stored.set(id, updated);
      return Promise.resolve(asEntry(updated));
    }),
    remove: vi.fn<StampLibrary['remove']>((_kind, id) => {
      stored.delete(id);
      return Promise.resolve();
    }),
  };
}

const PLAIN: Stored = { id: 's1', name: '公章.png', kind: 'seal' };
const LOCKED: Stored = { id: 's2', name: '合同章.png', kind: 'seal', password: SECRET };

/** 打开印章库对话框；默认库里一枚没设密码、一枚设了密码的印章，开着一份能置入的文档。 */
async function openLibrary(items: readonly Stored[] = [PLAIN, LOCKED]) {
  editorStore.getState().openDocument({
    id: 'stamp-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [] }],
  });
  const library = fakeLibrary(items);
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => ({ placeImage: vi.fn() }) as unknown as DocumentEditor,
    onNotice: () => () => undefined,
  };
  const closed = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <StampLibraryDialog library={library} onClose={closed} />
      </EditorHostContext.Provider>,
    ),
  );
  await settle();
  const view = container;
  const dialog = view.querySelector<HTMLDialogElement>('.mg-stamp-library')!;
  const action = (text: string) => {
    const found = [...dialog.querySelectorAll<HTMLButtonElement>('.mg-dialog-actions button')].find(
      (b) => b.textContent === text,
    );
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  const card = (name: string) => {
    const found = [...dialog.querySelectorAll<HTMLButtonElement>('.mg-stamp-library-item')].find(
      (b) => b.querySelector('.mg-stamp-library-name')?.textContent === name,
    );
    if (!found) throw new Error(`库里没有 ${name}`);
    return found;
  };
  const password = () => view.querySelector<HTMLDialogElement>('.mg-stamp-password');
  const inPassword = <T extends HTMLElement>(selector: string) =>
    password()!.querySelector<T>(selector)!;
  const field = (label: string) => {
    const found = [...password()!.querySelectorAll('label')].find((l) => l.textContent === label);
    if (!found) throw new Error(`没有输入框 ${label}`);
    return document.getElementById(found.htmlFor) as HTMLInputElement;
  };
  const confirm = () => inPassword<HTMLButtonElement>('button[type="submit"]');
  const passwordButton = (text: string) => {
    const found = [...password()!.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`密码框里没有按钮 ${text}`);
    return found;
  };
  const alert = () => password()?.querySelector('[role="alert"]')?.textContent ?? null;
  return {
    view,
    dialog,
    action,
    card,
    password,
    field,
    confirm,
    passwordButton,
    alert,
    library,
    closed,
  };
}

/** 等应答和随后的更新过去。 */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(target: HTMLElement) {
  await act(async () => {
    target.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function doubleClick(target: HTMLElement) {
  await act(async () => {
    target.click();
    target.click();
    target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 现在等着放下的图片（文件名、类别、内容）。 */
async function placing() {
  const value = editorStore.getState().placing;
  if (value === null || typeof value === 'string') return null;
  return {
    documentId: value.documentId,
    kind: value.kind,
    name: value.file.name,
    content: await value.file.text(),
  };
}

const status = () => editorStore.getState().statusMessage?.text ?? null;

describe('印章库里设了密码的条目', () => {
  it('缩略图放大铺满、角上一把锁，悬停和读屏都说“设了密码”；没设的和以前一模一样', async () => {
    const { card } = await openLibrary();
    const locked = card(LOCKED.name);
    expect(locked.title).toBe('合同章.png（设了密码）');
    expect(locked.getAttribute('aria-label')).toBe('合同章.png（设了密码）');
    const preview = locked.querySelector<HTMLElement>('.mg-stamp-library-preview')!;
    expect(preview.dataset.protected).toBe('true');
    expect(preview.querySelector('img')?.getAttribute('src')).toBe(
      `data:image/png;base64,${BLURRED}`,
    );
    expect(preview.querySelector('.mg-stamp-lock svg')).not.toBeNull();
    expect(preview.querySelector('.mg-stamp-lock')?.getAttribute('aria-hidden')).toBe('true');

    const plain = card(PLAIN.name);
    expect(plain.title).toBe(PLAIN.name);
    expect(plain.hasAttribute('aria-label')).toBe(false);
    // 结构还是原来的两块：预览格里只有一张图，没有锁、不放大
    expect([...plain.children].map((child) => child.className)).toEqual([
      'mg-stamp-library-preview',
      'mg-stamp-library-name',
    ]);
    const clear = plain.querySelector<HTMLElement>('.mg-stamp-library-preview')!;
    expect(clear.hasAttribute('data-protected')).toBe(false);
    expect([...clear.children].map((child) => child.tagName)).toEqual(['IMG']);
    expect(clear.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${CLEAR}`);
  });

  it('“密码…”要先选中一枚；没设密码的打开“设置”，设了的打开“更改”', async () => {
    const { card, action, password, field } = await openLibrary();
    expect(action(t.stampLibrary.password).disabled).toBe(true);
    act(() => card(PLAIN.name).click());
    expect(action(t.stampLibrary.password).disabled).toBe(false);
    act(() => action(t.stampLibrary.password).click());
    expect(password()?.getAttribute('aria-label')).toBe('给「公章.png」设置密码');
    act(() => password()!.dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(password()).toBeNull();
    act(() => card(LOCKED.name).click());
    act(() => action(t.stampLibrary.password).click());
    expect(password()?.getAttribute('aria-label')).toBe('更改「合同章.png」的密码');
    expect(field(t.stampPassword.current).value).toBe('');
  });

  it('设置密码：那一枚当场换成小图、带锁，状态栏说一句，焦点回到“密码…”', async () => {
    const { card, action, password, field, confirm, library, closed } = await openLibrary();
    act(() => card(PLAIN.name).click());
    const opener = action(t.stampLibrary.password);
    opener.focus();
    act(() => opener.click());
    type(field(t.stampPassword.next), SECRET);
    type(field(t.stampPassword.repeat), SECRET);
    await click(confirm());
    expect(library.setPassword.mock.calls).toEqual([['seal', 's1', { next: SECRET }]]);
    expect(password()).toBeNull();
    expect(card(PLAIN.name).title).toBe('公章.png（设了密码）');
    expect(card(PLAIN.name).querySelector('.mg-stamp-lock')).not.toBeNull();
    expect(card(PLAIN.name).getAttribute('aria-pressed')).toBe('true');
    expect(status()).toBe(format(t.stampPassword.setDone, { name: PLAIN.name }));
    expect(document.activeElement).toBe(opener);
    expect(closed).not.toHaveBeenCalled();
  });

  it('签名页上的签名一样能设密码', async () => {
    const signature: Stored = { id: 'g1', name: '张三.png', kind: 'signature' };
    const { view, card, action, field, confirm, library } = await openLibrary([signature]);
    act(() =>
      [...view.querySelectorAll<HTMLButtonElement>('.mg-stamp-library-tabs button')][1]!.click(),
    );
    act(() => card(signature.name).click());
    act(() => action(t.stampLibrary.password).click());
    type(field(t.stampPassword.next), SECRET);
    type(field(t.stampPassword.repeat), SECRET);
    await click(confirm());
    expect(library.setPassword.mock.calls).toEqual([['signature', 'g1', { next: SECRET }]]);
    expect(card(signature.name).querySelector('.mg-stamp-lock')).not.toBeNull();
  });

  it('更改密码：现在的密码不对时框不关、库里不变；对了状态栏说已更改', async () => {
    const { card, action, password, field, confirm, alert, library } = await openLibrary();
    act(() => card(LOCKED.name).click());
    act(() => action(t.stampLibrary.password).click());
    type(field(t.stampPassword.current), 'not-the-one');
    type(field(t.stampPassword.next), 'brand-new-1');
    type(field(t.stampPassword.repeat), 'brand-new-1');
    await click(confirm());
    expect(alert()).toBe(t.stampPassword.wrong);
    expect(password()).not.toBeNull();
    expect(status()).toBeNull();
    type(field(t.stampPassword.current), SECRET);
    await click(confirm());
    expect(library.setPassword).toHaveBeenLastCalledWith('seal', 's2', {
      current: SECRET,
      next: 'brand-new-1',
    });
    expect(password()).toBeNull();
    expect(card(LOCKED.name).querySelector('.mg-stamp-lock')).not.toBeNull();
    expect(status()).toBe(format(t.stampPassword.changeDone, { name: LOCKED.name }));
  });

  it('去掉密码：换回清楚的缩略图，锁没了，状态栏说一句；之后置入不用输密码', async () => {
    const { card, action, password, field, passwordButton, library, closed } = await openLibrary();
    act(() => card(LOCKED.name).click());
    act(() => action(t.stampLibrary.password).click());
    type(field(t.stampPassword.current), SECRET);
    await click(passwordButton(t.stampPassword.remove));
    expect(library.setPassword.mock.calls).toEqual([['seal', 's2', { current: SECRET }]]);
    expect(password()).toBeNull();
    const card2 = card(LOCKED.name);
    expect(card2.title).toBe(LOCKED.name);
    expect(card2.querySelector('.mg-stamp-lock')).toBeNull();
    expect(card2.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${CLEAR}`);
    expect(status()).toBe(format(t.stampPassword.removeDone, { name: LOCKED.name }));

    await click(action(t.stampLibrary.place));
    expect(password()).toBeNull();
    expect(library.read.mock.calls).toEqual([['seal', 's2']]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('移除设了密码的一枚不用密码', async () => {
    const { card, action, password, library, view } = await openLibrary();
    act(() => card(LOCKED.name).click());
    act(() => action(t.stampLibrary.remove).click());
    // 问“移除吗”的时候上面的页签和印章灰着，停上去说先回答
    const greyed = [
      ...view.querySelectorAll<HTMLButtonElement>(
        '.mg-stamp-library-tabs button, .mg-stamp-library-item',
      ),
    ];
    expect(greyed.length).toBeGreaterThan(2);
    for (const button of greyed) {
      expect(button.disabled).toBe(true);
      expect(button.title).toBe(t.stampLibrary.answerFirst);
    }
    await click(action(t.stampLibrary.confirmRemove));
    expect(library.remove.mock.calls).toEqual([['seal', 's2']]);
    expect(password()).toBeNull();
    expect(view.querySelectorAll('.mg-stamp-library-item')).toHaveLength(1);
  });
});

describe('置入设了密码的印章', () => {
  it('“置入”先弹密码框；输错不关框、写“密码不对”；输对了接着置入，印章库关掉', async () => {
    const { card, action, password, field, confirm, alert, library, closed } = await openLibrary();
    act(() => card(LOCKED.name).click());
    await click(action(t.stampLibrary.place));
    expect(password()?.getAttribute('aria-label')).toBe('输入「合同章.png」的密码');
    expect(library.read).not.toHaveBeenCalled();

    type(field(t.stampPassword.password), 'wrong-pass');
    await click(confirm());
    expect(alert()).toBe('密码不对');
    expect(field(t.stampPassword.password).getAttribute('aria-invalid')).toBe('true');
    expect(password()).not.toBeNull();
    expect(await placing()).toBeNull();
    expect(closed).not.toHaveBeenCalled();

    type(field(t.stampPassword.password), SECRET);
    await click(confirm());
    expect(library.read.mock.calls).toEqual([
      ['seal', 's2', 'wrong-pass'],
      ['seal', 's2', SECRET],
    ]);
    expect(password()).toBeNull();
    expect(await placing()).toEqual({
      documentId: 'stamp-doc',
      kind: 'seal',
      name: LOCKED.name,
      content: 'pixels-s2',
    });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('取消：回到印章库，选中不变，焦点回到“置入”，什么也没置入', async () => {
    const { card, action, password, passwordButton, library, closed } = await openLibrary();
    act(() => card(LOCKED.name).click());
    const opener = action(t.stampLibrary.place);
    opener.focus();
    await click(opener);
    await click(passwordButton(t.stampPassword.cancel));
    expect(password()).toBeNull();
    expect(card(LOCKED.name).getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(opener);
    expect(library.read).not.toHaveBeenCalled();
    expect(await placing()).toBeNull();
    expect(closed).not.toHaveBeenCalled();
  });

  it('双击设了密码的一枚也先弹框；取消后焦点回到那一枚', async () => {
    const { card, password, library } = await openLibrary();
    const locked = card(LOCKED.name);
    locked.focus();
    await doubleClick(locked);
    expect(password()).not.toBeNull();
    expect(library.read).not.toHaveBeenCalled();
    act(() => password()!.dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(password()).toBeNull();
    expect(document.activeElement).toBe(card(LOCKED.name));
  });

  it('密码框里按 Esc 只关它，印章库留着', async () => {
    const { card, action, password, dialog, closed } = await openLibrary();
    act(() => card(LOCKED.name).click());
    await click(action(t.stampLibrary.place));
    act(() => password()!.dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(password()).toBeNull();
    expect(closed).not.toHaveBeenCalled();
    expect(dialog.isConnected).toBe(true);
    act(() => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('每次置入都要重新输，不记住', async () => {
    const { card, action, password, field, confirm, library } = await openLibrary();
    act(() => card(LOCKED.name).click());
    await click(action(t.stampLibrary.place));
    type(field(t.stampPassword.password), SECRET);
    await click(confirm());
    expect(password()).toBeNull();
    // 测试里印章库没有真的被关掉，接着再置入一次
    await click(action(t.stampLibrary.place));
    expect(field(t.stampPassword.password).value).toBe('');
    expect(library.read).toHaveBeenCalledTimes(1);
  });

  it('正在读的时候：密码框的按钮不能按、Esc 关不掉；读完接着置入', async () => {
    const { card, action, password, field, confirm, passwordButton, library, closed } =
      await openLibrary();
    let finish: () => void = () => undefined;
    library.read.mockImplementationOnce(
      (_kind, id) =>
        new Promise((resolve) => {
          finish = () => resolve({ name: LOCKED.name, mime: 'image/png', data: pixels(id) });
        }),
    );
    act(() => card(LOCKED.name).click());
    await click(action(t.stampLibrary.place));
    type(field(t.stampPassword.password), SECRET);
    await click(confirm());
    await click(confirm());
    expect(library.read).toHaveBeenCalledTimes(1);
    expect(confirm().disabled).toBe(true);
    expect(passwordButton(t.stampPassword.cancel).disabled).toBe(true);
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      password()!.dispatchEvent(cancel);
    });
    expect(password()).not.toBeNull();
    expect(closed).not.toHaveBeenCalled();
    await act(async () => {
      finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(password()).toBeNull();
    expect((await placing())?.name).toBe(LOCKED.name);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('没设密码的照旧：点“置入”直接读、不带密码、不弹框', async () => {
    const { card, action, password, library, closed } = await openLibrary();
    act(() => card(PLAIN.name).click());
    await click(action(t.stampLibrary.place));
    expect(password()).toBeNull();
    expect(library.read.mock.calls).toEqual([['seal', 's1']]);
    expect((await placing())?.content).toBe('pixels-s1');
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('密码不进 store、本地存储和控制台，框关了页面上也没有', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name),
    );
    const { card, action, field, confirm, view } = await openLibrary();
    const set = 'typed-secret-4321';
    act(() => card(PLAIN.name).click());
    act(() => action(t.stampLibrary.password).click());
    type(field(t.stampPassword.next), set);
    type(field(t.stampPassword.repeat), set);
    await click(confirm());
    await click(action(t.stampLibrary.place));
    type(field(t.stampPassword.password), set);
    await click(confirm());
    expect((await placing())?.name).toBe(PLAIN.name);

    const stored = JSON.stringify(editorStore.getState(), (_key, value: unknown) =>
      value instanceof Map || value instanceof Set ? [...value] : value,
    );
    expect(stored).toContain('已给「公章.png」设置密码');
    expect(stored).not.toContain(set);
    expect(JSON.stringify({ ...localStorage })).not.toContain(set);
    expect(view.innerHTML).not.toContain(set);
    expect(view.querySelector('input[type="password"]')).toBeNull();
    expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain(set);
  });
});
