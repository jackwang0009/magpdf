import type { ShapeKind } from '@magpdf/protocol';
import { fontFamily, metrics, palette } from '@magpdf/ui';
import { inflateRect } from '../geometry';
import type { Point, Rect, Size } from '../geometry';
import { visibleHandles } from '../tools/handles';
import { TRANSFORM_HANDLE_SIZE } from '../tools/transformTool';
import { rulerTicks } from './rulers';

/**
 * 叠加层（Canvas 2D）：选择框、控制点、框选矩形、拖动预览、标尺、识别文字的查找高亮、套打字段的框和填写顺序
 * 徽章。全部按屏幕像素绘制，不随文档缩放改变线宽和控制点大小。
 * 这里只画，不算：场景由 CanvasController 组装。
 */
export interface OverlayScene {
  readonly viewport: Size;
  readonly devicePixelRatio: number;
  readonly rulers: boolean;
  /** 标尺原点（当前页左上角）在视口中的位置与 1 mm 的像素数 */
  readonly rulerOrigin: { readonly x: number; readonly y: number };
  readonly pxPerMm: number;
  /** 光标位置（标尺上画指示线） */
  readonly pointer: { readonly x: number; readonly y: number } | null;
  /** 可见页面的屏幕矩形（画描边） */
  readonly pages: readonly Rect[];
  /** 识别面板里查找命中的行：屏幕坐标的四点框 */
  readonly ocrMatches: readonly (readonly Point[])[];
  /** 其中当前的那一处（另外描边）；没有时为 null */
  readonly ocrFocus: readonly Point[] | null;
  /** 悬停对象 */
  readonly hover: Rect | null;
  /** 选中对象各自的矩形（多选时画细线） */
  readonly selected: readonly Rect[];
  /** 选区整体包围盒 */
  readonly selectionBox: Rect | null;
  /** 进到了编组里面时这一层的外框（画灰色虚线） */
  readonly scope: Rect | null;
  /** 选框上画不画 8 个控制点。选区不能修改时不画（方案 2.3：只能叠加内容的页上的原有对象） */
  readonly handles: boolean;
  readonly marquee: Rect | null;
  readonly zoomRect: Rect | null;
  /** 裁剪工具画的框和它所在的页（屏幕坐标） */
  readonly crop: { readonly page: Rect; readonly rect: Rect } | null;
  /** 拖动/缩放预览 */
  readonly preview: readonly Rect[];
  /** 要描出来的套打字段 */
  readonly fields: readonly FieldMark[];
  /** “显示填写顺序”时的序号徽章 */
  readonly badges: readonly FieldBadge[];
  /** 文字工具拖出来的框、改着的文本框 */
  readonly boxPreview: Rect | null;
  /** 形状工具拖着画的形状 */
  readonly shape: ShapePreview | null;
  readonly rotation: number | null;
  /** 自由变换（或斜切）时的框；平时没有 */
  readonly frame?: TransformFrame | null;
  /** 旋转、斜切、自由变换的预览里各个对象变换后的样子（四边形），虚线描出来 */
  readonly quads?: readonly (readonly Point[])[];
  /** 滚动条滑块（右侧、底部） */
  readonly scrollbars: { readonly vertical: Rect | null; readonly horizontal: Rect | null };
  /** 右下角的帧时间文字（可选） */
  readonly statsText: string | null;
}

/** 变换框（屏幕坐标）：四个角按原来的左上、右上、右下、左下排，可能转过、斜过、翻过去。 */
export interface TransformFrame {
  readonly corners: readonly Point[];
  /** 控制点；斜切的预览里没有 */
  readonly handles: readonly Point[];
  /** 参考点；斜切的预览里没有 */
  readonly pivot: Point | null;
  /** 转着的时候框上方标出的角度（度，顺时针为正） */
  readonly angle: number | null;
}

/** 拖着画的形状，位置、线宽、虚线、圆角都已经换成屏幕像素。 */
export interface ShapePreview {
  readonly kind: ShapeKind;
  /** 直线是两头，别的是外框的两个对角 */
  readonly from: Point;
  readonly to: Point;
  /** `#rrggbb`；null 是不画 */
  readonly fill: string | null;
  readonly stroke: string | null;
  readonly lineWidth: number;
  /** 虚线的实、空长度，空数组是实线 */
  readonly dash: readonly number[];
  /** 点线用圆头线帽画圆点 */
  readonly dotted: boolean;
  readonly radius: number;
}

