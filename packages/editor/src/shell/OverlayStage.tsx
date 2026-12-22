import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { OverlayBasePage } from '@magpdf/protocol';
import type { BoxHandle } from '../document/stampSource';
import { clamp, ptToMm } from '../geometry';
import type { Point } from '../geometry';
import { format, t } from '../i18n';
import {
  clampToPage,
  cropRect,
  defaultPoint,
  distanceMm,
  dragInsets,
  mmText,
  movePoint,
  placePoint,
} from './overlayCut';
import type { CropInsets, PageSize } from './overlayCut';

export type StageMode = 'crop' | 'measure';
export type StageZoom = 1 | 2 | 4;

const HANDLES: readonly BoxHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
/** 页面四周留的空（px）：贴边的手柄、十字露得出来 */
const MARGIN = 12;
/** 量不到显示区域的大小时（测试环境）按这么大算 */
const FALLBACK_VIEW = { width: 480, height: 480 };

type Drag =
  | {
      readonly kind: 'handle';
      readonly handle: BoxHandle;
      /** 按下时指针在页面上的位置和那时的裁剪 */
      readonly start: Point;
      readonly origin: CropInsets;
    }
  | {
      readonly kind: 'point';
      readonly index: number;
      /** 点相对指针的偏移：从点的边上抓住也不会跳 */
      readonly offset: Point;
      /** 拖的过程中最新的两个点 */
      points: readonly Point[];
    };

/** 方向键挪多少（mm）：0.1，按住 Shift 是 1。别的键、带 Ctrl、Alt 的组合是 null。 */
function arrowStep(event: ReactKeyboardEvent): { readonly dx: number; readonly dy: number } | null {
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  const step = event.shiftKey ? 1 : 0.1;
  switch (event.key) {
    case 'ArrowLeft':
      return { dx: -step, dy: 0 };
    case 'ArrowRight':
      return { dx: step, dy: 0 };
    case 'ArrowUp':
      return { dx: 0, dy: -step };
    case 'ArrowDown':
      return { dx: 0, dy: step };
    default:
      return null;
  }
}

/** 页面坐标（pt）换成在页面里占的百分比。 */
const percent = (value: number, size: number) => `${(value / size) * 100}%`;

