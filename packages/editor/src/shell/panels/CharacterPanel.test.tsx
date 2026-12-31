// @vitest-environment jsdom
import type { SystemFont } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_DEFAULTS, checkComponent, mockComponentObject } from '../../document/components';
import type { ComponentValues } from '../../document/components';
import type {
  DocumentEditor,
  EditFeedback,
  TextFontChange,
  TextFontResult,
  TextInfo,
} from '../../document/documentEditor';
import type { PageObject, PageSnapshot } from '../../document/types';
import { FAKE_FONTS } from '../../engine/fakeEngine';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { TEXT_NAMES_DELAY_MS } from '../textNames';
import { CharacterPanel } from './CharacterPanel';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const DOC = 'chars-doc';
let root: Root | null = null;
let container: HTMLDivElement | null = null;

const DEFAULT_STYLE = {
  font: '',
  bold: false,
  italic: false,
  color: '#000000',
  align: 'left',
  lineHeight: 1.2,
  tracking: 0,
  indent: 0,
} as const;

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
  state.setTextStyle(DEFAULT_STYLE);
  state.setTextSize(12);
  state.setStatusMessage(null);
  vi.restoreAllMocks();
});

// ---- 摆东西 ----

const ORIGIN = { x: 100, y: 200 };

/** 一个“文本”组件（模拟文档里的样子）。 */
function textComponent(values: Partial<ComponentValues> = {}, id = 'c1'): PageObject {
  return mockComponentObject(
    id,
    'text',
    { ...COMPONENT_DEFAULTS.text, content: 'BL NO. 0042', size: 20, ...values },
    ORIGIN,
  );
}

/** 一个原有的文字对象（模拟文档里的样子）。 */
function textObject(look: Partial<Extract<PageObject['appearance'], { kind: 'text' }>> = {}) {
  return {
    id: 't1',
    type: 'text' as const,
    name: '文字',
    bbox: { x: 100, y: 300, width: 120, height: 14 },
    appearance: {
      kind: 'text' as const,
      text: 'BL NO. 0042',
      fontSize: 12,
      color: '#112233',
      ...look,
    },
  };
}

/** 第 1 页上放这几个对象，选中 `selected`（缺省是第一个）。 */
function put(
  objects: readonly PageObject[],
  options: { selected?: readonly string[]; page?: Partial<PageSnapshot>; version?: number } = {},
) {
  act(() => {
    const state = editorStore.getState();
    const snapshot = state.documents[DOC]!.snapshot;
    state.updateSnapshot(DOC, {
      ...snapshot,
      version: options.version ?? snapshot.version,
      pages: [{ ...snapshot.pages[0]!, ...options.page, objects: [...objects] }],
    });
    state.setSelection(DOC, options.selected ?? [objects[0]!.id]);
  });
}

/** 模拟引擎重新生成之后：组件换成新的参数，文档版本往前走一步。 */
function regenerate(object: PageObject) {
  put([object], { version: editorStore.getState().documents[DOC]!.snapshot.version + 1 });
}

/** 宿主给的修改入口：记下收到的命令和回调，由测试决定什么时候答复。 */
function engine(
  options: {
    text?: TextInfo | null | 'pending' | 'failed';
    fill?: string | null;
    fonts?: readonly SystemFont[];
    setTextFont?: boolean;
  } = {},
) {
  const updates: { id: string; values: Partial<ComponentValues>; feedback?: EditFeedback }[] = [];
  const fontChanges: {
    id: string;
    change: TextFontChange;
    feedback?: EditFeedback<TextFontResult>;
  }[] = [];
  const fills: (readonly [readonly string[], string])[] = [];
  const texts: (readonly [string, string])[] = [];
  const answer = options.text ?? null;
  const editor: DocumentEditor = {
    transformObjects: () => undefined,
    deleteObjects: () => undefined,
    placeComponent: () => undefined,
    updateComponent: (id, values, feedback) =>
      updates.push({ id, values, ...(feedback ? { feedback } : {}) }),
    readText: () =>
      answer === 'pending'
        ? new Promise<TextInfo | null>(() => undefined)
        : answer === 'failed'
          ? Promise.reject(new Error('读不到'))
          : Promise.resolve(answer),
    setText: (id, content) => texts.push([id, content]),
    readStyle: () => Promise.resolve({ fill: options.fill ?? null, stroke: null }),
    setFill: (ids, color) => fills.push([ids, color]),
    reorder: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
    jumpHistory: () => undefined,
    listFonts: () => Promise.resolve(options.fonts ?? FAKE_FONTS),
    ...(options.setTextFont === false
      ? {}
      : {
          setTextFont: (
            id: string,
            change: TextFontChange,
            feedback?: EditFeedback<TextFontResult>,
          ) => fontChanges.push({ id, change, ...(feedback ? { feedback } : {}) }),
        }),
  };
  const host: EditorHost = {
    openDocument: () => Promise.resolve(),
    tileProvider: () => undefined,
    documentEditor: () => editor,
    onNotice: () => () => undefined,
  };
  return { host, updates, fontChanges, fills, texts };
}

async function render(host: EditorHost | null = null): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <EditorHostContext.Provider value={host}>
        <CharacterPanel />
      </EditorHostContext.Provider>,
    ),
  );
  return container;
}

// ---- 取控件、动控件 ----

const byLabel = (label: string) =>
  container!.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const input = (label: string) => byLabel(label) as HTMLInputElement;
const button = (label: string) => byLabel(label) as HTMLButtonElement;
const fontButton = () => button(t.character.font);
const pressed = (label: string) => button(label).getAttribute('aria-pressed');
const text = () => container!.textContent ?? '';
const status = () => editorStore.getState().statusMessage;
/** 提示行是“图标 + 空格 + 文字”，只比文字。 */
const alerts = () =>
  [...container!.querySelectorAll('[role="alert"]')].map((e) => e.textContent?.trim());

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

/** 写好回车。 */
function enter(box: HTMLInputElement, value: string) {
  type(box, value);
  press(box, 'Enter');
}

/** 在字体下拉里选一款（下拉放在 body 上）。 */
function pickFont(name: string) {
  act(() => fontButton().click());
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) => entry.textContent === name,
  );
  act(() => option!.click());
}

const click = (label: string) => act(() => button(label).click());

// ======================================================================

