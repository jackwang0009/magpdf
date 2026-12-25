// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PickedColorInfo } from '../../document/colors';
import { COMPONENT_DEFAULTS } from '../../document/components';
import type { DocumentEditor } from '../../document/documentEditor';
import type { PageObject, PageSnapshot } from '../../document/types';
import { mmToPt } from '../../geometry';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { cssPxPerPt } from '../../view/viewState';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { DEFAULT_SETTINGS } from '../../settings';
import { CURSOR_COLOR_DELAY_MS, InfoPanel, lengthText } from './InfoPanel';
import { paperName } from './paperName';
import type { PanelVisibility } from './usePanelVisible';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'info-doc';
let root: Root | null = null;
let container: HTMLDivElement | null = null;

const objects: PageObject[] = [
  { id: 'p0-1', type: 'text', name: '文字', bbox: { x: 72, y: 36, width: 144, height: 18 } },
  {
    id: 'p0-2',
    type: 'path',
    name: '路径',
    bbox: { x: 10, y: 100, width: 50, height: 60 },
    groups: [{ id: 'aaaaaaaa', name: '表头' }, { id: 'bbbbbbbb' }],
  },
  {
    id: 'p0-3',
    type: 'image',
    name: 'logo.png',
    bbox: { x: 200, y: 200, width: 72, height: 36 },
    image: { kind: 'image', name: 'logo.png', pixelWidth: 800, pixelHeight: 400, dpi: 299.6 },
  },
  { id: 'p0-4', type: 'image', name: '图像', bbox: { x: 0, y: 0, width: 10, height: 10 } },
  {
    id: 'p0-5',
    type: 'component',
    name: '文本',
    bbox: { x: 0, y: 300, width: 100, height: 20 },
    component: { kind: 'text', values: { ...COMPONENT_DEFAULTS.text, size: 14 } },
  },
  {
    id: 'p0-6',
    type: 'image',
    name: '底图',
    bbox: { x: 0, y: 0, width: 300, height: 400 },
    backdrop: true,
  },
];

beforeEach(() => {
  editorStore.getState().openDocument({
    id: ID,
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      // 从底到顶：底图在最下面
      { index: 0, width: 300, height: 400, objects: [objects[5]!, ...objects.slice(0, 5)] },
      {
        index: 1,
        width: 300,
        height: 400,
        objects: [{ id: 'p1-9', type: 'path', name: '别的页', bbox: objects[0]!.bbox }],
      },
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    editorStore.getState().closeDocument(ID);
    editorStore.getState().setPointer(null);
  });
});

function fakeEditor() {
  const pickColor = vi.fn((): Promise<PickedColorInfo> =>
    Promise.resolve({ color: { hex: '#ff0000' }, source: 'fill' }),
  );
  const readText = vi.fn(() =>
    Promise.resolve({ content: 'BL NO.', font: 'SimSun', size: 10.5, editable: true }),
  );
  const documentFonts = vi.fn(() =>
    Promise.resolve([
      {
        page: 0,
        fonts: [
          { name: 'Arial', state: 'standard' as const, uses: 1 },
          { name: 'SimSun', state: 'subset' as const, uses: 2 },
        ],
      },
    ]),
  );
  const objectColors = vi.fn((ids: readonly string[]) =>
    Promise.resolve(
      ids.map((id) => ({
        id,
        fill: {
          hex: '#000000',
          original: { color: { space: 'cmyk' as const, components: [0, 0, 0, 1] } },
        },
        stroke: null,
      })),
    ),
  );
  const editor = { pickColor, readText, documentFonts, objectColors } as unknown as DocumentEditor;
  return { editor, pickColor, readText, documentFonts, objectColors };
}

async function render(editor?: DocumentEditor, api?: PanelVisibility) {
  const host = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
  } as unknown as EditorHost;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <InfoPanel {...(api ? { api } : {})} />
      </EditorHostContext.Provider>,
    ),
  );
}

/** 某一组（光标、选中的对象）里“名字 → 值”。 */
function rows(title: string): Record<string, string> {
  const section = container!.querySelector(`section[aria-label="${title}"]`)!;
  const names = [...section.querySelectorAll('dt')].map((node) => node.textContent!);
  const values = [...section.querySelectorAll('dd')].map((node) => node.textContent!);
  return Object.fromEntries(names.map((name, i) => [name, values[i]!]));
}

const cursor = () => rows(t.info.cursor);
const object = () => rows(t.info.object);

async function select(...ids: string[]) {
  await act(async () => editorStore.getState().setSelection(ID, ids));
}

