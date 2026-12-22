import { useEffect, useRef, useState } from 'react';
import { colorKey } from '../../document/colors';
import type { AppColor, ObjectColorInfo } from '../../document/colors';
import type { DocumentEditor } from '../../document/documentEditor';

/** 改着数值时攒这么久再问引擎看到的颜色（最后一次的结果算数） */
export const SHOW_COLOR_DELAY_MS = 120;

export interface SelectionColors {
  /** 和选中对象一一对应；还没读到（刚换了选区）时是 null */
  readonly colors: readonly ObjectColorInfo[] | null;
  /** 改了以后先显示新的值 */
  readonly show: (change: (info: ObjectColorInfo) => ObjectColorInfo) => void;
  /** 引擎没改成时重新读回原来的 */
  readonly reload: () => void;
}

/**
 * 读几个对象的原色（`color.objects`）。文档、选区、文档版本、颜色编号（`epoch`）变了重新读；还是这几个对象时旧的先
 * 留着。`active` 为 false（面板看不见）时不读。
 */
export function useSelectionColors(
  documentId: string | null,
  editor: DocumentEditor | undefined,
  ids: readonly string[],
  version: number | undefined,
  epoch: number,
  active: boolean,
): SelectionColors {
  const idsKey = ids.join(' ');
  // 两份文档的对象编号可能一样，键里要带上文档
  const key = `${documentId ?? ''}|${epoch}|${idsKey}`;
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly colors: readonly ObjectColorInfo[];
  } | null>(null);
  const [reloads, setReloads] = useState(0);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const supported = Boolean(editor?.objectColors);
  useEffect(() => {
    const current = editorRef.current;
    if (!active || !supported || idsKey === '' || !current?.objectColors) return undefined;
    let live = true;
    current.objectColors(idsKey.split(' ')).then(
      (colors) => {
        if (live) setLoaded({ key, colors });
      },
      (error: unknown) => {
        if (live) console.error('读颜色失败', error);
      },
    );
    return () => {
      live = false;
    };
  }, [key, idsKey, version, reloads, active, supported]);

  return {
    colors: loaded?.key === key ? loaded.colors : null,
    show: (change) =>
      setLoaded((before) =>
        before?.key === key ? { key, colors: before.colors.map(change) } : before,
      ),
    reload: () => setReloads((count) => count + 1),
  };
}

/**
 * 改着数值的颜色画出来看到的样子（`color.show`）：攒 {@link SHOW_COLOR_DELAY_MS} 再问，没问到之前用公式估的
 * `hex`。`known` 是现在这个是不是引擎说的。
 */
export function useRenderedColor(
  editor: DocumentEditor | undefined,
  color: AppColor | null,
): { readonly hex: string; readonly known: boolean } | null {
  const [shown, setShown] = useState<{ readonly key: string; readonly hex: string } | null>(null);
  const key = color ? colorKey(color) : null;
  const wanted = Boolean(color?.original && editor?.showColor);
  const latest = useRef({ editor, color });
  latest.current = { editor, color };
  useEffect(() => {
    if (!wanted || key === null) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      const { editor: current, color: asked } = latest.current;
      if (!asked) return;
      current?.showColor?.(asked).then(
        (hex) => {
          if (live) setShown({ key, hex });
        },
        // 问不到就留着估的
        () => undefined,
      );
    }, SHOW_COLOR_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, wanted]);

  if (!color) return null;
  if (!color.original) return { hex: color.hex, known: true };
  return shown && shown.key === key
    ? { hex: shown.hex, known: true }
    : { hex: color.hex, known: false };
}
