import { describe, expect, it } from 'vitest';
import {
  base64Prefix,
  imageHeaderOf,
  imageHeaderOfBase64,
  imageSizeOf,
  imageSizeOfBase64,
} from './imageSize';

/** 字节转 Base64（测试用）；分段转字符，几 MiB 的数组也不会撑爆参数个数。 */
function toBase64(bytes: readonly number[] | Uint8Array): string {
  const view = Uint8Array.from(bytes);
  let text = '';
  for (let at = 0; at < view.length; at += 0x8000) {
    text += String.fromCharCode(...view.subarray(at, at + 0x8000));
  }
  return btoa(text);
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function u16(value: number): number[] {
  return [(value >>> 8) & 0xff, value & 0xff];
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** 只有文件头的 PNG：签名加 IHDR。 */
function png(width: number, height: number): number[] {
  return [
    ...PNG_SIGNATURE,
    ...u32(13),
    ...[0x49, 0x48, 0x44, 0x52],
    ...u32(width),
    ...u32(height),
    ...[8, 6, 0, 0, 0],
  ];
}

/** 一段带长度的 JPEG 标记：FF、标记、长度（含自己 2 字节）、内容。 */
function segment(marker: number, body: readonly number[]): number[] {
  return [0xff, marker, ...u16(body.length + 2), ...body];
}

/** 帧标记里的内容：精度 8、高、宽、3 个分量。 */
function frame(width: number, height: number): number[] {
  return [8, ...u16(height), ...u16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
}

function jpeg(width: number, height: number, marker = 0xc0): number[] {
  return [
    0xff,
    0xd8,
    ...segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...segment(0xdb, new Array<number>(65).fill(1)),
    ...segment(marker, frame(width, height)),
    ...segment(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]),
  ];
}

describe('图片文件头里的尺寸', () => {
  it('PNG：从 IHDR 读出宽和高', () => {
    expect(imageSizeOf(Uint8Array.from(png(300, 120)))).toEqual({
      format: 'png',
      width: 300,
      height: 120,
    });
  });

  it('JPEG：跳过前面的 APP0、DQT 段，读到帧标记里的宽和高', () => {
    expect(imageSizeOf(Uint8Array.from(jpeg(640, 480)))).toEqual({
      format: 'jpeg',
      width: 640,
      height: 480,
    });
  });

  it('JPEG：渐进式（C2）也认；C4 是哈夫曼表，不是帧标记', () => {
    expect(imageSizeOf(Uint8Array.from(jpeg(50, 70, 0xc2)))).toMatchObject({
      width: 50,
      height: 70,
    });
    const withTable = [
      0xff,
      0xd8,
      ...segment(0xc4, new Array<number>(20).fill(0)),
      ...segment(0xc0, frame(33, 44)),
    ];
    expect(imageSizeOf(Uint8Array.from(withTable))).toMatchObject({ width: 33, height: 44 });
  });

  it('JPEG：标记前面有填充的 FF 也行', () => {
    const padded = [0xff, 0xd8, 0xff, 0xff, 0xff, 0xc0, ...u16(17), ...frame(20, 10)];
    expect(imageSizeOf(Uint8Array.from(padded))).toMatchObject({ width: 20, height: 10 });
  });

  it('JPEG：还没读到帧标记就到了图像数据，不是合法的文件，读不出', () => {
    const bad = [0xff, 0xd8, ...segment(0xda, [1, 2, 3])];
    expect(imageSizeOf(Uint8Array.from(bad))).toBeNull();
  });

  it('不是 PNG、JPEG，或者文件头不完整、宽高是 0：读不出', () => {
    expect(imageSizeOf(new Uint8Array())).toBeNull();
    expect(imageSizeOf(Uint8Array.from([...'GIF89a'].map((c) => c.charCodeAt(0))))).toBeNull();
    expect(imageSizeOf(Uint8Array.from(png(10, 10).slice(0, 20)))).toBeNull();
    expect(imageSizeOf(Uint8Array.from(png(0, 10)))).toBeNull();
    const notHeader = png(10, 10);
    notHeader[12] = 0x58;
    expect(imageSizeOf(Uint8Array.from(notHeader))).toBeNull();
    expect(imageSizeOf(Uint8Array.from(jpeg(10, 10).slice(0, 12)))).toBeNull();
  });

  it('Base64：直接读出尺寸；写得不对、不是图片时读不出', () => {
    expect(imageSizeOfBase64(toBase64(png(200, 100)))).toEqual({
      format: 'png',
      width: 200,
      height: 100,
    });
    expect(imageHeaderOfBase64(toBase64(png(200, 100)))).toEqual({
      format: 'png',
      width: 200,
      height: 100,
      dpi: null,
      orientation: 1,
    });
    expect(imageSizeOfBase64(toBase64(jpeg(8, 9)))).toMatchObject({ width: 8, height: 9 });
    expect(imageSizeOfBase64('***')).toBeNull();
    expect(imageSizeOfBase64('')).toBeNull();
    expect(imageSizeOfBase64(btoa('not an image at all, just text'))).toBeNull();
  });

  it('Base64：只转开头的一部分，几十 MiB 的文件也不用转完', () => {
    const big = new Uint8Array(6 * 1024 * 1024);
    big.set(png(1234, 567));
    const data = toBase64(big);
    const prefix = base64Prefix(data)!;
    expect(prefix.length).toBeLessThan(2 * 1024 * 1024);
    expect(imageSizeOfBase64(data)).toMatchObject({ width: 1234, height: 567 });
  });

  it('Base64 的长度不是 4 的整数倍时，截在整数倍上，前面的照样读得出', () => {
    const data = toBase64(png(9, 7));
    expect(imageSizeOfBase64(`${data}AA`)).toMatchObject({ width: 9, height: 7 });
    expect(base64Prefix('AQID')).toEqual(Uint8Array.from([1, 2, 3]));
    expect(base64Prefix('AQ')).toEqual(new Uint8Array());
  });
});

/** PNG 的一个数据块（CRC 不查，填 0）。 */
function chunk(tag: string, data: readonly number[]): number[] {
  return [...u32(data.length), ...[...tag].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0];
}

/** 只有 IHDR、别的数据块和 IDAT 开头的 PNG。 */
function pngWith(...chunks: number[][]): Uint8Array {
  return Uint8Array.from([
    ...PNG_SIGNATURE,
    ...chunk('IHDR', [...u32(30), ...u32(20), 8, 6, 0, 0, 0]),
    ...chunks.flat(),
    ...chunk('IDAT', [0]),
  ]);
}

/** EXIF 里只有方向一项的 TIFF 结构。 */
function exif(orientation: number, little: boolean): number[] {
  const short = (v: number) => (little ? [v & 255, v >>> 8] : [v >>> 8, v & 255]);
  const long = (v: number) =>
    little
      ? [...short(v & 0xffff), ...short(v >>> 16)]
      : [...short(v >>> 16), ...short(v & 0xffff)];
  const mark = little ? [0x49, 0x49] : [0x4d, 0x4d];
  return [
    ...mark,
    ...short(42),
    ...long(8),
    ...short(1),
    ...short(0x0112),
    ...short(3),
    ...long(1),
    ...short(orientation),
    0,
    0,
    ...long(0),
  ];
}

/** 带 JFIF 分辨率（单位 `unit`、密度 `density`）和可选 EXIF 的 JPEG。 */
function jpegWith(unit: number, density: number, exifData?: number[]): Uint8Array {
  const jfif = [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, unit, ...u16(density), ...u16(density), 0, 0];
  return Uint8Array.from([
    0xff,
    0xd8,
    ...segment(0xe0, jfif),
    ...(exifData ? segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, ...exifData]) : []),
    ...segment(0xc0, frame(30, 20)),
    ...segment(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]),
  ]);
}

