/**
 * 组件面板的悬停大图（《交互设计》5.1）：卡片上停一会儿，旁边出放大的组件图、名字、一句说明和默认尺寸。大图不接鼠标，
 * 默认在面板右边，放不下翻到左边，上下不出窗口。说明同时写在卡片里看不见的地方，按钮用 `aria-describedby` 指过去
 * （读屏用得到）。什么时候出、什么时候收见 `useHoverCard`。
 */
import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { componentDef } from '../../document/componentParams';
import { isPlaceable } from '../../document/components';
import { DEFAULT_SHAPE_SIZE } from '../../document/shapes';
import { ptToMm } from '../../geometry';
import { format, t } from '../../i18n';
import { ComponentPreview } from './ComponentPreview';
import type { ComponentId } from './ComponentPreview';
import { useHoverCard } from './useHoverCard';
import type { HoverTarget, HoverTriggers } from './useHoverCard';

/** 大图和面板之间留的缝 */
const GAP = 8;
/** 离窗口边至少这么远 */
const MARGIN = 4;

interface CardContent {
  readonly id: ComponentId;
  /** 一句说明；卡片灰着时是为什么不能用 */
  readonly hint: string;
  readonly size: string | null;
}

/**
 * 这种组件放下来默认多大（大图上写）：线条、矩形是默认的外框；生成的组件是参数里主要尺寸那一项的默认值（字号、条高、
 * 模块尺寸……）。图片、印章、签名、骑缝章跟着选的图走，没有。
 */
export function defaultSizeText(id: ComponentId): string | null {
  const mm = (pt: number) => Number(ptToMm(pt).toFixed(2));
  if (id === 'line') return format(t.components.sizeMm, { n: mm(DEFAULT_SHAPE_SIZE.width) });
  if (id === 'rect') {
    const { width, height } = DEFAULT_SHAPE_SIZE;
    return format(t.components.sizeBox, { w: mm(width), h: mm(height) });
  }
  if (!isPlaceable(id)) return null;
  const main = componentDef(id)?.params.find((param) => param.key === 'size');
  if (!main || typeof main.default !== 'number') return null;
  const value =
    main.unit === 'mm'
      ? format(t.components.sizeMm, { n: mm(main.default) })
      : format(t.components.sizePt, { n: main.default });
  return `${main.label} ${value}`;
}

/** 大图左上角放在窗口的哪里：面板右边，放不下翻到左边；上边和卡片对齐，上下不出窗口。 */
export function placeHoverCard(
  card: { readonly top: number },
  panel: { readonly left: number; readonly right: number },
  size: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): { left: number; top: number } {
  let left = panel.right + GAP;
  if (left + size.width > viewport.width - MARGIN) {
    const flipped = panel.left - GAP - size.width;
    // 两边都放不下（窗口很窄）：贴着窗口右边
    left = flipped >= MARGIN ? flipped : Math.max(MARGIN, viewport.width - MARGIN - size.width);
  }
  const top = Math.max(MARGIN, Math.min(card.top, viewport.height - MARGIN - size.height));
  return { left, top };
}

const Triggers = createContext<HoverTriggers<CardContent> | null>(null);

/** 组件面板包一层：里面的格子（{@link ComponentCell}）停上去出大图。`blocked`：拿着组件、正在拖，不出。 */
export function ComponentHoverProvider({
  blocked,
  children,
}: {
  readonly blocked: boolean;
  readonly children: ReactNode;
}) {
  const { target, triggers } = useHoverCard<CardContent>(blocked);
  return (
    <Triggers.Provider value={triggers}>
      {children}
      {target ? createPortal(<HoverCard target={target} />, document.body) : null}
    </Triggers.Provider>
  );
}

/**
 * 面板里放一个组件的格子（列表项）：指针停在上面、键盘焦点停在里面的按钮上出大图。按钮灰着时指针事件落在格子上
 * （样式里灰按钮不接鼠标），照样出大图写为什么不能用。
 */
export function ComponentCell({
  id,
  hint,
  children,
}: {
  readonly id: ComponentId;
  readonly hint: string;
  /** 画按钮。参数是说明文字的 id，给按钮的 `aria-describedby` */
  readonly children: (describedBy: string) => ReactNode;
}) {
  const triggers = useContext(Triggers);
  const describedBy = useId();
  const size = defaultSizeText(id);
  const content = { id, hint, size };
  return (
    <li
      onPointerEnter={(event) => {
        // 按着鼠标划过来的（拖着别的东西）不出
        if (event.buttons === 0) triggers?.enter(event.currentTarget, content);
      }}
      onPointerLeave={(event) => triggers?.leave(event.currentTarget)}
      onFocus={(event) => {
        if (event.target.matches(':focus-visible')) triggers?.enter(event.currentTarget, content);
      }}
      onBlur={(event) => triggers?.blur(event.currentTarget)}
    >
      {children(describedBy)}
      <span id={describedBy} className="mg-visually-hidden">
        {size ? `${hint}；${format(t.components.defaultSize, { size })}` : hint}
      </span>
    </li>
  );
}

function HoverCard({ target }: { readonly target: HoverTarget<CardContent> }) {
  const card = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  // 画出来量了大小再摆（画面上看不到摆之前的样子）
  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    const panel = target.anchor.closest('.mg-panel') ?? target.anchor;
    setPlace(
      placeHoverCard(
        target.anchor.getBoundingClientRect(),
        panel.getBoundingClientRect(),
        { width: element.offsetWidth, height: element.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, [target]);
  const { id, hint, size } = target.content;
  // 读屏念的是格子里那段说明，大图只给眼睛看
  return (
    <div
      ref={card}
      className="mg-comp-card"
      aria-hidden="true"
      style={place ?? { visibility: 'hidden' }}
    >
      <ComponentPreview id={id} />
      <div className="mg-comp-card-name">{t.components.items[id]}</div>
      <div>{hint}</div>
      {size ? (
        <div className="mg-comp-card-size">{format(t.components.defaultSize, { size })}</div>
      ) : null}
    </div>
  );
}
