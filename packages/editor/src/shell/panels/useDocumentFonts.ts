import type { DocumentFont } from '@magpdf/protocol';
import type { DocumentEditor, PageFontList } from '../../document/documentEditor';
import { RESCAN_DELAY_MS, usePageScan } from './usePageScan';
import type { PageScan, ScanStatus } from './usePageScan';

/** 文档变了之后，等这么久没再变才重新查一遍（连着改的时候不是每改一下就查一遍） */
export const FONT_RESCAN_DELAY_MS = RESCAN_DELAY_MS;

export type FontScanStatus = ScanStatus;

/** 一份文档的字体扫描结果：每一页用到的字体 */
export type DocumentFonts = PageScan<readonly DocumentFont[]>;

const readFonts = (entry: PageFontList) => entry.fonts;

/**
 * 查一份文档里用到的字体（字体面板用）：整份文档一批一批地查，做法见 {@link usePageScan}。没有文档、文档不是引擎
 * 打开的（宿主没给 `documentFonts`）时返回 null。
 */
export function useDocumentFonts(
  documentId: string | null,
  editor: DocumentEditor | undefined,
  active = true,
): DocumentFonts | null {
  const ask = editor?.documentFonts
    ? (pages: readonly number[]) => editor.documentFonts!(pages)
    : undefined;
  return usePageScan(documentId, { ask, read: readFonts }, active);
}
