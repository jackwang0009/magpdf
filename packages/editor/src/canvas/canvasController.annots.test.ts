// @vitest-environment jsdom
// 画布上的批注和表单域：点选、拖动、双击、右键菜单、删除，选中时对象的命令做不了，改不了的页和文档。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageAnnot } from '../document/annots';
import type { DocumentEditor, EditFeedback } from '../document/documentEditor';
import type { PageObject } from '../document/types';
import { t } from '../i18n';
import { selectAnnots, selectedAnnots } from '../store/annots';
import { createEditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';

/** 页面上一段字，上面盖着一个便签。 */
const text: PageObject = {
  id: 'p0-1',
  type: 'text',
  name: '文字',
  bbox: { x: 40, y: 40, width: 200, height: 40 },
  appearance: { kind: 'text', text: 'BL NO. 0042', fontSize: 12, color: '#000000' },
};

const note: PageAnnot = { id: 3, kind: 'text', bbox: { x: 60, y: 50, width: 20, height: 20 } };
const stamp: PageAnnot = { id: 4, kind: 'stamp', bbox: { x: 300, y: 300, width: 80, height: 40 } };

function mount(options: { readOnly?: boolean; restricted?: boolean } = {}) {
  vi.stubGlobal('requestAnimationFrame', () => 1);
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
        key: 10,
        width: 600,
        height: 800,
        objects: [text],
        ...(options.readOnly ? { overlayOnly: { reason: '只能看', readOnly: true } } : {}),
      },
    ],
  });
  if (options.restricted) {
    store.getState().setProtection('doc', {
      permissions: { print: 'full', modify: false, copy: true, assemble: false },
    });
  }
  store.getState().setPageAnnots('doc', 10, { version: 0, annots: [note, stamp] });
  const editor = {
    moveAnnots: vi.fn(
      (_page: number, _ids: readonly number[], _delta: unknown, feedback?: EditFeedback) =>
        feedback?.done?.(undefined),
    ),
    deleteAnnots: vi.fn(),
    deleteObjects: vi.fn(),
    transformObjects: vi.fn(),
    readText: vi.fn(() => Promise.resolve(null)),
    explodeForm: vi.fn(),
    pageKey: () => 10,
    group: vi.fn(),
    undo: vi.fn(),
  };
  const container = document.createElement('div');
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  document.body.append(container);
  const controller = new CanvasController({
    store,
    documentId: 'doc',
    container,
    editor: editor as unknown as DocumentEditor,
  });
  const overlay = container.querySelector<HTMLCanvasElement>('.mg-canvas-overlay')!;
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
      button: 0,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    overlay.dispatchEvent(event);
  };
  const click = (x: number, y: number, init: MouseEventInit = {}) => {
    mouse('pointerdown', x, y, init);
    mouse('pointerup', x, y, init);
  };
  const drag = (from: [number, number], to: [number, number]) => {
    mouse('pointerdown', ...from);
    mouse('pointermove', ...to);
    mouse('pointerup', ...to);
  };
  const doc = () => store.getState().documents['doc']!;
  const chosen = () => selectedAnnots(doc())?.annots.map((annot) => annot.id) ?? [];
  const status = () => store.getState().statusMessage?.text;
  const cursor = () => overlay.style.cursor;
  return { controller, store, editor, mouse, click, drag, doc, chosen, status, cursor };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('画布上的批注', () => {
  it('点在批注上选中它，不选下面的字；点字上没有批注的地方选字', () => {
    const { controller, click, doc, chosen } = mount();
    try {
      click(70, 60);
      expect(chosen()).toEqual([3]);
      expect(doc().selection).toEqual([]);
      click(200, 60);
      expect(chosen()).toEqual([]);
      expect(doc().selection).toEqual(['p0-1']);
    } finally {
      controller.dispose();
    }
  });

  it('停在批注上光标是能拖的样子（选中以后）', () => {
    const { controller, mouse, click, cursor } = mount();
    try {
      mouse('pointermove', 70, 60);
      expect(cursor()).toBe('default');
      click(70, 60);
      mouse('pointermove', 71, 61);
      expect(cursor()).toBe('move');
    } finally {
      controller.dispose();
    }
  });

  it('拖动：松手时挪一次，位移按页面坐标', () => {
    const { controller, editor, drag, status } = mount();
    try {
      drag([320, 310], [350, 330]);
      expect(editor.moveAnnots).toHaveBeenCalledTimes(1);
      const [page, ids, delta] = editor.moveAnnots.mock.calls[0]!;
      expect([page, ids]).toEqual([0, [4]]);
      expect((delta as { x: number }).x).toBeCloseTo(30);
      expect((delta as { y: number }).y).toBeCloseTo(20);
      expect(status()).toContain('图章移到了');
    } finally {
      controller.dispose();
    }
  });

  it('双击批注不进去改下面的字', () => {
    const { controller, editor, mouse, click } = mount();
    try {
      click(70, 60);
      mouse('dblclick', 70, 60);
      expect(editor.readText).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('右键点在批注上：选中它，清单里带上指着的批注', () => {
    const { controller, mouse, store, chosen } = mount();
    try {
      mouse('contextmenu', 70, 60, { button: 2 });
      expect(chosen()).toEqual([3]);
      const menu = store.getState().canvasMenu;
      expect(menu).toMatchObject({ annots: [3], objects: ['p0-1'], blank: false });
    } finally {
      controller.dispose();
    }
  });

  it('Delete 删选中的批注', () => {
    const { controller, editor, click } = mount();
    try {
      click(70, 60);
      controller.runCommand('edit.delete');
      expect(editor.deleteAnnots).toHaveBeenCalledWith(0, [3], expect.anything());
      expect(editor.deleteObjects).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('选中批注时只对对象有意义的命令不做，状态栏说一句', () => {
    const { controller, store, editor, click, status, chosen } = mount();
    try {
      click(70, 60);
      for (const command of [
        'object.group',
        'object.rotateRight',
        'object.freeTransform',
      ] as const) {
        store.getState().setStatusMessage(null);
        expect(controller.runCommand(command)).toBe(true);
        expect(status()).toBe(t.annots.objectsOnly);
      }
      expect(editor.transformObjects).not.toHaveBeenCalled();
      expect(store.getState().transform).toBeNull();
      expect(chosen()).toEqual([3]);
    } finally {
      controller.dispose();
    }
  });

  it('Esc 取消选择', () => {
    const { controller, click, chosen } = mount();
    try {
      click(70, 60);
      controller.escape();
      expect(chosen()).toEqual([]);
    } finally {
      controller.dispose();
    }
  });
});

describe('改不了的页和文档上的批注', () => {
  it('连添加都不行的页：能选中，拖不动，微移说原因', () => {
    const { controller, editor, click, drag, chosen, status, cursor, mouse } = mount({
      readOnly: true,
    });
    try {
      click(320, 310);
      expect(chosen()).toEqual([4]);
      drag([320, 310], [350, 330]);
      mouse('pointermove', 320, 310);
      expect(cursor()).toBe('default');
      controller.runCommand('edit.nudgeRight');
      expect(status()).toBe('只能看');
      expect(editor.moveAnnots).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('作者不许修改：拖不动，删除弹权限密码框', () => {
    const { controller, store, editor, click, drag } = mount({ restricted: true });
    try {
      click(320, 310);
      drag([320, 310], [350, 330]);
      expect(editor.moveAnnots).not.toHaveBeenCalled();
      controller.runCommand('edit.delete');
      expect(editor.deleteAnnots).not.toHaveBeenCalled();
      expect(store.getState().permissionRequest).toMatchObject({ need: 'modify' });
    } finally {
      controller.dispose();
    }
  });

  it('从图层面板换选批注以后，画布上的方向键挪的是新选的那个', () => {
    const { controller, store, editor, click } = mount();
    try {
      click(70, 60);
      selectAnnots(store, 'doc', { page: 0, ids: [4] });
      controller.runCommand('edit.nudgeRight');
      expect(editor.moveAnnots.mock.calls[0]![1]).toEqual([4]);
    } finally {
      controller.dispose();
    }
  });
});
