/**
 * 页面上的批注和表单域（《交互设计》2.8）。页面快照里没有它们，按页另记一份清单（`store/annots`），编号是引擎的另一套，
 * 不和对象混。这里只放和界面状态无关的：框换成页面坐标、点到哪个、叫什么。
 */
import type { AnnotKind, AnnotSummary, FormFieldKind } from '@magpdf/protocol';
import { inflateRect, rectContainsPoint } from '../geometry';
import type { Point, Rect } from '../geometry';
import { format, t } from '../i18n';
import { userBoxToPageRect } from './pageSpace';
import type { Matrix } from './pageSpace';

export interface PageAnnot {
  /** 在这一页 `/Annots` 里的序号，这次打开期间不变 */
  readonly id: number;
  readonly kind: AnnotKind;
  /** 屏幕上占的框（页面坐标，和对象的 `bbox` 一样） */
  readonly bbox: Rect;
  /** 批注里写的字的开头，表单域是域的名字 */
  readonly text?: string;
  /** 表单域的种类；不是表单域、控件自己没写时没有 */
  readonly field?: FormFieldKind;
  /** 不能挪、不能删的原因（写给用户看的一句话） */
  readonly fixed?: string;
}

/** `annot.list` 的一项换成界面的：框从 PDF 用户空间换到页面坐标（`display` 是这一页的显示矩阵）。 */
export function toPageAnnot(summary: AnnotSummary, display: Matrix): PageAnnot {
  const { id, kind, rect, text, field, fixed } = summary;
  return {
    id,
    kind,
    bbox: userBoxToPageRect(display, rect),
    ...(text ? { text } : {}),
    ...(field ? { field } : {}),
    ...(fixed ? { fixed } : {}),
  };
}

const layerOf = (annot: PageAnnot): number => (annot.kind === 'widget' ? 1 : 0);

/**
 * 从上到下：表单域盖在别的批注上面（屏幕上就是这么画的），同一类里编号大的（`/Annots` 里靠后的）在上面。点选和
 * 图层面板都照这个先后。
 */
export function annotsTopDown(annots: readonly PageAnnot[]): PageAnnot[] {
  return [...annots].sort((a, b) => layerOf(b) - layerOf(a) || b.id - a.id);
}

/** 这一点（页面坐标）下面的批注，从上到下；`tolerance` 是框外面多远也算点中。 */
export function annotsAt(
  annots: readonly PageAnnot[],
  point: Point,
  tolerance: number,
): PageAnnot[] {
  return annotsTopDown(
    annots.filter((annot) => rectContainsPoint(inflateRect(annot.bbox, tolerance), point)),
  );
}

/** 这一点下面最上面的那个；没有是 null。指针每动一下都要问，不排序、不另外分配。 */
export function topAnnotAt(
  annots: readonly PageAnnot[],
  point: Point,
  tolerance: number,
): PageAnnot | null {
  let top: PageAnnot | null = null;
  for (const annot of annots) {
    if (!rectContainsPoint(inflateRect(annot.bbox, tolerance), point)) continue;
    if (
      !top ||
      layerOf(annot) > layerOf(top) ||
      (layerOf(annot) === layerOf(top) && annot.id > top.id)
    ) {
      top = annot;
    }
  }
  return top;
}

/** 种类叫什么：“高亮”“便签”“表单域（文本框）”“表单域”。 */
export function annotKindName(annot: Pick<PageAnnot, 'kind' | 'field'>): string {
  if (annot.kind === 'widget' && annot.field) {
    return format(t.annots.widgetKind, { kind: t.annots.fieldKinds[annot.field] });
  }
  return t.annots.kinds[annot.kind];
}

/** 清单里、面板上写的名字：种类加上内容开头或者域的名字（“便签：请核对数量”“表单域（文本框）：PO号”）。 */
export function annotLabel(annot: Pick<PageAnnot, 'kind' | 'field' | 'text'>): string {
  const kind = annotKindName(annot);
  return annot.text ? format(t.annots.label, { kind, text: annot.text }) : kind;
}

/** 几个批注在一句话里怎么说：一个说种类，几个说个数。 */
export function annotsNoun(annots: readonly Pick<PageAnnot, 'kind' | 'field'>[]): string {
  const [only] = annots;
  return only && annots.length === 1
    ? annotKindName(only)
    : format(t.annots.count, { n: annots.length });
}

/** 一页的批注清单；`version` 是引擎列出来时文档的版本，比手里的旧就不要。 */
export interface PageAnnots {
  readonly version: number;
  /** 按引擎的先后（`/Annots` 顺序，编号从小到大） */
  readonly annots: readonly PageAnnot[];
}

/** 选中的批注和表单域：都在同一页上。 */
export interface AnnotSelection {
  /** 页面编号（`store/annots` 的 `annotPageKey`） */
  readonly page: number;
  readonly ids: readonly number[];
}
