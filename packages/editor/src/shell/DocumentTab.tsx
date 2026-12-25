import { useEffect, useState } from 'react';
import { Icon } from '@magpdf/ui';
import type { IDockviewPanelHeaderProps, IWatermarkPanelProps } from 'dockview-react';
import { format, t } from '../i18n';
import { useEditorStore } from '../store/editorStore';
import { comboLabel } from '../tools/userShortcuts';
import { DOCUMENTS_GROUP_ID } from '../workspace/workspaceTypes';
import { useEditorHost } from './editorHost';
import { useShellCommands } from './shellContext';
import { StartPage } from './StartPage';

export interface DocumentTabParams {
  readonly documentId: string;
}

/**
 * 文档标签页 28px：标题、未保存标记 `*`、关闭按钮（方案 8.2）；开着的是模板本身时名字前标“模板”（《交互设计》6.1）。
 * dockview 默认标签太宽，这里自己画；高度由主题变量控制。
 */
export function DocumentTab(props: IDockviewPanelHeaderProps<DocumentTabParams>) {
  const documentId = props.params?.documentId;
  const commands = useShellCommands();
  const doc = useEditorStore((s) => (documentId ? s.documents[documentId] : undefined));
  const [active, setActive] = useState(() => props.api.isActive);
  useEffect(() => {
    const sub = props.api.onDidActiveChange((event) => setActive(event.isActive));
    return () => sub.dispose();
  }, [props.api]);
  const title = doc?.snapshot.name ?? t.documents.none;
  return (
    <div className={`mg-doc-tab${active ? ' mg-on' : ''}`} data-testid="doc-tab">
      <span className="mg-doc-tab-icon">
        <Icon name="pages" size={12} />
      </span>
      {doc?.template ? <span className="mg-doc-tab-tag">{t.templates.tag}</span> : null}
      <span className="mg-doc-tab-title">
        {title}
        {doc?.snapshot.dirty ? (
          <span className="mg-doc-tab-dirty">{t.documents.dirtyMark}</span>
        ) : null}
      </span>
      <button
        type="button"
        className="mg-doc-tab-close"
        title={t.documents.closeTab}
        aria-label={`${t.documents.closeTab} ${title}`}
        onClick={(event) => {
          event.stopPropagation();
          // 有没保存的修改要先问，所以交给外壳关，不直接关面板
          if (documentId) commands.closeDocument(documentId);
          else props.api.close();
        }}
      >
        <Icon name="close" size={11} />
      </button>
    </div>
  );
}

/**
 * 分组里没有面板时显示的东西。文档区一份文档也没开时是启动页（接着宿主时），偏好设置里关掉了启动页的只有一行怎么打开
 * 文档；别的空分组、网页原型还是一句话。
 */
export function DocumentsWatermark(props: IWatermarkPanelProps) {
  const host = useEditorHost();
  const noDocuments = useEditorStore((s) => s.documentOrder.length === 0);
  const startPage = useEditorStore((s) => s.settings.startPage);
  if (host && noDocuments && props.group?.id === DOCUMENTS_GROUP_ID) {
    return startPage ? <StartPage /> : <OpenHint />;
  }
  return <div className="mg-watermark">{t.documents.none}</div>;
}

/** 关掉启动页以后的那一行：拖进来，或者按打开的快捷键（没有快捷键时说菜单）。 */
function OpenHint() {
  const combo = useEditorStore((s) => s.shortcutMap.comboFor('file.open'));
  return (
    <div className="mg-watermark mg-watermark-hint">
      {combo
        ? format(t.start.hiddenHint, {
            key: comboLabel(combo)
              .split(/\+(?=.)/)
              .join(' + '),
          })
        : t.start.hiddenHintNoKey}
    </div>
  );
}
