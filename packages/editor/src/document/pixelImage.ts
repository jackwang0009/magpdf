/**
 * 图片的解码、取像素、画到画布、编码成 PNG：浏览器的 `createImageBitmap` 和画布（canvas）都包在这一个文件里。
 * jsdom 里没有这些，测试“提取印章”对话框时整个文件换成假的（见 `StampExtractDialog.test.tsx`）；
 * 其余的判断（文件头检查、框的换算、data URL 转 Blob）在 `stampSource.ts`，那边不碰浏览器的图像接口。
 */
import { t } from '../i18n';
import type { PixelImage } from './stampExtract';

/** 原图上的一块，像素坐标。 */
export interface PixelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 解码好的一张图（图里记着的 EXIF 方向已经摆正）。像素按需取，用完要 `close`。 */
export interface DecodedImage {
  readonly width: number;
  readonly height: number;
  /** 取原图上的一块像素（`rect` 为 null 是整张）；长边超过 `maxSide` 时等比缩小。 */
  pixels(rect: PixelRect | null, maxSide: number): PixelImage;
  /** 缩到长边不超过 `maxSide`，画满整个画布（画布的像素大小改成缩后的大小）。 */
  drawTo(canvas: HTMLCanvasElement, maxSide: number): void;
  /** 释放解码出来的位图。 */
  close(): void;
}

function context2d(canvas: HTMLCanvasElement, readBack: boolean): CanvasRenderingContext2D {
  const context = canvas.getContext('2d', readBack ? { willReadFrequently: true } : undefined);
  if (!context) throw new Error(t.stampExtract.noCanvas);
  return context;
}

/** 缩到长边不超过 `maxSide` 之后的宽高（不放大），至少 1×1。 */
function fitSize(width: number, height: number, maxSide: number): [number, number] {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

class BitmapImage implements DecodedImage {
  constructor(private readonly bitmap: ImageBitmap) {}

  get width(): number {
    return this.bitmap.width;
  }

  get height(): number {
    return this.bitmap.height;
  }

  pixels(rect: PixelRect | null, maxSide: number): PixelImage {
    const from = rect ?? { x: 0, y: 0, width: this.width, height: this.height };
    const [width, height] = fitSize(from.width, from.height, maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = context2d(canvas, true);
    context.imageSmoothingQuality = 'high';
    context.drawImage(this.bitmap, from.x, from.y, from.width, from.height, 0, 0, width, height);
    return { data: context.getImageData(0, 0, width, height).data, width, height };
  }

  drawTo(canvas: HTMLCanvasElement, maxSide: number): void {
    const [width, height] = fitSize(this.width, this.height, maxSide);
    canvas.width = width;
    canvas.height = height;
    const context = context2d(canvas, false);
    context.imageSmoothingQuality = 'high';
    context.clearRect(0, 0, width, height);
    context.drawImage(this.bitmap, 0, 0, width, height);
  }

  close(): void {
    this.bitmap.close();
  }
}

/** 解码一个 PNG 或 JPEG（文件或页面截图的 Blob）。解不开时抛错，`message` 是给用户看的话。 */
export async function decodeBlob(blob: Blob): Promise<DecodedImage> {
  try {
    return new BitmapImage(await createImageBitmap(blob, { imageOrientation: 'from-image' }));
  } catch {
    throw new Error(t.stampExtract.decodeFailed);
  }
}

/** 把像素画到画布上（画布的像素大小改成图的大小）。 */
export function drawPixels(
  canvas: HTMLCanvasElement,
  image: {
    readonly data: Uint8ClampedArray<ArrayBuffer>;
    readonly width: number;
    readonly height: number;
  },
): void {
  canvas.width = image.width;
  canvas.height = image.height;
  context2d(canvas, false).putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
}

/** 把像素编码成 PNG，返回 Base64（不带 `data:` 前缀）。 */
export async function encodePng(image: {
  readonly data: Uint8ClampedArray<ArrayBuffer>;
  readonly width: number;
  readonly height: number;
}): Promise<string> {
  const canvas = document.createElement('canvas');
  drawPixels(canvas, image);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error(t.stampExtract.encodeFailed);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  // 分段转字符：一次把几 MiB 的数组展开成参数会超过上限
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
}
