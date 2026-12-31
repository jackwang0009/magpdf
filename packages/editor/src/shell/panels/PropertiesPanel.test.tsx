// @vitest-environment jsdom
import { COMPONENT_DEFS } from '@magpdf/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DocumentEditor,
  EditFeedback,
  PageTransform,
  StyleInfo,
  TextInfo,
} from '../../document/documentEditor';
import { paramVisible, readParam } from '../../document/componentParams';
import type { ParamValue } from '../../document/componentParams';
import {
  COMPONENT_DEFAULTS,
  PLACEABLE_COMPONENTS,
  mockComponentObject,
} from '../../document/components';
import type { PageObject } from '../../document/types';
import { FAKE_FONTS } from '../../engine/fakeEngine';
import { mmToPt } from '../../geometry';
import { format, t } from '../../i18n';
import { editorStore } from '../../store/editorStore';
import { EditorHostContext } from '../editorHost';
import type { EditorHost } from '../editorHost';
import { TEXT_NAMES_DELAY_MS } from '../textNames';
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

beforeEach(() => {
  editorStore.getState().openDocument({
    id: 'props-doc',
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
  editorStore.getState().closeDocument('props-doc');
});

function render(): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<PropertiesPanel />));
  return container;
}

/** 像用户那样改输入框：React 认的是原生 setter 加 input 事件。 */
function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 宿主打开的文档：文字、颜色向修改入口读，改了交给它。 */
function withEditor(info: TextInfo | null, style: StyleInfo = { fill: null, stroke: null }) {
  const calls: [string, string][] = [];
  const fills: [readonly string[], string][] = [];
  const transforms: PageTransform[][] = [];
  const names: [string, string][] = [];
  const editor: DocumentEditor = {
    transformObjects: (changes) => transforms.push([...changes]),
    deleteObjects: () => undefined,
    placeComponent: () => undefined,
    updateComponent: () => undefined,
    setField: (id, name) => names.push([id, name]),
    readText: () => Promise.resolve(info),
    setText: (id, text) => calls.push([id, text]),
    readStyle: () => Promise.resolve(style),
    setFill: (ids, color) => fills.push([ids, color]),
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
  return { host, calls, fills, transforms, names };
}

async function renderWith(host: EditorHost): Promise<HTMLDivElement> {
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

/** 第 1 页上放一个对象并选中它。 */
function addObject(object: PageObject) {
  act(() => {
    const state = editorStore.getState();
    const snapshot = state.documents['props-doc']!.snapshot;
    state.updateSnapshot('props-doc', {
      ...snapshot,
      pages: [{ ...snapshot.pages[0]!, objects: [object] }],
    });
    state.setSelection('props-doc', [object.id]);
  });
}

function placed() {
  return editorStore.getState().documents['props-doc']!.snapshot.pages[0]!.objects[0]!;
}

describe('属性面板：位置和大小', () => {
  function addRect() {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [
          {
            ...snapshot.pages[0]!,
            objects: [
              {
                id: 'r1',
                type: 'path',
                name: '框',
                bbox: { x: 72, y: 72, width: 144, height: 72 },
              },
            ],
          },
        ],
      });
      state.setSelection('props-doc', ['r1']);
    });
  }
  const field = (view: HTMLElement, label: string) =>
    view.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const bbox = () =>
    editorStore.getState().documents['props-doc']!.snapshot.pages[0]!.objects[0]!.bbox;

  it('X、Y、宽、高按 mm 显示；改了回车生效，写错了恢复原值', () => {
    addRect();
    const view = render();
    expect(field(view, t.options.x).value).toBe('25.40');
    expect(field(view, t.options.w).value).toBe('50.80');

    type(field(view, t.options.x), '50');
    act(() =>
      field(view, t.options.x).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(bbox().x).toBeCloseTo(mmToPt(50), 6);
    expect(field(view, t.options.x).value).toBe('50.00');

    type(field(view, t.options.w), '25.4');
    act(() =>
      field(view, t.options.w).dispatchEvent(new FocusEvent('focusout', { bubbles: true })),
    );
    expect(bbox().width).toBeCloseTo(72, 6);
    expect(bbox().x).toBeCloseTo(mmToPt(50), 6);

    type(field(view, t.options.h), '-3');
    act(() =>
      field(view, t.options.h).dispatchEvent(new FocusEvent('focusout', { bubbles: true })),
    );
    expect(bbox().height).toBe(72);
    expect(field(view, t.options.h).value).toBe('25.40');
  });

  it('长度的单位写在“变换”的标题里，换了单位跟着换（框里只放数，窄面板里才放得下）', () => {
    addRect();
    const view = render();
    const title = () =>
      view.querySelector('.mg-transform-grid')!.closest('section')!.querySelector('h3')!;
    expect(title().textContent).toBe('变换（mm）');
    const before = editorStore.getState().settings;
    act(() => editorStore.getState().setSettings({ ...before, unit: 'pt' }));
    expect(title().textContent).toBe('变换（pt）');
    act(() => editorStore.getState().setSettings(before));
  });

  it('组件的宽、高不能直接改；只能叠加内容的页上原有的对象什么都不能改', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'code128', { x: 30, y: 40 }));
    let view = render();
    expect(field(view, t.options.x).disabled).toBe(false);
    expect(field(view, t.options.w).disabled).toBe(true);
    expect(view.textContent).toContain(t.properties.componentSizeHint);
    act(() => root?.unmount());
    container?.remove();

    addRect();
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' } }],
      });
    });
    view = render();
    for (const label of [t.options.x, t.options.y, t.options.w, t.options.h]) {
      expect(field(view, label).disabled).toBe(true);
    }
  });
});

describe('属性面板：图片、印章、签名', () => {
  const sealObject = (image: PageObject['image']): PageObject => ({
    id: 'p0-9',
    type: 'image',
    name: '公章.png',
    bbox: { x: 30, y: 40, width: 100, height: 100 },
    added: true,
    ...(image ? { image } : {}),
  });
  const withOpacity = () => {
    const opacities: [string, number][] = [];
    const { host } = withEditor(null);
    const editor = host.documentEditor('props-doc')!;
    editor.setImageOpacity = (id, opacity) => opacities.push([id, opacity]);
    return { host, opacities };
  };

  it('印章显示像素、分辨率和不透明度；改不透明度交给修改入口，超出 30–100 的不发', async () => {
    const { host, opacities } = withOpacity();
    addObject(
      sealObject({
        kind: 'seal',
        name: '公章.png',
        pixelWidth: 400,
        pixelHeight: 400,
        dpi: 288,
        opacity: 0.95,
      }),
    );
    const view = await renderWith(host);
    const titles = [...view.querySelectorAll('.mg-property-section h3')].map((h) => h.textContent);
    expect(titles).toContain(t.components.items.seal);
    expect(view.textContent).toContain('400 × 400');
    expect(view.textContent).not.toContain(t.properties.imageLowDpi);
    const input = view.querySelector<HTMLInputElement>('#mg-image-opacity')!;
    expect(input.value).toBe('95');

    type(input, '60');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(opacities).toEqual([['p0-9', 0.6]]);

    type(input, '20');
    act(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(opacities).toHaveLength(1);
    expect(view.querySelector('[role="alert"]')?.textContent).toContain(
      t.properties.imageOpacityRange,
    );
    // Esc 回到现在的值
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(input.value).toBe('95');
    expect(view.querySelector('[role="alert"]')).toBeNull();
  });

  it('普通图片没有不透明度；分辨率低于 150 dpi 时提示可能模糊', async () => {
    const { host } = withOpacity();
    addObject(
      sealObject({ kind: 'image', name: 'photo.png', pixelWidth: 100, pixelHeight: 100, dpi: 72 }),
    );
    const view = await renderWith(host);
    const titles = [...view.querySelectorAll('.mg-property-section h3')].map((h) => h.textContent);
    expect(titles).toContain(t.components.items.image);
    expect(view.querySelector('#mg-image-opacity')).toBeNull();
    expect(view.textContent).toContain(t.properties.imageLowDpi);
  });

  it('只能叠加内容的页上原有的印章：不透明度只读', async () => {
    const { host } = withOpacity();
    const { added: _added, ...original } = sealObject({
      kind: 'signature',
      name: 'sign.png',
      pixelWidth: 300,
      pixelHeight: 100,
      dpi: 300,
      opacity: 0.8,
    });
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' }, objects: [original] }],
      });
      state.setSelection('props-doc', [original.id]);
    });
    const view = await renderWith(host);
    const input = view.querySelector<HTMLInputElement>('#mg-image-opacity')!;
    expect(input.value).toBe('80');
    expect(input.disabled).toBe(true);
  });

  it('骑缝章的一条分片：标题写“骑缝章 第几条/一共几条”，不是各条都一样的文件名；不透明度照样能改', async () => {
    const { host, opacities } = withOpacity();
    addObject(
      sealObject({
        kind: 'seal',
        name: '公章.png',
        pixelWidth: 40,
        pixelHeight: 100,
        dpi: 288,
        opacity: 0.95,
        seam: { group: 'seam-1', index: 2, count: 5 },
      }),
    );
    const view = await renderWith(host);
    const title = view.querySelector('.mg-props-name')!;
    expect(title.textContent).toBe('骑缝章 2/5');
    expect(title.getAttribute('title')).toBe('骑缝章 2/5');
    const input = view.querySelector<HTMLInputElement>('#mg-image-opacity')!;
    type(input, '70');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(opacities).toEqual([['p0-9', 0.7]]);
  });
});

