import { useMemo } from 'react';
import type { PageObject, PageSnapshot } from '../../document/types';
import { activeDocument, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { hasLockedObject } from '../../store/grouping';
import { isFrozenObject, tooNewReason, unmodifiableReason } from '../../store/pageAccess';
import type { ToolId } from '../../tools/tools';

/** 选中的对象所在的文档、页，和能不能改。 */
interface Located {
  readonly documentId: string;
  /** 文档现在的版本：改了之后快照换新版本，面板按它丢掉“改了还没回来”的显示 */
  readonly version: number;
  readonly page: PageSnapshot;
  readonly object: PageObject;
  /** 这一页只能叠加内容而对象是原有的、这一页连添加都不行、作者不许修改，或者组件太新：不能改 */
  readonly frozen: boolean;
  /**
   * 不能改时直接说的原因（连添加都不行、作者不许修改、组件是更新版本的软件做的）；只能添加内容的页上是 null，面板说
   * “属性只能查看”
   */
  readonly blockedReason: string | null;
  /** 对象锁定着：原有文字不能改；组件参数照常能改 */
  readonly locked: boolean;
}

/** 字符面板、段落面板现在对着什么：选中的一个文本组件、选中的一个原有文字，或者新建文字的样式。 */
export type TextTarget =
  | { readonly kind: 'none' }
  /** 选了不止一个对象，`count` 是几个 */
  | { readonly kind: 'multiple'; readonly count: number }
  | (Located & {
      readonly kind: 'component';
      readonly component: NonNullable<PageObject['component']>;
    })
  | (Located & { readonly kind: 'text' })
  /** 文字工具开着、没有选中对象 */
  | { readonly kind: 'newText' };

/**
 * 面板对着什么：选中恰好一个文本组件、或者一个原有文字时对着它；选了别的东西（多个对象、图片、条码……）没有可改的；
 * 文字工具开着而且什么也没选时对着“新建文字的样式”；其余没有。
 */
export function resolveTextTarget(doc: DocumentState | undefined, tool: ToolId): TextTarget {
  if (!doc) return { kind: 'none' };
  const wanted = new Set(doc.selection);
  const selected = doc.snapshot.pages.flatMap((page) =>
    page.objects.filter((object) => wanted.has(object.id)).map((object) => ({ page, object })),
  );
  if (selected.length > 1) return { kind: 'multiple', count: selected.length };
  const entry = selected[0];
  if (!entry) return tool === 'text' ? { kind: 'newText' } : { kind: 'none' };
  const { page, object } = entry;
  const frozenByAccess = isFrozenObject(doc, page, object);
  // 所在的页不让改的先说页的原因：更新了软件也改不了
  const outdated = frozenByAccess ? null : tooNewReason(object);
  const located: Located = {
    documentId: doc.snapshot.id,
    version: doc.snapshot.version,
    page,
    object,
    frozen: frozenByAccess || outdated !== null,
    blockedReason: unmodifiableReason(doc, page) ?? outdated,
    locked: hasLockedObject(doc, [object.id]),
  };
  if (object.type === 'component' && object.component?.kind === 'text') {
    return { ...located, kind: 'component', component: object.component };
  }
  if (object.type === 'text') return { ...located, kind: 'text' };
  return { kind: 'none' };
}

/** 面板现在对着什么，随选区、文档、工具变。 */
export function useTextTarget(): TextTarget {
  const doc = useEditorStore(activeDocument);
  const tool = useEditorStore((state) => state.activeTool);
  return useMemo(() => resolveTextTarget(doc, tool), [doc, tool]);
}
