// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DecodedImage, PixelRect } from '../../document/pixelImage';
import type { PixelImage } from '../../document/stampExtract';
import { buildScene, jpegHeader, pngHeader } from '../../document/stampExtractFixtures';
import type { SceneOptions } from '../../document/stampExtractFixtures';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost, RegionImage, StampEntry, StampKind, StampLibrary } from '../editorHost';
import { StampExtractDialog } from './StampExtractDialog';
import { StampLibraryDialog } from './StampLibraryDialog';

// 图像接口（解码、画布、编码）换成假的：jsdom 里没有。解码出来的“图”是测试里画好的像素
const fakes = vi.hoisted(() => ({
  decodeBlob: vi.fn(),
  drawPixels: vi.fn(),
  encodePng: vi.fn(),
}));
vi.mock('../../document/pixelImage', () => fakes);

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom 没有模态对话框
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  const state = editorStore.getState();
  if (state.documents['extract-doc']) state.closeDocument('extract-doc');
  fakes.decodeBlob.mockReset();
  fakes.drawPixels.mockReset();
  fakes.encodePng.mockReset();
});

/** 只有文件头的 PNG 文件（够读出宽高；解码是假的，内容不用真）。 */
function pngFile(name: string, width = 480, height = 480): File {
  return new File([pngHeader(width, height)], name, { type: 'image/png' });
}

interface FakeImage extends DecodedImage {
  readonly pixels: ReturnType<
    typeof vi.fn<(rect: PixelRect | null, maxSide: number) => PixelImage>
  >;
  readonly drawTo: ReturnType<typeof vi.fn<(canvas: HTMLCanvasElement, maxSide: number) => void>>;
  readonly close: ReturnType<typeof vi.fn<() => void>>;
}

/** 假的解码结果：`pixels` 从 `photo` 里裁（最近邻缩放），长边超过 `maxSide` 时缩小。 */
function fakeImage(photo: PixelImage, size?: { width: number; height: number }): FakeImage {
  const crop = (rect: PixelRect | null, maxSide: number): PixelImage => {
    const from = rect ?? { x: 0, y: 0, width: photo.width, height: photo.height };
    const scale = Math.min(1, maxSide / Math.max(from.width, from.height));
    const width = Math.max(1, Math.round(from.width * scale));
    const height = Math.max(1, Math.round(from.height * scale));
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const sx = Math.min(
          photo.width - 1,
          from.x + Math.min(from.width - 1, Math.floor(x / scale)),
        );
        const sy = Math.min(
          photo.height - 1,
          from.y + Math.min(from.height - 1, Math.floor(y / scale)),
        );
        data.set(
          photo.data.subarray((sy * photo.width + sx) * 4, (sy * photo.width + sx) * 4 + 4),
          (y * width + x) * 4,
        );
      }
    }
    return { data, width, height };
  };
  return {
    width: size?.width ?? photo.width,
    height: size?.height ?? photo.height,
    pixels: vi.fn(crop),
    drawTo: vi.fn(),
    close: vi.fn(),
  };
}

const photoOf = (options: SceneOptions): PixelImage => buildScene(options).photo;
const RED_SEAL = photoOf({ ink: 'red', paper: 'white' });
const BLUE_SEAL = photoOf({ ink: 'blue', paper: 'white' });
const SIGNATURE = photoOf({ ink: 'black', paper: 'white', shape: 'signature' });

function entry(id: string, name: string, kind: StampKind = 'seal'): StampEntry {
  return { id, name, kind, thumbnail: 'AAAA', protected: false };
}

const DATA_URL = 'data:image/png;base64,AAAA';

/** 取页面一块的假宿主函数：每次都回一张（解码环节换成了假的，所以内容不重要）。 */
function regionMock() {
  return vi.fn<NonNullable<EditorHost['renderRegion']>>(() =>
    Promise.resolve({ dataUrl: DATA_URL, width: 10, height: 10 }),
  );
}

interface SetupOptions {
  readonly kind?: StampKind;
  /** 打开一份假的文档（页数），宿主有页面来源 */
  readonly pages?: number;
  readonly pageSize?: { readonly width: number; readonly height: number };
  readonly currentPage?: number;
  /** 宿主没有 renderRegion（旧宿主） */
  readonly noRenderRegion?: boolean;
  readonly renderRegion?: EditorHost['renderRegion'];
  readonly pageThumbnail?: EditorHost['pageThumbnail'];
  readonly importResult?: (kind: StampKind, name: string, data: string) => Promise<StampEntry>;
}

/** 打开对话框；`saved`、`closed` 是它对外的回调。 */
function setup(options: SetupOptions = {}) {
  const { kind = 'seal' } = options;
  const state = editorStore.getState();
  if (options.pages) {
    state.openDocument({
      id: 'extract-doc',
      name: '测试.pdf',
      dirty: false,
      version: 0,
      pages: Array.from({ length: options.pages }, (_, index) => ({
        index,
        ...(options.pageSize ?? { width: 600, height: 800 }),
        objects: [],
      })),
    });
    if (options.currentPage) state.setCurrentPage('extract-doc', options.currentPage);
  }
  const imports: { kind: StampKind; name: string; data: string }[] = [];
  const library: StampLibrary = {
    list: () => Promise.resolve([]),
    import: vi.fn((importKind: StampKind, name: string, data: string) => {
      imports.push({ kind: importKind, name, data });
      return options.importResult
        ? options.importResult(importKind, name, data)
        : Promise.resolve(entry('new-1', name.replace(/\.png$/, ''), importKind));
    }),
    read: () => Promise.reject(new Error('不该读')),
    setPassword: () => Promise.reject(new Error('不该设密码')),
    remove: () => Promise.reject(new Error('不该删')),
  };
  const withPages = options.pages !== undefined;
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => (withPages ? ({} as never) : undefined),
    onNotice: () => () => undefined,
    ...(withPages && !options.noRenderRegion
      ? {
          renderRegion:
            options.renderRegion ??
            vi.fn(() =>
              Promise.resolve<RegionImage>({ dataUrl: DATA_URL, width: 100, height: 100 }),
            ),
          pageThumbnail: options.pageThumbnail ?? vi.fn(() => Promise.resolve(DATA_URL)),
        }
      : {}),
  };
  const saved: StampEntry[] = [];
  let closed = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <StampExtractDialog
          kind={kind}
          library={library}
          documentId={withPages ? 'extract-doc' : null}
          onSaved={(saving) => saved.push(saving)}
          onClose={() => closed++}
        />
      </EditorHostContext.Provider>,
    ),
  );
  return { ...helpers(container), host, library, imports, saved, closed: () => closed };
}

