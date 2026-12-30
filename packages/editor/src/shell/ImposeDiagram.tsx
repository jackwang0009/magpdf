import type { ImposeLayout } from '@magpdf/protocol';
import { format, t } from '../i18n';
import { cellProblem, cellRect, rangeProblem, sheetPlacements } from './imposeLayout';
import type { ImposeCheck, Placement } from './imposeLayout';
import type { PageSize } from './splitGrid';

/** 示意图最多画多大（CSS 像素）：纸按比例缩到这个框里。 */
const BOX_WIDTH = 280;
const BOX_HEIGHT = 400;
/** 页码的字号最大多少（pt，随示意图一起缩小） */
const MAX_NUMBER_PT = 72;

export interface ImposeDiagramProps {
  readonly layout: ImposeLayout;
  /** 要拼的页（文档里的页序号，按先后） */
  readonly pages: readonly number[];
  /** 这几页显示出来的宽、高，和 `pages` 一一对应 */
  readonly sizes: readonly PageSize[];
  /** 检查的结果；页码范围写得不对时是 null */
  readonly check: ImposeCheck | null;
  /** 第一页的缩略图；拿不到是 null */
  readonly image: string | null;
}

/**
 * 拼版的示意图：第一张纸——纸、页边距、每一格，格子里画页面落在哪（缩放、转过之后）和页码，转了 90° 的页码横过来写；
 * 要拼的第一页画缩略图。拼不了时只画纸和格子（版面本身画得出来的话）。
 */
export function ImposeDiagram({ layout, pages, sizes, check, image }: ImposeDiagramProps) {
  const [width, height] = layout.sheet;
  const drawable = width > 0 && height > 0 && Number.isFinite(width + height);
  const scale = drawable ? Math.min(BOX_WIDTH / width, BOX_HEIGHT / height) : 1;
  const gridDrawable = drawable && !rangeProblem(layout) && !cellProblem(layout);
  const cells = gridDrawable
    ? Array.from({ length: layout.cols * layout.rows }, (_, index) => cellRect(layout, index))
    : [];
  const placed = check?.ok ? sheetPlacements(layout, sizes, 0) : [];
  const { top, right, bottom, left } = layout.margins;
  // 页边距是 0 时线和纸边重在一起，不画
  const margins =
    drawable &&
    [top, right, bottom, left].every((margin) => margin >= 0) &&
    [top, right, bottom, left].some((margin) => margin > 0) &&
    width - left - right > 0 &&
    height - top - bottom > 0;
  return (
    <figure className="mg-impose-preview">
      <svg
        role="img"
        aria-label={t.impose.previewLabel}
        width={drawable ? width * scale : BOX_WIDTH}
        height={drawable ? height * scale : BOX_HEIGHT}
        {...(drawable ? { viewBox: `0 0 ${width} ${height}` } : {})}
      >
        <rect className="mg-impose-paper" x={0} y={0} width="100%" height="100%" />
        {margins ? (
          <rect
            className="mg-impose-margin"
            x={left}
            y={top}
            width={width - left - right}
            height={height - top - bottom}
          />
        ) : null}
        {cells.map(([x, y, x2, y2], index) => (
          <rect key={index} className="mg-impose-cell" x={x} y={y} width={x2 - x} height={y2 - y} />
        ))}
        {placed.map((placement) => (
          <PlacedPage
            key={placement.cell}
            placement={placement}
            number={(pages[placement.page] ?? 0) + 1}
            image={placement.page === 0 ? image : null}
          />
        ))}
      </svg>
      <figcaption className="mg-dialog-meta">
        {check?.ok ? format(t.impose.previewCaption, { n: check.sheets }) : t.impose.previewLabel}
      </figcaption>
    </figure>
  );
}

function PlacedPage({
  placement,
  number,
  image,
}: {
  readonly placement: Placement;
  /** 文档里的页码（从 1 数） */
  readonly number: number;
  readonly image: string | null;
}) {
  const [left, top, right, bottom] = placement.rect;
  const width = right - left;
  const height = bottom - top;
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  return (
    <g data-cell={placement.cell} data-page={number}>
      {image === null ? null : placement.rotated ? (
        // 缩略图是页面正着的样子：宽高对调着画，再逆时针转 90° 落进矩形里
        <image
          href={image}
          width={height}
          height={width}
          transform={`translate(${left} ${bottom}) rotate(-90)`}
          preserveAspectRatio="none"
        />
      ) : (
        <image
          href={image}
          x={left}
          y={top}
          width={width}
          height={height}
          preserveAspectRatio="none"
        />
      )}
      <rect className="mg-impose-page" x={left} y={top} width={width} height={height} />
      <text
        className="mg-impose-number"
        x={x}
        y={y}
        fontSize={Math.min(MAX_NUMBER_PT, Math.min(width, height) * 0.45)}
        {...(placement.rotated ? { transform: `rotate(-90 ${x} ${y})` } : {})}
      >
        {number}
      </text>
    </g>
  );
}
