// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../settings';
import { editorStore } from '../store/editorStore';
import type { LengthUnit } from '../units';
import { lengthNumber, lengthWithUnit, toPt } from '../units';
import { LengthField } from './LengthField';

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

function render(unit: LengthUnit) {
  act(() => editorStore.getState().setSettings({ ...DEFAULT_SETTINGS, unit }));
  const committed: number[] = [];
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root!.render(<LengthField label="X" value={72} onCommit={(pt) => committed.push(pt)} />),
  );
  const input = () => container!.querySelector('input')!;
  const type = (text: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input(), text);
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
  };
  return { input, type, committed, unitText: () => container!.textContent };
}

describe('长度单位', () => {
  it('换算：mm 两位小数，pt、px 一位；px 是 1/96 英寸', () => {
    expect(lengthNumber(72, 'mm')).toBe('25.40');
    expect(lengthNumber(72, 'pt')).toBe('72.0');
    expect(lengthNumber(72, 'px')).toBe('96.0');
    expect(lengthWithUnit(-0.001, 'mm')).toBe('0.00 mm');
    expect(toPt(96, 'px')).toBeCloseTo(72, 9);
  });

  it('框里按偏好设置的单位显示，写的数按这个单位算，交出去是 pt', () => {
    const view = render('pt');
    expect(view.input().value).toBe('72.0');
    expect(view.unitText()).toBe('pt');
    // 和显示的差不到半个最小单位算没改
    view.type('72.04');
    expect(view.committed).toEqual([]);
    view.type('100');
    expect(view.committed).toEqual([100]);
  });

  it('可以带别的单位写算式', () => {
    const view = render('px');
    expect(view.input().value).toBe('96.0');
    view.type('25.4mm+3pt');
    expect(view.committed).toHaveLength(1);
    expect(view.committed[0]).toBeCloseTo(75, 9);
  });
});
