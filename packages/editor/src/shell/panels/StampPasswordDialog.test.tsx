// @vitest-environment jsdom
import { ERROR_CODE } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { format, t } from '../../i18n';
import type { StampPasswordChange } from '../editorHost';
import { StampPasswordDialog } from './StampPasswordDialog';
import type { StampPasswordMode } from './StampPasswordDialog';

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

const WRONG = { code: ERROR_CODE.E_SEAL_PASSWORD, message: '密码不对' };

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

function setup(
  mode: StampPasswordMode,
  onSubmit: (change: StampPasswordChange) => Promise<void> = () => Promise.resolve(),
) {
  const submit = vi.fn(onSubmit);
  const closed = vi.fn();
  // 外面套一层开着的对话框，和在印章库里一样：看密码框的 Esc、按键有没有传出去
  const outer = { cancel: vi.fn(), keys: vi.fn() };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <dialog open onCancel={outer.cancel} onKeyDown={outer.keys}>
        <StampPasswordDialog mode={mode} name="公章.png" onSubmit={submit} onClose={closed} />
      </dialog>,
    ),
  );
  const view = container;
  const dialog = view.querySelector<HTMLDialogElement>('.mg-stamp-password')!;
  const inputs = () => [...dialog.querySelectorAll('input')];
  const input = (label: string) => {
    const found = [...dialog.querySelectorAll('label')].find((l) => l.textContent === label);
    if (!found) throw new Error(`没有输入框 ${label}`);
    return document.getElementById(found.htmlFor) as HTMLInputElement;
  };
  const button = (text: string) => {
    const found = [...dialog.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  /** 底部的“确定”：正在算的时候字变了，所以不按字找 */
  const confirm = () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const form = () => dialog.querySelector('form')!;
  const alert = () => dialog.querySelector('[role="alert"]')?.textContent ?? null;
  const notes = () => [...dialog.querySelectorAll('.mg-stamp-password-note')];
  return {
    view,
    dialog,
    inputs,
    input,
    button,
    confirm,
    form,
    alert,
    notes,
    submit,
    closed,
    outer,
  };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 点一下，等应答和随后的更新过去。 */
async function click(target: HTMLElement) {
  await act(async () => {
    target.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 像在输入框里按回车那样提交表单。 */
async function pressEnter(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('印章库密码框：解锁', () => {
  it('标题带印章的名字；一个密码框，焦点在里面；“取消”和“确定”', () => {
    const { dialog, inputs, button, confirm } = setup('unlock');
    expect(dialog.getAttribute('aria-label')).toBe('输入「公章.png」的密码');
    expect(dialog.querySelector('.mg-dialog-title')?.textContent).toBe('输入「公章.png」的密码');
    expect(dialog.open).toBe(true);
    expect(inputs()).toHaveLength(1);
    expect(document.activeElement).toBe(inputs()[0]);
    expect(button(t.stampPassword.cancel).type).toBe('button');
    expect(confirm().textContent).toBe(t.stampPassword.confirm);
    expect(dialog.querySelectorAll('.mg-dialog-actions button')).toHaveLength(2);
    expect(dialog.querySelector('.mg-stamp-password-note')).toBeNull();
  });

  it('密码框是 password 类型，不让浏览器记', () => {
    const { inputs } = setup('unlock');
    expect(inputs()[0]!.type).toBe('password');
    expect(inputs()[0]!.autocomplete).toBe('off');
    expect(inputs()[0]!.name).toBe('');
  });

  it('输入后按回车：把密码交出去（前后空格照算），做完了自己关掉', async () => {
    const { inputs, form, submit, closed } = setup('unlock');
    type(inputs()[0]!, '  秘密的 密码  ');
    await pressEnter(form());
    expect(submit.mock.calls).toEqual([[{ current: '  秘密的 密码  ' }]]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('点“确定”也行', async () => {
    const { inputs, confirm, submit } = setup('unlock');
    type(inputs()[0]!, 'secret-1');
    await click(confirm());
    expect(submit).toHaveBeenCalledWith({ current: 'secret-1' });
  });

  it('空着点“确定”：提示请输入密码，不交出去', async () => {
    const { inputs, confirm, alert, submit } = setup('unlock');
    await click(confirm());
    expect(alert()).toBe(t.stampPassword.needPassword);
    expect(inputs()[0]!.getAttribute('aria-invalid')).toBe('true');
    expect(submit).not.toHaveBeenCalled();
  });

  it('密码不对：那一格标红、写“密码不对”、字全选中好重输，框不关；改一下字，红框和提示就收起来', async () => {
    const { inputs, confirm, button, alert, notes, submit, closed } = setup('unlock', () =>
      Promise.reject(WRONG),
    );
    type(inputs()[0]!, 'wrong-one');
    button(t.stampPassword.cancel).focus();
    await click(confirm());
    const input = inputs()[0]!;
    expect(submit).toHaveBeenCalledTimes(1);
    expect(closed).not.toHaveBeenCalled();
    expect(alert()).toBe(t.stampPassword.wrong);
    expect(alert()).toBe('密码不对');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(
      input.closest('form')!.querySelector('[role="alert"]')!.id,
    );
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'wrong-one'.length]);
    expect(input.value).toBe('wrong-one');
    // 顺便说一句忘了密码怎么办
    expect(notes().map((note) => note.textContent)).toEqual([t.stampPassword.forgotten]);
    // 按钮、输入框恢复了
    expect(confirm().disabled).toBe(false);
    expect(confirm().textContent).toBe(t.stampPassword.confirm);
    expect(input.readOnly).toBe(false);

    type(input, 'right-one');
    expect(alert()).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(notes()).toEqual([]);
  });

  it('别的原因没做成：写原因，不标红，框不关', async () => {
    const { inputs, confirm, alert, notes, closed } = setup('unlock', () =>
      Promise.reject({ code: ERROR_CODE.E_FILE_DAMAGED, message: '印章库条目已损坏' }),
    );
    type(inputs()[0]!, 'secret-1');
    await click(confirm());
    expect(alert()).toBe('印章库条目已损坏');
    expect(inputs()[0]!.getAttribute('aria-invalid')).toBe('false');
    expect(notes()).toEqual([]);
    expect(closed).not.toHaveBeenCalled();
  });

  it('正在算的时候：按钮不能按、密码框不能改、对话框关不掉；连按两下只交一次', async () => {
    const work = pending();
    const { dialog, inputs, confirm, button, form, submit, closed } = setup(
      'unlock',
      () => work.promise,
    );
    type(inputs()[0]!, 'secret-1');
    act(() => {
      confirm().click();
      confirm().click();
      form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(confirm().disabled).toBe(true);
    expect(confirm().textContent).toBe(t.stampPassword.working);
    expect(button(t.stampPassword.cancel).disabled).toBe(true);
    expect(inputs()[0]!.readOnly).toBe(true);
    expect(dialog.getAttribute('aria-busy')).toBe('true');
    // 取消事件不理，Esc 在 keydown 上就拦住（焦点可能不在对话框里，在窗口上拦）
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(closed).not.toHaveBeenCalled();

    await act(async () => {
      work.resolve();
    });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('取消按钮和 Esc 关掉对话框，什么也不交；Esc 和按键都不传给外层对话框', async () => {
    const { dialog, button, inputs, submit, closed, outer } = setup('unlock');
    type(inputs()[0]!, 'secret-1');
    await click(button(t.stampPassword.cancel));
    expect(closed).toHaveBeenCalledTimes(1);
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
      inputs()[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }),
      );
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(closed).toHaveBeenCalledTimes(2);
    expect(outer.cancel).not.toHaveBeenCalled();
    expect(outer.keys).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('印章库密码框：设置', () => {
  it('新密码、再输一次两格，焦点在第一格；下面说明密码管什么、忘了怎么办', () => {
    const { dialog, inputs, input, notes, confirm } = setup('set');
    expect(dialog.getAttribute('aria-label')).toBe('给「公章.png」设置密码');
    expect(inputs()).toHaveLength(2);
    expect(input(t.stampPassword.next)).toBe(inputs()[0]);
    expect(input(t.stampPassword.repeat)).toBe(inputs()[1]);
    expect(document.activeElement).toBe(inputs()[0]);
    expect(inputs().map((i) => [i.type, i.autocomplete])).toEqual([
      ['password', 'new-password'],
      ['password', 'new-password'],
    ]);
    expect(notes().map((note) => note.textContent)).toEqual([
      '密码只保护印章库里的这一枚，盖进文档以后就是普通图片；忘了密码找不回来，只能移除后重新导入；导入用的原图还在电脑上，自己收好。',
    ]);
    expect(confirm().textContent).toBe(t.stampPassword.confirm);
    expect(dialog.querySelector('.mg-stamp-password-remove')).toBeNull();
  });

  it('两次一样、6 到 64 个字符：只交新密码', async () => {
    const { input, confirm, submit, closed } = setup('set');
    type(input(t.stampPassword.next), 'abc 123');
    type(input(t.stampPassword.repeat), 'abc 123');
    await click(confirm());
    expect(submit.mock.calls).toEqual([[{ next: 'abc 123' }]]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('长度按字符算：5 个、65 个不交出去，写原因、标红第一格', async () => {
    const { input, confirm, alert, submit } = setup('set');
    const length = format(t.stampPassword.length, { min: 6, max: 64 });
    expect(length).toBe('密码要 6 到 64 个字符');
    // 表情符号一个算两个 UTF-16 单元，按字符算还是一个
    for (const bad of ['', '12345', '密码'.repeat(33), '😀'.repeat(5)]) {
      type(input(t.stampPassword.next), bad);
      type(input(t.stampPassword.repeat), bad);
      await click(confirm());
      expect(alert(), bad).toBe(length);
      expect(input(t.stampPassword.next).getAttribute('aria-invalid')).toBe('true');
      expect(input(t.stampPassword.repeat).getAttribute('aria-invalid')).toBe('false');
      expect(document.activeElement).toBe(input(t.stampPassword.next));
    }
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(['123456', '甲'.repeat(64), '😀'.repeat(6)])('6 到 64 个字符都收：%s', async (good) => {
    const { input, confirm, submit, closed } = setup('set');
    type(input(t.stampPassword.next), good);
    type(input(t.stampPassword.repeat), good);
    await click(confirm());
    expect(submit.mock.calls).toEqual([[{ next: good }]]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('有控制字符不交出去', async () => {
    const { input, confirm, alert, submit } = setup('set');
    type(input(t.stampPassword.next), 'abc\tdefg');
    type(input(t.stampPassword.repeat), 'abc\tdefg');
    await click(confirm());
    expect(alert()).toBe(t.stampPassword.control);
    expect(submit).not.toHaveBeenCalled();
  });

  it('两次不一样（差个空格也算）：不交出去，标红第二格；改了就收起来', async () => {
    const { input, form, alert, submit } = setup('set');
    type(input(t.stampPassword.next), 'abcdef');
    type(input(t.stampPassword.repeat), 'abcdef ');
    await pressEnter(form());
    expect(alert()).toBe(t.stampPassword.mismatch);
    expect(input(t.stampPassword.repeat).getAttribute('aria-invalid')).toBe('true');
    expect(input(t.stampPassword.next).getAttribute('aria-invalid')).toBe('false');
    expect(submit).not.toHaveBeenCalled();
    type(input(t.stampPassword.repeat), 'abcdef');
    expect(alert()).toBeNull();
    await pressEnter(form());
    expect(submit).toHaveBeenCalledWith({ next: 'abcdef' });
  });

  it('没做成（库里写不进去）：写原因，框留着，焦点回到第一格，可以再试', async () => {
    let fail = true;
    const { input, confirm, alert, submit, closed } = setup('set', () =>
      fail
        ? Promise.reject({ code: ERROR_CODE.E_WRITE_FAILED, message: '无法读取或写入印章库' })
        : Promise.resolve(),
    );
    type(input(t.stampPassword.next), 'abcdef');
    type(input(t.stampPassword.repeat), 'abcdef');
    await click(confirm());
    expect(alert()).toBe('无法读取或写入印章库');
    expect(document.activeElement).toBe(input(t.stampPassword.next));
    expect(closed).not.toHaveBeenCalled();
    fail = false;
    await click(confirm());
    expect(submit).toHaveBeenCalledTimes(2);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('设置时说这一枚已经设了密码（另一处刚设的）：照原话写，不标红', async () => {
    const { input, confirm, alert } = setup('set', () =>
      Promise.reject({ code: ERROR_CODE.E_SEAL_PASSWORD, message: '这枚印章设了密码' }),
    );
    type(input(t.stampPassword.next), 'abcdef');
    type(input(t.stampPassword.repeat), 'abcdef');
    await click(confirm());
    expect(alert()).toBe('这枚印章设了密码');
  });
});

describe('印章库密码框：更改', () => {
  it('现在的密码、新密码、再输一次三格，另有“去掉密码”；焦点在现在的密码', () => {
    const { dialog, inputs, input, button, confirm } = setup('change');
    expect(dialog.getAttribute('aria-label')).toBe('更改「公章.png」的密码');
    expect(inputs()).toHaveLength(3);
    expect(inputs().map((i) => i.autocomplete)).toEqual(['off', 'new-password', 'new-password']);
    expect(document.activeElement).toBe(input(t.stampPassword.current));
    expect(button(t.stampPassword.remove).type).toBe('button');
    // 回车走的是“确定”：表单里只有它是提交按钮
    expect([...dialog.querySelectorAll('button')].filter((b) => b.type === 'submit')).toEqual([
      confirm(),
    ]);
  });

  it('回车：现在的密码和新密码一起交出去', async () => {
    const { input, form, submit } = setup('change');
    type(input(t.stampPassword.current), 'old-secret');
    type(input(t.stampPassword.next), 'new-secret');
    type(input(t.stampPassword.repeat), 'new-secret');
    await pressEnter(form());
    expect(submit.mock.calls).toEqual([[{ current: 'old-secret', next: 'new-secret' }]]);
  });

  it('“去掉密码”只要现在的密码，新密码填了什么都不管', async () => {
    const { input, button, submit, closed } = setup('change');
    type(input(t.stampPassword.current), 'old-secret');
    type(input(t.stampPassword.next), '1');
    await click(button(t.stampPassword.remove));
    expect(submit.mock.calls).toEqual([[{ current: 'old-secret' }]]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('现在的密码没填：“确定”和“去掉密码”都只提示，不交出去', async () => {
    const { input, button, confirm, alert, submit } = setup('change');
    type(input(t.stampPassword.next), 'new-secret');
    type(input(t.stampPassword.repeat), 'new-secret');
    await click(confirm());
    expect(alert()).toBe(t.stampPassword.needCurrent);
    type(input(t.stampPassword.next), 'new-secret2');
    await click(button(t.stampPassword.remove));
    expect(alert()).toBe(t.stampPassword.needCurrent);
    expect(input(t.stampPassword.current).getAttribute('aria-invalid')).toBe('true');
    expect(submit).not.toHaveBeenCalled();
  });

  it('现在的密码不对：标红的是那一格，另外两格不动', async () => {
    const { input, confirm, alert, closed } = setup('change', () => Promise.reject(WRONG));
    type(input(t.stampPassword.current), 'not-old');
    type(input(t.stampPassword.next), 'new-secret');
    type(input(t.stampPassword.repeat), 'new-secret');
    await click(confirm());
    expect(alert()).toBe(t.stampPassword.wrong);
    expect(input(t.stampPassword.current).getAttribute('aria-invalid')).toBe('true');
    expect(input(t.stampPassword.next).getAttribute('aria-invalid')).toBe('false');
    expect(input(t.stampPassword.repeat).getAttribute('aria-invalid')).toBe('false');
    expect(document.activeElement).toBe(input(t.stampPassword.current));
    expect(input(t.stampPassword.current).selectionEnd).toBe('not-old'.length);
    expect(input(t.stampPassword.next).value).toBe('new-secret');
    expect(closed).not.toHaveBeenCalled();
  });

  it('正在去掉密码时连点不会交两次', async () => {
    const work = pending();
    const { input, button, alert, submit } = setup('change', () => work.promise);
    type(input(t.stampPassword.current), 'old-secret');
    const remove = button(t.stampPassword.remove);
    act(() => {
      remove.click();
      remove.click();
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(remove.disabled).toBe(true);
    await act(async () => {
      work.reject(WRONG);
    });
    expect(alert()).toBe(t.stampPassword.wrong);
    expect(remove.disabled).toBe(false);
  });
});
