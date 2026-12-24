import { editorStore } from '../store/editorStore';
import type { KeyLike, ShortcutMap } from '../tools/shortcuts';
import { isTypingKey } from '../tools/userShortcuts';

/**
 * 对话框里按 Ctrl+S、Ctrl+P，以及用户给保存、打印设的键（按住不放时会连着来）：对话框的按键不往外传，外壳收不到、
 * 拦不了，不在这里拦的话 WebView2 会弹出它自己的“保存网页”“打印网页”。打字的键不拦。
 */
export function holdsBrowserShortcut(
  event: KeyLike,
  shortcuts: ShortcutMap = editorStore.getState().shortcutMap,
): boolean {
  if ((event.ctrlKey || event.metaKey) && ['s', 'p'].includes(event.key.toLowerCase())) return true;
  if (isTypingKey(event)) return false;
  const command = shortcuts.resolve(event);
  return command === 'file.save' || command === 'file.saveAs' || command === 'file.print';
}
