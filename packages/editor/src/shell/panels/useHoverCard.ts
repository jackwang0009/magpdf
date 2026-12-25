/**
 * 组件面板悬停大图的计时和收起规则（《交互设计》5.1）：
 *
 * - 指针停在一张卡片上 600 ms 才出大图；键盘焦点停在卡片上也一样；
 * - 已经出着一张时移到旁边的卡片马上换过去；离开所有卡片过了 300 ms 才重新等；
 * - 指针移开、按下、开始拖、滚动、按任意键马上收，焦点走了也收；
 * - `blocked`（手里拿着组件、正在拖着）时不出。
 */
import { useEffect, useState } from 'react';

/** 停多久出大图 */
export const HOVER_CARD_DELAY_MS = 600;
/** 离开卡片以后这么久之内停到另一张上，不再等 */
export const HOVER_CARD_WARM_MS = 300;

export interface HoverTarget<T> {
  /** 停在哪个元素上，大图照它摆 */
  readonly anchor: HTMLElement;
  readonly content: T;
}

export interface HoverTriggers<T> {
  /** 指针进了卡片，或者键盘焦点到了卡片上 */
  readonly enter: (anchor: HTMLElement, content: T) => void;
  /** 指针离开了卡片 */
  readonly leave: (anchor: HTMLElement) => void;
  /** 焦点离开了卡片 */
  readonly blur: (anchor: HTMLElement) => void;
}

class HoverCardTimer<T> implements HoverTriggers<T> {
  /** 出着大图的卡片 */
  private shown: HTMLElement | null = null;
  /** 正在等 600 ms 的卡片 */
  private waiting: HTMLElement | null = null;
  private delay: number | undefined;
  private cooling: number | undefined;
  /** 出着一张、或者刚离开不久：下一张马上出 */
  private warm = false;
  private blocked = false;

  constructor(private readonly onChange: (target: HoverTarget<T> | null) => void) {}

  readonly enter = (anchor: HTMLElement, content: T): void => {
    if (this.blocked) return;
    this.stopWaiting();
    if (this.warm) {
      this.show({ anchor, content });
      return;
    }
    this.waiting = anchor;
    this.delay = window.setTimeout(() => this.show({ anchor, content }), HOVER_CARD_DELAY_MS);
  };

  readonly leave = (anchor: HTMLElement): void => {
    if (this.waiting === anchor) this.stopWaiting();
    if (this.shown !== anchor) return;
    this.hide();
    window.clearTimeout(this.cooling);
    this.cooling = window.setTimeout(() => {
      this.warm = false;
    }, HOVER_CARD_WARM_MS);
  };

  readonly blur = (anchor: HTMLElement): void => {
    if (this.waiting === anchor) this.stopWaiting();
    if (this.shown === anchor) this.dismiss();
  };

  /** 马上收起，下一张照样要等。 */
  readonly dismiss = (): void => {
    this.stopWaiting();
    window.clearTimeout(this.cooling);
    this.warm = false;
    if (this.shown) this.hide();
  };

  setBlocked(blocked: boolean): void {
    this.blocked = blocked;
    if (blocked) this.dismiss();
  }

  /** 按下、按键、滚轮、滚动、开始拖的时候收起。返回撤掉监听（顺带收起）。 */
  listen(target: Window): () => void {
    // 滚动只管卡片所在的那一层（它跟着挪了）
    const scrolled = (event: Event) => {
      const anchor = this.shown ?? this.waiting;
      if (anchor && event.target instanceof Node && event.target.contains(anchor)) this.dismiss();
    };
    const events = ['pointerdown', 'wheel', 'dragstart'] as const;
    for (const type of events) {
      target.addEventListener(type, this.dismiss, { capture: true, passive: true });
    }
    // 大图出着时按 Esc 只收大图，不往外传：不然同一下 Esc 还会取消画布上的选择
    const pressed = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && this.shown) event.stopPropagation();
      this.dismiss();
    };
    target.addEventListener('keydown', pressed, { capture: true, passive: true });
    target.addEventListener('scroll', scrolled, true);
    return () => {
      for (const type of events) target.removeEventListener(type, this.dismiss, true);
      target.removeEventListener('keydown', pressed, true);
      target.removeEventListener('scroll', scrolled, true);
      this.dismiss();
    };
  }

  private show(target: HoverTarget<T>): void {
    this.stopWaiting();
    window.clearTimeout(this.cooling);
    this.warm = true;
    this.shown = target.anchor;
    this.onChange(target);
  }

  private hide(): void {
    this.shown = null;
    this.onChange(null);
  }

  private stopWaiting(): void {
    window.clearTimeout(this.delay);
    this.waiting = null;
  }
}

/**
 * 悬停大图现在出给哪张卡片（没有是 null），以及卡片上要接的几个事件。`triggers` 一直是同一个对象。
 */
export function useHoverCard<T>(blocked: boolean): {
  readonly target: HoverTarget<T> | null;
  readonly triggers: HoverTriggers<T>;
} {
  const [target, setTarget] = useState<HoverTarget<T> | null>(null);
  const [timer] = useState(() => new HoverCardTimer<T>(setTarget));
  useEffect(() => timer.listen(window), [timer]);
  useEffect(() => timer.setBlocked(blocked), [timer, blocked]);
  // 停着的卡片从页面上拿掉了（搜索结果换了、分类重排了）：收起来
  useEffect(() => {
    if (target && !target.anchor.isConnected) timer.dismiss();
  });
  return { target: blocked ? null : target, triggers: timer };
}
