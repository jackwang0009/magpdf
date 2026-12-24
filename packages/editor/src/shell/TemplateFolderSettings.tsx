/**
 * 偏好设置“模板”那一页：共享模板文件夹的清单（《交互设计》6.8）。添加、移除马上生效，不等“确定”，和“清空识别缓存”
 * 一样。
 */
import { useEffect, useRef, useState } from 'react';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { TemplateFolder, TemplateLibraryHost } from './editorHost';

export function TemplateFolderSettings({ library }: { readonly library: TemplateLibraryHost }) {
  /** null：还在读 */
  const [folders, setFolders] = useState<readonly TemplateFolder[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** 换了页、关了对话框以后回来的结果不要了 */
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void library.folders().then(
      (found) => {
        if (alive.current) setFolders(found);
      },
      (error: unknown) => {
        if (!alive.current) return;
        setFolders([]);
        setProblem(describeError(error));
      },
    );
    return () => {
      alive.current = false;
    };
  }, [library]);

  async function change(task: () => Promise<readonly TemplateFolder[] | null>) {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      // 在系统对话框里点了取消时是 null：不变
      const next = await task();
      if (alive.current && next) setFolders(next);
    } catch (error) {
      if (alive.current) setProblem(describeError(error));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <>
      {folders === null ? <p className="mg-preferences-hint">{t.templates.loading}</p> : null}
      {folders && folders.length > 0 ? (
        <ul className="mg-preferences-folders">
          {folders.map((folder) => (
            <li key={folder.id}>
              <span className="mg-preferences-folder-name">{folder.name}</span>
              <span className="mg-preferences-folder-path" title={folder.path}>
                {folder.path}
              </span>
              <button
                type="button"
                aria-label={format(t.templates.removeFolderName, { name: folder.name })}
                disabled={busy}
                onClick={() => void change(() => library.removeFolder(folder.id))}
              >
                {t.templates.removeFolder}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {folders?.length === 0 ? (
        <p className="mg-preferences-hint">{t.templates.noFolders}</p>
      ) : null}
      <div className="mg-preferences-row">
        <button
          type="button"
          disabled={busy || folders === null}
          onClick={() => void change(() => library.addFolder())}
        >
          {t.templates.addFolder}
        </button>
      </div>
      <p className="mg-preferences-hint">{t.templates.folderRemoveHint}</p>
      {problem ? (
        <p className="mg-preferences-hint mg-preferences-problem" role="alert">
          {problem}
        </p>
      ) : null}
    </>
  );
}
