// @vitest-environment jsdom
// 画布上的编组：单击选整组，双击一层层进去、到最里面才改字，Esc 一层层出来，Ctrl+G、Ctrl+Shift+G，右键选整组。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor, TextInfo } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { createEditorStore } from '../store/editorStore';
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

const A = { id: '000000a1' };
const B = { id: '000000b2' };
const rect = (id: string, x: number, y: number, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x, y, width: 60, height: 30 },
  ...extra,
});

/** 组 A：g1，里面的组 B：文字 g2、框 g3。s 单独。 */
const objects: PageObject[] = [
  rect('g1', 100, 100, { groups: [A] }),
  rect('g2', 200, 100, { type: 'text', groups: [A, B] }),
  rect('g3', 300, 100, { groups: [A, B] }),
  rect('s', 100, 300),
];

const info: TextInfo = {
  content: 'BL NO. 0042',
  font: 'Helvetica',
  size: 12,
  editable: true,
};

function mount() {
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
    pages: [{ index: 0, width: 600, height: 800, objects }],
  });
  const commands: string[] = [];
  const editor: DocumentEditor = {
    transformObjects: () => undefined,
    deleteObjects: () => undefined,
    placeComponent: () => undefined,
    updateComponent: () => undefined,
    readText: () => Promise.resolve(info),
    setText: () => undefined,
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
    setFill: () => undefined,
    reorder: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    jumpHistory: () => undefined,
    groupObjects: (ids) => commands.push(`编组 ${[...ids].sort().join(' ')}`),
    ungroupObjects: (ids) => commands.push(`取消 ${ids.join(' ')}`),
  };
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const controller = new CanvasController({ store, documentId: 'doc', container, editor });
  store.getState().setTool('select');
  const overlay = container.querySelector('.mg-canvas-overlay')!;
  /** 页面坐标里的一点在窗口里的位置（标尺占了左、上各一条） */
  const fire = (type: string, id: string, init: MouseEventInit = {}) => {
    const { bbox } = objects.find((each) => each.id === id)!;
    const view = controller.view;
    const pageRect = controller.pageLayout.pageRect(0);
    const scale = cssPxPerPt(view.zoom);
    overlay.dispatchEvent(
      new MouseEvent(type, {
        clientX: (pageRect.x + bbox.x + 10 - view.x) * scale + 20,
        clientY: (pageRect.y + bbox.y + 10 - view.y) * scale + 20,
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );
  };
  const click = (id: string) => {
    fire('pointerdown', id);
    fire('pointerup', id);
  };
  const doubleClick = (id: string) => {
    click(id);
    click(id);
    fire('dblclick', id);
  };
  const doc = () => store.getState().documents['doc']!;
  const selection = () => [...doc().selection].sort();
  const scope = () => doc().groupScope?.ids;
  const textInput = () => container.querySelector('.mg-canvas-text-edit');
  return { store, controller, commands, click, doubleClick, fire, selection, scope, textInput };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('画布上的编组', () => {
  it('单击组里任何一个选中整组', () => {
    const { controller, click, selection } = mount();
    try {
      click('g3');
      expect(selection()).toEqual(['g1', 'g2', 'g3']);
    } finally {
      controller.dispose();
    }
  });

  it('双击一层层进去，到最里面才是改字', async () => {
    const { controller, doubleClick, selection, scope, textInput } = mount();
    try {
      doubleClick('g2');
      expect(scope()).toEqual([A.id]);
      expect(selection()).toEqual(['g2', 'g3']);
      doubleClick('g2');
      expect(scope()).toEqual([A.id, B.id]);
      expect(selection()).toEqual(['g2']);
      expect(textInput()).toBeNull();
      doubleClick('g2');
      await vi.waitFor(() => expect(textInput()).not.toBeNull());
    } finally {
      controller.dispose();
    }
  });

  it('Esc 一层层出来，选中刚出来的组，最后取消选择', () => {
    const { controller, doubleClick, selection, scope } = mount();
    try {
      doubleClick('g2');
      doubleClick('g2');
      controller.escape();
      expect(scope()).toEqual([A.id]);
      expect(selection()).toEqual(['g2', 'g3']);
      controller.escape();
      expect(scope()).toBeUndefined();
      expect(selection()).toEqual(['g1', 'g2', 'g3']);
      controller.escape();
      expect(selection()).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('进到组里以后单选里面的，点到组外面出来', () => {
    const { controller, click, doubleClick, selection, scope } = mount();
    try {
      doubleClick('g1');
      click('g1');
      expect(selection()).toEqual(['g1']);
      click('s');
      expect(scope()).toBeUndefined();
      expect(selection()).toEqual(['s']);
    } finally {
      controller.dispose();
    }
  });

  it('Ctrl+G 编组、Ctrl+Shift+G 取消编组交给修改入口', () => {
    const { controller, store, commands, click } = mount();
    try {
      click('g1');
      store.getState().setSelection('doc', ['g1', 'g2', 'g3', 's']);
      controller.runCommand('object.group');
      controller.runCommand('object.ungroup');
      expect(commands).toEqual(['编组 g1 g2 g3 s', expect.stringMatching(/^取消 g[123]$/)]);
    } finally {
      controller.dispose();
    }
  });

  it('右键组里的对象选中整组', () => {
    const { controller, store, fire, selection } = mount();
    try {
      fire('contextmenu', 'g3');
      expect(selection()).toEqual(['g1', 'g2', 'g3']);
      expect(store.getState().canvasMenu?.blank).toBe(false);
    } finally {
      controller.dispose();
    }
  });
});

describe('画布上的编组：进到组里时别的对象变淡', () => {
  it('挖空是这一层里看得见的成员；出组以后不盖', () => {
    const { controller, store, doubleClick } = mount();
    const dim = () =>
      (
        controller as unknown as {
          scopeDim(view: unknown, placed: unknown): { holes: unknown[] } | null;
        }
      ).scopeDim(controller.view, [{ page: 0, docRect: controller.pageLayout.pageRect(0) }]);
    try {
      expect(dim()).toBeNull();
      doubleClick('g1');
      expect(dim()!.holes).toHaveLength(3);
      doubleClick('g2');
      expect(dim()!.holes).toHaveLength(2);
      store.getState().setHidden('doc', ['g3'], true);
      expect(dim()!.holes).toHaveLength(1);
      controller.escape();
      controller.escape();
      expect(dim()).toBeNull();
    } finally {
      controller.dispose();
    }
  });
});
