import { useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { PageLayout } from '../../document/pageLayout';
import { clamp, intersectRect } from '../../geometry';
import type { Point } from '../../geometry';
import { format, t } from '../../i18n';
import { activeDocument, useEditorStore } from '../../store/editorStore';
import type { DocumentState } from '../../store/editorStore';
import { cssPxPerPt, MAX_ZOOM, MIN_ZOOM, visibleDocRect } from '../../view/viewState';
import { useEditorHost } from '../editorHost';
import { NumberField } from '../NumberField';
import { useShellCommands } from '../shellContext';
import { keepSliderKeys } from '../sliderKeys';
import { PanelFrame } from './PanelFrame';
import { loaderFor, thumbnailFrame, useThumbnail } from './thumbnails';
import { usePanelVisible } from './usePanelVisible';
import type { PanelVisibility } from './usePanelVisible';

/** 缩放滑块走满是几格：按对数对应最小到最大缩放，小比例和大比例都调得细。 */
const SLIDER_STEPS = 1000;
/** 面板里的缩略图按页面面板那张放大几倍显示（不另外要大图）。 */
const DISPLAY_SCALE = 2;

/** 缩放倍数在滑块上是第几格。 */
export function sliderOfZoom(zoom: number): number {
  const at = Math.log(clamp(zoom, MIN_ZOOM, MAX_ZOOM) / MIN_ZOOM) / Math.log(MAX_ZOOM / MIN_ZOOM);
  return Math.round(at * SLIDER_STEPS);
}

/** 滑块第几格是多少倍缩放。 */
export function zoomOfSlider(value: number): number {
  return MIN_ZOOM * (MAX_ZOOM / MIN_ZOOM) ** (value / SLIDER_STEPS);
}

/**
 * 导航器（方案 8.5）：当前页的缩略图加视口框，拖框、点缩略图挪视图；下面是缩放滑块和百分比框。
 * 缩略图和页面面板是同一张；面板看不见时什么也不画、不要图。
 */
export function NavigatorPanel({ api }: { readonly api?: PanelVisibility }) {
  const visible = usePanelVisible(api);
  return <PanelFrame className="mg-navigator">{visible ? <Navigator /> : null}</PanelFrame>;
}

function Navigator() {
  const doc = useEditorStore(activeDocument);
  if (!doc || doc.snapshot.pages.length === 0) {
    return <p className="mg-empty">{t.navigator.empty}</p>;
  }
  return <PageNavigator key={doc.snapshot.id} doc={doc} />;
}

/** 正在拖视口框：固定在开始拖的那一页上，记着视口中心离指针多远。 */
interface Drag {
  readonly page: number;
  readonly dx: number;
  readonly dy: number;
}

function PageNavigator({ doc }: { readonly doc: DocumentState }) {
  const host = useEditorHost();
  const commands = useShellCommands();
  const [drag, setDrag] = useState<Drag | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const pages = doc.snapshot.pages;
  // 和画布用同一种排法
  const layout = useMemo(() => new PageLayout(pages), [pages]);
  // 拖着的时候视图可能挪过页缝、当前页换了：缩略图不跟着换
  const index = Math.min(drag?.page ?? doc.currentPage, pages.length - 1);
  const page = pages[index]!;
  const url = useThumbnail(loaderFor(host), doc.snapshot.id, page);
  const pageRect = layout.pageRect(index);
  const view = doc.view;
  const size = doc.viewportSize;
  /** 画布上现在看得见的那一块（文档坐标）；画布还没量出大小时没有 */
  const seen = size ? visibleDocRect(view, size) : null;
  const box = seen ? intersectRect(seen, pageRect) : null;

  /** 指针指着文档里的哪一点（夹在这一页里）。 */
  const pointAt = (event: ReactPointerEvent): Point => {
    const rect = frameRef.current!.getBoundingClientRect();
    const fx = rect.width > 0 ? clamp((event.clientX - rect.left) / rect.width, 0, 1) : 0;
    const fy = rect.height > 0 ? clamp((event.clientY - rect.top) / rect.height, 0, 1) : 0;
    return { x: pageRect.x + fx * pageRect.width, y: pageRect.y + fy * pageRect.height };
  };

  /** 让画布看着的中心到 `center`（文档坐标），缩放不变；出了文档的边由画布收回来。 */
  const centerOn = (center: Point) => {
    if (!size) return;
    const s = cssPxPerPt(view.zoom);
    commands.controller()?.setView({
      zoom: view.zoom,
      x: center.x - size.width / (2 * s),
      y: center.y - size.height / (2 * s),
    });
  };

  const onPointerDown = (event: ReactPointerEvent) => {
    if (event.button !== 0 || !seen) return;
    // 不拦默认动作：点缩略图和点画布一样，让百分比框交出焦点（拖的时候不选中文字靠样式里的 user-select）
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const point = pointAt(event);
    // 按在框里：框跟着指针挪；按在框外面：框先跳到指针上
    const inside =
      box !== null &&
      point.x >= box.x &&
      point.x <= box.x + box.width &&
      point.y >= box.y &&
      point.y <= box.y + box.height;
    const dx = inside ? seen.x + seen.width / 2 - point.x : 0;
    const dy = inside ? seen.y + seen.height / 2 - point.y : 0;
    setDrag({ page: index, dx, dy });
    if (!inside) centerOn(point);
  };

  const onPointerMove = (event: ReactPointerEvent) => {
    if (!drag) return;
    const point = pointAt(event);
    centerOn({ x: point.x + drag.dx, y: point.y + drag.dy });
  };

  const frame = thumbnailFrame(page);
  const percent = (value: number, total: number) => `${(value / total) * 100}%`;
  return (
    <>
      <div
        ref={frameRef}
        className="mg-navigator-page"
        role="img"
        aria-label={format(t.navigator.thumbnail, { n: index + 1 })}
        style={{
          width: frame.width * DISPLAY_SCALE,
          aspectRatio: `${frame.width} / ${frame.height}`,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => setDrag(null)}
        onPointerCancel={() => setDrag(null)}
      >
        {url ? <img src={url} alt="" draggable={false} /> : null}
        {box ? (
          <div
            className="mg-navigator-box"
            style={{
              left: percent(box.x - pageRect.x, pageRect.width),
              top: percent(box.y - pageRect.y, pageRect.height),
              width: percent(box.width, pageRect.width),
              height: percent(box.height, pageRect.height),
            }}
          />
        ) : null}
      </div>
      <p className="mg-navigator-caption">{format(t.pages.row, { n: index + 1 })}</p>
      <div className="mg-navigator-zoom">
        <input
          type="range"
          className="mg-navigator-slider"
          aria-label={t.navigator.slider}
          aria-valuetext={`${Math.round(view.zoom * 100)}%`}
          min={0}
          max={SLIDER_STEPS}
          step={1}
          value={sliderOfZoom(view.zoom)}
          onChange={(event) =>
            commands.controller()?.zoomTo(zoomOfSlider(Number(event.target.value)))
          }
          onKeyDown={keepSliderKeys}
        />
        <NumberField
          label={t.navigator.percent}
          value={view.zoom * 100}
          unit="%"
          format={(value) => String(Math.round(value))}
          positive
          onCommit={(value) => commands.controller()?.zoomTo(value / 100)}
        />
      </div>
    </>
  );
}
