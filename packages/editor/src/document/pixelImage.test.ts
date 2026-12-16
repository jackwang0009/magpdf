// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { decodeBlob, drawPixels, encodePng } from './pixelImage';

// jsdom 没有画布和位图：用假的顶上，只验证这个文件对浏览器接口的用法（传什么参数、取什么结果、出错说什么话），
// 真画布上的样子要在浏览器里看

interface FakeContext {
  imageSmoothingQuality: string;
  clearRect: ReturnType<typeof vi.fn>;
  drawImage: ReturnType<typeof vi.fn>;
  getImageData: ReturnType<typeof vi.fn>;
  putImageData: ReturnType<typeof vi.fn>;
}

const realGetContext = HTMLCanvasElement.prototype.getContext;
const realToBlob = HTMLCanvasElement.prototype.toBlob;
let context: FakeContext | null = null;
let contextArguments: unknown[][] = [];

beforeEach(() => {
  context = {
    imageSmoothingQuality: 'low',
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4).fill(7),
    })),
    putImageData: vi.fn(),
  };
  contextArguments = [];
  HTMLCanvasElement.prototype.getContext = function (...args: unknown[]) {
    contextArguments.push(args);
    return context;
  } as never;
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number,
      ) {}
    },
  );
});

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = realGetContext;
  HTMLCanvasElement.prototype.toBlob = realToBlob;
  vi.unstubAllGlobals();
});

function bitmap(width: number, height: number) {
  return { width, height, close: vi.fn() };
}

describe('解码', () => {
  it('按图里记的方向摆正；宽高、释放都转给位图', async () => {
    const source = bitmap(400, 200);
    const create = vi.fn(() => Promise.resolve(source));
    vi.stubGlobal('createImageBitmap', create);
    const blob = new Blob([new Uint8Array(4)]);
    const image = await decodeBlob(blob);
    expect(create).toHaveBeenCalledWith(blob, { imageOrientation: 'from-image' });
    expect(image.width).toBe(400);
    expect(image.height).toBe(200);
    image.close();
    expect(source.close).toHaveBeenCalledTimes(1);
  });

  it('解不开：说解不开，不把浏览器的原话抛给用户', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.reject(new DOMException('The source image could not be decoded.'))),
    );
    await expect(decodeBlob(new Blob([new Uint8Array(4)]))).rejects.toThrow(
      t.stampExtract.decodeFailed,
    );
  });

  it('取像素：整张图或一块；长边超过上限时按比例缩小，小的不放大', async () => {
    const source = bitmap(4000, 2000);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.resolve(source)),
    );
    const image = await decodeBlob(new Blob([new Uint8Array(4)]));
    const whole = image.pixels(null, 1600);
    expect([whole.width, whole.height]).toEqual([1600, 800]);
    expect(whole.data.length).toBe(1600 * 800 * 4);
    expect(context!.drawImage).toHaveBeenLastCalledWith(source, 0, 0, 4000, 2000, 0, 0, 1600, 800);
    expect(context!.getImageData).toHaveBeenLastCalledWith(0, 0, 1600, 800);
    // 读回像素的画布提示浏览器会反复读
    expect(contextArguments.at(-1)).toEqual(['2d', { willReadFrequently: true }]);
    const part = image.pixels({ x: 100, y: 50, width: 300, height: 120 }, 1600);
    expect([part.width, part.height]).toEqual([300, 120]);
    expect(context!.drawImage).toHaveBeenLastCalledWith(source, 100, 50, 300, 120, 0, 0, 300, 120);
    const tiny = image.pixels({ x: 0, y: 0, width: 1, height: 1 }, 1600);
    expect([tiny.width, tiny.height]).toEqual([1, 1]);
    const sliver = image.pixels({ x: 0, y: 0, width: 3000, height: 1 }, 1500);
    expect([sliver.width, sliver.height]).toEqual([1500, 1]);
  });

  it('画到画布上：缩到长边不超过上限，画满整个画布', async () => {
    const source = bitmap(4000, 2000);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.resolve(source)),
    );
    const image = await decodeBlob(new Blob([new Uint8Array(4)]));
    const canvas = document.createElement('canvas');
    image.drawTo(canvas, 1024);
    expect([canvas.width, canvas.height]).toEqual([1024, 512]);
    expect(context!.clearRect).toHaveBeenCalledWith(0, 0, 1024, 512);
    expect(context!.drawImage).toHaveBeenLastCalledWith(source, 0, 0, 1024, 512);
    expect(contextArguments.at(-1)).toEqual(['2d', undefined]);
  });

  it('拿不到画布的 2D 环境：说明白', async () => {
    const source = bitmap(10, 10);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.resolve(source)),
    );
    const image = await decodeBlob(new Blob([new Uint8Array(4)]));
    context = null;
    expect(() => image.pixels(null, 100)).toThrow(t.stampExtract.noCanvas);
    expect(() => image.drawTo(document.createElement('canvas'), 100)).toThrow(
      t.stampExtract.noCanvas,
    );
  });
});

describe('画出像素、编码成 PNG', () => {
  const image = () => ({ data: new Uint8ClampedArray(3 * 2 * 4).fill(9), width: 3, height: 2 });

  it('画像素：画布改成图的大小，整块放上去', () => {
    const canvas = document.createElement('canvas');
    const pixels = image();
    drawPixels(canvas, pixels);
    expect([canvas.width, canvas.height]).toEqual([3, 2]);
    expect(context!.putImageData).toHaveBeenCalledTimes(1);
    const [put, x, y] = context!.putImageData.mock.calls[0] as [
      { data: Uint8ClampedArray; width: number; height: number },
      number,
      number,
    ];
    expect(put.data).toBe(pixels.data);
    expect([put.width, put.height, x, y]).toEqual([3, 2, 0, 0]);
  });

  it('编码：PNG 的字节转成 Base64（不带前缀），几十 KiB 也一样', async () => {
    const bytes = Uint8Array.from({ length: 0x8000 * 2 + 123 }, (_, i) => (i * 7 + 3) & 0xff);
    HTMLCanvasElement.prototype.toBlob = function (callback, type) {
      expect(type).toBe('image/png');
      callback({ arrayBuffer: () => Promise.resolve(bytes.buffer) } as Blob);
    };
    const encoded = await encodePng(image());
    expect(encoded).not.toContain('data:');
    expect(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))).toEqual(bytes);
  });

  it('编不出来：说编不出来', async () => {
    HTMLCanvasElement.prototype.toBlob = function (callback) {
      callback(null);
    };
    await expect(encodePng(image())).rejects.toThrow(t.stampExtract.encodeFailed);
  });
});
