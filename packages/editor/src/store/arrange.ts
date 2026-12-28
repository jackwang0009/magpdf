/**
 * 对齐、分布、翻转、旋转 90°（《用户手册》5.2“对齐和分布”、《交互设计》2.2）的统一入口：菜单栏、选项栏、右键菜单都走
 * 这里，能不能做、不能做的原因、状态栏说什么只写这一份。引擎打开的文档发修改命令；模拟文档只能对齐、分布，在界面上
 * 做。
 */
import type { TransformLabel } from '@magpdf/protocol';
import { alignOffsets, distributeOffsets, isStill } from '../document/align';
import type { AlignEdge, AlignTo, DistributeAxis } from '../document/align';
import type { DocumentEditor, PageTransform } from '../document/documentEditor';
import { inScope, lookupObject } from '../document/groups';
import { rectToRectMatrix, rotationMatrix, translationMatrix } from '../document/pageSpace';
import type { Matrix } from '../document/pageSpace';
import { rectCenter, unionRects } from '../geometry';
import type { Point, Rect } from '../geometry';
import { format, t } from '../i18n';
import { mapRectBetween } from '../tools/handles';
import type { DocumentState, EditorStore } from './editorStore';
import { distortReason, moveReason, rotateReason } from './transformLimits';

/** 对齐、分布时算一个整体的一组对象：单个对象，或者选区里同一个最外层（当前层）编组的成员。 */
export interface ArrangeUnit {
  readonly page: number;
  readonly ids: readonly string[];
  /** 这一页页面坐标里的外框（露出来的部分） */
  readonly rect: Rect;
}

/** 按选区和快照缓存：菜单每次 store 变化都要问能不能对齐，选中几千个对象时不能每次重算。 */
const unitCache = new WeakMap<
  readonly string[],
  {
    readonly snapshot: DocumentState['snapshot'];
    readonly scope: DocumentState['groupScope'];
    readonly units: readonly ArrangeUnit[];
  }
>();

export function arrangeUnits(doc: DocumentState): readonly ArrangeUnit[] {
  const cached = unitCache.get(doc.selection);
  if (cached?.snapshot === doc.snapshot && cached.scope === doc.groupScope) return cached.units;
  const collected = new Map<string, { page: number; ids: string[]; rects: Rect[] }>();
  const scope = doc.groupScope;
  for (const id of doc.selection) {
    const found = lookupObject(doc.snapshot.pages, id);
    if (!found) continue;
    const { page, object } = found;
    const depth = scope && inScope(object, page.index, scope) ? scope.ids.length : 0;
    const group = object.groups?.[depth];
    const key = `${page.index}:${group ? `g:${group.id}` : `o:${id}`}`;
    let unit = collected.get(key);
    if (!unit) collected.set(key, (unit = { page: page.index, ids: [], rects: [] }));
    unit.ids.push(id);
    const { x, y, width, height } = object.bbox;
    // 引擎给不出包围盒的对象没有位置
    if (x !== 0 || y !== 0 || width !== 0 || height !== 0) unit.rects.push(object.bbox);
  }
  const units = [...collected.values()].flatMap(({ page, ids, rects }) => {
    const rect = unionRects(rects);
    return rect ? [{ page, ids, rect }] : [];
  });
  unitCache.set(doc.selection, { snapshot: doc.snapshot, scope: doc.groupScope, units });
  return units;
}

const acrossPages = (units: readonly ArrangeUnit[]) =>
  units.some((unit) => unit.page !== units[0]!.page);

/**
 * 这一次真正对齐到哪：设的是选区、可只选中一个单位时，没有别的可对，按页面。能对齐时才有意义（`alignReason` 是 null）。
 */
export function alignTarget(doc: DocumentState, alignTo: AlignTo): AlignTo {
  return alignTo === 'selection' && arrangeUnits(doc).length >= 2 ? 'selection' : 'page';
}

/** 对齐为什么做不了；能做是 null。只选中一个也能做（`alignTarget`）。 */
export function alignReason(doc: DocumentState | undefined, alignTo: AlignTo): string | null {
  if (!doc || doc.selection.length === 0) return t.transform.nothingSelected;
  const locked = moveReason(doc, doc.selection);
  if (locked) return locked;
  if (alignTo === 'page') return null;
  return acrossPages(arrangeUnits(doc)) ? t.transform.alignAcrossPages : null;
}

