/**
 * 模板的对话框：新建 PDF（Ctrl+N）、模板库（文件 > 管理模板…）、存储为模板。新建和模板库是 `TemplateBrowserDialog`
 * 的两种样子。
 */
import { useEffect, useId, useState } from 'react';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type {
  StoredTemplate,
  TemplateEntry,
  TemplateFolder,
  TemplateHost,
  TemplateImportResult,
} from './editorHost';
import { TemplateBrowserDialog } from './TemplateBrowserDialog';
import type { TemplateGroup } from './TemplateBrowserDialog';
import { categoriesOf } from './templateCatalog';
import { TemplateChecks } from './TemplateChecks';
import { TemplateDialog } from './TemplateDialog';

/**
 * 新建 PDF（Ctrl+N，《交互设计》6.1）：左边是分组，右边是这一组的内容。“空白文档”选纸张尺寸（预设或自定义）、方向、
 * 页数；“内置模板”选软件自带的标签模板；“我的模板”“共享模板”搜索、按分类筛、选一份。Enter 新建，Esc 关闭，“新建”在
 * 这一组还没选好（纸张填错了、没选模板）时不能点。从内置模板、套打模板新建成功后，在状态栏说一句接下来怎么做、要注意
 * 什么（`setStatusMessage`）。
 */
export function NewPdfDialog(props: {
  readonly templates: TemplateHost;
  /** 在状态栏上说一句话（不带警告的颜色） */
  readonly setStatusMessage: (text: string) => void;
  readonly onClose: () => void;
  /** 从套打模板新建好了（对话框已经关掉）：切到“填写” */
  readonly onOverlayCreated?: () => void;
  /** 打开时选在哪一组（“从模板新建…”选在“我的模板”） */
  readonly initialGroup?: TemplateGroup | undefined;
}) {
  return <TemplateBrowserDialog variant="new" {...props} />;
}

/**
 * 模板库（《交互设计》6.1）：管理“我的模板”和“共享模板”。宿主能管理模板（`TemplateHost.library`）时才开得出来。
 */
export function TemplateLibraryDialog(props: {
  readonly templates: TemplateHost;
  readonly setStatusMessage: (text: string) => void;
  readonly onClose: () => void;
  /** 从套打模板新建好了（对话框已经关掉）：切到“填写” */
  readonly onOverlayCreated?: () => void;
  /** 从菜单“导入模板…”导进来的结果，打开时照导入完的样子处理 */
  readonly initialImport?: TemplateImportResult | undefined;
}) {
  return <TemplateBrowserDialog variant="library" {...props} />;
}

/** 同一处（分类 + 名称）是不是已经有了：名称、分类都不分大小写，没填分类算“未分类”。 */
function findSame(
  entries: readonly TemplateEntry[],
  name: string,
  category: string,
): TemplateEntry | undefined {
  const key = (text: string) => text.trim().toLowerCase();
  const wanted = key(name);
  if (wanted === '') return undefined;
  const wantedCategory = key(category) || t.templates.uncategorized;
  return entries.find(
    (entry) => key(entry.name) === wanted && key(entry.category) === wantedCategory,
  );
}

/**
 * 存储为模板：名称、分类（能挑已有的，也能填新的）；有共享文件夹时多一项“存到”。同一处已经有同名同分类的，写一句
 * “已经有「X」了”，勾上“换掉原来的”才能存。字段下面的检查见 {@link TemplateChecks}。
 */
