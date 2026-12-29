import { canvasRegistry } from '../canvas/canvasController';
import { lookupObject } from '../document/groups';
import type { Rect } from '../geometry';
import { format, t } from '../i18n';
import { reframeSelection, selectionFrame } from '../store/arrange';
import { editorStore, useEditorStore } from '../store/editorStore';
import type { DocumentState } from '../store/editorStore';
import { moveReason, uniformReason } from '../store/transformLimits';
import { annotOnlyReason } from '../store/unavailable';
import { keyHint } from '../tools/userShortcuts';
import { useEditorHost } from './editorHost';

export type BoxAxis = 'x' | 'y' | 'width' | 'height';

/** 把外框的一项改成 `value`；`ratio` 时宽、高一起按比例改。 */
export function withAxis(rect: Rect, axis: BoxAxis, value: number, ratio: boolean): Rect {
  const next = { ...rect, [axis]: value };
  if (ratio && axis === 'width' && rect.width > 0) {
    next.height = (rect.height * value) / rect.width;
  }
  if (ratio && axis === 'height' && rect.height > 0) {
    next.width = (rect.width * value) / rect.height;
  }
  return next;
}

/** 选区的 X、Y、宽、高（选项栏和属性面板的数值框同一套）。 */
export interface SelectionBox {
  /** 选区的外框（页面坐标）；没选中、对象在几页上时是 null */
  readonly rect: Rect | null;
  /** X、Y 不能改的原因；能改时是 undefined */
  readonly moveReason: string | undefined;
  /** 宽、高不能改的原因 */
  readonly sizeReason: string | undefined;
  /** 改宽、高中的一个，另一个按比例跟着改 */
  readonly ratio: boolean;
  /** 等比的锁不能动的原因（单张图片总是按比例） */
  readonly ratioFixed: string | undefined;
  readonly setRatio: (on: boolean) => void;
  readonly change: (axis: BoxAxis, value: number) => void;
}

/** 选区里有没有模拟文档的组件（大小由参数决定）、是不是单独一张置入的图片。 */
function selectedKinds(doc: DocumentState): { component: boolean; image: boolean } {
  let component = false;
  let image = false;
  for (const id of doc.selection) {
    const object = lookupObject(doc.snapshot.pages, id)?.object;
    component ||= object?.type === 'component';
    image ||= Boolean(object?.image);
  }
  return { component, image: image && doc.selection.length === 1 };
}

export function useSelectionBox(doc: DocumentState | undefined): SelectionBox {
  const host = useEditorHost();
  const lockRatio = useEditorStore((s) => s.lockRatio);
  const setRatio = useEditorStore((s) => s.setLockRatio);
  const freeKey = useEditorStore((s) =>
    keyHint(s.shortcutMap, 'object.freeTransform', t.shortcuts.inBrackets),
  );
  const documentId = doc?.snapshot.id;
  // 只订阅“是不是在变换”：变换拖动时会话每动一下都换，这里不跟着重画
  const inSession = useEditorStore(
    (s) => s.transform !== null && s.transform.documentId === documentId,
  );

  const frame = doc ? selectionFrame(doc) : null;
  const rect = frame && frame !== 'across' ? frame.rect : null;
  const reason = inSession
    ? t.transform.inSession
    : !doc || !frame
      ? (annotOnlyReason(doc) ?? t.transform.nothingSelected)
      : frame === 'across'
        ? t.transform.acrossPages
        : (moveReason(doc, doc.selection) ?? undefined);
  const kinds = doc ? selectedKinds(doc) : { component: false, image: false };
  const sizeReason = reason ?? (kinds.component ? t.properties.componentSizeHint : undefined);
  const uniform = doc ? uniformReason(doc, doc.selection) : null;
  const ratio = kinds.image || uniform !== null || lockRatio;

  const change = (axis: BoxAxis, value: number) => {
    if (!documentId) return;
    // 正在编辑的文字先交掉，和别的修改一样
    canvasRegistry.get(documentId)?.commitTextEdit();
    const now = editorStore.getState().documents[documentId];
    const current = now ? selectionFrame(now) : null;
    if (!current || current === 'across') return;
    const next = withAxis(current.rect, axis, value, ratio);
    reframeSelection(editorStore, documentId, next, host?.documentEditor(documentId));
  };

  return {
    rect,
    moveReason: reason,
    sizeReason,
    ratio,
    ratioFixed:
      uniform ?? (kinds.image ? format(t.transform.imageRatio, { key: freeKey }) : undefined),
    setRatio,
    change,
  };
}
