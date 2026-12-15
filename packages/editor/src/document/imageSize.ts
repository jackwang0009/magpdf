/**
 * 从 PNG、JPEG 的文件头读出图片的像素尺寸。不解码图片，只看文件头：骑缝章对话框要用它算印章的高宽比、
 * 每条有几列像素（界面里没有图片解码器可用，测试环境也没有）。
 */

export type ImageFormat = 'png' | 'jpeg';

export interface ImageSize {
  readonly format: ImageFormat;
  readonly width: number;
  readonly height: number;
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

/** 从文件开头的字节读出图片的格式和像素尺寸；不是 PNG、JPEG，或者文件头不完整时为 null。 */
export function imageSizeOf(bytes: Uint8Array): ImageSize | null {
  return pngSize(bytes) ?? jpegSize(bytes);
}

/** 图片的 Base64 读出格式和像素尺寸。 */
export function imageSizeOfBase64(data: string): ImageSize | null {
  const bytes = base64Prefix(data);
  return bytes ? imageSizeOf(bytes) : null;
}
