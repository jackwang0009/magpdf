// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TEXT_SIZE_MAX, TEXT_SIZE_MIN } from '../document/components';
import { poseParams, startPose } from '../document/freeTransform';
import type { TransformSession } from '../document/freeTransform';
import type { PageObject } from '../document/types';
import { mmToPt } from '../geometry';
import { format, t } from '../i18n';
import { editorStore } from '../store/editorStore';
import { EditorHostContext } from './editorHost';
import type { EditorHost } from './editorHost';
import { OptionsBar } from './OptionsBar';
import { ShellContext } from './shellContext';
import type { ShellCommands } from './shellContext';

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
  act(() => {
    editorStore.getState().setTool('select');
    editorStore.getState().setTextSize(12);
    editorStore.getState().setTextStyle({ font: '', bold: false, italic: false });
    editorStore.getState().setPaintRole('fill');
    editorStore.setState({ lastPicked: null });
  });
});

/** 选项栏；`focusTextEdit` 是“把焦点还给编辑框”的调用记录。 */
function render() {
  const focusTextEdit = vi.fn();
  const commands = {
    controller: () => ({ focusTextEdit }),
    run: () => true,
  } as unknown as ShellCommands;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={commands}>
        <OptionsBar />
      </ShellContext.Provider>,
    ),
  );
  return { focusTextEdit };
}

const sizeBox = () =>
  container!.querySelector<HTMLInputElement>(`input[aria-label="${t.options.textSize}"]`);

/** 像用户那样改输入框：React 认的是原生 setter 加 input 事件。 */
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function press(input: HTMLInputElement, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => input.dispatchEvent(event));
  return event;
}

const selectTool = (tool: 'select' | 'text' | 'crop' | 'eyedropper') =>
  act(() => editorStore.getState().setTool(tool));

/** 一个画框对象。 */
const box = (id: string, x: number, y: number, width = 144, height = 72): PageObject => ({
  id,
  type: 'path',
  name: id,
  bbox: { x, y, width, height },
});

/** 打开一份两页的模拟文档：第 1 页两个框，第 2 页一个。 */
function openBoxes() {
  act(() => {
    editorStore.getState().openDocument({
      id: 'bar-doc',
      name: '测试.pdf',
      dirty: false,
      version: 0,
      pages: [
        {
          index: 0,
          width: 600,
          height: 800,
          objects: [box('r1', 72, 72), box('r2', 300, 144, 72, 72)],
        },
        { index: 1, width: 600, height: 800, objects: [box('r3', 72, 72)] },
      ],
    });
  });
}

const select = (...ids: string[]) => act(() => editorStore.getState().setSelection('bar-doc', ids));
const bboxOf = (id: string) =>
  editorStore
    .getState()
    .documents['bar-doc']!.snapshot.pages.flatMap((page) => page.objects)
    .find((object) => object.id === id)!.bbox;
const input = (label: string) =>
  container!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const button = (label: string) =>
  container!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const textButton = (label: string) =>
  [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
    (entry) => entry.textContent === label,
  )!;

/** 带记录的命令和画布。 */
function renderShell() {
  const run = vi.fn(() => true);
  const controller = {
    focusTextEdit: vi.fn(),
    commitTransform: vi.fn(),
    cancelTransform: vi.fn(),
    zoomTo: vi.fn(),
  };
  const commands = { controller: () => controller, run } as unknown as ShellCommands;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <ShellContext.Provider value={commands}>
        <OptionsBar />
      </ShellContext.Provider>,
    ),
  );
  return { run, controller };
}

