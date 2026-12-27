import { Icon } from '@magpdf/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent, RefObject } from 'react';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import { SHORTCUT_LIMITS } from '../settings';
import type { SettingsHost, ShortcutSettings } from '../settings';
import { COMMAND_GROUPS, commandGroupLabel, commandList, commandName } from '../tools/commandList';
import type { CommandEntry } from '../tools/commandList';
import { comboFromEvent, defaultShortcutMap } from '../tools/shortcuts';
import type { CommandId } from '../tools/shortcuts';
import {
  FIXED_COMMANDS,
  addCombo,
  comboLabel,
  comboProblem,
  conflictingCommand,
  isChanged,
  matchesQuery,
  readImportedShortcuts,
  removeCombo,
  resetAll,
  restoreConflict,
  restoreDefault,
  userShortcutMap,
} from '../tools/userShortcuts';
import type { ComboProblem } from '../tools/userShortcuts';

/** 一行上正在做的事：等着按键，或者问要不要把键从另一条命令“换过来”（`combo` 没有时是恢复默认要换过来）。 */
type Pending =
  | { readonly kind: 'record'; readonly command: CommandId; readonly problem?: string }
  | {
      readonly kind: 'conflict';
      readonly command: CommandId;
      readonly message: string;
      readonly combo?: string;
    };

/** 导出成文件、从文件读进来（主进程弹对话框问存哪、读哪个） */
export type ShortcutFiles = Required<Pick<SettingsHost, 'exportShortcuts' | 'importShortcuts'>>;

/** 单独按下时不算一次快捷键的键 */
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'AltGraph', 'Meta']);

/**
 * 偏好设置的“快捷键”页（《交互设计》6.8、约定第 3 节）：按菜单分组列命令和现在的键，能添加、去掉、恢复默认，能按名字或
 * 按键搜，能导出成文件、从文件导入。改的只是对话框里的一份，点“确定”才存、才生效；导出的也是对话框里现在的样子。键
 * 怎么算、能不能用都在 `tools/userShortcuts`，这里只管画。
 */