describe('字符面板：现在对着什么', () => {
  it('选择工具、什么也没选：只有一句提示，没有控件', async () => {
    await render();
    expect(text()).toContain(t.character.hint);
    expect(container!.querySelector('input, button')).toBeNull();
  });

  it('选中的不是文字和文本组件（条码）：和什么也没选一样；选了不止一个：提示选一个', async () => {
    const barcode = mockComponentObject('b1', 'code128', COMPONENT_DEFAULTS.code128, {
      x: 10,
      y: 10,
    });
    put([barcode]);
    await render();
    expect(text()).toContain(t.character.hint);

    put([textComponent(), textObject()], { selected: ['c1', 't1'] });
    expect(text()).toContain(t.character.multiple);
    expect(container!.querySelector('input')).toBeNull();
  });

  it('选了东西就对着选中的；选的东西换了，面板跟着换；文字工具开着、没选东西时是新建文字的样式', async () => {
    put([textComponent(), textObject()], { selected: ['c1'] });
    await render();
    expect(text()).toContain(t.character.caption.component);

    act(() => editorStore.getState().setSelection(DOC, ['t1']));
    expect(text()).toContain(t.character.caption.text);

    act(() => editorStore.getState().setSelection(DOC, []));
    expect(text()).toContain(t.character.hint);

    act(() => editorStore.getState().setTool('text'));
    expect(text()).toContain(t.character.caption.newText);
    expect(text()).toContain(t.character.newTextNote);

    // 文字工具开着，选中了文本组件：改的是选中的，不是新建文字的样式
    act(() => editorStore.getState().setSelection(DOC, ['c1']));
    expect(text()).toContain(t.character.caption.component);
    expect(text()).not.toContain(t.character.newTextNote);
  });
});

describe('字符面板：新建文字的样式（文字工具、什么也没选）', () => {
  async function open() {
    act(() => editorStore.getState().setTool('text'));
    await render();
  }

  it('各项显示新建文字现在的样式：字体、粗体斜体、字号、颜色', async () => {
    act(() => editorStore.getState().setTextStyle({ font: 'Arial', bold: true, color: '#cc0000' }));
    act(() => editorStore.getState().setTextSize(18));
    await open();
    expect(fontButton().textContent).toContain('Arial');
    expect(pressed(t.character.bold)).toBe('true');
    expect(pressed(t.character.italic)).toBe('false');
    expect(input(t.character.size).value).toBe('18');
    expect(container!.textContent).toContain('pt');
    expect(input(t.character.color).value).toBe('#cc0000');
  });

  it('字号：写的数在 4–200 里立刻生效；超出的不收，框标红写原因，Esc 放弃', async () => {
    await open();
    type(input(t.character.size), '24');
    expect(editorStore.getState().textSize).toBe(24);
    expect(alerts()).toEqual([]);

    type(input(t.character.size), '300');
    expect(editorStore.getState().textSize).toBe(24);
    expect(input(t.character.size).getAttribute('aria-invalid')).toBe('true');
    expect(alerts()).toEqual([format(t.character.sizeRange, { min: 4, max: 200 })]);

    press(input(t.character.size), 'Escape');
    expect(input(t.character.size).value).toBe('24');
    expect(alerts()).toEqual([]);
  });

  it('字号：上下键一次一磅，到头不再动', async () => {
    await open();
    press(input(t.character.size), 'ArrowUp');
    expect(editorStore.getState().textSize).toBe(13);
    press(input(t.character.size), 'ArrowDown');
    press(input(t.character.size), 'ArrowDown');
    expect(editorStore.getState().textSize).toBe(11);
    act(() => editorStore.getState().setTextSize(200));
    press(input(t.character.size), 'ArrowUp');
    expect(editorStore.getState().textSize).toBe(200);
  });

  it('粗体、斜体：点一下开，再点关', async () => {
    await open();
    click(t.character.bold);
    expect(editorStore.getState().textBold).toBe(true);
    expect(pressed(t.character.bold)).toBe('true');
    click(t.character.italic);
    expect(editorStore.getState().textItalic).toBe(true);
    click(t.character.bold);
    expect(editorStore.getState().textBold).toBe(false);
    expect(pressed(t.character.bold)).toBe('false');
  });

  it('颜色：写 #RRGGBB 回车生效；写得不对的标红不收', async () => {
    await open();
    enter(input(t.character.color), '#FF0000');
    expect(editorStore.getState().textColor).toBe('#ff0000');
    type(input(t.character.color), '红色');
    expect(alerts()).toEqual([t.properties.colorInvalid]);
    press(input(t.character.color), 'Enter');
    expect(editorStore.getState().textColor).toBe('#ff0000');
    press(input(t.character.color), 'Escape');
    expect(input(t.character.color).value).toBe('#ff0000');
    expect(alerts()).toEqual([]);
  });

  it('字体：选一款，新建文字用它；选“自动”改回去', async () => {
    await open();
    expect(fontButton().textContent).toContain(t.fontPicker.auto);
    pickFont('黑体');
    expect(editorStore.getState().textFont).toBe('黑体');
    expect(fontButton().textContent).toContain('黑体');
    pickFont(t.fontPicker.auto);
    expect(editorStore.getState().textFont).toBe('');
  });

  it('换到没有粗体、斜体的字体：开着的粗体、斜体一起关掉', async () => {
    act(() => editorStore.getState().setTextStyle({ font: 'Arial', bold: true, italic: true }));
    await open();
    pickFont('微软雅黑');
    // 微软雅黑有粗体没有斜体
    expect(editorStore.getState().textFont).toBe('微软雅黑');
    expect(editorStore.getState().textBold).toBe(true);
    expect(editorStore.getState().textItalic).toBe(false);
    pickFont('宋体');
    expect(editorStore.getState().textBold).toBe(false);
  });

  it('这款字体没有的粗体、斜体不能点，悬停说原因；已经亮着的总能点（关掉）', async () => {
    act(() => editorStore.getState().setTextStyle({ font: '宋体' }));
    await open();
    expect(button(t.character.bold).disabled).toBe(true);
    expect(button(t.character.bold).title).toBe(t.character.noBold);
    expect(button(t.character.italic).disabled).toBe(true);
    expect(button(t.character.italic).title).toBe(t.character.noItalic);

    act(() => editorStore.getState().setTextStyle({ font: 'Arial' }));
    expect(button(t.character.bold).disabled).toBe(false);

    // 亮着的粗体碰上没有粗体的字体（比如从别处带来的样式）：还能点，点了关掉
    act(() => editorStore.getState().setTextStyle({ bold: true, font: '宋体' }));
    expect(button(t.character.bold).disabled).toBe(false);
    click(t.character.bold);
    expect(editorStore.getState().textBold).toBe(false);
  });

  it('控件都带 data-keeps-text-edit，点它们不会把编辑框里写了一半的字交掉；点按钮不夺走编辑框的焦点', async () => {
    await open();
    const form = container!.querySelector('.mg-character-form')!;
    expect(form.hasAttribute('data-keeps-text-edit')).toBe(true);
    const boldDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      button(t.character.bold).dispatchEvent(boldDown);
    });
    expect(boldDown.defaultPrevented).toBe(true);
    // 输入框要自己拿焦点
    const sizeDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      input(t.character.size).dispatchEvent(sizeDown);
    });
    expect(sizeDown.defaultPrevented).toBe(false);
  });

  it('选项栏里的字体框改了，面板里的也跟着变（同一份状态）', async () => {
    await open();
    act(() => editorStore.getState().setTextStyle({ font: '宋体', color: '#00ff00' }));
    expect(fontButton().textContent).toContain('宋体');
    expect(input(t.character.color).value).toBe('#00ff00');
  });
});