describe('属性面板：组件参数', () => {
  it.each(PLACEABLE_COMPONENTS)(
    '参数区按参数定义生成（%s）：每个显示的参数一个输入框，标签和单位来自定义',
    (kind) => {
      act(() => editorStore.getState().placeComponent('props-doc', 0, kind, { x: 30, y: 40 }));
      const view = render();
      const def = COMPONENT_DEFS.find((entry) => entry.kind === kind)!;
      const form = view.querySelector('.mg-params-form')!;
      const labels = [...form.querySelectorAll('label')].map((label) => label.textContent);
      for (const param of def.params) {
        const id = `mg-comp-${param.key.replace(/\./g, '-').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
        const field = form.querySelector(`#${id}`);
        // 显示条件不满足的不显示：勾选框没有说明时的说明位置和字号，货代编号不要条码时的条高
        const values = placed().component!.values;
        const hidden = !paramVisible(def, param, (key) => readParam(values, key));
        expect(field === null, `${kind}.${param.key}`).toBe(hidden);
        if (hidden) continue;
        expect(labels).toContain(param.label);
        if (param.unit) {
          expect(field!.closest('.mg-props-number')?.textContent).toContain(param.unit);
        }
      }
      if (def.note) expect(view.textContent).toContain(def.note);
    },
  );

  it('QR 码模块小于 0.3 mm 时提示可能不易识读（参数定义里的 warning）', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'qr', { x: 30, y: 40 }));
    const view = render();
    const warning = COMPONENT_DEFS.find((def) => def.kind === 'qr')!.params.find(
      (param) => param.key === 'size',
    )!.warning!.message;
    expect(view.textContent).not.toContain(warning);
    const size = view.querySelector<HTMLInputElement>('#mg-comp-size')!;
    type(size, '0.2');
    act(() => size.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(placed().component?.values.size).toBeCloseTo(mmToPt(0.2), 9);
    expect(view.textContent).toContain(warning);
  });

  it('箱号校验位不对：输入框标红、给出正确的箱号，照样生成；选了条码才显示条高', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'container', { x: 30, y: 40 }));
    const view = render();
    expect(view.querySelector('#mg-comp-extra-bar-height')).toBeNull();
    const content = view.querySelector<HTMLInputElement>('#mg-comp-content')!;
    type(content, 'CSQU3054384');
    act(() => content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(placed().component?.values.content).toBe('CSQU3054384');
    expect(view.querySelector('#mg-comp-content')!.className).toContain('mg-bad');
    expect(view.textContent).toContain('校验位应为 3，正确的箱号是 CSQU3054383');

    const barcode = view.querySelector<HTMLSelectElement>('#mg-comp-extra-barcode')!;
    act(() => {
      barcode.value = 'code128';
      barcode.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // 只把改了的那一项交给引擎，其余的特有参数不动
    expect(placed().component?.values.extra).toMatchObject({
      barcode: 'code128',
      sizeType: '40HQ',
      layout: 'labeled',
    });
    const height = view.querySelector<HTMLInputElement>('#mg-comp-extra-bar-height')!;
    expect(height.value).toBe('10');
    type(height, '5.5');
    act(() => height.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(placed().component?.values.extra?.barHeight).toBeCloseTo(mmToPt(5.5), 9);
    expect(view.textContent).toContain('条高低于 6.35 mm 时，扫描枪可能读不出');

    const seal = view.querySelector<HTMLInputElement>('#mg-comp-extra-seal-no')!;
    type(seal, 'AB1');
    act(() => seal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(view.textContent).toContain('封号要是 4–20 位字母或数字');
    expect(placed().component?.values.extra?.sealNo).toBe('');
  });

  it('大写数量与金额：按类型显示参数；选了自定义单位才显示、才要填', () => {
    act(() =>
      editorStore.getState().placeComponent('props-doc', 0, 'amountwords', { x: 30, y: 40 }),
    );
    const view = render();
    const choose = (id: string, value: string) => {
      const select = view.querySelector<HTMLSelectElement>(id)!;
      act(() => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    const shown = (id: string) => view.querySelector(id) !== null;
    expect(shown('#mg-comp-extra-unit')).toBe(true);
    expect(shown('#mg-comp-extra-currency')).toBe(false);
    expect(shown('#mg-comp-extra-custom-unit')).toBe(false);

    choose('#mg-comp-extra-unit', 'custom');
    // 自定义单位空着：不发给引擎，指出要填
    expect(shown('#mg-comp-extra-custom-unit')).toBe(true);
    expect(view.textContent).toContain('自定义单位不能是空的');
    expect(placed().component?.values.extra?.unit).toBe('CARTONS');
    const custom = view.querySelector<HTMLInputElement>('#mg-comp-extra-custom-unit')!;
    type(custom, 'SKIDS');
    act(() => custom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(placed().component?.values.extra).toMatchObject({ unit: 'custom', customUnit: 'SKIDS' });

    choose('#mg-comp-extra-mode', 'amountCny');
    expect(placed().component?.values.extra?.mode).toBe('amountCny');
    expect(shown('#mg-comp-extra-unit')).toBe(false);
    expect(shown('#mg-comp-extra-custom-unit')).toBe(false);
    expect(shown('#mg-comp-extra-cny-prefix')).toBe(true);

    const content = view.querySelector<HTMLInputElement>('#mg-comp-content')!;
    type(content, '1.234');
    act(() => content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(view.textContent).toContain('金额要写成数字，最多两位小数，如 1,234.56');
  });

  it('勾选框可切换状态并编辑说明，局部更新保留其他样式', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'checkbox', { x: 30, y: 40 }));
    const view = render();
    const state = view.querySelector<HTMLSelectElement>('#mg-comp-checkbox-state')!;
    const label = view.querySelector<HTMLInputElement>('#mg-comp-content')!;
    expect(state.value).toBe('empty');
    expect(label.value).toBe('');
    type(label, '运费预付');
    const side = view.querySelector<HTMLSelectElement>('#mg-comp-checkbox-label-side')!;
    act(() => {
      side.value = 'left';
      side.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const stateAfterLabel = view.querySelector<HTMLSelectElement>('#mg-comp-checkbox-state')!;
    act(() => {
      stateAfterLabel.value = 'check';
      stateAfterLabel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(placed().component?.values).toMatchObject({
      content: '运费预付',
      checkbox: { state: 'check', labelSide: 'left', fontSize: 8 },
    });

    const weight = view.querySelector<HTMLInputElement>('#mg-comp-checkbox-line-width')!;
    type(weight, '2');
    act(() => weight.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(view.querySelector('[role="alert"]')?.textContent).toContain('线宽不能超过边长的 25%');
    expect(placed().component?.values.checkbox?.lineWidth).toBeCloseTo(mmToPt(0.25));
  });

  it('日期可指定闰日并换显示格式，图层名称随显示格式更新', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'date', { x: 30, y: 40 }));
    const view = render();
    const date = view.querySelector<HTMLInputElement>('input[type="date"]')!;
    const format = view.querySelector<HTMLSelectElement>('#mg-comp-date-format')!;
    expect(format.value).toBe('YYYY-MM-DD');
    expect(date.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    type(date, '2024-02-29');
    act(() => {
      format.value = 'MMM. DD, YYYY';
      format.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(placed().component?.values).toMatchObject({
      content: '2024-02-29',
      dateFormat: 'MMM. DD, YYYY',
    });
    expect(placed().name).toBe('日期 · FEB. 29, 2024');
  });

  it('QR 码可调整纠错等级与毫米尺寸，多行内容用 Ctrl+Enter 提交', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'qr', { x: 30, y: 40 }));
    const view = render();
    const size = view.querySelector<HTMLInputElement>('#mg-comp-size')!;
    const level = view.querySelector<HTMLSelectElement>('#mg-comp-ec-level')!;
    expect(size.value).toBe('0.5');
    expect(level.value).toBe('M');

    type(size, '0.75');
    act(() => {
      level.value = 'H';
      level.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(placed().component?.values).toEqual({
      content: 'SAMPLE-QR-0001',
      size: mmToPt(0.75),
      ecLevel: 'H',
    });

    const content = view.querySelector<HTMLTextAreaElement>('textarea#mg-comp-content')!;
    type(content, '箱号 ABC\n第二行');
    act(() => content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(placed().component?.values.content).toBe('SAMPLE-QR-0001');
    act(() =>
      content.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
      ),
    );
    expect(placed().component?.values.content).toBe('箱号 ABC\n第二行');
  });

  it('文字章可选预设，保留边框和颜色并编辑多行内容', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'textstamp', { x: 30, y: 40 }));
    const view = render();
    const preset = view.querySelector<HTMLSelectElement>('#mg-comp-content-preset')!;
    expect(preset.value).toBe('TELEX RELEASED');
    expect([...preset.options].map((option) => option.textContent)).toContain('正本');
    act(() => {
      preset.value = 'ORIGINAL';
      preset.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(placed().component?.values.content).toBe('ORIGINAL');

    const color = view.querySelector<HTMLInputElement>('#mg-comp-color')!;
    type(color, '2244AA');
    const border = view.querySelector<HTMLSelectElement>('#mg-comp-border')!;
    act(() => {
      border.value = 'rounded';
      border.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const content = view.querySelector<HTMLTextAreaElement>('textarea#mg-comp-content')!;
    type(content, 'SHIPPED ON BOARD\n2026-12-07');
    act(() =>
      content.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
      ),
    );
    expect(placed().component?.values).toEqual({
      content: 'SHIPPED ON BOARD\n2026-12-07',
      size: 16,
      color: '#2244aa',
      border: 'rounded',
    });
    expect(view.querySelector<HTMLSelectElement>('#mg-comp-content-preset')!.value).toBe('');
  });

  it('文本可以手动换行：Enter 换行，Ctrl+Enter 生效；可以选对齐、改行距', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'text', { x: 30, y: 40 }));
    const view = render();
    const content = view.querySelector<HTMLTextAreaElement>('textarea#mg-comp-content')!;
    type(content, 'SHIPPER:\nMAGPDF CO., LTD.');
    act(() => content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(placed().component?.values.content).toBe('Text');
    act(() =>
      content.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
      ),
    );
    expect(placed().component?.values.content).toBe('SHIPPER:\nMAGPDF CO., LTD.');

    const align = view.querySelector<HTMLSelectElement>('#mg-comp-extra-align')!;
    expect([...align.options].map((option) => option.textContent)).toEqual([
      '靠左',
      '居中',
      '靠右',
    ]);
    act(() => {
      align.value = 'center';
      align.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const lineHeight = view.querySelector<HTMLInputElement>('#mg-comp-extra-line-height')!;
    type(lineHeight, '0.5');
    act(() =>
      lineHeight.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(view.querySelector('[role="alert"]')?.textContent).toContain('行距要在 0.8–3 之间');
    type(lineHeight, '1.5');
    act(() =>
      lineHeight.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    // 文本组件的参数定义里还有字体、粗体、斜体、颜色和框：提交时每一项都带上（没改的是默认值）
    expect(placed().component?.values).toEqual({
      content: 'SHIPPER:\nMAGPDF CO., LTD.',
      size: 12,
      color: '#000000',
      extra: {
        font: '',
        bold: false,
        italic: false,
        align: 'center',
        lineHeight: 1.5,
        tracking: 0,
        indent: 0,
        boxWidth: 0,
        boxHeight: 0,
        overflow: 'none',
        minSize: 6,
      },
    });
    // 模拟文档按两行排：行距 1.5 × 12 pt
    expect(placed().appearance).toMatchObject({
      kind: 'text',
      text: 'SHIPPER:\nMAGPDF CO., LTD.',
      align: 'center',
      lineHeight: 18,
    });
    expect(placed().bbox.height).toBeCloseTo(36, 6);
  });

  it('框宽大于 0 才有框高和超出框时，选了“缩小字号”才有最小字号；改了还没提交就跟着变', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'text', { x: 30, y: 40 }));
    const view = render();
    const param = (name: string) =>
      view.querySelector<HTMLInputElement | HTMLSelectElement>(`#mg-comp-extra-${name}`);
    expect(['box-height', 'overflow', 'min-size'].map(param)).toEqual([null, null, null]);
    type(param('box-width') as HTMLInputElement, '50');
    expect(param('box-height')).not.toBeNull();
    expect(param('overflow')).not.toBeNull();
    expect(param('min-size')).toBeNull();
    const overflow = param('overflow') as HTMLSelectElement;
    act(() => {
      overflow.value = 'shrink';
      overflow.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(param('min-size')).not.toBeNull();
    expect(placed().component!.values.extra).toMatchObject({
      boxWidth: expect.closeTo(mmToPt(50), 6),
      overflow: 'shrink',
    });
  });

  describe('文本的字体参数', () => {
    const fontButton = (view: HTMLElement) =>
      view.querySelector<HTMLButtonElement>('button#mg-comp-extra-font');
    const pick = (view: HTMLElement, name: string) => {
      act(() => fontButton(view)!.click());
      const entry = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (option) => option.textContent === name,
      );
      act(() => entry!.click());
    };
    const placeText = (extra: Record<string, string | boolean>) =>
      act(() =>
        editorStore
          .getState()
          .placeComponent('props-doc', 0, 'text', { x: 30, y: 40 }, { content: 'Hello', extra }),
      );

    it('字体是字体下拉，不是文字框；选一款马上生效，选“自动”是空字符串', () => {
      placeText({ font: 'Arial' });
      const view = render();
      expect(fontButton(view)).not.toBeNull();
      expect(view.querySelector('input#mg-comp-extra-font')).toBeNull();
      expect(fontButton(view)!.textContent).toContain('Arial');
      expect(view.querySelector('label[for="mg-comp-extra-font"]')?.textContent).toBe(
        t.fontPicker.label,
      );

      pick(view, 'Times New Roman');
      expect(placed().component?.values.extra).toMatchObject({ font: 'Times New Roman' });
      expect(fontButton(view)!.textContent).toContain('Times New Roman');
      pick(view, t.fontPicker.auto);
      expect(placed().component?.values.extra).toMatchObject({ font: '' });
      expect(fontButton(view)!.textContent).toContain(t.fontPicker.auto);
    });

    it('换到没有粗体、斜体的字体：粗体、斜体一起关掉，同一次生效', () => {
      placeText({ font: 'Arial', bold: true, italic: true });
      const view = render();
      pick(view, '宋体');
      expect(placed().component?.values.extra).toMatchObject({
        font: '宋体',
        bold: false,
        italic: false,
      });
      expect(view.querySelector<HTMLInputElement>('#mg-comp-extra-bold')?.checked).toBe(false);
      expect(view.querySelector<HTMLInputElement>('#mg-comp-extra-italic')?.checked).toBe(false);
    });

    it('只有选中文本组件时才去要系统字体；选条码不要', async () => {
      const { host } = withEditor(null);
      const listFonts = vi.fn(() => Promise.resolve(FAKE_FONTS));
      Object.assign(host.documentEditor('props-doc')!, { listFonts });
      act(() => editorStore.getState().placeComponent('props-doc', 0, 'code128', { x: 0, y: 0 }));
      await renderWith(host);
      expect(listFonts).not.toHaveBeenCalled();

      act(() => root?.unmount());
      container?.remove();
      placeText({});
      await renderWith(host);
      expect(listFonts).toHaveBeenCalledTimes(1);
    });
  });

  it('选中条码时优先显示内容和条高，校验通过后可回车提交', () => {
    act(() => editorStore.getState().placeComponent('props-doc', 0, 'code128', { x: 30, y: 40 }));
    const view = render();
    const content = view.querySelector<HTMLInputElement>('#mg-comp-content')!;
    const size = view.querySelector<HTMLInputElement>('#mg-comp-size')!;
    expect(content.value).toBe('SAMPLE-0001');
    expect(size.value).toBe('36');
    expect(view.textContent).toContain(t.properties.barHeight);
    expect(Array.from(view.querySelectorAll('input')).slice(0, 2)).toEqual([content, size]);

    type(content, '提单号');
    act(() => content.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(view.querySelector('[role="alert"]')?.textContent).toContain(
      '内容只能是英文字母、数字和常见符号（ASCII 32–126）',
    );
    expect(content.className).toContain('mg-bad');
    expect(placed().component?.values.content).toBe('SAMPLE-0001');

    type(content, 'BL-42');
    type(size, '20');
    act(() => content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(placed().component?.values).toEqual({ content: 'BL-42', size: 20 });
    expect(view.querySelector('[role="alert"]')).toBeNull();
    // 面板换成了新参数
    expect(view.querySelector<HTMLInputElement>('#mg-comp-content')!.value).toBe('BL-42');
  });

  it('只能叠加内容的页上：新加的组件照样能改，不显示只读提示', () => {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' } }],
      });
      state.placeComponent('props-doc', 0, 'text', { x: 30, y: 40 });
    });
    const view = render();
    expect(view.querySelector('.mg-props-readonly')).toBeNull();
    expect(view.querySelector<HTMLInputElement>('#mg-comp-content')!.disabled).toBe(false);
    expect(view.textContent).toContain(t.properties.fontSize);
  });
});

describe('属性面板：改原有文字', () => {
  function addText(object: Partial<PageObject> = {}) {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [
          {
            ...snapshot.pages[0]!,
            objects: [
              {
                id: 't1',
                type: 'text',
                name: '文字',
                bbox: { x: 72, y: 72, width: 144, height: 12 },
                ...object,
              },
            ],
          },
        ],
      });
      state.setSelection('props-doc', ['t1']);
    });
  }
  const textInput = (view: HTMLElement) =>
    view.querySelector<HTMLInputElement>('#mg-text-content')!;

  it('引擎的文档：读出文字、字体、字号；空的不发，改了回车交给引擎', async () => {
    addText();
    const { host, calls } = withEditor({
      content: 'BL NO. 0042',
      font: 'Helvetica',
      size: 10,
      editable: true,
    });
    const view = await renderWith(host);
    expect(textInput(view).value).toBe('BL NO. 0042');
    expect(view.textContent).toContain('Helvetica');
    expect(view.textContent).toContain('10 pt');

    type(textInput(view), '');
    act(() => textInput(view).dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(view.querySelector('[role="alert"]')?.textContent).toContain(t.properties.textEmpty);
    expect(calls).toEqual([]);

    type(textInput(view), 'BL NO. 0043');
    act(() =>
      textInput(view).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(calls).toEqual([['t1', 'BL NO. 0043']]);
    // 回车之后离开输入框不再发一遍
    act(() => textInput(view).dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(calls).toHaveLength(1);
  });

  it('输入法选字时的回车、Esc 是输入法的：不提交也不放弃；选完字再按回车才提交', async () => {
    addText();
    const { host, calls } = withEditor({
      content: 'BL NO. 0042',
      font: 'Helvetica',
      size: 10,
      editable: true,
    });
    const view = await renderWith(host);
    const press = (key: string, isComposing: boolean) =>
      act(() =>
        textInput(view).dispatchEvent(
          new KeyboardEvent('keydown', { key, isComposing, bubbles: true }),
        ),
      );

    type(textInput(view), '提单号');
    press('Enter', true);
    expect(calls).toEqual([]);
    press('Escape', true);
    expect(textInput(view).value).toBe('提单号');
    press('Enter', false);
    expect(calls).toEqual([['t1', '提单号']]);
  });

  it('不能改的文字：输入框禁用，显示原因；不是文字（引擎说的）就不显示这一节', async () => {
    addText();
    const blocked = withEditor({
      content: 'ABC',
      font: 'T3',
      size: 9,
      editable: false,
      reason: '这段文字用的是 Type 3 字体',
    });
    let view = await renderWith(blocked.host);
    expect(textInput(view).disabled).toBe(true);
    expect(view.textContent).toContain('Type 3');
    act(() => root?.unmount());
    container?.remove();

    view = await renderWith(withEditor(null).host);
    expect(textInput(view)).toBeNull();
  });

  it('模拟文档：外观里的文字，改了落在 store 上；只能叠加内容的页上不能改', () => {
    addText({
      appearance: { kind: 'text', text: 'SHIPPER', fontSize: 9, color: '#000' },
    });
    const view = render();
    expect(textInput(view).value).toBe('SHIPPER');
    type(textInput(view), 'CONSIGNEE');
    act(() =>
      textInput(view).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    const appearance = placed().appearance;
    expect(appearance?.kind === 'text' && appearance.text).toBe('CONSIGNEE');
    expect(editorStore.getState().documents['props-doc']!.history.at(-1)).toBe(t.history.setText);

    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' } }],
      });
    });
    expect(textInput(view).disabled).toBe(true);
  });
});