export function ShortcutEditor({
  value,
  onChange,
  disabled,
  cancelRef,
  files,
}: {
  readonly value: ShortcutSettings;
  readonly onChange: (value: ShortcutSettings) => void;
  readonly disabled: boolean;
  /** 正在等按键、问要不要换过来时放进“取消它”：对话框收到 Esc 只做这个，不关 */
  readonly cancelRef: RefObject<(() => void) | null>;
  /** 导入、导出；没有主进程时不给，两个按钮不出现 */
  readonly files?: ShortcutFiles | undefined;
}) {
  const [query, setQuery] = useState('');
  const [pending, setPendingState] = useState<Pending | null>(null);
  // 和 `pending` 同步更新：输入框换掉时的失焦事件要看现在还在不在等按键
  const pendingRef = useRef<Pending | null>(null);
  const [note, setNote] = useState<{ command: CommandId; text: string } | null>(null);
  // 刚操作过的一行：搜索结果里不再匹配也留着，不然焦点没了
  const [touched, setTouched] = useState<CommandId | null>(null);
  /** 导入、导出的结果；之后改了快捷键就不再写 */
  const [fileNote, setFileNote] = useState<{ text: string; problem?: boolean } | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  // 做完一步以后焦点回到哪一行（重画完再找）
  const focusRow = useRef<CommandId | null>(null);
  // 按下修饰键以后按过别的键没有：只按了修饰键就松开时说一声
  const pressedOther = useRef(false);
  const map = useMemo(() => userShortcutMap(value), [value]);
  const allDefault = commandList.every(({ id }) => !isChanged(map, id));

  const setPending = (next: Pending | null) => {
    pendingRef.current = next;
    setPendingState(next);
  };

  /** 改了对话框里的快捷键：上一次导入、导出的结果不再写 */
  const change = (next: ShortcutSettings) => {
    setFileNote(null);
    onChange(next);
  };

  const runFile = async (action: () => Promise<void>, failed: string) => {
    setPending(null);
    setNote(null);
    setFileNote(null);
    setFileBusy(true);
    try {
      await action();
    } catch (error) {
      setFileNote({ text: format(failed, { reason: describeError(error) }), problem: true });
    } finally {
      setFileBusy(false);
    }
  };

  const exportFile = () =>
    runFile(async () => {
      const path = await files!.exportShortcuts(value);
      if (path !== null) setFileNote({ text: format(t.shortcuts.exported, { path }) });
    }, t.shortcuts.exportFailed);

  const importFile = () =>
    runFile(async () => {
      const read = await files!.importShortcuts();
      if (read === null) return;
      const { shortcuts, imported, rejected } = readImportedShortcuts(read.shortcuts);
      onChange(shortcuts);
      const words = rejected > 0 ? t.shortcuts.importedSome : t.shortcuts.imported;
      setFileNote({ text: format(words, { n: imported, m: rejected }) });
    }, t.shortcuts.importFailed);

  /** 结束这一行上的事，焦点回到它的“添加”（加满了就到最后一个“去掉”） */
  const finish = (command: CommandId) => {
    setPending(null);
    setTouched(command);
    focusRow.current = command;
  };

  useEffect(() => {
    const command = focusRow.current;
    if (!command) return;
    focusRow.current = null;
    const row = list.current?.querySelector(`[data-command="${command}"]`);
    const removes = row?.querySelectorAll<HTMLButtonElement>('.mg-shortcut-remove');
    const add = row?.querySelector<HTMLButtonElement>('.mg-shortcut-add:not(:disabled)');
    (add ?? removes?.[removes.length - 1])?.focus();
  });

  useEffect(() => {
    cancelRef.current = pending ? () => finish(pending.command) : null;
    return () => {
      cancelRef.current = null;
    };
  });

  const conflictMessage = (combo: string, owner: CommandId) =>
    format(t.shortcuts.conflict, { combo: comboLabel(combo), other: commandName(owner) });

  const start = (command: CommandId) => {
    setNote(null);
    setTouched(command);
    pressedOther.current = false;
    setPending({ kind: 'record', command });
  };

  const complain = (command: CommandId, problem: ComboProblem, combo: string) => {
    setPending({ kind: 'record', command, problem: problemText(problem, combo) });
  };

  const record = (command: CommandId, combo: string) => {
    if (map.combosFor(command).includes(combo)) {
      setNote({ command, text: format(t.shortcuts.already, { combo: comboLabel(combo) }) });
      finish(command);
      return;
    }
    const owner = conflictingCommand(map, command, combo);
    if (owner) {
      setPending({ kind: 'conflict', command, combo, message: conflictMessage(combo, owner) });
      return;
    }
    change(addCombo(value, command, combo));
    finish(command);
  };

  const onCaptureKeyDown = (command: CommandId) => (event: KeyboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (MODIFIER_KEYS.has(event.key)) {
      if (!event.repeat) pressedOther.current = false;
      return;
    }
    pressedOther.current = true;
    // 按住回车点开“添加”时连着来的那些不算
    if (event.repeat) return;
    if (event.key === 'Escape') {
      finish(command);
      return;
    }
    const combo = comboFromEvent(event.nativeEvent);
    if (event.metaKey) {
      complain(command, 'meta', combo);
      return;
    }
    const problem = comboProblem(command, combo);
    if (problem) complain(command, problem, combo);
    else record(command, combo);
  };

  const onCaptureKeyUp = (command: CommandId) => (event: KeyboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!MODIFIER_KEYS.has(event.key) || pressedOther.current) return;
    pressedOther.current = true;
    complain(command, event.key === 'Meta' ? 'meta' : 'modifier', event.key);
  };

  const onCaptureBlur = (command: CommandId) => (event: FocusEvent<HTMLInputElement>) => {
    // 点到空白处放弃；点到别的按钮上由那个按钮处理，窗口失焦时焦点还在框里
    if (event.relatedTarget || document.activeElement === event.currentTarget) return;
    const current = pendingRef.current;
    if (current?.kind === 'record' && current.command === command) setPending(null);
  };

  const remove = (command: CommandId, combo: string) => {
    setNote(null);
    change(removeCombo(value, command, combo));
    finish(command);
  };

  const restore = (command: CommandId) => {
    setNote(null);
    setTouched(command);
    const conflict = restoreConflict(map, command);
    if (conflict) {
      const message = conflictMessage(conflict.combo, conflict.owner);
      setPending({ kind: 'conflict', command, message });
      return;
    }
    change(restoreDefault(value, command));
    finish(command);
  };

  const replace = () => {
    if (pending?.kind !== 'conflict') return;
    const { command, combo } = pending;
    change(combo === undefined ? restoreDefault(value, command) : addCombo(value, command, combo));
    finish(command);
  };

  const row = ({ id, label }: CommandEntry) => {
    const combos = map.combosFor(id);
    const fixed = FIXED_COMMANDS.has(id);
    const full = combos.length >= SHORTCUT_LIMITS.combos;
    const current = pending?.command === id ? pending : null;
    return (
      <li key={id} className={`mg-shortcut-row${fixed ? ' mg-fixed' : ''}`} data-command={id}>
        <span className="mg-shortcut-name">{label}</span>
        <span className="mg-shortcut-keys">
          {combos.length === 0 ? (
            <span className="mg-shortcut-none">{t.shortcuts.none}</span>
          ) : (
            combos.map((combo) => (
              <span key={combo} className="mg-shortcut-key">
                <kbd>{comboLabel(combo)}</kbd>
                {fixed ? null : (
                  <button
                    type="button"
                    className="mg-shortcut-remove"
                    aria-label={format(t.shortcuts.removeName, {
                      name: label,
                      combo: comboLabel(combo),
                    })}
                    title={t.shortcuts.remove}
                    disabled={disabled}
                    onClick={() => remove(id, combo)}
                  >
                    <Icon name="close" size={10} />
                  </button>
                )}
              </span>
            ))
          )}
        </span>
        <span className="mg-shortcut-actions">
          {fixed ? (
            <span className="mg-shortcut-fixed">{t.shortcuts.fixed}</span>
          ) : current?.kind === 'record' ? (
            <input
              className="mg-shortcut-capture"
              readOnly
              value=""
              placeholder={t.shortcuts.capture}
              aria-label={format(t.shortcuts.captureName, { name: label })}
              autoFocus
              onKeyDown={onCaptureKeyDown(id)}
              onKeyUp={onCaptureKeyUp(id)}
              onBlur={onCaptureBlur(id)}
            />
          ) : (
            <>
              {isChanged(map, id) ? (
                <button
                  type="button"
                  className="mg-shortcut-restore mg-dialog-button"
                  aria-label={format(t.shortcuts.restoreName, { name: label })}
                  disabled={disabled}
                  onClick={() => restore(id)}
                >
                  {t.shortcuts.restore}
                </button>
              ) : null}
              <button
                type="button"
                className="mg-shortcut-add mg-dialog-button"
                aria-label={format(t.shortcuts.addName, { name: label })}
                title={full ? format(t.shortcuts.full, { max: SHORTCUT_LIMITS.combos }) : undefined}
                disabled={disabled || full}
                onClick={() => start(id)}
              >
                {t.shortcuts.add}
              </button>
            </>
          )}
        </span>
        {current?.kind === 'conflict' ? (
          <div className="mg-shortcut-message">
            <span role="alert">{current.message}</span>
            <button type="button" autoFocus disabled={disabled} onClick={replace}>
              {t.shortcuts.replace}
            </button>
            <button type="button" disabled={disabled} onClick={() => finish(id)}>
              {t.shortcuts.cancel}
            </button>
          </div>
        ) : current?.kind === 'record' && current.problem ? (
          <div className="mg-shortcut-message mg-shortcut-problem" role="alert">
            {current.problem}
          </div>
        ) : note?.command === id ? (
          <div className="mg-shortcut-message" role="status">
            {note.text}
          </div>
        ) : null}
      </li>
    );
  };

  const groups = COMMAND_GROUPS.map((group) => ({
    group,
    entries: commandList.filter(
      (entry) =>
        entry.group === group &&
        !entry.hidden &&
        (entry.id === touched || matchesQuery(query, entry.label, map.combosFor(entry.id))),
    ),
  })).filter(({ entries }) => entries.length > 0);

  return (
    <>
      <div className="mg-preferences-row mg-shortcut-toolbar">
        <input
          type="search"
          className="mg-shortcut-search"
          placeholder={t.shortcuts.search}
          aria-label={t.shortcuts.search}
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setPending(null);
            setNote(null);
            setTouched(null);
          }}
          // 回车不能落到对话框上（那是“确定”）
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.preventDefault();
          }}
        />
        <button
          type="button"
          disabled={disabled || allDefault}
          title={allDefault ? t.shortcuts.allDefault : undefined}
          onClick={() => {
            setPending(null);
            setNote(null);
            change(resetAll(value));
          }}
        >
          {t.shortcuts.resetAll}
        </button>
        {files ? (
          <>
            <button type="button" disabled={disabled || fileBusy} onClick={importFile}>
              {t.shortcuts.import}
            </button>
            <button type="button" disabled={disabled || fileBusy} onClick={exportFile}>
              {t.shortcuts.export}
            </button>
          </>
        ) : null}
      </div>
      {fileNote ? (
        <p
          className={`mg-preferences-hint${fileNote.problem ? ' mg-preferences-problem' : ''}`}
          role="status"
        >
          {fileNote.text}
        </p>
      ) : null}
      <div className="mg-shortcut-list" ref={list}>
        {groups.length === 0 ? <p className="mg-preferences-hint">{t.shortcuts.nothing}</p> : null}
        {groups.map(({ group, entries }) => (
          <section key={group} aria-label={commandGroupLabel(group)}>
            <h3>{commandGroupLabel(group)}</h3>
            <ul>{entries.map(row)}</ul>
          </section>
        ))}
      </div>
    </>
  );
}

/** 按了不能分出去的键时说什么；本来固定给别的命令的键写是哪一条。 */
function problemText(problem: ComboProblem, combo: string): string {
  const owner = defaultShortcutMap.commandFor(combo);
  if ((problem === 'reserved' || problem === 'clipboard') && owner) {
    return format(t.shortcuts.fixedKey, { combo: comboLabel(combo), name: commandName(owner) });
  }
  return t.shortcuts.problems[problem];
}
