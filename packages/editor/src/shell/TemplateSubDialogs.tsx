/**
 * 叠在新建对话框、模板库对话框上面的两个小对话框：“名称和分类”、删除前确认。关掉后焦点回到原来的地方（由外层做）。
 */
import { useEffect, useId, useRef, useState } from 'react';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { TemplateEntry, TemplateLibraryHost } from './editorHost';
import { TemplateDialog } from './TemplateDialog';

export function TemplateNameDialog({
  library,
  entry,
  categories,
  onDone,
  onClose,
}: {
  readonly library: TemplateLibraryHost;
  readonly entry: TemplateEntry;
  /** 已有的分类，下拉里可以挑 */
  readonly categories: readonly string[];
  /** 改好了：`updated` 是改过的这一条（共享模板的编号会变） */
  readonly onDone: (updated: TemplateEntry) => void;
  readonly onClose: () => void;
}) {
  const ids = useId();
  const [name, setName] = useState(entry.name);
  const [category, setCategory] = useState(entry.category);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  // 打开时名称全选着，直接打字就换掉（子组件的 effect 先跑，这时对话框已经 showModal 过了）
  useEffect(() => {
    nameInput.current?.select();
  }, []);

  async function save() {
    if (busy || !name.trim()) return;
    if (name.trim() === entry.name && category.trim() === entry.category) {
      onClose();
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      onDone(await library.update(entry.id, name.trim(), category.trim()));
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  }

  return (
    <TemplateDialog title={t.templates.nameTitle} busy={busy} close={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="mg-template-fields">
          <label>
            <span>{t.templates.name}</span>
            <input
              ref={nameInput}
              value={name}
              maxLength={100}
              required
              disabled={busy}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </label>
          <label>
            <span>{t.templates.category}</span>
            <input
              value={category}
              maxLength={60}
              list={`${ids}-categories`}
              disabled={busy}
              onChange={(event) => setCategory(event.currentTarget.value)}
            />
          </label>
          <datalist id={`${ids}-categories`}>
            {categories.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        </div>
        {problem ? (
          <p className="mg-template-error" role="alert">
            {problem}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-template-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t.templates.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={busy || !name.trim()}>
            {t.templates.confirmName}
          </button>
        </footer>
      </form>
    </TemplateDialog>
  );
}

export function TemplateDeleteDialog({
  library,
  entry,
  onDone,
  onClose,
}: {
  readonly library: TemplateLibraryHost;
  readonly entry: TemplateEntry;
  readonly onDone: () => void;
  readonly onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  // 打开时焦点在“取消”上：按回车不会误删
  useEffect(() => {
    cancel.current?.focus();
  }, []);

  async function remove() {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await library.remove(entry.id);
      onDone();
    } catch (error) {
      setProblem(describeError(error));
      setBusy(false);
    }
  }

  return (
    <TemplateDialog title={t.templates.deleteTitle} busy={busy} close={onClose}>
      <div className="mg-template-confirm">
        <p>{format(t.templates.deleteQuestion, { name: entry.name })}</p>
        <p className="mg-dialog-meta">
          {entry.folder === null ? t.templates.deleteMine : t.templates.deleteShared}
        </p>
      </div>
      {problem ? (
        <p className="mg-template-error" role="alert">
          {problem}
        </p>
      ) : null}
      <footer className="mg-dialog-actions mg-template-actions">
        <button ref={cancel} type="button" disabled={busy} onClick={onClose}>
          {t.templates.cancel}
        </button>
        <button type="button" className="mg-primary" disabled={busy} onClick={() => void remove()}>
          {t.templates.confirmDelete}
        </button>
      </footer>
    </TemplateDialog>
  );
}