describe('属性面板：填入合计', () => {
  afterEach(() => vi.useRealTimers());

  const textObject = (id: string, value?: string): PageObject => ({
    id,
    type: 'text',
    name: '文字',
    bbox: { x: 72, y: 72, width: 144, height: 12 },
    ...(value === undefined
      ? {}
      : { appearance: { kind: 'text', text: value, fontSize: 9, color: '#000' } }),
  });
  const snapshot = () => editorStore.getState().documents['props-doc']!.snapshot;
  /** 换掉第 1 页上的对象。 */
  function setObjects(objects: readonly PageObject[]) {
    act(() => {
      const [page] = snapshot().pages;
      editorStore
        .getState()
        .updateSnapshot('props-doc', { ...snapshot(), pages: [{ ...page!, objects }] });
    });
  }
  /** 状态栏记下了这几个对象。 */
  const remember = (ids: readonly string[], page = 0) =>
    act(() => editorStore.getState().setLastSum('props-doc', { page, ids }));
  const select = (id: string) => act(() => editorStore.getState().setSelection('props-doc', [id]));
  const amounts = ['8,650.96', '0.00', '53.40'];
  /**
   * 第 1 页上放要填的文字 `t1`（给了 `value` 时是模拟文档的字）和几个加数 `a0`、`a1`……，状态栏记下了这几个
   * 加数；选中 `t1`。
   */
  function setup(numbers: readonly string[], value?: string) {
    setObjects([textObject('t1', value), ...numbers.map((each, i) => textObject(`a${i}`, each))]);
    if (numbers.length > 0) remember(numbers.map((_, i) => `a${i}`));
    select('t1');
  }
  const info = (content: string, editable = true): TextInfo => ({
    content,
    font: 'Helvetica',
    size: 10,
    editable,
  });
  const textInput = (view: HTMLElement) =>
    view.querySelector<HTMLInputElement>('#mg-text-content')!;
  const fillButton = (view: HTMLElement) =>
    view.querySelector<HTMLButtonElement>('button.mg-fill-sum');
  const match = (view: HTMLElement) => view.querySelector('p.mg-fill-sum')?.textContent ?? null;
  const shown = (view: HTMLElement) => [fillButton(view)?.textContent ?? null, match(view)];
  const tip = (view: HTMLElement) => view.querySelector('p.mg-sum-tip')?.textContent ?? null;

  /** 引擎的文档：对象上没有字，要从 `textNames` 读。`answer` 回答问过来的一次，记下问的是第几页。 */
  function engineSum(content: string) {
    const { host, calls } = withEditor(info(content));
    const asked: number[] = [];
    const pending: ((names: ReadonlyMap<string, string>) => void)[] = [];
    host.documentEditor('props-doc')!.textNames = (index) => {
      asked.push(index);
      return new Promise((resolve) => pending.push(resolve));
    };
    const answer = (names: Record<string, string>) =>
      act(async () => pending.shift()!(new Map(Object.entries(names))));
    return { host, calls, asked, pending, answer };
  }
  /** 等版本停住、重新问名字的那一下过去。 */
  const settle = () => act(async () => void vi.advanceTimersByTime(TEXT_NAMES_DELAY_MS));

  it('「内容」下面出按钮，按钮上照这个数的写法；点了交给引擎，带着原来的首尾空格', async () => {
    setup(amounts);
    const { host, calls } = withEditor(info(' 999.00'));
    const view = await renderWith(host);
    expect(fillButton(view)!.textContent).toBe('填入合计 8,704.36');
    expect(fillButton(view)!.title).toBe('把刚才选中的 3 个数的合计填到这里');
    // 按钮在“内容”下面，排在控件那一列
    expect(fillButton(view)!.previousElementSibling?.previousElementSibling).toBe(textInput(view));

    act(() => fillButton(view)!.click());
    expect(calls).toEqual([['t1', ' 8,704.36']]);
    expect(textInput(view).value).toBe(' 8,704.36');
    act(() => textInput(view).dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(calls).toHaveLength(1);
  });

  it('值一样：不出按钮，写一行“和刚才 3 个数的合计一致”', async () => {
    setup(amounts);
    const view = await renderWith(withEditor(info(' 8,704.36')).host);
    expect(shown(view)).toEqual([null, '和刚才 3 个数的合计一致']);
  });

  it('没有记下、目标不是数、单位不一样、文字不能改：不出按钮也不写“一致”；是数的写怎么求和', async () => {
    const cases: [readonly string[], TextInfo, string | null][] = [
      [[], info('1.00'), t.properties.sumTip],
      [amounts, info('7706.02.63'), null],
      [['1 KG', '2 KG'], info('9.9%'), t.properties.sumTip],
      [amounts, info('1.00', false), t.properties.sumTip],
    ];
    for (const [numbers, read, line] of cases) {
      act(() => {
        editorStore.getState().closeDocument('props-doc');
        editorStore.getState().openDocument({
          id: 'props-doc',
          name: '测试.pdf',
          dirty: false,
          version: 0,
          pages: [{ index: 0, width: 600, height: 800, objects: [] }],
        });
      });
      setup(numbers);
      const view = await renderWith(withEditor(read).host);
      expect(shown(view), read.content).toEqual([null, null]);
      expect(tip(view), read.content).toBe(line);
      act(() => root?.unmount());
      container?.remove();
    }
  });

  it('单选一个数、没记着合计：「内容」下面写怎么求和；换成“填入合计”或“一致”时不写', async () => {
    setup([], '1.00');
    const view = render();
    expect(tip(view)).toBe('按住 Shift 再点别的数，可以求和');
    const line = view.querySelector('p.mg-sum-tip')!;
    expect(line.previousElementSibling?.previousElementSibling).toBe(textInput(view));

    remember(['a0', 'a1']);
    // 记下的两个加数现在不在页上：还是只写怎么求和
    expect(shown(view)).toEqual([null, null]);
    expect(tip(view)).toBe(t.properties.sumTip);
    setObjects([textObject('t1', '1.00'), textObject('a0', '2.00'), textObject('a1', '3.00')]);
    expect(shown(view)).toEqual(['填入合计 5.00', null]);
    expect(tip(view)).toBeNull();
    act(() => fillButton(view)!.click());
    expect(shown(view)).toEqual([null, '和刚才 2 个数的合计一致']);
    expect(tip(view)).toBeNull();
  });

  it('选了几个数：“已选 n 个对象”和变换之间是合计那一块', () => {
    setObjects(amounts.map((each, i) => textObject(`a${i}`, each)));
    act(() => editorStore.getState().setSelection('props-doc', ['a0', 'a1', 'a2']));
    const view = render();
    const card = view.querySelector('.mg-sum-card')!;
    expect(card.querySelector('.mg-sum-total')?.textContent).toBe('合计 8,704.36');
    expect(card.querySelector('.mg-sum-rest')?.textContent).toBe('3 个数 · 平均 2,901.45');
    expect(card.querySelector('button')?.textContent).toBe(t.properties.sumCopy);
    expect(card.previousElementSibling?.textContent).toBe('已选 3 个对象');
    expect(card.nextElementSibling?.querySelector('h3')?.textContent).toBe('变换（mm）');
    expect(tip(view)).toBeNull();
  });

  it('模拟文档直接改仓库；只能叠加内容的页上没有按钮', () => {
    setup(amounts, '0.00');
    const view = render();
    act(() => fillButton(view)!.click());
    const appearance = placed().appearance;
    expect(appearance?.kind === 'text' && appearance.text).toBe('8,704.36');
    expect(match(view)).toBe('和刚才 3 个数的合计一致');

    act(() => {
      const [page] = snapshot().pages;
      editorStore.getState().updateSnapshot('props-doc', {
        ...snapshot(),
        pages: [{ ...page!, overlayOnly: { reason: '测试' } }],
      });
    });
    expect(shown(view)).toEqual([null, null]);
  });

  it('改了一个加数，合计跟着变：原来写“一致”的出按钮；不是数、单位变了、删掉一个就不出', () => {
    setup(amounts, '8,704.36');
    const view = render();
    expect(shown(view)).toEqual([null, '和刚才 3 个数的合计一致']);
    const change = (id: string, value: string) =>
      act(() => editorStore.getState().setText('props-doc', id, value));
    change('a0', '1,000.00');
    expect(shown(view)).toEqual(['填入合计 1,053.40', null]);
    act(() => fillButton(view)!.click());
    expect(shown(view)).toEqual([null, '和刚才 3 个数的合计一致']);

    for (const value of ['TBA', '53.40 KG']) {
      change('a2', value);
      expect(shown(view), value).toEqual([null, null]);
    }
    // 改回来又出
    change('a2', '46.60');
    expect(shown(view)).toEqual(['填入合计 1,046.60', null]);
    // 删掉一个：不拿剩下的两个凑一个合计
    setObjects(snapshot().pages[0]!.objects.filter((object) => object.id !== 'a1'));
    expect(shown(view)).toEqual([null, null]);
  });

  it('选中的就是记下的加数之一：什么也不出', () => {
    setup(amounts);
    select('a2');
    const view = render();
    expect(textInput(view).value).toBe('53.40');
    expect(shown(view)).toEqual([null, null]);
  });

  it('引擎的文档：字读回来之前不出；改了一个加数，读回来以后总数上是新的合计', async () => {
    vi.useFakeTimers();
    setObjects(['p0-1', 'p0-11', 'p0-12', 'p0-13'].map((id) => textObject(id)));
    remember(['p0-11', 'p0-12', 'p0-13']);
    select('p0-1');
    const { host, calls, answer } = engineSum(' 8,704.36');
    const view = await renderWith(host);
    expect(shown(view)).toEqual([null, null]);
    // 记着加数、字还没读回来：怎么求和也先不写，免得闪一下又换掉
    expect(tip(view)).toBeNull();
    const names = { 'p0-11': '8,650.96', 'p0-12': '0.00', 'p0-13': '53.40' };
    await answer(names);
    expect(shown(view)).toEqual([null, '和刚才 3 个数的合计一致']);

    // 改了第一个加数：版本往前走，新的字读回来之前不拿旧的算
    await act(async () =>
      editorStore.getState().updateSnapshot('props-doc', { ...snapshot(), version: 1 }),
    );
    expect(textInput(view).value).toBe(' 8,704.36');
    expect(shown(view)).toEqual([null, null]);
    expect(tip(view)).toBeNull();
    await settle();
    await answer({ ...names, 'p0-11': '1,000.00' });
    expect(shown(view)).toEqual(['填入合计 1,053.40', null]);
    act(() => fillButton(view)!.click());
    expect(calls).toEqual([['p0-1', ' 1,053.40']]);
  });

  it('到别的页去填：读的是加数那一页的字；那一页挪了位置也认得', async () => {
    vi.useFakeTimers();
    const page = (index: number, key: number, ids: readonly string[]) => ({
      index,
      key,
      width: 600,
      height: 800,
      objects: ids.map((id) => textObject(id)),
    });
    act(() =>
      editorStore.getState().updateSnapshot('props-doc', {
        ...snapshot(),
        pages: [page(0, 41, ['p0-11', 'p0-12']), page(1, 42, ['p1-1'])],
      }),
    );
    remember(['p0-11', 'p0-12'], 41);
    select('p1-1');
    const { host, asked, pending, answer } = engineSum('0.00');
    const view = await renderWith(host);
    /** 把问过来的都答了：按问的是第几页给字。 */
    const answerAll = async (byPage: Record<number, Record<string, string>>) => {
      while (pending.length > 0) await answer(byPage[asked[asked.length - pending.length]!] ?? {});
    };
    // 两页都问：面板标题问当前页，合计问记下的那一页
    await answerAll({ 0: { 'p0-11': '1.50', 'p0-12': '2.25' } });
    expect(asked).toContain(0);
    expect(shown(view)).toEqual(['填入合计 3.75', null]);

    // 加数那一页挪到后面：界面里的对象 id 换了页号，页面标识和对象编号没变
    await act(async () =>
      editorStore.getState().updateSnapshot('props-doc', {
        ...snapshot(),
        version: 1,
        pages: [page(0, 42, ['p0-1']), page(1, 41, ['p1-11', 'p1-12'])],
      }),
    );
    await act(async () => editorStore.getState().setSelection('props-doc', ['p0-1']));
    await settle();
    await answerAll({ 1: { 'p1-11': '1.50', 'p1-12': '2.25' } });
    expect(shown(view)).toEqual(['填入合计 3.75', null]);
  });
});

describe('属性面板：旋转', () => {
  const box = { x: 100, y: 200, width: 80, height: 40 };
  const rotateInput = (view: HTMLElement) =>
    view.querySelector<HTMLInputElement>(`input[aria-label="${t.properties.rotation}"]`)!;
  const press = (input: HTMLInputElement, key: string) =>
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

  it('引擎的文档：输入角度回车，交给修改入口的是绕对象中心的旋转，然后清空；0 度、写错的不发', async () => {
    addObject({ id: 'r1', type: 'path', name: '框', bbox: box });
    const { host, transforms } = withEditor(null);
    const view = await renderWith(host);
    const input = rotateInput(view);
    type(input, '90°');
    press(input, 'Enter');
    expect(input.value).toBe('');
    expect(transforms).toHaveLength(1);
    const [change] = transforms[0]!;
    expect(change).toMatchObject({ page: 0, ids: ['r1'] });
    const m = change!.matrix;
    // 中心 (140, 220) 不动，转 90°
    expect(m[0] * 140 + m[2] * 220 + m[4]).toBeCloseTo(140, 6);
    expect(m[1] * 140 + m[3] * 220 + m[5]).toBeCloseTo(220, 6);
    expect(m[1]).toBeCloseTo(1, 9);
    for (const wrong of ['0', '360', '向右', '']) {
      type(input, wrong);
      press(input, 'Enter');
    }
    expect(transforms).toHaveLength(1);
  });

  it('模拟文档转不了；只能叠加内容的页上原有的对象也转不了：输入框是灰的', async () => {
    addObject({ id: 'r1', type: 'path', name: '框', bbox: box });
    let view = render();
    expect(rotateInput(view).disabled).toBe(true);
    act(() => root?.unmount());
    container?.remove();

    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' } }],
      });
    });
    view = await renderWith(withEditor(null).host);
    expect(rotateInput(view).disabled).toBe(true);
  });
});

