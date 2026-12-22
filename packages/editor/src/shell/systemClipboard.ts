/**
 * 读写系统剪贴板的浏览器接口。按键的复制、剪切、粘贴走 `copy`、`cut`、`paste` 事件（不弹权限框），见外壳；这里是
 * 事件之外的两条路：复制完（引擎回话之后）写进去、菜单里点“粘贴”读出来。
 */
import { markerHtml, readClipboardItems, writeClipboardData } from '../document/clipboardData';
import type { ClipboardContent, ClipboardPayload } from '../document/clipboardData';

/**
 * 写进系统剪贴板，写不进去返回 false。先用 `execCommand('copy')`：不弹权限框，带得上自定义类型；它不行时（引擎
 * 复制得太久，过了用户操作的时限）用异步剪贴板，只带得上 `text/html`（记号在里面）和纯文字。
 */
export async function writeSystemClipboard(payload: ClipboardPayload): Promise<boolean> {
  if (writeByCommand(payload)) return true;
  try {
    const items: Record<string, Blob> = {
      'text/html': new Blob([markerHtml(payload)], { type: 'text/html' }),
    };
    if (payload.text) items['text/plain'] = new Blob([payload.text], { type: 'text/plain' });
    await navigator.clipboard.write([new ClipboardItem(items)]);
    return true;
  } catch {
    return false;
  }
}

/** 发一次 `copy` 命令，在它的事件里写。事件不再往下传：外壳听 `copy` 事件是为了按键。 */
function writeByCommand(payload: ClipboardPayload): boolean {
  if (typeof document.execCommand !== 'function') return false;
  let written = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    writeClipboardData(event.clipboardData, payload);
    written = true;
  };
  document.addEventListener('copy', onCopy, true);
  try {
    return document.execCommand('copy') && written;
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
}

/** 读系统剪贴板（菜单里点的“粘贴”）。读不到（没有权限、没有这个接口）时拒绝。 */
export async function readSystemClipboard(): Promise<ClipboardContent> {
  return readClipboardItems(await navigator.clipboard.read());
}