async function point(x: number, y: number, page = 0) {
  await act(async () => editorStore.getState().setPointer({ page, x, y }));
}

async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('信息面板：光标', () => {
  it('坐标按 mm 和 pt 写；指针不在画布上时是“—”', async () => {
    await render();
    expect(cursor()[t.info.page]).toBe('—');
    expect(cursor()['X']).toBe('—');
    await point(72, 36);
    expect(cursor()[t.info.page]).toBe(format(t.pages.row, { n: 1 }));
    expect(cursor()['X']).toBe('25.40 mm · 72.00 pt');
    expect(cursor()['Y']).toBe(lengthText(36));
  });

  it('指针停住 200 ms 才取颜色；动了重新等；页面外面不取', async () => {
    vi.useFakeTimers();
    const { editor, pickColor } = fakeEditor();
    await render(editor);
    await point(10, 20);
    await wait(CURSOR_COLOR_DELAY_MS - 1);
    expect(pickColor).not.toHaveBeenCalled();
    await point(11, 20);
    await wait(CURSOR_COLOR_DELAY_MS - 1);
    expect(pickColor).not.toHaveBeenCalled();
    await wait(1);
    const scale = cssPxPerPt(1) * window.devicePixelRatio;
    expect(pickColor.mock.calls).toEqual([[0, { x: 11, y: 20 }, scale]]);
    expect(cursor()[t.info.color]).toBe(
      `${format(t.info.rgb, { values: '255/0/0', hex: '#FF0000' })}（${t.info.sources.fill}）`,
    );
    // 挪开以后不留着旧颜色
    await point(12, 20);
    expect(cursor()[t.info.color]).toBe('—');
    await point(-5, 20);
    await wait(CURSOR_COLOR_DELAY_MS * 2);
    expect(pickColor).toHaveBeenCalledTimes(1);
  });

  it('取不到颜色时说读不出来', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { editor, pickColor } = fakeEditor();
    pickColor.mockRejectedValueOnce(new Error('引擎正在重启'));
    await render(editor);
    await point(10, 20);
    await wait(CURSOR_COLOR_DELAY_MS);
    expect(cursor()[t.info.color]).toBe(t.info.unreadable);
  });

  it('面板看不见时什么也不查', async () => {
    vi.useFakeTimers();
    const { editor, pickColor, readText, objectColors } = fakeEditor();
    await render(editor, {
      isVisible: false,
      onDidVisibilityChange: () => ({ dispose: () => undefined }),
    });
    await point(10, 20);
    await select('p0-1');
    await wait(CURSOR_COLOR_DELAY_MS * 2);
    expect(container!.querySelector('section')).toBeNull();
    expect(pickColor).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
    expect(objectColors).not.toHaveBeenCalled();
  });
});

describe('信息面板：长度单位', () => {
  afterEach(() => editorStore.getState().setSettings(DEFAULT_SETTINGS));

  it('第一个数按偏好设置的单位；单位是 pt 时只写一个', async () => {
    editorStore.getState().setSettings({ ...DEFAULT_SETTINGS, unit: 'px' });
    await render();
    await point(72, 36);
    expect(cursor()['X']).toBe('96.0 px · 72.00 pt');
    await act(async () => editorStore.getState().setSettings({ ...DEFAULT_SETTINGS, unit: 'pt' }));
    expect(cursor()['X']).toBe('72.0 pt');
    expect(rows(t.info.pageSection)[t.info.pageSize]).toMatch(/^[\d.]+ × [\d.]+ pt/);
  });
});

