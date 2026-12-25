import type { DocPermissions } from '@magpdf/protocol';
import { isZintBarcode } from '../document/barcodes';
import { colorName } from '../document/colors';
import type { AppColor, PaintRole } from '../document/colors';
import { componentName } from '../document/components';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import { shapeColorPatch } from '../document/shapes';
import { textStyleValues } from '../document/textStyle';
import type { DocumentSnapshot, PageObject, PageSnapshot } from '../document/types';
import { describeError } from '../engine/transport';
import { format, t } from '../i18n';
import type { EditorStore } from './editorStore';
import { isFrozenObject, tooNewReason, unmodifiableReason } from './pageAccess';
import type { Restricted } from './pageAccess';

/*
 * 把一个颜色用到选中的对象上；没有选中对象时成为形状工具下一次用的颜色。颜色面板和吸管都走这里。
 */

/** 颜色用到哪里。 */
export type PaintTarget =
  | { readonly kind: 'shapeTool' }
  | { readonly kind: 'refused'; readonly reason: string }
  /** 路径和文字对象；没有路径时只有填充色 */
  | {
      readonly kind: 'objects';
      readonly paths: readonly string[];
      readonly texts: readonly string[];
    }
  /** 单个“文本”组件：改它的颜色参数（只有填充色） */
  | { readonly kind: 'component'; readonly id: string };

export interface PaintResult {
  readonly target: 'shapeTool' | 'objects';
  /** 实际改的是哪一样 */
  readonly role: PaintRole;
  /** 文字收到了 CMYK、灰度、专色：存成看到的 RGB */
  readonly textAsRgb: boolean;
}

export interface Selected {
  readonly object: PageObject;
  readonly page: PageSnapshot;
}

/** 选中的对象和它所在的页，按选中的先后。 */
export function selectedObjects(
  snapshot: DocumentSnapshot,
  selection: readonly string[],
): readonly Selected[] {
  const wanted = new Set(selection);
  const found = new Map<string, Selected>();
  for (const page of snapshot.pages) {
    for (const object of page.objects) {
      if (wanted.has(object.id)) found.set(object.id, { object, page });
    }
  }
  return selection.flatMap((id) => found.get(id) ?? []);
}

/** 这个对象为什么改不了颜色；改得了（路径、文字）是 null。 */
function refusal(object: PageObject): string | null {
  const kind = object.component?.kind;
  if (kind) {
    if (kind === 'code128' || kind === 'qr' || isZintBarcode(kind)) return t.colors.refused.barcode;
    return format(t.colors.refused.component, { name: componentName(kind) });
  }
  if (object.type === 'path' || object.type === 'text') return null;
  if (object.type === 'image') return t.colors.refused.image;
  if (object.type === 'form') return t.colors.refused.form;
  return t.colors.refused.other;
}

/**
 * 只能叠加内容的页上原有的对象不动，连添加都不行的页上、整份不许修改的文档里哪个都不动。改不了的给原因（连添加都不行
 * 的页说引擎的那一句，不许修改说权限那一句），改得了是 null。
 */
function frozenReason(doc: Restricted, { object, page }: Selected): string | null {
  return isFrozenObject(doc, page, object)
    ? (unmodifiableReason(doc, page) ?? t.colors.refused.frozen)
    : null;
}

/**
 * 按现在的选区决定颜色用到哪里。`locked` 是只在这次打开锁着的对象（`DocumentState.locked`），`permissions` 是整份文档的
 * 权限限制。
 */
export function paintTarget(
  snapshot: DocumentSnapshot | undefined,
  selection: readonly string[],
  locked?: readonly string[],
  permissions?: DocPermissions,
): PaintTarget {
  const doc = { permissions };
  const objects = snapshot ? selectedObjects(snapshot, selection) : [];
  if (objects.length === 0) return { kind: 'shapeTool' };
  const [only] = objects;
  if (objects.length === 1 && only!.object.component?.kind === 'text') {
    // 太新的组件改颜色也是改参数
    const reason = frozenReason(doc, only!) ?? tooNewReason(only!.object);
    return reason !== null
      ? { kind: 'refused', reason }
      : { kind: 'component', id: only!.object.id };
  }
  for (const { object } of objects) {
    const reason = refusal(object);
    if (reason) return { kind: 'refused', reason };
  }
  for (const each of objects) {
    const reason = frozenReason(doc, each);
    if (reason !== null) return { kind: 'refused', reason };
  }
  // 锁定的对象引擎不让改颜色（组件参数照常能改，上面已经走了组件那条）
  const session = new Set(locked);
  if (objects.some(({ object }) => object.locked || session.has(object.id))) {
    return { kind: 'refused', reason: t.colors.refused.locked };
  }
  const ids = (type: PageObject['type']) =>
    objects.flatMap(({ object }) => (object.type === type ? [object.id] : []));
  return { kind: 'objects', paths: ids('path'), texts: ids('text') };
}

