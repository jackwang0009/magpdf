import type { TextLineInfo } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import type { Point, Rect } from '../geometry';

/**
 * 双击、文字工具点已有的文字时，引擎说的这一行能不能整行改（《交互设计》3.1）：行里的每个对象都还在这份文档的
 * 页面上、没有锁定、没有隐藏。有一个不满足，就只改点到的这一个对象——锁定的、隐藏的对象不能被改动，
 * 整行改字会让它们跟着平移或者重新生成。
 *
 * `find` 按编号找页面上的对象；`blocked` 是图层面板里隐藏、锁定了的对象编号。
 */
export function lineIsEditable(
  line: TextLineInfo,
  find: (id: string) => PageObject | undefined,
  blocked: ReadonlySet<string>,
): boolean {
  if (line.blocked || line.ids.length === 0) return false;
  return line.ids.every((id) => {
    const object = find(id);
    return object !== undefined && !object.locked && !blocked.has(id);
  });
}

/**
 * 编辑框里光标放在哪：点在整行的第几个字前面，换成 JavaScript 字符串里的下标（输入框的 `setSelectionRange` 用）。
 * 点到的对象按点在它包围盒里的横向位置估是第几个字；不知道点在哪里（文字工具从状态机收到的只有对象）时放在这个
 * 对象的末尾；点到的对象不在行里（不会发生）放在整行的末尾。
 */
export function caretOffset(
  line: Pick<TextLineInfo, 'text' | 'segments'>,
  clicked: { readonly id: string; readonly bbox: Rect },
  at: Point | null,
): number {
  const chars = Array.from(line.text);
  const segment = line.segments.find((s) => s.id === clicked.id);
  if (!segment) return line.text.length;
  let index = segment.end;
  if (at && clicked.bbox.width > 0) {
    const fraction = Math.min(1, Math.max(0, (at.x - clicked.bbox.x) / clicked.bbox.width));
    index = segment.start + Math.round(fraction * (segment.end - segment.start));
  }
  return chars.slice(0, index).join('').length;
}