describe('字符面板：选中“文本”组件', () => {
  const styled = () =>
    textComponent({
      color: '#2244aa',
      extra: { font: '宋体', bold: false, italic: false, align: 'left', lineHeight: 1.2 },
    });

  it('各项按组件的参数显示；没给的项用参数定义里的默认值', async () => {
    put([styled()]);
    await render();
    expect(fontButton().textContent).toContain('宋体');
    expect(pressed(t.character.bold)).toBe('false');
    expect(input(t.character.size).value).toBe('20');
    expect(input(t.character.color).value).toBe('#2244aa');
    // 宋体没有粗体
    expect(button(t.character.bold).disabled).toBe(true);

    // 参数里只有内容和字号：字体是自动，颜色是黑色
    const bare = mockComponentObject('c1', 'text', { content: 'BL NO. 0042', size: 20 }, ORIGIN);
    put([bare]);
    expect(fontButton().textContent).toContain(t.fontPicker.auto);
    expect(input(t.character.color).value).toBe('#000000');
    expect(button(t.character.bold).disabled).toBe(false);
  });

  it('模拟文档：直接改 store 里组件的参数，历史记一步', async () => {
    put([styled()]);
    await render();
    pickFont('Arial');
    click(t.character.bold);
    const object = editorStore.getState().documents[DOC]!.snapshot.pages[0]!.objects[0]!;
    expect(object.component?.values.extra).toMatchObject({ font: 'Arial', bold: true });
    expect(editorStore.getState().documents[DOC]!.history.at(-1)).toBe(t.history.updateComponent);
    expect(pressed(t.character.bold)).toBe('true');
    enter(input(t.character.size), '30');
    expect(
      editorStore.getState().documents[DOC]!.snapshot.pages[0]!.objects[0]!.component?.values,
    ).toMatchObject({ size: 30 });
  });

  it('引擎打开的文档：每改一样发一次 comp.update，只带这一项；改了马上显示，不等引擎', async () => {
    const { host, updates } = engine();
    put([textComponent({ extra: { font: 'Arial', bold: false, italic: false } })]);
    await render(host);

    click(t.character.italic);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ id: 'c1', values: { extra: { italic: true } } });
    expect(updates[0]!.values).toEqual({ extra: { italic: true } });
    expect(pressed(t.character.italic)).toBe('true');
    click(t.character.bold);
    expect(updates[1]!.values).toEqual({ extra: { bold: true } });
    expect(pressed(t.character.bold)).toBe('true');
    expect(pressed(t.character.italic)).toBe('true');
  });

  it('改字体：发 extra.font；换回“自动”发空字符串', async () => {
    const { host, updates } = engine();
    put([styled()]);
    await render(host);
    pickFont('Arial');
    expect(updates[0]!.values).toEqual({ extra: { font: 'Arial' } });
    expect(fontButton().textContent).toContain('Arial');
    pickFont(t.fontPicker.auto);
    expect(updates[1]!.values).toEqual({ extra: { font: '' } });
  });

  it('换到没有粗体的字体：和字体一起关掉粗体，一次发出去，一步撤销', async () => {
    const { host, updates } = engine();
    put([textComponent({ extra: { font: 'Arial', bold: true, italic: true } })]);
    await render(host);
    pickFont('宋体');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.values).toEqual({ extra: { font: '宋体', bold: false, italic: false } });
    expect(pressed(t.character.bold)).toBe('false');
    expect(pressed(t.character.italic)).toBe('false');
  });

  it('字号：回车生效发 { size }；超出 4–200 的标红，原因照参数定义，不发', async () => {
    const { host, updates } = engine();
    put([styled()]);
    await render(host);
    enter(input(t.character.size), '24');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.values).toEqual({ size: 24 });

    type(input(t.character.size), '3');
    const problem = checkComponent('text', { ...styled().component!.values, size: 3 });
    expect(alerts()).toEqual([problem!.message]);
    press(input(t.character.size), 'Enter');
    expect(updates).toHaveLength(1);
    press(input(t.character.size), 'Escape');
    expect(input(t.character.size).value).toBe('24');
  });

  it('字号：离开输入框也生效；没改不发', async () => {
    const { host, updates } = engine();
    put([styled()]);
    await render(host);
    const size = input(t.character.size);
    type(size, '20');
    act(() => size.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(updates).toEqual([]);
    type(size, '26');
    act(() => size.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(updates[0]!.values).toEqual({ size: 26 });
  });

  it('颜色：回车发 { color }；写得不对的标红不发', async () => {
    const { host, updates } = engine();
    put([styled()]);
    await render(host);
    type(input(t.character.color), '蓝');
    expect(alerts()).toEqual([t.properties.colorInvalid]);
    press(input(t.character.color), 'Enter');
    expect(updates).toEqual([]);
    enter(input(t.character.color), '#00FF00');
    expect(updates[0]!.values).toEqual({ color: '#00ff00' });
    expect(input(t.character.color).value).toBe('#00ff00');
  });

  it('引擎不收（5001）：控件退回原来的值，原因写进状态栏（黄字），不弹框', async () => {
    const { host, updates } = engine();
    put([textComponent({ extra: { font: 'Arial', bold: false, italic: false } })]);
    await render(host);

    click(t.character.bold);
    expect(pressed(t.character.bold)).toBe('true');
    act(() => updates[0]!.feedback!.failed('Arial 没有粗斜体'));
    expect(pressed(t.character.bold)).toBe('false');
    expect(status()).toMatchObject({ text: 'Arial 没有粗斜体', tone: 'warning' });

    // 写了一半的字号也被丢掉，输入框回到引擎里的值
    type(input(t.character.size), '25');
    press(input(t.character.size), 'Enter');
    expect(input(t.character.size).value).toBe('25');
    act(() => updates[1]!.feedback!.failed('字号不行'));
    expect(input(t.character.size).value).toBe('20');
    expect(status()?.text).toBe('字号不行');
  });

  it('引擎收了，文档换了新版本：显示新的参数；改了还没回来的不会盖住后来的', async () => {
    const { host, updates } = engine();
    put([textComponent({ extra: { font: 'Arial', bold: false, italic: false } })]);
    await render(host);
    click(t.character.bold);
    expect(updates).toHaveLength(1);
    regenerate(textComponent({ extra: { font: 'Arial', bold: true, italic: false } }));
    expect(pressed(t.character.bold)).toBe('true');
    // 之后撤销了：版本再往前走，参数回到没加粗，面板跟着
    regenerate(textComponent({ extra: { font: 'Arial', bold: false, italic: false } }));
    expect(pressed(t.character.bold)).toBe('false');
  });

  it('字体里缺字：面板里说一句“字体已替换”，写出所选字体、缺的字、换成了什么', async () => {
    const object = textComponent({ content: '提单 BL', extra: { font: 'Arial' } });
    const withSubstitution: PageObject = {
      ...object,
      component: { ...object.component!, substituted: { font: '黑体', chars: '提单' } },
    };
    put([withSubstitution]);
    await render(makeHost());
    const note = container!.querySelector('.mg-font-substituted')!;
    expect(note.textContent).toBe(
      format(t.character.substituted, { chosen: 'Arial', chars: '提单', font: '黑体' }),
    );
    expect(note.getAttribute('role')).toBe('status');
  });

  it('缺的字太多：只写前 10 个，后面加“等”', async () => {
    const chars = '甲乙丙丁戊己庚辛壬癸子丑';
    const object = textComponent({ content: chars, extra: { font: 'Arial' } });
    put([{ ...object, component: { ...object.component!, substituted: { font: '黑体', chars } } }]);
    await render(makeHost());
    expect(container!.querySelector('.mg-font-substituted')!.textContent).toContain(
      '“甲乙丙丁戊己庚辛壬癸等”',
    );
  });

  it('没有缺字的组件没有这句；所选字体是“自动”时写“自动”', async () => {
    put([styled()]);
    await render(makeHost());
    expect(container!.querySelector('.mg-font-substituted')).toBeNull();

    const object = textComponent({ content: '提单' });
    put([
      {
        ...object,
        component: { ...object.component!, substituted: { font: '黑体', chars: '单' } },
      },
    ]);
    expect(container!.querySelector('.mg-font-substituted')!.textContent).toContain(
      `「${t.fontPicker.auto}」`,
    );
  });

  it('改了样式、重新生成之后出现了新的缺字：状态栏也说一声（黄字）；原来就缺的、没缺的不说', async () => {
    const { host, updates } = engine();
    put([textComponent({ content: '提单 BL', extra: { font: '黑体' } })]);
    await render(host);
    pickFont('Arial');
    expect(updates).toHaveLength(1);
    expect(status()).toBeNull();

    const arial = textComponent({ content: '提单 BL', extra: { font: 'Arial' } });
    regenerate({
      ...arial,
      component: { ...arial.component!, substituted: { font: '黑体', chars: '提单' } },
    });
    expect(status()).toMatchObject({
      text: format(t.character.substituted, { chosen: 'Arial', chars: '提单', font: '黑体' }),
      tone: 'warning',
    });

    // 接着加粗：缺字的情况没变，不再说
    act(() => editorStore.getState().setStatusMessage(null));
    click(t.character.bold);
    const bold = textComponent({ content: '提单 BL', extra: { font: 'Arial', bold: true } });
    regenerate({
      ...bold,
      component: { ...bold.component!, substituted: { font: '黑体', chars: '提单' } },
    });
    expect(status()).toBeNull();
  });

  it('只能叠加内容的页上原有的组件：所有控件置灰，面板上说明；新加的组件照常能改', async () => {
    const original: PageObject = { ...styled(), added: false };
    put([original], { page: { overlayOnly: { reason: '测试' } } });
    await render(makeHost());
    expect(container!.querySelector('.mg-props-readonly')?.textContent).toContain(
      t.overlayOnly.properties,
    );
    expect(fontButton().disabled).toBe(true);
    expect(button(t.character.bold).disabled).toBe(true);
    expect(input(t.character.size).disabled).toBe(true);
    expect(input(t.character.color).disabled).toBe(true);

    put([styled()], { page: { overlayOnly: { reason: '测试' } } });
    expect(container!.querySelector('.mg-props-readonly')).toBeNull();
    expect(fontButton().disabled).toBe(false);
    expect(input(t.character.size).disabled).toBe(false);
  });

  it('选中的文本组件换成另一个：输入框里写了一半的字不带过去', async () => {
    put([styled(), textComponent({ size: 30 }, 'c2')], { selected: ['c1'] });
    await render(makeHost());
    type(input(t.character.size), '99');
    act(() => editorStore.getState().setSelection(DOC, ['c2']));
    expect(input(t.character.size).value).toBe('30');
  });
});