describe('属性面板：颜色', () => {
  const box = { x: 72, y: 72, width: 144, height: 72 };
  const fillInput = (view: HTMLElement) => view.querySelector<HTMLInputElement>('#mg-fill');
  const press = (input: HTMLInputElement, key: string) =>
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

  it('引擎的文档：读出填充色和描边色；写错了不发、标出原因，写对了回车交给引擎，不重复发', async () => {
    addObject({ id: 'r1', type: 'path', name: '框', bbox: box });
    const { host, fills } = withEditor(null, { fill: '#cc3333', stroke: '#000000' });
    const view = await renderWith(host);
    const input = fillInput(view)!;
    expect(input.value).toBe('#cc3333');
    expect(view.textContent).toContain(t.properties.stroke);
    // 这个修改入口只会改填充色：描边色照样读出来，框是灰的，也没有“无”按钮
    const stroke = view.querySelector<HTMLInputElement>('#mg-stroke')!;
    expect(stroke.value).toBe('#000000');
    expect(stroke.disabled).toBe(true);
    expect(view.querySelector(`[aria-label="${t.shapes.noFill}"]`)).toBeNull();

    type(input, '红色');
    press(input, 'Enter');
    expect(view.querySelector('[role="alert"]')?.textContent).toContain(t.properties.colorInvalid);
    expect(fills).toEqual([]);

    type(input, '1A6FD0');
    press(input, 'Enter');
    expect(fills).toEqual([[['r1'], '#1a6fd0']]);
    expect(input.value).toBe('#1a6fd0');
    act(() => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(fills).toHaveLength(1);
  });

  it('不填充也不描边的对象（图像）、组件不显示颜色', async () => {
    addObject({ id: 'i1', type: 'image', name: '图', bbox: box });
    let view = await renderWith(withEditor(null).host);
    expect(view.textContent).not.toContain(t.properties.colors);
    act(() => root?.unmount());
    container?.remove();

    act(() => editorStore.getState().placeComponent('props-doc', 0, 'code128', { x: 30, y: 40 }));
    view = await renderWith(withEditor(null, { fill: '#000000', stroke: null }).host);
    expect(fillInput(view)).toBeNull();
  });

  it('模拟文档：方块的填充色改了落在 store 上；只能叠加内容的页上不能改', () => {
    addObject({
      id: 'r1',
      type: 'path',
      name: '框',
      bbox: box,
      appearance: { kind: 'rect', fill: '#ff0000' },
    });
    const view = render();
    const input = fillInput(view)!;
    expect(input.value).toBe('#ff0000');
    type(input, '#00FF00');
    press(input, 'Enter');
    const appearance = placed().appearance;
    expect(appearance?.kind === 'rect' && appearance.fill).toBe('#00ff00');
    expect(editorStore.getState().documents['props-doc']!.history.at(-1)).toBe(
      format(t.history.setFill, { n: 1 }),
    );

    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' } }],
      });
    });
    expect(fillInput(view)!.disabled).toBe(true);
  });
});

