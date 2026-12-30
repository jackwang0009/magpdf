/**
 * 叠在拼版对话框上面的两个小对话框（《交互设计》6.18）：“存为预设”（重名时问要不要盖掉）、删预设前确认。关掉后焦点
 * 回到原来的地方（由外层做）。
 */
import { useEffect, useRef, useState } from 'react';
import { format, t } from '../i18n';
import { MAX_IMPOSE_PRESETS, MAX_PRESET_NAME, validPresetName } from './imposePrefs';
import { TemplateDialog } from './TemplateDialog';

export function SavePresetDialog({
  names,
  onSave,
  onClose,
}: {
  /** 已经存着的预设的名字 */
  readonly names: readonly string[];
  /** 存成这个名字：`names` 里有的话是盖掉它（盖掉之前这里问过了） */
  readonly onSave: (name: string) => void;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState('');
  /** 正在问要不要盖掉的那个名字 */
  const [overwriting, setOverwriting] = useState<string | null>(null);
  const trimmed = name.trim();
  const reason = !validPresetName(name)
    ? t.impose.presetNameEmpty
    : names.length >= MAX_IMPOSE_PRESETS && !names.includes(trimmed)
      ? format(t.impose.presetsFull, { max: MAX_IMPOSE_PRESETS })
      : null;

  if (overwriting !== null) {
    return (
      <Confirm
        title={t.impose.overwriteTitle}
        question={format(t.impose.overwriteQuestion, { name: overwriting })}
        confirm={t.impose.overwrite}
        onConfirm={() => onSave(overwriting)}
        onClose={() => setOverwriting(null)}
      />
    );
  }
  return (
    <TemplateDialog title={t.impose.saveTitle} busy={false} close={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (reason !== null) return;
          if (names.includes(trimmed)) setOverwriting(trimmed);
          else onSave(trimmed);
        }}
      >
        <div className="mg-template-fields">
          <label>
            <span>{t.impose.presetName}</span>
            <input
              value={name}
              maxLength={MAX_PRESET_NAME}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </label>
        </div>
        {reason !== null && trimmed !== '' ? (
          <p className="mg-template-error" role="alert">
            {reason}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-template-actions">
          <button type="button" onClick={onClose}>
            {t.impose.cancel}
          </button>
          <button
            type="submit"
            className="mg-primary"
            disabled={reason !== null}
            title={reason ?? undefined}
          >
            {t.impose.saveConfirm}
          </button>
        </footer>
      </form>
    </TemplateDialog>
  );
}

export function DeletePresetDialog({
  name,
  onDelete,
  onClose,
}: {
  readonly name: string;
  readonly onDelete: () => void;
  readonly onClose: () => void;
}) {
  return (
    <Confirm
      title={t.impose.deleteTitle}
      question={format(t.impose.deleteQuestion, { name })}
      confirm={t.impose.deleteConfirm}
      onConfirm={onDelete}
      onClose={onClose}
    />
  );
}

function Confirm({
  title,
  question,
  confirm,
  onConfirm,
  onClose,
}: {
  readonly title: string;
  readonly question: string;
  readonly confirm: string;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  // 打开时焦点在“取消”上：按回车不会误删、误盖
  useEffect(() => {
    cancel.current?.focus();
  }, []);
  return (
    <TemplateDialog title={title} busy={false} close={onClose}>
      <div className="mg-template-confirm">
        <p>{question}</p>
      </div>
      <footer className="mg-dialog-actions mg-template-actions">
        <button ref={cancel} type="button" onClick={onClose}>
          {t.impose.cancel}
        </button>
        <button type="button" className="mg-primary" onClick={onConfirm}>
          {confirm}
        </button>
      </footer>
    </TemplateDialog>
  );
}
