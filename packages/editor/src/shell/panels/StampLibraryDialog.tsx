import { useEffect, useRef, useState } from 'react';
import { IMAGE_FILE_ACCEPT, imageFileData } from '../../document/imageFile';
import { describeError } from '../../engine/transport';
import { format, t } from '../../i18n';
import { editorStore, useEditorStore } from '../../store/editorStore';
import { useEditorHost } from '../editorHost';
import type { StampEntry, StampKind, StampLibrary } from '../editorHost';
import { StampExtractDialog } from './StampExtractDialog';

export function StampLibraryDialog({
  library,
  onClose,
}: {
  readonly library: StampLibrary;
  readonly onClose: () => void;
}) {
  const host = useEditorHost();
  const documentId = useEditorStore((s) => s.activeDocumentId);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const extractButton = useRef<HTMLButtonElement>(null);
  const [kind, setKind] = useState<StampKind>('seal');
  const [entries, setEntries] = useState<readonly StampEntry[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** 「提取印章」对话框开着（盖在这个对话框上面） */
  const [extracting, setExtracting] = useState(false);
  const visible = entries?.filter((entry) => entry.kind === kind) ?? [];
  const selected = visible.find((entry) => entry.id === selectedId);
  const pending = entries === null || busy;
  const canPlace = Boolean(documentId && host?.documentEditor(documentId)?.placeImage);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  useEffect(() => {
    let current = true;
    void library.list().then(
      (items) => {
        if (current) setEntries(items);
      },
      (error: unknown) => {
        if (current) {
          setProblem(describeError(error));
          setEntries([]);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [library]);

  // 提取印章的对话框关了之后，焦点回到打开它的按钮
  const wasExtracting = useRef(false);
  useEffect(() => {
    if (extracting) {
      wasExtracting.current = true;
    } else if (wasExtracting.current) {
      wasExtracting.current = false;
      extractButton.current?.focus();
    }
  }, [extracting]);

  async function perform(task: () => Promise<void>) {
    setBusy(true);
    setProblem(null);
    try {
      await task();
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  /** 新进库的一枚：按名字排进列表（库里已经有同一条的不重复），并选中。 */
  function addEntry(entry: StampEntry) {
    setEntries((items) => {
      const previous = items ?? [];
      if (previous.some((item) => item.kind === entry.kind && item.id === entry.id))
        return previous;
      return [...previous, entry].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    });
    setSelectedId(entry.id);
  }

  function importFile(file: File) {
    void perform(async () => {
      addEntry(await library.import(kind, file.name, await imageFileData(file)));
    });
  }

  function place(entry: StampEntry) {
    if (!documentId || !canPlace || pending) return;
    void perform(async () => {
      const source = await library.read(entry.kind, entry.id);
      const state = editorStore.getState();
      if (state.activeDocumentId !== documentId) return;
      const pixels = Uint8Array.from(atob(source.data), (char) => char.charCodeAt(0));
      const file = new File([pixels], source.name, { type: source.mime });
      state.setPlacing({ documentId, file, kind: entry.kind });
      onClose();
    });
  }

  function remove(entry: StampEntry) {
    void perform(async () => {
      await library.remove(entry.kind, entry.id);
      setEntries((items) =>
        (items ?? []).filter((item) => item.kind !== entry.kind || item.id !== entry.id),
      );
      setSelectedId(null);
      setConfirmRemoval(false);
    });
  }

  return (
    <dialog
      ref={dialog}
      className="mg-dialog mg-stamp-library"
      aria-label={t.stampLibrary.title}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (busy) return;
        if (confirmRemoval) setConfirmRemoval(false);
        else onClose();
      }}
    >
      <header className="mg-dialog-title">
        {t.stampLibrary.title}
        <button
          type="button"
          className="mg-dialog-close"
          aria-label={t.stampLibrary.close}
          onClick={onClose}
          disabled={busy}
        >
          ×
        </button>
      </header>
      <div className="mg-stamp-library-tabs">
        {(['seal', 'signature'] as const).map((key) => (
          <button
            type="button"
            key={key}
            aria-pressed={key === kind}
            disabled={busy || confirmRemoval}
            onClick={() => {
              setKind(key);
              setSelectedId(null);
              setProblem(null);
            }}
          >
            {t.components.items[key]}
          </button>
        ))}
      </div>
      <div className="mg-stamp-library-body" aria-busy={pending}>
        {entries === null ? <p>{t.stampLibrary.loading}</p> : null}
        {entries !== null && visible.length === 0 ? (
          <p>{format(t.stampLibrary.empty, { kind: t.components.items[kind] })}</p>
        ) : null}
        <ul className="mg-stamp-library-grid">
          {visible.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="mg-stamp-library-item"
                aria-pressed={selectedId === item.id}
                title={item.name}
                disabled={pending || confirmRemoval}
                onClick={() => {
                  setSelectedId(item.id);
                  setProblem(null);
                }}
                onDoubleClick={() => place(item)}
              >
                <span className="mg-stamp-library-preview">
                  <img src={`data:image/png;base64,${item.thumbnail}`} alt="" draggable={false} />
                </span>
                <span className="mg-stamp-library-name">{item.name}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      {problem ? (
        <p className="mg-stamp-library-error" role="alert">
          {problem}
        </p>
      ) : null}
      {confirmRemoval && selected ? (
        <>
          <p className="mg-dialog-meta">
            {format(t.stampLibrary.removeQuestion, { name: selected.name })}
          </p>
          <footer className="mg-dialog-actions">
            <button type="button" disabled={busy} onClick={() => setConfirmRemoval(false)}>
              {t.stampLibrary.cancel}
            </button>
            <button type="button" disabled={busy} onClick={() => remove(selected)}>
              {t.stampLibrary.confirmRemove}
            </button>
          </footer>
        </>
      ) : (
        <footer className="mg-dialog-actions mg-stamp-library-actions">
          <button type="button" disabled={pending} onClick={() => input.current?.click()}>
            {t.stampLibrary.import}
          </button>
          <button
            ref={extractButton}
            type="button"
            className="mg-stamp-library-extract"
            disabled={pending}
            onClick={() => setExtracting(true)}
          >
            {t.stampLibrary.extract}
          </button>
          <button
            type="button"
            disabled={pending || !selected}
            onClick={() => setConfirmRemoval(true)}
          >
            {t.stampLibrary.remove}
          </button>
          <button
            type="button"
            className="mg-stamp-library-place"
            title={canPlace ? undefined : t.stampLibrary.selectPdf}
            disabled={pending || !selected || !canPlace}
            onClick={() => selected && place(selected)}
          >
            {t.stampLibrary.place}
          </button>
        </footer>
      )}
      <input
        ref={input}
        hidden
        type="file"
        accept={IMAGE_FILE_ACCEPT}
        aria-label={t.stampLibrary.import}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) importFile(file);
        }}
      />
      {extracting ? (
        <StampExtractDialog
          kind={kind}
          library={library}
          documentId={documentId}
          onSaved={addEntry}
          onClose={() => setExtracting(false)}
        />
      ) : null}
    </dialog>
  );
}
