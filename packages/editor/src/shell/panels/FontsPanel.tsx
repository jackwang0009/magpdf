import { useEffect, useMemo, useState } from 'react';
import { Icon } from '@magpdf/ui';
import { canvasRegistry } from '../../canvas/canvasController';
import { formatPages, mergeFonts, missingCount, pageToShow } from '../../document/fontList';
import type { FontRow } from '../../document/fontList';
import { format, t } from '../../i18n';
import { editorStore, useEditorStore } from '../../store/editorStore';
import { useEditorHost } from '../editorHost';
import { PanelFrame } from './PanelFrame';
import { useDocumentFonts } from './useDocumentFonts';

/** dockview 给面板的 `api` 里用到的两样：面板现在看不看得见（标签页被别的标签盖住时看不见），以及它变了的通知 */
export interface PanelVisibility {
  readonly isVisible: boolean;
  readonly onDidVisibilityChange: (listener: (event: { readonly isVisible: boolean }) => void) => {
    dispose(): void;
  };
}

/** 面板现在看得见吗。没有 `api`（不在 dockview 里）时一直算看得见 */
function usePanelVisible(api: PanelVisibility | undefined): boolean {
  const [visible, setVisible] = useState(api?.isVisible ?? true);
  useEffect(() => {
    if (!api) return undefined;
    setVisible(api.isVisible);
    const subscription = api.onDidVisibilityChange((event) => setVisible(event.isVisible));
    return () => subscription.dispose();
  }, [api]);
  return api ? visible : true;
}

/**
 * 字体面板（方案 8.5）：列出文档页面内容里用到的字体，一款一行——名字、状态（已嵌入、子集、标准字体、电脑上有、
 * 缺失）、用在哪些页、用了几处。缺失的排在最前面，列表下面说明怎么办。点一行翻到用它的页里离当前页最近的一页。
 *
 * 只有引擎打开的文档查得了；面板开着（标签页看得见）才查，一批一批地问，顶上一行写进度。
 * 文档变了会重新查一遍，旧的列表先留着，不闪成空的。
 */
export function FontsPanel({ api }: { readonly api?: PanelVisibility }) {
  const host = useEditorHost();
  const documentId = useEditorStore((state) =>
    state.activeDocumentId && state.documents[state.activeDocumentId]
      ? state.activeDocumentId
      : null,
  );
  const visible = usePanelVisible(api);
  const fonts = useDocumentFonts(
    documentId,
    documentId ? host?.documentEditor(documentId) : undefined,
    visible,
  );
  const pages = fonts?.pages;
  const rows = useMemo(() => (pages ? mergeFonts(pages) : []), [pages]);
  // 点过的那一行（换了文档就不算了）
  const [selected, setSelected] = useState<{ documentId: string; key: string } | null>(null);

  if (!documentId) {
    return (
      <PanelFrame className="mg-fonts-panel">
        <p className="mg-empty">{t.fonts.noDocument}</p>
      </PanelFrame>
    );
  }
  if (!fonts) {
    return (
      <PanelFrame className="mg-fonts-panel">
        <p className="mg-empty mg-fonts-unavailable">{t.fonts.unavailable}</p>
      </PanelFrame>
    );
  }

  const missing = missingCount(rows);
  const selectedKey = selected?.documentId === documentId ? selected.key : null;

  const show = (row: FontRow) => {
    setSelected({ documentId, key: row.key });
    const store = editorStore.getState();
    const target = pageToShow(row.pages, store.documents[documentId]?.currentPage ?? 0);
    if (target === null) return;
    store.setCurrentPage(documentId, target);
    canvasRegistry.get(documentId)?.scrollToPage(target);
  };

  const percent =
    fonts.total > 0 ? Math.min(100, Math.round((fonts.scanned / fonts.total) * 100)) : 0;
  const scanningText = format(t.fonts.scanning, { done: fonts.scanned, total: fonts.total });

  return (
    <PanelFrame className="mg-fonts-panel">
      {fonts.status === 'failed' ? (
        <div className="mg-fonts-failed" role="alert">
          <span className="mg-fonts-failed-text" title={fonts.error ?? undefined}>
            {t.fonts.failed}
          </span>
          <button type="button" className="mg-fonts-retry" onClick={fonts.retry}>
            {t.fonts.retry}
          </button>
        </div>
      ) : (
        <>
          {fonts.status === 'scanning' ? (
            <div className="mg-fonts-summary is-scanning" role="status">
              <span className="mg-fonts-summary-text">{scanningText}</span>
              <div
                className="mg-fonts-progress"
                role="progressbar"
                aria-label={scanningText}
                aria-valuemin={0}
                aria-valuemax={fonts.total}
                aria-valuenow={fonts.scanned}
              >
                <div className="mg-fonts-progress-bar" style={{ width: `${percent}%` }} />
              </div>
            </div>
          ) : rows.length > 0 ? (
            <div className="mg-fonts-summary is-done" role="status">
              <span className="mg-fonts-summary-text">
                {format(t.fonts.summary, { count: rows.length })}
              </span>
              {missing > 0 ? (
                <span className="mg-fonts-summary-missing">
                  {format(t.fonts.summaryMissing, { count: missing })}
                </span>
              ) : null}
            </div>
          ) : (
            <p className="mg-empty mg-fonts-none">{t.fonts.none}</p>
          )}
          {rows.length > 0 ? (
            <ul className="mg-fonts-list" aria-label={t.fonts.list}>
              {rows.map((row) => (
                <li key={row.key} className="mg-fonts-item">
                  <button
                    type="button"
                    className={`mg-fonts-row is-${row.state}${row.key === selectedKey ? ' is-selected' : ''}`}
                    data-state={row.state}
                    aria-current={row.key === selectedKey ? 'true' : undefined}
                    onClick={() => show(row)}
                    // 外壳在窗口上把 Tab、空格当画布的快捷键（切换面板、临时抓手）拦掉了；焦点在这一行上时
                    // 它们是这一行自己的：Tab 走到下一行，空格和点击一样。不往外传，外壳就收不到
                    onKeyDown={(event) => {
                      if (event.key === 'Tab' || event.key === ' ') event.stopPropagation();
                    }}
                  >
                    <span className="mg-fonts-main">
                      <span className="mg-fonts-name" title={row.label}>
                        {row.label}
                      </span>
                      <span
                        className={`mg-fonts-state is-${row.state}`}
                        title={t.fonts.stateTitle[row.state]}
                      >
                        {row.state === 'missing' ? <Icon name="warning" size={12} /> : null}
                        {t.fonts.state[row.state]}
                      </span>
                    </span>
                    <span className="mg-fonts-usage">
                      {format(t.fonts.usage, { pages: formatPages(row.pages) })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {missing > 0 ? (
            <div className="mg-fonts-notice" role="note">
              <Icon name="warning" size={14} />
              <p>
                {format(missing === 1 ? t.fonts.missingNotice : t.fonts.missingNoticeMany, {
                  count: missing,
                })}
              </p>
            </div>
          ) : null}
        </>
      )}
    </PanelFrame>
  );
}