/** 在对话框里找东西的小工具。 */
function helpers(view: HTMLElement) {
  const dialog = view instanceof HTMLDialogElement ? view : view.querySelector('dialog')!;
  const button = (text: string) => {
    const found = [...view.querySelectorAll('button')].find((b) => b.textContent === text);
    if (!found) throw new Error(`没有按钮 ${text}`);
    return found;
  };
  /** 单选框、复选框：按它旁边的文字找 */
  const choice = (text: string) => {
    const label = [...view.querySelectorAll('label')].find((l) => l.textContent === text);
    if (!label) throw new Error(`没有选项 ${text}`);
    return label.querySelector('input')!;
  };
  const stage = () => view.querySelector<HTMLDivElement>('.mg-extract-stage');
  const box = () => view.querySelector<HTMLDivElement>('.mg-extract-box');
  const slider = () => view.querySelector<HTMLInputElement>('input[type="range"]')!;
  const nameInput = () => view.querySelector<HTMLInputElement>('input.mg-extract-name')!;
  const pageInput = () => view.querySelector<HTMLInputElement>('input.mg-extract-page')!;
  const preview = () => view.querySelector('.mg-extract-preview-area')!;
  const saveButton = () =>
    view.querySelector<HTMLButtonElement>('.mg-extract-actions button[type="submit"]')!;
  const cancelButton = () =>
    view.querySelector<HTMLButtonElement>('.mg-extract-actions button[type="button"]')!;
  const alerts = () => [...view.querySelectorAll('[role="alert"]')].map((a) => a.textContent);
  /** 框的位置，比例（0–1） */
  const boxFraction = () => {
    const node = box();
    if (!node) return null;
    const read = (value: string) => parseFloat(value) / 100;
    return {
      x: read(node.style.left),
      y: read(node.style.top),
      width: read(node.style.width),
      height: read(node.style.height),
    };
  };
  return {
    view,
    dialog,
    button,
    choice,
    stage,
    box,
    slider,
    nameInput,
    pageInput,
    preview,
    saveButton,
    cancelButton,
    alerts,
    boxFraction,
  };
}

/** 等应答和随后的更新过去。 */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * 等到条件成立：每隔一会儿让 React 把更新做完再查一次。自己循环、不用 `vi.waitFor`：超时时手里没有
 * 还没做完的 `act`，一个测试失败不会连累后面的。
 */
async function until(check: () => void, timeout = 3000) {
  const end = Date.now() + timeout;
  for (;;) {
    await settle();
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
}

/** 页面坐标的框：换算有浮点误差，比较时留一点余地。 */
function closeRect(x: number, y: number, width: number, height: number) {
  return {
    x: expect.closeTo(x, 6),
    y: expect.closeTo(y, 6),
    width: expect.closeTo(width, 6),
    height: expect.closeTo(height, 6),
  };
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 像用户在文件对话框里选了一个文件那样。 */
async function chooseFile(view: HTMLElement, file: File) {
  const input = view.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/** 让来源图像的区域有 400×300 的大小（jsdom 不排版）。 */
function layOut(stage: HTMLElement, width = 400, height = 300) {
  stage.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

function pointer(
  target: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  x: number,
  y: number,
) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }),
    );
  });
}

/** 在来源图像上拖出一个框（CSS 像素，区域是 400×300）。 */
function drawBox(stage: HTMLElement, from: [number, number], to: [number, number]) {
  pointer(stage, 'pointerdown', ...from);
  pointer(stage, 'pointermove', ...to);
  pointer(stage, 'pointerup', ...to);
}

function key(target: HTMLElement, name: string, init: KeyboardEventInit = {}) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }),
    );
  });
}

/** 选好一张图（整张都是章）、框出整个章，等预览出来。 */
async function withResult(options: SetupOptions = {}, photo: PixelImage = RED_SEAL) {
  const found = setup(options);
  const image = fakeImage(photo);
  fakes.decodeBlob.mockResolvedValue(image);
  await chooseFile(found.view, pngFile('公章.png'));
  await until(() => expect(found.stage()).not.toBeNull());
  layOut(found.stage()!);
  drawBox(found.stage()!, [4, 3], [396, 297]);
  await until(() => expect(found.preview().querySelector('canvas')).not.toBeNull());
  return { ...found, image };
}

describe('提取印章对话框：样子', () => {
  it('模态对话框：标题、来源、预览和各项调整、说明、取消和存入；印章默认颜色“自动”', () => {
    const { dialog, view, choice, slider, cancelButton, saveButton } = setup();
    expect(dialog.className).toBe('mg-dialog mg-extract-dialog');
    expect(dialog.getAttribute('aria-label')).toBe(t.stampExtract.title);
    expect(dialog.open).toBe(true);
    expect(view.querySelector('.mg-dialog-title')?.textContent).toBe(t.stampExtract.title);
    expect(view.querySelector('.mg-extract-notice')?.textContent).toBe(t.stampExtract.notice);
    expect(t.stampExtract.notice).toBe(
      '请只提取本单位已授权使用的印章。印章图片不等于有法律效力的电子签章。',
    );
    expect(cancelButton().textContent).toBe(t.stampExtract.cancel);
    expect(saveButton().textContent).toBe(t.stampExtract.save);
    expect(saveButton().disabled).toBe(true);
    expect(saveButton().title).toBe(t.stampExtract.needBox);
    // 颜色：自动、红、蓝、黑；强度 50；去杂点开；统一颜色
    expect(choice(t.stampExtract.colorAuto).checked).toBe(true);
    for (const text of [
      t.stampExtract.colorRed,
      t.stampExtract.colorBlue,
      t.stampExtract.colorBlack,
    ]) {
      expect(choice(text).checked).toBe(false);
    }
    expect(slider().value).toBe('50');
    expect(slider().min).toBe('0');
    expect(slider().max).toBe('100');
    expect(choice(t.stampExtract.despeckle).checked).toBe(true);
    expect(choice(t.stampExtract.colorSolid).checked).toBe(true);
    expect(choice(t.stampExtract.colorOriginal).checked).toBe(false);
    expect(choice(t.stampExtract.backgroundChecker).checked).toBe(true);
  });

  it('签名：标题是“提取签名”，颜色默认“黑”，名称默认“提取的签名”', () => {
    const { dialog, choice, nameInput } = setup({ kind: 'signature' });
    expect(dialog.getAttribute('aria-label')).toBe(t.stampExtract.titleSignature);
    expect(choice(t.stampExtract.colorBlack).checked).toBe(true);
    expect(choice(t.stampExtract.colorAuto).checked).toBe(false);
    expect(nameInput().value).toBe(t.stampExtract.defaultSignature);
  });

  it('名称默认“提取的印章”；对话框里按的键不往外传', () => {
    const { dialog, nameInput } = setup();
    expect(nameInput().value).toBe(t.stampExtract.defaultSeal);
    let reachedWindow = 0;
    const onWindowKey = () => reachedWindow++;
    window.addEventListener('keydown', onWindowKey);
    try {
      key(nameInput(), 'a');
      key(dialog, 'Delete');
    } finally {
      window.removeEventListener('keydown', onWindowKey);
    }
    expect(reachedWindow).toBe(0);
  });
});