describe('属性面板：内容组', () => {
  const box = { x: 20, y: 30, width: 100, height: 60 };
  const formObject = (extra: Partial<PageObject> = {}): PageObject => ({
    id: 'f1',
    type: 'form',
    name: '内容组 1',
    bbox: box,
    ...extra,
  });
  /** 宿主：修改入口会拆开内容组，记下收到的对象和回调 */
  function explodingHost() {
    const calls: { id: string; feedback: EditFeedback<{ count: number }> | undefined }[] = [];
    const { host } = withEditor(null);
    host.documentEditor('props-doc')!.explodeForm = (id, feedback) => calls.push({ id, feedback });
    return { host, calls };
  }
  const button = (view: HTMLElement) =>
    [...view.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === t.menuItems.explodeForm,
    );
  const freeze = () =>
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' } }],
      });
    });

  it('选中内容组：信息下面有“拆开内容组”按钮和一行说明', async () => {
    addObject(formObject());
    const { host } = explodingHost();
    const view = await renderWith(host);
    const section = button(view)!.closest('.mg-property-section')!;
    expect(section.querySelector('h3')?.textContent).toBe(t.objectTypes.form);
    expect(button(view)!.disabled).toBe(false);
    expect(section.querySelector('.mg-props-hint')?.textContent).toBe(
      '拆开后，里面的对象可以单独选中和修改。拆开后不再合回去，可以撤销。',
    );
    // 在名字、类型那一块信息的下面
    const head = view.querySelector('.mg-props-head')!;
    expect(head.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('点按钮：把这个内容组交给修改入口拆开，状态栏说正在拆开；成功了说拆出几个、失败了写原因', async () => {
    editorStore.getState().setStatusMessage(null);
    addObject(formObject());
    const { host, calls } = explodingHost();
    const view = await renderWith(host);
    act(() => button(view)!.click());
    expect(calls.map((call) => call.id)).toEqual(['f1']);
    expect(editorStore.getState().statusMessage?.text).toBe(t.form.exploding);
    // 正在拆的时候再点不重复发
    act(() => button(view)!.click());
    expect(calls).toHaveLength(1);

    act(() => calls[0]!.feedback!.failed('拆开后外观会变，不能拆开这个内容组（用了透明组）'));
    expect(editorStore.getState().statusMessage).toMatchObject({
      text: '拆开后外观会变，不能拆开这个内容组（用了透明组）',
      tone: 'warning',
    });
    act(() => button(view)!.click());
    expect(calls).toHaveLength(2);
    act(() => calls[1]!.feedback!.done!({ count: 5 }));
    expect(editorStore.getState().statusMessage?.text).toBe(
      format(t.form.exploded, { n: 5, undo: '（Ctrl+Z 撤销）' }),
    );
  });

  it('只能叠加内容的页上的内容组：按钮是灰的，点了没反应', async () => {
    addObject(formObject());
    freeze();
    const { host, calls } = explodingHost();
    const view = await renderWith(host);
    expect(button(view)!.disabled).toBe(true);
    act(() => button(view)!.click());
    expect(calls).toEqual([]);
  });

  it('文件里锁着的内容组：按钮是灰的', async () => {
    addObject(formObject({ locked: true }));
    const { host } = explodingHost();
    const view = await renderWith(host);
    expect(button(view)!.disabled).toBe(true);
  });

  it('模拟文档、修改入口不会拆：按钮是灰的', async () => {
    addObject(formObject());
    let view = render();
    expect(button(view)!.disabled).toBe(true);
    act(() => root?.unmount());
    container?.remove();

    view = await renderWith(withEditor(null).host);
    expect(button(view)!.disabled).toBe(true);
  });

  it('不是内容组（路径）、组件、识别出来的文字层、选了不止一个：没有这个按钮', async () => {
    const { host } = explodingHost();
    addObject({ id: 'r1', type: 'path', name: '框', bbox: box });
    let view = await renderWith(host);
    expect(button(view)).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();

    act(() => editorStore.getState().placeComponent('props-doc', 0, 'code128', { x: 30, y: 40 }));
    view = await renderWith(host);
    expect(button(view)).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();

    addObject(formObject({ id: 'o1', ocrText: true }));
    view = await renderWith(host);
    expect(button(view)).toBeUndefined();
    expect(view.textContent).not.toContain(t.form.explodeHint);
    act(() => root?.unmount());
    container?.remove();

    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: [formObject(), formObject({ id: 'f2' })] }],
      });
      state.setSelection('props-doc', ['f1', 'f2']);
    });
    view = await renderWith(host);
    expect(button(view)).toBeUndefined();
  });
});