describe('选项栏：选择工具', () => {
  afterEach(() => {
    act(() => {
      editorStore.getState().closeDocument('bar-doc');
      editorStore.getState().setToolOptions({ marqueeMode: 'intersect' });
      editorStore.getState().setLockRatio(false);
      editorStore.getState().setAlignTo('selection');
    });
  });

  it('“完全框住才选中”改的是框选方式', () => {
    openBoxes();
    renderShell();
    const check = [...container!.querySelectorAll('label')].find(
      (entry) => entry.textContent === t.options.marqueeContain,
    )!;
    act(() => check.querySelector('input')!.click());
    expect(editorStore.getState().toolOptions.marqueeMode).toBe('contain');
  });

  it('对齐、分布：做不了时灰着、悬停写原因，能做时交给命令', () => {
    openBoxes();
    const { run } = renderShell();
    expect(button(t.options.alignLeft).disabled).toBe(true);
    expect(button(t.options.alignLeft).title).toContain(t.transform.nothingSelected);
    select('r1', 'r2');
    expect(button(t.options.alignLeft).disabled).toBe(false);
    act(() => button(t.options.alignLeft).click());
    expect(run).toHaveBeenLastCalledWith('object.alignLeft');
    expect(textButton(t.transform.distributeHorizontal).disabled).toBe(true);
    expect(textButton(t.transform.distributeHorizontal).title).toContain(t.transform.needThree);
    select('r1', 'r3');
    expect(button(t.options.alignLeft).title).toContain(t.transform.alignAcrossPages);
    act(() => editorStore.getState().setAlignTo('page'));
    expect(button(t.options.alignLeft).disabled).toBe(false);
  });

  it('只选中一个：对齐按钮能用，悬停说明写按页面对齐；几个时不写', () => {
    openBoxes();
    const { run } = renderShell();
    select('r1');
    expect(button(t.options.alignLeft).disabled).toBe(false);
    expect(button(t.options.alignLeft).title).toBe(
      `${t.options.alignLeft}（${t.transform.alignSingle}）`,
    );
    act(() => button(t.options.alignLeft).click());
    expect(run).toHaveBeenLastCalledWith('object.alignLeft');
    select('r1', 'r2');
    expect(button(t.options.alignLeft).title).toBe(t.options.alignLeft);
    // 设的就是页面，不用多说
    act(() => editorStore.getState().setAlignTo('page'));
    select('r1');
    expect(button(t.options.alignLeft).title).toBe(t.options.alignLeft);
  });

  it('“对齐到”开关：写现在的设置、点了走菜单同一条命令；没选中、没开文档时也能换', () => {
    const { run } = renderShell();
    const [selection, page] = [t.transform.alignToSelection, t.transform.alignToPage];
    const pressed = () => [selection, page].map((label) => button(label).ariaPressed);
    expect(button(selection).textContent).toBe(t.transform.alignToSelectionShort);
    expect(pressed()).toEqual(['true', 'false']);
    expect(button(page).disabled).toBe(false);
    act(() => button(page).click());
    expect(run).toHaveBeenLastCalledWith('object.alignToPage');
    act(() => editorStore.getState().setAlignTo('page'));
    expect(pressed()).toEqual(['false', 'true']);
    act(() => button(selection).click());
    expect(run).toHaveBeenLastCalledWith('object.alignToSelection');
  });

  it('选区的 X、Y、W、H 按 mm 显示、能写算式；锁着时宽高一起按比例变', () => {
    openBoxes();
    renderShell();
    expect(input(t.options.selectionX).value).toBe('');
    expect(input(t.options.selectionX).disabled).toBe(true);
    select('r1');
    expect(input(t.options.selectionX).value).toBe('25.40');
    expect(input(t.options.selectionW).value).toBe('50.80');

    type(input(t.options.selectionW), '100+20');
    press(input(t.options.selectionW), 'Enter');
    expect(bboxOf('r1').width).toBeCloseTo(mmToPt(120), 6);
    expect(bboxOf('r1').height).toBe(72);

    act(() => button(t.transform.lockRatio).click());
    expect(editorStore.getState().lockRatio).toBe(true);
    type(input(t.options.selectionH), '50.8');
    press(input(t.options.selectionH), 'Enter');
    expect(bboxOf('r1').height).toBeCloseTo(mmToPt(50.8), 6);
    expect(bboxOf('r1').width).toBeCloseTo(mmToPt(240), 6);

    type(input(t.options.selectionX), 'abc');
    press(input(t.options.selectionX), 'Enter');
    expect(input(t.options.selectionX).value).toBe('25.40');
  });

  it('多选按整个选区的框算；在几页上时灰着写原因', () => {
    openBoxes();
    renderShell();
    select('r1', 'r2');
    expect(input(t.options.selectionW).value).toBe((((372 - 72) * 25.4) / 72).toFixed(2));
    type(input(t.options.selectionX), '0');
    press(input(t.options.selectionX), 'Enter');
    expect([bboxOf('r1').x, bboxOf('r2').x]).toEqual([0, 228]);
    select('r1', 'r3');
    expect(input(t.options.selectionX).disabled).toBe(true);
    expect(input(t.options.selectionX).closest('[title]')!.getAttribute('title')).toBe(
      t.transform.acrossPages,
    );
  });

  it('缩放工具：比例框能写数字；没有“滚动所有窗口”', () => {
    openBoxes();
    const { controller } = renderShell();
    act(() => editorStore.getState().setTool('zoom'));
    expect(container!.textContent).not.toContain('滚动所有窗口');
    type(input(t.options.zoomLevel), '50*3');
    press(input(t.options.zoomLevel), 'Enter');
    expect(controller.zoomTo).toHaveBeenCalledWith(1.5);
  });
});

