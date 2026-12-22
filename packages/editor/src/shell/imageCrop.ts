/**
 * “裁剪图片”对话框里算的部分（《交互设计》6.14）：整张图（`obj.imageCrop` 的 `sizePt`，pt）当作套打裁剪里的
 * “页面”，四边各裁掉多少 mm 和引擎的比例 `[左, 上, 右, 下]` 换来换去。拖框、按方向键、打字的换算用
 * `overlayCut.ts` 里的。都是纯函数。
 */
import { IMAGE_CROP_MIN_MM } from '@magpdf/protocol';
import type { ImageCropInfo } from '@magpdf/protocol';
import { ptToMm } from '../geometry';
import { format, t } from '../i18n';
import { CROP_SIDES, cropRect, mmText, parseInset, roundMm } from './overlayCut';
import type { CropInsets, CropSide, CropState, PageSize } from './overlayCut';

/** 露出来的部分 `[左, 上, 右, 下]`：占整张图宽、高的比例，左上角是原点，y 向下。 */
export type CropFractions = ImageCropInfo['rect'];

/** 离图的边不到这么远（mm）的当作没裁：格子里写的是 0.0。 */
const SNAP_MM = 0.05;
/** 引擎检查“露出来不到 1 mm”时留的余量（mm）。 */
const TOLERANCE_MM = 0.01;
/** 比例的浮点误差。 */
const EPSILON = 1e-9;

/** 打开对话框时的样子：引擎给的比例，和换成格子里的 mm（一位小数）。 */
export interface CropStart {
  readonly rect: CropFractions;
  readonly insets: CropInsets;
}

export function cropStart(rect: CropFractions, size: PageSize): CropStart {
  const width = ptToMm(size.width);
  const height = ptToMm(size.height);
  const [left, top, right, bottom] = rect;
  const snapped: CropFractions = [
    left * width < SNAP_MM ? 0 : left,
    top * height < SNAP_MM ? 0 : top,
    (1 - right) * width < SNAP_MM ? 1 : right,
    (1 - bottom) * height < SNAP_MM ? 1 : bottom,
  ];
  return {
    rect: snapped,
    insets: {
      left: roundMm(snapped[0] * width),
      top: roundMm(snapped[1] * height),
      right: roundMm((1 - snapped[2]) * width),
      bottom: roundMm((1 - snapped[3]) * height),
    },
  };
}

/** 浮点误差抹掉：贴着边的就是 0、1。 */
function tidy(value: number): number {
  if (value < EPSILON) return 0;
  return value > 1 - EPSILON ? 1 : value;
}

/**
 * 格子里的 mm 换成比例。没改过的边原样用打开时的比例：换成一位小数的 mm 再换回来会差一点，看着像改过。
 */
export function fractionsOf(start: CropStart, insets: CropInsets, size: PageSize): CropFractions {
  const [x, y, width, height] = cropRect(insets, size);
  const made: CropFractions = [
    tidy(x / size.width),
    tidy(y / size.height),
    tidy((x + width) / size.width),
    tidy((y + height) / size.height),
  ];
  const [left, top, right, bottom] = CROP_SIDES.map((side, i) =>
    insets[side] === start.insets[side] ? start.rect[i]! : made[i]!,
  );
  return [left!, top!, right!, bottom!];
}

export function sameCrop(a: CropFractions, b: CropFractions): boolean {
  return a.every((value, i) => Math.abs(value - b[i]!) < EPSILON);
}

/** 整张图都露出来：交给引擎的是 null（恢复整张图）。 */
export function isWholeImage(rect: CropFractions): boolean {
  return sameCrop(rect, [0, 0, 1, 1]);
}

/** 露出来的部分在页面上的宽、高（mm）。 */
export function visibleMm(
  rect: CropFractions,
  size: PageSize,
): { readonly width: number; readonly height: number } {
  return {
    width: (rect[2] - rect[0]) * ptToMm(size.width),
    height: (rect[3] - rect[1]) * ptToMm(size.height),
  };
}

/** 哪里不对、该标红哪几格。 */
export interface CropWrong {
  readonly text: string;
  readonly sides: readonly CropSide[];
}

/** 格子里写的、露出来的大小对不对；对时为 null。 */
export function imageCropProblem(
  state: CropState,
  start: CropStart,
  size: PageSize,
): CropWrong | null {
  const across = (side: CropSide) => side === 'left' || side === 'right';
  const tooSmall = (side: CropSide, sides: readonly CropSide[]): CropWrong => ({
    text: format(across(side) ? t.imageCrop.tooNarrow : t.imageCrop.tooShort, {
      size: mmText(ptToMm(across(side) ? size.width : size.height)),
    }),
    sides,
  });
  for (const side of CROP_SIDES) {
    const value = parseInset(state.texts[side]);
    if (value === null) return { text: t.imageCrop.badNumber, sides: [side] };
    // 写对了但没进框：这一边裁得太多
    if (value !== state.insets[side]) return tooSmall(side, [side]);
  }
  // 别的软件裁得不到 1 mm 的图，打开时就要说
  const visible = visibleMm(fractionsOf(start, state.insets, size), size);
  if (visible.width < IMAGE_CROP_MIN_MM - TOLERANCE_MM) return tooSmall('left', ['left', 'right']);
  if (visible.height < IMAGE_CROP_MIN_MM - TOLERANCE_MM) return tooSmall('top', ['top', 'bottom']);
  return null;
}
