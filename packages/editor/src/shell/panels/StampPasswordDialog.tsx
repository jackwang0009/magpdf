import { ERROR_CODE } from '@magpdf/protocol';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { describeError, isRpcError } from '../../engine/transport';
import { format, t } from '../../i18n';
import type { StampPasswordChange } from '../editorHost';
import { useModalDialog } from '../useModalDialog';

/** 密码框的三种用法：解锁（置入、当骑缝章用）、设置、更改（也能去掉）。 */
export type StampPasswordMode = 'unlock' | 'set' | 'change';

/** 密码的长短按字符算（和主进程一致），前后空格也算，不裁。 */
const MIN_LENGTH = 6;
const MAX_LENGTH = 64;

type Field = 'current' | 'next' | 'repeat';

interface Problem {
  readonly text: string;
  /** 标红哪一格；和哪一格无关时（库里写不进去之类）没有 */
  readonly field?: Field;
  /** 现在的密码不对：下面再说一句忘了密码怎么办 */
  readonly wrong?: boolean;
}

/** 新密码合不合规矩；合的返回 null。 */
function newPasswordProblem(next: string, repeat: string): Problem | null {
  const length = [...next].length;
  if (length < MIN_LENGTH || length > MAX_LENGTH) {
    const text = format(t.stampPassword.length, { min: MIN_LENGTH, max: MAX_LENGTH });
    return { text, field: 'next' };
  }
  if (/\p{Cc}/u.test(next)) return { text: t.stampPassword.control, field: 'next' };
  if (next !== repeat) return { text: t.stampPassword.mismatch, field: 'repeat' };
  return null;
}

/**
 * 印章库的密码框（《交互设计》4.2），盖在印章库、骑缝章对话框上面。解锁要一个密码；设置要新密码输两遍；更改还要
 * 现在的密码，另外可以去掉密码。回车等于确定，Esc 取消；正在算（派生密钥要零点几秒）时按钮不能再按、对话框关不掉。
 * {@link onSubmit} 做完了自己关掉。密码只在这个组件的状态里，关了就没了：不进 store、本地存储、日志和状态栏。
 */
