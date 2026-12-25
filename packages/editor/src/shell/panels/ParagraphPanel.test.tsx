// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COMPONENT_DEFAULTS, checkComponent, mockComponentObject } from '../../document/components';
import type { ComponentValues } from '../../document/components';
import type { DocumentEditor, EditFeedback } from '../../document/documentEditor';
import type { PageObject, PageSnapshot } from '../../document/types';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { ParagraphPanel } from './ParagraphPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const DOC = 'para-doc';
let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  editorStore.getState().openDocument({
    id: DOC,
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
  const state = editorStore.getState();
  state.closeDocument(DOC);
  state.setTool('select');
  state.setTextStyle({ align: 'left', lineHeight: 1.2, indent: 0 });
  state.setStatusMessage(null);
});

// ---- 摆东西 ----

function textComponent(values: Partial<ComponentValues> = {}, id = 'c1'): PageObject {
  return mockComponentObject(
    id,
    'text',
    { ...COMPONENT_DEFAULTS.text, content: 'BL NO. 0042\n第二行', size: 20, ...values },
    { x: 100, y: 200 },
  );
}

const textObject: PageObject = {
  id: 't1',
  type: 'text',
  name: '文字',
  bbox: { x: 100, y: 300, width: 120, height: 14 },
  appearance: { kind: 'text', text: 'BL NO. 0042', fontSize: 12, color: '#112233' },
};

function put(
  objects: readonly PageObject[],
  options: { selected?: readonly string[]; page?: Partial<PageSnapshot> } = {},
) {
  act(() => {
    const state = editorStore.getState();
    const snapshot = state.documents[DOC]!.snapshot;
    state.updateSnapshot(DOC, {
      ...snapshot,
      pages: [{ ...snapshot.pages[0]!, ...options.page, objects: [...objects] }],
    });
    state.setSelection(DOC, options.selected ?? [objects[0]!.id]);
  });
}

/** 宿主给的修改入口：记下 comp.update 和它的回调，由测试决定什么时候答复。 */
function engine() {
  const updates: { id: string; values: Partial<ComponentValues>; feedback?: EditFeedback }[] = [];
  const editor: DocumentEditor = {
    transformObjects: () => undefined,
    deleteObjects: () => undefined,
    placeComponent: () => undefined,
    updateComponent: (id, values, feedback) =>
      updates.push({ id, values, ...(feedback ? { feedback } : {}) }),
    readText: () => Promise.resolve(null),
    setText: () => undefined,
    readStyle: () => Promise.resolve({ fill: null, stroke: null }),
    setFill: () => undefined,
    reorder: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    jumpHistory: () => undefined,
  };
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
  };
  return { host, updates };
}

async function render(host: EditorHost | null = null): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <ParagraphPanel />
      </EditorHostContext.Provider>,
    ),
  );
  return container;
}

const byLabel = (label: string) =>
  container!.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const lineHeight = () => byLabel(t.paragraph.lineHeight) as HTMLInputElement;
const indent = () => byLabel(t.paragraph.indent) as HTMLInputElement;
const align = (label: string) => byLabel(label) as HTMLButtonElement;
const pressed = (label: string) => align(label).getAttribute('aria-pressed');
/** 提示行是“图标 + 空格 + 文字”，只比文字。 */
const alerts = () =>
  [...container!.querySelectorAll('[role="alert"]')].map((e) => e.textContent?.trim());
const status = () => editorStore.getState().statusMessage;

