import { t } from '../i18n';

/**
 * 拖着可以打开的文件在窗口上方时，盖在整个窗口上的提示（`useFileDrop` 决定什么时候显示）。
 * 不接鼠标：它在拖动的下面还有窗口里的元素，拖动的事件要照常发给它们。
 */
export function FileDropOverlay() {
  return (
    <div className="mg-file-drop" role="status">
      <div className="mg-file-drop-card">{t.fileDrop.release}</div>
    </div>
  );
}
