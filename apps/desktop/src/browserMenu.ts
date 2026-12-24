import { isTextInputTarget } from '@magpdf/editor';

/**
 * 拦下浏览器自己的右键菜单：里面有“刷新”“另存为”“打印”，点了是对整个界面做的，不是对文档。软件自己的右键菜单
 * （画布、图层、页面、模板）各自弹各自的，不受影响。输入框里留着浏览器的：剪切、复制、粘贴要用。
 */
export function blockBrowserMenu(target: EventTarget): () => void {
  const onContextMenu = (event: Event) => {
    if (!isTextInputTarget(event.target)) event.preventDefault();
  };
  target.addEventListener('contextmenu', onContextMenu);
  return () => target.removeEventListener('contextmenu', onContextMenu);
}
