// @vitest-environment jsdom
// 界面颜色、字号换了（偏好设置里试看、确定、取消）：画布马上按新的重画（方案 8.3）。
import { themes } from '@magpdf/ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockDocument } from '../document/mockDocument';
import { DEFAULT_SETTINGS } from '../settings';
import { createEditorStore } from '../store/editorStore';
import { CanvasController } from './canvasController';
import { GlTileRenderer, parseCssColor } from './glRenderer';
import { drawOverlay } from './overlay';
import type * as Overlay from './overlay';

vi.mock('./overlay', async (importOriginal) => ({
  ...(await importOriginal<typeof Overlay>()),
  drawOverlay: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('界面颜色、字号换了', () => {
  it('画布外的底色和叠加层跟着换，马上画一帧', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    const beginFrame = vi.fn();
    vi.spyOn(GlTileRenderer, 'create').mockReturnValue({
      isLost: false,
      frameStats: { draws: 0, uploads: 0 },
      resize: () => undefined,
      beginFrame,
      drawQuad: () => undefined,
      endFrame: () => undefined,
      uploadTexture: () => null,
      deleteTexture: () => undefined,
      onContextLost: () => () => undefined,
      dispose: () => undefined,
    } as unknown as GlTileRenderer);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      {} as CanvasRenderingContext2D,
    );
    const store = createEditorStore();
    store
      .getState()
      .openDocument(
        createMockDocument({ id: 'doc', name: '测试.pdf', pageCount: 1, template: 'report' }),
      );
    const container = document.createElement('div');
    container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    document.body.append(container);
    const controller = new CanvasController({
      store,
      documentId: 'doc',
      container,
      provider: { renderTile: () => new Promise(() => undefined) },
    });
    /** 把排着的帧画掉，返回画了几帧 */
    const draw = () => {
      const queued = frames.splice(0);
      for (const frame of queued) frame(performance.now());
      return queued.length;
    };
    const drawn = () => ({
      backdrop: beginFrame.mock.lastCall![0] as unknown,
      colors: vi.mocked(drawOverlay).mock.lastCall![1].colors,
    });
    draw();
    expect(drawn()).toEqual({
      backdrop: parseCssColor(themes['dark-2'].canvasBackdrop),
      colors: themes['dark-2'],
    });

    store.getState().previewTheme('dark-4');
    expect(draw()).toBe(1);
    expect(drawn()).toEqual({
      backdrop: parseCssColor(themes['dark-4'].canvasBackdrop),
      colors: themes['dark-4'],
    });

    // 确定：存进设置，试看结束，颜色不变，不用再画
    store.getState().setSettings({ ...DEFAULT_SETTINGS, theme: 'dark-4' });
    store.getState().previewTheme(null);
    expect(drawn().colors).toBe(themes['dark-4']);
    draw();
    store.getState().setSettings({ ...DEFAULT_SETTINGS, theme: 'dark-1' });
    expect(draw()).toBe(1);
    expect(drawn().colors).toBe(themes['dark-1']);

    // 字号换了一样马上重画，叠加层的小字跟着走
    const small = () => vi.mocked(drawOverlay).mock.lastCall![1].fontSizeSmall;
    expect(small()).toBe(11);
    store.getState().previewFontSize('large');
    expect(draw()).toBe(1);
    expect(small()).toBe(13);
    store.getState().previewFontSize(null);
    expect(draw()).toBe(1);
    expect(small()).toBe(11);
    controller.dispose();
  });
});
