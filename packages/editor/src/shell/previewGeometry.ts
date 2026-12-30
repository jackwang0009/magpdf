import type { PrintPreview } from '@magpdf/protocol';

/** 矩形：左、上、右、下（pt），纸张左上角为原点，y 向下（和 `PrintPreview` 里的一样）。 */
export type Box = readonly [number, number, number, number];

/** 两个矩形重叠的部分；没有重叠（连边都不挨着）时是 null。 */
export function overlap(a: Box, b: Box): Box | null {
  const box: Box = [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
  return box[2] > box[0] && box[3] > box[1] ? box : null;
}

function boxPath(box: Box): string {
  return `M${box[0]} ${box[1]}H${box[2]}V${box[3]}H${box[0]}Z`;
}

/**
 * 页面落在纸上、却在可打印区域外面的部分（预览上用红色斜线标出来），写成奇偶填充的 SVG 路径：外框是页面在纸上
 * 看得见的部分，里面挖掉可打印区域。没有被裁掉的部分（`clipped` 为假、页面整个在纸外）时是 null；被裁掉的全在
 * 纸张外面、纸上没有地方可标时（可打印区域就是整张纸，页面比纸大）也是 null。
 */
export function clippedPath(
  preview: Pick<PrintPreview, 'paper' | 'printable' | 'placement' | 'clipped'>,
): string | null {
  if (!preview.clipped) return null;
  const onPaper = overlap(preview.placement, [0, 0, preview.paper[0], preview.paper[1]]);
  if (!onPaper) return null;
  const printable = overlap(onPaper, preview.printable);
  if (!printable) return boxPath(onPaper);
  // 页面在纸上的部分全在可打印区域里（差不到 0.5 pt）：没有可标的
  const covered = printable.every((edge, index) => Math.abs(edge - onPaper[index]!) < 0.5);
  return covered ? null : boxPath(onPaper) + boxPath(printable);
}

/**
 * 预览上要画斜线的地方：一页一张时就是 {@link clippedPath}；每张纸打多页时逐页算（每一页落在哪里、有没有被切看
 * `pages`），拼成一条路径。页和页不重叠，奇偶填充各算各的。
 */
export function previewClipPath(
  preview: Pick<PrintPreview, 'paper' | 'printable' | 'placement' | 'clipped' | 'pages'>,
): string | null {
  const { paper, printable, pages = [] } = preview;
  if (pages.length === 0) return clippedPath(preview);
  const parts = pages.flatMap(
    ({ placement, clipped }) => clippedPath({ paper, printable, placement, clipped }) ?? [],
  );
  return parts.length > 0 ? parts.join('') : null;
}

/**
 * 条码在预览图上的框：条码的外接矩形（`rect`，纸张坐标，pt）向四周放宽 `pad`（框线不压在条上），再裁到纸张里。
 * 预览上的 SVG 层和整张纸用同一个坐标系（`viewBox` 就是纸张的宽高），所以结果可以直接画在上面。条码可以有一部分在
 * 纸外面（被裁掉的），那一部分不画。左右、上下写反了的矩形先摆正；矩形有一边不是数、整个落在纸外面时是 null。
 */
export function barcodeBox(rect: Box, paper: readonly [number, number], pad = 0): Box | null {
  if (!rect.every(Number.isFinite)) return null;
  const [x0, y0, x1, y1] = rect;
  return overlap(
    [
      Math.min(x0, x1) - pad,
      Math.min(y0, y1) - pad,
      Math.max(x0, x1) + pad,
      Math.max(y0, y1) + pad,
    ],
    [0, 0, paper[0], paper[1]],
  );
}

/** 纸张画在 `maxWidth`×`maxHeight`（CSS 像素）的框里，保持比例放得下的大小。 */
export function sheetSize(
  paper: readonly [number, number],
  maxWidth: number,
  maxHeight: number,
): { readonly width: number; readonly height: number } {
  const [width, height] = paper;
  if (!(width > 0 && height > 0)) return { width: maxWidth, height: maxHeight };
  const scale = Math.min(maxWidth / width, maxHeight / height);
  return {
    width: Math.max(4, Math.round(width * scale)),
    height: Math.max(4, Math.round(height * scale)),
  };
}
