/**
 * 新建对话框（Ctrl+N）和模板库对话框（文件 > 管理模板…）是同一个组件的两种样子（方案 10.4，《交互设计》6.1）。左边是
 * 分组，右边是这一组的内容：
 *
 * - 新建：“空白文档”选纸张（`BlankPageSettings`）、“内置模板”“我的模板”，有共享文件夹时多一组“共享模板”；宿主记得
 *   最近用过的模板（`TemplateHost.recentTemplates`）、里面至少有一个还在时，最上面多一组“最近使用”。下面是
 *   “取消”“新建”。
 * - 模板库：只有“我的模板”“共享模板”（没有共享文件夹时也在，里面写一句说明和“添加共享文件夹…”）。下面一排按钮对着
 *   选中的那张，左边是“导入…”。
 *
 * 宿主能管理模板（`TemplateHost.library`）时，卡片有右键菜单（Shift+F10、菜单键也行），“我的模板”能把 PDF 拖进来
 * 导入。模板库里 F2 改名称和分类、Delete 删除。
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import { BlankPageSettings } from './BlankPageSettings';
import { DEFAULT_BLANK_FIELDS, blankSource, checkBlank } from './blankPage';
import type { BlankFields } from './blankPage';
import type {
  NewDocumentSource,
  TemplateEntry,
  TemplateHost,
  TemplateImportFailure,
  TemplateImportResult,
} from './editorHost';
import { ContextMenu, ContextMenuItem } from './panels/ContextMenu';
import { categoriesOf, useSharedPreviews, useTemplateCatalog } from './templateCatalog';
import { TemplateDialog } from './TemplateDialog';
import { TemplateGrid } from './TemplateGrid';
import type { MenuPoint, TemplateCardActions } from './TemplateGrid';
import { TemplateDeleteDialog, TemplateNameDialog } from './TemplateSubDialogs';
import { useTemplateDrop } from './useTemplateDrop';

export type TemplateGroup = 'recent' | 'blank' | 'builtin' | 'mine' | 'shared';

/**
 * 新建对话框左边的分组，从上到下就是这里的顺序：新建的文档从哪里来。加一组就是在这里加一项、在 `i18n` 的
 * `templates.groups` 里加名字。“最近使用”里有还在的模板才显示，“共享模板”有共享文件夹才显示。
 */
const NEW_GROUPS: readonly TemplateGroup[] = ['recent', 'blank', 'builtin', 'mine', 'shared'];
const LIBRARY_GROUPS: readonly TemplateGroup[] = ['mine', 'shared'];

/** 单按这几个键不算在对话框里动过手。 */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta']);

/** 开着的右键菜单：对着哪一张、在哪、关掉以后焦点回谁。 */
interface CardMenu {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly opener: HTMLElement;
}

/** 叠在上面的小对话框。 */
interface SubDialog {
  readonly kind: 'name' | 'delete';
  readonly entry: TemplateEntry;
}

/** 小对话框关掉、忙完以后焦点给谁：原来的元素；它没了就给这份模板的卡片。 */
interface FocusTarget {
  readonly element: HTMLElement | null;
  readonly id: string;
}

export interface TemplateBrowserProps {
  readonly variant: 'new' | 'library';
  readonly templates: TemplateHost;
  /** 在状态栏上说一句话（不带警告的颜色） */
  readonly setStatusMessage: (text: string) => void;
  readonly onClose: () => void;
  /** 从套打模板新建好了（对话框已经关掉）：切到“填写” */
  readonly onOverlayCreated?: (() => void) | undefined;
  /** 打开时选在哪一组；默认新建是“最近使用”（没有时是“空白文档”），模板库是“我的模板” */
  readonly initialGroup?: TemplateGroup | undefined;
  /** 模板库：刚从菜单导入的结果，打开时照导入完的样子处理 */
  readonly initialImport?: TemplateImportResult | undefined;
}

