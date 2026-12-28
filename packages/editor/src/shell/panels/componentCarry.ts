/**
 * 从组件面板往页面上拖（《交互设计》4.1）。不用浏览器自带的拖放（光标归系统管、画布上看不到放在哪、滚轮不能用）：
 * 在卡片上按下、挪过 4 px 算开始拖，整个窗口是抓紧的手；指针在页上时画布画实际大小的预览，别处是一张小牌。松手在页上
 * 放下，Esc、右键、失去焦点、换了文档就什么也不放。监听都挂在 window 上，结束时一个不剩。
 */
import type { PointerEvent as ReactPointerEvent } from 'react';
import { canvasRegistry } from '../../canvas/canvasController';
import type { CarriedThing, CarryOver, ImageDropTarget } from '../../canvas/canvasController';
import type { ComponentPreviews, PreviewGraphic } from '../../canvas/componentPreviews';
import type { PlaceableComponent } from '../../document/components';
import type { ImageKind } from '../../document/types';
import { t } from '../../i18n';
import type { EditorStore } from '../../store/editorStore';

/** 按下以后挪过这么远（px）才算拖，没挪过就松开还是点击。 */
export const CARRY_THRESHOLD_PX = 4;

/** 拖的是哪种卡片。 */
export type CarrySource =
  | {
      readonly type: 'component';
      readonly kind: PlaceableComponent;
      readonly previews: ComponentPreviews;
    }
  | { readonly type: 'shape'; readonly shape: 'line' | 'rect' }
  | {
      readonly type: 'image';
      readonly kind: ImageKind;
      /** 松在页上以后弹选图框 */
      readonly pick: (target: ImageDropTarget) => void;
    };

type Press = Pick<
  ReactPointerEvent<HTMLElement>,
  'button' | 'clientX' | 'clientY' | 'pointerId' | 'pointerType' | 'currentTarget'
>;

/** 同一时间只有一次（鼠标只有一个）。 */
let session: Carry | null = null;

/** 能拖的卡片上按下了指针。触摸屏不拖（手指是用来滚面板的）。 */
export function pressCard(event: Press, store: EditorStore, source: CarrySource): void {
  if (event.button !== 0 || event.pointerType === 'touch') return;
  session?.detach();
  session = new Carry(event, store, source);
}

/**
 * `pressed`：按着还没挪够；`carrying`：拖着；`releasing`：正在放下；`cancelled`：不拖了，键还按着；
 * `done`：放下了，挡掉紧跟着的点击。
 */
type Phase = 'pressed' | 'carrying' | 'releasing' | 'cancelled' | 'done';

class Carry {
  private phase: Phase = 'pressed';
  private readonly pointerId: number;
  /** 按下时在前面的文档；一份都没开是 null（照样能拖，只是没处放） */
  private readonly documentId: string | null;
  private readonly start: { readonly x: number; readonly y: number };
  private readonly card: HTMLElement;
  /** 松手落在这里面（组件面板那一组）算不拖了 */
  private readonly home: Element | null;
  private point: { x: number; y: number };
  private noSnap = false;
  private graphic: PreviewGraphic | null = null;
  private loading: Promise<PreviewGraphic | null> = Promise.resolve(null);
  /** 跟着指针的小牌 */
  private tag: HTMLDivElement | null = null;
  /** 指针现在在哪份文档的画布上（分了栏时可能不是按下时在前面的那份）；不在画布上是 null */
  private over: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly listeners: (() => void)[] = [];

  constructor(
    event: Press,
    private readonly store: EditorStore,
    private readonly source: CarrySource,
  ) {
    this.documentId = store.getState().activeDocumentId;
    this.pointerId = event.pointerId;
    this.start = { x: event.clientX, y: event.clientY };
    this.point = { x: event.clientX, y: event.clientY };
    this.card = event.currentTarget;
    this.home = this.card.closest('.dv-groupview') ?? this.card.closest('.mg-components-panel');
    // 按下时就去要预览，挪过去时一般已经回来了
    if (source.type === 'component') {
      this.loading = source.previews.load(source.kind);
      void this.loading.then((graphic) => {
        this.graphic = graphic;
        this.update();
      });
    }
    this.listen('pointermove', this.onPointerMove);
    this.listen('pointerup', this.onPointerUp);
    this.listen('pointercancel', this.onPointerCancel);
    this.listen('keydown', this.onKey);
    this.listen('keyup', this.onKey);
    this.listen('blur', this.onBlur);
    this.listen('contextmenu', this.onContextMenu);
    this.listen('click', this.onClick);
    // 卡片里的图、字别让浏览器拿去做它自己的拖动
    this.listen('dragstart', (e) => {
      if (this.phase !== 'done') e.preventDefault();
    });
  }

