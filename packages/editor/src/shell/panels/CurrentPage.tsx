import { useContext } from 'react';
import { format, t } from '../../i18n';
import { editorStore, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { overlayOnlyDetail } from '../DocumentBanner';
import { ShellContext } from '../shellContext';
import { pageFacts, pageSizeText } from './pageFacts';

/** 宽、高差不到半个点算正方形 */
function orientation(width: number, height: number): keyof typeof t.properties.orientations {
  if (Math.abs(width - height) < 0.5) return 'square';
  return width > height ? 'landscape' : 'portrait';
}

/**
 * 属性面板没选中对象时写当前页：第几页、尺寸、方向、几个对象；只能查看、只能往上添加、扫描页另写一行。
 * “页面属性…”打开信息面板的“页面”那一节（和画布右键的“页面属性”一样）。
 */
export function CurrentPage({ doc }: { readonly doc: DocumentState }) {
  const unit = useEditorStore((s) => s.settings.unit);
  const commands = useContext(ShellContext);
  const page = doc.snapshot.pages[doc.currentPage];
  if (!page) return null;
  const facts = pageFacts(doc, page);
  const title = format(t.properties.pageTitle, {
    n: page.index + 1,
    total: doc.snapshot.pages.length,
  });
  const openPageProperties = () => {
    commands?.openPanel('info');
    editorStore.getState().requestPageInfo();
  };
  return (
    <section className="mg-current-page" aria-label={title}>
      <h3 className="mg-panel-caption">{title}</h3>
      <dl className="mg-info-grid">
        <dt>{t.info.pageSize}</dt>
        <dd>{pageSizeText(page, unit, false)}</dd>
        <dt>{t.properties.orientation}</dt>
        <dd>{t.properties.orientations[orientation(page.width, page.height)]}</dd>
        <dt>{t.info.objects}</dt>
        <dd>
          {facts.objects === null
            ? t.info.objectsListing
            : format(t.info.objectCount, { n: facts.objects })}
        </dd>
      </dl>
      {facts.reason !== null ? (
        <p className="mg-info-note" title={overlayOnlyDetail([page])}>
          {facts.reason}
        </p>
      ) : null}
      {facts.scan ? <p className="mg-info-note">{t.info.scanKinds[facts.scan]}</p> : null}
      {commands ? (
        <button type="button" className="mg-link-button" onClick={openPageProperties}>
          {t.properties.pageProperties}
        </button>
      ) : null}
    </section>
  );
}
