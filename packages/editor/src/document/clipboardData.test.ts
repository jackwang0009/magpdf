// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  CLIPBOARD_TYPE,
  markerHtml,
  readClipboardData,
  readClipboardItems,
  tokenFromHtml,
  tokenFromMarker,
  writeClipboardData,
} from './clipboardData';

/** `copy`、`paste` 事件里数据的样子。 */
function data(initial: Record<string, string> = {}, files: File[] = []) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    files,
    getData: (type: string) => map.get(type) ?? '',
    setData: (type: string, value: string) => void map.set(type, value),
  };
}

const payload = { token: 'a1-7', title: '提单.pdf', text: '收货人 <甲>\nSHIPPER' };

describe('系统剪贴板里的内容', () => {
  it('写进去的自己认得出来；有字才放纯文字', () => {
    const written = data();
    writeClipboardData(written, payload);
    expect(written.map.get('text/plain')).toBe(payload.text);
    expect(readClipboardData(written)).toEqual({ token: 'a1-7', images: [] });
    expect(written.map.get('text/html')).toContain('收货人 &lt;甲&gt;<br>SHIPPER');
    const empty = data();
    writeClipboardData(empty, { ...payload, text: '' });
    expect(empty.map.has('text/plain')).toBe(false);
    expect(readClipboardData(empty).token).toBe('a1-7');
  });

  it('只剩 text/html 时（异步剪贴板写的）照样认得', () => {
    expect(tokenFromHtml(markerHtml({ ...payload, token: 'x"><b>' }))).toBe('x"><b>');
    expect(readClipboardData(data({ 'text/html': markerHtml(payload) })).token).toBe('a1-7');
  });

  it('别的程序写的东西形状不对就不认', () => {
    for (const marker of [
      '',
      'token',
      'null',
      '"a1-7"',
      '{"token":7,"title":""}',
      '{"token":"","title":""}',
      '{"token":"a1-7"}',
      JSON.stringify({ token: 'x'.repeat(201), title: '' }),
      JSON.stringify({ token: 'a1-7', title: 'x'.repeat(5000) }),
    ]) {
      expect(tokenFromMarker(marker), marker.slice(0, 40)).toBeNull();
    }
    expect(tokenFromHtml('<p>data-magpdf-token</p>')).toBeNull();
    expect(tokenFromHtml('<div data-magpdf-token="%E4%B8">')).toBeNull();
    expect(tokenFromHtml(`<div data-magpdf-token="${'x'.repeat(700)}">`)).toBeNull();
    expect(readClipboardData(data({ [CLIPBOARD_TYPE]: '{"token":1}' })).token).toBeNull();
  });

  it('图片只认 PNG、JPEG', () => {
    const files = ['image/png', 'image/jpeg', 'image/gif', 'text/plain'].map(
      (type) => new File(['x'], type, { type }),
    );
    expect(readClipboardData(data({}, files)).images.map((f) => f.type)).toEqual([
      'image/png',
      'image/jpeg',
    ]);
  });

  it('异步剪贴板里的记号在 text/html 里，图片按类型取', async () => {
    const item = (parts: Record<string, string>) => ({
      types: Object.keys(parts),
      getType: (type: string) => Promise.resolve(new Blob([parts[type]!], { type })),
    });
    const content = await readClipboardItems([
      item({ 'text/plain': 'x', 'text/html': markerHtml(payload) }),
      item({ 'image/png': 'png' }),
    ]);
    expect(content.token).toBe('a1-7');
    expect(content.images.map((f) => [f.name, f.type])).toEqual([['图片.png', 'image/png']]);
  });
});
