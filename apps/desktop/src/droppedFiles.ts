import type { DocInfo } from '@magpdf/protocol';
import { t } from '@magpdf/editor';
import type { DroppedFileFailure, DroppedFilesOutcome, HostTemplateImport } from '@magpdf/editor';

/** 主进程回报“拖进窗口的文件打开得怎么样”的 Tauri 事件名（`src-tauri/src/dropped_files.rs` 的 `DROPPED_EVENT`）。 */
export const DROPPED_EVENT = 'files-dropped';

/**
 * 页面发给主进程的消息里唯一的字段（`src-tauri/src/dropped_files.rs` 的 `MESSAGE_KEY`）；值是这一次拖放的编号。
 * 消息本身是个字符串，内容是 `{"magpdfDroppedFiles":编号}`：直接发对象的话，主进程里 wry 先挂的处理器对不是字符串
 * 的消息返回失败，WebView2 就不再把消息交给后面的处理器，主进程收不到。
 */
const MESSAGE_KEY = 'magpdfDroppedFiles';

/** 拖到模板对话框上导入的结果事件名（`src-tauri` 那边和 `files-dropped` 一样收消息、回事件）。 */
export const TEMPLATES_DROPPED_EVENT = 'templates-dropped';

/** 拖进来导入模板的消息里唯一的字段，值是这一次拖放的编号（和 `magpdfDroppedFiles` 一样发字符串）。 */
const TEMPLATES_MESSAGE_KEY = 'magpdfDroppedTemplates';

/** 事件 `files-dropped` 的载荷：和发出去的消息里是同一个 `token`，页面同时拖了几批也对得上。 */
export interface FilesDropped {
  readonly token: number;
  /** 打开了的文档，按拖进来的先后；本来就开着的也在里面 */
  readonly documents: readonly DocInfo[];
  readonly failures: readonly DroppedFileFailure[];
}

/** 事件 `templates-dropped` 的载荷 */
export interface TemplatesDropped extends HostTemplateImport {
  readonly token: number;
}

/** WebView2 页面里的 `chrome.webview`，只写用到的部分。 */
export interface WebView2Messaging {
  /** 把一条消息连同几个 `File` 发给主进程；主进程能从这些 `File` 取到它们在磁盘上的路径 */
  postMessageWithAdditionalObjects?(message: string, additionalObjects: ArrayLike<File>): void;
}

/** {@link createDroppedFilesOpener} 要用的两样外部的东西。 */
export interface DroppedFilesPorts<Dropped = FilesDropped> {
  /** 订阅主进程回结果的事件（`files-dropped` 或者 `templates-dropped`）；订阅生效了才完成 */
  readonly listen: (handler: (dropped: Dropped) => void) => Promise<unknown>;
  /** 页面里的 `chrome.webview`；不在 WebView2 里时没有 */
  readonly webview: () => WebView2Messaging | undefined;
}

/** 当前页面里的 `chrome.webview`。 */
export function pageWebview(): WebView2Messaging | undefined {
  return (window as unknown as { chrome?: { webview?: WebView2Messaging } }).chrome?.webview;
}

/** 一种拖放：消息里用哪个字段、从结果事件里取什么、没有文件时回什么、发不出去时怎么说。 */
interface DropKind<Dropped, Outcome> {
  readonly messageKey: string;
  readonly outcome: (dropped: Dropped) => Outcome;
  readonly empty: Outcome;
  readonly webviewTooOld: string;
  readonly notOnDisk: string;
}

/**
 * 页面里的 `File` 没有路径，所以连同一条带编号的消息发给主进程，由它取出路径；结果按同一个编号从事件回来。同时
 * 拖了几批时各等各的编号，谁先回来谁先完成。
 *
 * 先订阅事件、再发消息：事件在发出之后随时会到。订阅只做一次，一直留着。主进程没有回话时（来源不认识的页面发的
 * 它不理）这一批就一直等着，不会让别的批卡住；这台电脑上的 WebView2 太旧没有发文件的办法时直接拒绝。
 */
function createFileSender<Dropped extends { readonly token: number }, Outcome>(
  ports: DroppedFilesPorts<Dropped>,
  kind: DropKind<Dropped, Outcome>,
): (files: readonly File[]) => Promise<Outcome> {
  let counter = 0;
  const waiting = new Map<number, (outcome: Outcome) => void>();
  let listening: Promise<unknown> | null = null;
  const ensureListening = (): Promise<unknown> => {
    listening ??= ports
      .listen((dropped) => {
        const resolve = waiting.get(dropped.token);
        if (!resolve) return;
        waiting.delete(dropped.token);
        resolve(kind.outcome(dropped));
      })
      .catch((error: unknown) => {
        // 这次没订阅上：下一次拖放再试
        listening = null;
        throw error;
      });
    return listening;
  };

  return async (files) => {
    if (files.length === 0) return kind.empty;
    const webview = ports.webview();
    if (typeof webview?.postMessageWithAdditionalObjects !== 'function') {
      throw new Error(kind.webviewTooOld);
    }
    await ensureListening();
    const token = ++counter;
    return new Promise<Outcome>((resolve, reject) => {
      waiting.set(token, resolve);
      try {
        webview.postMessageWithAdditionalObjects?.(
          JSON.stringify({ [kind.messageKey]: token }),
          files,
        );
      } catch (error) {
        // WebView2 只肯发磁盘上的文件（压缩包里的、网页上的不行），整批都发不出去，抛 TypeError；
        // 它的英文原话不是写给用户看的，换成一句说明，原来的错误放在 cause 里
        waiting.delete(token);
        reject(new Error(kind.notOnDisk, { cause: error }));
      }
    });
  };
}

/**
 * 把拖进窗口的文件交给主进程打开（`EngineSessionOptions.openDroppedFiles`），结果从 `files-dropped` 事件回来。
 */
export function createDroppedFilesOpener(
  ports: DroppedFilesPorts,
): (files: readonly File[]) => Promise<DroppedFilesOutcome> {
  return createFileSender(ports, {
    messageKey: MESSAGE_KEY,
    outcome: ({ documents, failures }): DroppedFilesOutcome => ({ documents, failures }),
    empty: { documents: [], failures: [] },
    webviewTooOld: t.fileDrop.webviewTooOld,
    notOnDisk: t.fileDrop.notOnDisk,
  });
}

/** 把拖到模板对话框上的文件交给主进程导入为模板，结果从 `templates-dropped` 事件回来。 */
export function createDroppedTemplatesImporter(
  ports: DroppedFilesPorts<TemplatesDropped>,
): (files: readonly File[]) => Promise<HostTemplateImport> {
  return createFileSender(ports, {
    messageKey: TEMPLATES_MESSAGE_KEY,
    outcome: ({ imported, failures }): HostTemplateImport => ({ imported, failures }),
    empty: { imported: [], failures: [] },
    webviewTooOld: t.templates.webviewTooOld,
    notOnDisk: t.templates.notOnDisk,
  });
}
