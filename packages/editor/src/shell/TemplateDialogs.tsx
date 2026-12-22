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
 * 新建对话框左边的分组（《交互设计》6.1），从上到下就是这里的顺序：新建的文档从哪里来。`pane` 是右边显示什么：
 * 纸张设置，或者一列模板（“内置模板”列软件自带的，“我的模板”列用户存的）。“最近使用”还没有；加一组就是在这里加一项、
 * 在 `i18n` 的 `templates.groups` 里加名字。
 */
const NEW_GROUPS = [
  { id: 'blank', pane: 'paper' },
  { id: 'builtin', pane: 'templates' },
  { id: 'mine', pane: 'templates' },
] as const;
type NewGroup = (typeof NEW_GROUPS)[number];

/**
 * 模板卡片：缩略图、名字、页面尺寸和页数，用户自己的模板再多一行分类；套打模板在缩略图角上标“套打”。单击选中，
 * 双击或者按 Enter 新建。
 */
function TemplateCard({
  item,
  selected,
  busy,
  showCategory,
  onSelect,
  onCreate,
}: {
  readonly item: TemplateEntry;
  readonly selected: boolean;
  readonly busy: boolean;
  /** 内置模板的分类都是“标签”，卡片上不再写 */
  readonly showCategory: boolean;
  readonly onSelect: () => void;
  readonly onCreate: () => void;
}) {
  return (
    <button
      type="button"
      className="mg-template-card"
      aria-pressed={selected}
      disabled={busy}
      title={item.name}
      onClick={onSelect}
      onDoubleClick={onCreate}
      onKeyDown={(event) => {
        // 卡片上按 Enter：就是它，直接新建（不然 Enter 只是“点”了这张卡片）
        if (event.key !== 'Enter') return;
        event.preventDefault();
        onSelect();
        onCreate();
      }}
    >
      <span className="mg-template-preview">
        {item.thumbnail ? (
          <img src={`data:image/png;base64,${item.thumbnail}`} alt="" draggable={false} />
        ) : (
          <span className="mg-template-blank" />
        )}
        {item.overlay ? <span className="mg-template-tag">{t.templates.overlayTag}</span> : null}
      </span>
      <span className="mg-template-card-name">{item.name}</span>
      <span className="mg-template-card-details">
        {Math.round(ptToMm(item.pageWidth))} × {Math.round(ptToMm(item.pageHeight))} mm ·{' '}
        {format(t.templates.pageCount, { n: item.pageCount })}
      </span>
      {showCategory ? (
        <span className="mg-template-card-details" title={item.category}>
          {item.category}
        </span>
      ) : null}
    </button>
  );
}

/**
 * 新建 PDF（Ctrl+N，《交互设计》6.1）：左边是分组，右边是这一组的内容。“空白文档”选纸张尺寸（预设或自定义）、方向、
 * 页数；“内置模板”选软件自带的标签模板；“我的模板”搜索、选一份自己存的模板。Enter 新建，Esc 关闭，“新建”在这一组
 * 还没选好（纸张填错了、没选模板）时不能点。从内置模板、套打模板新建成功后，在状态栏说一句接下来怎么做、要注意
 * 什么（`setStatusMessage`）。
 */
