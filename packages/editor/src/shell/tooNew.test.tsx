// @vitest-environment jsdom
// 更新版本的软件做的组件（《文件私有数据格式规范》第 8 节）：各个改参数的入口都灰着、写原因，图层面板画小锁。接着假
// 引擎走一遍。
import { METHOD } from '@magpdf/protocol';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { componentDefaults } from '../document/components';
import { findObject, editorStore } from '../store/editorStore';
import { paintTarget } from '../store/paint';
import { regenerateOffer } from '../store/regenerate';
import { EngineSession } from '../engine/engineSession';
import { FakeEngine } from '../engine/fakeEngine';
import type { FakeObject, FakePage } from '../engine/fakeEngine';
import { t } from '../i18n';
import { EditorHostContext } from './editorHost';
import type { EditorHost } from './editorHost';
import { CharacterPanel } from './panels/CharacterPanel';
import { ColorPanel } from './panels/ColorPanel';
import { FillPanel } from './panels/FillPanel';
import { LayersPanel } from './panels/LayersPanel';
import { ParagraphPanel } from './panels/ParagraphPanel';
import { PropertiesPanel } from './panels/PropertiesPanel';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const ID = 'engine-1';
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let session: EngineSession | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  session?.dispose();
  act(() => {
    editorStore.getState().closeDocument(ID);
    editorStore.getState().setStatusMessage(null);
  });
  root = null;
  container = null;
  session = null;
});

/** 第 1 页：套打底图，上面一个太新的有框“文本”组件（字段“收货人”）和一个太新的二维码。 */
function pages(): FakePage[] {
  const backdrop: FakeObject = { id: 1, kind: 'image', bbox: [0, 0, 300, 440], backdrop: true };
  const text: FakeObject = {
    id: 2,
    kind: 'text',
    bbox: [20, 340, 170, 370],
    comp: {
      type: 'text',
      params: {
        ...componentDefaults('text'),
        content: '张三',
        extra: { boxWidth: 150, boxHeight: 30 },
      },
      field: { name: '收货人' },
      tooNew: true,
    },
  };
  const qr: FakeObject = {
    id: 3,
    kind: 'path',
    bbox: [20, 200, 100, 280],
    comp: { type: 'qr', params: componentDefaults('qr'), tooNew: true },
  };
  return [
    {
      pageId: 20,
      width: 300,
      height: 440,
      rotate: 0,
      cropBox: [0, 0, 300, 440],
      objects: [backdrop, text, qr],
    },
  ];
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 接上假引擎，选中 `selection`。 */
async function attach(selection: readonly string[] = []) {
  const engine = new FakeEngine();
  const info = engine.open('订舱单.pdf', pages());
  session = new EngineSession({
    transport: engine.transport,
    store: editorStore,
    pickDocument: () => Promise.resolve(null),
    listDocuments: () => Promise.resolve([info]),
  });
  await act(async () => {
    await session!.attach();
    await flush();
  });
  act(() => editorStore.getState().setSelection(ID, selection));
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: (id) => session!.documentEditor(id),
    onNotice: () => () => undefined,
  };
  const render = async (panel: ReactNode) => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <ShellContext.Provider value={{ run: vi.fn(() => true) } as unknown as ShellCommands}>
          <EditorHostContext.Provider value={host}>{panel}</EditorHostContext.Provider>
        </ShellContext.Provider>,
      );
      await flush();
    });
    return container;
  };
  return { engine, host, render };
}

const doc = () => editorStore.getState().documents[ID]!;
const TEXT = 'p0-2';
const QR = 'p0-3';

