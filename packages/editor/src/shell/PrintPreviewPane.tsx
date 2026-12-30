import { useId } from 'react';
import type { PrintPreview } from '@magpdf/protocol';
import { format, t } from '../i18n';
import { barcodeBox, previewClipPath, sheetSize } from './previewGeometry';
import type { Box } from './previewGeometry';

/** 预览框（CSS 像素）：整张纸按比例放进这个框。 */
export const PREVIEW_BOX_WIDTH = 340;
export const PREVIEW_BOX_HEIGHT = 400;
/** 还没有预览时的纸张（A4 的比例）。 */
const PLACEHOLDER = { width: 240, height: 340 };
/** 红色斜线的间距和线宽（CSS 像素）。 */
const HATCH_GAP_PX = 6;
const HATCH_STROKE_PX = 1.2;
/** 有问题的条码的框离条码多远（CSS 像素）：框线不压在条上。 */
const MARK_PAD_PX = 2;

/** 预览上要框出来的一个条码。 */
export interface BarcodeMark {
  readonly key: string;
  /** 条码的外接矩形：左、上、右、下，纸张坐标（pt） */
  readonly rect: Box;
  /** 清单里点中的那一个：框画得更重 */
  readonly selected: boolean;
}

/** 翻页按什么说：一页一张时是页，每张纸打多页时是张（双面时是面）。 */
export type PreviewUnit = 'page' | 'sheet' | 'side';

/** 翻页那一行和预览图的说明。 */
function pagerLabels(unit: PreviewUnit) {
  if (unit === 'sheet') return t.print.sheetPager;
  if (unit === 'side') return t.print.sidePager;
  const { previous, next, atFirst, atLast, pager, previewAlt: alt } = t.print;
  return { previous, next, atFirst, atLast, pager, alt };
}

/**
 * 打印预览：整张纸的位图，上面叠一层 SVG——可打印区域的虚线框，和页面落在可打印区域外面（打不出来）的部分用
 * 红色斜线标出来（每张纸打多页时逐页标），再加上条码检查找出的有问题的条码（`marks`）的框。下面是翻页的
 * “第 i / n 页”（每张纸打多页时按张翻，`turnBy`）。
 */
export function PrintPreviewPane({
  preview,
  loading,
  problem,
  waiting,
  turnBy,
  page,
  index,
  count,
  marks,
  onTurn,
}: {
  /** 最近一次画好的预览；设置变了、新的还在路上时还是它（压暗显示） */
  readonly preview: PrintPreview | null;
  readonly loading: boolean;
  /** 预览没有画成：原因 */
  readonly problem: string | null;
  /** 设置还没填对，没有预览可看 */
  readonly waiting: boolean;
  readonly turnBy: PreviewUnit;
  /** 预览的是文档的第几页（从 0 数）；没有时是 null。每张纸打多页时是这一张的第一页 */
  readonly page: number | null;
  /** 在要打印的页（张、面）里翻到第几个（从 0 数）、一共几个 */
  readonly index: number;
  readonly count: number;
  /** 这一页上有问题的条码，画成框叠在预览上；预览和它对不上（设置刚改）时给空的 */
  readonly marks: readonly BarcodeMark[];
  readonly onTurn: (delta: -1 | 1) => void;
}) {
  const patternId = `hatch-${useId().replace(/[^\w-]/g, '')}`;
  const image = problem || waiting ? null : preview;
  const sheet = image ? sheetSize(image.paper, PREVIEW_BOX_WIDTH, PREVIEW_BOX_HEIGHT) : PLACEHOLDER;
  const message = problem
    ? format(t.print.previewFailed, { reason: problem })
    : waiting
      ? t.print.previewWaiting
      : loading
        ? t.print.previewLoading
        : null;
  const path = image ? previewClipPath(image) : null;
  const labels = pagerLabels(turnBy);
  // 斜线的间距按屏幕上的像素算，换成纸张的单位（pt）
  const unit = image ? image.paper[0] / sheet.width : 1;
  return (
    <div className="mg-print-preview">
      <figure className="mg-print-figure" aria-label={t.print.preview} aria-busy={loading}>
        <div
          className={`mg-print-sheet${image ? '' : ' mg-print-blank'}${loading ? ' mg-print-stale' : ''}`}
          style={{ width: sheet.width, aspectRatio: `${sheet.width} / ${sheet.height}` }}
        >
          {image ? (
            <>
              <img
                src={`data:image/png;base64,${image.png}`}
                alt={
                  page === null
                    ? ''
                    : format(labels.alt, { n: (turnBy === 'page' ? page : index) + 1 })
                }
                draggable={false}
              />
              <svg
                viewBox={`0 0 ${image.paper[0]} ${image.paper[1]}`}
                preserveAspectRatio="none"
                aria-hidden
              >
                <defs>
                  <pattern
                    id={patternId}
                    patternUnits="userSpaceOnUse"
                    width={HATCH_GAP_PX * unit}
                    height={HATCH_GAP_PX * unit}
                    patternTransform="rotate(45)"
                  >
                    <line
                      className="mg-print-hatch"
                      x1={0}
                      y1={0}
                      x2={0}
                      y2={HATCH_GAP_PX * unit}
                      strokeWidth={HATCH_STROKE_PX * unit}
                    />
                  </pattern>
                </defs>
                <rect
                  className="mg-print-printable"
                  x={image.printable[0]}
                  y={image.printable[1]}
                  width={Math.max(0, image.printable[2] - image.printable[0])}
                  height={Math.max(0, image.printable[3] - image.printable[1])}
                  vectorEffect="non-scaling-stroke"
                />
                {path ? (
                  <path
                    className="mg-print-clipped"
                    d={path}
                    fillRule="evenodd"
                    fill={`url(#${patternId})`}
                  />
                ) : null}
                {marks.map((mark) => {
                  const box = barcodeBox(mark.rect, image.paper, MARK_PAD_PX * unit);
                  return box ? (
                    <rect
                      key={mark.key}
                      className={`mg-print-barcode-mark${mark.selected ? ' is-selected' : ''}`}
                      x={box[0]}
                      y={box[1]}
                      width={box[2] - box[0]}
                      height={box[3] - box[1]}
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null;
                })}
              </svg>
            </>
          ) : null}
          {message ? (
            <p className="mg-print-sheet-message" role="status">
              {message}
            </p>
          ) : null}
        </div>
      </figure>
      {count > 0 ? (
        <div className="mg-print-pager">
          {/* 只有一张时不出箭头（灰着的按钮看着像坏了）；翻到头的那个停上去说原因 */}
          {count > 1 ? (
            <button
              type="button"
              aria-label={labels.previous}
              title={index <= 0 ? labels.atFirst : labels.previous}
              disabled={index <= 0}
              onClick={() => onTurn(-1)}
            >
              ‹
            </button>
          ) : null}
          <span>{format(labels.pager, { i: index + 1, n: count })}</span>
          {count > 1 ? (
            <button
              type="button"
              aria-label={labels.next}
              title={index >= count - 1 ? labels.atLast : labels.next}
              disabled={index >= count - 1}
              onClick={() => onTurn(1)}
            >
              ›
            </button>
          ) : null}
        </div>
      ) : null}
      {image?.clipped ? (
        <p className="mg-print-clipped-note">
          {path ? t.print.clippedNote : t.print.clippedOutsideNote}
        </p>
      ) : null}
    </div>
  );
}
