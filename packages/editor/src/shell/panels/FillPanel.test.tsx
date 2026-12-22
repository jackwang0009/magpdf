// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { componentDefaults, mockComponentObject } from '../../document/components';
import type { ComponentValues, PlaceableComponent } from '../../document/components';
import type { DocumentEditor, EditFeedback } from '../../document/documentEditor';
import type { PageObject, PageSnapshot } from '../../document/types';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { ShellContext } from '../shellContext';
import type { ShellCommands } from '../shellContext';
import { FillPanel } from './FillPanel';
import type { PanelVisibility } from './usePanelVisible';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  document.body.replaceChildren();
  act(() => {
    for (const id of [...editorStore.getState().documentOrder]) {
      editorStore.getState().closeDocument(id);
    }
    editorStore.getState().clearFillRequest();
  });
});

const DOC = 'fill-doc';

/** 套打底图：铺满整页。 */
const backdrop = (page: number): PageObject => ({
  id: `p${page}-90`,
  type: 'image',
  name: '套打底图',
  bbox: { x: 0, y: 0, width: 600, height: 800 },
  backdrop: true,
});

/** 页上一个组件，`p{页}-{编号}` 是引擎那种对象 id。 */
function component(
  id: string,
  kind: PlaceableComponent,
  y: number,
  values: Partial<ComponentValues> = {},
  more: { name?: string; box?: { overflow: boolean; size: number }; added?: boolean } = {},
): PageObject {
  const object = mockComponentObject(
    id,
    kind,
    { ...componentDefaults(kind), ...values },
    { x: 50, y },
  );
  return {
    ...object,
    ...(more.added === false ? { added: false } : {}),
    component: {
      ...object.component!,
      ...(more.name ? { field: { name: more.name } } : {}),
      ...(more.box ? { box: { ...more.box, scale: 1 } } : {}),
    },
  };
}

/** 文本字段，缩小字号的有框文本。 */
const text = (
  id: string,
  y: number,
  content: string,
  more: Parameters<typeof component>[4] = {},
  extra: Record<string, string | number> = {},
): PageObject =>
  component(
    id,
    'text',
    y,
    {
      content,
      size: 12,
      extra: { boxWidth: 150, boxHeight: 30, overflow: 'shrink', minSize: 6, ...extra },
    },
    more,
  );

function open(pages: readonly (readonly PageObject[])[], overlayOnly = false): void {
  act(() => {
    editorStore.getState().openDocument({
      id: DOC,
      name: '套打.pdf',
      dirty: false,
      version: 0,
      pages: pages.map((objects, index): PageSnapshot => ({
        index,
        width: 600,
        height: 800,
        objects,
        ...(overlayOnly ? { overlayOnly: { reason: '测试' } } : {}),
      })),
    });
  });
}

interface Call {
  readonly id: string;
  readonly values: Partial<ComponentValues>;
  readonly feedback: EditFeedback | undefined;
}

/** 引擎打开的文档：改组件交给它，结果等测试放行。 */
function engine() {
  const calls: Call[] = [];
  const editor = {
    updateComponent: (id: string, values: Partial<ComponentValues>, feedback?: EditFeedback) =>
      calls.push({ id, values, feedback }),
  } as unknown as DocumentEditor;
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
  };
  /** 引擎做完了第 `at` 条：对象换成新的，回调报告成功。 */
  const answer = (at: number) => {
    const call = calls[at]!;
    act(() => {
      editorStore.getState().updateComponent(DOC, call.id, call.values);
      call.feedback?.done?.();
    });
  };
  return { host, calls, answer };
}

const commands = { run: vi.fn(() => true) };

function render(host: EditorHost | null = null, api?: PanelVisibility): HTMLDivElement {
  commands.run.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={commands as unknown as ShellCommands}>
        <EditorHostContext.Provider value={host}>
          <FillPanel {...(api ? { api } : {})} />
        </EditorHostContext.Provider>
      </ShellContext.Provider>,
    ),
  );
  return container;
}

