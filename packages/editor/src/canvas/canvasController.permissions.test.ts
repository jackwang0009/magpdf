// @vitest-environment jsdom
// 作者用权限密码限制了的文档在画布上：明确的动作弹密码框（记下要做的那一步），拖动、悬停不弹；只限制了一样时别的照常。
import type { DocPermissions } from '@magpdf/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import type { DocumentEditor } from '../document/documentEditor';
import type { PageObject, PageSnapshot } from '../document/types';
import { t } from '../i18n';
import { createEditorStore } from '../store/editorStore';
import { cssPxPerPt } from '../view/viewState';
import { CanvasController } from './canvasController';
import { GlTileRenderer } from './glRenderer';

const NO_MODIFY: DocPermissions = { modify: false, assemble: false, copy: true, print: 'full' };
const NO_COPY: DocPermissions = { modify: true, assemble: true, copy: false, print: 'full' };
const NO_PRINT: DocPermissions = { modify: true, assemble: true, copy: true, print: 'none' };

const line: PageObject = {
  id: 'p0-line',
  type: 'path',
  name: '框',
  bbox: { x: 100, y: 20, width: 40, height: 40 },
};
/** 一个内容组，双击拆开 */
const group: PageObject = {
  id: 'p0-group',
  type: 'form',
  name: '内容组',
  bbox: { x: 20, y: 60, width: 40, height: 30 },
};
/** 第 1 页上一个文本组件，双击能就地改字 */
const field = mockComponentObject(
  'p0-field',
  'text',
  { ...COMPONENT_DEFAULTS.text, extra: { boxWidth: 80, boxHeight: 20 } },
  { x: 20, y: 150 },
);

