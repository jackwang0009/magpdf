// @vitest-environment jsdom
// 套打字段（方案 10.6）：拖框新建有框的文本、改框里的字、拖控制点改框、虚线框和标红、显示填写顺序。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import type { Point } from '../geometry';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import type { ToolId } from '../tools/tools';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';
import { drawOverlay } from './overlay';
import type * as Overlay from './overlay';
import type { OverlayScene } from './overlay';
import { TEXT_BOX_INSET } from './textBoxEdit';

vi.mock('./overlay', async (importOriginal) => ({
  ...(await importOriginal<typeof Overlay>()),
  drawOverlay: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

/** 套打底图：铺满整页、锁定、点不到。 */
const backdrop: PageObject = {
  id: 'bg',
  type: 'image',
  name: '底图',
  bbox: { x: 0, y: 0, width: 600, height: 800 },
  locked: true,
  pickable: false,
  backdrop: true,
};

/** 一个有框的文本：框 150×40 pt。 */
const boxed = (id: string, x: number, y: number, content = '收货人', extra = {}): PageObject =>
  mockComponentObject(
    id,
    'text',
    {
      ...COMPONENT_DEFAULTS.text,
      content,
      size: 12,
      extra: { boxWidth: 150, boxHeight: 40, overflow: 'shrink', minSize: 6, ...extra },
    },
    { x, y },
  );

const barcode = mockComponentObject('f2', 'code128', COMPONENT_DEFAULTS.code128, {
  x: 100,
  y: 300,
});
const serial = mockComponentObject('sn', 'serial', COMPONENT_DEFAULTS.serial, { x: 100, y: 500 });

/** 字段 f1、f3 在同一行，f2 条码在下面；`sn` 是序号，不是字段。 */
const fields: readonly PageObject[] = [
  boxed('f1', 100, 100),
  barcode,
  boxed('f3', 320, 100, '发货人'),
  serial,
];

interface Mounted {
  readonly objects?: readonly PageObject[];
  readonly overlayOnly?: boolean;
  readonly tool?: ToolId;
  /** 为真时没有修改入口（模拟文档，修改直接落在 store 上） */
  readonly mock?: boolean;
}

/** 一页 600×800 pt。 */
function mount(options: Mounted = {}) {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: () => undefined,
    releasePointerCapture: () => undefined,
    hasPointerCapture: () => false,
  });
  vi.spyOn(GlTileRenderer, 'create').mockReturnValue({
    isLost: false,
    frameStats: { draws: 0, uploads: 0 },
    resize: () => undefined,
    beginFrame: () => undefined,
    drawQuad: () => undefined,
    endFrame: () => undefined,
    uploadTexture: () => null,
    deleteTexture: () => undefined,
    onContextLost: () => () => undefined,
    dispose: () => undefined,
  } as unknown as GlTileRenderer);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as unknown as RenderingContext,
  );

  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '套打.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        index: 0,
        width: 600,
        height: 800,
        objects: [...(options.objects ?? [backdrop, ...fields])],
        ...(options.overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
      },
    ],
  });
  const places: { kind: string; at: Point; values: unknown }[] = [];
  const updates: { id: string; values: unknown; at?: Point | undefined }[] = [];
  const orders: [number, readonly string[]][] = [];
  const editor: DocumentEditor = {
    transformObjects: () => undefined,
    deleteObjects: () => undefined,
    placeComponent: (_page, kind, at, values) => places.push({ kind, at, values }),
    updateComponent: (id, values, _feedback, at) => updates.push({ id, values, at }),
    setTabOrder: (page, ids) => orders.push([page, ids]),
    readText: () => Promise.resolve(null),
    setText: () => undefined,
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
    setFill: () => undefined,
    reorder: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    jumpHistory: () => undefined,
  };
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    provider: { renderTile: () => new Promise(() => undefined) },
    ...(options.mock ? {} : { editor }),
  });
  store.getState().setTool(options.tool ?? 'select');
  const overlay = container.querySelector('.mg-canvas-overlay')!;

  const scale = () => cssPxPerPt(controller.view.zoom);
  /** 页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const client = (x: number, y: number) => {
    const pageRect = controller.pageLayout.pageRect(0);
    return {
      clientX: (pageRect.x + x - controller.view.x) * scale() + 20,
      clientY: (pageRect.y + y - controller.view.y) * scale() + 20,
    };
  };
  const mouse = (type: string, x: number, y: number) => {
    const event = new MouseEvent(type, { ...client(x, y), bubbles: true, cancelable: true });
    overlay.dispatchEvent(event);
    return event;
  };
  const tap = (x: number, y: number) => {
    mouse('pointerdown', x, y);
    mouse('pointerup', x, y);
  };
  const drag = (from: Point, to: Point) => {
    mouse('pointerdown', from.x, from.y);
    mouse('pointermove', to.x, to.y);
    mouse('pointerup', to.x, to.y);
  };
  const field = () => container.querySelector<HTMLTextAreaElement>('textarea.mg-canvas-text-edit');
  const write = (value: string) => {
    const box = field()!;
    box.value = value;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = () =>
    field()!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  /** 画一帧，返回交给叠加层的场景 */
  const scene = (): OverlayScene => {
    controller.invalidate();
    for (const frame of frames.splice(0)) frame(performance.now());
    return vi.mocked(drawOverlay).mock.lastCall![1];
  };
  const doc = () => store.getState().documents['doc']!;
  return {
    store,
    controller,
    client,
    mouse,
    tap,
    drag,
    field,
    write,
    submit,
    scale,
    scene,
    doc,
    places,
    updates,
    orders,
  };
}