export function TemplateBrowserDialog({
  variant,
  templates,
  setStatusMessage,
  onClose,
  onOverlayCreated,
  initialGroup,
  initialImport,
}: TemplateBrowserProps) {
  const ids = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  /** 右边那一块：卡片在里面滚动，预览先取看得见的 */
  const pane = useRef<HTMLDivElement>(null);
  const { library } = templates;
  const catalog = useTemplateCatalog(templates);
  const { entries, folders } = catalog;
  const builtinEntries = entries?.filter((entry) => entry.builtin) ?? [];
  const myEntries = entries?.filter((entry) => !entry.builtin) ?? [];
  const sharedEntries = folders?.flatMap((list) => list.templates ?? []) ?? [];
  const allEntries = [...(entries ?? []), ...sharedEntries];
  const find = (id: string) => allEntries.find((entry) => entry.id === id);

  /** 最近用过的模板编号（只有新建对话框用）；null 是还在读，宿主没有这一项时一直是 null */
  const [recentIds, setRecentIds] = useState<readonly string[] | null>(null);
  useEffect(() => {
    if (variant !== 'new' || !templates.recentTemplates) return undefined;
    let current = true;
    void templates.recentTemplates().then(
      (ids) => current && setRecentIds(ids),
      // 读不出来就当没有：别的组照常用
      () => current && setRecentIds([]),
    );
    return () => {
      current = false;
    };
  }, [templates, variant]);
  const recentSet = useMemo(() => new Set(recentIds ?? []), [recentIds]);
  /** “最近使用”里的模板，按用过的先后；还没读到的（比如共享文件夹的）等读到了插进来 */
  const recentEntries = [...recentSet].flatMap((id) => find(id) ?? []);

  const groups =
    variant === 'library'
      ? LIBRARY_GROUPS
      : NEW_GROUPS.filter(
          (id) =>
            (id !== 'shared' || (folders?.length ?? 0) > 0) &&
            (id !== 'recent' || recentEntries.length > 0),
        );
  const [chosenGroup, setGroup] = useState<TemplateGroup>(
    initialGroup ?? (variant === 'library' ? 'mine' : 'blank'),
  );
  const group = groups.includes(chosenGroup)
    ? chosenGroup
    : variant === 'library'
      ? 'mine'
      : 'blank';
  const [fields, setFields] = useState<BlankFields>(DEFAULT_BLANK_FIELDS);
  const [query, setQuery] = useState('');
  /** 各组里选的分类筛选（空串是全部），来回切也留着 */
  const [categories, setCategories] = useState<Readonly<Partial<Record<TemplateGroup, string>>>>(
    {},
  );
  /** 各个模板分组里自己点中的那张（模板编号），点过才有；各组各记各的，来回切也留着 */
  const [picks, setPicks] = useState<Readonly<Partial<Record<TemplateGroup, string | null>>>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** 没导入的文件，列在对话框里，做下一件事时收掉 */
  const [failures, setFailures] = useState<readonly TemplateImportFailure[] | null>(null);
  const [menu, setMenu] = useState<CardMenu | null>(null);
  const [sub, setSub] = useState<SubDialog | null>(null);
  const returnTo = useRef<FocusTarget | null>(null);

  let groupEntries: readonly TemplateEntry[] = [];
  if (group === 'recent') groupEntries = recentEntries;
  else if (group === 'builtin') groupEntries = builtinEntries;
  else if (group === 'mine') groupEntries = myEntries;
  else if (group === 'shared') groupEntries = sharedEntries;
  /** 有搜索框和分类下拉的两组；内置模板一共就几张，不用搜 */
  const filterable = group === 'mine' || group === 'shared';
  const categoryOptions = filterable ? categoriesOf(groupEntries) : [];
  const chosenCategory = categories[group] ?? '';
  // 选着的分类没有了（删了、改了）：当作全部
  const category = categoryOptions.includes(chosenCategory) ? chosenCategory : '';
  const search = filterable ? query.trim().toLowerCase() : '';
  const filtered = search !== '' || category !== '';
  const shown = (list: readonly TemplateEntry[]) =>
    filterable ? list.filter((entry) => matches(entry, search, category)) : list;
  const visible = shown(groupEntries);
  const picked = picks[group] ?? null;
  // 选中的模板：点中的那张；内置模板、最近使用进来时还没点过就是第一张，这样直接按 Enter 就能新建
  let selected: string | null = null;
  if (group === 'recent') {
    // “最近使用”里打不开的不能选
    const usable = visible.filter((entry) => !entry.problem);
    selected = (usable.find((entry) => entry.id === picked) ?? usable[0])?.id ?? null;
  } else if (picked !== null && visible.some((entry) => entry.id === picked)) selected = picked;
  else if (group === 'builtin') selected = visible[0]?.id ?? null;
  const selectedEntry = selected === null ? undefined : find(selected);
  /** 能改名、删除、导出的那一张（内置的不行） */
  const actionable = selectedEntry && !selectedEntry.builtin ? selectedEntry : undefined;
  // 模板库下面几个按钮灰着的原因（正在忙而灰着的不写）：没选、选着内置的、模板自己打不开
  const unpicked = actionable
    ? undefined
    : selectedEntry
      ? t.templates.builtinReadOnly
      : t.templates.selectFirst;
  const createReason = selectedEntry?.builtin
    ? t.templates.builtinCreate
    : (unpicked ?? actionable?.problem ?? undefined);
  const editReason = unpicked ?? actionable?.problem ?? undefined;
  /** 右键菜单对着的那一张。刷新以后它没了（删了、换了编号），菜单就不画，也不能再占着 Esc、F2、Delete */
  const menuEntry = menu ? find(menu.id) : undefined;
  const check = checkBlank(fields);
  // 这一组现在能新建什么：纸张要填对，模板要选中一份能用的
  let source: NewDocumentSource | null = null;
  if (group === 'blank') source = blankSource(check);
  else if (selectedEntry && !selectedEntry.problem) {
    source = { kind: 'template', id: selectedEntry.id };
  }

  // “最近使用”里只取列着的那几张的预览
  useSharedPreviews(
    templates,
    catalog,
    group === 'shared' || group === 'recent',
    pane,
    group === 'recent' ? recentSet : undefined,
  );

  // “最近使用”里选中的那张钉住：共享文件夹的列表晚到、有几张插在它前面时，选中的不跟着换
  useEffect(() => {
    if (group === 'recent' && selected !== null && picks.recent !== selected) {
      setPicks((all) => ({ ...all, recent: selected }));
    }
  }, [group, selected, picks.recent]);

  /** 用户在对话框里动过了（点过、按过键、填过字）：默认的分组不再跳过去 */
  const touched = useRef(false);
  const touch = () => {
    touched.current = true;
  };
  /** 默认选哪一组定过了没有。指定了打开哪一组、没有“最近使用”可选时不用定 */
  const decided = useRef(
    variant !== 'new' || initialGroup !== undefined || !templates.recentTemplates,
  );
  // 最近用过的和模板列表都读到了才定默认组；共享文件夹的不等
  useLayoutEffect(() => {
    if (decided.current || recentIds === null || entries === null) return;
    decided.current = true;
    if (touched.current || recentEntries.length === 0) return;
    setGroup('recent');
    // 焦点跟过去：这时按 Enter 就从选中的那张新建
    dialog.current?.querySelector<HTMLInputElement>('input[value="recent"]')?.focus();
  }, [recentIds, entries, recentEntries.length]);

  // 小对话框关了、忙完了：焦点回到原来的地方
  useEffect(() => {
    const target = returnTo.current;
    if (!target || busy || sub) return;
    returnTo.current = null;
    focusBack(dialog.current, target);
  });

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    setFailures(null);
    try {
      await task();
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  function create(chosen: NewDocumentSource) {
    void run(async () => {
      await templates.create(chosen);
      // 内置模板新建出来的是一份等着改字段的标签：状态栏说接下来怎么做。套打模板说底图不打印。别的我的模板、
      // 空白文档不说
      const made = chosen.kind === 'template' ? find(chosen.id) : undefined;
      if (made?.builtin) {
        setStatusMessage(format(t.templates.createdFromBuiltin, { name: made.name }));
      } else if (made?.overlay) {
        setStatusMessage(format(t.templates.createdFromOverlay, { name: made.name }));
      }
      onClose();
      if (made?.overlay) onOverlayCreated?.();
    });
  }

  function createFrom(entry: TemplateEntry) {
    if (!entry.problem) create({ kind: 'template', id: entry.id });
  }

  function edit(entry: TemplateEntry) {
    if (!library || entry.problem) return;
    void run(async () => {
      await library.edit(entry.id);
      onClose();
    });
  }

  function exportEntry(entry: TemplateEntry, opener: HTMLElement | null) {
    if (!library) return;
    returnTo.current = { element: opener, id: entry.id };
    void run(async () => {
      const file = await library.exportTemplate(entry.id);
      if (file !== null) setStatusMessage(format(t.templates.exported, { file }));
    });
  }

  function openSub(kind: SubDialog['kind'], entry: TemplateEntry, opener: HTMLElement | null) {
    returnTo.current = { element: opener, id: entry.id };
    setMenu(null);
    setProblem(null);
    setSub({ kind, entry });
  }

  function renamed(before: TemplateEntry, updated: TemplateEntry) {
    catalog.replace(before.id, () => updated);
    // 共享模板改名后编号会变，主进程记的“最近使用”跟着换，这里也跟着换
    setRecentIds((ids) => ids?.map((id) => (id === before.id ? updated.id : id)) ?? ids);
    // 改完的这一张要看得见、选着：筛掉它的搜索、分类撤掉
    if (category !== '' && updated.category !== category) {
      setCategories((all) => ({ ...all, [group]: '' }));
    }
    if (search !== '' && !matches(updated, search, '')) setQuery('');
    setPicks((all) => ({ ...all, [group]: updated.id }));
    if (returnTo.current) returnTo.current = { ...returnTo.current, id: updated.id };
    setSub(null);
    catalog.reload();
  }

  function removed(entry: TemplateEntry) {
    catalog.remove(entry.id);
    setPicks((all) => ({ ...all, [group]: null }));
    setSub(null);
    catalog.reload();
  }

  /** 导入完：选中导入的第一张，状态栏说几份；只有一份时直接打开它的“名称和分类”。没导入的列在对话框里。 */
  function applyImport(result: TemplateImportResult) {
    setFailures(result.failures.length > 0 ? result.failures : null);
    const [first] = result.imported;
    if (!first) return;
    catalog.add(result.imported);
    catalog.reload();
    setGroup('mine');
    setQuery('');
    setCategories((all) => ({ ...all, mine: '' }));
    setPicks((all) => ({ ...all, mine: first.id }));
    setStatusMessage(format(t.templates.imported, { n: result.imported.length }));
    if (result.imported.length === 1 && library) {
      returnTo.current = { element: null, id: first.id };
      setSub({ kind: 'name', entry: first });
    }
  }

  function importFiles() {
    if (!library) return;
    void run(async () => {
      const result = await library.importTemplates();
      if (result) applyImport(result);
    });
  }

  function addFolder() {
    if (!library) return;
    void run(async () => {
      if (await library.addFolder()) catalog.reload();
    });
  }

  const pendingImport = useRef(initialImport);
  useEffect(() => {
    const result = pendingImport.current;
    pendingImport.current = undefined;
    if (result) applyImport(result);
    // 只在打开时照导入的结果处理一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const importDropped = library?.importDropped;
  const drop = useTemplateDrop(
    importDropped && (variant === 'library' || group === 'mine')
      ? (files) => void run(async () => applyImport(await importDropped(files)))
      : undefined,
    busy || sub !== null,
  );

  const select = (entry: TemplateEntry) => {
    // “最近使用”里打不开的不能选
    if (group === 'recent' && entry.problem) return;
    setPicks((all) => ({ ...all, [group]: entry.id }));
  };

  function openMenu(entry: TemplateEntry, card: HTMLElement, at?: MenuPoint) {
    if (entry.builtin) return;
    const box = card.getBoundingClientRect();
    select(entry);
    setMenu({
      id: entry.id,
      x: at?.x ?? box.left + 8,
      y: at?.y ?? box.top + box.height / 2,
      opener: card,
    });
  }

  /** Esc 先关右键菜单，不关对话框。 */
  function cancelMenu(): boolean {
    if (!menu || !menuEntry) return false;
    setMenu(null);
    menu.opener.focus();
    return true;
  }

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (variant !== 'library' || !library || busy || sub || menuEntry) return;
    if (event.key !== 'F2' && event.key !== 'Delete') return;
    const target = event.target as HTMLElement;
    if (target.closest('input, select, textarea')) return;
    // 焦点在哪张卡片上就是哪张，不在卡片上的是选中的那张
    const card = target.closest<HTMLElement>('[data-template-id]');
    const entry = card?.dataset.templateId ? find(card.dataset.templateId) : actionable;
    if (!entry || entry.builtin) return;
    event.preventDefault();
    select(entry);
    openSub(event.key === 'F2' ? 'name' : 'delete', entry, target);
  }

  const cardActions: TemplateCardActions = {
    onSelect: select,
    onCreate: createFrom,
    onMenu: library && (filterable || group === 'recent') ? openMenu : undefined,
  };
  const shownProblem =
    problem ?? catalog.listProblem ?? (group === 'shared' ? catalog.foldersProblem : null);

  /** “共享模板”那一组：几个文件夹时按文件夹分段，读着的、打不开的各说各的。 */
  function sharedPane() {
    if (folders === null) return <p className="mg-dialog-meta">{t.templates.readingShared}</p>;
    if (folders.length === 0) {
      if (catalog.foldersProblem) return null;
      return (
        <div className="mg-template-intro">
          <p className="mg-dialog-meta">{t.templates.sharedIntro}</p>
          <button type="button" disabled={busy} onClick={addFolder}>
            {t.templates.addSharedFolder}
          </button>
        </div>
      );
    }
    return folders.map((list) => {
      const cards = shown(list.templates ?? []);
      // 搜索、筛分类时没有对得上的文件夹整个不列
      if (filtered && list.templates !== null && !list.problem && cards.length === 0) return null;
      return (
        <section
          key={list.folder.id}
          className="mg-template-folder"
          aria-label={list.folder.name}
          aria-busy={list.templates === null}
        >
          {folders.length > 1 ? <h3 title={list.folder.path}>{list.folder.name}</h3> : null}
          {list.templates === null ? (
            <p className="mg-dialog-meta">{t.templates.readingShared}</p>
          ) : null}
          {list.problem ? (
            <p className="mg-template-error" role="alert">
              {list.problem}
            </p>
          ) : null}
          <TemplateGrid
            entries={cards}
            selected={selected}
            busy={busy}
            showCategory
            {...cardActions}
          />
          {list.truncated ? <p className="mg-dialog-meta">{t.templates.sharedTruncated}</p> : null}
          {list.templates?.length === 0 && !list.problem ? (
            <p className="mg-dialog-meta">{t.templates.sharedEmpty}</p>
          ) : null}
        </section>
      );
    });
  }

  return (
    <TemplateDialog
      title={variant === 'library' ? t.templates.libraryTitle : t.templates.newTitle}
      busy={busy}
      close={onClose}
      className={
        variant === 'library'
          ? 'mg-template-browser mg-library-dialog'
          : 'mg-template-browser mg-new-dialog'
      }
      dialogRef={dialog}
      closeLabel={variant === 'library' ? t.templates.close : undefined}
      onCancel={cancelMenu}
      onKeyDown={onKeyDown}
      drop={drop.handlers}
    >
      <form
        noValidate
        onPointerDownCapture={touch}
        onChangeCapture={touch}
        onKeyDownCapture={(event) => {
          if (!event.repeat && !MODIFIER_KEYS.has(event.key)) touch();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (variant === 'new' && source) create(source);
        }}
      >
        <div className="mg-new-body">
          <div
            className="mg-new-groups"
            role="radiogroup"
            aria-label={variant === 'library' ? t.templates.libraryTitle : t.templates.sources}
          >
            {groups.map((id) => (
              <label key={id} className="mg-new-group">
                <input
                  type="radio"
                  name={`${ids}-group`}
                  value={id}
                  checked={group === id}
                  disabled={busy}
                  onChange={() => {
                    setGroup(id);
                    setMenu(null);
                    setProblem(null);
                  }}
                />
                <span>{t.templates.groups[id]}</span>
              </label>
            ))}
          </div>
          <div className="mg-new-pane" ref={pane}>
            {group === 'blank' ? (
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
                {group === 'recent' ? null : group === 'builtin' ? (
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
                        setPicks((all) => ({ ...all, [group]: null }));
                      }}
                    />
                    <select
                      aria-label={t.templates.categoryFilter}
                      disabled={busy}
                      value={category}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setCategories((all) => ({ ...all, [group]: value }));
                        setPicks((all) => ({ ...all, [group]: null }));
                      }}
                    >
                      <option value="">{t.templates.allCategories}</option>
                      {categoryOptions.map((item) => (
                        <option key={item} value={item}>
                          {item}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div
                  className="mg-template-choices"
                  aria-busy={(group !== 'shared' && entries === null) || busy}
                >
                  {group === 'shared' ? (
                    sharedPane()
                  ) : (
                    <>
                      <TemplateGrid
                        entries={visible}
                        selected={selected}
                        busy={busy}
                        showCategory={group !== 'builtin'}
                        {...cardActions}
                      />
                      {entries === null ? (
                        <p className="mg-dialog-meta">{t.templates.loading}</p>
                      ) : null}
                      {group === 'builtin' && entries !== null && builtinEntries.length === 0 ? (
                        <p className="mg-dialog-meta">{t.templates.builtinUnavailable}</p>
                      ) : null}
                      {group === 'mine' &&
                      entries !== null &&
                      myEntries.length === 0 &&
                      !catalog.listProblem ? (
                        <p className="mg-dialog-meta">{t.templates.noTemplates}</p>
                      ) : null}
                    </>
                  )}
                  {filtered && visible.length === 0 && groupEntries.length > 0 ? (
                    <p className="mg-dialog-meta">{t.templates.noMatches}</p>
                  ) : null}
                </div>
              </>
            )}
          </div>
        </div>
        {failures ? (
          <div className="mg-template-failures" role="alert">
            <p>{format(t.templates.importFailed, { n: failures.length })}</p>
            <ul>
              {failures.map((failure, index) => (
                <li key={index}>
                  {failure.name === ''
                    ? failure.message
                    : format(t.templates.importFailedLine, {
                        name: failure.name,
                        reason: failure.message,
                      })}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {shownProblem ? (
          <p className="mg-template-error" role="alert">
            {shownProblem}
          </p>
        ) : null}
        {variant === 'new' ? (
          <footer className="mg-dialog-actions mg-template-actions">
            <button type="button" disabled={busy} onClick={onClose}>
              {t.templates.cancel}
            </button>
            <button type="submit" className="mg-primary" disabled={busy || source === null}>
              {t.templates.create}
            </button>
          </footer>
        ) : (
          <footer className="mg-dialog-actions mg-library-actions">
            <button type="button" disabled={busy || !library} onClick={importFiles}>
              {t.templates.importTemplates}
            </button>
            <span className="mg-library-actions-group">
              <button
                type="button"
                className="mg-primary"
                disabled={busy || !actionable || Boolean(actionable.problem)}
                title={createReason}
                onClick={() => actionable && createFrom(actionable)}
              >
                {t.templates.createFromTemplate}
              </button>
              <button
                type="button"
                disabled={busy || !actionable || Boolean(actionable.problem)}
                title={editReason}
                onClick={() => actionable && edit(actionable)}
              >
                {t.templates.edit}
              </button>
              <button
                type="button"
                disabled={busy || !actionable}
                title={unpicked}
                onClick={(event) => actionable && openSub('name', actionable, event.currentTarget)}
              >
                {t.templates.rename}
              </button>
              <button
                type="button"
                disabled={busy || !actionable}
                title={unpicked}
                onClick={(event) => actionable && exportEntry(actionable, event.currentTarget)}
              >
                {t.templates.exportTemplate}
              </button>
              <button
                type="button"
                disabled={busy || !actionable}
                title={unpicked}
                onClick={(event) =>
                  actionable && openSub('delete', actionable, event.currentTarget)
                }
              >
                {t.templates.remove}
              </button>
            </span>
          </footer>
        )}
      </form>
      {drop.active ? (
        <div className="mg-template-drop" role="status">
          <div>{t.templates.dropHint}</div>
        </div>
      ) : null}
      {menu && menuEntry ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={format(t.templates.menuLabel, { name: menuEntry.name })}
          opener={menu.opener}
          onClose={() => setMenu(null)}
          className="mg-template-menu"
          container={dialog.current}
        >
          <ContextMenuItem
            label={t.templates.createFromTemplate}
            disabled={Boolean(menuEntry.problem)}
            title={menuEntry.problem ?? undefined}
            onSelect={() => {
              setMenu(null);
              createFrom(menuEntry);
            }}
          />
          <ContextMenuItem
            label={t.templates.edit}
            disabled={Boolean(menuEntry.problem)}
            title={menuEntry.problem ?? undefined}
            onSelect={() => {
              setMenu(null);
              edit(menuEntry);
            }}
          />
          <ContextMenuItem
            label={t.templates.rename}
            onSelect={() => openSub('name', menuEntry, menu.opener)}
          />
          <ContextMenuItem
            label={t.templates.exportTemplate}
            onSelect={() => {
              setMenu(null);
              exportEntry(menuEntry, menu.opener);
            }}
          />
          <ContextMenuItem
            label={t.templates.remove}
            onSelect={() => openSub('delete', menuEntry, menu.opener)}
          />
        </ContextMenu>
      ) : null}
      {sub?.kind === 'name' && library ? (
        <TemplateNameDialog
          library={library}
          entry={sub.entry}
          categories={categoriesOf(
            sub.entry.folder === null
              ? myEntries
              : sharedEntries.filter((entry) => entry.folder === sub.entry.folder),
          )}
          onDone={(updated) => renamed(sub.entry, updated)}
          onClose={() => setSub(null)}
        />
      ) : null}
      {sub?.kind === 'delete' && library ? (
        <TemplateDeleteDialog
          library={library}
          entry={sub.entry}
          onDone={() => removed(sub.entry)}
          onClose={() => setSub(null)}
        />
      ) : null}
    </TemplateDialog>
  );
}

/** 名称、分类里有搜的字（`search` 已经小写）；搜“套打”找得到套打模板。`category` 是空串时不按分类筛。 */
function matches(entry: TemplateEntry, search: string, category: string): boolean {
  if (category !== '' && entry.category !== category) return false;
  return (
    search === '' ||
    entry.name.toLowerCase().includes(search) ||
    entry.category.toLowerCase().includes(search) ||
    (entry.overlay && t.templates.overlayTag.includes(search))
  );
}

/**
 * 焦点回到原来的元素；它没了、不能点了（删掉的卡片、改了编号的共享模板、灰掉的按钮）就给这份模板的卡片，卡片也
 * 没了给第一张卡片。
 */
function focusBack(root: HTMLElement | null, target: FocusTarget): void {
  const usable = (node: Element | null | undefined): HTMLElement | null =>
    node instanceof HTMLElement && node.isConnected && !(node as HTMLButtonElement).disabled
      ? node
      : null;
  const card = root?.querySelector(`[data-template-id="${target.id}"]`);
  const first = root?.querySelector('.mg-template-card');
  (usable(target.element) ?? usable(card) ?? usable(first) ?? root)?.focus();
}
