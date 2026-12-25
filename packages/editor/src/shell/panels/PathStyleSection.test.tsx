// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  DocumentEditor,
  EditFeedback,
  PathStylePatch,
  StyleInfo,
} from '../../document/documentEditor';
import type { PageObject, PageSnapshot } from '../../document/types';
import { t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { PropertiesPanel } from './PropertiesPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let version = 0;

const box = { x: 72, y: 72, width: 144, height: 72 };
const path = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: box,
  ...extra,
});

beforeEach(() => {
  version = 0;
  editorStore.getState().openDocument({
    id: 'style-doc',
    name: '测试.pdf',
    dirty: false,
    version,
    pages: [{ index: 0, width: 600, height: 800, objects: [] }],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument('style-doc');
  editorStore.getState().setStatusMessage(null);
});

/** 页上放这些对象并全部选中。 */
function select(objects: readonly PageObject[], page: Partial<PageSnapshot> = {}) {
  act(() => {
    const state = editorStore.getState();
    const snapshot = state.documents['style-doc']!.snapshot;
    state.updateSnapshot('style-doc', {
      ...snapshot,
      pages: [{ ...snapshot.pages[0]!, ...page, objects: [...objects] }],
    });
    state.setSelection(
      'style-doc',
      objects.map((o) => o.id),
    );
  });
}

/** 假的修改入口：样子记在表里，改了记下命令、照着改表（`reject` 时拒绝）。 */
function withStyles(styles: Record<string, StyleInfo>, options: { reject?: string } = {}) {
  const fills: [readonly string[], string][] = [];
  const patches: [readonly string[], PathStylePatch][] = [];
  const finish = (feedback: EditFeedback | undefined, change: () => void) => {
    if (options.reject) {
      feedback?.failed(options.reject);
      return;
    }
    change();
    feedback?.done?.();
  };
  const editor = {
    readStyle: (id: string) => Promise.resolve(styles[id]!),
    readStyles: (ids: readonly string[]) => Promise.resolve(ids.map((id) => ({ ...styles[id]! }))),
    setFill: (ids: readonly string[], color: string, feedback?: EditFeedback) => {
      fills.push([ids, color]);
      finish(feedback, () => {
        for (const id of ids) styles[id] = { ...styles[id]!, fill: color };
      });
    },
    setPathStyle: (ids: readonly string[], patch: PathStylePatch, feedback?: EditFeedback) => {
      patches.push([ids, patch]);
      finish(feedback, () => {
        for (const id of ids) {
          const style = styles[id]!;
          if ('noFill' in patch) styles[id] = { ...style, fill: null };
          else if ('noStroke' in patch) styles[id] = { ...style, stroke: null };
          else styles[id] = { ...style, ...patch };
        }
      });
    },
  } as unknown as DocumentEditor;
  const host = { documentEditor: () => editor } as unknown as EditorHost;
  return { host, fills, patches, styles };
}

async function render(host: EditorHost): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <PropertiesPanel />
      </EditorHostContext.Provider>,
    ),
  );
  return container;
}

/** 文档版本变了（改过、撤销了），面板重新读。 */
async function bumpVersion() {
  await act(async () => {
    const state = editorStore.getState();
    const snapshot = state.documents['style-doc']!.snapshot;
    state.updateSnapshot('style-doc', { ...snapshot, version: ++version });
  });
}

const input = (view: HTMLElement, label: string) =>
  view.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const toggle = (view: HTMLElement, label: string) =>
  view.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const dash = (view: HTMLElement) =>
  view.querySelector<HTMLSelectElement>(`select[aria-label="${t.shapes.dash}"]`)!;
const section = (view: HTMLElement) =>
  [...view.querySelectorAll('.mg-property-section')].find(
    (node) => node.querySelector('h3')?.textContent === t.properties.appearance,
  );