/** 框的宽、高取整到 0.01 mm（0.03 pt），留出这一点。 */
const near = (x: number) => expect.closeTo(x, 1) as number;

describe('套打字段：文字工具拖框', () => {
  it('拖出框：编辑框和框一样宽、自动换行；提交建有框的文本，套打页上缩小字号', () => {
    const view = mount({ tool: 'text' });
    try {
      view.drag({ x: 100, y: 600 }, { x: 250, y: 650 });
      const box = view.field()!;
      expect(box.classList.contains('mg-canvas-text-wrap')).toBe(true);
      expect(box.getAttribute('wrap')).toBe('soft');
      expect(Number.parseFloat(box.style.width)).toBeCloseTo(
        150 * view.scale() + 2 * TEXT_BOX_INSET,
        3,
      );
      view.write('提单号');
      view.submit();
      expect(view.field()).toBeNull();
      expect(view.places).toEqual([
        {
          kind: 'text',
          at: { x: near(100), y: near(600) },
          values: {
            content: '提单号',
            size: 12,
            extra: { boxWidth: near(150), boxHeight: near(50), overflow: 'shrink' },
          },
        },
      ]);
    } finally {
      view.controller.dispose();
    }
  });

  it('套打页上什么也没写，空的格子照样建；别的页不建，也不缩小字号', () => {
    const overlay = mount({ tool: 'text' });
    try {
      overlay.drag({ x: 100, y: 600 }, { x: 250, y: 650 });
      overlay.submit();
      expect(overlay.places).toEqual([
        expect.objectContaining({ values: expect.objectContaining({ content: '' }) }),
      ]);
    } finally {
      overlay.controller.dispose();
    }

    const plain = mount({ tool: 'text', objects: [] });
    try {
      plain.drag({ x: 100, y: 600 }, { x: 250, y: 650 });
      plain.submit();
      expect(plain.places).toEqual([]);
      plain.drag({ x: 100, y: 600 }, { x: 250, y: 650 });
      plain.write('备注');
      plain.submit();
      expect(plain.places[0]!.values).toEqual({
        content: '备注',
        size: 12,
        extra: { boxWidth: near(150), boxHeight: near(50) },
      });
    } finally {
      plain.controller.dispose();
    }
  });

  it('编辑中点到框外：写的字交掉，点一下不再新建；拖出框照样建下一个', () => {
    const view = mount({ tool: 'text' });
    try {
      view.drag({ x: 100, y: 600 }, { x: 250, y: 650 });
      view.write('第一格');
      view.tap(400, 700);
      expect(view.places).toHaveLength(1);
      expect(view.field()).toBeNull();

      view.drag({ x: 100, y: 600 }, { x: 250, y: 650 });
      view.write('第二格');
      view.drag({ x: 300, y: 600 }, { x: 450, y: 650 });
      expect(view.places).toHaveLength(2);
      expect(view.field()!.value).toBe('');
      view.submit();
      expect(view.places).toHaveLength(3);
      expect(view.places[2]!.at.x).toBeCloseTo(300, 6);
    } finally {
      view.controller.dispose();
    }
  });
});

