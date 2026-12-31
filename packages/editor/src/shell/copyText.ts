import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import { permitted } from '../store/pageAccess';
import type { PermissionTarget } from '../store/pageAccess';

interface CopyMessages {
  /** 写成了以后状态栏说的话 */
  readonly done: string;
  /** 写不进去时的话，`{reason}` 处填原因 */
  readonly failed: string;
}

/**
 * 把文档里的一段纯文字写进系统剪贴板（条码读出来的内容、状态栏上的合计）。这也是这份文档的内容：不许复制的文档
 * 先要权限密码，输对了、`target` 里的东西还在时接着复制。没有剪贴板接口、写不进去时状态栏用黄字说原因。
 */
export function copyDocumentText(
  documentId: string,
  text: string,
  target: PermissionTarget,
  messages: CopyMessages,
): void {
  const again = () => copyDocumentText(documentId, text, target, messages);
  if (!permitted(editorStore, documentId, 'copy', again, target)) return;
  const store = editorStore.getState();
  const failed = (reason: string) =>
    store.setStatusMessage(format(messages.failed, { reason }), 'warning');
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!clipboard) {
    failed(t.ocr.noClipboard);
    return;
  }
  clipboard
    .writeText(text)
    .then(() => store.setStatusMessage(messages.done))
    .catch((error: unknown) => failed(describeError(error)));
}