function type(element: HTMLInputElement, value: string, key = 'Enter') {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

function choose(element: HTMLSelectElement, value: string) {
  act(() => {
    element.value = value;
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const stroked = (patch: Partial<StyleInfo> = {}): StyleInfo => ({
  fill: null,
  stroke: '#000000',
  lineWidth: 1,
  dash: 'solid',
  opacity: 1,
  ...patch,
});

describe('属性面板：路径外观', () => {
  it('一个路径：读出填充、描边、线宽、线型、不透明度，改哪样发哪样，面板马上显示新值', async () => {
    const { host, fills, patches } = withStyles({ a: stroked({ fill: '#cc3333', opacity: 0.5 }) });
    select([path('a')]);
    const view = await render(host);
    expect(input(view, t.properties.fill).value).toBe('#cc3333');
    expect(input(view, t.properties.stroke).value).toBe('#000000');
    expect(input(view, t.shapes.lineWidth).value).toBe('1');
    expect(dash(view).value).toBe('solid');
    expect(input(view, t.shapes.opacity).value).toBe('50');

    type(input(view, t.properties.stroke), '1A6FD0');
    type(input(view, t.shapes.lineWidth), '2.5');
    choose(dash(view), 'dotted');
    type(input(view, t.shapes.opacity), '80');
    type(input(view, t.properties.fill), '#00FF00');
    expect(patches).toEqual([
      [['a'], { stroke: '#1a6fd0' }],
      [['a'], { lineWidth: 2.5 }],
      [['a'], { dash: 'dotted' }],
      [['a'], { opacity: 0.8 }],
    ]);
    expect(fills).toEqual([[['a'], '#00ff00']]);
    expect(input(view, t.properties.stroke).value).toBe('#1a6fd0');
    expect(input(view, t.shapes.lineWidth).value).toBe('2.5');
    expect(dash(view).value).toBe('dotted');
  });

  it('“无”：填充和描边不能两样都无；再按一下换回形状工具的颜色', async () => {
    const { host, patches, fills } = withStyles({ a: stroked({ fill: '#cc3333' }) });
    select([path('a')]);
    const view = await render(host);
    act(() => toggle(view, t.shapes.noStroke).click());
    expect(patches).toEqual([[['a'], { noStroke: true }]]);
    expect(toggle(view, t.shapes.noStroke).getAttribute('aria-pressed')).toBe('true');
    expect(input(view, t.properties.stroke).value).toBe('');
    // 没有描边了：填充不能再去掉，线宽、线型改不了
    expect(toggle(view, t.shapes.noFill).disabled).toBe(true);
    expect(toggle(view, t.shapes.noFill).title).toBe(t.shapes.needPaint);
    expect(input(view, t.shapes.lineWidth).disabled).toBe(true);
    expect(dash(view).disabled).toBe(true);
    // 灰着说原因
    expect([input(view, t.shapes.lineWidth).title, dash(view).title]).toEqual([
      t.shapes.strokeFirst,
      t.shapes.strokeFirst,
    ]);
    await bumpVersion();
    act(() => toggle(view, t.shapes.noStroke).click());
    expect(patches.at(-1)).toEqual([['a'], { stroke: '#000000' }]);
    await bumpVersion();
    act(() => toggle(view, t.shapes.noFill).click());
    expect(patches.at(-1)).toEqual([['a'], { noFill: true }]);
    await bumpVersion();
    act(() => toggle(view, t.shapes.noFill).click());
    expect(fills.at(-1)).toEqual([['a'], '#ffffff']);
  });

  it('多选路径：值一样的照显示，不一样的空着；改了一起改，线宽只给有描边的', async () => {
    const { host, patches, fills } = withStyles({
      a: stroked({ lineWidth: 2 }),
      b: { fill: '#ff0000', stroke: null, opacity: 1 },
      c: stroked({ fill: '#ff0000', lineWidth: 3, dash: 'dashed' }),
    });
    select([path('a'), path('b'), path('c')]);
    const view = await render(host);
    expect(view.textContent).toContain(t.properties.multiSelection.replace('{n}', '3'));
    expect(input(view, t.properties.fill).value).toBe('');
    expect(input(view, t.properties.stroke).value).toBe('');
    expect(input(view, t.shapes.lineWidth).value).toBe('');
    expect(dash(view).value).toBe('');
    expect(input(view, t.shapes.opacity).value).toBe('100');
    // 有一个没填充、有一个没描边：两样都不能去掉
    expect(toggle(view, t.shapes.noFill).disabled).toBe(true);
    expect(toggle(view, t.shapes.noStroke).disabled).toBe(true);

    type(input(view, t.shapes.lineWidth), '4');
    choose(dash(view), 'solid');
    expect(patches).toEqual([
      [['a', 'c'], { lineWidth: 4 }],
      [['a', 'c'], { dash: 'solid' }],
    ]);
    type(input(view, t.properties.fill), '#0000ff');
    expect(fills).toEqual([[['a', 'b', 'c'], '#0000ff']]);
    expect(input(view, t.shapes.lineWidth).value).toBe('4');
  });

  it('文件里别的虚线：下拉框里显示“自定义”，选别的才改', async () => {
    const { host, patches } = withStyles({ a: stroked({ dash: 'custom' }) });
    select([path('a')]);
    const view = await render(host);
    expect(dash(view).value).toBe('custom');
    expect([...dash(view).options].map((o) => o.textContent)).toContain(t.shapes.dashes.custom);
    choose(dash(view), 'dashed');
    expect(patches).toEqual([[['a'], { dash: 'dashed' }]]);
    expect([...dash(view).options].map((o) => o.textContent)).not.toContain(t.shapes.dashes.custom);
  });

  it('写错的线宽、不透明度标红，不发', async () => {
    const { host, patches } = withStyles({ a: stroked() });
    select([path('a')]);
    const view = await render(host);
    type(input(view, t.shapes.lineWidth), '60');
    expect(view.querySelector('[role="alert"]')?.textContent).toContain('0.1');
    type(input(view, t.shapes.opacity), '120');
    expect(patches).toEqual([]);
  });

  it('引擎不收时状态栏说原因，读回原来的值', async () => {
    const { host } = withStyles({ a: stroked() }, { reject: '这个路径改不了' });
    select([path('a')]);
    const view = await render(host);
    await act(async () => type(input(view, t.shapes.lineWidth), '5'));
    expect(editorStore.getState().statusMessage).toMatchObject({
      text: '这个路径改不了',
      tone: 'warning',
    });
    expect(input(view, t.shapes.lineWidth).value).toBe('1');
  });

  it('只能叠加内容的页上原有的路径改不了', async () => {
    const { host } = withStyles({ a: stroked() });
    select([path('a')], { overlayOnly: { reason: '测试' } });
    const view = await render(host);
    expect(input(view, t.properties.stroke).disabled).toBe(true);
    expect(input(view, t.shapes.lineWidth).disabled).toBe(true);
    expect(input(view, t.shapes.opacity).disabled).toBe(true);
    expect(dash(view).disabled).toBe(true);
  });

  it('里面有别的对象、组件、一个颜色也没有的路径：没有这一节', async () => {
    const { host } = withStyles({ a: stroked(), n: { fill: null, stroke: null } });
    select([path('a'), path('i', { type: 'image' })]);
    let view = await render(host);
    expect(section(view)).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();

    select([path('n')]);
    view = await render(host);
    expect(section(view)).toBeUndefined();
  });
});