describe('属性面板：套打字段（方案 10.6）', () => {
  const backdrop: PageObject = {
    id: 'bg',
    type: 'image',
    name: '底图',
    bbox: { x: 0, y: 0, width: 600, height: 800 },
    locked: true,
    pickable: false,
    backdrop: true,
  };
  const text = (id: string, y: number, extra: Record<string, ParamValue> = {}) =>
    mockComponentObject(
      id,
      'text',
      { ...COMPONENT_DEFAULTS.text, content: '收货人', extra: { boxWidth: 150, ...extra } },
      { x: 30, y },
    );

  /** 页上放这些对象，选中 `selected`。 */
  function setup(objects: readonly PageObject[], selected: string) {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: [...objects] }],
      });
      state.setSelection('props-doc', [selected]);
    });
  }
  const section = (view: HTMLElement) =>
    [...view.querySelectorAll('.mg-property-section')].find(
      (node) => node.querySelector('h3')?.textContent === t.field.section,
    );
  const nameInput = (view: HTMLElement) => view.querySelector<HTMLInputElement>('#mg-field-name')!;
  const press = (input: HTMLInputElement, key: string) =>
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
  const fieldName = () =>
    editorStore
      .getState()
      .documents['props-doc']!.snapshot.pages[0]!.objects.find((o) => o.id === 'b')!.component!
      .field?.name;

  it('套打页上的字段有名称和填写顺序里的位置；名称回车或离开输入框生效，Esc 放弃', () => {
    setup([backdrop, text('a', 100), text('b', 200)], 'b');
    const view = render();
    expect(section(view)!.textContent).toContain(format(t.field.position, { n: 2, count: 2 }));
    type(nameInput(view), ' 收货人地址 ');
    press(nameInput(view), 'Enter');
    expect(fieldName()).toBe('收货人地址');
    type(nameInput(view), '别的');
    press(nameInput(view), 'Escape');
    expect(nameInput(view).value).toBe('收货人地址');
    type(nameInput(view), '');
    act(() => nameInput(view).dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(fieldName()).toBeUndefined();
  });

  it('引擎的文档：名称交给修改入口，没变的不发', async () => {
    const { host, names } = withEditor(null);
    setup([backdrop, text('b', 200)], 'b');
    const view = await renderWith(host);
    press(nameInput(view), 'Enter');
    expect(names).toEqual([]);
    type(nameInput(view), '提单号');
    press(nameInput(view), 'Enter');
    expect(names).toEqual([['b', '提单号']]);
  });

  it('没有底图的页、序号（不是字段）没有这一节', () => {
    setup([text('b', 200)], 'b');
    let view = render();
    expect(section(view)).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();

    setup(
      [backdrop, mockComponentObject('s', 'serial', COMPONENT_DEFAULTS.serial, { x: 30, y: 40 })],
      's',
    );
    view = render();
    expect(section(view)).toBeUndefined();
  });

  it('框里放不下时面板顶上写原因', () => {
    const long = '超长的地址'.repeat(20);
    for (const [overflow, message] of [
      ['warn', t.field.overflowed],
      ['shrink', format(t.field.shrunk, { size: '6' })],
    ] as const) {
      const object = mockComponentObject(
        'b',
        'text',
        {
          ...COMPONENT_DEFAULTS.text,
          content: long,
          extra: { boxWidth: 80, boxHeight: 20, overflow },
        },
        { x: 30, y: 40 },
      );
      expect(object.component!.box!.overflow).toBe(true);
      setup([object], 'b');
      const view = render();
      expect(view.querySelector('.mg-check-line.mg-bad')?.textContent).toBe(message);
      act(() => root?.unmount());
      container?.remove();
    }
  });
});