describe('选项栏：自由变换', () => {
  const start = { x: 72, y: 72, width: 144, height: 72 };
  function transforming(patch: Partial<TransformSession> = {}) {
    openBoxes();
    select('r1');
    act(() =>
      editorStore.getState().setTransform({
        documentId: 'bar-doc',
        ids: ['r1'],
        start,
        pose: startPose(start),
        past: [],
        lockRatio: false,
        uniform: null,
        distort: null,
        rotate: null,
        origins: new Map(),
        pageOrigin: { x: 0, y: 0 },
        ...patch,
      }),
    );
  }
  const session = () => editorStore.getState().transform!;
  const enter = (label: string, value: string) => {
    type(input(label), value);
    press(input(label), 'Enter');
  };

  afterEach(() => {
    act(() => {
      editorStore.getState().setTransform(null);
      editorStore.getState().closeDocument('bar-doc');
      editorStore.getState().setLockRatio(false);
    });
  });

  it('换成变换的那一套：改数字马上改预览，每改一次能撤一步', () => {
    transforming();
    renderShell();
    expect(container!.querySelector('.mg-current-tool')!.textContent).toBe(t.transform.bar);
    expect(input(t.transform.pivotX).value).toBe('50.80');
    enter(t.transform.pivotX, '50.8+10');
    enter(t.transform.angle, '90');
    enter(t.transform.width, '200');
    const params = poseParams(session().pose);
    expect(params.position.x).toBeCloseTo(mmToPt(60.8), 6);
    expect(params.angle).toBeCloseTo(90, 6);
    expect(params.scaleX).toBeCloseTo(2, 6);
    expect(params.scaleY).toBeCloseTo(1, 6);
    expect(session().past).toHaveLength(3);
  });

  it('框里没改过时回车确定、Esc 取消；按钮也一样', () => {
    transforming();
    const { controller, run } = renderShell();
    press(input(t.transform.angle), 'Enter');
    press(input(t.transform.angle), 'Escape');
    expect([
      controller.commitTransform.mock.calls.length,
      controller.cancelTransform.mock.calls.length,
    ]).toEqual([1, 1]);
    // 改了还没回车就按 Esc：只把这个框改回去
    type(input(t.transform.angle), '30');
    press(input(t.transform.angle), 'Escape');
    expect(input(t.transform.angle).value).toBe('0.00');
    expect(controller.cancelTransform).toHaveBeenCalledTimes(1);
    act(() => textButton(t.transform.flipHorizontal).click());
    expect(run).toHaveBeenCalledWith('object.flipHorizontal');
    act(() => textButton(t.transform.confirm).click());
    act(() => textButton(t.transform.cancel).click());
    expect(controller.commitTransform).toHaveBeenCalledTimes(2);
    expect(controller.cancelTransform).toHaveBeenCalledTimes(2);
  });

  it('锁着时改宽，高按同样的倍数跟着改；翻不得的不收负数', () => {
    transforming({ lockRatio: true, distort: t.transform.barcodeNoDistort });
    renderShell();
    enter(t.transform.width, '150');
    expect(poseParams(session().pose).scaleY).toBeCloseTo(1.5, 6);
    enter(t.transform.height, '-100');
    expect(poseParams(session().pose).scaleY).toBeCloseTo(1.5, 6);
    expect(editorStore.getState().statusMessage?.text).toBe(t.transform.barcodeNoDistort);
    expect(input(t.transform.skew).disabled).toBe(true);
    expect(textButton(t.transform.flipVertical).disabled).toBe(true);
  });

  it('九宫格选参考点，方向键在里面换，整组只占一个 Tab 位', () => {
    transforming();
    renderShell();
    const radios = () => [...container!.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, -1, -1, -1, 0, -1, -1, -1, -1]);
    act(() => button(t.transform.pivotAt[0]!).click());
    expect(session().pose.pivot).toEqual({ x: 72, y: 72 });
    const event = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true });
    act(() => radios()[0]!.dispatchEvent(event));
    expect(session().pose.pivot).toEqual({ x: 144, y: 72 });
    expect(radios()[1]!.getAttribute('aria-checked')).toBe('true');
  });
});

