import { useLayoutEffect, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  RefObject,
} from 'react';
import type { BoxHandle } from '../document/stampSource';
import { ptToMm } from '../geometry';
import type { Point } from '../geometry';
import { format, t } from '../i18n';
import { cropRect, dragInsets } from './overlayCut';
import type { CropInsets, PageSize } from './overlayCut';

const HANDLES: readonly BoxHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
/** 图四周留的空（px）：贴边的手柄、十字露得出来 */
export const STAGE_MARGIN = 12;
/** 量不到显示区域的大小时（测试环境）按这么大算 */
const FALLBACK_VIEW = { width: 480, height: 480 };

/** 页面坐标（pt）换成在页面里占的百分比。 */
export const percent = (value: number, size: number) => `${(value / size) * 100}%`;

/** 方向键挪多少（mm）：0.1，按住 Shift 是 1。别的键、带 Ctrl、Alt 的组合是 null。 */
export function arrowStep(
  event: ReactKeyboardEvent,
): { readonly dx: number; readonly dy: number } | null {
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

/** 键盘挪完之后，放大时挪出视野的手柄、十字滚回来。 */
export function reveal(node: HTMLElement): void {
  requestAnimationFrame(() => node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }));
}

/** 显示区域的大小（px），跟着窗口变。 */
export function useViewSize(view: RefObject<HTMLDivElement | null>): {
  readonly width: number;
  readonly height: number;
} {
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
  }, [view]);
  return viewSize;
}

/** 整个页面（pt）在显示区域里刚好放得下的比例（px / pt），四周留 {@link STAGE_MARGIN}。 */
export function fitScale(
  view: { readonly width: number; readonly height: number },
  page: PageSize,
): number {
  const fit = Math.min(
    (view.width - 2 * STAGE_MARGIN) / page.width,
    (view.height - 2 * STAGE_MARGIN) / page.height,
  );
  return Math.max(fit, 0.01);
}

/** 指针在页面上的位置（pt）；量不到画出来的大小时为 null。 */
function pointOnStage(
  stage: HTMLElement | null,
  event: ReactPointerEvent,
  page: PageSize,
): Point | null {
  const rect = stage?.getBoundingClientRect();
  if (!rect || !(rect.width > 0 && rect.height > 0)) return null;
  return {
    x: ((event.clientX - rect.left) / rect.width) * page.width,
    y: ((event.clientY - rect.top) / rect.height) * page.height,
  };
}

/** 正拖着哪个手柄：按下时指针在页面上的位置和那时的裁剪 */
interface HandleDrag {
  readonly handle: BoxHandle;
  readonly start: Point;
  readonly origin: CropInsets;
}

/**
 * 一张图和上面的裁剪框：框外盖暗，框上八个手柄能拖，点中一个手柄后方向键挪 0.1 mm（按住 Shift 是 1 mm）。
 * “新建套打模板”的底图和“裁剪图片”的整张图都用它。坐标是 `page` 里的（pt，左上角为原点，y 向下）。
 *
 * 套打“量两点”时没有框（不给 `onInsets`），图上点的、拖的由调用的人处理（`onPress`、`onDrag`、`onRelease`），
 * 两个点画在 `children` 里，连线画在 `drawing` 里。
 */
export function CropStage({
  stageRef,
  page,
  width,
  height,
  src,
  insets,
  onInsets,
  disabled,
  mode,
  label,
  describedBy,
  keysId,
  tabIndex,
  onPress,
  onDrag,
  onRelease,
  onKeyDown,
  drawing,
  children,
}: {
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly page: PageSize;
  /** 画出来的大小（px） */
  readonly width: number;
  readonly height: number;
  readonly src: string;
  /** 四边各裁掉多少（mm）：框是剩下的部分，外面盖暗 */
  readonly insets: CropInsets;
  /** 给了就画框、手柄能拖 */
  readonly onInsets?: ((insets: CropInsets) => void) | undefined;
  readonly disabled: boolean;
  /** 现在在做什么（样式里看它换光标） */
  readonly mode: string;
  readonly label: string;
  readonly describedBy: string;
  /** “方向键移动……”那句话的 id，指给手柄 */
  readonly keysId: string;
  readonly tabIndex: number;
  /** 没有框时按在图上：返回 true 表示开始拖了（之后的指针移动交给 `onDrag`） */
  readonly onPress?:
    ((event: ReactPointerEvent<HTMLDivElement>, point: Point) => boolean) | undefined;
  readonly onDrag?: ((point: Point) => void) | undefined;
  readonly onRelease?: (() => void) | undefined;
  readonly onKeyDown?: ((event: ReactKeyboardEvent<HTMLDivElement>) => void) | undefined;
  readonly drawing?: ReactNode;
  readonly children?: ReactNode;
}) {
  const drag = useRef<HandleDrag | null>(null);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0) return;
    const point = pointOnStage(stageRef.current, event, page);
    if (!point) return;
    if (onInsets) {
      const node = (event.target as HTMLElement).closest<HTMLElement>('[data-handle]');
      const handle = HANDLES.find((each) => each === node?.dataset.handle);
      if (!node || !handle) return;
      drag.current = { handle, start: point, origin: insets };
      node.focus();
    } else if (!onPress?.(event, point)) {
      return;
    }
    // 不让浏览器把拖动当成选文字、拖图片
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const point = pointOnStage(stageRef.current, event, page);
    if (!point) return;
    const current = drag.current;
    if (!current) {
      onDrag?.(point);
      return;
    }
    const dx = ptToMm(point.x - current.start.x);
    const dy = ptToMm(point.y - current.start.y);
    onInsets?.(dragInsets(current.origin, current.handle, dx, dy, page));
  }

  function endDrag() {
    drag.current = null;
    onRelease?.();
  }

  function onHandleKeyDown(handle: BoxHandle, event: ReactKeyboardEvent<HTMLButtonElement>) {
    const step = arrowStep(event);
    if (!step || disabled || !onInsets) return;
    event.preventDefault();
    onInsets(dragInsets(insets, handle, step.dx, step.dy, page));
    reveal(event.currentTarget);
  }

  const [x, y, cropWidth, cropHeight] = cropRect(insets, page);

  return (
    <div
      ref={stageRef}
      className="mg-overlay-stage"
      data-mode={mode}
      role="group"
      aria-label={label}
      aria-describedby={describedBy}
      tabIndex={tabIndex}
      style={{ width, height }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onKeyDown={onKeyDown}
    >
      <img className="mg-overlay-image" src={src} alt="" draggable={false} />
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
        {drawing}
      </svg>
      {onInsets ? (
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
              aria-label={format(t.cropBox.handle, { side: t.cropBox.handles[handle] })}
              aria-describedby={keysId}
              disabled={disabled}
              onKeyDown={(event) => onHandleKeyDown(handle, event)}
            />
          ))}
        </div>
      ) : null}
      {children}
    </div>
  );
}
