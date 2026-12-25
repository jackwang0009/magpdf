// @vitest-environment jsdom
import type { BlendMode } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DocumentEditor, EditFeedback, StyleInfo } from '../../document/documentEditor';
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

const object = (id: string, type: PageObject['type']): PageObject => ({
  id,
  type,
  name: id,
  bbox: { x: 72, y: 72, width: 144, height: 72 },
});

beforeEach(() => {
  editorStore.getState().openDocument({
    id: 'blend-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: [] }],
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument('blend-doc');
  editorStore.getState().setStatusMessage(null);
});

/** 页上放这些对象并全部选中。 */
function select(objects: readonly PageObject[], page: Partial<PageSnapshot> = {}) {
  act(() => {
    const state = editorStore.getState();
    const snapshot = state.documents['blend-doc']!.snapshot;
    state.updateSnapshot('blend-doc', {
      ...snapshot,
      pages: [{ ...snapshot.pages[0]!, ...page, objects: [...objects] }],
    });
    state.setSelection(
      'blend-doc',
      objects.map((o) => o.id),
    );
  });
}

/** 假的修改入口：样子记在表里，`reject` 时改混合模式不收。 */
function withStyles(styles: Record<string, StyleInfo>, options: { reject?: string } = {}) {
  const sent: [readonly string[], BlendMode][] = [];
  const editor = {
    readStyle: (id: string) => Promise.resolve(styles[id]!),
    readStyles: (ids: readonly string[]) => Promise.resolve(ids.map((id) => ({ ...styles[id]! }))),
    readText: () => Promise.resolve(null),
    setFill: () => undefined,
    setPathStyle: () => undefined,
    setBlendMode: (ids: readonly string[], mode: BlendMode, feedback?: EditFeedback) => {
      sent.push([ids, mode]);
      if (options.reject) {
        feedback?.failed(options.reject);
        return;
      }
      for (const id of ids) styles[id] = { ...styles[id]!, blendMode: mode };
      feedback?.done?.();
    },
  } as unknown as DocumentEditor;
  const host = { documentEditor: () => editor } as unknown as EditorHost;
  return { host, sent };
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

const style = (blendMode?: BlendMode, extra: Partial<StyleInfo> = {}): StyleInfo => ({
  fill: '#cc3333',
  stroke: null,
  ...(blendMode ? { blendMode } : {}),
  ...extra,
});

const blendSelects = (view: HTMLElement) => [
  ...view.querySelectorAll<HTMLSelectElement>(`select[aria-label="${t.blendModes.label}"]`),
];
const blendSelect = (view: HTMLElement) => blendSelects(view)[0]!;
const sectionOf = (element: Element) => element.closest('.mg-property-section');

async function choose(element: HTMLSelectElement, value: string) {
  await act(async () => {
    element.value = value;
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('属性面板：混合模式', () => {
  it('路径：排在“外观”里，16 种，正常在最前，别的按组；选了发一次，马上显示新值', async () => {
    const { host, sent } = withStyles({ a: style('normal', { opacity: 1 }) });
    select([object('a', 'path')]);
    const view = await render(host);
    expect(blendSelects(view)).toHaveLength(1);
    const select_ = blendSelect(view);
    expect(sectionOf(select_)?.querySelector('h3')?.textContent).toBe(t.properties.appearance);
    expect(select_.options).toHaveLength(16);
    expect(select_.options[0]!.textContent).toBe(t.blendModes.names.normal);
    expect([...select_.querySelectorAll('optgroup')].map((group) => group.label)).toEqual(
      Object.values(t.blendModes.groups),
    );
    expect(select_.value).toBe('normal');
    await choose(select_, 'multiply');
    expect(sent).toEqual([[['a'], 'multiply']]);
    expect(blendSelect(view).value).toBe('multiply');
  });

  it('文字、图像、内容组、路径混着选：单独一节“外观”；值不一样时显示“（多种）”，选一个一起改', async () => {
    const { host, sent } = withStyles({
      a: style('normal'),
      t: style('screen'),
      i: style('normal'),
      f: style('normal'),
    });
    select([object('a', 'path'), object('t', 'text'), object('i', 'image'), object('f', 'form')]);
    const view = await render(host);
    const select_ = blendSelect(view);
    expect(sectionOf(select_)?.querySelector('h3')?.textContent).toBe(t.properties.appearance);
    expect(select_.selectedOptions[0]!.textContent).toBe(t.blendModes.mixed);
    await choose(select_, 'darken');
    expect(sent).toEqual([[['a', 't', 'i', 'f'], 'darken']]);
    expect(blendSelect(view).value).toBe('darken');
  });

  it('单个文字对象：有这一行；里面有引擎不给混合模式的（印章）时没有', async () => {
    const { host } = withStyles({ t: style('normal'), s: style() });
    select([object('t', 'text')]);
    let view = await render(host);
    expect(blendSelects(view)).toHaveLength(1);
    act(() => root?.unmount());
    container?.remove();

    select([object('t', 'text'), object('s', 'image')]);
    view = await render(host);
    expect(blendSelects(view)).toHaveLength(0);
  });

  it('不能改的（只能添加内容的页上原有的）：灰着，悬停写原因', async () => {
    const { host } = withStyles({ t: style('normal'), a: style('normal', { opacity: 1 }) });
    select([object('t', 'text')], { overlayOnly: { reason: '测试' } });
    let view = await render(host);
    expect(blendSelect(view).disabled).toBe(true);
    expect(blendSelect(view).title).not.toBe('');
    act(() => root?.unmount());
    container?.remove();

    select([object('a', 'path')], { overlayOnly: { reason: '测试' } });
    view = await render(host);
    expect(blendSelect(view).disabled).toBe(true);
    expect(blendSelect(view).title).not.toBe('');
  });

  it('引擎不收：退回原来的，原因写进状态栏', async () => {
    const { host } = withStyles({ i: style('normal') }, { reject: '改不了' });
    select([object('i', 'image')]);
    const view = await render(host);
    await choose(blendSelect(view), 'multiply');
    expect(editorStore.getState().statusMessage?.text).toBe('改不了');
    expect(blendSelect(view).value).toBe('normal');
  });
});