  private listen<K extends keyof WindowEventMap>(
    type: K,
    handler: (event: WindowEventMap[K]) => void,
  ): void {
    window.addEventListener(type, handler, true);
    this.listeners.push(() => window.removeEventListener(type, handler, true));
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId || this.phase === 'done') return;
    if (this.phase === 'cancelled') {
      // 键都松开了却没收到 pointerup
      if (event.buttons === 0) this.detach();
      return;
    }
    // 左键已经松开却没收到 pointerup（被系统对话框抢走了）：当作不拖了
    if ((event.buttons & 1) === 0) {
      this.detach();
      return;
    }
    this.point = { x: event.clientX, y: event.clientY };
    this.noSnap = event.ctrlKey || event.metaKey;
    // 拖着时按了右键
    if ((event.buttons & 2) !== 0) {
      this.cancel();
      return;
    }
    if (this.phase === 'pressed') {
      const moved = Math.hypot(event.clientX - this.start.x, event.clientY - this.start.y);
      if (moved <= CARRY_THRESHOLD_PX) return;
      this.begin();
    }
    // 这一次按下整个归拖动用，画布、面板不再当作自己的移动
    event.stopPropagation();
    this.update();
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointerId || this.phase === 'done') return;
    // 没拖起来：照常是点击
    if (this.phase === 'pressed') {
      this.detach();
      return;
    }
    event.stopPropagation();
    if (this.phase === 'carrying' && event.button === 0) {
      this.point = { x: event.clientX, y: event.clientY };
      this.noSnap = event.ctrlKey || event.metaKey;
      this.release();
    }
    // 紧跟着的 click、contextmenu 挡掉，之后监听全部撤掉
    this.phase = 'done';
    setTimeout(() => this.detach(), 0);
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    if (event.pointerId === this.pointerId) this.detach();
  };

  private readonly onKey = (event: KeyboardEvent): void => {
    if (this.phase !== 'carrying') return;
    if (event.key === 'Escape') {
      // Esc 只管放弃这一次拖动
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === 'keydown') this.cancel();
      return;
    }
    if (event.key === 'Control' || event.key === 'Meta') {
      this.noSnap = event.ctrlKey || event.metaKey;
      this.update();
    }
  };

  private readonly onBlur = (event: FocusEvent): void => {
    // 捕获阶段连别的元素失焦也收得到：只管整个窗口失去焦点（那时目标是窗口，不是节点）
    if (!(event.target instanceof Node)) this.detach();
  };

  private readonly onContextMenu = (event: MouseEvent): void => {
    if (this.phase === 'pressed') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.phase === 'carrying') this.cancel();
  };

  private readonly onClick = (event: MouseEvent): void => {
    // 拖过、不拖了以后松在卡片上不算点击；拖着时回车、空格也不算。放下时弹选图框的那一下 click 放过去
    if (this.phase === 'pressed' || this.phase === 'releasing') return;
    // 松手以后只挡鼠标点出来的那一下（`detail` 是连点次数），键盘、程序点的照常
    if (this.phase === 'done' && event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  private begin(): void {
    this.phase = 'carrying';
    document.documentElement.classList.add('mg-carrying');
    window.getSelection()?.removeAllRanges();
    const state = this.store.getState();
    state.setPlacing(null);
    // 正在改的字、做着的自由变换先按完成处理（和点别处一样）
    if (this.documentId !== null) canvasRegistry.get(this.documentId)?.commitTextEdit();
    this.store
      .getState()
      .setCarrying(this.source.type === 'shape' ? this.source.shape : this.source.kind);
    this.tag = createTag(this.card, this.name);
    document.body.append(this.tag);
    // 文档关掉、换到别的文档：不拖了；翻页、缩放（滚轮、快捷键）以后指针没动也重算
    this.unsubscribe = this.store.subscribe((now, before) => {
      if (now.activeDocumentId !== this.documentId) {
        this.cancel();
        return;
      }
      const id = this.over;
      if (id === null) return;
      const doc = now.documents[id];
      const old = before.documents[id];
      if (doc && (doc.view !== old?.view || doc.snapshot !== old.snapshot)) this.update();
    });
  }

  /** 指针底下的元素在哪个画布里。 */
  private canvasAt(node: Element | null) {
    for (const canvas of canvasRegistry.values()) if (canvas.contains(node)) return canvas;
    return undefined;
  }

  /** 指针离开了刚才那个画布：它上面的预览收掉。 */
  private leave(): void {
    if (this.over !== null) canvasRegistry.get(this.over)?.carryLeave();
    this.over = null;
  }

  private get name(): string {
    const { source } = this;
    return t.components.items[source.type === 'shape' ? source.shape : source.kind];
  }

  private thing(): CarriedThing {
    const { source } = this;
    if (source.type === 'shape') return { type: 'shape', shape: source.shape };
    if (source.type === 'image') return { type: 'image', kind: source.kind };
    const { graphic, loading } = this;
    return { type: 'component', kind: source.kind, graphic, loading };
  }

  /** 按现在的指针位置摆预览或者小牌，换光标。 */
  private update(): void {
    if (this.phase !== 'carrying') return;
    const { x, y } = this.point;
    const canvas = this.canvasAt(elementAt(x, y));
    if (canvas?.documentId !== this.over) this.leave();
    let over: CarryOver = 'card';
    if (canvas) {
      this.over = canvas.documentId;
      over = canvas.carryMove(this.thing(), this.point, this.noSnap);
    }
    document.documentElement.classList.toggle('mg-carrying-blocked', over === 'blocked');
    if (this.tag) {
      this.tag.hidden = over === 'preview';
      this.tag.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
    }
  }

  private release(): void {
    const { x, y } = this.point;
    const hit = elementAt(x, y);
    const canvas = this.canvasAt(hit);
    const thing = this.thing();
    const pick = this.source.type === 'image' ? this.source.pick : undefined;
    this.stop();
    this.phase = 'releasing';
    // 放回组件面板上：不拖了，什么也不说
    if (this.home?.contains(hit)) return;
    // 放下以后马上能按方向键、Delete：焦点别留在卡片上
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const result = canvas ? canvas.carryDrop(thing, this.point, this.noSnap, pick) : 'outside';
    if (result === 'outside') {
      this.store.getState().setStatusMessage(t.components.notDropped, 'warning');
    }
  }

  /** Esc、右键：收掉一切，键松开之前的动静不再理。 */
  private cancel(): void {
    this.stop();
    this.phase = 'cancelled';
  }

  /** 拖着时画的、改的全部还原。 */
  private stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (!this.tag) return;
    this.tag.remove();
    this.tag = null;
    document.documentElement.classList.remove('mg-carrying', 'mg-carrying-blocked');
    this.leave();
    this.store.getState().setCarrying(null);
  }

  detach(): void {
    this.stop();
    this.phase = 'done';
    for (const remove of this.listeners.splice(0)) remove();
    if (session === this) session = null;
  }
}

/** 指针底下最上面的元素（小牌不接指针，挡不着）。 */
function elementAt(x: number, y: number): Element | null {
  return document.elementFromPoint(x, y);
}

/** 跟着指针的小牌：卡片上的组件图加名字。 */
function createTag(card: HTMLElement, name: string): HTMLDivElement {
  const tag = document.createElement('div');
  tag.className = 'mg-carry-tag';
  tag.setAttribute('aria-hidden', 'true');
  const icon = card.querySelector('svg');
  if (icon) tag.append(icon.cloneNode(true));
  const label = document.createElement('span');
  label.textContent = name;
  tag.append(label);
  return tag;
}
