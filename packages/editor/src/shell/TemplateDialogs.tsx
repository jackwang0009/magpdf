import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { describeError } from '../engine/transport';
import { ptToMm } from '../geometry';
import { format, t } from '../i18n';
import { BlankPageSettings } from './BlankPageSettings';
import { DEFAULT_BLANK_FIELDS, blankSource, checkBlank } from './blankPage';
import type { BlankFields } from './blankPage';
import type { NewDocumentSource, TemplateEntry, TemplateHost } from './editorHost';

function TemplateDialog({
  title,
  busy,
  close,
  className,
  children,
}: {
  readonly title: string;
  readonly busy: boolean;
  readonly close: () => void;
  /** 加在 `mg-dialog mg-template-dialog` 后面的样式类 */
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className={
        className ? `mg-dialog mg-template-dialog ${className}` : 'mg-dialog mg-template-dialog'
      }
      aria-label={title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <header className="mg-dialog-title">{title}</header>
      {children}
    </dialog>
  );
}

/**
 * 新建对话框左边的分组（《交互设计》6.1）：新建的文档从哪里来。`pane` 是右边显示什么：纸张设置，或者一列模板。
 * “最近使用”“内置模板”还没有；加一组就是在这里加一项、在 `i18n` 的 `templates.groups` 里加名字。
 */
const NEW_GROUPS = [
  { id: 'blank', pane: 'paper' },
  { id: 'mine', pane: 'templates' },
] as const;
type NewGroup = (typeof NEW_GROUPS)[number];

/**
 * 新建 PDF（Ctrl+N，《交互设计》6.1）：左边是分组，右边是这一组的内容。“空白文档”选纸张尺寸（预设或自定义）、方向、
 * 页数；“我的模板”搜索、选一份模板。Enter 新建，Esc 关闭，“新建”在这一组还没选好（纸张填错了、没选模板）时不能点。
 */
export function NewPdfDialog({
  templates,
  onClose,
}: {
  readonly templates: TemplateHost;
  readonly onClose: () => void;
}) {
  const ids = useId();
  const [group, setGroup] = useState<NewGroup>(NEW_GROUPS[0]);
  const [fields, setFields] = useState<BlankFields>(DEFAULT_BLANK_FIELDS);
  const [entries, setEntries] = useState<readonly TemplateEntry[] | null>(null);
  /** 模板库没读出来：这时不能说“还没有模板” */
  const [loadFailed, setLoadFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const search = query.trim().toLowerCase();
  const visible =
    entries?.filter(
      (entry) =>
        entry.name.toLowerCase().includes(search) || entry.category.toLowerCase().includes(search),
    ) ?? [];
  const check = checkBlank(fields);
  // 这一组现在能新建什么：纸张要填对，模板要选中一份
  let source: NewDocumentSource | null = null;
  if (group.pane === 'paper') source = blankSource(check);
  else if (selected !== null && visible.some((entry) => entry.id === selected)) {
    source = { kind: 'template', id: selected };
  }

  useEffect(() => {
    let alive = true;
    void templates.list().then(
      (items) => {
        if (alive) setEntries(items);
      },
      (error: unknown) => {
        if (alive) {
          setEntries([]);
          setLoadFailed(true);
          setProblem(describeError(error));
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [templates]);

  async function create(chosen: NewDocumentSource) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await templates.create(chosen);
      onClose();
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <TemplateDialog
      title={t.templates.newTitle}
      busy={busy}
      close={onClose}
      className="mg-new-dialog"
    >
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (source) void create(source);
        }}
      >
        <div className="mg-new-body">
          <div className="mg-new-groups" role="radiogroup" aria-label={t.templates.sources}>
            {NEW_GROUPS.map((entry) => (
              <label key={entry.id} className="mg-new-group">
                <input
                  type="radio"
                  name={`${ids}-group`}
                  checked={group.id === entry.id}
                  disabled={busy}
                  onChange={() => {
                    setGroup(entry);
                    setProblem(null);
                  }}
                />
                <span>{t.templates.groups[entry.id]}</span>
              </label>
            ))}
          </div>
          <div className="mg-new-pane">
            {group.pane === 'paper' ? (
              <BlankPageSettings
                fields={fields}
                check={check}
                disabled={busy}
                onChange={(next) => {
                  setFields(next);
                  setProblem(null);
                }}
              />
            ) : (
              <>
                <div className="mg-template-search">
                  <input
                    type="search"
                    aria-label={t.templates.search}
                    placeholder={t.templates.search}
                    disabled={busy}
                    value={query}
                    onChange={(event) => {
                      setQuery(event.currentTarget.value);
                      setSelected(null);
                    }}
                  />
                </div>
                <div className="mg-template-choices" aria-busy={entries === null || busy}>
                  <ul className="mg-template-grid">
                    {visible.map((item) => (
                      <li key={item.id}>
                        <button
                          type="button"
                          className="mg-template-card"
                          aria-pressed={selected === item.id}
                          disabled={busy}
                          title={item.name}
                          onClick={() => setSelected(item.id)}
                          onDoubleClick={() => void create({ kind: 'template', id: item.id })}
                          onKeyDown={(event) => {
                            // 卡片上按 Enter：就是它，直接新建（不然 Enter 只是“点”了这张卡片）
                            if (event.key !== 'Enter') return;
                            event.preventDefault();
                            setSelected(item.id);
                            void create({ kind: 'template', id: item.id });
                          }}
                        >
                          <span className="mg-template-preview">
                            {item.thumbnail ? (
                              <img
                                src={`data:image/png;base64,${item.thumbnail}`}
                                alt=""
                                draggable={false}
                              />
                            ) : (
                              <span className="mg-template-blank" />
                            )}
                          </span>
                          <span className="mg-template-card-name">{item.name}</span>
                          <span className="mg-template-card-details">
                            {Math.round(ptToMm(item.pageWidth))} ×{' '}
                            {Math.round(ptToMm(item.pageHeight))} mm ·{' '}
                            {format(t.templates.pageCount, { n: item.pageCount })}
                          </span>
                          <span className="mg-template-card-details" title={item.category}>
                            {item.category}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {entries === null ? (
                    <p className="mg-dialog-meta">{t.templates.loading}</p>
                  ) : null}
                  {entries !== null && entries.length === 0 && !loadFailed ? (
                    <p className="mg-dialog-meta">{t.templates.noTemplates}</p>
                  ) : null}
                  {search && visible.length === 0 && entries !== null && entries.length > 0 ? (
                    <p className="mg-dialog-meta">{t.templates.noMatches}</p>
                  ) : null}
                </div>
              </>
            )}
          </div>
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
          <button type="submit" disabled={busy || source === null}>
            {t.templates.create}
          </button>
        </footer>
      </form>
    </TemplateDialog>
  );
}

export function StoreTemplateDialog({
  templates,
  documentId,
  suggestedName,
  onStored,
  onClose,
}: {
  readonly templates: TemplateHost;
  readonly documentId: string;
  readonly suggestedName: string;
  readonly onStored: (entry: TemplateEntry) => void;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(suggestedName.slice(0, 100));
  const [category, setCategory] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function store() {
    if (busy || !name.trim()) return;
    setBusy(true);
    setProblem(null);
    try {
      onStored(await templates.store(documentId, name.trim(), category.trim()));
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <TemplateDialog title={t.templates.saveTitle} busy={busy} close={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void store();
        }}
      >
        <div className="mg-template-fields">
          <label>
            <span>{t.templates.name}</span>
            <input
              value={name}
              maxLength={100}
              onChange={(event) => setName(event.currentTarget.value)}
              required
              disabled={busy}
            />
          </label>
          <label>
            <span>{t.templates.category}</span>
            <input
              value={category}
              maxLength={60}
              onChange={(event) => setCategory(event.currentTarget.value)}
              disabled={busy}
            />
          </label>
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
          <button type="submit" disabled={busy || !name.trim()}>
            {t.templates.save}
          </button>
        </footer>
      </form>
    </TemplateDialog>
  );
}