describe('字符面板：选中原有文字', () => {
  const info = (extra: Partial<TextInfo> = {}): TextInfo => ({
    content: 'BL NO. 0042',
    font: 'ABCDEF+Arial-BoldMT',
    size: 12,
    editable: true,
    ...extra,
  });

  it('模拟文档：字体、粗体斜体、字号、颜色按外观显示；改字体、字号直接落在 store 上', async () => {
    put([textObject({ font: 'Arial', bold: true })]);
    await render();
    expect(container!.textContent).toContain(t.character.caption.text);
    expect(fontButton().textContent).toContain('Arial');
    expect(pressed(t.character.bold)).toBe('true');
    expect(pressed(t.character.italic)).toBe('false');
    expect(input(t.character.size).value).toBe('12');
    expect(input(t.character.color).value).toBe('#112233');

    pickFont('Times New Roman');
    const look = () =>
      editorStore.getState().documents[DOC]!.snapshot.pages[0]!.objects[0]!.appearance;
    expect(look()).toMatchObject({ font: 'Times New Roman', bold: true, italic: false });
    enter(input(t.character.size), '16');
    expect(look()).toMatchObject({ fontSize: 16 });
    click(t.character.italic);
    expect(look()).toMatchObject({ italic: true });
    expect(editorStore.getState().documents[DOC]!.history.at(-1)).toBe(t.history.setTextFont);
  });

  it('引擎打开的文档：PDF 里的字体名对上系统字体（去掉子集前缀和 MT 后缀），粗体斜体按名字推断', async () => {
    const { host } = engine({ text: info(), fill: '#334455' });
    put([textObject()]);
    await render(host);
    expect(fontButton().textContent).toContain('Arial');
    expect(fontButton().title).toBe('');
    expect(pressed(t.character.bold)).toBe('true');
    expect(pressed(t.character.italic)).toBe('false');
    expect(input(t.character.size).value).toBe('12');
    expect(input(t.character.color).value).toBe('#334455');
    // 原有文字没有“自动”
    act(() => fontButton().click());
    const names = [...document.body.querySelectorAll('[role="option"]')].map((e) => e.textContent);
    expect(names).not.toContain(t.fontPicker.auto);
    expect(names).toContain('Arial');
  });

  it('改字体：发 edit.setTextFont，粗体斜体按新字体有没有带上，只发字体这一样', async () => {
    const { host, fontChanges } = engine({ text: info(), fill: '#334455' });
    put([textObject()]);
    await render(host);
    pickFont('黑体');
    expect(fontChanges).toHaveLength(1);
    expect(fontChanges[0]).toMatchObject({
      id: 't1',
      change: { font: { family: '黑体', bold: false, italic: false } },
    });
    expect(fontChanges[0]!.change.size).toBeUndefined();
    // 改了马上显示
    expect(fontButton().textContent).toContain('黑体');
    expect(pressed(t.character.bold)).toBe('false');
  });

  it('点粗体、斜体：发当前字体加上新的粗体斜体', async () => {
    const { host, fontChanges } = engine({ text: info({ font: 'ArialMT' }) });
    put([textObject()]);
    await render(host);
    click(t.character.italic);
    expect(fontChanges[0]!.change).toEqual({
      font: { family: 'Arial', bold: false, italic: true },
    });
    click(t.character.bold);
    expect(fontChanges[1]!.change).toEqual({ font: { family: 'Arial', bold: true, italic: true } });
  });

  it('改字号：回车发 { size }；超出范围标红不发', async () => {
    const { host, fontChanges } = engine({ text: info() });
    put([textObject()]);
    await render(host);
    enter(input(t.character.size), '18');
    expect(fontChanges).toHaveLength(1);
    expect(fontChanges[0]!.change).toEqual({ size: 18 });
    expect(input(t.character.size).value).toBe('18');

    type(input(t.character.size), '2');
    expect(alerts()).toEqual([format(t.character.sizeRange, { min: 4, max: 200 })]);
    press(input(t.character.size), 'Enter');
    expect(fontChanges).toHaveLength(1);
  });

  it('引擎改好了（done）：显示引擎说的字体名和字号', async () => {
    const { host, fontChanges } = engine({ text: info() });
    put([textObject()]);
    await render(host);
    pickFont('Times New Roman');
    await act(async () => {
      fontChanges[0]!.feedback!.done!({ font: 'TimesNewRoman-Bold', size: 12 });
    });
    expect(fontButton().textContent).toContain('Times New Roman');
    expect(pressed(t.character.bold)).toBe('true');
  });

  it('引擎不收（不许嵌入、缺字）：控件退回原来的值，原因写进状态栏（黄字）', async () => {
    const { host, fontChanges } = engine({ text: info() });
    put([textObject()]);
    await render(host);
    pickFont('黑体');
    expect(fontButton().textContent).toContain('黑体');
    act(() => fontChanges[0]!.feedback!.failed('“黑体”里没有“Ω”这几个字，不能用它写这段文字'));
    expect(fontButton().textContent).toContain('Arial');
    expect(pressed(t.character.bold)).toBe('true');
    expect(status()).toMatchObject({
      text: '“黑体”里没有“Ω”这几个字，不能用它写这段文字',
      tone: 'warning',
    });

    type(input(t.character.size), '20');
    press(input(t.character.size), 'Enter');
    act(() => fontChanges[1]!.feedback!.failed('文字不能编辑'));
    expect(input(t.character.size).value).toBe('12');
  });

  it('PDF 里的字体名对不上系统字体：照原样显示，粗体斜体不能点（不知道换成哪一款），字号、颜色还能改', async () => {
    const { host, fontChanges, fills } = engine({
      text: info({ font: 'ABCDEF+MysteryFont' }),
      fill: '#334455',
    });
    put([textObject()]);
    await render(host);
    expect(fontButton().textContent).toContain('MysteryFont');
    expect(fontButton().title).toBe(t.fontPicker.notInstalled);
    expect(button(t.character.bold).disabled).toBe(true);
    expect(button(t.character.italic).disabled).toBe(true);
    expect(container!.querySelector('.mg-style-note')?.textContent).toBe(t.character.styleUnknown);

    enter(input(t.character.size), '14');
    expect(fontChanges[0]!.change).toEqual({ size: 14 });
    enter(input(t.character.color), '#ff0000');
    expect(fills).toEqual([[['t1'], '#ff0000']]);
    expect(input(t.character.color).value).toBe('#ff0000');
  });

  it('选中的文字没有填充色（读不到颜色）：颜色框置灰', async () => {
    const { host } = engine({ text: info(), fill: null });
    put([textObject()]);
    await render(host);
    expect(input(t.character.color).disabled).toBe(true);
    expect(input(t.character.color).value).toBe('');
  });

  it('引擎说这段文字不能编辑：控件全部置灰，原因写在面板上', async () => {
    const reason = '这段文字用的是 Type 3 字体';
    const { host } = engine({ text: info({ editable: false, reason }) });
    put([textObject()]);
    await render(host);
    expect(fontButton().disabled).toBe(true);
    expect(fontButton().title).toBe(reason);
    expect(button(t.character.bold).disabled).toBe(true);
    expect(input(t.character.size).disabled).toBe(true);
    expect(input(t.character.color).disabled).toBe(true);
    expect(container!.querySelector('.mg-props-hint')?.textContent).toContain(reason);
  });

  it('宿主的修改入口不会改字体（没有 setTextFont）：置灰，不发命令', async () => {
    const { host, fontChanges } = engine({ text: info(), setTextFont: false });
    put([textObject()]);
    await render(host);
    expect(fontButton().disabled).toBe(true);
    expect(input(t.character.size).disabled).toBe(true);
    expect(fontChanges).toEqual([]);
  });

  it('只能叠加内容的页上原有的文字：置灰，面板上说明', async () => {
    const { host } = engine({ text: info() });
    put([textObject()], { page: { overlayOnly: { reason: '测试' } } });
    await render(host);
    expect(container!.querySelector('.mg-props-readonly')?.textContent).toContain(
      t.overlayOnly.properties,
    );
    expect(fontButton().disabled).toBe(true);
    expect(input(t.character.size).disabled).toBe(true);
  });

  it('文字详情还没读回来：说正在读；读不到：说读不到，不弹错', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    put([textObject()]);
    await render(engine({ text: 'pending' }).host);
    expect(text()).toContain(t.properties.textLoading);
    expect(container!.querySelector('input')).toBeNull();

    act(() => root?.unmount());
    container?.remove();
    await render(engine({ text: 'failed' }).host);
    expect(text()).toContain(t.properties.textUnreadable);
    expect(error).toHaveBeenCalled();
  });

  it('文档版本变了（改了字体、撤销）：重新读一遍，显示新的字体', async () => {
    const { host } = engine({ text: info() });
    put([textObject()]);
    await render(host);
    expect(fontButton().textContent).toContain('Arial');
    // 同一个入口再读到的是别的字体
    const editor = host.documentEditor(DOC)!;
    vi.spyOn(editor, 'readText').mockResolvedValue(info({ font: 'TimesNewRomanPSMT' }));
    put([textObject()], { version: 1 });
    await act(async () => undefined);
    expect(fontButton().textContent).toContain('Times New Roman');
    expect(pressed(t.character.bold)).toBe('false');
  });
});

