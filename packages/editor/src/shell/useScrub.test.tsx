// @vitest-environment jsdom
// 数值框前面的名称上按住左右拖改值（《交互设计》第 1 节）。
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ComponentValues } from '../document/components';
import { COMPONENT_DEFAULTS, mockComponentObject } from '../document/components';
import { DEFAULT_SETTINGS } from '../settings';
import { editorStore } from '../store/editorStore';
import { LengthField } from './LengthField';
import { NumberField } from './NumberField';
import { ComponentParamsForm } from './panels/ComponentParamsForm';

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
  editorStore.getState().setSettings(DEFAULT_SETTINGS);
});

function mount(node: ReactNode) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(node));
  return container;
}

/** jsdom 没有 PointerEvent：用带 `pointerId` 的鼠标事件。 */
function pointer(target: Element, type: string, clientX: number, init: MouseEventInit = {}) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, ...init });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

const key = (name: string) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  act(() => {
    document.body.dispatchEvent(event);
  });
  return event;
};

/** 名称是 `caption` 的那一个（`data-scrub` 是能拖的）。 */
const caption = (view: HTMLElement, text: string) =>
  [...view.querySelectorAll<HTMLElement>('[aria-hidden], label')].find(
    (element) => element.textContent === text,
  )!;
const field = (view: HTMLElement, label: string) =>
  view.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;

/** 在名称上按下、移到 `to`（起点 100），不松手。 */
function drag(name: Element, to: number, init: MouseEventInit = {}) {
  pointer(name, 'pointerdown', 100, { button: 0 });
  pointer(name, 'pointermove', to, init);
}

describe('按住名称拖改值', () => {
  function lengths(props: { disabled?: boolean; positive?: boolean } = {}) {
    const committed: number[] = [];
    const view = mount(
      <LengthField
        caption="宽"
        label="宽度"
        value={72}
        onCommit={(pt) => committed.push(Number(pt.toFixed(3)))}
        {...props}
      />,
    );
    return { view, name: caption(view, '宽'), input: field(view, '宽度'), committed };
  }

  it('移动超过 3 px 才算拖：没超过什么也不改，点名称照旧', () => {
    const { name, input, committed } = lengths();
    expect(name.hasAttribute('data-scrub')).toBe(true);
    drag(name, 103);
    pointer(name, 'pointerup', 103);
    expect(input.value).toBe('25.40');
    expect(committed).toEqual([]);
    const click = pointer(name, 'click', 103);
    expect(click.defaultPrevented).toBe(false);
  });

  it('毫米 1 px 是 0.5：拖的时候框里跟着变，松开才生效一次，点击不给框焦点', () => {
    const { name, input, committed } = lengths();
    drag(name, 110);
    expect(input.value).toBe('30.40');
    pointer(name, 'pointermove', 120);
    expect(input.value).toBe('35.40');
    expect(committed).toEqual([]);
    pointer(name, 'pointerup', 120);
    expect(committed).toEqual([Number(((35.4 * 72) / 25.4).toFixed(3))]);
    expect(pointer(name, 'click', 120).defaultPrevented).toBe(true);
    // 拖回原处松开：没改
    drag(name, 110);
    pointer(name, 'pointermove', 100);
    pointer(name, 'pointerup', 100);
    expect(committed).toHaveLength(1);
  });

  it('Shift 十倍、Ctrl 十分之一；中途按下、松开只影响之后的移动', () => {
    const { name, input } = lengths();
    drag(name, 110, { shiftKey: true });
    expect(input.value).toBe('75.40');
    pointer(name, 'pointermove', 120, { ctrlKey: true });
    expect(input.value).toBe('75.90');
    pointer(name, 'pointercancel', 120);
    expect(input.value).toBe('25.40');
  });

  it('拖着按 Esc 放弃：数回到原样，Esc 不再往下传，松开时不生效也不给焦点', () => {
    const escaped = vi.fn();
    window.addEventListener('keydown', escaped);
    const { name, input, committed } = lengths();
    drag(name, 110);
    const event = key('Escape');
    expect(event.defaultPrevented).toBe(true);
    expect(escaped).not.toHaveBeenCalled();
    expect(input.value).toBe('25.40');
    pointer(name, 'pointerup', 110);
    expect(committed).toEqual([]);
    expect(pointer(name, 'click', 110).defaultPrevented).toBe(true);
    key('Escape');
    expect(escaped).toHaveBeenCalledTimes(1);
    window.removeEventListener('keydown', escaped);
  });

  it('必须大于 0 的框拖到头停在最小值上', () => {
    const { name, input, committed } = lengths({ positive: true });
    drag(name, -900);
    expect(input.value).toBe('0.01');
    // 马上往回拖就变大
    pointer(name, 'pointermove', -898);
    expect(input.value).toBe('1.01');
    pointer(name, 'pointerup', -898);
    expect(committed).toHaveLength(1);
  });

  it('灰着的框拖不动、光标照常', () => {
    const { name, input, committed } = lengths({ disabled: true });
    expect(name.hasAttribute('data-scrub')).toBe(false);
    drag(name, 150);
    pointer(name, 'pointerup', 150);
    expect(input.value).toBe('25.40');
    expect(committed).toEqual([]);
  });

  it('实时预览的框：拖着调 move，松开 end，Esc 调 cancel，不再另外提交', () => {
    const calls: string[] = [];
    const view = mount(
      <NumberField
        caption="角度"
        label="旋转角度"
        value={10}
        unit="°"
        preview={{
          move: (value) => calls.push(`move ${value}`),
          end: () => calls.push('end'),
          cancel: () => calls.push('cancel'),
        }}
        onCommit={() => calls.push('commit')}
      />,
    );
    const name = caption(view, '角度');
    drag(name, 105);
    pointer(name, 'pointerup', 105);
    drag(name, 90);
    key('Escape');
    expect(calls).toEqual(['move 15', 'end', 'move 0', 'cancel']);
  });

  it('组件参数的数值、长度项：名称能拖，松开按新值生成一次；整数项取整', () => {
    const applied: Partial<ComponentValues>[] = [];
    const object = mockComponentObject('c', 'serial', COMPONENT_DEFAULTS.serial, { x: 0, y: 0 });
    const view = mount(
      <ComponentParamsForm
        component={object.component!}
        readOnly={false}
        apply={(values) => applied.push(values)}
      />,
    );
    const name = [...view.querySelectorAll('label')].find(
      (label) => label.htmlFor === 'mg-comp-extra-start',
    )!;
    const input = view.querySelector<HTMLInputElement>('#mg-comp-extra-start')!;
    const before = Number(input.value);
    drag(name, 103);
    expect(input.value).toBe(String(before));
    pointer(name, 'pointermove', 112);
    expect(input.value).toBe(String(before + 12));
    expect(applied).toEqual([]);
    pointer(name, 'pointerup', 112);
    expect(applied).toEqual([{ extra: expect.objectContaining({ start: before + 12 }) }]);
  });
});
