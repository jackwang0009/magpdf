// @vitest-environment jsdom
import type { CompPreview } from '@magpdf/protocol';
import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { componentDefaults, mockComponentObject } from '../document/components';
import type { EditorHost } from '../shell/editorHost';
import {
  componentPreviewsOf,
  enginePreviews,
  loadImageGraphic,
  mockPreviews,
} from './componentPreviews';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer: CompPreview = { left: -1, top: -2, width: 72, height: 36, png: btoa('png') };

describe('组件的预览', () => {
  it('模拟文档：按模拟对象的大小画空框', async () => {
    const { bbox } = mockComponentObject('x', 'code128', componentDefaults('code128'), {
      x: 0,
      y: 0,
    });
    expect(await mockPreviews.load('code128')).toEqual({
      left: bbox.x,
      top: bbox.y,
      width: bbox.width,
      height: bbox.height,
      image: null,
    });
  });

  it('引擎给的 PNG 只解一次；要不到、解不出时是 null，下次再要', async () => {
    const bitmap = {} as ImageBitmap;
    const decode = vi.fn(() => Promise.resolve(bitmap));
    vi.stubGlobal('createImageBitmap', decode);
    const request = vi.fn(() => Promise.resolve(answer));
    const previews = enginePreviews(request);
    const graphic = { left: -1, top: -2, width: 72, height: 36, image: bitmap };
    expect(await previews.load('qr')).toEqual(graphic);
    expect(await previews.load('qr')).toEqual(graphic);
    expect(decode).toHaveBeenCalledTimes(1);

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    request.mockRejectedValueOnce(new Error('引擎在忙'));
    expect(await previews.load('qr')).toBeNull();
    decode.mockRejectedValueOnce(new Error('坏图'));
    request.mockResolvedValueOnce({ ...answer });
    expect(await previews.load('qr')).toBeNull();
    expect(await previews.load('qr')).toEqual(graphic);
  });

  it('每个宿主一份；宿主给不了预览时按模拟文档画', () => {
    expect(componentPreviewsOf(null)).toBe(mockPreviews);
    expect(componentPreviewsOf({} as EditorHost)).toBe(mockPreviews);
    const host = { componentPreview: () => Promise.resolve(answer) } as unknown as EditorHost;
    expect(componentPreviewsOf(host)).not.toBe(mockPreviews);
    expect(componentPreviewsOf(host)).toBe(componentPreviewsOf(host));
  });
});

/** 只有文件头的 PNG。 */
function png(width: number, height: number): Uint8Array {
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  return Uint8Array.from([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...u32(13),
    ...[0x49, 0x48, 0x44, 0x52],
    ...u32(width),
    ...u32(height),
    ...[8, 6, 0, 0, 0],
  ]);
}

describe('选好的图片', () => {
  it('读出文件头；不是图片、太大的是 null', async () => {
    const graphic = await loadImageGraphic(new File([png(300, 120) as BlobPart], '章.png'));
    expect(graphic?.header).toMatchObject({ width: 300, height: 120, dpi: null, orientation: 1 });
    expect(await loadImageGraphic(new File(['不是图片'], 'a.png'))).toBeNull();
    const big = new File([png(1, 1) as BlobPart], 'b.png');
    Object.defineProperty(big, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    expect(await loadImageGraphic(big)).toBeNull();
  });
});
