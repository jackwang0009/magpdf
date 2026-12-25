import type { DocumentEditor, StyleInfo } from '../../document/documentEditor';

/** 读几个对象的样子；修改入口不会一次问几个时一个一个问。 */
export function readStylesOf(
  editor: DocumentEditor,
  ids: readonly string[],
): Promise<readonly StyleInfo[]> {
  return editor.readStyles
    ? editor.readStyles(ids)
    : Promise.all(ids.map((id) => editor.readStyle(id)));
}

/** 这些值都一样时返回它，不一样（或者一个也没有）时返回 undefined。 */
export function common<T>(values: readonly T[]): T | undefined {
  return values.every((value) => value === values[0]) ? values[0] : undefined;
}