describe('选项栏：吸管', () => {
  const roleButton = (name: string) =>
    container!.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

  it('用到填充还是描边：和颜色面板是同一个开关', () => {
    render();
    selectTool('eyedropper');
    expect(container!.textContent).toContain(t.colors.eyedropperHint);
    expect(container!.textContent).not.toContain(t.options.cropHint);
    expect(roleButton(t.properties.fill).getAttribute('aria-pressed')).toBe('true');
    act(() => roleButton(t.properties.stroke).click());
    expect(editorStore.getState().paintRole).toBe('stroke');
    act(() => editorStore.getState().setPaintRole('fill'));
    expect(roleButton(t.properties.stroke).getAttribute('aria-pressed')).toBe('false');
  });

  it('写着上次吸到的颜色，没吸过时说没吸过', () => {
    render();
    selectTool('eyedropper');
    expect(container!.textContent).toContain(t.colors.notPicked);
    act(() =>
      editorStore.getState().setLastPicked({
        hex: '#00e6e6',
        original: { color: { space: 'cmyk', components: [1, 0, 0, 0] } },
      }),
    );
    expect(container!.textContent).toContain('CMYK 100/0/0/0');
  });
});

describe('选项栏：文字工具', () => {
  it('文字工具：字号框默认 12，旁边是操作提示；别的工具没有字号框', () => {
    render();
    expect(sizeBox()).toBeNull();
    selectTool('text');
    expect(sizeBox()!.value).toBe('12');
    expect(container!.textContent).toContain(t.options.textToolHint);
    expect(container!.textContent).not.toContain(t.options.cropHint);
    expect(container!.textContent).toContain('pt');

    selectTool('select');
    expect(sizeBox()).toBeNull();
    selectTool('crop');
    expect(sizeBox()).toBeNull();
    expect(container!.textContent).toContain(t.options.cropHint);
    expect(container!.textContent).not.toContain(t.options.textToolHint);
  });

  it('写一个范围里的数：立刻存进 store，新建文字用它；换了工具再回来还记着', () => {
    render();
    selectTool('text');
    type(sizeBox()!, '24');
    expect(editorStore.getState().textSize).toBe(24);
    expect(sizeBox()!.getAttribute('aria-invalid')).toBeNull();
    type(sizeBox()!, '10.5');
    expect(editorStore.getState().textSize).toBe(10.5);

    selectTool('select');
    selectTool('text');
    expect(sizeBox()!.value).toBe('10.5');
  });

  it('范围是 4–200 pt，两头都收；超出范围、不是数、空的不存，框标红，离开时恢复原值', () => {
    render();
    selectTool('text');
    for (const ok of [TEXT_SIZE_MIN, TEXT_SIZE_MAX]) {
      type(sizeBox()!, String(ok));
      expect(editorStore.getState().textSize).toBe(ok);
    }
    type(sizeBox()!, '12');
    for (const bad of ['3.9', '200.5', '0', '-8', 'abc', '', '  ', '1e9']) {
      type(sizeBox()!, bad);
      expect(editorStore.getState().textSize).toBe(12);
      expect(sizeBox()!.getAttribute('aria-invalid')).toBe('true');
      expect(sizeBox()!.title).toBe(format(t.options.textSizeRange, { min: 4, max: 200 }));
      expect(sizeBox()!.className).toContain('mg-bad');
    }
    // 框里还留着写错的字，离开时恢复成存着的字号
    act(() => sizeBox()!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(sizeBox()!.value).toBe('12');
    expect(sizeBox()!.getAttribute('aria-invalid')).toBeNull();
  });

  it('上下方向键加减 1，到 4 和 200 为止', () => {
    render();
    selectTool('text');
    expect(press(sizeBox()!, 'ArrowUp').defaultPrevented).toBe(true);
    expect(editorStore.getState().textSize).toBe(13);
    press(sizeBox()!, 'ArrowDown');
    press(sizeBox()!, 'ArrowDown');
    expect(editorStore.getState().textSize).toBe(11);
    expect(sizeBox()!.value).toBe('11');
    type(sizeBox()!, String(TEXT_SIZE_MIN));
    press(sizeBox()!, 'ArrowDown');
    expect(editorStore.getState().textSize).toBe(TEXT_SIZE_MIN);
    type(sizeBox()!, String(TEXT_SIZE_MAX));
    press(sizeBox()!, 'ArrowUp');
    expect(editorStore.getState().textSize).toBe(TEXT_SIZE_MAX);
    // 框里写着不对的字时按方向键：从存着的字号起算
    type(sizeBox()!, 'abc');
    press(sizeBox()!, 'ArrowDown');
    expect(editorStore.getState().textSize).toBe(TEXT_SIZE_MAX - 1);
    expect(sizeBox()!.getAttribute('aria-invalid')).toBeNull();
  });

  it('回车、Esc：收起正在写的，焦点还给编辑框；写错了的回车恢复原值', () => {
    const { focusTextEdit } = render();
    selectTool('text');
    type(sizeBox()!, '18');
    press(sizeBox()!, 'Enter');
    expect(focusTextEdit).toHaveBeenCalledTimes(1);
    expect(sizeBox()!.value).toBe('18');

    type(sizeBox()!, '999');
    press(sizeBox()!, 'Escape');
    expect(focusTextEdit).toHaveBeenCalledTimes(2);
    expect(sizeBox()!.value).toBe('18');
    expect(editorStore.getState().textSize).toBe(18);
  });

  it('输入法选字时的回车不算', () => {
    const { focusTextEdit } = render();
    selectTool('text');
    type(sizeBox()!, '18');
    press(sizeBox()!, 'Enter', { isComposing: true });
    expect(focusTextEdit).not.toHaveBeenCalled();
  });

  it('点这个框不算点到编辑框外面：整块带着 data-keeps-text-edit', () => {
    render();
    selectTool('text');
    expect(sizeBox()!.closest('[data-keeps-text-edit]')).not.toBeNull();
  });

  it('点“字号”“pt”这几个字时拦下按下去的默认动作（编辑框不失焦）；点输入框本身照常', () => {
    render();
    selectTool('text');
    const press = (target: Element) => {
      const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      act(() => {
        target.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    const caption = container!.querySelector('.mg-text-size > span')!;
    expect(caption.textContent).toBe(t.options.textSize);
    expect(press(caption)).toBe(true);
    expect(press(container!.querySelector('.mg-text-size .mg-field-unit')!)).toBe(true);
    expect(press(sizeBox()!)).toBe(false);
  });

  it('store 里的字号被别处改了（不在输入时）：框跟着变', () => {
    render();
    selectTool('text');
    act(() => editorStore.getState().setTextSize(30));
    expect(sizeBox()!.value).toBe('30');
  });
});

describe('选项栏：文字工具的字体', () => {
  const fontBox = () =>
    container!.querySelector<HTMLButtonElement>(`button[aria-label="${t.fontPicker.label}"]`);
  const optionNamed = (name: string) =>
    [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => entry.textContent === name,
    )!;
  const pick = (name: string) => {
    act(() => fontBox()!.click());
    act(() => optionNamed(name).click());
  };

  it('字体框在字号框前面，是窄的；别的工具没有', () => {
    render();
    expect(fontBox()).toBeNull();
    selectTool('text');
    expect(fontBox()).not.toBeNull();
    expect(fontBox()!.textContent).toContain(t.fontPicker.auto);
    expect(container!.querySelector('.mg-font-picker')!.classList.contains('mg-compact')).toBe(
      true,
    );
    const order = fontBox()!.compareDocumentPosition(sizeBox()!);
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    selectTool('select');
    expect(fontBox()).toBeNull();
  });

  it('选一款字体：新建文字用它，选好之后焦点还给编辑框；换了工具再回来还记着', () => {
    const { focusTextEdit } = render();
    selectTool('text');
    pick('黑体');
    expect(editorStore.getState().textFont).toBe('黑体');
    expect(fontBox()!.textContent).toContain('黑体');
    expect(focusTextEdit).toHaveBeenCalledTimes(1);

    selectTool('select');
    selectTool('text');
    expect(fontBox()!.textContent).toContain('黑体');
    pick(t.fontPicker.auto);
    expect(editorStore.getState().textFont).toBe('');
  });

  it('别处（字符面板）改了字体，这里跟着变', () => {
    render();
    selectTool('text');
    act(() => editorStore.getState().setTextStyle({ font: 'Arial' }));
    expect(fontBox()!.textContent).toContain('Arial');
  });

  it('换到没有粗体、斜体的字体：开着的粗体、斜体一起关掉', () => {
    render();
    selectTool('text');
    act(() => editorStore.getState().setTextStyle({ font: 'Arial', bold: true, italic: true }));
    pick('宋体');
    expect(editorStore.getState().textFont).toBe('宋体');
    expect(editorStore.getState().textBold).toBe(false);
    expect(editorStore.getState().textItalic).toBe(false);
  });

  it('点字体框不算点到编辑框外面：带 data-keeps-text-edit，按下鼠标不夺走编辑框的焦点', () => {
    render();
    selectTool('text');
    expect(fontBox()!.closest('[data-keeps-text-edit]')).not.toBeNull();
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      fontBox()!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('选项栏：裁剪', () => {
  afterEach(() => act(() => editorStore.getState().closeDocument('crop-doc')));

  /** 引擎打开的两页文档；`uncropped` 是知道没有裁过的页。 */
  function renderCrop(uncropped: readonly number[] = [], host: Partial<EditorHost> = {}) {
    act(() => {
      editorStore.getState().openDocument({
        id: 'crop-doc',
        name: '测试.pdf',
        dirty: false,
        version: 0,
        pages: [0, 1].map((index) => ({
          index,
          width: 600,
          height: 800,
          objects: [],
          ...(uncropped.includes(index) ? { uncropped: true } : {}),
        })),
      });
    });
    const run = vi.fn(() => true);
    const value = {
      openDocument: () => Promise.resolve(),
      tileProvider: () => undefined,
      documentEditor: () => ({}),
      onNotice: () => () => undefined,
      resetCropBox: () => Promise.resolve(true),
      ...host,
    } as unknown as EditorHost;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <ShellContext.Provider value={{ run } as unknown as ShellCommands}>
          <EditorHostContext.Provider value={value}>
            <OptionsBar />
          </EditorHostContext.Provider>
        </ShellContext.Provider>,
      ),
    );
    selectTool('crop');
    return { run };
  }

  it('一句怎么用，“取消裁剪”交给“页面”菜单里的同一条命令', () => {
    const { run } = renderCrop();
    expect(container!.textContent).toContain(t.options.cropHint);
    const reset = textButton(t.menuItems.resetCrop);
    expect(reset.disabled).toBe(false);
    act(() => reset.click());
    expect(run).toHaveBeenCalledWith('page.resetCrop');
  });

  it('当前页知道没裁过时灰着；页面面板里还选了别的页就又能点，写着几页', () => {
    renderCrop([0]);
    expect(textButton(t.menuItems.resetCrop).disabled).toBe(true);
    act(() => editorStore.getState().setPageSelection('crop-doc', [0, 1]));
    const several = textButton(format(t.pages.resetCropSome, { n: 2 }));
    expect(several.disabled).toBe(false);
  });

  it('宿主不能取消裁剪、没有宿主打开的修改入口时灰着', () => {
    renderCrop([], { documentEditor: () => undefined });
    expect(textButton(t.menuItems.resetCrop).disabled).toBe(true);
  });
});

describe('选项栏：窄窗口里放得下', () => {
  afterEach(() => act(() => editorStore.getState().closeDocument('bar-doc')));

  const tool = (name: 'select' | 'text' | 'shape' | 'eyedropper' | 'crop' | 'zoom' | 'hand') =>
    act(() => editorStore.getState().setTool(name));
  const bar = () => container!.querySelector<HTMLElement>('.mg-options')!;
  const hint = () => container!.querySelector<HTMLElement>('.mg-hint');
  const xBox = () => container!.querySelector(`input[aria-label="${t.options.selectionX}"]`);

  it('别的工具没选中对象时不显示 X、Y、W、H，选中了才在行尾出现', () => {
    openBoxes();
    renderShell();
    for (const name of ['text', 'shape', 'eyedropper', 'crop'] as const) {
      tool(name);
      expect(xBox(), name).toBeNull();
      select('r1');
      expect(xBox(), name).not.toBeNull();
      expect(bar().lastElementChild!.className, name).toBe('mg-fields');
      select();
    }
    // 选择工具里一直在（灰着）
    tool('select');
    expect(xBox()).not.toBeNull();
  });

  it('操作提示只在没选中对象时写，悬停能看全文', () => {
    openBoxes();
    renderShell();
    const hints = [
      ['text', t.options.textToolHint],
      ['eyedropper', t.colors.eyedropperHint],
      ['crop', t.options.cropHint],
      ['zoom', t.options.zoomHint],
      ['hand', t.options.zoomHint],
    ] as const;
    for (const [name, text] of hints) {
      tool(name);
      expect(hint()!.textContent, name).toBe(text);
      expect(hint()!.title, name).toBe(text);
      select('r1');
      expect(hint(), name).toBeNull();
      select();
    }
  });

  it('放不下时鼠标滚轮上下滚当横着滚，焦点到看不见的框时滚过去', () => {
    openBoxes();
    renderShell();
    select('r1');
    let left = 0;
    Object.defineProperties(bar(), {
      scrollWidth: { value: 900, configurable: true },
      clientWidth: { value: 600, configurable: true },
      scrollLeft: { get: () => left, set: (value: number) => (left = value), configurable: true },
    });
    const wheel = (init: WheelEventInit) =>
      act(() => {
        bar().dispatchEvent(new WheelEvent('wheel', { bubbles: true, ...init }));
      });
    wheel({ deltaY: 120 });
    expect(left).toBe(120);
    // Ctrl + 滚轮是缩放；横向滚轮浏览器自己会滚
    wheel({ deltaY: 120, ctrlKey: true });
    wheel({ deltaX: 40, deltaY: 10 });
    expect(left).toBe(120);

    const field = input(t.options.selectionX);
    const scrollIntoView = vi.fn();
    field.scrollIntoView = scrollIntoView;
    act(() => field.focus());
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });
});