describe('字符面板：原有文字的“内容”一栏', () => {
  const info = (extra: Partial<TextInfo> = {}): TextInfo => ({
    content: 'BL NO. 0042',
    font: 'ABCDEF+Arial-BoldMT',
    size: 12,
    editable: true,
    ...extra,
  });
  const content = () => container!.querySelector<HTMLInputElement>('#mg-character-content');
  const leave = () =>
    act(() => content()!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));

  it('排在字体前面，写着现在的文字；改了回车交给引擎，再离开输入框不再发一遍', async () => {
    const { host, texts } = engine({ text: info() });
    put([textObject()]);
    await render(host);
    expect(content()!.value).toBe('BL NO. 0042');
    expect(content()!.disabled).toBe(false);
    expect(content()!.title).toBe(t.properties.applyHint);
    const order = content()!.compareDocumentPosition(fontButton());
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    enter(content()!, 'BL NO. 0043');
    expect(texts).toEqual([['t1', 'BL NO. 0043']]);
    leave();
    expect(texts).toHaveLength(1);
  });

  it('离开输入框也生效；没改不发；清空了不发，标红写原因；Esc 放回原来的文字', async () => {
    const { host, texts } = engine({ text: info() });
    put([textObject()]);
    await render(host);
    leave();
    expect(texts).toEqual([]);

    type(content()!, '');
    leave();
    expect(texts).toEqual([]);
    expect(content()!.className).toContain('mg-bad');
    expect(alerts()).toContain(t.properties.textEmpty);

    press(content()!, 'Escape');
    expect(content()!.value).toBe('BL NO. 0042');
    expect(alerts()).toEqual([]);

    type(content()!, 'BL NO. 0050');
    leave();
    expect(texts).toEqual([['t1', 'BL NO. 0050']]);
  });

  it('输入法选字时的回车不提交', async () => {
    const { host, texts } = engine({ text: info() });
    put([textObject()]);
    await render(host);
    type(content()!, '提单');
    act(() =>
      content()!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
      ),
    );
    expect(texts).toEqual([]);
    press(content()!, 'Enter');
    expect(texts).toEqual([['t1', '提单']]);
  });

  it('模拟文档：直接改 store 里的文字', async () => {
    put([textObject()]);
    await render();
    expect(content()!.value).toBe('BL NO. 0042');
    enter(content()!, 'BL NO. 0050');
    expect(
      editorStore.getState().documents[DOC]!.snapshot.pages[0]!.objects[0]!.appearance,
    ).toMatchObject({ text: 'BL NO. 0050' });
  });

  it('文档版本变了（改好了、撤销了）：输入框换成新读到的文字，之后还能再改', async () => {
    const { host, texts } = engine({ text: info() });
    put([textObject()]);
    await render(host);
    enter(content()!, 'BL NO. 0043');
    const editor = host.documentEditor(DOC)!;
    vi.spyOn(editor, 'readText').mockResolvedValue(info({ content: 'BL NO. 0043' }));
    put([textObject()], { version: 1 });
    await act(async () => undefined);
    expect(content()!.value).toBe('BL NO. 0043');
    // 撤销回去：读到原来的文字
    vi.spyOn(editor, 'readText').mockResolvedValue(info());
    put([textObject()], { version: 2 });
    await act(async () => undefined);
    expect(content()!.value).toBe('BL NO. 0042');
    enter(content()!, 'BL NO. 0043');
    expect(texts).toEqual([
      ['t1', 'BL NO. 0043'],
      ['t1', 'BL NO. 0043'],
    ]);
  });

  it('引擎说这段文字不能编辑、这一页只能添加内容：灰着，鼠标停上去说原因', async () => {
    const reason = '这段文字用的是 Type 3 字体';
    put([textObject()]);
    await render(engine({ text: info({ editable: false, reason }) }).host);
    expect(content()!.disabled).toBe(true);
    expect(content()!.title).toBe(reason);

    act(() => root?.unmount());
    container?.remove();
    put([textObject()], { page: { overlayOnly: { reason: '测试' } } });
    await render(engine({ text: info() }).host);
    expect(content()!.disabled).toBe(true);
    expect(content()!.title).toBe(t.overlayOnly.properties);
  });

  it('宿主的修改入口不会改字体（没有 setTextFont）：字体灰着，文字照样能改', async () => {
    const { host, texts } = engine({ text: info(), setTextFont: false });
    put([textObject()]);
    await render(host);
    expect(fontButton().disabled).toBe(true);
    expect(content()!.disabled).toBe(false);
    enter(content()!, 'BL NO. 0043');
    expect(texts).toEqual([['t1', 'BL NO. 0043']]);
  });

  it('文本组件没有这一栏', async () => {
    put([textComponent()]);
    await render();
    expect(content()).toBeNull();
  });
});

