/**
 * “存储为模板”对话框里的检查（方案 10.3，《交互设计》6.2）：对话框开着就把整份文档一批一批地查，关了就停
 * （{@link usePageScan}），查到的说成几行见 `templateCheckRows`。查的过程不改文档、不出撤销记录、不跳页，
 * 只有「识别这几页」动识别结果。
 */
import { useState } from 'react';
import { scanBatches } from '../document/fontList';
import { isEngineRestarted } from '../engine/transport';
import { editorStore, useEditorStore } from '../store/editorStore';
import { addBlockedOnPages } from '../store/pageAccess';
import { useEditorHost } from './editorHost';
import { usePageScan } from './panels/usePageScan';
import { fontsRow, locksRow, pagesRow, scanRow } from './templateCheckRows';
import type { CheckRow, ScanRow } from './templateCheckRows';

/** 保真校验一批问几页：校验在引擎画页面的那个线程上做，一页十几到几十毫秒，一批太多画布会顿一下 */
export const FIDELITY_BATCH = 8;

export interface TemplateChecksState {
  /** 能查的几行，按页面、扫描页、字体、锁定的顺序；宿主一项都不支持时是空的 */
  readonly rows: readonly (CheckRow | ScanRow)[];
  /** 「识别这几页」 */
  readonly recognize: () => void;
}

export function useTemplateChecks(documentId: string): TemplateChecksState {
  const host = useEditorHost();
  const editor = host?.documentEditor(documentId);
  const document = useEditorStore((s) => s.documents[documentId]);
  const writeOnSave = useEditorStore((s) => s.settings.ocrWriteOnSave);
  // 引擎重启恢复以后 `colorEpoch` 加一（只有那时加）：换了引擎，旧结果作废、马上重新查
  const epoch = document?.colorEpoch ?? 0;
  const [requested, setRequested] = useState<readonly number[]>([]);

  const fidelity = usePageScan(documentId, {
    ask: holding(documentId, editor?.checkFidelity?.bind(editor)),
    read: (entry) => entry.editable,
    plan: (total, currentPage) => scanBatches(total, currentPage, FIDELITY_BATCH),
    epoch,
  });
  const fonts = usePageScan(documentId, {
    ask: holding(documentId, editor?.documentFonts?.bind(editor)),
    read: (entry) => entry.fonts,
    epoch,
  });
  const marks = usePageScan(documentId, {
    ask: holding(documentId, editor?.objectMarks?.bind(editor)),
    read: (entry) => entry,
    epoch,
  });

  const scans =
    editor && host?.recognizePage
      ? scanRow({
          auto: document?.ocrAuto,
          results: document?.ocr,
          layered: (page) => marks?.pages.get(page)?.textLayer === true,
          writeOnSave,
          blocked: (pages) => addBlockedOnPages(document, pages),
          requested,
        })
      : null;
  const rows = [
    ...(fidelity ? [pagesRow(fidelity)] : []),
    ...(scans ? [scans] : []),
    ...(fonts ? [fontsRow(fonts)] : []),
    ...(marks ? [locksRow(marks)] : []),
  ];

  const recognize = () => {
    if (!scans || !host?.recognizePage) return;
    const language = editorStore.getState().ocrLanguage;
    setRequested(scans.pending);
    for (const page of scans.pending) void host.recognizePage(documentId, page, language);
  };

  return { rows, recognize };
}

/**
 * 引擎重启打断的、文档关掉以后回来的错不报：一直不回话，那一行停在转圈。引擎恢复以后 `colorEpoch` 变了整轮重新查，
 * 这一批本来就不要了。
 */
function holding<E>(
  documentId: string,
  ask: ((pages: readonly number[]) => Promise<readonly E[]>) | undefined,
): ((pages: readonly number[]) => Promise<readonly E[]>) | undefined {
  if (!ask) return undefined;
  return (pages) =>
    ask(pages).catch((error: unknown) => {
      if (isEngineRestarted(error) || !editorStore.getState().documents[documentId]) {
        return new Promise<never>(() => undefined);
      }
      throw error;
    });
}