function type(box: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(box, value);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function press(box: HTMLElement, key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  act(() => box.dispatchEvent(event));
  return event;
}

const click = (label: string) => act(() => align(label).click());

// ======================================================================

describe('段落面板：现在对着什么', () => {
  it('什么也没选：只有一句提示；选了不止一个：提示选一个；选了条码：和什么也没选一样', async () => {
    await render();
    expect(container!.textContent).toContain(t.paragraph.hint);
    expect(container!.querySelector('input, button')).toBeNull();

    put([textComponent(), textObject], { selected: ['c1', 't1'] });
    expect(container!.textContent).toContain(t.paragraph.multiple);

    const barcode = mockComponentObject('b1', 'code128', COMPONENT_DEFAULTS.code128, {
      x: 10,
      y: 10,
    });
    put([barcode]);
    expect(container!.textContent).toContain(t.paragraph.hint);
  });

  it('选中文本组件、选中原有文字、文字工具开着什么也没选：三种标题', async () => {
    put([textComponent(), textObject], { selected: ['c1'] });
    await render();
    expect(container!.textContent).toContain(t.paragraph.caption.component);
    act(() => editorStore.getState().setSelection(DOC, ['t1']));
    expect(container!.textContent).toContain(t.paragraph.caption.text);
    act(() => editorStore.getState().setSelection(DOC, []));
    act(() => editorStore.getState().setTool('text'));
    expect(container!.textContent).toContain(t.paragraph.caption.newText);
  });

  it('选中原有文字：首行缩进框也灰着、是空的', async () => {
    put([textObject]);
    await render(engine().host);
    expect([indent().disabled, indent().value]).toEqual([true, '']);
    expect(t.paragraph.textObject).toContain('首行缩进');
  });

  it('选中原有文字：控件置灰，三个对齐都不亮，行距框是空的，说明暂时不能改', async () => {
    put([textObject]);
    await render(engine().host);
    expect(align(t.paragraph.alignLeft).disabled).toBe(true);
    expect(align(t.paragraph.alignCenter).disabled).toBe(true);
    expect(align(t.paragraph.alignRight).disabled).toBe(true);
    expect(pressed(t.paragraph.alignLeft)).toBe('false');
    expect(lineHeight().disabled).toBe(true);
    expect(lineHeight().value).toBe('');
    expect(container!.textContent).toContain(t.paragraph.textObject);
    expect(align(t.paragraph.alignLeft).title).toBe(t.paragraph.textObject);
    // 灰着的框自己也说原因（悬停、读屏）
    expect([lineHeight().title, indent().title]).toEqual([
      t.paragraph.textObject,
      t.paragraph.textObject,
    ]);
  });
});

describe('段落面板：新建文字的对齐和行距（文字工具、什么也没选）', () => {
  async function open() {
    act(() => editorStore.getState().setTool('text'));
    await render();
  }

  it('显示新建文字现在的对齐和行距，并说明多行时各行怎么对齐', async () => {
    act(() => editorStore.getState().setTextStyle({ align: 'right', lineHeight: 1.5 }));
    await open();
    expect(pressed(t.paragraph.alignRight)).toBe('true');
    expect(pressed(t.paragraph.alignLeft)).toBe('false');
    expect(lineHeight().value).toBe('1.5');
    expect(container!.textContent).toContain(t.paragraph.lineHeightUnit);
    expect(container!.textContent).toContain(t.paragraph.alignNote);
  });

  it('点对齐按钮：新建文字用它；点已经亮着的不重复改', async () => {
    await open();
    expect(pressed(t.paragraph.alignLeft)).toBe('true');
    click(t.paragraph.alignCenter);
    expect(editorStore.getState().textAlign).toBe('center');
    expect(pressed(t.paragraph.alignCenter)).toBe('true');
    expect(pressed(t.paragraph.alignLeft)).toBe('false');
    click(t.paragraph.alignRight);
    expect(editorStore.getState().textAlign).toBe('right');
  });

  it('行距：写的数在 0.8–3 里立刻生效；超出的不收，标红写原因，Esc 放弃', async () => {
    await open();
    type(lineHeight(), '1.5');
    expect(editorStore.getState().textLineHeight).toBe(1.5);
    type(lineHeight(), '0.5');
    expect(editorStore.getState().textLineHeight).toBe(1.5);
    expect(lineHeight().getAttribute('aria-invalid')).toBe('true');
    expect(alerts()).toEqual([format(t.paragraph.lineHeightRange, { min: 0.8, max: 3 })]);
    press(lineHeight(), 'Escape');
    expect(lineHeight().value).toBe('1.5');
    expect(alerts()).toEqual([]);
    type(lineHeight(), '3');
    expect(editorStore.getState().textLineHeight).toBe(3);
    type(lineHeight(), '3.1');
    expect(editorStore.getState().textLineHeight).toBe(3);
    type(lineHeight(), '');
    expect(alerts()).toHaveLength(1);
  });

  it('行距：上下键一次 0.1（1.2 加 0.1 是 1.3，不是 1.2999999999999998），到头不再动', async () => {
    await open();
    press(lineHeight(), 'ArrowUp');
    expect(editorStore.getState().textLineHeight).toBe(1.3);
    expect(lineHeight().value).toBe('1.3');
    press(lineHeight(), 'ArrowDown');
    press(lineHeight(), 'ArrowDown');
    expect(editorStore.getState().textLineHeight).toBe(1.1);
    act(() => editorStore.getState().setTextStyle({ lineHeight: 0.8 }));
    press(lineHeight(), 'ArrowDown');
    expect(editorStore.getState().textLineHeight).toBe(0.8);
  });

  it('控件都带 data-keeps-text-edit，点它们不会把编辑框里写了一半的字交掉', async () => {
    await open();
    expect(
      container!.querySelector('.mg-paragraph-form')!.hasAttribute('data-keeps-text-edit'),
    ).toBe(true);
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      align(t.paragraph.alignCenter).dispatchEvent(down);
    });
    expect(down.defaultPrevented).toBe(true);
  });
});

