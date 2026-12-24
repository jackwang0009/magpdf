import { useEffect, useMemo, useState } from 'react';
import { Icon } from '@magpdf/ui';
import { canvasRegistry } from '../canvas/canvasController';
import { format, t } from '../i18n';
import { editorStore, useEditorStore } from '../store/editorStore';
import { documentRestriction } from '../store/pageAccess';
import { pageList, turnedPages } from '../store/tilt';
import { useEditorHost } from './editorHost';
import { pageAbilities, turnPages } from './pageActions';

/**
 * 认出有放倒的扫描页时，文档顶部说一声（《交互设计》9.1）。识别还在进行时只改这一条里的字，条不重新冒出来。点
 * 「全部转正」把这些页都转正；点「不用」，这份文档这次打开期间不再出。读屏只在第一次出现时念一次。
 */
export function TiltBanner({ documentId }: { readonly documentId: string }) {
  const host = useEditorHost();
  const ocr = useEditorStore((state) => state.documents[documentId]?.ocr);
  const hint = useEditorStore((state) => state.documents[documentId]?.turnHint);
  const blocked = useEditorStore((state) =>
    documentRestriction(state.documents[documentId], 'assemble'),
  );
  const pages = useMemo(() => turnedPages(ocr), [ocr]);
  const visible = hint !== 'dismissed' && pages.length > 0 && pageAbilities(host, documentId).turn;
  const message = visible ? format(t.tilt.banner, { pages: pageList(pages) }) : '';
  // 读屏念的另放一处、只填一次：条上的字每认出一页就变，念不过来
  const [spoken, setSpoken] = useState('');
  useEffect(() => {
    if (!visible) {
      setSpoken('');
    } else if (hint === undefined) {
      setSpoken(message);
      editorStore.getState().setTurnHint(documentId, 'shown');
    }
  }, [visible, hint, message, documentId]);

  const turnAll = () =>
    turnPages(
      {
        host,
        documentId,
        scrollToPage: (index) => canvasRegistry.get(documentId)?.scrollToPage(index),
      },
      pages,
    );

  return (
    <>
      <span className="mg-visually-hidden" role="status">
        {spoken}
      </span>
      {visible ? (
        <div className="mg-doc-banner mg-tilt-banner">
          <Icon name="info" size={14} />
          <span className="mg-tilt-banner-text" title={message}>
            {message}
          </span>
          <button
            type="button"
            className="mg-option-button"
            disabled={blocked !== null}
            title={blocked ?? undefined}
            onClick={turnAll}
          >
            {t.tilt.turnAll}
          </button>
          <button
            type="button"
            className="mg-option-button"
            onClick={() => editorStore.getState().setTurnHint(documentId, 'dismissed')}
          >
            {t.tilt.dismiss}
          </button>
        </div>
      ) : null}
    </>
  );
}
