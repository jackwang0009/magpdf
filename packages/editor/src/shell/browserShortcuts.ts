/**
 * 对话框里按 Ctrl+S、Ctrl+P（按住不放时会连着来）：对话框的按键不往外传，外壳收不到、拦不了，不在这里拦的话
 * WebView2 会弹出它自己的“保存网页”“打印网页”。
 */
export function holdsBrowserShortcut(event: {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly key: string;
}): boolean {
  return (event.ctrlKey || event.metaKey) && ['s', 'p'].includes(event.key.toLowerCase());
}