/**
 * “新建套打模板”左边的底图：裁剪时框上八个手柄，量两点时两个十字。图按“适合”或 2、4 倍显示，放大时在框里
 * 滚动。裁掉的部分盖暗。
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
  const drag = useRef<Drag | null>(null);
  /** 刚放下的点要等画出来才能拿到焦点 */
  const focusPoint = useRef<number | null>(null);
  const [viewSize, setViewSize] = useState(FALLBACK_VIEW);

  useLayoutEffect(() => {
    const node = view.current;
    if (!node) return undefined;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = node;
      if (width > 0 && height > 0) {
        setViewSize((old) =>
          old.width === width && old.height === height ? old : { width, height },
        );
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const fit = Math.min(
    (viewSize.width - 2 * MARGIN) / page.width,
    (viewSize.height - 2 * MARGIN) / page.height,
  );
  const scale = Math.max(fit, 0.01) * zoom;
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
      const start = (content: number) => Math.max(MARGIN, (room - content) / 2);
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

  function pointFrom(event: ReactPointerEvent): Point | null {
    const rect = stage.current?.getBoundingClientRect();
    if (!rect || !(rect.width > 0 && rect.height > 0)) return null;
    return {
      x: ((event.clientX - rect.left) / rect.width) * page.width,
      y: ((event.clientY - rect.top) / rect.height) * page.height,
    };
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0) return;
    const point = pointFrom(event);
    if (!point) return;
    const target = event.target as HTMLElement;
    if (mode === 'crop') {
      const node = target.closest<HTMLElement>('[data-handle]');
      const handle = HANDLES.find((each) => each === node?.dataset.handle);
      if (!node || !handle) return;
      drag.current = { kind: 'handle', handle, start: point, origin: insets };
      node.focus();
    } else {
      const node = target.closest<HTMLElement>('[data-point]');
      const index = node ? Number(node.dataset.point) : null;
      const at = index === null ? undefined : points[index];
      if (node && index !== null && at) {
        const offset = { x: at.x - point.x, y: at.y - point.y };
        drag.current = { kind: 'point', index, offset, points };
        node.focus();
      } else {
        const placed = placePoint(points, point, page);
        drag.current = {
          kind: 'point',
          index: placed.index,
          offset: { x: 0, y: 0 },
          points: placed.points,
        };
        focusPoint.current = placed.index;
        onPoints(placed.points);
      }
    }
    // 不让浏览器把拖动当成选文字、拖图片
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const current = drag.current;
    const point = current && pointFrom(event);
    if (!current || !point) return;
    if (current.kind === 'handle') {
      const dx = ptToMm(point.x - current.start.x);
      const dy = ptToMm(point.y - current.start.y);
      onInsets(dragInsets(current.origin, current.handle, dx, dy, page));
      return;
    }
    const moved = clampToPage(
      { x: point.x + current.offset.x, y: point.y + current.offset.y },
      page,
    );
    current.points = current.points.map((old, i) => (i === current.index ? moved : old));
    onPoints(current.points);
  }

  function endDrag() {
    drag.current = null;
  }

  /** 键盘挪完之后，放大时挪出视野的手柄、十字滚回来。 */
  function reveal(node: HTMLElement) {
    requestAnimationFrame(() => node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }));
  }

  function onHandleKeyDown(handle: BoxHandle, event: ReactKeyboardEvent<HTMLButtonElement>) {
    const step = arrowStep(event);
    if (!step || disabled) return;
    event.preventDefault();
    onInsets(dragInsets(insets, handle, step.dx, step.dy, page));
    reveal(event.currentTarget);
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

  const [x, y, cropWidth, cropHeight] = cropRect(insets, page);
  const [first, second] = points;
  const help = `${ids}-help`;
  const keys = `${ids}-keys`;

  return (
    <div className="mg-overlay-picture">
      <div ref={view} className="mg-overlay-view">
        <div ref={scroll} className="mg-overlay-scroll">
          <div className="mg-overlay-pad" style={{ padding: MARGIN }}>
            <div
              ref={stage}
              className="mg-overlay-stage"
              data-mode={mode}
              role="group"
              aria-label={t.overlayDialog.stage}
              aria-describedby={help}
              tabIndex={mode === 'measure' ? 0 : -1}
              style={{ width, height }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onKeyDown={onStageKeyDown}
            >
              <img
                className="mg-overlay-image"
                src={`data:image/png;base64,${source.png}`}
                alt=""
                draggable={false}
              />
              <svg
                className="mg-overlay-drawing"
                viewBox={`0 0 ${page.width} ${page.height}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path
                  className="mg-overlay-shade"
                  fillRule="evenodd"
                  d={`M0 0H${page.width}V${page.height}H0Z M${x} ${y}h${cropWidth}v${cropHeight}h${-cropWidth}Z`}
                />
                {mode === 'measure' && first && second ? (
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
                ) : null}
              </svg>
              {mode === 'crop' ? (
                <div
                  className="mg-overlay-box"
                  style={{
                    left: percent(x, page.width),
                    top: percent(y, page.height),
                    width: percent(cropWidth, page.width),
                    height: percent(cropHeight, page.height),
                  }}
                >
                  {HANDLES.map((handle) => (
                    <button
                      key={handle}
                      type="button"
                      className="mg-box-handle mg-overlay-handle"
                      data-handle={handle}
                      aria-label={format(t.overlayDialog.handle, {
                        side: t.overlayDialog.handles[handle],
                      })}
                      aria-describedby={keys}
                      disabled={disabled}
                      onKeyDown={(event) => onHandleKeyDown(handle, event)}
                    />
                  ))}
                </div>
              ) : (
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
            </div>
          </div>
        </div>
      </div>
      <p id={help} className="mg-overlay-hint">
        {mode === 'crop' ? t.overlayDialog.stageCrop : t.overlayDialog.stageMeasure}
      </p>
      <p id={keys} hidden>
        {t.overlayDialog.arrowKeys}
      </p>
    </div>
  );
}
