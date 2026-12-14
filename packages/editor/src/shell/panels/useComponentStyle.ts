import type { FontSubstitution } from '@magpdf/protocol';
import { useEffect, useRef, useState } from 'react';
import type { ComponentValues } from '../../document/components';
import { shownSubstitutedChars, textStyleOf, textStyleValues } from '../../document/textStyle';
import type { TextStyle } from '../../document/textStyle';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { useEditorHost } from '../editorHost';
import type { TextTarget } from './textTarget';

export type ComponentTarget = Extract<TextTarget, { kind: 'component' }>;

/** 引擎给的“被换的字”：换的字和字体一样，就是同一次替换。 */
function substitutedKey(substituted: FontSubstitution | undefined): string {
  return substituted ? `${substituted.font}|${substituted.chars}` : '';
}

/** “字体已替换”那一句：所选字体里缺哪些字，换成了什么字体。缺的字太多时只写前几个。 */
export function substitutedText(values: ComponentValues, substituted: FontSubstitution): string {
  return format(t.character.substituted, {
    chosen: textStyleOf(values).font || t.fontPicker.auto,
    chars: shownSubstitutedChars(substituted.chars),
    font: substituted.font,
  });
}

/** 刚改的样式：改之前的参数（引擎重新生成之后参数才会变）和当时的替换情况。 */
interface ChangeMark {
  readonly values: string;
  readonly substituted: string;
}

export interface ComponentStyle {
  /** 快照里的样式 */
  readonly style: TextStyle;
  /** 显示的样式：快照里的样式加上改了还没回来的 */
  readonly shown: TextStyle;
  /** 改样式里的几项：每次发一次 `comp.update`（一步撤销）；引擎不收时退回原样，原因写在状态栏 */
  readonly apply: (patch: Partial<TextStyle>) => void;
  /** 引擎没收的次数：输入框按它换 key，写了一半的字不留 */
  readonly failures: number;
}

/**
 * 字符面板、段落面板改选中的“文本”组件用的：把样式的改动换成组件参数交给引擎（模拟文档直接改 store）。
 * 改了还没回来的样式先显示着，文档换了新版本（回来了，或者引擎没收）就不再算；引擎不收时状态栏说引擎给的原因。
 * 刚改完、重新生成之后出现了新的“字体已替换”时，状态栏也说一声（黄字）。
 */
export function useComponentStyle(target: ComponentTarget): ComponentStyle {
  const { documentId, version, object, component } = target;
  const host = useEditorHost();
  const style = textStyleOf(component.values);
  const [pending, setPending] = useState<{
    readonly version: number;
    readonly patch: Partial<TextStyle>;
  } | null>(null);
  const [failures, setFailures] = useState(0);
  const mark = useRef<ChangeMark | null>(null);
  const shown: TextStyle = pending?.version === version ? { ...style, ...pending.patch } : style;

  useEffect(() => {
    const changed = mark.current;
    if (!changed || JSON.stringify(component.values) === changed.values) return;
    mark.current = null;
    const now = component.substituted;
    if (now && substitutedKey(now) !== changed.substituted) {
      editorStore.getState().setStatusMessage(substitutedText(component.values, now), 'warning');
    }
  }, [component]);

  const apply = (patch: Partial<TextStyle>) => {
    const values = textStyleValues(patch);
    const editor = host?.documentEditor(documentId);
    if (!editor) {
      editorStore.getState().updateComponent(documentId, object.id, values);
      return;
    }
    const earlier = pending?.version === version ? pending.patch : {};
    setPending({ version, patch: { ...earlier, ...patch } });
    mark.current = {
      values: JSON.stringify(component.values),
      substituted: substitutedKey(component.substituted),
    };
    editor.updateComponent(object.id, values, {
      failed: (message) => {
        mark.current = null;
        setPending(null);
        setFailures((count) => count + 1);
        editorStore.getState().setStatusMessage(message, 'warning');
      },
    });
  };

  return { style, shown, apply, failures };
}
