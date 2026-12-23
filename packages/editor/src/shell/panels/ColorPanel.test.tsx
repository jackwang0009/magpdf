// @vitest-environment jsdom
// 颜色面板接着假引擎走一遍：色块、数值、文档颜色、“无”、按页收集。
import { METHOD } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SHAPE_SETTINGS } from '../../document/shapes';
import { EngineSession } from '../../engine/engineSession';
import { FakeEngine } from '../../engine/fakeEngine';
import type { FakeNamedSpace, FakePage } from '../../engine/fakeEngine';
import { t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import { ColorPanel } from './ColorPanel';
import { colorBatches } from './useDocumentColors';
import type { PanelVisibility } from './usePanelVisible';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'engine-1';
const OTHER = 'engine-2';
const ORANGE: FakeNamedSpace = {
  kind: 'separation',
  colorants: ['Orange'],
  components: 1,
  rgb: [255, 128, 0],
};
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let session: EngineSession | null = null;

beforeEach(() => {
  editorStore.setState({
    shapeSettings: DEFAULT_SHAPE_SETTINGS,
    paintRole: 'fill',
    lastPicked: null,
    statusMessage: null,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  session?.dispose();
  editorStore.getState().closeDocument(ID);
  editorStore.getState().closeDocument(OTHER);
  root = null;
  container = null;
  session = null;
});

const page = (pageId: number, objects: FakePage['objects']): FakePage => ({
  pageId,
  width: 300,
  height: 440,
  rotate: 0,
  cropBox: [0, 0, 300, 440],
  objects,
});

/**
 * 第 1 页：专色填充黑描边的路径、CMYK 填充的路径、红字、图片；第 2 页：灰色路径、和第 1 页一样的专色路径。
 */
const fixture = (): FakePage[] => [
  page(20, [
    {
      id: 1,
      kind: 'path',
      bbox: [10, 10, 100, 100],
      fill: [1],
      fillSpace: { space: 'named', id: 1 },
      stroke: [0, 0, 0],
      lineWidth: 2,
    },
    {
      id: 2,
      kind: 'path',
      bbox: [120, 10, 200, 100],
      fill: [1, 0, 0, 0],
      fillSpace: { space: 'cmyk' },
    },
    { id: 3, kind: 'text', bbox: [10, 200, 100, 220], fill: [1, 0, 0] },
    { id: 4, kind: 'image', bbox: [10, 300, 100, 400] },
  ]),
  page(21, [
    { id: 5, kind: 'path', bbox: [10, 10, 100, 100], fill: [0.4], fillSpace: { space: 'gray' } },
    {
      id: 6,
      kind: 'path',
      bbox: [120, 10, 200, 100],
      fill: [1],
      fillSpace: { space: 'named', id: 1 },
    },
  ]),
];

async function flush() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function wait(ms: number) {
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  await flush();
}

async function setup(
  options: {
    pages?: FakePage[];
    /** 再打开一份（编号 `engine-2`） */
    second?: FakePage[];
    api?: PanelVisibility;
    currentPage?: number;
  } = {},
) {
  const engine = new FakeEngine();
  const info = engine.open('色样.pdf', options.pages ?? fixture());
  engine.defineSpace(info.docId, ORANGE);
  const infos = options.second ? [info, engine.open('另一份.pdf', options.second)] : [info];
  session = new EngineSession({
    transport: engine.transport,
    store: editorStore,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve(infos),
  });
  await act(() => session!.attach());
  await flush();
  act(() => editorStore.getState().activateDocument(ID));
  if (options.currentPage !== undefined) {
    act(() => editorStore.getState().setCurrentPage(ID, options.currentPage!));
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <EditorHostContext.Provider value={session}>
        <ColorPanel {...(options.api ? { api: options.api } : {})} />
      </EditorHostContext.Provider>,
    );
  });
  await flush();
  const sent = (method: string) => engine.transport.sent(method) as Record<string, unknown>[];
  return { engine, sent };
}

async function select(...ids: string[]) {
  act(() => editorStore.getState().setSelection(ID, ids));
  await flush();
}

const find = <T extends Element>(selector: string) => container!.querySelector<T>(selector);
const label = (selector: string) => find(selector)?.getAttribute('aria-label') ?? null;
const fillChip = () => label('.mg-colors-chip-fill');
const strokeChip = () => label('.mg-colors-chip-stroke');
const button = (name: string) => find<HTMLButtonElement>(`button[aria-label="${name}"]`);
const slider = (channel: string) =>
  find<HTMLInputElement>(`input[type="range"][aria-label="${channel}"]`)!;
const box = (channel: string) =>
  find<HTMLInputElement>(`input:not([type="range"])[aria-label="${channel}"]`)!;
const paintColor = (side: 'fill' | 'stroke') => {
  const paint = find<HTMLElement>(`.mg-colors-chip-${side} .mg-colors-paint`)!;
  return side === 'fill' ? paint.style.background : paint.style.borderColor;
};

async function click(element: HTMLElement) {
  act(() => element.click());
  await flush();
}

/** 在输入框里写字（React 认原生的 input 事件） */
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function enter(input: HTMLInputElement, value: string) {
  type(input, value);
  act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await flush();
}

/** 松手：浏览器在拖完以后发一个 change */
async function release(input: HTMLInputElement) {
  act(() => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}

async function choose(value: string) {
  const list = find<HTMLSelectElement>('select')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(list, value);
    list.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}

describe('颜色面板：没有选中对象', () => {
  it('显示形状工具现在的颜色，写色值改的是形状工具，不改文档', async () => {
    const { sent } = await setup();
    expect(find('.mg-colors-target')!.textContent).toBe(t.colors.targetShapeTool);
    expect(fillChip()).toBe('填充：无');
    expect(strokeChip()).toBe('描边：#000000');
    expect(button(t.shapes.noFill)!.getAttribute('aria-pressed')).toBe('true');
    expect(box('R').value).toBe('');

    await enter(find<HTMLInputElement>('input[aria-label="色值"]')!, '#ff0000');
    expect(editorStore.getState().shapeSettings).toMatchObject({
      fillColor: '#ff0000',
      fillNone: false,
    });
    expect(fillChip()).toBe('填充：#FF0000');
    expect(sent(METHOD.EDIT_SET_STYLE)).toHaveLength(0);
  });

  it('直线只能改描边：填充色块按不了', async () => {
    act(() => editorStore.getState().setShapeSettings({ shape: 'line' }));
    await setup();
    expect(find<HTMLButtonElement>('.mg-colors-chip-fill')!.disabled).toBe(true);
    expect(find('.mg-colors-chip-stroke')!.getAttribute('aria-pressed')).toBe('true');
    expect(button(t.shapes.noStroke)!.disabled).toBe(true);
  });
});

describe('颜色面板：别的文档的专色', () => {
  it('形状工具记着别的文档的专色时，在这份文档里只当看到的颜色', async () => {
    await setup();
    act(() =>
      editorStore.getState().setShapeSettings({
        fillColor: '#ff8000',
        fillNone: false,
        fillOriginal: {
          color: { space: 'named', components: [1], id: 1 },
          named: { kind: 'separation', colorants: ['PANTONE 021 C'] },
          documentId: 'engine-9',
        },
      }),
    );
    await flush();
    expect(fillChip()).toBe('填充：#FF8000');
    expect(find<HTMLSelectElement>('select')!.value).toBe('rgb');
  });
});

describe('颜色面板：选中对象', () => {
  it('专色对象写出名字和浓度，模式里多一项它自己的；改浓度是一步撤销', async () => {
    const { sent } = await setup();
    await select('p0-1');
    expect(find('.mg-colors-target')!.textContent).toBe('选中的 1 个对象');
    expect(fillChip()).toBe('填充：专色 Orange（100%）');
    expect(strokeChip()).toBe('描边：#000000');
    const list = find<HTMLSelectElement>('select')!;
    expect(list.value).toBe('named');
    expect([...list.options].map((o) => o.textContent)).toEqual(['RGB', 'CMYK', '灰度', 'Orange']);
    expect(box('Orange').value).toBe('100');

    await enter(box('Orange'), '50');
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { docId: 1, ids: [1], fill: { space: 'named', components: [0.5], id: 1 } },
    ]);
    expect(fillChip()).toBe('填充：专色 Orange（50%）');

    act(() => session!.documentEditor(ID)!.undo());
    await flush();
    expect(fillChip()).toBe('填充：专色 Orange（100%）');
  });

  it('换模式只换数值的写法，不改对象；改了数值才改', async () => {
    const { sent } = await setup();
    await select('p0-1');
    await choose('cmyk');
    expect(['C', 'M', 'Y', 'K'].map((c) => box(c).value)).toEqual(['0', '49.8', '100', '0']);
    expect(sent(METHOD.EDIT_SET_STYLE)).toHaveLength(0);

    await enter(box('K'), '100');
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { ids: [1], fill: { space: 'cmyk', components: [0, expect.closeTo(0.498, 3), 1, 1] } },
    ]);
  });

  it('拖滑块中途不下命令、色块跟着变，松手下一次', async () => {
    const { sent } = await setup();
    await select('p0-2');
    expect(find<HTMLSelectElement>('select')!.value).toBe('cmyk');
    type(slider('M'), '20');
    type(slider('M'), '60');
    // 引擎还没答：按公式估
    expect(paintColor('fill')).toBe('rgb(0, 102, 255)');
    expect(sent(METHOD.EDIT_SET_STYLE)).toHaveLength(0);
    // 攒一会儿问引擎看到的样子
    await wait(200);
    expect(paintColor('fill')).toBe('rgb(0, 92, 230)');
    expect(sent(METHOD.COLOR_SHOW).at(-1)).toMatchObject({
      color: { space: 'cmyk', components: [1, 0.6, 0, 0] },
    });

    await release(slider('M'));
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { docId: 1, ids: [2], fill: { space: 'cmyk', components: [1, 0.6, 0, 0] } },
    ]);
  });

  it('文字只有填充色；给它 CMYK 时说明存成 RGB', async () => {
    const { sent } = await setup();
    await select('p0-3');
    expect(strokeChip()).toBeNull();
    expect(container!.textContent).toContain(t.colors.textOnly);
    await click(button('CMYK 100/0/0/0，用了 1 处')!);
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { ids: [3], fill: { space: 'cmyk', components: [1, 0, 0, 0] } },
    ]);
    expect(editorStore.getState().statusMessage?.text).toBe(t.colors.textSavedRgb);
    expect(fillChip()).toBe('填充：#00E6E6');
  });

  it('锁定的对象改不了颜色：说原因，没有数值框', async () => {
    const [first, ...rest] = fixture();
    const objects = first!.objects.map((o) => (o.id === 1 ? { ...o, locked: true } : o));
    await setup({ pages: [{ ...first!, objects }, ...rest] });
    await select('p0-1');
    expect(find('.mg-colors-blocked')!.textContent).toBe(t.colors.refused.locked);
    expect(find('select')).toBeNull();
  });

  it('只在这次打开锁着的对象也改不了颜色', async () => {
    await setup();
    act(() => editorStore.getState().setLocked(ID, ['p0-1'], true));
    await select('p0-1', 'p0-2');
    expect(find('.mg-colors-blocked')!.textContent).toBe(t.colors.refused.locked);
    await select('p0-2');
    expect(find('.mg-colors-blocked')).toBeNull();
  });

  it('图片改不了颜色：说原因，没有数值框', async () => {
    await setup();
    await select('p0-4');
    expect(find('.mg-colors-blocked')!.textContent).toBe(t.colors.refused.image);
    expect(find('select')).toBeNull();
  });

  it('几个对象颜色不一样：色块空着、有提示，数值框空着', async () => {
    await setup();
    await select('p0-1', 'p0-2');
    expect(find('.mg-colors-target')!.textContent).toBe('选中的 2 个对象');
    expect(fillChip()).toBe('填充：几种颜色');
    expect(container!.textContent).toContain(t.colors.mixedHint);
    expect(find<HTMLInputElement>('input[aria-label="色值"]')!.value).toBe('');
  });

  it('同一个色彩空间的几种颜色沿用它的改法，改一个数时空着的按 0', async () => {
    const cmyk = (id: number, fill: number[]) => ({
      id,
      kind: 'path' as const,
      bbox: [10 * id, 10, 10 * id + 8, 100] as [number, number, number, number],
      fill,
      fillSpace: { space: 'cmyk' as const },
    });
    const { sent } = await setup({
      pages: [page(20, [cmyk(1, [1, 0, 0, 0]), cmyk(2, [0, 1, 0, 0])])],
    });
    await select('p0-1', 'p0-2');
    expect(find<HTMLSelectElement>('select')!.value).toBe('cmyk');
    expect(box('K').value).toBe('');
    await enter(box('K'), '100');
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { ids: [1, 2], fill: { space: 'cmyk', components: [0, 0, 0, 1] } },
    ]);
  });

  it('“文本”组件只存 RGB：按 CMYK 改时存引擎画出来的颜色', async () => {
    const { sent } = await setup({
      pages: [
        page(20, [
          {
            id: 1,
            kind: 'text',
            bbox: [10, 100, 100, 120],
            comp: { type: 'text', params: { content: '组件', size: 12 } },
          },
        ]),
      ],
    });
    await select('p0-1');
    expect(strokeChip()).toBeNull();
    await choose('cmyk');
    await enter(box('K'), '50');
    // 公式估的是 #808080，引擎画出来是 #737373
    expect(sent(METHOD.COMP_UPDATE)).toMatchObject([{ compId: 1, params: { color: '#737373' } }]);
    expect(editorStore.getState().statusMessage?.text).toBe(t.colors.textSavedRgb);
  });

  it('色块、色格上的 Tab、空格是按钮自己的，外壳收不到', async () => {
    await setup();
    const heard: string[] = [];
    const listen = (event: KeyboardEvent) => heard.push(event.key);
    window.addEventListener('keydown', listen);
    try {
      for (const element of [find('.mg-colors-chip-fill')!, find('.mg-colors-cell')!]) {
        for (const key of ['Tab', ' ', 'Enter']) {
          element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        }
      }
    } finally {
      window.removeEventListener('keydown', listen);
    }
    // 回车照常往外传（浏览器里按回车就是点这个按钮）
    expect(heard).toEqual(['Enter', 'Enter']);
  });

  it('换了文档，编号一样的对象也重新读颜色', async () => {
    const one = (fill: number[]) => [
      page(20, [
        { id: 1, kind: 'path', bbox: [10, 10, 100, 100], fill, fillSpace: { space: 'cmyk' } },
      ]),
    ];
    await setup({ pages: one([1, 0, 0, 0]), second: one([0, 1, 0, 0]) });
    act(() => editorStore.getState().setSelection(OTHER, ['p0-1']));
    await select('p0-1');
    expect(fillChip()).toBe('填充：CMYK 100/0/0/0');
    act(() => editorStore.getState().activateDocument(OTHER));
    await flush();
    expect(fillChip()).toBe('填充：CMYK 0/100/0/0');
  });

  it('“无”去掉填充；没有描边的对象不能去掉填充', async () => {
    const { sent } = await setup();
    await select('p0-1');
    await click(button(t.shapes.noFill)!);
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([{ docId: 1, ids: [1], noFill: true }]);
    expect(fillChip()).toBe('填充：无');
    expect(button(t.shapes.noFill)!.getAttribute('aria-pressed')).toBe('true');

    await select('p0-2');
    expect(button(t.shapes.noFill)!.disabled).toBe(true);
  });
});