describe('字符面板：填入合计', () => {
  afterEach(() => vi.useRealTimers());

  const info = (content: string, extra: Partial<TextInfo> = {}): TextInfo => ({
    content,
    font: 'ArialMT',
    size: 10,
    editable: true,
    ...extra,
  });
  /** 要填的文字 `t1`（模拟文档的字是 `value`）和几个加数 `a0`、`a1`……放在第 1 页上，记下加数；选中 `t1`。 */
  function setup(numbers: readonly string[], value = 'BL NO. 0042') {
    put([
      textObject({ text: value }),
      ...numbers.map((each, i) => ({ ...textObject({ text: each }), id: `a${i}` })),
    ]);
    if (numbers.length > 0) remember(numbers.map((_, i) => `a${i}`));
  }
  /** 状态栏记下了这几个对象。 */
  const remember = (ids: readonly string[]) =>
    act(() => editorStore.getState().setLastSum(DOC, { page: 0, ids }));
  const content = () => container!.querySelector<HTMLInputElement>('#mg-character-content')!;
  const fillButton = () => container!.querySelector<HTMLButtonElement>('button.mg-fill-sum');
  const match = () => container!.querySelector('p.mg-fill-sum')?.textContent ?? null;
  const shown = () => [fillButton()?.textContent ?? null, match()];
  const tip = () => container!.querySelector('p.mg-sum-tip')?.textContent ?? null;

  it('记下了几个数、选中另一个数：「内容」下面出按钮；点了交给引擎，带着原来的首尾空格', async () => {
    const { host, texts } = engine({ text: info('  1,000.00') });
    setup(['8,650.96', '0.00', '53.40']);
    await render(host);
    expect(fillButton()!.textContent).toBe('填入合计 8,704.36');
    expect(fillButton()!.title).toBe('把刚才选中的 3 个数的合计填到这里');
    // 按钮在“内容”和字体之间，排在控件那一列
    expect(fillButton()!.previousElementSibling?.textContent).toBe('');
    expect(fillButton()!.previousElementSibling?.previousElementSibling).toBe(content());

    act(() => fillButton()!.click());
    expect(texts).toEqual([['t1', '  8,704.36']]);
    expect(content().value).toBe('  8,704.36');
    act(() => content().dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(texts).toHaveLength(1);
  });

  it('框里写了一半的字不先交出去，直接换成合计', async () => {
    const { host, texts } = engine({ text: info('1.00') });
    setup(['2.00', '3.00']);
    await render(host);
    type(content(), '99');
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => void fillButton()!.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(true);
    act(() => fillButton()!.click());
    expect(texts).toEqual([['t1', '5.00']]);
  });

  it('已经一样：不出按钮，写一行“一致”', async () => {
    setup(['2.00', '3.00']);
    await render(engine({ text: info('5.00') }).host);
    expect(shown()).toEqual([null, '和刚才 2 个数的合计一致']);
  });

  it('没有记下、不是数、单位不一样、文字不能改：不出按钮也不写“一致”；是数的写怎么求和', async () => {
    put([textObject()]);
    await render(engine({ text: info('1.00') }).host);
    expect(shown()).toEqual([null, null]);
    expect(tip()).toBe(t.properties.sumTip);

    const cases: [TextInfo, string[], string | null][] = [
      [info('BL NO. 0042'), ['2', '3'], null],
      [info('1.0%'), ['2 KG', '3 KG'], t.properties.sumTip],
      [info('1.00', { editable: false, reason: '不能改' }), ['2', '3'], t.properties.sumTip],
    ];
    for (const [read, numbers, line] of cases) {
      act(() => root?.unmount());
      container?.remove();
      setup(numbers);
      await render(engine({ text: read }).host);
      expect(shown(), read.content).toEqual([null, null]);
      expect(tip(), read.content).toBe(line);
    }
  });

  it('单选一个数、没记着合计：「内容」下面写一句怎么求和，和按钮排在同一列', async () => {
    put([textObject()]);
    await render(engine({ text: info('  1,000.00') }).host);
    expect(tip()).toBe('按住 Shift 再点别的数，可以求和');
    const line = container!.querySelector('p.mg-sum-tip')!;
    expect(line.previousElementSibling?.textContent).toBe('');
    expect(line.previousElementSibling?.previousElementSibling).toBe(content());
  });

  it('单选的不是数（品名、编码、日期、行号）：不写；文本组件也不写', async () => {
    put([textObject()]);
    await render();
    for (const value of ['BL NO. 0042', '7706.02.63', '2026-12-31', '003']) {
      put([textObject({ text: value })]);
      expect(tip(), value).toBeNull();
    }
    put([textObject({ text: '53.40' })]);
    expect(tip()).toBe(t.properties.sumTip);
    put([textComponent({ content: '53.40' })]);
    expect(tip()).toBeNull();
  });

  it('有“填入合计”按钮或“一致”那一行时不写怎么求和', async () => {
    setup(['2.00', '3.00'], '1.00');
    await render();
    expect(shown()).toEqual(['填入合计 5.00', null]);
    expect(tip()).toBeNull();
    act(() => fillButton()!.click());
    expect(shown()).toEqual([null, '和刚才 2 个数的合计一致']);
    expect(tip()).toBeNull();
  });

  it('模拟文档：直接改仓库里的字；改了一个加数，合计跟着变，删掉一个就不出', async () => {
    setup(['2.00', '3.00'], '0.00');
    await render();
    act(() => fillButton()!.click());
    const [target] = editorStore.getState().documents[DOC]!.snapshot.pages[0]!.objects;
    expect(target!.appearance).toMatchObject({ text: '5.00' });
    expect(content().value).toBe('5.00');
    expect(shown()).toEqual([null, '和刚才 2 个数的合计一致']);

    act(() => editorStore.getState().setText(DOC, 'a1', '30.00'));
    expect(shown()).toEqual(['填入合计 32.00', null]);
    act(() => editorStore.getState().setText(DOC, 'a1', 'n/a'));
    expect(shown()).toEqual([null, null]);
    act(() => editorStore.getState().setText(DOC, 'a1', '3.00'));
    expect(match()).toBe('和刚才 2 个数的合计一致');
    const { snapshot } = editorStore.getState().documents[DOC]!;
    put(snapshot.pages[0]!.objects.filter((object) => object.id !== 'a0'));
    expect(shown()).toEqual([null, null]);
  });

  it('选中的就是记下的加数之一：不出按钮也不写“一致”，只写怎么求和', async () => {
    setup(['2.00', '3.00'], '5.00');
    act(() => editorStore.getState().setSelection(DOC, ['a0']));
    await render();
    expect(content().value).toBe('2.00');
    expect(shown()).toEqual([null, null]);
    expect(tip()).toBe(t.properties.sumTip);
  });

  it('引擎的文档：字读回来之前不出；改了一个加数，读回来以后按钮上是新的合计', async () => {
    vi.useFakeTimers();
    const { host } = engine({ text: info(' 3.00') });
    const pending: ((names: ReadonlyMap<string, string>) => void)[] = [];
    host.documentEditor(DOC)!.textNames = () => new Promise((resolve) => pending.push(resolve));
    const answer = (names: Record<string, string>) =>
      act(async () => pending.shift()!(new Map(Object.entries(names))));
    const object = (id: string): PageObject => ({
      id,
      type: 'text',
      name: '文字',
      bbox: { x: 100, y: 300, width: 60, height: 14 },
    });
    put(['p0-1', 'p0-11', 'p0-12'].map(object));
    remember(['p0-11', 'p0-12']);
    await render(host);
    expect(shown()).toEqual([null, null]);
    // 记着加数、字还没读回来：怎么求和也先不写，免得闪一下又换掉
    expect(tip()).toBeNull();
    await answer({ 'p0-11': '1.00', 'p0-12': '2.00' });
    expect(shown()).toEqual([null, '和刚才 2 个数的合计一致']);

    const { snapshot } = editorStore.getState().documents[DOC]!;
    await act(async () =>
      editorStore.getState().updateSnapshot(DOC, { ...snapshot, version: snapshot.version + 1 }),
    );
    expect(shown()).toEqual([null, null]);
    expect(tip()).toBeNull();
    await act(async () => void vi.advanceTimersByTime(TEXT_NAMES_DELAY_MS));
    await answer({ 'p0-11': '10.00', 'p0-12': '2.00' });
    expect(shown()).toEqual(['填入合计 12.00', null]);
  });
});

describe('字符面板：选了几个对象', () => {
  /** 几个写着这些字的原有文字，编号 `a0`、`a1`……。 */
  const texts = (values: readonly string[]) =>
    values.map((value, i) => ({ ...textObject({ text: value }), id: `a${i}` }));
  const body = () => container!.querySelector('.mg-character-panel .mg-panel-body')!;

  it('三个数：最上面写几个，下面是合计那一块，最下面说要改请只选一个', async () => {
    put(texts(['8,650.96', '0.00', '53.40']), { selected: ['a0', 'a1', 'a2'] });
    await render();
    expect(body().firstElementChild?.textContent).toBe('已选 3 个对象');
    expect(container!.querySelector('.mg-sum-total')?.textContent).toBe('合计 8,704.36');
    expect(container!.querySelector('.mg-sum-rest')?.textContent).toBe('3 个数 · 平均 2,901.45');
    expect(body().lastElementChild?.textContent).toBe('要改字体、字号或某个数的值，请只选中一个');
    expect(container!.querySelector('input')).toBeNull();
  });

  it('选的不是数：没有合计那一块，但也不是只有一句话', async () => {
    put([textComponent(), textObject()], { selected: ['c1', 't1'] });
    await render();
    expect(container!.querySelector('.mg-sum-card')).toBeNull();
    expect(body().firstElementChild?.textContent).toBe('已选 2 个对象');
    expect(body().lastElementChild?.textContent).toBe(t.character.multiple);
    expect(body().children).toHaveLength(2);
  });
});

describe('字符面板：字距', () => {
  const tracking = () => input(t.character.tracking);
  const rangeMessage = format(t.character.trackingRange, { min: -200, max: 500 });

  it('新建文字：默认 0，写的整数在 -200–500 里立刻生效，上下键一次 10；超出或不是整数的标红', async () => {
    act(() => editorStore.getState().setTool('text'));
    await render();
    expect(tracking().value).toBe('0');
    type(tracking(), '-50');
    expect(editorStore.getState().textTracking).toBe(-50);
    press(tracking(), 'ArrowUp');
    expect(editorStore.getState().textTracking).toBe(-40);
    type(tracking(), '501');
    expect(editorStore.getState().textTracking).toBe(-40);
    expect(alerts()).toEqual([rangeMessage]);
    press(tracking(), 'Escape');
    type(tracking(), '1.5');
    expect(editorStore.getState().textTracking).toBe(-40);
    expect(alerts()).toEqual([rangeMessage]);
    expect(container!.textContent).toContain(t.character.trackingUnit);
  });

  it('文本组件：按参数显示；回车发 { extra: { tracking } }；超出的标红，原因照参数定义，不发', async () => {
    const { host, updates } = engine();
    put([textComponent({ extra: { tracking: 100 } })]);
    await render(host);
    expect(tracking().value).toBe('100');
    enter(tracking(), '600');
    const problem = checkComponent('text', {
      ...textComponent().component!.values,
      extra: { tracking: 600 },
    });
    expect(alerts()).toEqual([problem!.message]);
    expect(updates).toEqual([]);
    press(tracking(), 'Escape');
    enter(tracking(), '200');
    expect(updates.map((entry) => entry.values)).toEqual([{ extra: { tracking: 200 } }]);
    expect(tracking().value).toBe('200');
  });

  it('原有文字：字距框灰着、是空的，写一句暂时不能改；整段都不能改时只写原因', async () => {
    const { host } = engine({
      text: { content: 'BL', font: 'ArialMT', size: 12, editable: true },
    });
    put([textObject()]);
    await render(host);
    expect([tracking().disabled, tracking().value]).toEqual([true, '']);
    expect(container!.querySelector('.mg-tracking-note')?.textContent).toBe(
      t.character.trackingTextObject,
    );
    expect(tracking().title).toBe(t.character.trackingTextObject);
    act(() => root?.unmount());
    container?.remove();

    await render(
      engine({
        text: { content: 'BL', font: 'ArialMT', size: 12, editable: false, reason: '不能改' },
      }).host,
    );
    expect(tracking().disabled).toBe(true);
    expect(container!.querySelector('.mg-tracking-note')).toBeNull();
  });
});

/** 不关心引擎怎么答复的测试用：什么也不会读到。 */
function makeHost(): EditorHost {
  return engine().host;
}