export function NewPdfDialog({
  templates,
  setStatusMessage,
  onClose,
  onOverlayCreated,
}: {
  readonly templates: TemplateHost;
  /** 在状态栏上说一句话（不带警告的颜色） */
  readonly setStatusMessage: (text: string) => void;
  readonly onClose: () => void;
  /** 从套打模板新建好了（对话框已经关掉）：切到“填写” */
  readonly onOverlayCreated?: () => void;
}) {
  const ids = useId();
  const [group, setGroup] = useState<NewGroup>(NEW_GROUPS[0]);
  const [fields, setFields] = useState<BlankFields>(DEFAULT_BLANK_FIELDS);
  const [entries, setEntries] = useState<readonly TemplateEntry[] | null>(null);
  /** 模板库没读出来：这时不能说“还没有模板” */
  const [loadFailed, setLoadFailed] = useState(false);
  const [query, setQuery] = useState('');
  /** 各个模板分组里自己点中的那张（模板编号），点过才有；两组各记各的，来回切也留着 */
  const [picks, setPicks] = useState<Readonly<Record<string, string | null>>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const isBuiltin = group.id === 'builtin';
  const builtinEntries = entries?.filter((entry) => entry.builtin) ?? [];
  const myEntries = entries?.filter((entry) => !entry.builtin) ?? [];
  const search = query.trim().toLowerCase();
  // 搜索只搜“我的模板”；内置模板一共就几张，不用搜。搜“套打”找得到套打模板
  const matching = myEntries.filter(
    (entry) =>
      entry.name.toLowerCase().includes(search) ||
      entry.category.toLowerCase().includes(search) ||
      (entry.overlay && t.templates.overlayTag.includes(search)),
  );
  const visible = isBuiltin ? builtinEntries : matching;
  const picked = picks[group.id] ?? null;
  // 选中的模板：点中的那张；内置模板进来时还没点过就是第一张，这样直接按 Enter 就能新建
  let selected: string | null = null;
  if (picked !== null && visible.some((entry) => entry.id === picked)) selected = picked;
  else if (isBuiltin) selected = visible[0]?.id ?? null;
  const check = checkBlank(fields);
  // 这一组现在能新建什么：纸张要填对，模板要选中一份
  let source: NewDocumentSource | null = null;
  if (group.pane === 'paper') source = blankSource(check);
  else if (selected !== null) source = { kind: 'template', id: selected };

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

  function select(id: string) {
    setPicks((before) => ({ ...before, [group.id]: id }));
  }

  async function create(chosen: NewDocumentSource) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await templates.create(chosen);
      // 内置模板新建出来的是一份等着改字段的标签：状态栏说接下来怎么做。套打模板说底图不打印。别的我的模板、
      // 空白文档不说
      const made =
        chosen.kind === 'template' ? entries?.find((entry) => entry.id === chosen.id) : undefined;
      if (made?.builtin) {
        setStatusMessage(format(t.templates.createdFromBuiltin, { name: made.name }));
      } else if (made?.overlay) {
        setStatusMessage(format(t.templates.createdFromOverlay, { name: made.name }));
      }
      onClose();
      if (made?.overlay) onOverlayCreated?.();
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
                {isBuiltin ? (
                  <p className="mg-dialog-meta">{t.templates.builtinNote}</p>
                ) : (
                  <div className="mg-template-search">
                    <input
                      type="search"
                      aria-label={t.templates.search}
                      placeholder={t.templates.search}
                      disabled={busy}
                      value={query}
                      onChange={(event) => {
                        setQuery(event.currentTarget.value);
                        setPicks((before) => ({ ...before, [group.id]: null }));
                      }}
                    />
                  </div>
                )}
                <div className="mg-template-choices" aria-busy={entries === null || busy}>
                  <ul className="mg-template-grid">
                    {visible.map((item) => (
                      <li key={item.id}>
                        <TemplateCard
                          item={item}
                          selected={selected === item.id}
                          busy={busy}
                          showCategory={!isBuiltin}
                          onSelect={() => select(item.id)}
                          onCreate={() => void create({ kind: 'template', id: item.id })}
                        />
                      </li>
                    ))}
                  </ul>
                  {entries === null ? (
                    <p className="mg-dialog-meta">{t.templates.loading}</p>
                  ) : null}
                  {isBuiltin && entries !== null && builtinEntries.length === 0 ? (
                    <p className="mg-dialog-meta">{t.templates.builtinUnavailable}</p>
                  ) : null}
                  {!isBuiltin && entries !== null && myEntries.length === 0 && !loadFailed ? (
                    <p className="mg-dialog-meta">{t.templates.noTemplates}</p>
                  ) : null}
                  {!isBuiltin && search && matching.length === 0 && myEntries.length > 0 ? (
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