describe('属性面板：剪切', () => {
  const box = { x: 20, y: 30, width: 100, height: 60 };
  const clipped = (id: string, extra: Partial<PageObject> = {}): PageObject => ({
    id,
    type: 'text',
    name: id,
    bbox: box,
    clipped: true,
    ...extra,
  });
  function select(objects: readonly PageObject[]) {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: [...objects] }],
      });
      state.setSelection(
        'props-doc',
        objects.map((o) => o.id),
      );
    });
  }
  /** 宿主：修改入口会剪切，记下收到的参数 */
  function clippingHost() {
    const calls: [readonly string[], string | null][] = [];
    const { host } = withEditor(null);
    host.documentEditor('props-doc')!.setClip = (ids, shape) => calls.push([ids, shape]);
    return { host, calls };
  }
  const section = (view: HTMLElement) =>
    [...view.querySelectorAll('.mg-property-section')].find(
      (node) => node.querySelector('h3')?.textContent === t.clip.row,
    );
  const button = (view: HTMLElement) =>
    [...view.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === t.menuItems.releaseClip,
    )!;

  it('选中被剪切着的对象：多一节“剪切”，写只露出一部分，点“去掉剪切”交给修改入口', async () => {
    select([clipped('t1')]);
    const { host, calls } = clippingHost();
    const view = await renderWith(host);
    expect(section(view)!.querySelector('.mg-props-hint')?.textContent).toBe(t.clip.partial);
    act(() => button(view).click());
    expect(calls).toEqual([[['t1'], null]]);
    expect(editorStore.getState().statusMessage?.text).toBe(t.clip.releasing);
  });

  it('多选里有剪切着的也有这一节，只去掉被形状剪切的；裁剪过的图不算', async () => {
    select([
      clipped('t1'),
      { id: 'r1', type: 'path', name: '框', bbox: box },
      clipped('i1', { type: 'image', cropped: true }),
    ]);
    const { host, calls } = clippingHost();
    const view = await renderWith(host);
    act(() => button(view).click());
    expect(calls).toEqual([[['t1'], null]]);
  });

  it('只有裁剪过的图、没剪切的对象：没有这一节', async () => {
    const { host } = clippingHost();
    select([clipped('i1', { type: 'image', cropped: true })]);
    let view = await renderWith(host);
    expect(section(view)).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();
    select([{ id: 'r1', type: 'path', name: '框', bbox: box }]);
    view = await renderWith(host);
    expect(section(view)).toBeUndefined();
  });

  it('不能去掉时（模拟文档）按钮灰着，悬停写原因', () => {
    select([clipped('t1')]);
    const view = render();
    expect([button(view).disabled, button(view).title]).toEqual([
      true,
      `${t.commandHints['object.releaseClip']}\n${t.clip.unsupported}`,
    ]);
  });
});

