/**
 * 组件面板拿着的东西往页上放（拖着、点了卡片再点页面）：画在哪里、放在哪里（《交互设计》4.1）。预览画的位置和
 * 最后放下的位置都用 {@link placeCarried} 算，松手时不会挪。坐标一律是文档坐标（pt）。
 */
import { clamp, mmToPt } from '../geometry';
import type { Point, Rect, Size } from '../geometry';
import type { ImageHeader } from './imageSize';
import type { ImageKind } from './types';

/** 拿着的东西放在 `at` 时占的一块：相对 `at` 的左上角偏移和宽、高（pt）。组件的这几个数由引擎的预览给。 */
export interface CarryBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** 鼠标那一点对着框的哪里：拖的时候对着框的正中，点了卡片再点页面时对着放下的那一点 `at`。 */
export type CarryAnchor = 'center' | 'at';

/** 吸附：知道框多大时整个框吸（返回要挪多少），还不知道时只吸一个点。 */
export interface CarrySnap {
  rect(rect: Rect): Point;
  point(point: Point): Point;
}

export interface CarryPlacementInput {
  /** 鼠标指着的那一点 */
  readonly point: Point;
  /** 框多大；还不知道时是 null */
  readonly box: CarryBox | null;
  readonly anchor: CarryAnchor;
  /** 鼠标所在的页 */
  readonly page: Rect;
  /** 吸附关着、按着 Ctrl 时是 null */
  readonly snap: CarrySnap | null;
  /** 比页面小的框整个收进页里（拖着放时） */
  readonly keepInPage: boolean;
}

export interface CarryPlacement {
  /** 占的一块，画预览用 */
  readonly rect: Rect;
  /** 放下时给修改入口的那一点（组件的左上角），和 `rect` 差 `box.left`、`box.top` */
  readonly at: Point;
}

export function placeCarried({
  point,
  box,
  anchor,
  page,
  snap,
  keepInPage,
}: CarryPlacementInput): CarryPlacement {
  if (!box) {
    const at = snap ? snap.point(point) : point;
    return { at, rect: { x: at.x, y: at.y, width: 0, height: 0 } };
  }
  const { width, height } = box;
  let x = anchor === 'center' ? point.x - width / 2 : point.x + box.left;
  let y = anchor === 'center' ? point.y - height / 2 : point.y + box.top;
  if (snap) {
    const move = snap.rect({ x, y, width, height });
    x += move.x;
    y += move.y;
  }
  if (keepInPage) {
    // 哪个方向上比页面大，那个方向照原样
    if (width <= page.width) x = clamp(x, page.x, page.x + page.width - width);
    if (height <= page.height) y = clamp(y, page.y, page.y + page.height - height);
  }
  return { rect: { x, y, width, height }, at: { x: x - box.left, y: y - box.top } };
}

/** 拖图片、印章、签名时还没有图：虚线空框画这么大（pt）。 */
const IMAGE_PLACEHOLDER_SIZES: Record<ImageKind, Size> = {
  image: { width: mmToPt(40), height: mmToPt(30) },
  seal: { width: mmToPt(40), height: mmToPt(40) },
  signature: { width: mmToPt(30), height: mmToPt(15) },
};

/** 图片类的虚线空框在这一页上占多大：页面放不下时等比缩小（和置入图片一样）。 */
export function imagePlaceholderBox(kind: ImageKind, page: Size): CarryBox {
  const size = IMAGE_PLACEHOLDER_SIZES[kind];
  const scale = Math.min(1, page.width / size.width, page.height / size.height);
  return { left: 0, top: 0, width: size.width * scale, height: size.height * scale };
}

/** 图片里没写分辨率时按多少 dpi 算（同引擎）。 */
const FALLBACK_DPI = 150;
/** 印章、签名放下时的宽（pt），高按图的比例。 */
const STANDARD_WIDTHS: Partial<Record<ImageKind, number>> = {
  seal: mmToPt(40),
  signature: mmToPt(30),
};

/**
 * 置入图片、印章、签名放下来多大（pt），规矩照引擎 `image_component.rs` 的 `build`：图片按文件里的分辨率（没写的按
 * 150 dpi），印章宽 40 mm、签名宽 30 mm、高按像素比例；拍摄方向转正；比页面大时等比缩进页面。
 */
export function placedImageSize(header: ImageHeader, kind: ImageKind, page: Size): Size {
  const dpi =
    kind === 'image' ? (header.dpi ?? { x: FALLBACK_DPI, y: FALLBACK_DPI }) : { x: 72, y: 72 };
  let width = (header.width * 72) / dpi.x;
  let height = (header.height * 72) / dpi.y;
  if (header.orientation >= 5) [width, height] = [height, width];
  const standard = STANDARD_WIDTHS[kind];
  if (standard !== undefined) {
    height *= standard / width;
    width = standard;
  }
  const scale = Math.min(1, page.width / width, page.height / height);
  return { width: width * scale, height: height * scale };
}

/** 图片的中心放在 `center`（页面坐标）时占的一块：整张不出页面。拖到页上以后选的图片、粘贴的图片都这样放。 */
export function centeredImage(
  header: ImageHeader,
  kind: ImageKind,
  center: Point,
  page: Size,
): Rect {
  const { width, height } = placedImageSize(header, kind, page);
  return {
    x: clamp(center.x - width / 2, 0, page.width - width),
    y: clamp(center.y - height / 2, 0, page.height - height),
    width,
    height,
  };
}
