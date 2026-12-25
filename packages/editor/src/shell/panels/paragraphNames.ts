/**
 * 图层面板里“文字段落”行的名字：第一行的字，最多 20 个。引擎一次读一个文字对象，每次都要把整页的字过一遍，所以只读
 * 看得见的那几行，一个读完再读下一个；读到的记着，那一行挪过、改过（外框变了）才重读。模拟文档的字就在对象上。
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DocumentEditor } from '../../document/documentEditor';
import type { PageObject } from '../../document/types';

const NAME_MAX_CHARS = 20;

/** 读到的字用来认是不是还对得上：对象的外框。 */
export function boxSignature({ bbox }: PageObject): string {
  return `${bbox.x},${bbox.y},${bbox.width},${bbox.height}`;
}

/** 第一行的字收成行名：去掉首尾空白和换行后面的，最多 20 个字。 */
export function paragraphName(content: string): string {
  const [line = ''] = content.trim().split(/[\r\n]/);
  return Array.from(line.trim()).slice(0, NAME_MAX_CHARS).join('');
}

export interface ParagraphNames {
  /** 第一行的字；还没读到、读不出时是空串 */
  readonly nameOf: (object: PageObject) => string;
  /** 这一行看得见了：没读过就排队去读 */
  readonly want: (object: PageObject) => void;
  /** 读到新的名字时变 */
  readonly version: number;
}

interface Request {
  readonly documentId: string;
  readonly object: PageObject;
}

export function useParagraphNames(
  documentId: string | undefined,
  editor: DocumentEditor | undefined,
): ParagraphNames {
  const cache = useRef(new Map<string, { readonly box: string; readonly name: string }>());
  const queue = useRef<Request[]>([]);
  const busy = useRef(false);
  const [version, setVersion] = useState(0);
  // 换了文档，排着的旧文档的不读了。布局阶段就记下：行里的“看得见了”在它之后才报
  const current = useRef({ documentId, editor, alive: true });
  useLayoutEffect(() => {
    current.current = { documentId, editor, alive: true };
    return () => {
      current.current = { ...current.current, alive: false };
    };
  }, [documentId, editor]);

  // 跟着文档换：渲染时查名字要按当前这份文档查，不同文档的对象编号会重
  const reader = useMemo(() => {
    const key = (id: string, object: PageObject) => `${id}:${object.id}`;
    const read = async (): Promise<void> => {
      if (busy.current) return;
      busy.current = true;
      for (;;) {
        const request = queue.current.shift();
        if (!request) break;
        const now = current.current;
        if (!now.alive || request.documentId !== now.documentId || !now.editor) continue;
        let content: string;
        try {
          content = (await now.editor.readText(request.object.id))?.content ?? '';
        } catch (error) {
          // 读失败的不记，下次看得见时再读
          console.error('读段落第一行的字失败', error);
          continue;
        }
        cache.current.set(key(request.documentId, request.object), {
          box: boxSignature(request.object),
          name: paragraphName(content),
        });
        if (current.current.alive) setVersion((n) => n + 1);
      }
      busy.current = false;
    };
    return {
      nameOf: (object: PageObject): string => {
        if (object.appearance?.kind === 'text') return paragraphName(object.appearance.text);
        if (documentId === undefined) return '';
        return cache.current.get(key(documentId, object))?.name ?? '';
      },
      want: (object: PageObject): void => {
        if (documentId === undefined || !current.current.editor || object.appearance) return;
        if (cache.current.get(key(documentId, object))?.box === boxSignature(object)) return;
        if (queue.current.some((each) => each.object === object)) return;
        queue.current.push({ documentId, object });
        void read();
      },
    };
  }, [documentId]);

  return useMemo(() => ({ ...reader, version }), [reader, version]);
}
