import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { TEXT_SIZE_MAX, TEXT_SIZE_MIN } from '../document/components';
import { format, t } from '../i18n';
import { useEditorStore } from '../store/editorStore';
import { useShellCommands } from './shellContext';

/** 写的字号能不能收：是数，在字号范围里。 */
function parseSize(text: string): number | null {
  const size = Number(text);
  return text.trim() !== '' &&
    Number.isFinite(size) &&
    size >= TEXT_SIZE_MIN &&
    size <= TEXT_SIZE_MAX
    ? size
    : null;
}

/**
 * 文字工具选项栏上的字号框（pt）：新建文字用这个字号，这次运行期间记着。
 * 写的数在范围里就立刻生效（新建文字的编辑框正开着的话，框里的字马上跟着变），超出范围的不收：
 * 框标红，离开或回车时恢复原值。点这个框不算点到编辑框外面，编辑框不会因此提交（`data-keeps-text-edit`）；
 * 回车、Esc 之后焦点回到编辑框接着写。
 */
export function TextSizeField() {
  const size = useEditorStore((s) => s.textSize);
  const setTextSize = useEditorStore((s) => s.setTextSize);
  const commands = useShellCommands();
  /** 正在输入的文字；null 表示没在输入，显示记着的字号 */
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? String(size);
  const invalid = draft !== null && parseSize(draft) === null;

  const finish = () => {
    setDraft(null);
    commands.controller()?.focusTextEdit();
  };
  const step = (delta: number) => {
    const next = Math.min(
      TEXT_SIZE_MAX,
      Math.max(TEXT_SIZE_MIN, (parseSize(shown) ?? size) + delta),
    );
    setDraft(String(next));
    setTextSize(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      finish();
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      step(event.key === 'ArrowUp' ? 1 : -1);
    }
  };

  return (
    <label
      className="mg-text-size"
      data-keeps-text-edit=""
      // 点“字号”“pt”这几个字：浏览器会先让编辑框失焦再把焦点给字号框，失焦就提交、关框了，所以拦下来；点输入框本身照常
      onMouseDown={(event) => {
        if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
      }}
    >
      <span>{t.options.textSize}</span>
      <input
        className={`mg-input mg-text-size-input${invalid ? ' mg-bad' : ''}`}
        aria-label={t.options.textSize}
        aria-invalid={invalid || undefined}
        title={
          invalid
            ? format(t.options.textSizeRange, { min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX })
            : undefined
        }
        value={shown}
        inputMode="decimal"
        onChange={(event) => {
          const text = event.target.value;
          setDraft(text);
          const next = parseSize(text);
          if (next !== null) setTextSize(next);
        }}
        onBlur={() => setDraft(null)}
        onKeyDown={onKeyDown}
      />
      <span className="mg-field-unit">pt</span>
    </label>
  );
}