/**
 * 描出来的字段：`box` 是套打页上有框的文本（细虚线），`overflow` 是框里放不下的（红虚线），`order` 是
 * “显示填写顺序”时的每个字段（强调色细框），`current` 是“填写”页正在填的那一格（蓝框、淡蓝底）。
 */
export interface FieldMark {
  readonly rect: Rect;
  readonly kind: 'box' | 'overflow' | 'order' | 'current';
}

/** 一个字段的序号徽章：`x`、`y` 是字段左上角；`clicked` 是这次点过的（实心），没点过的空心。 */
export interface FieldBadge {
  readonly x: number;
  readonly y: number;
  readonly number: number;
  readonly clicked: boolean;
}

const BADGE_SIZE = 18;

/** 序号徽章占的地方：在字段左上角里面；三位数时宽一点。 */
export function badgeRect(corner: Point, number: number): Rect {
  const width = Math.max(BADGE_SIZE, 8 + 7 * String(number).length);
  return { x: Math.round(corner.x), y: Math.round(corner.y), width, height: BADGE_SIZE };
}

const RULER = metrics.rulerSize;
/** 进到的编组外框离对象多远（px） */
const SCOPE_MARGIN = 4;
/** 变换框参考点的圆圈半径（px） */
const PIVOT_RADIUS = 4;

