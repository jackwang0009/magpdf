import { useState } from 'react';
import type { ChangeEvent, ClipboardEvent, KeyboardEvent } from 'react';
import type { DocumentEditor } from '../../document/documentEditor';
import { editorStore } from '../../store/editorStore';
import { guardNativeCopy } from '../../store/pageAccess';

interface TextContentArgs {
  readonly documentId: string;
  readonly objectId: string;
  /** 引擎打开的文档交给它改；模拟文档（`null`）直接改仓库里的 */
  readonly editor: DocumentEditor | null;
  /** 这个文字对象现在的文字 */
  readonly original: string;
  /** 不能改（这一页只能添加内容、对象锁定着、引擎说这段文字不能编辑） */
  readonly locked: boolean;
}

/** 接到 `<input>` 上的那几样 */
export interface TextContentInput {
  readonly value: string;
  readonly disabled: boolean;
  readonly spellCheck: false;
  readonly onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  readonly onBlur: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  readonly onCopy: (event: ClipboardEvent<HTMLInputElement>) => void;
  readonly onCut: (event: ClipboardEvent<HTMLInputElement>) => void;
}

/**
 * 改一个文字对象的文字（方案 5.2）用的输入框：属性面板和字符面板各放一个，写法一样。回车或离开输入框时
 * 文字变了才交出去；清空了不交，`empty` 是真的（旁边写“文字不能是空的”）；按 Esc 放回原来的文字。
 * 原来的文字换了（改好了、撤销了）输入框跟着换。`replace` 把整段换掉（“填入合计”用），和写好回车是同一条路。
 */
export function useTextContent({
  documentId,
  objectId,
  editor,
  original,
  locked,
}: TextContentArgs): {
  readonly input: TextContentInput;
  readonly empty: boolean;
  readonly replace: (text: string) => void;
} {
  const [content, setContent] = useState(original);
  const [empty, setEmpty] = useState(false);
  /** 已经交出去的文字：回车之后再离开输入框不再发一遍 */
  const [sent, setSent] = useState<string | null>(null);
  const [seen, setSeen] = useState(original);
  if (seen !== original) {
    setSeen(original);
    setContent(original);
    setEmpty(false);
    setSent(null);
  }
  const send = (text: string) => {
    setEmpty(false);
    setSent(text);
    if (editor) editor.setText(objectId, text);
    else editorStore.getState().setText(documentId, objectId, text);
  };
  const commit = () => {
    if (locked || content === original || content === sent) return;
    if (content.length === 0) {
      setEmpty(true);
      return;
    }
    send(content);
  };
  const replace = (text: string) => {
    if (locked || text === original || text === sent) return;
    setContent(text);
    send(text);
  };
  return {
    empty,
    replace,
    input: {
      value: content,
      disabled: locked,
      spellCheck: false,
      onChange: (event) => setContent(event.target.value),
      onBlur: commit,
      onKeyDown: (event) => {
        // 输入法选字时的回车、Esc 是输入法的：不提交，也不放弃
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') commit();
        if (event.key === 'Escape') {
          setContent(original);
          setEmpty(false);
        }
      },
      // 不许复制的文档：输入框里原有的文字也不让复制、剪切
      onCopy: (event) => guardNativeCopy(editorStore, documentId, event),
      onCut: (event) => guardNativeCopy(editorStore, documentId, event),
    },
  };
}
