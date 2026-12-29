/**
 * 外壳这一头的复制、剪切、粘贴（《交互设计》2.2）。
 *
 * - Ctrl+C、Ctrl+X、Ctrl+V 走浏览器的 `copy`、`cut`、`paste` 事件：粘贴时直接读得到系统剪贴板，不弹权限框。输入框、
 *   对话框里和选着页面上的字时不管，还是浏览器自己的复制粘贴。
 * - 菜单、右键菜单和原位粘贴（Ctrl+Shift+V，浏览器给它的事件里只有纯文字）自己读写系统剪贴板。
 */
import { useCallback, useEffect } from 'react';
import type { CanvasController } from '../canvas/canvasController';
import { readClipboardData, writeClipboardData } from '../document/clipboardData';
import type { ClipboardContent } from '../document/clipboardData';
import { refusedForAnnots } from '../store/annots';
import type { ClipboardWriter, PasteMode, PasteTarget } from '../store/clipboard';
import type { EditorStore } from '../store/editorStore';
import { isTextInputTarget } from '../tools/shortcuts';
import { readSystemClipboard, writeSystemClipboard } from './systemClipboard';

export interface ShellClipboard {
  readonly copy: () => void;
  readonly cut: () => void;
  /** `at` 是右键菜单点的地方 */
  readonly paste: (mode: PasteMode, at?: PasteTarget) => void;
}

const DIALOGS = '[role="dialog"], [role="alertdialog"], dialog';

/** 这个事件是冲画布上的对象来的：不在输入框里、不在对话框里，也没开着对话框。 */
function belongsToCanvas(event: Event): boolean {
  if (isTextInputTarget(event.target) || isTextInputTarget(document.activeElement)) return false;
  if (event.target instanceof Element && event.target.closest(DIALOGS)) return false;
  return !document.querySelector('dialog[open], [aria-modal="true"]');
}

/** 页面上选着字（面板、状态栏里的）：复制、剪切的是它。 */
function hasTextSelection(): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.toString());
}

/**
 * 脚本派发的事件（测试）只写进事件自带的数据里，不碰系统剪贴板。要等引擎回话之后才写，数据对象先拿在手里。
 */
function intoEvent(data: DataTransfer | null): ClipboardWriter {
  return (payload) => {
    if (!data) return false;
    writeClipboardData(data, payload);
    return true;
  };
}

export function useClipboard(
  store: EditorStore,
  activeController: () => CanvasController | null,
): ShellClipboard {
  const copy = useCallback(
    () => activeController()?.copySelection(writeSystemClipboard),
    [activeController],
  );
  const cut = useCallback(
    () => activeController()?.cutSelection(writeSystemClipboard),
    [activeController],
  );
  const paste = useCallback(
    (mode: PasteMode, at?: PasteTarget) => {
      const controller = activeController();
      if (!controller) return;
      readSystemClipboard().then(
        (content) => controller.paste(content, mode, at),
        () => {
          // 读不到系统剪贴板（没给权限）：就按本软件最近复制的那一份
          const own: ClipboardContent = {
            token: store.getState().clipboard?.token ?? null,
            images: [],
          };
          controller.paste(own, mode, at);
        },
      );
    },
    [activeController, store],
  );

  useEffect(() => {
    const onCopyOrCut = (event: ClipboardEvent) => {
      if (!belongsToCanvas(event) || hasTextSelection()) return;
      const controller = activeController();
      const { activeDocumentId, documents } = store.getState();
      if (!controller || !activeDocumentId) return;
      // 选中的是批注、表单域：复制、剪切做不了，说一声
      if (refusedForAnnots(store, event.type === 'cut' ? 'edit.cut' : 'edit.copy')) return;
      if (!documents[activeDocumentId]?.selection.length) return;
      const write = event.isTrusted ? writeSystemClipboard : intoEvent(event.clipboardData);
      if (event.type === 'cut') controller.cutSelection(write);
      else controller.copySelection(write);
    };
    const onPaste = (event: ClipboardEvent) => {
      if (!belongsToCanvas(event)) return;
      const controller = activeController();
      if (!controller || !event.clipboardData) return;
      event.preventDefault();
      controller.paste(readClipboardData(event.clipboardData), 'auto');
    };
    document.addEventListener('copy', onCopyOrCut);
    document.addEventListener('cut', onCopyOrCut);
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('copy', onCopyOrCut);
      document.removeEventListener('cut', onCopyOrCut);
      document.removeEventListener('paste', onPaste);
    };
  }, [activeController, store]);

  return { copy, cut, paste };
}