export function StoreTemplateDialog({
  templates,
  documentId,
  suggestedName,
  initialFolder = null,
  onStored,
  onClose,
}: {
  readonly templates: TemplateHost;
  readonly documentId: string;
  readonly suggestedName: string;
  /** 默认存到哪里：上次选的共享文件夹编号；null 是“我的模板” */
  readonly initialFolder?: string | null | undefined;
  /** `folder` 是存到了哪里（下次默认还是它） */
  readonly onStored: (entry: StoredTemplate, folder: string | null) => void;
  readonly onClose: () => void;
}) {
  const ids = useId();
  const { library } = templates;
  const [name, setName] = useState(suggestedName.slice(0, 100));
  const [category, setCategory] = useState('');
  /** null：还在读 */
  const [folders, setFolders] = useState<readonly TemplateFolder[] | null>(library ? null : []);
  const [chosenFolder, setChosenFolder] = useState(initialFolder);
  /** 各个地方已经有的模板：键是共享文件夹编号，空串是“我的模板” */
  const [existing, setExisting] = useState<Readonly<Record<string, readonly TemplateEntry[]>>>({});
  /** 勾了“换掉原来的”时换的是哪一份：名称、分类改了以后要重新勾 */
  const [replaceId, setReplaceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // 选着的文件夹不在了（偏好设置里移除了）：回到“我的模板”
  const folder = folders?.some((item) => item.id === chosenFolder) ? chosenFolder : null;
  const place = folder ?? '';
  const known = existing[place];
  const duplicate = findSame(known ?? [], name, category);
  const replacing = duplicate !== undefined && replaceId === duplicate.id;
  const blocked =
    !name.trim() || folders === null || (duplicate !== undefined && !replacing) || busy;

  useEffect(() => {
    if (!library) return undefined;
    let alive = true;
    void library.folders().then(
      (found) => {
        if (alive) setFolders(found);
      },
      (error: unknown) => {
        if (!alive) return;
        setFolders([]);
        setProblem(describeError(error));
      },
    );
    return () => {
      alive = false;
    };
  }, [library]);

  // 读选中的那个地方有哪些模板（查重名、给分类下拉）
  const ready = folders !== null;
  const loaded = known !== undefined;
  useEffect(() => {
    if (!ready || loaded) return undefined;
    let alive = true;
    const list =
      folder === null || !library
        ? templates.list().then((items) => items.filter((item) => !item.builtin))
        : library.sharedList(folder).then((result) => result.templates);
    void list.then(
      (items) => {
        if (alive) setExisting((all) => ({ ...all, [folder ?? '']: items }));
      },
      // 读不出来时查不了重名，存的时候主进程会说
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [templates, library, folder, ready, loaded]);

  async function store() {
    if (blocked) return;
    setBusy(true);
    setProblem(null);
    try {
      const entry = await templates.store(documentId, name.trim(), category.trim(), {
        folder,
        replace: replacing,
      });
      onStored(entry, folder);
    } catch (error) {
      setProblem(describeError(error));
      // 可能是别人刚存进来一份同名的：重新读一遍
      setExisting((all) => Object.fromEntries(Object.entries(all).filter(([id]) => id !== place)));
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
              aria-describedby={duplicate ? `${ids}-exists` : undefined}
            />
          </label>
          {duplicate ? (
            <div className="mg-template-exists">
              <p id={`${ids}-exists`} role="status">
                {format(t.templates.exists, { name: duplicate.name })}
              </p>
              <label className="mg-template-replace">
                <input
                  type="checkbox"
                  checked={replacing}
                  disabled={busy}
                  onChange={(event) =>
                    setReplaceId(event.currentTarget.checked ? duplicate.id : null)
                  }
                />
                <span>{t.templates.replace}</span>
              </label>
            </div>
          ) : null}
          <label>
            <span>{t.templates.category}</span>
            <input
              value={category}
              maxLength={60}
              list={`${ids}-categories`}
              onChange={(event) => setCategory(event.currentTarget.value)}
              disabled={busy}
            />
          </label>
          <datalist id={`${ids}-categories`}>
            {categoriesOf(known ?? []).map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
          {folders && folders.length > 0 ? (
            <label>
              <span>{t.templates.destination}</span>
              <select
                value={folder ?? ''}
                disabled={busy}
                onChange={(event) => setChosenFolder(event.currentTarget.value || null)}
              >
                <option value="">{t.templates.destinationMine}</option>
                {folders.map((item) => (
                  <option key={item.id} value={item.id} title={item.path}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
        <TemplateChecks documentId={documentId} />
        {problem ? (
          <p className="mg-template-error" role="alert">
            {problem}
          </p>
        ) : null}
        <footer className="mg-dialog-actions mg-template-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t.templates.cancel}
          </button>
          <button type="submit" className="mg-primary" disabled={blocked}>
            {t.templates.save}
          </button>
        </footer>
      </form>
    </TemplateDialog>
  );
}