describe('提取印章对话框：来源', () => {
  it('没有打开的文档：只有“图片文件”，先选文件', () => {
    const { view, choice, button } = setup();
    expect(choice(t.stampExtract.sourceFile).checked).toBe(true);
    expect(
      [...view.querySelectorAll('label')].some((l) => l.textContent === t.stampExtract.sourcePage),
    ).toBe(false);
    expect(button(t.stampExtract.chooseFile)).toBeTruthy();
    expect(view.querySelector('.mg-extract-placeholder')?.textContent).toBe(t.stampExtract.noFile);
    expect(view.querySelector('.mg-extract-stage')).toBeNull();
  });

  it('宿主没有 renderRegion：就算有文档也只有“图片文件”', () => {
    const { view, choice } = setup({ pages: 3, noRenderRegion: true });
    expect(choice(t.stampExtract.sourceFile).checked).toBe(true);
    expect(
      [...view.querySelectorAll('label')].some((l) => l.textContent === t.stampExtract.sourcePage),
    ).toBe(false);
  });

  it('有文档、宿主能取页面：多一个“当前文档的页面”，默认选它，默认是当前页', async () => {
    const thumb = fakeImage(RED_SEAL);
    fakes.decodeBlob.mockResolvedValue(thumb);
    const { choice, pageInput, host, stage } = setup({ pages: 5, currentPage: 2 });
    expect(choice(t.stampExtract.sourcePage).checked).toBe(true);
    expect(choice(t.stampExtract.sourceFile).checked).toBe(false);
    expect(pageInput().value).toBe('3');
    await until(() => expect(stage()).not.toBeNull());
    // 缩略图向宿主要 1024×1024 的框
    expect(host.pageThumbnail).toHaveBeenCalledWith('extract-doc', 2, 1024, 1024);
    expect(thumb.drawTo).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), 1024);
  });

  it('选图片文件：解码后左边出现来源图像和提示，名称默认是去掉扩展名的文件名', async () => {
    const { view, stage, box, nameInput } = setup();
    const image = fakeImage(RED_SEAL);
    fakes.decodeBlob.mockResolvedValue(image);
    const file = pngFile('单位公章.2024.png');
    await chooseFile(view, file);
    await until(() => expect(stage()).not.toBeNull());
    expect(fakes.decodeBlob).toHaveBeenCalledWith(file);
    expect(image.drawTo).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), 1024);
    expect(box()).toBeNull();
    expect(view.querySelector('.mg-extract-hint')?.textContent).toBe(t.stampExtract.hint);
    expect(view.querySelector('.mg-extract-file-name')?.textContent).toBe('单位公章.2024.png');
    expect(nameInput().value).toBe('单位公章.2024');
    expect(stage()!.getAttribute('aria-label')).toBe(t.stampExtract.stage);
  });

  it('文件有问题：不是 PNG/JPEG、太大、像素太多、解不开，都说清楚，不换掉已经选的图', async () => {
    const { view, alerts, stage } = setup();
    await chooseFile(view, new File([new Uint8Array(100)], '文字.png', { type: 'image/png' }));
    await until(() => expect(alerts()).toEqual([t.stampExtract.notImage]));
    expect(fakes.decodeBlob).not.toHaveBeenCalled();

    const big = pngFile('大.png');
    Object.defineProperty(big, 'size', { value: MAX_IMAGE_FILE_BYTES + 1 });
    await chooseFile(view, big);
    await until(() =>
      expect(alerts()).toEqual([
        format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / 1048576 }),
      ]),
    );

    await chooseFile(view, pngFile('巨幅.png', 8000, 4001));
    await until(() =>
      expect(alerts()).toEqual([format(t.stampExtract.tooManyPixels, { n: 3200 })]),
    );
    expect(fakes.decodeBlob).not.toHaveBeenCalled();

    fakes.decodeBlob.mockRejectedValue(new Error(t.stampExtract.decodeFailed));
    await chooseFile(view, pngFile('坏.png'));
    await until(() => expect(alerts()).toEqual([t.stampExtract.decodeFailed]));
    expect(stage()).toBeNull();

    // 好的文件一选，提示消失
    fakes.decodeBlob.mockReset();
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    await chooseFile(view, pngFile('好.png'));
    await until(() => expect(stage()).not.toBeNull());
    expect(alerts()).toEqual([]);
  });

  it('JPEG、正好 3200 万像素的文件可以选', async () => {
    const { view, stage } = setup();
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    // 8000 × 4000：正好 3200 万像素
    const jpeg = jpegHeader(8000, 4000);
    await chooseFile(view, new File([jpeg], '照片.jpg', { type: 'image/jpeg' }));
    await until(() => expect(stage()).not.toBeNull());
  });

  it('把图片文件拖进对话框，当作选了它（原来选的页面来源也切到文件）', async () => {
    const { view, choice, dialog, stage } = setup({ pages: 2 });
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    await until(() => expect(stage()).not.toBeNull());
    expect(choice(t.stampExtract.sourcePage).checked).toBe(true);
    const file = pngFile('拖来的.png');
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(dragOver, 'dataTransfer', {
      value: { types: ['Files'], dropEffect: 'none' },
    });
    // 落在右边的调整区也算（对话框里哪里都行）
    act(() => {
      view.querySelector('.mg-extract-controls')!.dispatchEvent(dragOver);
    });
    expect(dragOver.defaultPrevented).toBe(true);
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
    await act(async () => {
      view.querySelector('.mg-extract-controls')!.dispatchEvent(drop);
    });
    await until(() => expect(choice(t.stampExtract.sourceFile).checked).toBe(true));
    expect(view.querySelector('.mg-extract-file-name')?.textContent).toBe('拖来的.png');
    expect(dialog.open).toBe(true);
  });
});

