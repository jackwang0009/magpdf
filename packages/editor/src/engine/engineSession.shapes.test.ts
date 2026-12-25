// 画形状（edit.insertShape）和改路径的样子（edit.setStyle）：发出去的参数、画好后选中、撤销、引擎拒绝。
import { METHOD } from '@magpdf/protocol';
import { describe, expect, it } from 'vitest';
import type { EditFeedback, PathStylePatch, ShapeRequest } from '../document/documentEditor';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { EngineSession } from './engineSession';
import { FakeEngine } from './fakeEngine';

/** 等在途的请求、应答和事件都走完。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * 第 1 页（300×440）一个有填充有描边的路径、一张图；第 2 页通不过保真校验，上面一个原有的路径；第 3 页转了 90°。
 */
async function attached() {
  const engine = new FakeEngine();
  const store = createEditorStore();
  const info = engine.open('提单.pdf', [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [
        { id: 1, kind: 'path', bbox: [10, 10, 40, 40], fill: [1, 0, 0], stroke: [0, 0, 0] },
        { id: 2, kind: 'image', bbox: [50, 100, 250, 200] },
      ],
    },
    {
      pageId: 21,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      overlayOnly: true,
      objects: [{ id: 3, kind: 'path', bbox: [20, 300, 120, 400], stroke: [0, 0, 0] }],
    },
    { pageId: 22, width: 440, height: 300, rotate: 90, cropBox: [0, 0, 300, 440], objects: [] },
  ]);
  const session = new EngineSession({
    transport: engine.transport,
    store,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await session.attach();
  await flush();
  // 第 2 页的保真校验做完：只能叠加内容
  engine.finishBackgroundCheck(1, 21);
  await flush();
  const editor = session.documentEditor('engine-1')!;
  const document = () => store.getState().documents['engine-1']!;
  const objects = (page: number) => document().snapshot.pages[page]!.objects;
  /** 发一条命令，记下结果：'done' 或者失败时给用户的话。 */
  const results: string[] = [];
  const feedback: EditFeedback = {
    done: () => results.push('done'),
    failed: (message) => results.push(message),
  };
  const view = async (page: number) => {
    store.getState().setCurrentPage('engine-1', page);
    await flush();
  };
  const sent = (method: string) => engine.transport.sent(method) as Record<string, unknown>[];
  return { engine, store, editor, document, objects, results, feedback, view, sent };
}

const request = (patch: Partial<ShapeRequest> = {}): ShapeRequest => ({
  shape: 'rect',
  from: { x: 30, y: 50 },
  to: { x: 130, y: 90 },
  fill: '#ff0000',
  stroke: '#000000',
  lineWidth: 2,
  dash: 'dashed',
  ...patch,
});

describe('EngineSession：画形状', () => {
  it('发 edit.insertShape（颜色换成 RGB，分量 0–1；不画的那样不给），画好选中；是一步撤销', async () => {
    const { editor, objects, document, sent, feedback, results } = await attached();
    editor.insertShape!(0, request({ fill: null }), feedback);
    await flush();
    expect(sent(METHOD.EDIT_INSERT_SHAPE)).toEqual([
      {
        docId: 1,
        baseVersion: 0,
        pageId: 20,
        shape: 'rect',
        from: [30, 50],
        to: [130, 90],
        style: {
          stroke: { space: 'rgb', components: [0, 0, 0] },
          lineWidth: 2,
          dash: 'dashed',
          opacity: 1,
        },
      },
    ]);
    expect(results).toEqual(['done']);
    const drawn = objects(0).at(-1)!;
    expect(drawn).toMatchObject({ type: 'path', added: true });
    // 外框是图形本身的，不含描边；描边伸出来多少另说
    expect(drawn.bbox).toEqual({ x: 30, y: 50, width: 100, height: 40 });
    expect(drawn.outset).toBeGreaterThan(0);
    expect(document().selection).toEqual([drawn.id]);

    editor.undo();
    await flush();
    expect(objects(0).map((o) => o.id)).toEqual(['p0-1', 'p0-2']);
  });

  it('圆角半径只跟圆角矩形走；直线不填充', async () => {
    const { editor, sent } = await attached();
    editor.insertShape!(0, request({ shape: 'roundRect', radius: 6 }));
    await flush();
    editor.insertShape!(0, request({ shape: 'line', fill: null, radius: 6 }));
    await flush();
    const [rounded, line] = sent(METHOD.EDIT_INSERT_SHAPE);
    expect(rounded).toMatchObject({ shape: 'roundRect', radius: 6 });
    expect(line).not.toHaveProperty('radius');
    expect((line!.style as { fill?: unknown }).fill).toBeUndefined();
  });

  it('只能叠加内容的页上也能画，画出来的能改；原有的路径改不了', async () => {
    const { editor, objects, view, sent, feedback, results } = await attached();
    await view(1);
    editor.insertShape!(1, request(), feedback);
    await flush();
    const drawn = objects(1).at(-1)!;
    expect(drawn.added).toBe(true);
    editor.setPathStyle!([drawn.id], { lineWidth: 3 }, feedback);
    await flush();
    expect(results).toEqual(['done', 'done']);
    editor.setPathStyle!(['p1-3'], { lineWidth: 3 }, feedback);
    await flush();
    expect(results.at(-1)).toBe(t.host.cannotEdit);
    expect(sent(METHOD.EDIT_SET_STYLE)).toHaveLength(1);
  });

  it('转过 90° 的页上，坐标照页面显示的样子给，画出来还在那个地方', async () => {
    const { editor, objects, view } = await attached();
    await view(2);
    editor.insertShape!(
      2,
      request({ lineWidth: 1, from: { x: 10, y: 20 }, to: { x: 110, y: 70 } }),
    );
    await flush();
    const { bbox } = objects(2).at(-1)!;
    expect(bbox.x).toBeCloseTo(10, 6);
    expect(bbox.y).toBeCloseTo(20, 6);
    expect(bbox.width).toBeCloseTo(100, 6);
    expect(bbox.height).toBeCloseTo(50, 6);
  });

  it('引擎不收时原因交给 feedback，什么也不变', async () => {
    const { editor, objects, results, feedback, document } = await attached();
    editor.insertShape!(0, request({ lineWidth: 99 }), feedback);
    await flush();
    expect(results).toHaveLength(1);
    expect(results[0]).not.toBe('done');
    expect(objects(0)).toHaveLength(2);
    expect(document().snapshot.version).toBe(0);
  });
});

describe('EngineSession：改路径的样子', () => {
  it('一次一样：描边色、去掉填充、线宽、线型、不透明度，各发一条；撤销回到原样', async () => {
    const { editor, sent } = await attached();
    const patches: PathStylePatch[] = [
      { stroke: '#1a6fd0' },
      { noFill: true },
      { lineWidth: 2.5 },
      { dash: 'dotted' },
      { opacity: 0.4 },
    ];
    for (const patch of patches) {
      editor.setPathStyle!(['p0-1'], patch);
      await flush();
    }
    const params = sent(METHOD.EDIT_SET_STYLE);
    expect(
      params.map((p) => Object.keys(p).filter((k) => !['docId', 'baseVersion', 'ids'].includes(k))),
    ).toEqual([['stroke'], ['noFill'], ['lineWidth'], ['dash'], ['opacity']]);
    await expect(editor.readStyles!(['p0-1'])).resolves.toEqual([
      {
        fill: null,
        stroke: '#1a6fd0',
        lineWidth: 2.5,
        dash: 'dotted',
        opacity: 0.4,
        blendMode: 'normal',
      },
    ]);
    for (const _ of patches) {
      editor.undo();
      await flush();
    }
    await expect(editor.readStyles!(['p0-1'])).resolves.toEqual([
      {
        fill: '#ff0000',
        stroke: '#000000',
        lineWidth: 1,
        dash: 'solid',
        opacity: 1,
        blendMode: 'normal',
      },
    ]);
  });

  it('两样都去掉、里面有别的对象时整条不收，原因交给 feedback', async () => {
    const { editor, results, feedback, document } = await attached();
    editor.setPathStyle!(['p0-1'], { noStroke: true }, feedback);
    await flush();
    editor.setPathStyle!(['p0-1'], { noFill: true }, feedback);
    await flush();
    editor.setPathStyle!(['p0-1', 'p0-2'], { lineWidth: 2 }, feedback);
    await flush();
    expect(results[0]).toBe('done');
    expect(results[1]).toContain('描边');
    expect(results[2]).toContain('路径');
    expect(document().snapshot.version).toBe(1);
  });

  it('改填充色照旧走 edit.setStyle 的 fill；几个一起改', async () => {
    const { editor, sent, results, feedback, view } = await attached();
    await view(1);
    editor.insertShape!(0, request());
    await flush();
    editor.setFill(['p0-1', 'p0-4'], '#00ff00', feedback);
    await flush();
    expect(sent(METHOD.EDIT_SET_STYLE)).toMatchObject([
      { ids: [1, 4], fill: { space: 'rgb', components: [0, 1, 0] } },
    ]);
    expect(results).toEqual(['done']);
    await expect(editor.readStyles!(['p0-4', 'p0-1'])).resolves.toMatchObject([
      { fill: '#00ff00' },
      { fill: '#00ff00' },
    ]);
  });
});