/** 分布为什么做不了；能做是 null。 */
export function distributeReason(doc: DocumentState | undefined): string | null {
  if (!doc || doc.selection.length === 0) return t.transform.nothingSelected;
  const locked = moveReason(doc, doc.selection);
  if (locked) return locked;
  const units = arrangeUnits(doc);
  if (acrossPages(units)) return t.transform.distributeAcrossPages;
  return units.length < 3 ? t.transform.needThree : null;
}

/** 水平、垂直翻转为什么做不了；能做是 null。 */
export function flipReason(doc: DocumentState | undefined, engine: boolean): string | null {
  if (!doc || doc.selection.length === 0) return t.transform.nothingSelected;
  return distortReason(doc, doc.selection, engine);
}

/** 旋转 90°、180° 为什么做不了；能做是 null。 */
export function turnReason(doc: DocumentState | undefined, engine: boolean): string | null {
  if (!doc || doc.selection.length === 0) return t.transform.nothingSelected;
  return rotateReason(doc, doc.selection, engine);
}

/** 按偏移挪各个单位；都没动时只在状态栏说一声 `still`。 */
function applyOffsets(
  store: EditorStore,
  documentId: string,
  units: readonly ArrangeUnit[],
  offsets: readonly Point[],
  editor: DocumentEditor | null | undefined,
  kind: 'align' | 'distribute',
): void {
  const moved = units.flatMap((unit, i) =>
    isStill(offsets[i]!) ? [] : [{ unit, offset: offsets[i]! }],
  );
  const state = store.getState();
  if (moved.length === 0) {
    state.setStatusMessage(kind === 'align' ? t.transform.aligned : t.transform.distributed);
    return;
  }
  if (editor) {
    const changes = moved.map(({ unit, offset }) => ({
      page: unit.page,
      ids: unit.ids,
      matrix: translationMatrix(offset.x, offset.y),
    }));
    editor.transformObjects(changes, kind);
    return;
  }
  const byId = new Map<string, Point>();
  for (const { unit, offset } of moved) for (const id of unit.ids) byId.set(id, offset);
  const label = kind === 'align' ? t.history.align : t.history.distribute;
  state.arrangeObjects(documentId, byId, format(label, { n: byId.size }));
}

/** 六个方向的对齐。对齐到页面（只选中一个时总是）时各页按各页显示出来的可见区域。 */
export function alignSelection(
  store: EditorStore,
  documentId: string,
  edge: AlignEdge,
  editor: DocumentEditor | null | undefined,
): void {
  const state = store.getState();
  const doc = state.documents[documentId];
  if (!doc) return;
  const reason = alignReason(doc, state.alignTo);
  if (reason) {
    state.setStatusMessage(reason, 'warning');
    return;
  }
  const units = arrangeUnits(doc);
  const rects = units.map((unit) => unit.rect);
  let offsets: Point[];
  if (alignTarget(doc, state.alignTo) === 'page') {
    offsets = units.map((unit) => {
      const page = doc.snapshot.pages[unit.page]!;
      const area = { x: 0, y: 0, width: page.width, height: page.height };
      return alignOffsets([unit.rect], edge, area)[0]!;
    });
  } else {
    offsets = alignOffsets(rects, edge, unionRects(rects)!);
  }
  applyOffsets(store, documentId, units, offsets, editor, 'align');
}

/** 水平、垂直分布：总是按选区两头。 */
export function distributeSelection(
  store: EditorStore,
  documentId: string,
  axis: DistributeAxis,
  editor: DocumentEditor | null | undefined,
): void {
  const state = store.getState();
  const doc = state.documents[documentId];
  if (!doc) return;
  const reason = distributeReason(doc);
  if (reason) {
    state.setStatusMessage(reason, 'warning');
    return;
  }
  const units = arrangeUnits(doc);
  const offsets = distributeOffsets(
    units.map((unit) => unit.rect),
    axis,
  );
  applyOffsets(store, documentId, units, offsets, editor, 'distribute');
}

