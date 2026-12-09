import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { describeError } from '../engine/transport';
import { ptToMm } from '../geometry';
import { format, t } from '../i18n';
import type { TemplateEntry, TemplateHost } from './editorHost';

function TemplateDialog({
  title,
  busy,
  close,
  children,
}: {
  readonly title: string;
  readonly busy: boolean;
  readonly close: () => void;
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
      className="mg-dialog mg-template-dialog"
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

export function NewPdfDialog({
  templates,
  onClose,
}: {
  readonly templates: TemplateHost;
  readonly onClose: () => void;
}) {
  const [entries, setEntries] = useState<readonly TemplateEntry[] | null>(null);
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

  useEffect(() => {
    let alive = true;
    void templates.list().then(
      (items) => {
        if (alive) setEntries(items);
      },
      (error: unknown) => {
        if (alive) {
          setEntries([]);
          setProblem(describeError(error));
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [templates]);

  async function create(id: string | null) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await templates.create(id);
      onClose();
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <TemplateDialog title={t.templates.newTitle} busy={busy} close={onClose}>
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
          <li>
            <button
              type="button"
              className="mg-template-card"
              aria-pressed={selected === null}
              disabled={busy}
              onClick={() => setSelected(null)}
              onDoubleClick={() => void create(null)}
            >
              <span className="mg-template-preview">
                <span className="mg-template-blank" />
              </span>
              <span className="mg-template-card-name">{t.templates.blank}</span>
              <span className="mg-template-card-details">{t.templates.blankDimensions}</span>
            </button>
          </li>
          {visible.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="mg-template-card"
                aria-pressed={selected === item.id}
                disabled={busy}
                title={item.name}
                onClick={() => setSelected(item.id)}
                onDoubleClick={() => void create(item.id)}
              >
                <span className="mg-template-preview">
                  {item.thumbnail ? (
                    <img src={`data:image/png;base64,${item.thumbnail}`} alt="" draggable={false} />
                  ) : (
                    <span className="mg-template-blank" />
                  )}
                </span>
                <span className="mg-template-card-name">{item.name}</span>
                <span className="mg-template-card-details">
                  {Math.round(ptToMm(item.pageWidth))} × {Math.round(ptToMm(item.pageHeight))} mm ·{' '}
                  {format(t.templates.pageCount, { n: item.pageCount })}
                </span>
                <span className="mg-template-card-details" title={item.category}>
                  {item.category}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {entries === null ? <p className="mg-dialog-meta">{t.templates.loading}</p> : null}
        {search && visible.length === 0 && entries !== null ? (
          <p className="mg-dialog-meta">{t.templates.noMatches}</p>
        ) : null}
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
        <button type="button" disabled={busy} onClick={() => void create(selected)}>
          {t.templates.create}
        </button>
      </footer>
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
