// 颜色面板、吸管经会话走引擎（假引擎）：查原色、吸色、按原色写、撤销、引擎重启后专色编号作废。
import { EVENT, METHOD } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import { swatchColor } from '../document/colors';
import type { AppColor } from '../document/colors';
import type { EditFeedback } from '../document/documentEditor';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';
import type { FakePage } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const CYAN: AppColor = {
  hex: '#00ffff',
  original: { color: { space: 'cmyk', components: [1, 0, 0, 0] } },
};

/**
 * 第 1 页（300×440）：一个专色填充、黑色描边的路径，一个 CMYK 填充的路径，一段红字，一张图；第 2 页一个灰色填充的
 * 路径和一个和第 1 页一样的专色路径。专色编号是 1。
 */
function pages(): FakePage[] {
  return [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [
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
      ],
    },
    {
      pageId: 21,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [
        {
          id: 5,
          kind: 'path',
          bbox: [10, 10, 100, 100],
          fill: [0.4],
          fillSpace: { space: 'gray' },
        },
        {
          id: 6,
          kind: 'path',
          bbox: [120, 10, 200, 100],
          fill: [1],
          fillSpace: { space: 'named', id: 1 },
        },
      ],
    },
  ];
}

const ORANGE = {
  kind: 'separation',
  colorants: ['Orange'],
  components: 1,
  rgb: [255, 128, 0],
} as const;

async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('色样.pdf', pages());
  engine.defineSpace(info.docId, ORANGE);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await flush();
  const editor = session.documentEditor('engine-1')!;
  const results: string[] = [];
  const feedback: EditFeedback = {
    done: () => results.push('done'),
    failed: (message) => results.push(message),
  };
  const sent = (method: string) => engine.transport.sent(method) as Record<string, unknown>[];
  const spot = swatchColor(
    {
      color: { space: 'named', components: [1], id: 1 },
      rgb: [255, 128, 0],
      named: { kind: 'separation', colorants: ['Orange'] },
    },
    'engine-1',
  );
  return { engine, store, session, editor, feedback, results, sent, spot };
}

describe('EngineSession：读颜色', () => {
  it('几页上用到的颜色：按页给，同一页里用得多的在前；页序号是界面的', async () => {
    const { editor, sent, spot } = await attached();
    const list = await editor.documentColors!([1, 0]);
    expect(sent(METHOD.COLOR_DOCUMENT)).toEqual([{ docId: 1, pageIds: [21, 20] }]);
    expect(list.map((page) => page.page)).toEqual([1, 0]);
    expect(list[1]!.colors.map((used) => [used.color.hex, used.count])).toEqual([
      ['#ff8000', 1],
      ['#000000', 1],
      ['#00e6e6', 1],
      ['#ff0000', 1],
    ]);
    expect(list[1]!.colors[0]!.color).toEqual(spot);
  });

  it('对象的原色：路径、文字有，图片没有；先等排着的修改', async () => {
    const { editor, spot } = await attached();
    editor.setPaint!(['p0-2'], 'stroke', spot);
    const colors = await editor.objectColors!(['p0-1', 'p0-2', 'p0-3', 'p0-4']);
    expect(colors).toEqual([
      { id: 'p0-1', fill: spot, stroke: { hex: '#000000' } },
      { id: 'p0-2', fill: { ...CYAN, hex: '#00e6e6' }, stroke: spot },
      { id: 'p0-3', fill: { hex: '#ff0000' }, stroke: null },
      { id: 'p0-4', fill: null, stroke: null },
    ]);
  });

  it('吸色：页面坐标换成 PDF 用户空间发给引擎，结果带上是哪个对象', async () => {
    const { editor, sent } = await attached();
    // 页面坐标 y 向下：(50, 390) 在 PDF 里是 (50, 50)，落在第一个路径里面
    const picked = await editor.pickColor!(0, { x: 50, y: 390 }, 2);
    expect(sent(METHOD.COLOR_PICK)).toEqual([{ docId: 1, pageId: 20, point: [50, 50], scale: 2 }]);
    expect(picked).toMatchObject({ source: 'fill', objectId: 'p0-1' });
    expect(picked.color.original?.named?.colorants).toEqual(['Orange']);
    const blank = await editor.pickColor!(0, { x: 250, y: 20 }, 2);
    expect(blank).toEqual({ color: { hex: '#ffffff' }, source: 'pixel' });
  });

  it('吸色：隐藏着的对象带给引擎，当它们不在', async () => {
    const { editor, sent, store } = await attached();
    store.getState().setHidden('engine-1', ['p0-1'], true);
    const picked = await editor.pickColor!(0, { x: 50, y: 390 }, 2);
    expect(sent(METHOD.COLOR_PICK)).toEqual([
      { docId: 1, pageId: 20, point: [50, 50], scale: 2, hidden: [1] },
    ]);
    expect(picked.objectId).toBeUndefined();
  });

  it('看到的颜色：RGB 的不问，CMYK 问引擎', async () => {
    const { editor, sent } = await attached();
    await expect(editor.showColor!({ hex: '#123456' })).resolves.toBe('#123456');
    expect(sent(METHOD.COLOR_SHOW)).toHaveLength(0);
    await expect(editor.showColor!(CYAN)).resolves.toBe('#00e6e6');
    expect(sent(METHOD.COLOR_SHOW)).toEqual([
      { docId: 1, color: { space: 'cmyk', components: [1, 0, 0, 0] } },
    ]);
  });
});