export function StampPasswordDialog({
  mode,
  name,
  onSubmit,
  onClose,
}: {
  readonly mode: StampPasswordMode;
  /** 是哪一枚，写在标题里 */
  readonly name: string;
  /**
   * 拿输入的密码去做事：解锁只给 `current`，设置只给 `next`，更改两个都给，去掉密码只给 `current`。现在的密码不对时
   * 以 `E_SEAL_PASSWORD` 拒绝；不管什么原因拒绝，框都留着把原因写出来。
   */
  readonly onSubmit: (change: StampPasswordChange) => Promise<void>;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const inputs = useRef<Partial<Record<Field, HTMLInputElement>>>({});
  const ids = useId();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  /** 正在算。状态要到下一次渲染才更新，连点两下时靠它挡住第二下 */
  const running = useRef(false);
  /** 没做成之后焦点给哪一格（全选，好重输）：等按钮、输入框恢复了再给 */
  const retry = useRef<Field | null>(null);
  const firstField: Field = mode === 'set' ? 'next' : 'current';

  useModalDialog(dialog, busy);
  // 打开时焦点在第一格
  useEffect(() => {
    inputs.current[firstField]?.focus();
  }, [firstField]);
  useEffect(() => {
    const field = retry.current;
    if (busy || !field) return;
    retry.current = null;
    inputs.current[field]?.focus();
    inputs.current[field]?.select();
  }, [busy]);

  /** 不用发出去就知道不行：写原因，焦点给那一格。 */
  function refuse(found: Problem) {
    setProblem(found);
    if (found.field) {
      inputs.current[found.field]?.focus();
      inputs.current[found.field]?.select();
    }
  }

  async function run(change: StampPasswordChange) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setProblem(null);
    try {
      await onSubmit(change);
      onClose();
    } catch (error) {
      const wrong =
        mode !== 'set' && isRpcError(error) && error.code === ERROR_CODE.E_SEAL_PASSWORD;
      setProblem(
        wrong
          ? { text: t.stampPassword.wrong, field: 'current', wrong: true }
          : { text: describeError(error) },
      );
      retry.current = wrong ? 'current' : firstField;
      running.current = false;
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (running.current) return;
    if (mode !== 'set' && current === '') {
      const text = mode === 'unlock' ? t.stampPassword.needPassword : t.stampPassword.needCurrent;
      refuse({ text, field: 'current' });
      return;
    }
    if (mode === 'unlock') {
      void run({ current });
      return;
    }
    const found = newPasswordProblem(next, repeat);
    if (found) refuse(found);
    else void run(mode === 'set' ? { next } : { current, next });
  }

  function removePassword() {
    if (running.current) return;
    if (current === '') refuse({ text: t.stampPassword.needCurrent, field: 'current' });
    else void run({ current });
  }

  const field = (
    key: Field,
    label: string,
    value: string,
    change: (value: string) => void,
    autoComplete: 'off' | 'new-password',
  ) => (
    <div className="mg-stamp-password-field">
      <label htmlFor={`${ids}-${key}`}>{label}</label>
      <input
        id={`${ids}-${key}`}
        ref={(node) => {
          if (node) inputs.current[key] = node;
        }}
        type="password"
        autoComplete={autoComplete}
        value={value}
        readOnly={busy}
        aria-invalid={problem?.field === key}
        aria-describedby={problem?.field === key ? `${ids}-problem` : undefined}
        onChange={(event) => {
          change(event.currentTarget.value);
          setProblem(null);
        }}
      />
    </div>
  );

  const title = format(
    mode === 'unlock'
      ? t.stampPassword.unlockTitle
      : mode === 'set'
        ? t.stampPassword.setTitle
        : t.stampPassword.changeTitle,
    { name },
  );

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-stamp-password"
      aria-label={title}
      aria-busy={busy}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        // 组件树上开在印章库、骑缝章对话框里面：不拦的话这个 cancel 也递给外层，一个 Esc 两层都关了
        event.stopPropagation();
        if (!busy) onClose();
      }}
    >
      <header className="mg-dialog-title">
        <span className="mg-stamp-password-title" title={title}>
          {title}
        </span>
      </header>
      {/* 不用浏览器自带的校验气泡：填得不对时用下面的中文提示 */}
      <form noValidate onSubmit={submit}>
        <div className="mg-stamp-password-body">
          {mode !== 'set'
            ? field(
                'current',
                mode === 'unlock' ? t.stampPassword.password : t.stampPassword.current,
                current,
                setCurrent,
                'off',
              )
            : null}
          {mode !== 'unlock' ? (
            <>
              {field('next', t.stampPassword.next, next, setNext, 'new-password')}
              {field('repeat', t.stampPassword.repeat, repeat, setRepeat, 'new-password')}
            </>
          ) : null}
          {problem ? (
            <p id={`${ids}-problem`} className="mg-stamp-password-problem" role="alert">
              {problem.text}
            </p>
          ) : null}
          {problem?.wrong ? (
            <p className="mg-stamp-password-note">{t.stampPassword.forgotten}</p>
          ) : null}
          {mode === 'set' ? <p className="mg-stamp-password-note">{t.stampPassword.note}</p> : null}
        </div>
        <footer className="mg-dialog-actions mg-stamp-password-actions">
          {mode === 'change' ? (
            <button
              type="button"
              className="mg-stamp-password-remove"
              disabled={busy}
              onClick={removePassword}
            >
              {t.stampPassword.remove}
            </button>
          ) : null}
          <button type="button" disabled={busy} onClick={onClose}>
            {t.stampPassword.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={busy}>
            {busy ? t.stampPassword.working : t.stampPassword.confirm}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
