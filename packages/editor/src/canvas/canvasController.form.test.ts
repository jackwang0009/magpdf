// @vitest-environment jsdom
// 拆开内容组：选择工具双击内容组、“对象”菜单的命令；双击文字、组件的老行为不变。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import type { DocumentEditor, EditFeedback, TextInfo } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { format, t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { defaultShortcuts } from '../tools/shortcuts';
import type { ToolId } from '../tools/tools';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';

/** 控制器用到的那部分合成器接口；测试里不真的画。 */
function stubRenderer(): GlTileRenderer {
  return {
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
  } as unknown as GlTileRenderer;
}

/**
 * 记下修改入口收到的命令。`log` 按先后记下每一次改字、拆开，用来看谁先谁后；`explodes` 是每次拆开收到的对象
 * 和回调（成功、失败由测试自己调）。
 */
function recordingEditor(texts: Readonly<Record<string, TextInfo>> = {}) {
  const log: string[] = [];
  const explodes: { id: string; feedback: EditFeedback<{ count: number }> | undefined }[] = [];
  const editor: DocumentEditor = {
    transformObjects: () => undefined,
    deleteObjects: () => undefined,
    placeComponent: () => undefined,
    updateComponent: () => undefined,
    readText: (id) => Promise.resolve(texts[id] ?? null),
    setText: (id, text) => log.push(`改字 ${id} ${text}`),
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
    setFill: () => undefined,
    explodeForm: (id, feedback) => {
      log.push(`拆开 ${id}`);
      explodes.push({ id, feedback });
    },
    reorder: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    jumpHistory: () => undefined,
  };
  return { editor, log, explodes };
}

const form = (id: string, y: number, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'form',
  name: `内容组 ${id}`,
  bbox: { x: 100, y, width: 120, height: 60 },
  ...extra,
});
const barcode = (): PageObject =>
  mockComponentObject('b1', 'code128', COMPONENT_DEFAULTS.code128, { x: 100, y: 500 });
const textComponent = (): PageObject =>
  mockComponentObject(
    'c1',
    'text',
    { ...COMPONENT_DEFAULTS.text, content: 'BL NO. 0042\n第二行', size: 20 },
    { x: 100, y: 600 },
  );
const plainText = (): PageObject => ({
  id: 't1',
  type: 'text',
  name: '文字',
  bbox: { x: 100, y: 700, width: 120, height: 14 },
  appearance: { kind: 'text', text: 'BL NO. 0042', fontSize: 12, color: '#000000' },
});
const path = (): PageObject => ({
  id: 'r1',
  type: 'path',
  name: '框',
  bbox: { x: 300, y: 100, width: 100, height: 60 },
});