describe('EngineSession：按原色写', () => {
  it('路径照原色写，撤销一步回到原来的色彩空间；文字换成看到的 RGB', async () => {
    const { editor, sent, results, feedback, spot } = await attached();
    editor.setPaint!(['p0-2', 'p0-3'], 'fill', spot, feedback);
    await flush();
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { ids: [2, 3], fill: { space: 'named', components: [1], id: 1 } },
    ]);
    expect(results).toEqual(['done']);
    await expect(editor.objectColors!(['p0-2', 'p0-3'])).resolves.toMatchObject([
      { fill: spot },
      { fill: { hex: '#ff8000' } },
    ]);
    editor.undo();
    await flush();
    await expect(editor.objectColors!(['p0-2', 'p0-3'])).resolves.toMatchObject([
      { fill: { original: { color: { space: 'cmyk', components: [1, 0, 0, 0] } } } },
      { fill: { hex: '#ff0000' } },
    ]);
  });

  it('别的文档的专色按看到的颜色写', async () => {
    const { editor, sent, spot } = await attached();
    const elsewhere: AppColor = {
      ...spot,
      original: { ...spot.original!, documentId: 'engine-9' },
    };
    editor.setPaint!(['p0-2'], 'stroke', elsewhere);
    await flush();
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { ids: [2], stroke: { space: 'rgb', components: [1, 128 / 255, 0] } },
    ]);
  });

  it('画形状带原色：CMYK 填充、专色描边照写', async () => {
    const { editor, sent, spot } = await attached();
    editor.insertShape!(0, {
      shape: 'rect',
      from: { x: 210, y: 50 },
      to: { x: 290, y: 90 },
      fill: CYAN.hex,
      fillOriginal: CYAN.original!,
      stroke: spot.hex,
      strokeOriginal: spot.original!,
      lineWidth: 1,
      dash: 'solid',
    });
    await flush();
    expect(sent(METHOD.EDIT_INSERT_SHAPE)).toMatchObject([
      {
        style: {
          fill: { space: 'cmyk', components: [1, 0, 0, 0] },
          stroke: { space: 'named', components: [1], id: 1 },
        },
      },
    ]);
  });
});

describe('EngineSession：引擎重启', () => {
  it('记着的专色原色丢掉，只剩看到的颜色；颜色面板按 colorEpoch 重新收集', async () => {
    const { engine, store, spot } = await attached();
    store.getState().setShapeSettings({ fillColor: spot.hex, fillOriginal: spot.original! });
    store.getState().setLastPicked(spot);
    store.getState().setShapeSettings({
      strokeColor: CYAN.hex,
      strokeOriginal: CYAN.original!,
    });
    engine.transport.emit(EVENT.ENGINE_RESTARTING, {});
    const restored = engine.restart([{ name: '色样.pdf', pages: pages() }]);
    engine.transport.emit(EVENT.ENGINE_RESTORED, {
      docIds: restored.map((d) => d.docId),
      docs: restored,
    });
    await flush();
    const state = store.getState();
    expect(state.shapeSettings.fillColor).toBe(spot.hex);
    expect(state.shapeSettings.fillOriginal).toBeUndefined();
    // CMYK 的不受影响
    expect(state.shapeSettings.strokeOriginal).toEqual(CYAN.original);
    expect(state.lastPicked).toEqual({ hex: spot.hex });
    expect(state.documents['engine-1']!.colorEpoch).toBe(1);
  });
});
