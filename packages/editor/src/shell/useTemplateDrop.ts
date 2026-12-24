/**
 * 把 PDF 拖到模板对话框上导入模板（《交互设计》6.1）。在对话框上处理并拦下（`preventDefault`），外壳那一层看到拦下了
 * 就不管，同一次拖放不会又导入又当文档打开（见 `useFileDrop`）。只管带文件的拖动。
 */
import { useState } from 'react';
import type { DragEvent } from 'react';
import type { TemplateDialogDrop } from './TemplateDialog';

function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

/**
 * `onFiles` 不给时这里什么也不接（外壳照“开着对话框”处理，光标是“不能放”）。`blocked`（正忙着、上面叠着小对话框）
 * 时接下事件但不导入，光标是“不能放”。`active`：拖着文件在上面，要显示提示。
 */
export function useTemplateDrop(
  onFiles: ((files: readonly File[]) => void) | undefined,
  blocked: boolean,
): { readonly active: boolean; readonly handlers: TemplateDialogDrop | undefined } {
  const [over, setOver] = useState(false);
  if (!onFiles) return { active: false, handlers: undefined };
  const accept = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = blocked ? 'none' : 'copy';
    setOver(!blocked);
  };
  return {
    active: over && !blocked,
    handlers: {
      onDragEnter: accept,
      onDragOver: accept,
      onDragLeave: (event) => {
        // 在对话框里面从一个元素挪到另一个元素不算离开
        const next = (event.relatedTarget ?? null) as Node | null;
        if (!event.currentTarget.contains(next)) setOver(false);
      },
      onDrop: (event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        setOver(false);
        if (blocked) return;
        const files = Array.from(event.dataTransfer.files);
        if (files.length > 0) onFiles(files);
      },
    },
  };
}