/** 各页上选中的对象绕它们自己外框的中心做 `matrix`（页面坐标）。 */
function aboutCenters(doc: DocumentState, matrix: (center: Point) => Matrix): PageTransform[] {
  const pages = new Map<number, { ids: string[]; rects: Rect[] }>();
  for (const id of doc.selection) {
    const found = lookupObject(doc.snapshot.pages, id);
    if (!found) continue;
    let page = pages.get(found.page.index);
    if (!page) pages.set(found.page.index, (page = { ids: [], rects: [] }));
    page.ids.push(id);
    page.rects.push(found.object.bbox);
  }
  return [...pages].map(([page, { ids, rects }]) => ({
    page,
    ids,
    matrix: matrix(rectCenter(unionRects(rects)!)),
  }));
}

function transformAboutCenters(
  store: EditorStore,
  documentId: string,
  editor: DocumentEditor | null | undefined,
  matrix: (center: Point) => Matrix,
  label: TransformLabel,
): void {
  const doc = store.getState().documents[documentId];
  if (doc && editor) editor.transformObjects(aboutCenters(doc, matrix), label);
}

/** 按选区中心翻转（各页按各页的部分）。 */
export function flipSelection(
  store: EditorStore,
  documentId: string,
  axis: 'horizontal' | 'vertical',
  editor: DocumentEditor | null | undefined,
): void {
  const reason = flipReason(store.getState().documents[documentId], Boolean(editor));
  if (reason) {
    store.getState().setStatusMessage(reason, 'warning');
    return;
  }
  const mirror = (c: Point): Matrix =>
    axis === 'horizontal' ? [-1, 0, 0, 1, 2 * c.x, 0] : [1, 0, 0, -1, 0, 2 * c.y];
  transformAboutCenters(store, documentId, editor, mirror, 'flip');
}

/** 绕选区中心转（度，正的顺时针）：菜单的 90°、180°，属性面板的角度框。 */
export function turnSelection(
  store: EditorStore,
  documentId: string,
  degrees: number,
  editor: DocumentEditor | null | undefined,
): void {
  if (degrees % 360 === 0) return;
  const reason = turnReason(store.getState().documents[documentId], Boolean(editor));
  if (reason) {
    store.getState().setStatusMessage(reason, 'warning');
    return;
  }
  transformAboutCenters(store, documentId, editor, (c) => rotationMatrix(c, degrees), 'transform');
}

/** 选区在页面上的外框（露出来的部分）：跨页时是 'across'，什么也没选是 null。 */
export function selectionFrame(
  doc: DocumentState,
): { readonly page: number; readonly rect: Rect } | 'across' | null {
  let page: number | null = null;
  const rects: Rect[] = [];
  for (const id of doc.selection) {
    const found = lookupObject(doc.snapshot.pages, id);
    if (!found) continue;
    if (page !== null && found.page.index !== page) return 'across';
    page = found.page.index;
    rects.push(found.object.bbox);
  }
  const rect = unionRects(rects);
  return page === null || !rect ? null : { page, rect };
}

/** 把选区的外框改成 `next`（页面坐标）：整个选区一起挪、缩放，一步撤销。跨页、锁定的不做。 */
export function reframeSelection(
  store: EditorStore,
  documentId: string,
  next: Rect,
  editor: DocumentEditor | null | undefined,
): void {
  const state = store.getState();
  const doc = state.documents[documentId];
  if (!doc) return;
  const reason = moveReason(doc, doc.selection);
  if (reason) {
    state.setStatusMessage(reason, 'warning');
    return;
  }
  const frame = selectionFrame(doc);
  if (!frame || frame === 'across') return;
  const { page, rect } = frame;
  if (editor) {
    editor.transformObjects([{ page, ids: doc.selection, matrix: rectToRectMatrix(rect, next) }]);
  } else if (next.width === rect.width && next.height === rect.height) {
    state.moveObjects(documentId, doc.selection, next.x - rect.x, next.y - rect.y);
  } else {
    const rects = new Map<string, Rect>();
    for (const id of doc.selection) {
      const found = lookupObject(doc.snapshot.pages, id);
      if (found) rects.set(id, mapRectBetween(found.object.bbox, rect, next));
    }
    state.resizeObjects(documentId, rects);
  }
}