describe('套打字段：改有框的文本', () => {
  it('双击进编辑框：和框一样宽，字号按实际用的；清空后提交', () => {
    // 框很小：引擎（这里是模拟的估算）把字号缩小了
    const small = boxed('f1', 100, 100, '很长'.repeat(12), { boxHeight: 20 });
    const view = mount({ objects: [backdrop, small] });
    try {
      const size = small.component!.box!.size;
      expect(size).toBeLessThan(12);
      view.mouse('dblclick', 110, 110);
      const box = view.field()!;
      expect(box.classList.contains('mg-canvas-text-wrap')).toBe(true);
      expect(Number.parseFloat(box.style.width)).toBeCloseTo(
        150 * view.scale() + 2 * TEXT_BOX_INSET,
        3,
      );
      expect(Number.parseFloat(box.style.fontSize)).toBeCloseTo(size * view.scale(), 3);
      view.write('');
      view.submit();
      expect(view.field()).toBeNull();
      expect(view.updates).toEqual([{ id: 'f1', values: { content: '' } }]);
    } finally {
      view.controller.dispose();
    }
  });
});

describe('套打字段：有框的文本带首行缩进', () => {
  const MM10 = (10 * 72) / 25.4;
  const richBox = () => document.querySelector<HTMLElement>('div.mg-canvas-text-box');

  it('拖框新建：编辑框换成每一段都缩进的可编辑框，Ctrl+Enter 照样提交', () => {
    const view = mount({ tool: 'text' });
    try {
      view.store.getState().setTextStyle({ indent: MM10 });
      view.drag({ x: 100, y: 600 }, { x: 250, y: 650 });
      const box = richBox()!;
      expect(view.field()).toBeNull();
      expect(parseFloat(box.style.textIndent)).toBeCloseTo(MM10 * view.scale(), 3);
      expect(box.style.textIndent.endsWith('each-line')).toBe(true);
      expect(parseFloat(box.style.width)).toBeCloseTo(150 * view.scale() + 2 * TEXT_BOX_INSET, 3);
      expect(document.activeElement).toBe(box);
      box.textContent = '第一段\n第二段';
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(richBox()).toBeNull();
      expect(view.places[0]!.values).toMatchObject({
        content: '第一段\n第二段',
        extra: { indent: MM10, boxWidth: near(150) },
      });
    } finally {
      view.controller.dispose();
    }
  });

  it('编辑中改缩进：换成可编辑框、去掉缩进换回来，写着的字不丢；缩放时跟着缩', () => {
    const view = mount({ tool: 'text' });
    try {
      view.drag({ x: 100, y: 600 }, { x: 250, y: 650 });
      view.write('收货人');
      view.store.getState().setTextStyle({ indent: MM10 });
      expect(richBox()!.textContent).toBe('收货人');
      view.controller.zoomAtPoint({ x: 0, y: 0 }, view.controller.view.zoom * 2);
      expect(parseFloat(richBox()!.style.textIndent)).toBeCloseTo(MM10 * view.scale(), 3);
      view.store.getState().setTextStyle({ indent: 0 });
      expect(richBox()).toBeNull();
      expect(view.field()!.value).toBe('收货人');
      view.submit();
      expect(view.places[0]!.values).toMatchObject({ content: '收货人' });
    } finally {
      view.controller.dispose();
    }
  });

  it('改放大过的框：缩进跟着放大，缩小字号时不缩；框比缩进窄时缩进按框宽减一个字', () => {
    const object = boxed('f1', 100, 100, '收货人', { indent: MM10 });
    // 引擎给的：框里的字实际用 8 pt（缩小过的），整个组件放大 2 倍
    const scaled: PageObject = {
      ...object,
      component: { ...object.component!, box: { size: 8, overflow: false, scale: 2 } },
    };
    const wide = boxed('f2', 100, 300, '收货人', { indent: (100 * 72) / 25.4 });
    const view = mount({ objects: [backdrop, scaled, wide] });
    try {
      view.mouse('dblclick', 110, 110);
      expect(parseFloat(richBox()!.style.fontSize)).toBeCloseTo(16 * view.scale(), 3);
      expect(parseFloat(richBox()!.style.textIndent)).toBeCloseTo(2 * MM10 * view.scale(), 3);
      richBox()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      expect(richBox()).toBeNull();

      view.mouse('dblclick', 110, 310);
      expect(parseFloat(richBox()!.style.textIndent)).toBeCloseTo((150 - 12) * view.scale(), 3);
    } finally {
      view.controller.dispose();
    }
  });
});