describe('信息面板：选中的对象', () => {
  it('没选中时说一句', async () => {
    await render();
    expect(container!.textContent).toContain(t.info.noSelection);
  });

  it('原有的文字：种类、编号、外框、字体、字号、嵌入、填充描边', async () => {
    const { editor, documentFonts, objectColors } = fakeEditor();
    await render(editor);
    await select('p0-1');
    expect(object()).toMatchObject({
      [t.info.kind]: t.objectTypes.text,
      [t.info.id]: '1',
      X: lengthText(72),
      Y: lengthText(36),
      [t.info.width]: lengthText(144),
      [t.info.height]: lengthText(18),
      [t.info.font]: 'SimSun',
      [t.info.size]: '10.5 pt',
      [t.info.embedded]: t.fonts.state.subset,
      [t.properties.fill]: 'CMYK 0/0/0/100',
      [t.properties.stroke]: t.info.noPaint,
    });
    expect(documentFonts).toHaveBeenCalledWith([0]);
    expect(objectColors).toHaveBeenCalledWith(['p0-1']);
    // 第 1 页 6 个对象，底图在最下面，文字是它上面那个：从下往上数第 2 个
    expect(object()[t.info.stacking]).toBe(format(t.info.stackingPosition, { n: 2, count: 6 }));
    // 没设不打印的没有“打印”这一行
    expect(object()[t.info.printing]).toBeUndefined();
  });

  it('路径：填充描边和编组，没有字体', async () => {
    const { editor, readText } = fakeEditor();
    await render(editor);
    await select('p0-2');
    expect(object()[t.info.group]).toBe(`表头 › ${t.layers.group}`);
    expect(object()[t.properties.fill]).toBe('CMYK 0/0/0/100');
    expect(object()[t.info.font]).toBeUndefined();
    expect(readText).not.toHaveBeenCalled();
    // 不在 PDF 图层里的没有“图层”这一行
    expect(object()[t.info.pdfLayer]).toBeUndefined();
  });

  it('在 PDF 图层里的写图层名', async () => {
    await render();
    act(() => {
      const snapshot = editorStore.getState().documents[ID]!.snapshot;
      editorStore.getState().updateSnapshot(ID, {
        ...snapshot,
        pages: [
          {
            ...snapshot.pages[0]!,
            objects: snapshot.pages[0]!.objects.map((object) =>
              object.id === 'p0-2' ? { ...object, layer: '标注' } : object,
            ),
          },
          snapshot.pages[1]!,
        ],
      });
    });
    await select('p0-2');
    expect(object()[t.info.pdfLayer]).toBe('标注');
  });

  it('置入的图片有像素和分辨率，文件里原有的图片没有；图片不问颜色', async () => {
    const { editor, objectColors } = fakeEditor();
    await render(editor);
    await select('p0-3');
    expect(object()[t.info.pixels]).toBe('800 × 400');
    expect(object()[t.info.resolution]).toBe('300 dpi');
    await select('p0-4');
    expect(object()[t.info.pixels]).toBeUndefined();
    expect(object()[t.info.resolution]).toBeUndefined();
    expect(objectColors).not.toHaveBeenCalled();
  });

  it('文本组件按参数写字体、字号；底图在最下面、不打印', async () => {
    const { editor, readText } = fakeEditor();
    await render(editor);
    await select('p0-5');
    expect(object()[t.info.kind]).toBe(`${t.objectTypes.component} · ${t.components.items.text}`);
    expect(object()[t.info.font]).toBe(t.info.autoFont);
    expect(object()[t.info.size]).toBe('14 pt');
    expect(readText).not.toHaveBeenCalled();
    await select('p0-6');
    expect(object()[t.info.stacking]).toBe(t.info.stackingBackdrop);
  });

  it('选了几个：个数和总外框；分在几页上时不给外框', async () => {
    await render();
    await select('p0-1', 'p0-2');
    expect(object()).toEqual({
      [t.info.count]: format(t.properties.multiSelection, { n: 2 }),
      X: lengthText(10),
      Y: lengthText(36),
      [t.info.width]: lengthText(206),
      [t.info.height]: lengthText(124),
    });
    await select('p0-1', 'p1-9');
    expect(object()).toEqual({ [t.info.count]: format(t.properties.multiSelection, { n: 2 }) });
    expect(container!.textContent).toContain(t.info.acrossPages);
  });

  it('设为不打印的对象写“打印：不打印”；选了几个时全是才写', async () => {
    await render();
    await act(async () => editorStore.getState().setNoPrint(ID, ['p0-1', 'p0-2'], true));
    await select('p0-1');
    expect(object()[t.info.printing]).toBe(t.info.notPrinted);
    await select('p0-1', 'p0-2');
    expect(object()[t.info.printing]).toBe(t.info.notPrinted);
    await select('p0-1', 'p0-3');
    expect(object()[t.info.printing]).toBeUndefined();
  });
});

