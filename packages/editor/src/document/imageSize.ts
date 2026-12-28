/**
 * 从 PNG、JPEG 的文件头读出图片的像素尺寸、分辨率和拍摄方向。不解码图片，只看文件头：骑缝章对话框要用它算印章的
 * 高宽比、每条有几列像素，置入图片的预览要用它按引擎的规矩算放下来多大（界面里没有图片解码器可用，测试环境也没有）。
 */

export type ImageFormat = 'png' | 'jpeg';

export interface ImageSize {
  readonly format: ImageFormat;
  readonly width: number;
  readonly height: number;
}

/** 置入图片时还要看的两样。 */
export interface ImageHeader extends ImageSize {
  /** 水平、竖直方向的分辨率（dpi）；PNG 只认单位是米的 pHYs，JPEG 只认 JFIF 里写的；没写的是 null */
  readonly dpi: { readonly x: number; readonly y: number } | null;
  /** EXIF 里的拍摄方向（1–8）；没写的是 1。5–8 是转了 90° 的：正着看时宽高要对调 */
  readonly orientation: number;
}

/** 读文件头最多看多少字节。JPEG 的尺寸在前面的几段标记之后，几十 KB 里肯定有。 */
const HEADER_BYTES = 1 << 20;

/** Base64 转字节；只转开头 `limit` 字节（够读文件头就行，不必转完 20 多 MiB）。写得不对时返回 null。 */
export function base64Prefix(data: string, limit = HEADER_BYTES): Uint8Array | null {
  // 4 个字符是 3 个字节，截在 4 的整数倍上
  const chars = Math.min(data.length, Math.ceil(limit / 3) * 4);
  try {
    const text = atob(data.slice(0, chars - (chars % 4)));
    return Uint8Array.from(text, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** JPEG 里带尺寸的“帧开始”标记：C0–CF，去掉 C4（哈夫曼表）、C8（保留）、CC（算术编码条件）。 */
function isFrameMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function pngSize(bytes: Uint8Array): ImageSize | null {
  // 签名 8 字节，后面第一块一定是 IHDR：长度 4、名字 4、宽 4、高 4
  if (bytes.length < 24 || !PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) return null;
  if (String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!) !== 'IHDR') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { format: 'png', width, height } : null;
}

function jpegSize(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 3 < bytes.length) {
    // 标记前面可以有多个填充的 FF
    if (bytes[at] !== 0xff) return null;
    while (bytes[at + 1] === 0xff) at++;
    const marker = bytes[at + 1]!;
    // 没有长度的标记：TEM、RSTn、SOI、EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      at += 2;
      continue;
    }
    // 压缩的图像数据开始了还没见到帧标记：不是合法的文件
    if (marker === 0xda) return null;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (isFrameMarker(marker)) {
      // 长度 2、精度 1、高 2、宽 2
      if (length < 8 || at + 8 >= bytes.length) return null;
      const height = (bytes[at + 5]! << 8) | bytes[at + 6]!;
      const width = (bytes[at + 7]! << 8) | bytes[at + 8]!;
      return width > 0 && height > 0 ? { format: 'jpeg', width, height } : null;
    }
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

/** 开头是不是这几个字符（标记名、块名）。 */
function startsWith(bytes: Uint8Array, text: string): boolean {
  return (
    bytes.length >= text.length && [...text].every((char, i) => bytes[i] === char.charCodeAt(0))
  );
}

/** TIFF 结构（EXIF 的正文）里第一个目录的“方向”（0x0112）；读不出来是 1。 */
function exifOrientation(tiff: Uint8Array): number {
  const little = startsWith(tiff, 'II');
  if (tiff.length < 8 || (!little && !startsWith(tiff, 'MM'))) return 1;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) return 1;
  const directory = view.getUint32(4, little);
  if (directory + 2 > tiff.length) return 1;
  const count = view.getUint16(directory, little);
  for (let i = 0; i < count; i++) {
    const at = directory + 2 + i * 12;
    if (at + 12 > tiff.length) break;
    if (view.getUint16(at, little) !== 0x0112) continue;
    const value = view.getUint16(at + 8, little);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** PNG 里 IDAT 之前的 pHYs（分辨率）、eXIf（方向）。 */
function pngExtras(bytes: Uint8Array): Pick<ImageHeader, 'dpi' | 'orientation'> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dpi: ImageHeader['dpi'] = null;
  let orientation = 1;
  let at = PNG_SIGNATURE.length;
  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at);
    const tag = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = at + 8;
    if (tag === 'IDAT' || data + length > bytes.length) break;
    if (tag === 'pHYs' && length === 9) {
      const x = view.getUint32(data);
      const y = view.getUint32(data + 4);
      if (bytes[data + 8] === 1 && x > 0 && y > 0) dpi = { x: x * 0.0254, y: y * 0.0254 };
    } else if (tag === 'eXIf') {
      orientation = exifOrientation(bytes.subarray(data, data + length));
    }
    // 块后面还有 4 字节校验
    at = data + length + 4;
  }
  return { dpi, orientation };
}

/** JPEG 里帧数据之前的 JFIF（分辨率，只认第一个）和 Exif（方向）。 */
function jpegExtras(bytes: Uint8Array): Pick<ImageHeader, 'dpi' | 'orientation'> {
  let dpi: ImageHeader['dpi'] = null;
  let jfif = false;
  let orientation = 1;
  let at = 2;
  while (at + 3 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2 || at + 2 + length > bytes.length) break;
    const data = bytes.subarray(at + 4, at + 2 + length);
    if (marker === 0xe0 && !jfif && startsWith(data, 'JFIF\0') && data.length >= 12) {
      jfif = true;
      // 单位 1 是每英寸、2 是每厘米；0 只是像素的长宽比，不算分辨率
      const factor = data[7] === 1 ? 1 : data[7] === 2 ? 2.54 : 0;
      const x = ((data[8]! << 8) | data[9]!) * factor;
      const y = ((data[10]! << 8) | data[11]!) * factor;
      if (x > 0 && y > 0) dpi = { x, y };
    } else if (marker === 0xe1 && startsWith(data, 'Exif\0\0')) {
      orientation = exifOrientation(data.subarray(6));
    }
    at += 2 + length;
  }
  return { dpi, orientation };
}

/** 图片的像素尺寸、分辨率和拍摄方向；不是 PNG、JPEG，或者文件头不完整时为 null。 */
export function imageHeaderOf(bytes: Uint8Array): ImageHeader | null {
  const size = imageSizeOf(bytes);
  if (!size) return null;
  return { ...size, ...(size.format === 'png' ? pngExtras(bytes) : jpegExtras(bytes)) };
}

/** 从文件开头的字节读出图片的格式和像素尺寸；不是 PNG、JPEG，或者文件头不完整时为 null。 */
export function imageSizeOf(bytes: Uint8Array): ImageSize | null {
  return pngSize(bytes) ?? jpegSize(bytes);
}

/** 图片的 Base64 读出格式和像素尺寸。 */
export function imageSizeOfBase64(data: string): ImageSize | null {
  const bytes = base64Prefix(data);
  return bytes ? imageSizeOf(bytes) : null;
}

/** 同 {@link imageHeaderOf}，从图片的 Base64 读。 */
export function imageHeaderOfBase64(data: string): ImageHeader | null {
  const bytes = base64Prefix(data);
  return bytes ? imageHeaderOf(bytes) : null;
}
