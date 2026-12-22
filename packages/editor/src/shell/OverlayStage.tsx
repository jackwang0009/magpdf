import { useId, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { OverlayBasePage } from '@magpdf/protocol';
import { clamp } from '../geometry';
import type { Point } from '../geometry';
import { format, t } from '../i18n';
import {
  arrowStep,
  CropStage,
  fitScale,
  percent,
  reveal,
  STAGE_MARGIN,
  useViewSize,
} from './CropStage';
import { clampToPage, defaultPoint, distanceMm, mmText, movePoint, placePoint } from './overlayCut';
import type { CropInsets, PageSize } from './overlayCut';

export type StageMode = 'crop' | 'measure';
export type StageZoom = 1 | 2 | 4;

/** 正拖着的那个点 */
interface PointDrag {
  readonly index: number;
  /** 点相对指针的偏移：从点的边上抓住也不会跳 */
  readonly offset: Point;
  /** 拖的过程中最新的两个点 */
  points: readonly Point[];
}

/**
 * “新建套打模板”左边的底图：裁剪时框上八个手柄，量两点时两个十字。图按“适合”或 2、4 倍显示，放大时在框里
 * 滚动。裁掉的部分盖暗。框和手柄见 {@link CropStage}。
 */
export function OverlayStage({
  source,
  mode,
  zoom,
  insets,
  onInsets,
  points,
  onPoints,
  disabled,
}: {
  readonly source: OverlayBasePage;
  readonly mode: StageMode;
  readonly zoom: StageZoom;
  readonly insets: CropInsets;
  readonly onInsets: (insets: CropInsets) => void;
  readonly points: readonly Point[];
  readonly onPoints: (points: readonly Point[]) => void;
  readonly disabled: boolean;
}) {
  const page: PageSize = { width: source.pageWidth, height: source.pageHeight };
  const ids = useId();
  const view = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<PointDrag | null>(null);
  /** 刚放下的点要等画出来才能拿到焦点 */
  const focusPoint = useRef<number | null>(null);
  const viewSize = useViewSize(view);

  const scale = fitScale(viewSize, page) * zoom;
  const width = page.width * scale;
  const height = page.height * scale;

  // 换缩放时，原来看着的地方还在中间
  const shown = useRef<{ readonly width: number; readonly height: number } | null>(null);
  useLayoutEffect(() => {
    const node = scroll.current;
    const before = shown.current;
    shown.current = { width, height };
    if (!node || !before || (before.width === width && before.height === height)) return;
    const keep = (offset: number, room: number, from: number, to: number) => {
      const start = (content: number) => Math.max(STAGE_MARGIN, (room - content) / 2);
      const ratio = clamp((offset + room / 2 - start(from)) / from, 0, 1);
      return ratio * to + start(to) - room / 2;
    };
    node.scrollLeft = keep(node.scrollLeft, node.clientWidth, before.width, width);
    node.scrollTop = keep(node.scrollTop, node.clientHeight, before.height, height);
  }, [width, height]);

  useLayoutEffect(() => {
    const index = focusPoint.current;
    if (index === null) return;
    focusPoint.current = null;
    stage.current?.querySelector<HTMLElement>(`[data-point="${index}"]`)?.focus();
  }, [points]);

  /** 量两点时按在图上：抓住一个点，或者放下一个。返回 true 表示开始拖了。 */
  function pressPoint(event: ReactPointerEvent<HTMLDivElement>, point: Point): boolean {
    const node = (event.target as HTMLElement).closest<HTMLElement>('[data-point]');
    const index = node ? Number(node.dataset.point) : null;
    const at = index === null ? undefined : points[index];
    if (node && index !== null && at) {
      const offset = { x: at.x - point.x, y: at.y - point.y };
      drag.current = { index, offset, points };
      node.focus();
    } else {
      const placed = placePoint(points, point, page);
      drag.current = { index: placed.index, offset: { x: 0, y: 0 }, points: placed.points };
      focusPoint.current = placed.index;
      onPoints(placed.points);
    }
    return true;
  }

  function dragPoint(point: Point) {
    const current = drag.current;
    if (!current) return;
    const moved = clampToPage(
      { x: point.x + current.offset.x, y: point.y + current.offset.y },
      page,
    );
    current.points = current.points.map((old, i) => (i === current.index ? moved : old));
    onPoints(current.points);
  }

  function onPointKeyDown(index: number, event: ReactKeyboardEvent<HTMLButtonElement>) {
    const step = arrowStep(event);
    if (!step || disabled) return;
    event.preventDefault();
    onPoints(points.map((old, i) => (i === index ? movePoint(old, step.dx, step.dy, page) : old)));
    reveal(event.currentTarget);
  }

  function onStageKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || mode !== 'measure' || disabled) return;
    if ((event.key === 'Enter' || event.key === ' ') && points.length < 2) {
      event.preventDefault();
      focusPoint.current = points.length;
      onPoints([...points, defaultPoint(points.length, insets, page)]);
    }
  }

  const [first, second] = points;
  const help = `${ids}-help`;
  const keys = `${ids}-keys`;

  return (
    <div className="mg-overlay-picture">
      <div ref={view} className="mg-overlay-view">
        <div ref={scroll} className="mg-overlay-scroll">
          <div className="mg-overlay-pad" style={{ padding: STAGE_MARGIN }}>
            <CropStage
              stageRef={stage}
              page={page}
              width={width}
              height={height}
              src={`data:image/png;base64,${source.png}`}
              insets={insets}
              onInsets={mode === 'crop' ? onInsets : undefined}
              disabled={disabled}
              mode={mode}
              label={t.overlayDialog.stage}
              describedBy={help}
              keysId={keys}
              tabIndex={mode === 'measure' ? 0 : -1}
              onPress={mode === 'measure' ? pressPoint : undefined}
              onDrag={dragPoint}
              onRelease={() => {
                drag.current = null;
              }}
              onKeyDown={onStageKeyDown}
              drawing={
                mode === 'measure' && first && second ? (
                  <g className="mg-overlay-ruler">
                    {['halo', 'line'].map((name) => (
                      <line
                        key={name}
                        className={`mg-overlay-ruler-${name}`}
                        x1={first.x}
                        y1={first.y}
                        x2={second.x}
                        y2={second.y}
                        vectorEffect="non-scaling-stroke"
                      />
                    ))}
                  </g>
                ) : null
              }
            >
              {mode === 'crop' ? null : (
                <>
                  {points.map((point, index) => (
                    <button
                      key={index}
                      type="button"
                      className="mg-overlay-point"
                      data-point={index}
                      aria-label={format(t.overlayDialog.point, { n: index + 1 })}
                      aria-describedby={keys}
                      disabled={disabled}
                      style={{
                        left: percent(point.x, page.width),
                        top: percent(point.y, page.height),
                      }}
                      onKeyDown={(event) => onPointKeyDown(index, event)}
                    />
                  ))}
                  {first && second ? (
                    <span
                      className="mg-overlay-distance"
                      style={{
                        left: percent((first.x + second.x) / 2, page.width),
                        top: percent((first.y + second.y) / 2, page.height),
                      }}
                    >
                      {format(t.overlayDialog.distance, { mm: mmText(distanceMm(first, second)) })}
                    </span>
                  ) : null}
                </>
              )}
            </CropStage>
          </div>
        </div>
      </div>
      <p id={help} className="mg-overlay-hint">
        {mode === 'crop' ? t.overlayDialog.stageCrop : t.overlayDialog.stageMeasure}
      </p>
      <p id={keys} hidden>
        {t.cropBox.arrowKeys}
      </p>
    </div>
  );
}