describe('属性面板：多选', () => {
  const rect = (id: string, x: number): PageObject => ({
    id,
    type: 'path',
    name: id,
    bbox: { x, y: 72, width: 72, height: 36 },
  });
  const field = (view: HTMLElement, label: string) =>
    view.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const boxes = () =>
    editorStore.getState().documents['props-doc']!.snapshot.pages[0]!.objects.map((o) => o.bbox);
  const enter = (input: HTMLInputElement, value: string) => {
    type(input, value);
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
  };
  function addTwo() {
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, objects: [rect('a', 72), rect('b', 216)] }],
      });
      state.setSelection('props-doc', ['a', 'b']);
    });
  }

  afterEach(() => act(() => editorStore.getState().setLockRatio(false)));

  it('变换一节按整个选区的框算：能写算式，锁着时宽高一起变', () => {
    addTwo();
    const view = render();
    expect(view.textContent).toContain(t.properties.multiSelection.replace('{n}', '2'));
    expect(field(view, t.options.x).value).toBe('25.40');
    expect(field(view, t.options.w).value).toBe('76.20');
    enter(field(view, t.options.x), '25.4*2');
    expect(boxes().map((b) => b.x)).toEqual([144, 288]);
    act(() =>
      view
        .querySelector<HTMLButtonElement>(`button[aria-label="${t.transform.lockRatio}"]`)!
        .click(),
    );
    enter(field(view, t.options.w), '152.4');
    const rounded = boxes().map((b) =>
      [b.x, b.y, b.width, b.height].map((v) => Math.round(v * 1000) / 1000),
    );
    expect(rounded).toEqual([
      [144, 72, 144, 72],
      [432, 72, 144, 72],
    ]);
  });

  it('角度：引擎的文档绕选区中心转', async () => {
    addTwo();
    const { host, transforms } = withEditor(null);
    const view = await renderWith(host);
    enter(field(view, t.properties.rotation), '45+45');
    expect(transforms).toHaveLength(1);
    const [change] = transforms[0]!;
    expect(change!.ids).toEqual(['a', 'b']);
    // 选区中心 (180, 90) 转过去还在原地
    const [a, b, c, d, e, f] = change!.matrix;
    expect([a * 180 + c * 90 + e, b * 180 + d * 90 + f]).toEqual([
      expect.closeTo(180, 6),
      expect.closeTo(90, 6),
    ]);
  });
});

describe('属性面板：锁定的对象', () => {
  const box = { x: 100, y: 200, width: 80, height: 40 };
  const field = (view: HTMLElement, label: string) =>
    view.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

  it('文件里锁着的：位置、大小、旋转、颜色都改不了，写明原因', async () => {
    addObject({ id: 'r1', type: 'path', name: '框', bbox: box, locked: true });
    const view = await renderWith(withEditor(null, { fill: '#cc3333', stroke: null }).host);
    for (const label of [
      t.options.x,
      t.options.y,
      t.options.w,
      t.options.h,
      t.properties.rotation,
    ]) {
      expect(field(view, label).disabled).toBe(true);
    }
    expect(view.querySelector<HTMLInputElement>('#mg-fill')!.disabled).toBe(true);
    expect(view.textContent).toContain(t.grouping.lockedProperties);
  });

  it('只在这次打开锁定的一样；解锁后能改', () => {
    addObject({ id: 'r1', type: 'path', name: '框', bbox: box });
    act(() => editorStore.getState().setLocked('props-doc', ['r1'], true));
    act(() => editorStore.getState().setSelection('props-doc', ['r1']));
    const view = render();
    expect(field(view, t.options.x).disabled).toBe(true);
    act(() => editorStore.getState().setLocked('props-doc', ['r1'], false));
    expect(field(view, t.options.x).disabled).toBe(false);
  });

  it('组件锁定着：位置不能改，参数照样能改', () => {
    const component = mockComponentObject('c1', 'text', COMPONENT_DEFAULTS.text, { x: 30, y: 40 });
    addObject({ ...component, locked: true });
    const view = render();
    expect(field(view, t.options.x).disabled).toBe(true);
    expect(view.querySelector<HTMLInputElement>('#mg-comp-content')!.disabled).toBe(false);
  });
});

describe('属性面板：组件被别的软件改过', () => {
  const modified = (): PageObject => {
    const component = mockComponentObject('c1', 'text', COMPONENT_DEFAULTS.text, { x: 30, y: 40 });
    return { ...component, component: { ...component.component!, modified: true } };
  };
  const note = (view: HTMLElement) => view.querySelector<HTMLElement>('.mg-comp-modified');
  const button = (view: HTMLElement) => note(view)!.querySelector('button')!;

  it('组件参数上面一行说明加“重新生成”按钮；点了发一个什么参数都不改的 comp.update', async () => {
    addObject(modified());
    const updates: [string, unknown][] = [];
    const { host } = withEditor(null);
    host.documentEditor('props-doc')!.updateComponent = (id, values) => updates.push([id, values]);
    const view = await renderWith(host);
    expect(note(view)!.querySelector('p')!.textContent).toBe(t.properties.modifiedNote);
    expect(note(view)!.nextElementSibling!.querySelector('.mg-params-form')).not.toBeNull();
    expect(button(view).textContent).toBe(t.properties.regenerate);
    expect(button(view).disabled).toBe(false);
    act(() => button(view).click());
    expect(updates).toEqual([['c1', {}]]);
  });

  it('模拟文档：重新生成以后说明没有了', () => {
    addObject(modified());
    const view = render();
    act(() => button(view).click());
    expect(note(view)).toBeNull();
    expect(placed().component!.modified).toBeUndefined();
  });

  it('改不了参数的页上按钮灰着写原因；只是锁定的能按', () => {
    // 文件里原有的组件（不是这次新加的）
    addObject({ ...modified(), added: false });
    act(() => editorStore.getState().setLocked('props-doc', ['c1'], true));
    act(() => editorStore.getState().setSelection('props-doc', ['c1']));
    const view = render();
    expect(button(view).disabled).toBe(false);
    act(() => {
      const state = editorStore.getState();
      const snapshot = state.documents['props-doc']!.snapshot;
      state.updateSnapshot('props-doc', {
        ...snapshot,
        pages: [{ ...snapshot.pages[0]!, overlayOnly: { reason: '测试' } }],
      });
    });
    expect(button(view).disabled).toBe(true);
    expect(button(view).title).toBe(t.overlayOnly.properties);
  });

  it('没改过的组件没有这一行', () => {
    addObject(mockComponentObject('c1', 'text', COMPONENT_DEFAULTS.text, { x: 30, y: 40 }));
    expect(note(render())).toBeNull();
  });
});