export function drawOverlay(ctx: CanvasRenderingContext2D, scene: OverlayScene): void {
  const { viewport, devicePixelRatio: dpr } = scene;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, viewport.width, viewport.height);
  const offset = scene.rulers ? RULER : 0;

  ctx.save();
  ctx.translate(offset, offset);
  ctx.beginPath();
  ctx.rect(0, 0, viewport.width - offset, viewport.height - offset);
  ctx.clip();

  // 页面描边
  ctx.strokeStyle = palette.pageOutline;
  ctx.lineWidth = 1;
  for (const page of scene.pages) {
    ctx.strokeRect(
      crisp(page.x) - 0.5,
      crisp(page.y) - 0.5,
      Math.round(page.width) + 1,
      Math.round(page.height) + 1,
    );
  }

  // 识别文字的查找高亮：命中的行半透明填充，当前那一处再描一圈
  if (scene.ocrMatches.length > 0) {
    ctx.fillStyle = palette.searchHighlight;
    ctx.globalAlpha = 0.3;
    for (const quad of scene.ocrMatches) {
      tracePolygon(ctx, quad);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  if (scene.ocrFocus) {
    ctx.strokeStyle = palette.searchHighlight;
    ctx.lineWidth = 2;
    tracePolygon(ctx, scene.ocrFocus);
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  // 套打字段的框
  for (const field of scene.fields) {
    if (field.kind === 'current') {
      drawCurrentField(ctx, field.rect);
      continue;
    }
    ctx.strokeStyle =
      field.kind === 'overflow'
        ? palette.danger
        : field.kind === 'box'
          ? palette.textMuted
          : palette.accent;
    ctx.globalAlpha = field.kind === 'order' ? 0.6 : 1;
    ctx.setLineDash(field.kind === 'order' ? [] : [4, 3]);
    strokeCrisp(ctx, field.rect);
  }
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);

  if (scene.shape) drawShape(ctx, scene.shape);

  // 进到编组里面：这一层的外框，离对象远一点免得和选框叠在一起
  if (scene.scope) {
    ctx.strokeStyle = palette.textMuted;
    ctx.setLineDash([6, 4]);
    strokeCrisp(ctx, inflateRect(scene.scope, SCOPE_MARGIN));
    ctx.setLineDash([]);
  }

  // 悬停
  if (scene.hover) {
    ctx.strokeStyle = palette.accent;
    ctx.globalAlpha = 0.6;
    strokeCrisp(ctx, scene.hover);
    ctx.globalAlpha = 1;
  }

  // 多选时每个对象的细框
  if (scene.selected.length > 1) {
    ctx.strokeStyle = palette.accent;
    ctx.globalAlpha = 0.5;
    for (const r of scene.selected) strokeCrisp(ctx, r);
    ctx.globalAlpha = 1;
  }

  // 拖动/缩放预览、拖着的框、变换预览里的对象：虚线
  const dashed = scene.boxPreview ? [...scene.preview, scene.boxPreview] : scene.preview;
  const quads = scene.quads ?? [];
  if (dashed.length > 0 || quads.length > 0) {
    ctx.strokeStyle = palette.accent;
    ctx.setLineDash([4, 3]);
    for (const r of dashed) strokeCrisp(ctx, r);
    // 四边形攒成一条路径描一次：几百个时比一个个描快
    if (quads.length > 0) {
      ctx.beginPath();
      for (const quad of quads) addPolygon(ctx, quad);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  if (scene.frame) drawTransformFrame(ctx, scene.frame);

  // 选择框 + 8 个控制点（《方案》8.3：1px 强调色、白底方形）
  if (scene.selectionBox) {
    const box = scene.selectionBox;
    ctx.save();
    if (scene.rotation !== null) {
      ctx.translate(box.x + box.width / 2, box.y + box.height / 2);
      ctx.rotate((scene.rotation * Math.PI) / 180);
      ctx.translate(-(box.x + box.width / 2), -(box.y + box.height / 2));
    }
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = metrics.selectionStroke;
    strokeCrisp(ctx, box);
    const size = metrics.handleSize;
    for (const handle of scene.handles ? visibleHandles(box) : []) {
      const hx = Math.round(handle.center.x) - Math.floor(size / 2) - 0.5;
      const hy = Math.round(handle.center.y) - Math.floor(size / 2) - 0.5;
      ctx.fillStyle = palette.handleFill;
      ctx.fillRect(hx, hy, size, size);
      ctx.strokeRect(hx, hy, size, size);
    }
    ctx.restore();
    // 旋转时选框上方标出转了多少度（顺时针为正）
    if (scene.rotation !== null) {
      drawAngleLabel(ctx, scene.rotation, box.x + box.width / 2, box.y);
    }
  }

  // 填写顺序的序号徽章：点过的实心，没点过的空心
  if (scene.badges.length > 0) {
    ctx.font = `600 ${metrics.fontSizeSmall}px ${fontFamily}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.lineWidth = 1.5;
    for (const badge of scene.badges) {
      const r = badgeRect(badge, badge.number);
      ctx.fillStyle = badge.clicked ? palette.accent : palette.handleFill;
      roundRect(ctx, r, BADGE_SIZE / 2);
      ctx.strokeStyle = palette.accent;
      ctx.stroke();
      ctx.fillStyle = badge.clicked ? palette.handleFill : palette.accent;
      ctx.fillText(String(badge.number), r.x + r.width / 2, r.y + r.height / 2 + 0.5);
    }
    ctx.lineWidth = 1;
  }

  // 框选矩形
  if (scene.marquee) {
    ctx.fillStyle = palette.accent;
    ctx.globalAlpha = 0.12;
    ctx.fillRect(scene.marquee.x, scene.marquee.y, scene.marquee.width, scene.marquee.height);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = palette.accent;
    ctx.setLineDash([3, 2]);
    strokeCrisp(ctx, scene.marquee);
    ctx.setLineDash([]);
  }

  // 缩放工具矩形
  if (scene.zoomRect) {
    ctx.strokeStyle = palette.text;
    ctx.setLineDash([3, 2]);
    strokeCrisp(ctx, scene.zoomRect);
    ctx.setLineDash([]);
  }

  // 裁剪框：页面上框外的部分压暗
  if (scene.crop) {
    const { page, rect } = scene.crop;
    ctx.fillStyle = '#000';
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    ctx.rect(page.x, page.y, page.width, page.height);
    ctx.rect(rect.x, rect.y, rect.width, rect.height);
    ctx.fill('evenodd');
    ctx.globalAlpha = 1;
    ctx.strokeStyle = palette.accent;
    strokeCrisp(ctx, rect);
  }

  // 滚动条
  ctx.fillStyle = palette.textMuted;
  ctx.globalAlpha = 0.45;
  if (scene.scrollbars.vertical) roundRect(ctx, scene.scrollbars.vertical, 3);
  if (scene.scrollbars.horizontal) roundRect(ctx, scene.scrollbars.horizontal, 3);
  ctx.globalAlpha = 1;

  // 帧时间统计
  if (scene.statsText) {
    ctx.font = `${metrics.fontSizeSmall}px ${fontFamily}`;
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'right';
    const width = ctx.measureText(scene.statsText).width + 12;
    const x = viewport.width - offset - 8;
    const y = viewport.height - offset - 8;
    ctx.fillStyle = palette.shell;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(x - width, y - 18, width, 18);
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.text;
    ctx.fillText(scene.statsText, x - 6, y - 3);
  }
  ctx.restore();

  if (scene.rulers) drawRulers(ctx, scene);
}

function drawRulers(ctx: CanvasRenderingContext2D, scene: OverlayScene): void {
  const { viewport } = scene;
  ctx.fillStyle = palette.panel;
  ctx.fillRect(0, 0, viewport.width, RULER);
  ctx.fillRect(0, 0, RULER, viewport.height);
  ctx.fillStyle = palette.separator;
  ctx.fillRect(0, RULER - 1, viewport.width, 1);
  ctx.fillRect(RULER - 1, 0, 1, viewport.height);

  ctx.font = `${metrics.fontSizeSmall - 2}px ${fontFamily}`;
  ctx.fillStyle = palette.textMuted;
  ctx.strokeStyle = palette.rulerTick;
  ctx.lineWidth = 1;

  // 水平标尺
  const h = rulerTicks(scene.rulerOrigin.x + RULER, viewport.width, scene.pxPerMm);
  ctx.save();
  ctx.beginPath();
  ctx.rect(RULER, 0, viewport.width - RULER, RULER);
  ctx.clip();
  ctx.beginPath();
  for (const pos of h.minor) {
    const x = crisp(pos) - 0.5;
    ctx.moveTo(x, RULER - 5);
    ctx.lineTo(x, RULER - 1);
  }
  for (const tick of h.major) {
    const x = crisp(tick.pos) - 0.5;
    ctx.moveTo(x, RULER - 10);
    ctx.lineTo(x, RULER - 1);
  }
  ctx.stroke();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  for (const tick of h.major) ctx.fillText(tick.label, tick.pos + 3, 2);
  if (scene.pointer) {
    ctx.strokeStyle = palette.accent;
    const x = crisp(scene.pointer.x + RULER) - 0.5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, RULER);
    ctx.stroke();
    ctx.strokeStyle = palette.rulerTick;
  }
  ctx.restore();

  // 垂直标尺
  const v = rulerTicks(scene.rulerOrigin.y + RULER, viewport.height, scene.pxPerMm);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, RULER, RULER, viewport.height - RULER);
  ctx.clip();
  ctx.beginPath();
  for (const pos of v.minor) {
    const y = crisp(pos) - 0.5;
    ctx.moveTo(RULER - 5, y);
    ctx.lineTo(RULER - 1, y);
  }
  for (const tick of v.major) {
    const y = crisp(tick.pos) - 0.5;
    ctx.moveTo(RULER - 10, y);
    ctx.lineTo(RULER - 1, y);
  }
  ctx.stroke();
  for (const tick of v.major) {
    ctx.save();
    ctx.translate(2, tick.pos + 3);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(tick.label, 0, 0);
    ctx.restore();
  }
  if (scene.pointer) {
    ctx.strokeStyle = palette.accent;
    const y = crisp(scene.pointer.y + RULER) - 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(RULER, y);
    ctx.stroke();
  }
  ctx.restore();

  // 左上角
  ctx.fillStyle = palette.panel;
  ctx.fillRect(0, 0, RULER, RULER);
}

/** 变换框：实线、控制点比平时大，参考点画成带十字的小圆圈。 */
function drawTransformFrame(ctx: CanvasRenderingContext2D, frame: TransformFrame): void {
  ctx.strokeStyle = palette.accent;
  ctx.lineWidth = metrics.selectionStroke;
  tracePolygon(ctx, frame.corners);
  ctx.stroke();
  const size = TRANSFORM_HANDLE_SIZE;
  for (const center of frame.handles) {
    const x = Math.round(center.x) - Math.floor(size / 2) - 0.5;
    const y = Math.round(center.y) - Math.floor(size / 2) - 0.5;
    ctx.fillStyle = palette.handleFill;
    ctx.fillRect(x, y, size, size);
    ctx.strokeRect(x, y, size, size);
  }
  if (frame.pivot) {
    const x = Math.round(frame.pivot.x) + 0.5;
    const y = Math.round(frame.pivot.y) + 0.5;
    ctx.fillStyle = palette.handleFill;
    ctx.beginPath();
    ctx.arc(x, y, PIVOT_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - PIVOT_RADIUS - 3, y);
    ctx.lineTo(x + PIVOT_RADIUS + 3, y);
    ctx.moveTo(x, y - PIVOT_RADIUS - 3);
    ctx.lineTo(x, y + PIVOT_RADIUS + 3);
    ctx.stroke();
  }
  if (frame.angle !== null) {
    const xs = frame.corners.map((point) => point.x);
    const top = Math.min(...frame.corners.map((point) => point.y));
    drawAngleLabel(ctx, frame.angle, (Math.min(...xs) + Math.max(...xs)) / 2, top);
  }
}

/** 框上方的角度牌：`center` 是中线，`top` 是框的上边。 */
function drawAngleLabel(
  ctx: CanvasRenderingContext2D,
  degrees: number,
  center: number,
  top: number,
): void {
  const label = `${formatDegrees(degrees)}°`;
  ctx.font = `${metrics.fontSizeSmall}px ${fontFamily}`;
  const width = ctx.measureText(label).width + 8;
  const x = Math.round(center - width / 2);
  const y = Math.round(top - 24);
  ctx.fillStyle = palette.accent;
  ctx.fillRect(x, y, width, 16);
  ctx.fillStyle = palette.handleFill;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillText(label, x + width / 2, y + 8);
}

/** 角度：整数照写，否则留一位小数 */
function tracePolygon(ctx: CanvasRenderingContext2D, points: readonly Point[]): void {
  ctx.beginPath();
  addPolygon(ctx, points);
}

/** 往现在的路径里加一个闭合的多边形。 */
function addPolygon(ctx: CanvasRenderingContext2D, points: readonly Point[]): void {
  points.forEach((point, index) => {
    if (index === 0) ctx.moveTo(point.x, point.y);
    else ctx.lineTo(point.x, point.y);
  });
  ctx.closePath();
}

export function formatDegrees(degrees: number): string {
  const rounded = Math.round(degrees * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function crisp(v: number): number {
  return Math.round(v) + 0.5;
}

/** 正在填的那一格：稍大一圈（不压住字），淡淡填上强调色，描 2 px 的边。 */
function drawCurrentField(ctx: CanvasRenderingContext2D, rect: Rect): void {
  const x = Math.round(rect.x) - 2;
  const y = Math.round(rect.y) - 2;
  const width = Math.round(rect.width) + 4;
  const height = Math.round(rect.height) + 4;
  ctx.setLineDash([]);
  ctx.fillStyle = palette.accent;
  ctx.globalAlpha = 0.12;
  ctx.fillRect(x, y, width, height);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = palette.accent;
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, width, height);
  ctx.lineWidth = 1;
}

/** 画出来的样子和引擎画的差不多：先填充再描边，虚线、圆点、圆角照设置。 */
function drawShape(ctx: CanvasRenderingContext2D, shape: ShapePreview): void {
  const x = Math.min(shape.from.x, shape.to.x);
  const y = Math.min(shape.from.y, shape.to.y);
  const width = Math.abs(shape.to.x - shape.from.x);
  const height = Math.abs(shape.to.y - shape.from.y);
  ctx.save();
  ctx.beginPath();
  if (shape.kind === 'line') {
    ctx.moveTo(shape.from.x, shape.from.y);
    ctx.lineTo(shape.to.x, shape.to.y);
  } else if (shape.kind === 'ellipse') {
    ctx.ellipse(x + width / 2, y + height / 2, width / 2, height / 2, 0, 0, 2 * Math.PI);
  } else if (shape.kind === 'roundRect') {
    ctx.roundRect(x, y, width, height, Math.min(shape.radius, width / 2, height / 2));
  } else {
    ctx.rect(x, y, width, height);
  }
  if (shape.fill && shape.kind !== 'line') {
    ctx.fillStyle = shape.fill;
    ctx.fill();
  }
  if (shape.stroke) {
    ctx.strokeStyle = shape.stroke;
    ctx.lineWidth = shape.lineWidth;
    ctx.lineCap = shape.dotted ? 'round' : 'butt';
    ctx.setLineDash([...shape.dash]);
    ctx.stroke();
  }
  ctx.restore();
}

function strokeCrisp(ctx: CanvasRenderingContext2D, r: Rect): void {
  const x = Math.round(r.x) + 0.5;
  const y = Math.round(r.y) + 0.5;
  ctx.strokeRect(x, y, Math.max(0, Math.round(r.width) - 1), Math.max(0, Math.round(r.height) - 1));
}

function roundRect(ctx: CanvasRenderingContext2D, r: Rect, radius: number): void {
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.width, r.height, radius);
  ctx.fill();
}