describe('套打字段：拖控制点改框', () => {
  it('拖左边改框宽，左上角一起挪；拖下边改框高', () => {
    const view = mount();
    try {
      view.store.getState().setSelection('doc', ['f1']);
      view.drag({ x: 100, y: 120 }, { x: 80, y: 120 });
      view.drag({ x: 175, y: 140 }, { x: 175, y: 160 });
      expect(view.updates).toEqual([
        { id: 'f1', values: { extra: { boxWidth: near(170) } }, at: { x: near(80), y: near(100) } },
        { id: 'f1', values: { extra: { boxHeight: near(60) } } },
      ]);
    } finally {
      view.controller.dispose();
    }
  });

  it('拖着的时候画框的预览，不画这个对象的虚线框', () => {
    const view = mount();
    try {
      view.store.getState().setSelection('doc', ['f1']);
      view.mouse('pointerdown', 250, 120);
      view.mouse('pointermove', 280, 120);
      const scene = view.scene();
      expect(scene.boxPreview?.width).toBeCloseTo(180 * view.scale(), 3);
      expect(scene.preview).toEqual([]);
      // 原来的虚线框不画了
      expect(scene.fields).toHaveLength(1);
      view.mouse('pointerup', 280, 120);
    } finally {
      view.controller.dispose();
    }
  });
});

describe('套打字段：画布上的框', () => {
  it('套打页上有框的文本一直描虚线框，放不下的标红', () => {
    const long = boxed('f4', 100, 700, '超长'.repeat(40), { overflow: 'warn' });
    expect(long.component!.box!.overflow).toBe(true);
    const view = mount({ objects: [backdrop, ...fields, long] });
    try {
      expect(view.scene().fields.map((f) => f.kind)).toEqual(['box', 'box', 'overflow']);
      // 隐藏的不画
      view.store.getState().setHidden('doc', ['f1'], true);
      expect(view.scene().fields.map((f) => f.kind)).toEqual(['box', 'overflow']);
    } finally {
      view.controller.dispose();
    }
  });

  it('没有底图的页只标放不下的', () => {
    const long = boxed('f4', 100, 700, '超长'.repeat(40), { overflow: 'warn' });
    const view = mount({ objects: [...fields, long] });
    try {
      expect(view.scene().fields.map((f) => f.kind)).toEqual(['overflow']);
    } finally {
      view.controller.dispose();
    }
  });
});

describe('套打字段：“填写”页', () => {
  it('正在填的那一格描蓝框，画在别的框上面；条码这样没有框的字段也描', () => {
    const view = mount();
    try {
      view.store.getState().setFillFocus('doc', 'f2');
      const marks = view.scene().fields;
      expect(marks.map((f) => f.kind)).toEqual(['box', 'box', 'current']);
      expect(marks.at(-1)!.rect.width).toBeCloseTo(barcode.bbox.width * view.scale(), 3);
      view.store.getState().setFillFocus('doc', 'f1');
      expect(view.scene().fields.map((f) => f.kind)).toEqual(['box', 'box', 'current']);
      view.store.getState().setFillFocus('doc', null);
      expect(view.scene().fields.map((f) => f.kind)).toEqual(['box', 'box']);
    } finally {
      view.controller.dispose();
    }
  });

  it('开着时在字段上点一下：照样选中它，并要求把光标放进它的输入框；拖过、点别处不算', () => {
    const view = mount();
    const request = () => view.store.getState().fillRequest;
    try {
      view.tap(110, 110);
      expect(request()).toBeNull();

      view.store.getState().setFillViewOpen(true);
      view.tap(110, 110);
      expect(view.doc().selection).toEqual(['f1']);
      expect(request()).toMatchObject({ documentId: 'doc', objectId: 'f1', reveal: false });
      // 按下画布就作废原来那一次
      view.drag({ x: 330, y: 110 }, { x: 340, y: 130 });
      expect(request()).toBeNull();
      view.tap(500, 700);
      expect(request()).toBeNull();
      // 序号组件不是字段
      view.tap(110, 505);
      expect(view.doc().selection).toEqual(['sn']);
      expect(request()).toBeNull();
    } finally {
      view.controller.dispose();
    }
  });
});