describe('太新的组件', () => {
  it('对象列表里带上 tooNew；引擎拒绝改参数，状态栏写原因，文档不变', async () => {
    const { engine } = await attach();
    expect(findObject(doc(), TEXT)!.object.component).toMatchObject({ tooNew: true });
    const version = doc().snapshot.version;
    const failed = vi.fn<(message: string) => void>();
    await act(async () => {
      session!.documentEditor(ID)!.updateComponent(TEXT, { content: '李四' }, { failed });
      await flush();
    });
    expect(engine.transport.sent(METHOD.COMP_UPDATE)).toHaveLength(1);
    expect(failed).toHaveBeenCalledWith(expect.stringContaining('更新版本'));
    expect(doc().snapshot.version).toBe(version);
    expect(findObject(doc(), TEXT)!.object.component!.values.content).toBe('张三');
  });

  it('属性面板：组件参数上面写原因，参数全部只读，字段名称、位置照常能改', async () => {
    const { render } = await attach([TEXT]);
    const view = await render(<PropertiesPanel />);
    const notice = view.querySelector('.mg-comp-outdated')!;
    expect(notice.textContent).toContain(t.properties.tooNew);
    // 字段名称那一节用的是同一种排版，按里面的输入框认组件参数
    const form = view.querySelector('[id^="mg-comp-"]')!.closest('.mg-params-form')!;
    const controls = [
      ...form.querySelectorAll<HTMLInputElement>('input, select, textarea, button'),
    ];
    expect(controls.length).toBeGreaterThan(3);
    expect(controls.every((each) => each.disabled)).toBe(true);
    // 原因写在组件参数上面
    expect(notice.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(view.querySelector<HTMLInputElement>('#mg-field-name')!.disabled).toBe(false);
    const x = view.querySelector<HTMLInputElement>('.mg-transform-grid input')!;
    expect(x.disabled).toBe(false);
  });

  it('字符面板、段落面板：控件灰着，写同一句原因', async () => {
    const { render } = await attach([TEXT]);
    const character = await render(<CharacterPanel />);
    expect(character.querySelector('.mg-props-readonly')!.textContent).toContain(
      t.properties.tooNew,
    );
    const fields = [...character.querySelectorAll<HTMLInputElement>('input, button')];
    expect(fields.filter((each) => !each.disabled)).toEqual([]);
    expect(fields.some((each) => each.title === t.properties.tooNew)).toBe(true);
    act(() => root!.unmount());
    character.remove();

    const paragraph = await render(<ParagraphPanel />);
    expect(paragraph.querySelector('.mg-props-readonly')!.textContent).toContain(
      t.properties.tooNew,
    );
    const controls = [...paragraph.querySelectorAll<HTMLInputElement>('input, button')];
    expect(controls.filter((each) => !each.disabled)).toEqual([]);
  });

  it('颜色面板：改不了颜色，写原因；取色、点文档颜色走的同一个判断也不做', async () => {
    const { render } = await attach([TEXT]);
    const view = await render(<ColorPanel />);
    expect(view.querySelector('.mg-colors-blocked')!.textContent).toBe(t.properties.tooNew);
    const chip = view.querySelector<HTMLButtonElement>('.mg-colors-chip')!;
    expect(chip.title).toBe(t.properties.tooNew);
    expect(paintTarget(doc().snapshot, [TEXT])).toEqual({
      kind: 'refused',
      reason: t.properties.tooNew,
    });
  });

  it('填写面板：那一项只读，写原因', async () => {
    const { render } = await attach();
    const view = await render(<FillPanel />);
    const item = view.querySelector('.mg-fill-item')!;
    const control = item.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-fill-key]')!;
    expect(control.readOnly).toBe(true);
    expect(item.querySelector('.mg-props-readonly')!.textContent).toContain(t.properties.tooNew);
  });

  it('图层面板：行末尾画小锁，悬停和读屏是“需要更新软件才能修改”；不出“按参数重新生成”', async () => {
    const { render } = await attach();
    const view = await render(<LayersPanel />);
    const marks = [...view.querySelectorAll('.mg-layer-mark.mg-too-new')];
    expect(marks).toHaveLength(2);
    expect(marks[0]!.querySelector('title')!.textContent).toBe(t.layers.tooNew);
    expect(marks[0]!.getAttribute('role')).toBe('img');
    expect(regenerateOffer(doc(), [TEXT])).toBeNull();
    expect(regenerateOffer(doc(), [QR])).toBeNull();
  });
});