type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

const items = () => [...container!.querySelectorAll<HTMLLIElement>('.mg-fill-item')];
const names = () => items().map((item) => item.querySelector('.mg-fill-name')!.textContent);
function item(name: string): HTMLLIElement {
  const found = items().find((li) => li.querySelector('.mg-fill-name')!.textContent === name);
  if (!found) throw new Error(`没有“${name}”这一项，只有 ${names().join('、')}`);
  return found;
}
const control = (name: string) => item(name).querySelector<Control>('[data-fill-key]')!;
const printButton = () => container!.querySelector<HTMLButtonElement>('.mg-fill-print')!;
const messages = (name: string) =>
  [...item(name).querySelectorAll('.mg-check-line, .mg-props-readonly')].map((p) =>
    p.textContent!.trim(),
  );
const focusOf = () => editorStore.getState().documents[DOC]?.fillFocus;

/** 像用户那样改输入框：React 认的是原生 setter 加 input、change 事件。 */
function type(input: Control, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
  act(() => {
    setter.call(input, value);
    const event = input instanceof HTMLSelectElement ? 'change' : 'input';
    input.dispatchEvent(new Event(event, { bubbles: true }));
  });
}
const focus = (element: HTMLElement) => act(() => element.focus());
const blur = (element: HTMLElement) => act(() => element.blur());
function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}
/** 等放光标的请求办完（它排在事件处理之后）。 */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));