describe('段落面板：首行缩进', () => {
  const mm = (value: number) => (value * 72) / 25.4;

  it('新建文字：框里是 mm，写的数在 0–100 里立刻生效，上下键一次 1 mm；超出的标红写原因', async () => {
    act(() => editorStore.getState().setTool('text'));
    await render();
    expect(indent().value).toBe('0');
    type(indent(), '10');
    expect(editorStore.getState().textIndent).toBeCloseTo(mm(10), 9);
    press(indent(), 'ArrowUp');
    expect(indent().value).toBe('11');
    expect(editorStore.getState().textIndent).toBeCloseTo(mm(11), 9);
    type(indent(), '101');
    expect(editorStore.getState().textIndent).toBeCloseTo(mm(11), 9);
    expect(alerts()).toEqual([format(t.paragraph.indentRange, { max: 100 })]);
    press(indent(), 'Escape');
    type(indent(), '100');
    expect(editorStore.getState().textIndent).toBeCloseTo(mm(100), 9);
  });

  it('文本组件：pt 换成 mm 显示；回车发 { extra: { indent } }（pt）；没改不发，超出标红', async () => {
    const { host, updates } = engine();
    // 引擎读回来的 f32：10 mm
    put([textComponent({ extra: { indent: Math.fround(mm(10)) } })]);
    await render(host);
    expect(indent().value).toBe('10');
    type(indent(), '10');
    press(indent(), 'Enter');
    expect(updates).toEqual([]);
    type(indent(), '101');
    const problem = checkComponent('text', {
      ...textComponent().component!.values,
      extra: { ...textComponent().component!.values.extra, indent: mm(101) },
    });
    expect(alerts()).toEqual([problem!.message]);
    press(indent(), 'Escape');
    type(indent(), '7.5');
    press(indent(), 'Enter');
    expect(updates[0]!.values).toEqual({ extra: { indent: mm(7.5) } });
    expect(indent().value).toBe('7.5');
  });
});