describe('套打字段：显示填写顺序', () => {
  const status = (view: ReturnType<typeof mount>) => view.store.getState().statusMessage?.text;
  const next = (n: number) => format(t.field.orderNext, { n });

  it('每个字段标序号；依次点字段从 1 开始编号，每点一下交一次完整顺序，点字段不选中', () => {
    const view = mount();
    try {
      view.controller.runCommand('view.tabOrder');
      expect(status(view)).toBe(next(1));
      // 原来的顺序：从上到下、从左到右
      expect(view.scene().badges.map((b) => [b.number, b.clicked])).toEqual([
        [1, false],
        [2, false],
        [3, false],
      ]);
      view.tap(105, 310);
      expect(status(view)).toBe(next(2));
      view.tap(110, 110);
      expect(view.orders).toEqual([
        [0, ['f2', 'f1', 'f3']],
        [0, ['f2', 'f1', 'f3']],
      ]);
      expect(view.doc().tabOrder).toEqual({ clicked: ['f2', 'f1'] });
      expect(view.scene().badges.map((b) => b.clicked)).toEqual([true, true, false]);
      // 点过的再点、点序号组件（不是字段）都不变
      view.tap(105, 310);
      view.tap(105, 505);
      expect(view.orders).toHaveLength(2);
      view.tap(330, 110);
      expect(status(view)).toBe(format(t.field.orderDone, { count: 3 }));
      expect(view.doc().selection).toEqual([]);

      view.controller.runCommand('edit.deselect');
      expect(view.doc().tabOrder).toBeUndefined();
      expect(status(view)).toBeUndefined();
      expect(view.scene().badges).toEqual([]);
    } finally {
      view.controller.dispose();
    }
  });

  it('再选一次菜单也结束；没有底图的文档打不开', () => {
    const view = mount();
    try {
      view.controller.runCommand('view.tabOrder');
      view.controller.runCommand('view.tabOrder');
      expect(view.doc().tabOrder).toBeUndefined();
    } finally {
      view.controller.dispose();
    }

    const plain = mount({ objects: fields });
    try {
      plain.controller.runCommand('view.tabOrder');
      expect(plain.doc().tabOrder).toBeUndefined();
    } finally {
      plain.controller.dispose();
    }
  });

  it('撤销之后重新从第 1 个点', () => {
    const view = mount();
    try {
      view.store.getState().setHistory('doc', ['打开', '改参数'], 1);
      view.controller.runCommand('view.tabOrder');
      view.tap(105, 310);
      expect(view.doc().tabOrder).toEqual({ clicked: ['f2'] });
      view.store.getState().setHistory('doc', ['打开', '改参数'], 0);
      expect(view.doc().tabOrder).toEqual({ clicked: [] });
    } finally {
      view.controller.dispose();
    }
  });

  it('模拟文档直接改编号', () => {
    const view = mount({ mock: true });
    try {
      view.controller.runCommand('view.tabOrder');
      view.tap(330, 110);
      const tabs = view
        .doc()
        .snapshot.pages[0]!.objects.map((o) => [o.id, o.component?.field?.tab]);
      expect(tabs).toEqual([
        ['bg', undefined],
        ['f1', 2],
        ['f2', 3],
        ['f3', 1],
        ['sn', undefined],
      ]);
    } finally {
      view.controller.dispose();
    }
  });

  it('只能叠加内容的页上原有的字段不参加编号', () => {
    // 模拟对象默认是本次新加的
    const original = { ...boxed('f1', 100, 100), added: false };
    const view = mount({
      objects: [backdrop, original, boxed('f3', 320, 100)],
      overlayOnly: true,
    });
    try {
      view.controller.runCommand('view.tabOrder');
      view.tap(110, 110);
      expect(view.orders).toEqual([]);
      expect(status(view)).toBe(t.field.orderFrozen);
      view.tap(330, 110);
      expect(view.orders).toEqual([[0, ['f3']]]);
      expect(status(view)).toBe(format(t.field.orderDone, { count: 1 }));
    } finally {
      view.controller.dispose();
    }
  });
});