describe('填写页：列表', () => {
  it('按填写顺序列出字段，用字段名；没起名的用组件名，同一种有几个标上第几个', () => {
    open([
      [
        backdrop(0),
        text('p0-3', 300, '丙'),
        text('p0-1', 100, '甲', { name: '收货人' }),
        component('p0-2', 'code128', 200),
        text('p0-4', 400, '丁'),
        component('p0-5', 'serial', 500),
      ],
    ]);
    render();
    expect(names()).toEqual(['收货人', 'Code 128', '文本 2', '文本 3']);
    expect(items().map((li) => li.querySelector('.mg-fill-number')!.textContent)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
    expect(container!.querySelector('.mg-fill-page')).toBeNull();
    expect(container!.textContent).toContain(t.fill.keys);
    expect(editorStore.getState().fillViewOpen).toBe(true);
  });

  it('多页按页分组，每页从 1 数', () => {
    open([
      [backdrop(0), text('p0-1', 100, '甲', { name: '托运人' })],
      [backdrop(1), component('p1-2', 'date', 100, { content: '2026-12-22' })],
    ]);
    render();
    expect([...container!.querySelectorAll('.mg-fill-page')].map((h) => h.textContent)).toEqual([
      format(t.fill.page, { n: 1 }),
      format(t.fill.page, { n: 2 }),
    ]);
    expect(names()).toEqual(['托运人', '日期']);
    expect(item('日期').querySelector('.mg-fill-number')!.textContent).toBe('1');
  });

  it('不是套打文档时说明怎么做，没有文档时说没有打开的文档', () => {
    render();
    expect(container!.textContent).toBe(t.documents.none);
    open([[text('p0-1', 100, '甲')]]);
    expect(container!.textContent).toBe(t.fill.notOverlay);
    expect(editorStore.getState().fillViewOpen).toBe(false);
  });

  it('文本是多行框，条码是单行框，日期是日期框，勾选框是三种状态的下拉', () => {
    open([
      [
        backdrop(0),
        text('p0-1', 100, '甲', { name: '品名' }),
        component('p0-2', 'code128', 200),
        component('p0-3', 'date', 300, { content: '2026-12-22' }),
        component('p0-4', 'checkbox', 400),
      ],
    ]);
    render();
    expect(control('品名').tagName).toBe('TEXTAREA');
    expect((control('Code 128') as HTMLInputElement).type).toBe('text');
    expect((control('日期') as HTMLInputElement).type).toBe('date');
    const box = control('勾选框') as HTMLSelectElement;
    expect(box.tagName).toBe('SELECT');
    expect([...box.options].map((option) => option.value)).toEqual(['empty', 'check', 'cross']);
  });
});

describe('填写页：提交', () => {
  const pages = () => [
    [
      backdrop(0),
      text('p0-1', 100, '甲', { name: '品名' }),
      component('p0-2', 'code128', 200, { content: 'ABC' }, { name: '运单条码' }),
      component('p0-4', 'checkbox', 400, {}, { name: '危险品' }),
    ],
  ];

  it('离开输入框时值变了才交一次；单行按 Enter、多行按 Ctrl+Enter 也交；多行的回车是换行', () => {
    open(pages());
    const { host, calls, answer } = engine();
    render(host);
    const name = control('品名') as HTMLTextAreaElement;
    focus(name);
    blur(name);
    expect(calls).toHaveLength(0);

    focus(name);
    type(name, '甲乙');
    expect(press(name, 'Enter').defaultPrevented).toBe(false);
    expect(calls).toHaveLength(0);
    expect(press(name, 'Enter', { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(calls).toEqual([expect.objectContaining({ id: 'p0-1', values: { content: '甲乙' } })]);
    blur(name);
    expect(calls).toHaveLength(1);
    answer(0);
    expect(name.value).toBe('甲乙');

    const code = control('运单条码') as HTMLInputElement;
    focus(code);
    type(code, 'ABD');
    press(code, 'Enter');
    expect(calls.at(-1)).toMatchObject({ id: 'p0-2', values: { content: 'ABD' } });
    expect(calls).toHaveLength(2);
  });

  it('下拉框选了就交', () => {
    open(pages());
    const { host, calls } = engine();
    render(host);
    type(control('危险品'), 'check');
    expect(calls).toEqual([
      expect.objectContaining({ id: 'p0-4', values: { checkbox: { state: 'check' } } }),
    ]);
  });

  it('Esc 恢复原来的值；输入法选字时的回车、Esc、Tab 不算', () => {
    open(pages());
    const { host, calls } = engine();
    render(host);
    const code = control('运单条码') as HTMLInputElement;
    focus(code);
    type(code, 'XYZ');
    press(code, 'Escape', { isComposing: true });
    expect(code.value).toBe('XYZ');
    press(code, 'Enter', { isComposing: true });
    expect(press(code, 'Tab', { isComposing: true }).defaultPrevented).toBe(false);
    expect(calls).toHaveLength(0);
    expect(document.activeElement).toBe(code);
    press(code, 'Escape');
    expect(code.value).toBe('ABC');
    blur(code);
    expect(calls).toHaveLength(0);
  });

  it('检查不过：标红写原因、不交，光标照样能走，框里留着写错的字', () => {
    open(pages());
    const { host, calls } = engine();
    render(host);
    const code = control('运单条码') as HTMLInputElement;
    focus(code);
    type(code, '中文');
    press(code, 'Tab');
    expect(calls).toHaveLength(0);
    expect(document.activeElement).toBe(control('危险品'));
    expect(code.value).toBe('中文');
    expect(code.classList.contains('mg-bad')).toBe(true);
    expect(code.getAttribute('aria-invalid')).toBe('true');
    expect(messages('运单条码')).toHaveLength(1);
    // 改了字就不再标红
    type(code, 'ABE');
    expect(code.classList.contains('mg-bad')).toBe(false);
  });

  it('引擎拒绝时同样标红、写原因', () => {
    open(pages());
    const { host, calls } = engine();
    render(host);
    const code = control('运单条码') as HTMLInputElement;
    focus(code);
    type(code, 'ABD');
    blur(code);
    act(() => calls[0]!.feedback!.failed('引擎不认这个内容'));
    expect(code.value).toBe('ABD');
    expect(messages('运单条码')).toEqual(['引擎不认这个内容']);
  });

  it('引擎的结果回来时不抢光标、不动正在写的字；撤销以后没在改的框跟着变', () => {
    open(pages());
    const { host, answer } = engine();
    render(host);
    const name = control('品名') as HTMLTextAreaElement;
    const code = control('运单条码') as HTMLInputElement;
    focus(name);
    type(name, '甲乙');
    focus(code);
    type(code, 'ABCD');
    answer(0);
    expect(document.activeElement).toBe(code);
    expect(code.value).toBe('ABCD');
    expect(name.value).toBe('甲乙');

    // 撤销：文档里的值换回去
    act(() => editorStore.getState().updateComponent(DOC, 'p0-1', { content: '甲' }));
    expect(name.value).toBe('甲');
    expect(code.value).toBe('ABCD');
  });

  it('“打印…”先交掉正在写的，再走打印命令；Ctrl+P 之前也交掉', () => {
    open(pages());
    const { host, calls } = engine();
    render(host);
    const code = control('运单条码') as HTMLInputElement;
    focus(code);
    type(code, 'ABF');
    press(code, 'p', { ctrlKey: true });
    expect(calls).toHaveLength(1);
    type(code, 'ABG');
    act(() => printButton().click());
    expect(calls).toHaveLength(2);
    expect(commands.run).toHaveBeenCalledWith('file.print');
  });

  it('Ctrl+S 交掉正在写的、自己保存，光标留在框里', () => {
    open(pages());
    const { host, calls } = engine();
    render(host);
    const code = control('运单条码') as HTMLInputElement;
    focus(code);
    type(code, 'ABF');
    const event = press(code, 's', { ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(calls).toHaveLength(1);
    expect(commands.run).toHaveBeenCalledWith('file.save');
    expect(document.activeElement).toBe(code);
  });

  it('面板看不见时交掉正在写的、收起蓝框，画布上点字段不再转过来', () => {
    open(pages());
    const { host, calls } = engine();
    let notify: (event: { isVisible: boolean }) => void = () => undefined;
    const api: PanelVisibility = {
      isVisible: true,
      onDidVisibilityChange: (listener) => {
        notify = listener;
        return { dispose: () => undefined };
      },
    };
    render(host, api);
    const code = control('运单条码') as HTMLInputElement;
    focus(code);
    type(code, 'ABH');
    act(() => notify({ isVisible: false }));
    expect(calls).toHaveLength(1);
    expect(editorStore.getState().fillViewOpen).toBe(false);
    expect(focusOf()).toBeUndefined();
  });

  it('模拟文档直接改在界面上', () => {
    open(pages());
    render();
    const code = control('运单条码') as HTMLInputElement;
    focus(code);
    type(code, 'MOCK-1');
    blur(code);
    const object = editorStore
      .getState()
      .documents[DOC]!.snapshot.pages[0]!.objects.find((o) => o.id === 'p0-2')!;
    expect(object.component!.values.content).toBe('MOCK-1');
    expect(code.value).toBe('MOCK-1');
  });
});

describe('填写页：Tab 顺序和光标', () => {
  const pages = () => [
    [
      backdrop(0),
      text('p0-1', 100, '甲', { name: '甲' }),
      component('p0-2', 'date', 200, { content: '2026-12-22' }),
      text('p0-3', 300, '丙', { name: '丙' }),
    ],
  ];

  it('Tab、Shift+Tab 在输入框之间走，最后一项到“打印…”，再往后交给浏览器；单行回车到下一项', () => {
    open(pages());
    render();
    const [first, date, last] = ['甲', '日期', '丙'].map(control);
    focus(first!);
    expect(press(first!, 'Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(date);
    press(date!, 'Enter');
    expect(document.activeElement).toBe(last);
    press(last!, 'Tab');
    expect(document.activeElement).toBe(printButton());
    expect(press(printButton(), 'Tab').defaultPrevented).toBe(false);
    press(printButton(), 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(last);
    focus(first!);
    expect(press(first!, 'Tab', { shiftKey: true }).defaultPrevented).toBe(false);
  });

  it('光标在哪一项，画布那边就记着哪个字段；离开就清掉', () => {
    open(pages());
    render();
    focus(control('甲'));
    expect(focusOf()).toBe('p0-1');
    expect(item('甲').classList.contains('mg-on')).toBe(true);
    focus(control('丙'));
    expect(focusOf()).toBe('p0-3');
    focus(printButton());
    expect(focusOf()).toBeUndefined();
  });

  it('请求放光标：指名的字段；没指名的是第一个，填过以后是上次那个', async () => {
    open(pages());
    render();
    act(() => editorStore.getState().requestFill(DOC, null));
    await settle();
    expect(document.activeElement).toBe(control('甲'));
    expect(editorStore.getState().fillRequest).toBeNull();

    act(() => editorStore.getState().requestFill(DOC, 'p0-3'));
    await settle();
    expect(document.activeElement).toBe(control('丙'));

    blur(control('丙'));
    act(() => editorStore.getState().requestFill(DOC, null));
    await settle();
    expect(document.activeElement).toBe(control('丙'));
  });

  it('请求时对象还没读到：先空着，读到了再放进第一项', async () => {
    open([[]]);
    render();
    act(() => editorStore.getState().requestFill(DOC, null));
    expect(container!.textContent).toBe('');
    act(() =>
      editorStore.getState().updateSnapshot(DOC, {
        ...editorStore.getState().documents[DOC]!.snapshot,
        pages: [{ index: 0, width: 600, height: 800, objects: pages()[0]! }],
      }),
    );
    await settle();
    expect(document.activeElement).toBe(control('甲'));
  });

  it('画布上正在改字时不抢光标', async () => {
    open(pages());
    render();
    const editor = document.createElement('textarea');
    editor.className = 'mg-canvas-text-edit';
    document.body.append(editor);
    editor.focus();
    act(() => editorStore.getState().requestFill(DOC, 'p0-1'));
    await settle();
    expect(document.activeElement).toBe(editor);
    expect(editorStore.getState().fillRequest).toBeNull();
  });
});

describe('填写页：放不下、只读', () => {
  it('缩到最小字号还放不下、只提醒的放不下各写一句；校验位不对的箱号标红并给出正确的', () => {
    open([
      [
        backdrop(0),
        text('p0-1', 100, '很长的字', { name: '缩小', box: { overflow: true, size: 6 } }),
        text(
          'p0-2',
          200,
          '很长的字',
          { name: '提醒', box: { overflow: true, size: 12 } },
          { overflow: 'warn' },
        ),
        component('p0-3', 'container', 300, { content: 'CSQU3054380' }, { name: '箱号' }),
      ],
    ]);
    render();
    expect(messages('缩小')).toEqual([format(t.field.shrunk, { size: '6' })]);
    expect(control('缩小').classList.contains('mg-bad')).toBe(true);
    expect(messages('提醒')).toEqual([t.fill.overflowed]);
    expect(messages('箱号')).toHaveLength(1);
    expect(messages('箱号')[0]).toContain('CSQU3054383');
    expect(control('箱号').classList.contains('mg-bad')).toBe(true);
  });

  it('只能添加内容的页上原有的组件改不了：框只读、下拉禁用，写明原因；后来加的照常', () => {
    open(
      [
        [
          backdrop(0),
          text('p0-1', 100, '甲', { name: '原有', added: false }),
          component('p0-2', 'checkbox', 200, {}, { name: '原有勾选', added: false }),
          text('p0-3', 300, '丙', { name: '后加' }),
        ],
      ],
      true,
    );
    const { host, calls } = engine();
    render(host);
    const original = control('原有') as HTMLTextAreaElement;
    expect(original.readOnly).toBe(true);
    expect((control('原有勾选') as HTMLSelectElement).disabled).toBe(true);
    expect(messages('原有')).toEqual([t.fill.frozen]);
    expect((control('后加') as HTMLTextAreaElement).readOnly).toBe(false);
    focus(original);
    press(original, 'Tab');
    // 禁用的下拉跳过去
    expect(document.activeElement).toBe(control('后加'));
    expect(calls).toHaveLength(0);
  });
});
