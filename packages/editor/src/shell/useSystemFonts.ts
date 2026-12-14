import type { SystemFont } from '@magpdf/protocol';
import { useCallback, useEffect, useState } from 'react';
import { MOCK_FONTS } from '../document/mockFonts';
import { useEditorStore } from '../store/editorStore';
import { useEditorHost } from './editorHost';

/** 系统字体列表现在是什么情形：正在读、读到了、读不到。 */
export interface SystemFonts {
  readonly status: 'loading' | 'ready' | 'failed';
  /** 引擎排好的顺序（有汉字的在前），不要再排；还没读到、读不到时是空的 */
  readonly fonts: readonly SystemFont[];
  /** 读不到之后再问一次（再打开字体下拉时调） */
  readonly retry: () => void;
}

type Loaded = Pick<SystemFonts, 'status' | 'fonts'>;

/**
 * 字体下拉、字符面板要用的系统字体列表。引擎打开的文档向引擎问（每个引擎会话只问一次，缓存在会话里），
 * 模拟文档（没有宿主、或者修改入口不会问字体）用一份写死的小列表。问不到时 `status` 是 `failed`，
 * 面板照常显示，字体下拉里只有“自动”和现在的值。
 */
export function useSystemFonts(): SystemFonts {
  const host = useEditorHost();
  const documentId = useEditorStore((state) => state.activeDocumentId);
  const editor = documentId ? host?.documentEditor(documentId) : undefined;
  const asksEngine = editor?.listFonts !== undefined;
  const [asked, setAsked] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading', fonts: [] });

  useEffect(() => {
    if (!editor?.listFonts) return undefined;
    let current = true;
    editor.listFonts().then(
      (fonts) => {
        if (current) setLoaded({ status: 'ready', fonts });
      },
      (error: unknown) => {
        console.error('读系统字体失败', error);
        if (current) setLoaded({ status: 'failed', fonts: [] });
      },
    );
    return () => {
      current = false;
    };
  }, [editor, asked]);

  const retry = useCallback(() => {
    setLoaded({ status: 'loading', fonts: [] });
    setAsked((count) => count + 1);
  }, []);

  return asksEngine ? { ...loaded, retry } : { status: 'ready', fonts: MOCK_FONTS, retry };
}