function mount(permissions: DocPermissions | undefined) {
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
  const page = (index: number, objects: readonly PageObject[] = []): PageSnapshot => ({
    index,
    width: 200,
    height: 200,
    objects: [...objects],
  });
  store.getState().openDocument({
    id: 'doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [page(0, [line, group, field]), page(1)],
  });
  store.getState().setProtection('doc', { permissions });
  const editor = {
    insertShape: vi.fn(),
    placeComponent: vi.fn(),
    placeImage: vi.fn(),
    copyObjects: vi.fn(),
    cutObjects: vi.fn(),
    duplicateObjects: vi.fn(),
    transformObjects: vi.fn(),
    updateComponent: vi.fn(),
    cropPage: vi.fn(),
    explodeForm: vi.fn(),
    setTabOrder: vi.fn(),
    pageKey: () => 1,
    readText: () => Promise.resolve(null),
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
  const client = (index: number, x: number, y: number) => {
    const view = controller.view;
    const pageRect = controller.pageLayout.pageRect(index);
    const scale = cssPxPerPt(view.zoom);
    return {
      clientX: (pageRect.x + x - view.x) * scale + 20,
      clientY: (pageRect.y + y - view.y) * scale + 20,
    };
  };
  const pointer = (type: string, index: number, x: number, y: number) => {
    overlay.dispatchEvent(
      new MouseEvent(type, { ...client(index, x, y), button: 0, bubbles: true }),
    );
  };
  const click = (index: number, x: number, y: number) => {
    pointer('pointerdown', index, x, y);
    pointer('pointerup', index, x, y);
  };
  const doubleClick = (index: number, x: number, y: number) => {
    click(index, x, y);
    click(index, x, y);
    pointer('dblclick', index, x, y);
  };
  /** 组件面板拿着线条、矩形在这一页上松手（见 `componentCarry`） */
  const drop = (shape: 'line' | 'rect', index: number) => {
    const { clientX, clientY } = client(index, 50, 100);
    return controller.carryDrop({ type: 'shape', shape }, { x: clientX, y: clientY }, false);
  };
  const request = () => store.getState().permissionRequest;
  /** 权限密码输对了：限制去掉，问的那一步接着做（和外壳一样） */
  const unlock = () => {
    const resume = request()?.resume;
    store.getState().setProtection('doc', {});
    store.getState().clearPermissionRequest();
    resume?.();
  };
  const status = () => store.getState().statusMessage;
  const textarea = () => container.querySelector('textarea.mg-canvas-text-edit');
  return {
    controller,
    store,
    editor,
    pointer,
    click,
    doubleClick,
    drop,
    request,
    unlock,
    status,
    textarea,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('不许修改的文档在画布上', () => {
  it('双击文字弹密码框，输对了接着改这一个', () => {
    const { controller, doubleClick, request, unlock, textarea } = mount(NO_MODIFY);
    try {
      doubleClick(0, 40, 160);
      expect(request()).toMatchObject({ documentId: 'doc', need: 'modify' });
      expect(textarea()).toBeNull();
      unlock();
      expect(textarea()).not.toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('双击内容组、按填写顺序点格子：弹密码框，输对了接着拆开、编号', () => {
    const { controller, editor, doubleClick, request, unlock } = mount(NO_MODIFY);
    try {
      doubleClick(0, 40, 75);
      expect(request()?.need).toBe('modify');
      expect(editor.explodeForm).not.toHaveBeenCalled();
      unlock();
      expect(editor.explodeForm.mock.calls.map((call) => call[0])).toEqual(['p0-group']);
    } finally {
      controller.dispose();
    }
    const order = mount(NO_MODIFY);
    try {
      // 页上没有套打底图时菜单开不了这个模式，直接打开
      order.store.getState().setTabOrderMode('doc', true);
      order.click(0, 40, 160);
      expect(order.request()?.need).toBe('modify');
      expect(order.editor.setTabOrder).not.toHaveBeenCalled();
      order.unlock();
      expect(order.editor.setTabOrder).toHaveBeenCalledWith(0, ['p0-field']);
    } finally {
      order.controller.dispose();
    }
  });

  it('拖动、悬停不弹，拖不动；微移在状态栏说原因', () => {
    const { controller, store, editor, pointer, request, status } = mount(NO_MODIFY);
    try {
      pointer('pointermove', 0, 120, 40);
      store.getState().setSelection('doc', ['p0-line']);
      pointer('pointerdown', 0, 120, 40);
      pointer('pointermove', 0, 150, 90);
      pointer('pointerup', 0, 150, 90);
      expect(editor.transformObjects).not.toHaveBeenCalled();
      expect(request()).toBeNull();
      controller.runCommand('edit.nudgeRight');
      expect(status()).toMatchObject({ text: t.permission.modify, tone: 'warning' });
      expect(editor.transformObjects).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('文字工具在页面上按下：弹密码框，输对了在按下的地方新建', () => {
    const { controller, store, pointer, click, request, unlock, textarea } = mount(NO_MODIFY);
    try {
      store.getState().setTool('text');
      pointer('pointermove', 1, 50, 100);
      click(1, 50, 100);
      expect(request()?.need).toBe('modify');
      expect(textarea()).toBeNull();
      unlock();
      expect(textarea()).not.toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('形状工具、裁剪工具按下：只弹密码框，什么也不画、不裁', () => {
    const { controller, store, editor, pointer, request } = mount(NO_MODIFY);
    try {
      for (const [tool, need] of [
        ['shape', 'modify'],
        ['crop', 'assemble'],
      ] as const) {
        store.getState().setTool(tool);
        pointer('pointerdown', 1, 50, 100);
        pointer('pointermove', 1, 120, 140);
        pointer('pointerup', 1, 120, 140);
        expect(request()?.need).toBe(need);
        store.getState().clearPermissionRequest();
      }
      expect(editor.insertShape).not.toHaveBeenCalled();
      expect(editor.cropPage).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });

  it('选好组件点页面、从面板拖过来松手：都弹密码框，输对了接着放在点的地方', () => {
    const { controller, store, editor, click, drop, request, unlock } = mount(NO_MODIFY);
    try {
      expect(drop('rect', 1)).toBe('placed');
      expect(request()?.need).toBe('modify');
      expect(editor.insertShape).not.toHaveBeenCalled();
      unlock();
      expect(editor.insertShape).toHaveBeenCalledTimes(1);
      expect(editor.insertShape.mock.calls[0]![0]).toBe(1);
      store.getState().setProtection('doc', { permissions: NO_MODIFY });

      store.getState().setPlacing('text');
      click(1, 50, 100);
      expect(request()?.need).toBe('modify');
      expect(editor.placeComponent).not.toHaveBeenCalled();
      unlock();
      expect(editor.placeComponent).toHaveBeenCalledTimes(1);
      expect(editor.placeComponent.mock.calls[0]![0]).toBe(1);
      expect(store.getState().placing).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('输密码期间那一页没了：接着放的那一步不做', () => {
    const { controller, store, editor, click, unlock } = mount(NO_MODIFY);
    try {
      store.getState().setPlacing('text');
      click(1, 50, 100);
      const { snapshot } = store.getState().documents.doc!;
      store.getState().updateSnapshot('doc', { ...snapshot, pages: [snapshot.pages[0]!] });
      unlock();
      expect(editor.placeComponent).not.toHaveBeenCalled();
    } finally {
      controller.dispose();
    }
  });
});

describe('只限制了一样时别的照常', () => {
  it('不许复制：复制弹密码框，输对了接着复制；编辑框里原有的文字复制不出去', () => {
    const { controller, store, editor, doubleClick, request, unlock, status, textarea } =
      mount(NO_COPY);
    try {
      doubleClick(0, 40, 160);
      expect(request()).toBeNull();
      const copied = new Event('copy', { bubbles: true, cancelable: true });
      textarea()!.dispatchEvent(copied);
      expect(copied.defaultPrevented).toBe(true);
      expect(status()?.text).toBe(t.permission.copy);
      controller.commitTextEdit();

      store.getState().setSelection('doc', ['p0-line']);
      controller.copySelection(() => true);
      expect(request()?.need).toBe('copy');
      expect(editor.copyObjects).not.toHaveBeenCalled();
      unlock();
      expect(editor.copyObjects).toHaveBeenCalledTimes(1);
      expect(editor.copyObjects.mock.calls[0]![0]).toEqual(['p0-line']);
    } finally {
      controller.dispose();
    }
  });

  it('只不许打印的文档：画、拖、双击改字都不问', () => {
    const { controller, store, editor, pointer, doubleClick, request, textarea } = mount(NO_PRINT);
    try {
      store.getState().setTool('shape');
      pointer('pointerdown', 1, 50, 100);
      pointer('pointermove', 1, 120, 140);
      pointer('pointerup', 1, 120, 140);
      expect(editor.insertShape).toHaveBeenCalledTimes(1);
      store.getState().setTool('select');
      doubleClick(0, 40, 160);
      expect(textarea()).not.toBeNull();
      expect(request()).toBeNull();
    } finally {
      controller.dispose();
    }
  });
});
