import type { EditorStore } from '../store/editorStore';
import type { WorkspaceStorage } from '../workspace/workspaces';

/** 本地存储里“保存时写入文字层”的键。 */
export const WRITE_ON_SAVE_KEY = 'magpdf.settings.ocr.writeOnSave';

/**
 * 把设置接到本地存储（和工作区布局存在一起）：先读回上次的，之后改了就存。返回取消订阅。
 * 偏好设置和 `settings.json`（《文件私有数据格式规范》9.6）做好之前的过渡，眼下只有“保存时写入文字层”。
 */
export function persistSettings(store: EditorStore, storage: WorkspaceStorage): () => void {
  const saved = storage.getItem(WRITE_ON_SAVE_KEY);
  if (saved === 'true' || saved === 'false') store.getState().setOcrWriteOnSave(saved === 'true');
  return store.subscribe((state, previous) => {
    if (state.ocrWriteOnSave !== previous.ocrWriteOnSave) {
      storage.setItem(WRITE_ON_SAVE_KEY, String(state.ocrWriteOnSave));
    }
  });
}
