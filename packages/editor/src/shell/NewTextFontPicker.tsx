import { useContext } from 'react';
import { findSystemFont, styleAfterFontChange } from '../document/fontMatch';
import { useEditorStore } from '../store/editorStore';
import { FontPicker } from './FontPicker';
import { ShellContext } from './shellContext';
import { useSystemFonts } from './useSystemFonts';

/**
 * 文字工具新建文字用的字体下拉：选项栏（窄的）和字符面板里是同一份状态（store 里的 `textFont`）。
 * 新建文字的编辑框开着时点它不算点到编辑框外面；选好之后焦点回到编辑框接着写。
 * 换到没有粗体、斜体的字体时，开着的粗体、斜体一起关掉。
 */
export function NewTextFontPicker({ compact = false }: { readonly compact?: boolean }) {
  const font = useEditorStore((state) => state.textFont);
  const bold = useEditorStore((state) => state.textBold);
  const italic = useEditorStore((state) => state.textItalic);
  const setTextStyle = useEditorStore((state) => state.setTextStyle);
  const fonts = useSystemFonts();
  const commands = useContext(ShellContext);
  return (
    <FontPicker
      value={font}
      fonts={fonts}
      allowAuto
      compact={compact}
      keepsTextEdit
      onFinish={() => commands?.controller()?.focusTextEdit()}
      onChange={(family) =>
        setTextStyle({
          font: family,
          ...styleAfterFontChange(findSystemFont(family, fonts.fonts), { bold, italic }),
        })
      }
    />
  );
}
