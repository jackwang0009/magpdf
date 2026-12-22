import { useState } from 'react';
import type { PageColorList, UsedColorInfo } from '../../document/colors';
import type { DocumentEditor } from '../../document/documentEditor';
import { scanBatches } from '../../document/fontList';
import { useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { usePageScan } from './usePageScan';
import type { PageScan } from './usePageScan';

/** 页数超过这么多时，先只收集前面这么多页和当前页 */
export const COLOR_FIRST_PAGES = 50;

export interface DocumentColors extends PageScan<readonly UsedColorInfo[]> {
  /** 还没收集整份文档（页数多时） */
  readonly partial: boolean;
  readonly collectRest: () => void;
}

/**
 * 收集文档颜色要问哪几批页：一批 20 页，从当前页所在的那一批开始、再往后、再回头。`all` 为假且页数超过
 * {@link COLOR_FIRST_PAGES} 时只要前面那些页和当前页。
 */
export function colorBatches(total: number, currentPage: number, all: boolean): number[][] {
  if (all || total <= COLOR_FIRST_PAGES) return scanBatches(total, currentPage);
  const pages = Array.from({ length: COLOR_FIRST_PAGES }, (_, i) => i);
  if (currentPage >= COLOR_FIRST_PAGES && currentPage < total) pages.push(currentPage);
  return scanBatches(pages.length, Math.max(0, pages.indexOf(currentPage))).map((batch) =>
    batch.map((i) => pages[i]!),
  );
}

/** 页面的内容换了修订号就跟着换；模拟文档没有修订号，按文档版本。 */
function pageStamp(document: DocumentState, page: number): string {
  const snapshot = document.snapshot;
  return String(snapshot.pages[page]?.revision ?? `v${snapshot.version}`);
}

const readColors = (entry: PageColorList) => entry.colors;

/**
 * 文档里路径、文字用到的颜色（颜色面板用）。和字体一样一批一批地查（{@link usePageScan}），改过以后只重新问变了的页；
 * 页数多时先收集前 50 页和当前页，`collectRest` 收集其余的。文档不是引擎打开的返回 null。
 */
export function useDocumentColors(
  documentId: string | null,
  editor: DocumentEditor | undefined,
  active: boolean,
): DocumentColors | null {
  const currentPage = useEditorStore((s) =>
    documentId ? (s.documents[documentId]?.currentPage ?? 0) : 0,
  );
  const pageCount = useEditorStore((s) =>
    documentId ? (s.documents[documentId]?.snapshot.pages.length ?? 0) : 0,
  );
  const epoch = useEditorStore((s) =>
    documentId ? (s.documents[documentId]?.colorEpoch ?? 0) : 0,
  );
  /** 要收集整份文档的是哪一份 */
  const [expanded, setExpanded] = useState<string | null>(null);
  const all = documentId !== null && expanded === documentId;
  const partial = !all && pageCount > COLOR_FIRST_PAGES;
  const ask = editor?.documentColors
    ? (pages: readonly number[]) => editor.documentColors!(pages)
    : undefined;
  const scan = usePageScan(
    documentId,
    {
      ask,
      read: readColors,
      plan: (total, page) => colorBatches(total, page, all),
      stampOf: pageStamp,
      epoch,
      // 只收集了一部分时，翻到没收集的页要补上
      trigger: partial && currentPage >= COLOR_FIRST_PAGES ? `page${currentPage}` : '',
    },
    active,
  );
  if (!scan) return null;
  return {
    ...scan,
    partial,
    collectRest: () => {
      setExpanded(documentId);
      scan.retry();
    },
  };
}
