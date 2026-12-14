import type { MouseEvent } from 'react';

/** 点下去自己会拿焦点的东西：输入框、文本框、下拉框。 */
function takesFocus(target: EventTarget): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

/**
 * 新建文字的编辑框开着时，面板、选项栏上改新建文字样式的控件要放在这样的地方：点它们不算点到编辑框外面
 * （画布控制器认 `data-keeps-text-edit`），打了一半的字不会被提交。浏览器点按钮、文字时会先把焦点从编辑框拿走，
 * 失焦也会提交，所以除了输入框（它要自己拿焦点）以外的地方，鼠标按下时不让焦点走。
 *
 * `on` 为假时什么也不加：改已有文字的控件不要这样，点它们要先把编辑框里写的字交掉。
 */
export function keepsTextEditProps(on: boolean): {
  readonly 'data-keeps-text-edit'?: string;
  readonly onMouseDown?: (event: MouseEvent) => void;
} {
  if (!on) return {};
  return {
    'data-keeps-text-edit': '',
    onMouseDown: (event) => {
      if (!takesFocus(event.target)) event.preventDefault();
    },
  };
}