describe('颜色面板：文档里的颜色', () => {
  it('专色排在前面写名字和浓度，别的排成色格，用得多的在前', async () => {
    await setup();
    expect([...container!.querySelectorAll('.mg-colors-spot')].map((b) => b.textContent)).toEqual([
      'Orange100%',
    ]);
    expect(
      [...container!.querySelectorAll('.mg-colors-cell')].map((b) => b.getAttribute('aria-label')),
    ).toEqual([
      '#000000，用了 1 处',
      'CMYK 100/0/0/0，用了 1 处',
      '#FF0000，用了 1 处',
      '灰度 60%，用了 1 处',
    ]);
    expect(button('专色 Orange（100%），用了 2 处')).not.toBeNull();
  });

  it('点一个颜色用到现在改的那一样', async () => {
    const { sent } = await setup();
    await select('p0-2');
    await click(find<HTMLButtonElement>('.mg-colors-chip-stroke')!);
    expect(editorStore.getState().paintRole).toBe('stroke');
    await click(find<HTMLButtonElement>('.mg-colors-spot')!);
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { docId: 1, ids: [2], stroke: { space: 'named', components: [1], id: 1 } },
    ]);
    expect(strokeChip()).toBe('描边：专色 Orange（100%）');
  });

  it('改过以后等一会儿只重新问变了的页，旧的先留着', async () => {
    const { sent } = await setup();
    await select('p0-2');
    expect(sent(METHOD.COLOR_DOCUMENT)).toEqual([{ docId: 1, pageIds: [20, 21] }]);
    await click(button('#FF0000，用了 1 处')!);
    expect(button('CMYK 100/0/0/0，用了 1 处')).not.toBeNull();
    await wait(700);
    expect(sent(METHOD.COLOR_DOCUMENT).at(-1)).toEqual({ docId: 1, pageIds: [20] });
    expect(button('CMYK 100/0/0/0，用了 1 处')).toBeNull();
    expect(button('#FF0000，用了 2 处')).not.toBeNull();
    expect(button('灰度 60%，用了 1 处')).not.toBeNull();
  });

  it('面板看不见时不收集，看得见了再收集', async () => {
    let listener: ((event: { isVisible: boolean }) => void) | null = null;
    const api: PanelVisibility = {
      isVisible: false,
      onDidVisibilityChange: (next) => {
        listener = next;
        return { dispose: () => (listener = null) };
      },
    };
    const { sent } = await setup({ api });
    expect(sent(METHOD.COLOR_DOCUMENT)).toHaveLength(0);
    act(() => listener!({ isVisible: true }));
    await flush();
    expect(sent(METHOD.COLOR_DOCUMENT)).toHaveLength(1);
  });

  it('页数多时先收集前 50 页和当前页，点“收集其余页”再收集别的', async () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      page(100 + i, [{ id: i + 1, kind: 'path', bbox: [10, 10, 100, 100], fill: [1, 0, 0] }]),
    );
    const { sent } = await setup({ pages: many, currentPage: 55 });
    const asked = () =>
      sent(METHOD.COLOR_DOCUMENT).flatMap((call) =>
        (call['pageIds'] as number[]).map((pageId) => pageId - 100),
      );
    const first = [...Array.from({ length: 50 }, (_, i) => i), 55];
    expect([...asked()].sort((a, b) => a - b)).toEqual(first);
    expect(container!.textContent).toContain('页数多，先收集了前 50 页和当前页。');
    expect(button('#FF0000，用了 51 处')).not.toBeNull();

    const before = asked().length;
    await click(
      [...container!.querySelectorAll('button')].find((b) => b.textContent === t.colors.scanRest)!,
    );
    expect(
      asked()
        .slice(before)
        .sort((a, b) => a - b),
    ).toEqual([50, 51, 52, 53, 54, 56, 57, 58, 59]);
    expect(button('#FF0000，用了 60 处')).not.toBeNull();
  });
});

describe('收集文档颜色要问哪几批页', () => {
  it('页数不多时整份问，从当前页那一批开始', () => {
    expect(colorBatches(25, 22, false)).toEqual([
      [20, 21, 22, 23, 24],
      Array.from({ length: 20 }, (_, i) => i),
    ]);
  });

  it('页数多时只问前 50 页和当前页；要全部时问全部', () => {
    expect(
      colorBatches(200, 120, false)
        .flat()
        .sort((a, b) => a - b),
    ).toEqual([...Array.from({ length: 50 }, (_, i) => i), 120]);
    expect(colorBatches(200, 120, false)[0]).toContain(120);
    expect(colorBatches(200, 120, true).flat()).toHaveLength(200);
    expect(colorBatches(51, 3, false).flat()).toHaveLength(50);
  });
});
