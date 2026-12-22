import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/**
 * 模态对话框的开和关：挂上时 `showModal`，卸载时关掉。`busy`（手上的事不能打断）时对话框不能关：连按 Esc 时浏览器
 * 会不理 `cancel` 上的 preventDefault 直接关掉，所以 Esc 在 keydown 上就拦住（这时按钮都禁用了，焦点可能不在对话框里
 * 的控件上，按键不经过对话框，所以在窗口上拦）；万一还是关了，马上再打开。按一次 Esc 的 `cancel` 事件由对话框自己处理。
 */
export function useModalDialog(dialog: RefObject<HTMLDialogElement | null>, busy: boolean): void {
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, [dialog]);

  const busyNow = useRef(false);
  busyNow.current = busy;
  useEffect(() => {
    if (!busy) return undefined;
    const hold = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault();
    };
    window.addEventListener('keydown', hold, true);
    return () => window.removeEventListener('keydown', hold, true);
  }, [busy]);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return undefined;
    const reopen = () => {
      if (busyNow.current && node.isConnected && !node.open) node.showModal();
    };
    node.addEventListener('close', reopen);
    return () => node.removeEventListener('close', reopen);
  }, [dialog]);
}