/** 一页 600×800 pt。`mock` 为真时没有修改入口（模拟文档）；`overlayOnly` 为真时这一页只能添加内容。 */
function mountForm(
  options: {
    objects?: readonly PageObject[];
    mock?: boolean;
    tool?: ToolId;
    overlayOnly?: boolean;
    texts?: Record<string, TextInfo>;
  } = {},
) {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: () => undefined,
    releasePointerCapture: () => undefined,
    hasPointerCapture: () => false,
  });
  vi.spyOn(GlTileRenderer, 'create').mockReturnValue(stubRenderer());
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const store = createEditorStore();
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [
      {
        index: 0,
        width: 600,
        height: 800,
        objects: [...(options.objects ?? [])],
        ...(options.overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
      },
    ],
  });
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const recorder = recordingEditor(options.texts);
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    ...(options.mock ? {} : { editor: recorder.editor }),
  });
  store.getState().setTool(options.tool ?? 'select');
  const overlay = container.querySelector('.mg-canvas-overlay')!;
  /** 页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const client = (x: number, y: number) => {
    const view = controller.view;
    const pageRect = controller.pageLayout.pageRect(0);
    const scale = cssPxPerPt(view.zoom);
    return {
      clientX: (pageRect.x + x - view.x) * scale + 20,
      clientY: (pageRect.y + y - view.y) * scale + 20,
    };
  };
  const mouse = (type: string, x: number, y: number, init: MouseEventInit = {}) => {
    const event = new MouseEvent(type, {
      ...client(x, y),
      bubbles: true,
      cancelable: true,
      ...init,
    });
    overlay.dispatchEvent(event);
    return event;
  };
  const status = () => store.getState().statusMessage;
  const input = () => container.querySelector<HTMLInputElement>('input.mg-canvas-text-edit');
  const field = () => container.querySelector<HTMLTextAreaElement>('textarea.mg-canvas-text-edit');
  return { store, controller, mouse, status, input, field, ...recorder };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('选择工具双击内容组', () => {
  it('双击内容组：把它交给修改入口拆开，状态栏说正在拆开', () => {
    const { controller, mouse, explodes, status } = mountForm({ objects: [form('f1', 100)] });
    try {
      mouse('dblclick', 150, 130);
      expect(explodes.map((call) => call.id)).toEqual(['f1']);
      expect(status()?.text).toBe(t.form.exploding);
    } finally {
      controller.dispose();
    }
  });

  it('拆开成功：状态栏说拆出了几个对象，能撤销', () => {
    const { controller, mouse, explodes, status } = mountForm({ objects: [form('f1', 100)] });
    try {
      mouse('dblclick', 150, 130);
      explodes[0]!.feedback!.done!({ count: 5 });
      expect(status()?.text).toBe(format(t.form.exploded, { n: 5, undo: '（Ctrl+Z 撤销）' }));
      expect(status()?.tone).toBeUndefined();
    } finally {
      controller.dispose();
    }
  });

  it('引擎拒绝：状态栏用警告色，写引擎说的原因', () => {
    const { controller, mouse, explodes, status } = mountForm({ objects: [form('f1', 100)] });
    try {
      mouse('dblclick', 150, 130);
      explodes[0]!.feedback!.failed('这个内容组是空的');
      expect(status()).toMatchObject({ text: '这个内容组是空的', tone: 'warning' });
    } finally {
      controller.dispose();
    }
  });

  it('拆开还在进行：再双击同一个内容组不重复发；做完之后可以再拆；双击别的内容组照常', () => {
    const { controller, mouse, explodes } = mountForm({
      objects: [form('f1', 100), form('f2', 200)],
    });
    try {
      mouse('dblclick', 150, 130);
      mouse('dblclick', 150, 130);
      expect(explodes).toHaveLength(1);
      mouse('dblclick', 150, 230);
      expect(explodes.map((call) => call.id)).toEqual(['f1', 'f2']);
      explodes[0]!.feedback!.done!({ count: 2 });
      mouse('dblclick', 150, 130);
      expect(explodes.map((call) => call.id)).toEqual(['f1', 'f2', 'f1']);
    } finally {
      controller.dispose();
    }
  });

  it('双击内容组之外的地方、空白处：不拆', () => {
    const { controller, mouse, explodes } = mountForm({ objects: [form('f1', 100)] });
    try {
      mouse('dblclick', 400, 400);
      mouse('dblclick', 150, 300);
      expect(explodes).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('按着修饰键双击、不是选择工具：不拆', () => {
    const { controller, mouse, explodes, store } = mountForm({ objects: [form('f1', 100)] });
    try {
      mouse('dblclick', 150, 130, { shiftKey: true });
      mouse('dblclick', 150, 130, { ctrlKey: true });
      mouse('dblclick', 150, 130, { altKey: true });
      store.getState().setTool('text');
      mouse('dblclick', 150, 130);
      store.getState().setTool('zoom');
      mouse('dblclick', 150, 130);
      expect(explodes).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('双击组件（条码、“文本”组件）、识别出来的文字层：不拆', () => {
    const ocr = form('o1', 400, { ocrText: true });
    const { controller, mouse, explodes } = mountForm({
      objects: [ocr, barcode(), textComponent()],
    });
    try {
      mouse('dblclick', 150, 430);
      mouse('dblclick', 110, 510);
      mouse('dblclick', 110, 610);
      expect(explodes).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('双击“文本”组件：老样子，开多行框；双击路径什么也不开；都不发拆开', () => {
    const { controller, mouse, input, field, explodes } = mountForm({
      objects: [form('f1', 100), textComponent(), path()],
    });
    try {
      mouse('dblclick', 350, 130);
      expect(input()).toBeNull();
      expect(field()).toBeNull();
      mouse('dblclick', 110, 610);
      expect(field()).not.toBeNull();
      expect(field()!.value).toBe('BL NO. 0042\n第二行');
      expect(explodes).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('双击文字：老样子，开单行输入框；不发拆开', async () => {
    const { controller, mouse, input, explodes } = mountForm({
      objects: [form('f1', 100), plainText()],
      texts: { t1: { content: 'BL NO. 0042', font: '', size: 12, editable: true } },
    });
    try {
      mouse('dblclick', 110, 705);
      await vi.waitFor(() => expect(input()).not.toBeNull());
      expect(input()!.value).toBe('BL NO. 0042');
      expect(explodes).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('开着文字编辑框时双击内容组：写着的字先交掉，再拆', async () => {
    const { controller, mouse, input, log } = mountForm({
      objects: [form('f1', 100), plainText()],
      texts: { t1: { content: 'BL NO. 0042', font: '', size: 12, editable: true } },
    });
    try {
      mouse('dblclick', 110, 705);
      await vi.waitFor(() => expect(input()).not.toBeNull());
      const box = input()!;
      box.value = 'BL NO. 0043';
      box.dispatchEvent(new Event('input', { bubbles: true }));
      mouse('dblclick', 150, 130);
      expect(log).toEqual(['改字 t1 BL NO. 0043', '拆开 f1']);
      expect(input()).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('只能叠加内容的页上原有的内容组：不拆，状态栏用警告色说这一页只能添加内容', () => {
    const { controller, mouse, explodes, status } = mountForm({
      objects: [form('f1', 100)],
      overlayOnly: true,
    });
    try {
      mouse('dblclick', 150, 130);
      expect(explodes).toEqual([]);
      expect(status()).toMatchObject({ text: t.form.overlayOnly, tone: 'warning' });
    } finally {
      controller.dispose();
    }
  });

  it('模拟文档（没有修改入口）：什么也不做', () => {
    const { controller, mouse, status } = mountForm({ objects: [form('f1', 100)], mock: true });
    try {
      mouse('dblclick', 150, 130);
      expect(status()).toBeNull();
    } finally {
      controller.dispose();
    }
  });
});

describe('命令 object.explodeForm', () => {
  it('选中的正好是一个内容组：交给修改入口拆开，返回已处理', () => {
    const { controller, store, explodes, status } = mountForm({
      objects: [form('f1', 100), path()],
    });
    try {
      store.getState().setSelection('doc', ['f1']);
      expect(controller.runCommand('object.explodeForm')).toBe(true);
      expect(explodes.map((call) => call.id)).toEqual(['f1']);
      expect(status()?.text).toBe(t.form.exploding);
    } finally {
      controller.dispose();
    }
  });

  it('什么也没选、选了不止一个、选的不是内容组、是组件或文字层：不拆，照样算处理过', () => {
    const { controller, store, explodes } = mountForm({
      objects: [form('f1', 100), form('f2', 200), form('o1', 400, { ocrText: true }), barcode()],
    });
    try {
      for (const selection of [[], ['f1', 'f2'], ['b1'], ['o1']]) {
        store.getState().setSelection('doc', selection);
        expect(controller.runCommand('object.explodeForm')).toBe(true);
      }
      expect(explodes).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('只能叠加内容的页上原有的内容组：不拆', () => {
    const { controller, store, explodes, status } = mountForm({
      objects: [form('f1', 100)],
      overlayOnly: true,
    });
    try {
      store.getState().setSelection('doc', ['f1']);
      expect(controller.runCommand('object.explodeForm')).toBe(true);
      expect(explodes).toEqual([]);
      expect(status()).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('模拟文档（没有修改入口）：不拆，照样算处理过', () => {
    const { controller, store, status } = mountForm({ objects: [form('f1', 100)], mock: true });
    try {
      store.getState().setSelection('doc', ['f1']);
      expect(controller.runCommand('object.explodeForm')).toBe(true);
      expect(status()).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('没有默认快捷键', () => {
    expect(defaultShortcuts.some((shortcut) => shortcut.command === 'object.explodeForm')).toBe(
      false,
    );
  });
});
