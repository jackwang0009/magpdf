/**
 * 数值框前面的名称上按住左右拖改值（《交互设计》第 1 节、方案 8.3）：移动超过几像素才算拖（没超过照旧是点名称，
 * 焦点进框）；每 1 px 改一步，Shift ×10、Ctrl ×0.1；拖着按 Esc 放弃，这个 Esc 不再往下传。指针捕获在名称上，拖出
 * 窗口也认；拖完不让名称的点击把焦点给框。
 */
import { useEffect, useRef } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';

/** 移动超过这么多像素才算拖。 */
export const SCRUB_THRESHOLD = 3;

export interface ScrubOptions {
  /** 现在的值（框里的单位），开始拖时读一次；null 时拖不动 */
  readonly value: number | null;
  /** 每 1 px 改多少 */
  readonly step: number;
  /** 留几位小数 */
  readonly decimals: number;
  readonly disabled?: boolean;
  /** 值必须大于 0 */
  readonly positive?: boolean;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  /** 拖着，值变了 */
  readonly onScrub: (value: number) => void;
  /** 松开：`from` 是拖之前的值 */
  readonly onRelease: (value: number, from: number) => void;
  /** 放弃（按了 Esc、指针被打断） */
  readonly onCancel: (from: number) => void;
}

interface Drag {
  readonly pointer: number;
  readonly element: Element;
  readonly startX: number;
  lastX: number;
  /** 超过阈值以后才有：拖之前的值、没取整的现在值、给出去过的值 */
  moving: { readonly from: number; raw: number; value: number } | null;
}

export function useScrub(options: ScrubOptions) {
  const latest = useRef(options);
  latest.current = options;
  const drag = useRef<Drag | null>(null);
  /** 刚拖过：松开后名称收到的 click 不能再把焦点给框 */
  const dragged = useRef(false);
  const escape = useRef<((event: Event) => void) | null>(null);

  const clamp = (value: number) => {
    const { min, max, positive, decimals } = latest.current;
    const floor = positive ? Math.max(min ?? -Infinity, 10 ** -decimals) : (min ?? -Infinity);
    return Math.min(Math.max(value, floor), max ?? Infinity);
  };

  const stopListening = () => {
    const listener = escape.current;
    if (!listener) return;
    escape.current = null;
    window.removeEventListener('keydown', listener, true);
    window.removeEventListener('cancel', listener, true);
  };

  const finish = (cancelled: boolean) => {
    const now = drag.current;
    drag.current = null;
    stopListening();
    if (!now?.moving) return;
    dragged.current = true;
    if (cancelled) latest.current.onCancel(now.moving.from);
    else latest.current.onRelease(now.moving.value, now.moving.from);
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;

  // 拖着的时候框没了（换了选区、关了对话框）：当作放弃
  useEffect(() => () => finishRef.current(true), []);

  const listenEscape = () => {
    const listener = (event: Event) => {
      // 对话框的 cancel 事件也拦下：Esc 只放弃这一次拖动
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event instanceof KeyboardEvent) finishRef.current(true);
    };
    escape.current = listener;
    window.addEventListener('keydown', listener, true);
    window.addEventListener('cancel', listener, true);
  };

  const onPointerDown = (event: ReactPointerEvent) => {
    dragged.current = false;
    const { disabled, value } = latest.current;
    if (event.button !== 0 || disabled || value === null) return;
    const element = event.currentTarget;
    element.setPointerCapture?.(event.pointerId);
    drag.current = {
      pointer: event.pointerId,
      element,
      startX: event.clientX,
      lastX: event.clientX,
      moving: null,
    };
  };

  const onPointerMove = (event: ReactPointerEvent) => {
    const now = drag.current;
    if (!now || now.pointer !== event.pointerId) return;
    if (!now.moving) {
      if (Math.abs(event.clientX - now.startX) <= SCRUB_THRESHOLD) return;
      const from = latest.current.value;
      if (from === null) return;
      now.moving = { from, raw: from, value: from };
      listenEscape();
    }
    const { step, decimals } = latest.current;
    const speed = event.shiftKey ? 10 : event.ctrlKey || event.metaKey ? 0.1 : 1;
    const moving = now.moving;
    moving.raw = clamp(moving.raw + (event.clientX - now.lastX) * step * speed);
    now.lastX = event.clientX;
    const value = clamp(Number(moving.raw.toFixed(decimals)));
    if (value === moving.value) return;
    moving.value = value;
    latest.current.onScrub(value);
  };

  const onPointerUp = (event: ReactPointerEvent) => {
    if (drag.current?.pointer === event.pointerId) finish(false);
  };

  const onPointerCancel = (event: ReactPointerEvent) => {
    if (drag.current?.pointer === event.pointerId) finish(true);
  };

  const onClick = (event: ReactMouseEvent) => {
    if (!dragged.current) return;
    dragged.current = false;
    // 名称在 <label> 里时，默认动作是把焦点给框
    event.preventDefault();
  };

  const draggable = !options.disabled && options.value !== null;
  return {
    'data-scrub': draggable ? '' : undefined,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture: onPointerCancel,
    onClick,
  };
}