describe('提取印章对话框：框', () => {
  async function withImage() {
    const found = setup();
    const image = fakeImage(RED_SEAL);
    fakes.decodeBlob.mockResolvedValue(image);
    await chooseFile(found.view, pngFile('公章.png'));
    await until(() => expect(found.stage()).not.toBeNull());
    layOut(found.stage()!);
    return { ...found, image };
  }

  it('拖出框：位置按比例；拖的时候不取图，松手 200 ms 后才取', async () => {
    const { stage, boxFraction, image } = await withImage();
    pointer(stage()!, 'pointerdown', 100, 60);
    pointer(stage()!, 'pointermove', 300, 240);
    expect(boxFraction()).toEqual({ x: 0.25, y: 0.2, width: 0.5, height: 0.6 });
    // 还没松手：等多久都不取
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(image.pixels).not.toHaveBeenCalled();
    pointer(stage()!, 'pointerup', 300, 240);
    // 松手之后不会马上取
    expect(image.pixels).not.toHaveBeenCalled();
    await until(() => expect(image.pixels).toHaveBeenCalledTimes(1));
    // 图 480×480：框 (120, 96) 起 240×288，长边最多 1600
    expect(image.pixels).toHaveBeenCalledWith({ x: 120, y: 96, width: 240, height: 288 }, 1600);
  });

  it('往回拖、拖出图外也能拉出框（限制在图里）；太小的框当作没拖', async () => {
    const { stage, boxFraction } = await withImage();
    drawBox(stage()!, [300, 240], [-50, -40]);
    expect(boxFraction()).toEqual({ x: 0, y: 0, width: 0.75, height: 0.8 });
    drawBox(stage()!, [200, 150], [500, 400]);
    expect(boxFraction()).toEqual({ x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
    // 只点一下：留着原来的框
    drawBox(stage()!, [10, 10], [11, 11]);
    expect(boxFraction()).toEqual({ x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
  });

  it('框能整个挪，也能拖角和边调整大小；不超出图，不翻过去', async () => {
    const { stage, box, boxFraction } = await withImage();
    drawBox(stage()!, [100, 60], [300, 240]);
    // 在框里按下、拖：整个挪（向右 40、向下 30：比例 0.1、0.1）
    pointer(box()!, 'pointerdown', 200, 150);
    pointer(stage()!, 'pointermove', 240, 180);
    pointer(stage()!, 'pointerup', 240, 180);
    expect(boxFraction()!.x).toBeCloseTo(0.35);
    expect(boxFraction()!.y).toBeCloseTo(0.3);
    expect(boxFraction()!.width).toBeCloseTo(0.5);
    // 一直往右拖：停在图边
    pointer(box()!, 'pointerdown', 200, 150);
    pointer(stage()!, 'pointermove', 900, 150);
    pointer(stage()!, 'pointerup', 900, 150);
    expect(boxFraction()!.x).toBeCloseTo(0.5);
    // 右下角的手柄：往左上拖 80×60，宽高各小 0.2
    const handle = (name: string) => box()!.querySelector<HTMLElement>(`[data-handle="${name}"]`)!;
    pointer(handle('se'), 'pointerdown', 400, 270);
    pointer(stage()!, 'pointermove', 320, 210);
    pointer(stage()!, 'pointerup', 320, 210);
    expect(boxFraction()!.x).toBeCloseTo(0.5);
    expect(boxFraction()!.width).toBeCloseTo(0.3);
    expect(boxFraction()!.height).toBeCloseTo(0.4);
    // 左边的手柄：往右拖过了对面的边，停在最小宽度
    pointer(handle('w'), 'pointerdown', 200, 100);
    pointer(stage()!, 'pointermove', 399, 100);
    pointer(stage()!, 'pointerup', 399, 100);
    expect(boxFraction()!.width).toBeCloseTo(0.02);
    expect(boxFraction()!.x + boxFraction()!.width).toBeCloseTo(0.8);
    // 上边的手柄只动高
    pointer(handle('n'), 'pointerdown', 380, 90);
    pointer(stage()!, 'pointermove', 380, 0);
    pointer(stage()!, 'pointerup', 380, 0);
    expect(boxFraction()!.y).toBeCloseTo(0);
    expect(boxFraction()!.height).toBeCloseTo(0.7);
    expect(handle('nw')).toBeTruthy();
    expect(box()!.querySelectorAll('[data-handle]')).toHaveLength(8);
  });

  it('键盘：方向键挪 1%，按住 Shift 挪 5%；Alt + 方向键调整大小；框也能 Tab 到', async () => {
    const { stage, box, boxFraction } = await withImage();
    drawBox(stage()!, [100, 60], [300, 240]);
    expect(box()!.tabIndex).toBe(0);
    expect(box()!.getAttribute('aria-label')).toBe(t.stampExtract.box);
    key(box()!, 'ArrowRight');
    expect(boxFraction()!.x).toBeCloseTo(0.26);
    key(box()!, 'ArrowDown', { shiftKey: true });
    expect(boxFraction()!.y).toBeCloseTo(0.25);
    key(box()!, 'ArrowLeft', { shiftKey: true });
    key(box()!, 'ArrowUp');
    expect(boxFraction()!.x).toBeCloseTo(0.21);
    expect(boxFraction()!.y).toBeCloseTo(0.24);
    key(box()!, 'ArrowRight', { altKey: true });
    key(box()!, 'ArrowDown', { altKey: true, shiftKey: true });
    expect(boxFraction()!.x).toBeCloseTo(0.21);
    expect(boxFraction()!.width).toBeCloseTo(0.51);
    expect(boxFraction()!.height).toBeCloseTo(0.65);
    key(box()!, 'ArrowLeft', { altKey: true });
    expect(boxFraction()!.width).toBeCloseTo(0.5);
    // 挪到图边就停
    for (let i = 0; i < 30; i++) key(box()!, 'ArrowLeft', { shiftKey: true });
    expect(boxFraction()!.x).toBe(0);
  });

  it('键盘放第一个框：在来源图像上按 Enter，框放在中间、焦点给它', async () => {
    const { stage, box, boxFraction } = await withImage();
    expect(stage()!.tabIndex).toBe(0);
    key(stage()!, 'Enter');
    await settle();
    expect(box()).not.toBeNull();
    // 图是正方形：占短边的 60%，放在正中
    expect(boxFraction()).toEqual({ x: 0.2, y: 0.2, width: 0.6, height: 0.6 });
    expect(document.activeElement).toBe(box());
  });
});

describe('提取印章对话框：取图', () => {
  it('页面来源：框按 pt 发给宿主，默认 400 dpi；框大时调低到长边刚好 1600 像素，不低于 72', async () => {
    const renderRegion = regionMock();
    const thumb = fakeImage(RED_SEAL);
    const shot = fakeImage(RED_SEAL);
    fakes.decodeBlob.mockResolvedValueOnce(thumb).mockResolvedValue(shot);
    const { stage, boxFraction } = setup({ pages: 3, currentPage: 1, renderRegion });
    await until(() => expect(stage()).not.toBeNull());
    layOut(stage()!);
    // 小框：宽 60 pt、高 80 pt（页面 600×800），长边 80 pt 按 400 dpi 画是 444 像素
    drawBox(stage()!, [160, 120], [200, 150]);
    expect(boxFraction()).toEqual({ x: 0.4, y: 0.4, width: 0.1, height: 0.1 });
    await until(() => expect(renderRegion).toHaveBeenCalledTimes(1));
    expect(renderRegion).toHaveBeenLastCalledWith(
      'extract-doc',
      1,
      closeRect(240, 320, 60, 80),
      400,
    );
    // 大框：300×480 pt，长边 480 pt 按 400 dpi 是 2667 像素，调到刚好 1600：240 dpi
    drawBox(stage()!, [100, 60], [300, 240]);
    await until(() => expect(renderRegion).toHaveBeenCalledTimes(2));
    expect(renderRegion).toHaveBeenLastCalledWith(
      'extract-doc',
      1,
      closeRect(150, 160, 300, 480),
      240,
    );
    // 取回来的图再缩到长边 1600 以内
    await until(() => expect(shot.pixels).toHaveBeenCalledWith(null, 1600));
    expect(shot.close).toHaveBeenCalled();
  });

  it('页面特别大，长边 1600 像素对应的分辨率低于 72 时，用 72', async () => {
    const renderRegion = regionMock();
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    const { stage } = setup({ pages: 1, pageSize: { width: 3000, height: 3000 }, renderRegion });
    await until(() => expect(stage()).not.toBeNull());
    layOut(stage()!);
    drawBox(stage()!, [0, 0], [400, 300]);
    await until(() => expect(renderRegion).toHaveBeenCalledTimes(1));
    // 框 3000 × 3000 pt，1600 像素对应 38.4 dpi，不低于 72
    expect(renderRegion.mock.calls[0]![3]).toBe(72);
  });

  it('框大到引擎一次画不下：不去问引擎，直接说把框画小一点；画小了就取得到', async () => {
    const renderRegion = regionMock();
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    const { stage, alerts, saveButton } = setup({
      pages: 1,
      pageSize: { width: 10000, height: 10000 },
      renderRegion,
    });
    await until(() => expect(stage()).not.toBeNull());
    layOut(stage()!);
    drawBox(stage()!, [0, 0], [400, 300]);
    await until(() => expect(alerts()).toEqual([t.stampExtract.regionTooLarge]));
    expect(renderRegion).not.toHaveBeenCalled();
    expect(saveButton().disabled).toBe(true);
    expect(saveButton().title).toBe(t.stampExtract.regionTooLarge);
    // 拖右下角的手柄把框缩到 30%
    const corner = stage()!.querySelector<HTMLElement>('[data-handle="se"]')!;
    pointer(corner, 'pointerdown', 400, 300);
    pointer(corner, 'pointermove', 120, 90);
    pointer(corner, 'pointerup', 120, 90);
    await until(() => expect(renderRegion).toHaveBeenCalledTimes(1));
    await until(() => expect(alerts()).toEqual([]));
  });

  it('框好之后在框外只点一下：框没有变，不再取一遍图，预览一直在', async () => {
    const renderRegion = regionMock();
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    const { stage, boxFraction, preview } = setup({ pages: 1, renderRegion });
    await until(() => expect(stage()).not.toBeNull());
    layOut(stage()!);
    drawBox(stage()!, [100, 60], [300, 240]);
    await until(() => expect(preview().querySelector('canvas')).not.toBeNull());
    expect(renderRegion).toHaveBeenCalledTimes(1);
    const before = boxFraction();
    pointer(stage()!, 'pointerdown', 20, 20);
    pointer(stage()!, 'pointerup', 20, 20);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(boxFraction()).toEqual(before);
    expect(renderRegion).toHaveBeenCalledTimes(1);
    expect(preview().querySelector('canvas')).not.toBeNull();
    expect(preview().querySelector('[aria-busy="true"]')).toBeNull();
    // 真的挪了一下就要重新取
    pointer(stage()!, 'pointerdown', 20, 20);
    pointer(stage()!, 'pointermove', 200, 200);
    pointer(stage()!, 'pointerup', 200, 200);
    await until(() => expect(renderRegion).toHaveBeenCalledTimes(2));
  });

  it('画了框之后提示的文字没有了，那一行还占着位置（来源图不跳）', async () => {
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    const { stage, view } = setup({ pages: 1, renderRegion: regionMock() });
    await until(() => expect(stage()).not.toBeNull());
    layOut(stage()!);
    const hint = () => view.querySelector('.mg-extract-hint');
    expect(hint()?.textContent).toBe(t.stampExtract.hint);
    drawBox(stage()!, [100, 60], [300, 240]);
    expect(hint()).not.toBeNull();
    expect(hint()?.textContent).toBe('');
  });

  it('页面来源只有一页：不出上一页、下一页两个箭头，页码框和“共 1 页”还在', async () => {
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    const { view, pageInput, stage } = setup({ pages: 1 });
    await until(() => expect(stage()).not.toBeNull());
    expect(pageInput().value).toBe('1');
    expect(view.querySelector('.mg-extract-pager .mg-extract-note')?.textContent).toBe(
      format(t.stampExtract.pageCount, { n: 1 }),
    );
    expect(view.querySelectorAll('.mg-extract-pager button').length).toBe(0);
  });

  it('页面来源：页码框、上一页、下一页；换页重新取缩略图；页码框里按回车不存印章', async () => {
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    const { host, view, pageInput, button, stage, saveButton, imports } = setup({ pages: 3 });
    await until(() => expect(stage()).not.toBeNull());
    expect(pageInput().value).toBe('1');
    expect(view.querySelector('.mg-extract-pager .mg-extract-note')?.textContent).toBe(
      format(t.stampExtract.pageCount, { n: 3 }),
    );
    expect(button('‹').disabled).toBe(true);
    expect(button('‹').title).toBe(t.stampExtract.atFirstPage);
    expect(button('›').title).toBe(t.stampExtract.nextPage);
    await act(async () => {
      button('›').click();
    });
    await until(() =>
      expect(host.pageThumbnail).toHaveBeenLastCalledWith('extract-doc', 1, 1024, 1024),
    );
    expect(pageInput().value).toBe('2');
    type(pageInput(), '3');
    await until(() =>
      expect(host.pageThumbnail).toHaveBeenLastCalledWith('extract-doc', 2, 1024, 1024),
    );
    expect(button('›').disabled).toBe(true);
    expect(button('›').title).toBe(t.stampExtract.atLastPage);
    expect(button('‹').title).toBe(t.stampExtract.previousPage);
    // 填了超出范围的页码：不换页，离开输入框时改回当前页
    type(pageInput(), '9');
    expect(pageInput().value).toBe('9');
    act(() => pageInput().dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(pageInput().value).toBe('3');
    // 回车：不触发表单提交
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => {
      pageInput().dispatchEvent(enter);
    });
    expect(enter.defaultPrevented).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(imports).toEqual([]);
  });

  it('框改了，在途的旧结果作废：只认最后一次的图', async () => {
    const pending: ((image: RegionImage) => void)[] = [];
    const renderRegion = vi.fn(
      () =>
        new Promise<RegionImage>((resolve) => {
          pending.push(resolve);
        }),
    );
    const thumb = fakeImage(RED_SEAL);
    const first = fakeImage(BLUE_SEAL); // 第一次的图是蓝章
    const second = fakeImage(RED_SEAL); // 第二次的图是红章
    // 三张图用 Base64 长度不同的数据区分：缩略图 3 字节，第一次 6 字节，第二次 9 字节
    const bySize = new Map<number, FakeImage>([
      [3, thumb],
      [6, first],
      [9, second],
    ]);
    fakes.decodeBlob.mockImplementation((blob: Blob) => Promise.resolve(bySize.get(blob.size)));
    const { stage, box, view, preview } = setup({ pages: 1, renderRegion });
    await until(() => expect(stage()).not.toBeNull());
    layOut(stage()!);
    drawBox(stage()!, [4, 3], [396, 297]);
    await until(() => expect(renderRegion).toHaveBeenCalledTimes(1));
    // 第一次还没回来，框又动了
    key(box()!, 'ArrowLeft');
    await until(() => expect(renderRegion).toHaveBeenCalledTimes(2));
    pending[1]!({ dataUrl: 'data:image/png;base64,AAAAAAAAAAAA', width: 10, height: 10 });
    const recognized = () => view.querySelector('.mg-extract-note[aria-live]')?.textContent;
    await until(() => expect(preview().querySelector('canvas')).not.toBeNull());
    await until(() =>
      expect(recognized()).toBe(format(t.stampExtract.recognized, { ink: t.stampExtract.inkRed })),
    );
    // 第一次这时才回来：作废，预览还是红章
    pending[0]!({ dataUrl: 'data:image/png;base64,AAAAAAAA', width: 10, height: 10 });
    await settle();
    await settle();
    expect(recognized()).toBe(format(t.stampExtract.recognized, { ink: t.stampExtract.inkRed }));
    expect(first.pixels).not.toHaveBeenCalled();
  });

  it('向宿主取图失败：把原因写出来，不能存；框改一下再试', async () => {
    const renderRegion = vi
      .fn<NonNullable<EditorHost['renderRegion']>>()
      .mockRejectedValueOnce({ code: 3005, message: '这一块太大了，请调低分辨率' })
      .mockResolvedValue({ dataUrl: DATA_URL, width: 10, height: 10 });
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    const { stage, box, alerts, saveButton } = setup({ pages: 1, renderRegion });
    await until(() => expect(stage()).not.toBeNull());
    layOut(stage()!);
    drawBox(stage()!, [4, 3], [396, 297]);
    await until(() => expect(alerts()).toEqual(['这一块太大了，请调低分辨率']));
    expect(saveButton().disabled).toBe(true);
    key(box()!, 'ArrowLeft');
    await until(() => expect(saveButton().disabled).toBe(false));
    expect(alerts()).toEqual([]);
  });

  it('缩略图取不到：写出原因', async () => {
    const pageThumbnail = vi.fn(() => Promise.resolve(null));
    const { alerts } = setup({ pages: 1, pageThumbnail });
    await until(() => expect(alerts()).toEqual([t.stampExtract.pageFailed]));
  });
});

describe('提取印章对话框：预览和调整', () => {
  it('取到图、算出结果：预览画在画布上，写出大小；选“自动”时说认出的是什么颜色', async () => {
    const { view, preview } = await withResult();
    expect(preview().getAttribute('data-background')).toBe('checker');
    expect(fakes.drawPixels).toHaveBeenCalled();
    const drawn = fakes.drawPixels.mock.calls.at(-1)![1] as PixelImage;
    // 章 480×480 铺满，裁掉空白之后四周留 2%（至少 2 像素）：比 432 大一点、比 480 小
    expect(drawn.width).toBeGreaterThan(432);
    expect(drawn.width).toBeLessThanOrEqual(480);
    expect(view.querySelector('.mg-extract-preview figcaption')?.textContent).toBe(
      format(t.stampExtract.size, { w: drawn.width, h: drawn.height }),
    );
    expect(view.querySelector('.mg-extract-note[aria-live]')?.textContent).toBe(
      format(t.stampExtract.recognized, { ink: t.stampExtract.inkRed }),
    );
  });

  it('蓝章、黑色签名：自动认出蓝色、黑色', async () => {
    const blue = await withResult({}, BLUE_SEAL);
    expect(blue.view.querySelector('.mg-extract-note[aria-live]')?.textContent).toBe(
      format(t.stampExtract.recognized, { ink: t.stampExtract.inkBlue }),
    );
    act(() => root?.unmount());
    blue.view.remove();
    const signature = await withResult({}, SIGNATURE);
    expect(signature.view.querySelector('.mg-extract-note[aria-live]')?.textContent).toBe(
      format(t.stampExtract.recognized, { ink: t.stampExtract.inkBlack }),
    );
  });

  it('选了框里没有的颜色：提示换颜色或调大强度，不能存；换回来就好', async () => {
    const { view, choice, preview, saveButton } = await withResult();
    act(() => choice(t.stampExtract.colorBlue).click());
    await until(() =>
      expect(preview().textContent).toBe(
        format(t.stampExtract.noInk, { ink: t.stampExtract.inkBlue }),
      ),
    );
    expect(preview().textContent).toBe('框里没有找到蓝色的印迹，换个颜色或把强度调大');
    expect(preview().querySelector('canvas')).toBeNull();
    expect(saveButton().disabled).toBe(true);
    // 已经框好了，点不了是因为没有这个颜色，不是没有框
    expect(saveButton().title).toBe('框里没有找到蓝色的印迹，换个颜色或把强度调大');
    expect(view.querySelector('.mg-extract-note[aria-live]')).toBeNull();
    act(() => choice(t.stampExtract.colorRed).click());
    await until(() => expect(preview().querySelector('canvas')).not.toBeNull());
    expect(saveButton().disabled).toBe(false);
  });

  it('强度、去杂点、颜色处理：改了就重新算（不再取图）', async () => {
    const { choice, slider, image } = await withResult();
    const callsBefore = image.pixels.mock.calls.length;
    const alphaSum = () => {
      const drawn = fakes.drawPixels.mock.calls.at(-1)![1] as PixelImage;
      let sum = 0;
      for (let i = 3; i < drawn.data.length; i += 4) sum += drawn.data[i]!;
      return sum;
    };
    const colorsOf = () => {
      const drawn = fakes.drawPixels.mock.calls.at(-1)![1] as PixelImage;
      return new Set(
        Array.from(
          { length: drawn.width * drawn.height },
          (_, p) =>
            drawn.data[p * 4]! * 65536 + drawn.data[p * 4 + 1]! * 256 + drawn.data[p * 4 + 2]!,
        ),
      ).size;
    };
    const normal = alphaSum();
    type(slider(), '0');
    await until(() => expect(alphaSum()).toBeLessThan(normal));
    type(slider(), '100');
    await until(() => expect(alphaSum()).toBeGreaterThan(normal));
    expect(slider().value).toBe('100');
    expect(slider().parentElement!.querySelector('output')?.textContent).toBe('100');
    // 统一颜色：只有一种颜色；保留原色：颜色有变化
    expect(colorsOf()).toBe(1);
    act(() => choice(t.stampExtract.colorOriginal).click());
    await until(() => expect(colorsOf()).toBeGreaterThan(1));
    act(() => choice(t.stampExtract.despeckle).click());
    await until(() => expect(choice(t.stampExtract.despeckle).checked).toBe(false));
    expect(image.pixels.mock.calls.length).toBe(callsBefore);
  });

  it('预览背景：透明背景（棋盘格）和盖在白纸上可以切换', async () => {
    const { choice, preview } = await withResult();
    act(() => choice(t.stampExtract.backgroundWhite).click());
    expect(preview().getAttribute('data-background')).toBe('white');
    act(() => choice(t.stampExtract.backgroundChecker).click());
    expect(preview().getAttribute('data-background')).toBe('checker');
  });
});

describe('提取印章对话框：存入印章库', () => {
  it('把预览的像素编码成 PNG，按名称加“.png”交给印章库；成功后通知外面并关闭', async () => {
    fakes.encodePng.mockResolvedValue('UE5HREFUQQ==');
    const { saveButton, nameInput, imports, saved, closed, library } = await withResult();
    expect(saveButton().disabled).toBe(false);
    type(nameInput(), '  财务章  ');
    await act(async () => {
      saveButton().click();
    });
    await until(() => expect(closed()).toBe(1));
    const drawn = fakes.drawPixels.mock.calls.at(-1)![1] as PixelImage;
    expect(fakes.encodePng).toHaveBeenCalledTimes(1);
    expect(fakes.encodePng.mock.calls[0]![0]).toBe(drawn);
    expect(imports).toEqual([{ kind: 'seal', name: '财务章.png', data: 'UE5HREFUQQ==' }]);
    expect(library.import).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([entry('new-1', '财务章')]);
  });

  it('名称没填：用文件名（去掉扩展名）；签名存成 signature', async () => {
    fakes.encodePng.mockResolvedValue('UE5H');
    const { saveButton, imports, closed } = await withResult({ kind: 'signature' }, SIGNATURE);
    await act(async () => {
      saveButton().click();
    });
    await until(() => expect(closed()).toBe(1));
    expect(imports).toEqual([{ kind: 'signature', name: '公章.png', data: 'UE5H' }]);
  });

  it('存的时候：按钮变“正在保存…”，其他都不能动，取消、Esc 都不关', async () => {
    fakes.encodePng.mockResolvedValue('UE5H');
    let finish: (value: StampEntry) => void = () => undefined;
    const importResult = () =>
      new Promise<StampEntry>((resolve) => {
        finish = resolve;
      });
    const { saveButton, cancelButton, dialog, closed, choice, slider, nameInput, saved } =
      await withResult({
        importResult,
      });
    await act(async () => {
      saveButton().click();
    });
    expect(saveButton().textContent).toBe(t.stampExtract.saving);
    expect(saveButton().disabled).toBe(true);
    expect(cancelButton().disabled).toBe(true);
    expect(slider().disabled).toBe(true);
    expect(nameInput().disabled).toBe(true);
    expect(choice(t.stampExtract.colorRed).disabled).toBe(true);
    // 拖文件进来：拦下来（免得浏览器把文件当网页打开），但不收
    const transfer = { types: ['Files'], dropEffect: 'copy', files: [pngFile('晚到的.png')] };
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(dragOver, 'dataTransfer', { value: transfer });
    act(() => {
      dialog.dispatchEvent(dragOver);
    });
    expect(dragOver.defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe('none');
    const decodes = fakes.decodeBlob.mock.calls.length;
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: transfer });
    await act(async () => {
      dialog.dispatchEvent(drop);
    });
    expect(drop.defaultPrevented).toBe(true);
    expect(fakes.decodeBlob.mock.calls.length).toBe(decodes);
    // 点取消没用
    act(() => cancelButton().click());
    expect(closed()).toBe(0);
    // Esc：窗口上拦住，对话框自己的 cancel 也不关
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(closed()).toBe(0);
    // 万一浏览器还是把它关了，马上再打开
    act(() => {
      dialog.open = false;
      dialog.dispatchEvent(new Event('close'));
    });
    expect(dialog.open).toBe(true);
    // 存好：通知外面、关闭
    await act(async () => {
      finish(entry('new-1', '公章'));
    });
    await until(() => expect(closed()).toBe(1));
    expect(saved).toHaveLength(1);
  });

  it('存失败：原因写在底部，对话框留着，可以再存', async () => {
    fakes.encodePng.mockResolvedValue('UE5H');
    const importResult = vi
      .fn<NonNullable<SetupOptions['importResult']>>()
      .mockRejectedValueOnce(new Error('磁盘满了'))
      .mockImplementation((kind, name) => Promise.resolve(entry('new-2', name, kind)));
    const { saveButton, alerts, closed, dialog } = await withResult({ importResult });
    await act(async () => {
      saveButton().click();
    });
    await until(() =>
      expect(alerts()).toEqual([format(t.stampExtract.saveFailed, { reason: '磁盘满了' })]),
    );
    expect(closed()).toBe(0);
    expect(dialog.open).toBe(true);
    expect(saveButton().disabled).toBe(false);
    expect(saveButton().textContent).toBe(t.stampExtract.save);
    await act(async () => {
      saveButton().click();
    });
    await until(() => expect(closed()).toBe(1));
  });

  it('编码失败也一样写在底部', async () => {
    fakes.encodePng.mockRejectedValue(new Error(t.stampExtract.encodeFailed));
    const { saveButton, alerts, closed } = await withResult();
    await act(async () => {
      saveButton().click();
    });
    await until(() =>
      expect(alerts()).toEqual([
        format(t.stampExtract.saveFailed, { reason: t.stampExtract.encodeFailed }),
      ]),
    );
    expect(closed()).toBe(0);
  });

  it('取消、Esc：没在存的时候关闭；回车（名称框里）等于存', async () => {
    fakes.encodePng.mockResolvedValue('UE5H');
    const { cancelButton, dialog, closed, nameInput, view, imports } = await withResult();
    const cancel = new Event('cancel', { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(closed()).toBe(1);
    act(() => cancelButton().click());
    expect(closed()).toBe(2);
    // 名称框里按回车：浏览器把它变成表单提交
    await act(async () => {
      view
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await until(() => expect(imports).toHaveLength(1));
    expect(nameInput()).toBeTruthy();
  });

  it('关掉时释放解码出来的图', async () => {
    const { image } = await withResult();
    expect(image.close).not.toHaveBeenCalled();
    act(() => root?.unmount());
    expect(image.close).toHaveBeenCalled();
  });
});

describe('印章库对话框里的“提取印章…”', () => {
  /** 打开印章库对话框（里面已经有一枚印章）。 */
  async function openLibrary(kindEntries: readonly StampEntry[] = [entry('old-1', '旧章')]) {
    const items = [...kindEntries];
    const library: StampLibrary = {
      list: () => Promise.resolve(items),
      import: vi.fn((kind: StampKind, name: string) => {
        const added = entry('new-1', name.replace(/\.png$/, ''), kind);
        items.push(added);
        return Promise.resolve(added);
      }),
      read: () => Promise.reject(new Error('不该读')),
      setPassword: () => Promise.reject(new Error('不该设密码')),
      remove: () => Promise.reject(new Error('不该删')),
    };
    const host: EditorHost = {
      openDocument: () => Promise.resolve(),
      tileProvider: () => undefined,
      documentEditor: () => undefined,
      onNotice: () => () => undefined,
    };
    const closeLibrary = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <EditorHostContext.Provider value={host}>
          <StampLibraryDialog library={library} onClose={closeLibrary} />
        </EditorHostContext.Provider>,
      ),
    );
    await settle();
    return { library, closeLibrary, ...helpers(container) };
  }

  it('在“导入图片…”后面；点开叠一层对话框，印章库留在下面', async () => {
    const { view, button } = await openLibrary();
    const labels = [...view.querySelectorAll('.mg-stamp-library-actions button')].map(
      (b) => b.textContent,
    );
    expect(labels).toEqual([
      t.stampLibrary.import,
      t.stampLibrary.extract,
      t.stampLibrary.password,
      t.stampLibrary.remove,
      t.stampLibrary.place,
    ]);
    expect(t.stampLibrary.extract).toBe('提取印章…');
    expect(view.querySelector('.mg-extract-dialog')).toBeNull();
    act(() => button(t.stampLibrary.extract).click());
    const dialogs = view.querySelectorAll('dialog');
    expect(dialogs).toHaveLength(2);
    expect([...dialogs].every((d) => d.open)).toBe(true);
    expect(view.querySelector('.mg-stamp-library')).not.toBeNull();
    expect(view.querySelector('.mg-extract-dialog')?.getAttribute('aria-label')).toBe(
      t.stampExtract.title,
    );
  });

  it('存好之后：提取对话框关掉，库里选中新存的，焦点回到“提取印章…”按钮', async () => {
    fakes.encodePng.mockResolvedValue('UE5H');
    fakes.decodeBlob.mockResolvedValue(fakeImage(RED_SEAL));
    const { view, button, library } = await openLibrary();
    const opener = button(t.stampLibrary.extract);
    act(() => opener.click());
    const extract = helpers(view.querySelector<HTMLElement>('.mg-extract-dialog')!);
    await chooseFile(extract.view, pngFile('新章.png'));
    await until(() => expect(extract.stage()).not.toBeNull());
    layOut(extract.stage()!);
    drawBox(extract.stage()!, [4, 3], [396, 297]);
    await until(() => expect(extract.saveButton().disabled).toBe(false));
    await act(async () => {
      extract.saveButton().click();
    });
    await until(() => expect(view.querySelector('.mg-extract-dialog')).toBeNull());
    expect(library.import).toHaveBeenCalledWith('seal', '新章.png', 'UE5H');
    // 库里多了一条并选中；原来的还在
    const items = [...view.querySelectorAll<HTMLButtonElement>('.mg-stamp-library-item')];
    expect(items.map((item) => item.title).sort()).toEqual(['新章', '旧章']);
    expect(
      items
        .filter((item) => item.getAttribute('aria-pressed') === 'true')
        .map((item) => item.title),
    ).toEqual(['新章']);
    expect(view.querySelector('.mg-stamp-library')).not.toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('“签名”页上打开：提取签名，存成签名', async () => {
    fakes.encodePng.mockResolvedValue('UE5H');
    fakes.decodeBlob.mockResolvedValue(fakeImage(SIGNATURE));
    const { view, button, library } = await openLibrary([]);
    act(() => button(t.components.items.signature).click());
    act(() => button(t.stampLibrary.extract).click());
    const extract = helpers(view.querySelector<HTMLElement>('.mg-extract-dialog')!);
    expect(extract.dialog.getAttribute('aria-label')).toBe(t.stampExtract.titleSignature);
    expect(extract.choice(t.stampExtract.colorBlack).checked).toBe(true);
    await chooseFile(extract.view, pngFile('签名.png'));
    await until(() => expect(extract.stage()).not.toBeNull());
    layOut(extract.stage()!);
    drawBox(extract.stage()!, [4, 3], [396, 297]);
    await until(() => expect(extract.saveButton().disabled).toBe(false));
    await act(async () => {
      extract.saveButton().click();
    });
    await until(() => expect(view.querySelector('.mg-extract-dialog')).toBeNull());
    expect(library.import).toHaveBeenCalledWith('signature', '签名.png', 'UE5H');
  });

  it('提取对话框里按 Esc 只关它，印章库留着（不会也触发印章库的关闭）', async () => {
    const { view, button, closeLibrary } = await openLibrary();
    act(() => button(t.stampLibrary.extract).click());
    const extract = view.querySelector<HTMLDialogElement>('.mg-extract-dialog')!;
    act(() => {
      extract.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(view.querySelector('.mg-extract-dialog')).toBeNull();
    expect(view.querySelector('.mg-stamp-library')).not.toBeNull();
    expect(closeLibrary).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button(t.stampLibrary.extract));
    // 印章库自己的 Esc 照旧关它
    act(() => {
      view
        .querySelector('.mg-stamp-library')!
        .dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(closeLibrary).toHaveBeenCalledTimes(1);
  });
});