describe('图片文件头里的分辨率和方向（拖到页上、点了再放时按引擎的规矩算放下多大）', () => {
  it('PNG：pHYs 按米算换成 dpi，eXIf 给方向；都没有时是 null、1', () => {
    const bare = imageHeaderOf(pngWith());
    expect(bare).toMatchObject({ width: 30, height: 20, dpi: null, orientation: 1 });
    const full = imageHeaderOf(
      pngWith(chunk('pHYs', [...u32(11811), ...u32(11811), 1]), chunk('eXIf', exif(6, false))),
    );
    expect(full?.dpi?.x).toBeCloseTo(300, 1);
    expect(full?.orientation).toBe(6);
    // 单位 0 只是像素长宽比
    expect(imageHeaderOf(pngWith(chunk('pHYs', [...u32(1), ...u32(1), 0])))?.dpi).toBeNull();
  });

  it('JPEG：JFIF 按英寸、按厘米；EXIF 方向两种字节序都认', () => {
    expect(imageHeaderOf(jpegWith(1, 300))?.dpi).toEqual({ x: 300, y: 300 });
    expect(imageHeaderOf(jpegWith(2, 118))?.dpi?.x).toBeCloseTo(299.72, 2);
    expect(imageHeaderOf(jpegWith(0, 1))?.dpi).toBeNull();
    expect(imageHeaderOf(jpegWith(1, 72, exif(8, true)))?.orientation).toBe(8);
    expect(imageHeaderOf(jpegWith(1, 72, exif(3, false)))?.orientation).toBe(3);
  });
});
