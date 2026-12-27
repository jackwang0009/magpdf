import { ERROR_CODE } from '@magpdf/protocol';
import type { PermissionNeed } from '@magpdf/protocol';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { describeError, isRpcError } from '../engine/transport';
import { format, t } from '../i18n';
import { useModalDialog } from './useModalDialog';

/** 框上的话：打开密码一套，权限密码按缺的是哪种权限换一套。 */
function words(name: string, need: PermissionNeed | undefined) {
  if (need === undefined) {
    const open = t.documentPassword;
    return {
      title: open.title,
      message: format(open.message, { name }),
      password: open.password,
      submit: open.open,
      busy: open.opening,
      wrong: open.wrong,
    };
  }
  const unlock = t.permission;
  return {
    title: unlock.title,
    message: format(unlock.messages[need], { name }),
    password: unlock.password,
    submit: unlock.submit,
    busy: unlock.checking,
    wrong: unlock.wrong,
  };
}

/**
 * 打开有密码的文档时的“输入密码”框（《交互设计》6.9“密码”），样子和印章库的密码框一样。回车等于“打开”，Esc 取消；
 * 正在打开时按钮不能再按、框关不掉。密码不对时框不关，标红、选中原来输的，不限次数。给了 `need` 时是要权限密码
 * （6.9“权限”）：同一个框，换一套话。
 *
 * 密码只在输入框里：不进组件状态、store、本地存储、日志和状态栏；打开了、取消了就把输入框清掉。
 */
export function DocumentPasswordDialog({
  name,
  need,
  onSubmit,
  onCancel,
}: {
  /** 是哪一份 */
  readonly name: string;
  /** 要权限密码：缺的是哪一种权限；打开密码不给 */
  readonly need?: PermissionNeed | undefined;
  /** 用这个密码打开（解开限制）；成了框由外面收起。密码不对时以 `E_PASSWORD_WRONG` 拒绝，别的原因拒绝时框里写出来 */
  readonly onSubmit: (password: string) => Promise<void>;
  readonly onCancel: () => void;
}) {
  const text = words(name, need);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const ids = useId();
  /** 写在框里的话；`wrong` 为真时标红密码框 */
  const [problem, setProblem] = useState<{
    readonly text: string;
    readonly wrong: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  /** 正在打开。状态要到下一次渲染才更新，连按两下回车时靠它挡住第二下 */
  const running = useRef(false);
  /** 没打开之后焦点回到密码框、全选（好重输）：等框恢复了再给 */
  const retry = useRef(false);

  useModalDialog(dialog, busy);
  useEffect(() => {
    input.current?.focus();
  }, []);
  useEffect(() => {
    if (busy || !retry.current) return;
    retry.current = false;
    input.current?.focus();
    input.current?.select();
  }, [busy]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const field = input.current;
    if (running.current || !field) return;
    if (field.value === '') {
      setProblem({ text: t.documentPassword.needPassword, wrong: true });
      field.focus();
      return;
    }
    running.current = true;
    setBusy(true);
    setProblem(null);
    try {
      await onSubmit(field.value);
      field.value = '';
    } catch (error) {
      const wrong = isRpcError(error) && error.code === ERROR_CODE.E_PASSWORD_WRONG;
      setProblem({ text: wrong ? text.wrong : describeError(error), wrong });
      retry.current = true;
      running.current = false;
      setBusy(false);
    }
  }

  function cancel() {
    if (running.current) return;
    if (input.current) input.current.value = '';
    onCancel();
  }

  return (
    <dialog
      ref={dialog}
      className={`mg-dialog mg-document-password${need ? ' mg-permission-password' : ''}`}
      aria-label={text.title}
      aria-describedby={`${ids}-message`}
      aria-busy={busy}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}
    >
      <header className="mg-dialog-title">{text.title}</header>
      <form noValidate onSubmit={(event) => void submit(event)}>
        <div className="mg-document-password-body">
          <p id={`${ids}-message`} className="mg-document-password-message">
            {text.message}
          </p>
          <div className="mg-document-password-field">
            <label htmlFor={`${ids}-password`}>{text.password}</label>
            <input
              id={`${ids}-password`}
              ref={input}
              type="password"
              autoComplete="off"
              readOnly={busy}
              aria-invalid={problem?.wrong === true}
              aria-describedby={problem ? `${ids}-problem` : undefined}
              onChange={() => setProblem(null)}
            />
          </div>
          {problem ? (
            <p id={`${ids}-problem`} className="mg-document-password-problem" role="alert">
              {problem.text}
            </p>
          ) : null}
        </div>
        <footer className="mg-dialog-actions mg-document-password-actions">
          <button type="button" disabled={busy} onClick={cancel}>
            {t.documentPassword.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={busy}>
            {busy ? text.busy : text.submit}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
