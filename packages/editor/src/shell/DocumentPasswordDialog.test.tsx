// @vitest-environment jsdom
import { ERROR_CODE } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { DocumentPasswordDialog } from './DocumentPasswordDialog';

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
});

const WRONG = { code: ERROR_CODE.E_PASSWORD_WRONG, message: '密码错误' };

/** 一个一直没结果、要手动给结果的 Promise。 */
function pending() {
  let resolve: () => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(onSubmit: (password: string) => Promise<void> = () => Promise.resolve()) {
  const submit = vi.fn(onSubmit);
  const cancel = vi.fn();
  const keys = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <div onKeyDown={keys}>
        <DocumentPasswordDialog name="提单.pdf" onSubmit={submit} onCancel={cancel} />
      </div>,
    ),
  );
  const dialog = container.querySelector<HTMLDialogElement>('.mg-document-password')!;
  const input = dialog.querySelector('input')!;
  const button = (text: string) => {
    const found = [...dialog.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  /** “打开”：正在打开时字变了，所以不按字找 */
  const open = () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const alert = () => dialog.querySelector('[role="alert"]')?.textContent ?? null;
  return { dialog, input, button, open, alert, submit, cancel, keys };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function settle(run: () => void) {
  await act(async () => {
    run();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 像在输入框里按回车那样提交表单。 */
function pressEnter(dialog: HTMLDialogElement) {
  return settle(() =>
    dialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
}

/** 按 Esc：浏览器发的是对话框的 `cancel` 事件。 */
function pressEscape(dialog: HTMLDialogElement) {
  const event = new Event('cancel', { cancelable: true });
  act(() => {
    dialog.dispatchEvent(event);
  });
  return event;
}

describe('打开有密码的文档：“输入密码”框', () => {
  it('标题、是哪一份、一个密码框（不让浏览器记），焦点在里面；“取消”“打开”', () => {
    const { dialog, input, button, open } = setup();
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute('aria-label')).toBe('输入密码');
    expect(dialog.querySelector('.mg-dialog-title')?.textContent).toBe('输入密码');
    expect(dialog.textContent).toContain('“提单.pdf”设了打开密码。');
    expect(dialog.querySelectorAll('input')).toHaveLength(1);
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('off');
    expect(input.name).toBe('');
    expect(document.activeElement).toBe(input);
    expect(button(t.documentPassword.cancel).type).toBe('button');
    expect(open().textContent).toBe(t.documentPassword.open);
  });

  it('按回车把密码原样交出去（前后空格照算）；打开了就把输入框清掉', async () => {
    const { dialog, input, submit, alert } = setup();
    type(input, ' 中文 密码 ');
    await pressEnter(dialog);
    expect(submit.mock.calls).toEqual([[' 中文 密码 ']]);
    expect(input.value).toBe('');
    expect(alert()).toBeNull();
  });

  it('空着点“打开”：提示请输入密码，不交出去', async () => {
    const { input, open, alert, submit } = setup();
    await settle(() => open().click());
    expect(alert()).toBe('请输入密码');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(submit).not.toHaveBeenCalled();
  });

  it('正在打开时写“正在打开…”，按钮不能按，回车、Esc、取消都不起作用', async () => {
    const answer = pending();
    const { dialog, input, button, open, submit, cancel } = setup(() => answer.promise);
    type(input, 'secret-1');
    await pressEnter(dialog);
    expect(dialog.getAttribute('aria-busy')).toBe('true');
    expect(open().textContent).toBe(t.documentPassword.opening);
    expect(open().disabled).toBe(true);
    expect(button(t.documentPassword.cancel).disabled).toBe(true);
    expect(input.readOnly).toBe(true);
    await pressEnter(dialog);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(pressEscape(dialog).defaultPrevented).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    await settle(() => answer.resolve());
  });

  it('密码不对：框不关，标红写“密码不对，请重新输入”，原来输的选中；改了字就收起提示，可以一直试', async () => {
    const { dialog, input, open, button, alert, submit, cancel } = setup(() =>
      Promise.reject(WRONG),
    );
    type(input, 'wrong-one');
    button(t.documentPassword.cancel).focus();
    await settle(() => open().click());
    expect(alert()).toBe('密码不对，请重新输入');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(dialog.querySelector('[role="alert"]')!.id);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('wrong-one');
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'wrong-one'.length]);
    expect(open().disabled).toBe(false);
    expect(input.readOnly).toBe(false);

    type(input, 'wrong-two');
    expect(alert()).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('false');
    for (let attempt = 0; attempt < 5; attempt++) await pressEnter(dialog);
    expect(submit).toHaveBeenCalledTimes(6);
    expect(alert()).toBe(t.documentPassword.wrong);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('别的原因打不开：写出原因，密码框不标红', async () => {
    const { dialog, input, alert } = setup(() =>
      Promise.reject({ code: ERROR_CODE.E_FILE_NOT_FOUND, message: '文件不存在' }),
    );
    type(input, 'secret-1');
    await pressEnter(dialog);
    expect(alert()).toBe('文件不存在');
    expect(input.getAttribute('aria-invalid')).toBe('false');
  });

  it('点“取消”、按 Esc：清掉输入框，告诉外面不开了', async () => {
    const { dialog, input, button, cancel, submit } = setup();
    type(input, 'half-typed');
    await settle(() => button(t.documentPassword.cancel).click());
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('');
    const event = pressEscape(dialog);
    expect(event.defaultPrevented).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(submit).not.toHaveBeenCalled();
  });

  it('框里的按键不传给外面（不会当成画布的快捷键）', () => {
    const { input, keys } = setup();
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
    });
    expect(keys).not.toHaveBeenCalled();
  });
});