describe('信息面板：页面', () => {
  const page = () => rows(t.info.pageSection);
  const section = () =>
    container!.querySelector<HTMLElement>(`section[aria-label="${t.info.pageSection}"]`)!;
  const note = () => section().querySelector('.mg-info-note')?.textContent;

  /** 换掉第一页快照里的几项 */
  async function patchPage(patch: Partial<PageSnapshot>) {
    await act(async () => {
      const { snapshot } = editorStore.getState().documents[ID]!;
      editorStore.getState().updateSnapshot(ID, {
        ...snapshot,
        pages: snapshot.pages.map((p, i) => (i === 0 ? { ...p, ...patch } : p)),
      });
    });
  }

  it('当前页：第几页、尺寸、对象个数、能不能改；拿不到的行不写', async () => {
    await render();
    expect(page()).toEqual({
      [t.info.pageNumber]: '第 1 页，共 2 页',
      [t.info.pageSize]: '105.83 × 141.11 mm · 300.00 × 400.00 pt',
      [t.info.objects]: '6 个',
      [t.info.editable]: '可以修改',
    });
    expect(note()).toBeUndefined();
    await act(async () => editorStore.getState().setCurrentPage(ID, 1));
    expect(page()[t.info.pageNumber]).toBe('第 2 页，共 2 页');
    expect(page()[t.info.objects]).toBe('1 个');
  });

  it('旋转、可见区域、常用纸张的名字；对象没取到、还没校验时照实写', async () => {
    await render();
    // 引擎打开的页有页面编号，没记下结论时不能说可以修改
    await patchPage({
      key: 7,
      width: 841.89,
      height: 595.28,
      rotate: 90,
      cropBox: [0, 0, 595.28, 841.89],
      unlisted: true,
    });
    expect(page()).toMatchObject({
      [t.info.pageSize]: '297.00 × 210.00 mm · 841.89 × 595.28 pt（A4 横向）',
      [t.info.rotation]: '90°',
      [t.info.cropBox]: '[0.00, 0.00, 210.00, 297.00] mm',
      [t.info.objects]: t.info.objectsListing,
      [t.info.editable]: t.info.editableStates.unchecked,
    });
    await act(async () => editorStore.getState().notePagesChecked(ID, [7]));
    expect(page()[t.info.editable]).toBe(t.info.editableStates.full);
  });

  it('只能往上添加、只能查看带原因；作者不许修改的只能查看', async () => {
    await render();
    await patchPage({ overlayOnly: { reason: '混合模式' } });
    expect(page()[t.info.editable]).toBe('只能往上添加');
    expect(note()).toBe(format(t.overlayOnly.onePage, { pages: 1 }));
    await act(async () =>
      editorStore.getState().setProtection(ID, {
        permissions: { modify: false, assemble: false, copy: true, print: 'full' },
      }),
    );
    expect(page()[t.info.editable]).toBe('只能查看');
    expect(note()).toBe(t.permission.modify);
    await patchPage({ overlayOnly: { reason: '这一页里有坏的内容', readOnly: true } });
    expect(page()[t.info.editable]).toBe('只能查看');
    expect(note()).toBe('这一页里有坏的内容');
  });

  it('扫描页问过的才写；写上了识别文字层算有文字层', async () => {
    await render();
    expect(page()[t.info.scanKind]).toBeUndefined();
    await patchPage({ scan: 'scan' });
    expect(page()[t.info.scanKind]).toBe('扫描页');
    await patchPage({ objects: [{ ...objects[0]!, ocrText: true }] });
    expect(page()[t.info.scanKind]).toBe('有文字层的扫描页');
    await patchPage({ scan: 'scanWithText', objects: [] });
    expect(page()[t.info.scanKind]).toBe('有文字层的扫描页');
  });

  it('“页面属性”的请求让面板滚到这一节', async () => {
    await render();
    const body = section().closest<HTMLElement>('.mg-panel-body')!;
    Object.defineProperty(body, 'scrollTop', { value: 0, writable: true });
    vi.spyOn(section(), 'getBoundingClientRect').mockReturnValue({ top: 300 } as DOMRect);
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect);
    await act(async () => editorStore.getState().requestPageInfo());
    expect(body.scrollTop).toBe(200);
  });

  it('常用纸张两个方向都认，差 1 mm 以内算', () => {
    const name = (w: number, h: number) => paperName(mmToPt(w), mmToPt(h));
    expect(name(210, 297)).toBe('A4');
    expect(name(210.9, 296.1)).toBe('A4');
    expect(name(212, 297)).toBeNull();
    expect(name(297, 210)).toBe('A4 横向');
    expect(name(297, 420)).toBe('A3');
    expect(name(148, 210)).toBe('A5');
    expect(name(215.9, 279.4)).toBe('Letter');
    expect(name(215.9, 355.6)).toBe('Legal');
    expect(name(100, 150)).toBe('100×150 mm');
    expect(name(60, 40)).toBe('60×40 mm');
    expect(name(40, 60)).toBe('60×40 mm 纵向');
  });
});