describe('段落面板：选中“文本”组件', () => {
  it('显示组件参数里的对齐和行距；没给的用默认值（靠左、1.2）', async () => {
    put([textComponent({ extra: { align: 'center', lineHeight: 1.5 } })]);
    await render();
    expect(pressed(t.paragraph.alignCenter)).toBe('true');
    expect(lineHeight().value).toBe('1.5');

    const bare = mockComponentObject('c1', 'text', { content: 'BL', size: 20 }, { x: 100, y: 200 });
    put([bare]);
    expect(pressed(t.paragraph.alignLeft)).toBe('true');
    expect(lineHeight().value).toBe('1.2');
  });

  it('模拟文档：直接改 store 里组件的参数', async () => {
    put([textComponent()]);
    await render();
    click(t.paragraph.alignRight);
    type(lineHeight(), '2');
    press(lineHeight(), 'Enter');
    const values = () =>
      editorStore.getState().documents[DOC]!.snapshot.pages[0]!.objects[0]!.component!.values;
    expect(values().extra).toMatchObject({ align: 'right', lineHeight: 2 });
    expect(editorStore.getState().documents[DOC]!.history.at(-1)).toBe(t.history.updateComponent);
  });

  it('引擎打开的文档：点对齐发 { extra: { align } }，马上亮；点已经亮着的不发', async () => {
    const { host, updates } = engine();
    put([textComponent({ extra: { align: 'left' } })]);
    await render(host);
    click(t.paragraph.alignLeft);
    expect(updates).toEqual([]);
    click(t.paragraph.alignCenter);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ id: 'c1', values: { extra: { align: 'center' } } });
    expect(updates[0]!.values).toEqual({ extra: { align: 'center' } });
    expect(pressed(t.paragraph.alignCenter)).toBe('true');
    expect(pressed(t.paragraph.alignLeft)).toBe('false');
  });

  it('行距：回车发 { extra: { lineHeight } }；超出 0.8–3 标红，原因照参数定义，不发', async () => {
    const { host, updates } = engine();
    put([textComponent()]);
    await render(host);
    type(lineHeight(), '1.5');
    press(lineHeight(), 'Enter');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.values).toEqual({ extra: { lineHeight: 1.5 } });
    expect(lineHeight().value).toBe('1.5');

    type(lineHeight(), '0.5');
    const problem = checkComponent('text', {
      ...textComponent().component!.values,
      extra: { ...textComponent().component!.values.extra, lineHeight: 0.5 },
    });
    expect(alerts()).toEqual([problem!.message]);
    press(lineHeight(), 'Enter');
    expect(updates).toHaveLength(1);
    press(lineHeight(), 'Escape');
    expect(lineHeight().value).toBe('1.5');
  });

  it('行距：离开输入框也生效；没改不发', async () => {
    const { host, updates } = engine();
    put([textComponent({ extra: { lineHeight: 1.2 } })]);
    await render(host);
    type(lineHeight(), '1.2');
    act(() => lineHeight().dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(updates).toEqual([]);
    type(lineHeight(), '1.8');
    act(() => lineHeight().dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(updates[0]!.values).toEqual({ extra: { lineHeight: 1.8 } });
  });

  it('引擎不收：对齐退回原来的，写了一半的行距丢掉，原因写进状态栏（黄字）', async () => {
    const { host, updates } = engine();
    put([textComponent({ extra: { align: 'left', lineHeight: 1.2 } })]);
    await render(host);
    click(t.paragraph.alignRight);
    expect(pressed(t.paragraph.alignRight)).toBe('true');
    act(() => updates[0]!.feedback!.failed('引擎不收'));
    expect(pressed(t.paragraph.alignRight)).toBe('false');
    expect(pressed(t.paragraph.alignLeft)).toBe('true');
    expect(status()).toMatchObject({ text: '引擎不收', tone: 'warning' });

    type(lineHeight(), '2');
    press(lineHeight(), 'Enter');
    act(() => updates[1]!.feedback!.failed('行距不行'));
    expect(lineHeight().value).toBe('1.2');
  });

  it('只能叠加内容的页上原有的组件：置灰，面板上说明；不带 data-keeps-text-edit', async () => {
    const original: PageObject = { ...textComponent(), added: false };
    put([original], { page: { overlayOnly: { reason: '测试' } } });
    await render(engine().host);
    expect(container!.querySelector('.mg-props-readonly')?.textContent).toContain(
      t.overlayOnly.properties,
    );
    expect(align(t.paragraph.alignCenter).disabled).toBe(true);
    expect(lineHeight().disabled).toBe(true);
    expect(
      container!.querySelector('.mg-paragraph-form')!.hasAttribute('data-keeps-text-edit'),
    ).toBe(false);
  });
});