export interface ApplyColor {
  readonly store: EditorStore;
  readonly documentId: string | null;
  /** 引擎打开的文档的修改入口；模拟文档没有 */
  readonly editor: DocumentEditor | undefined;
  readonly selection: readonly string[];
  readonly role: PaintRole;
  readonly color: AppColor;
  readonly done: (result: PaintResult) => void;
  readonly failed: (reason: string) => void;
}

/** 把颜色用到选区上（没有选区时用到形状工具上）。做成了调 `done`，做不成调 `failed`，只调一个、只调一次。 */
export function applyColor({
  store,
  documentId,
  editor,
  selection,
  role,
  color,
  done,
  failed,
}: ApplyColor): void {
  const doc = documentId ? store.getState().documents[documentId] : undefined;
  const target = paintTarget(doc?.snapshot, selection, doc?.locked, doc?.permissions);
  if (target.kind === 'refused') {
    failed(target.reason);
    return;
  }
  if (target.kind === 'shapeTool' || !documentId) {
    // 直线没有填充：改描边
    const applied = store.getState().shapeSettings.shape === 'line' ? 'stroke' : role;
    store.getState().setShapeSettings(shapeColorPatch(applied, color));
    done({ target: 'shapeTool', role: applied, textAsRgb: false });
    return;
  }
  const textAsRgb = (texts: number) => texts > 0 && color.original !== undefined;
  const feedback = (result: PaintResult): EditFeedback => ({
    done: () => done(result),
    failed,
  });
  if (target.kind === 'component') {
    const result = { target: 'objects', role: 'fill', textAsRgb: textAsRgb(1) } as const;
    const update = (hex: string) => {
      const values = textStyleValues({ color: hex });
      if (editor) editor.updateComponent(target.id, values, feedback(result));
      else {
        store.getState().updateComponent(documentId, target.id, values);
        done(result);
      }
    };
    // 组件只收 RGB。CMYK、专色的 `hex` 可能是界面按公式估的（在面板里改的数值），要引擎画出来的那个
    if (color.original && editor?.showColor) {
      editor.showColor(color).then(update, (error: unknown) => failed(describeError(error)));
    } else {
      update(color.hex);
    }
    return;
  }
  const { paths, texts } = target;
  const applied = paths.length === 0 ? 'fill' : role;
  if (applied === 'stroke' && texts.length > 0) {
    failed(t.colors.refused.stroke);
    return;
  }
  const result = { target: 'objects', role: applied, textAsRgb: textAsRgb(texts.length) } as const;
  const ids = [...paths, ...texts];
  if (editor?.setPaint) {
    editor.setPaint(ids, applied, color, feedback(result));
  } else if (!editor && applied === 'fill') {
    store.getState().setFill(documentId, ids, color.hex);
    done(result);
  } else {
    failed(t.colors.refused.other);
  }
}

/** 颜色名前面要不要空一格：字母、数字、# 开头的空。 */
function spaced(name: string): string {
  return /^[A-Za-z0-9#]/.test(name) ? ` ${name}` : name;
}

/** 吸管吸到以后状态栏的话。 */
export function pickedMessage(color: AppColor, result: PaintResult): string {
  const text = format(result.target === 'shapeTool' ? t.colors.pickedForShape : t.colors.picked, {
    color: spaced(colorName(color)),
    role: t.properties[result.role],
  });
  return result.textAsRgb ? `${text}（${t.colors.textSavedRgb}）` : text;
}

/** 吸到了但没能用上时状态栏的话。 */
export function pickRefusedMessage(color: AppColor, reason: string): string {
  return format(t.colors.pickedRefused, { color: spaced(colorName(color)), reason });
}
