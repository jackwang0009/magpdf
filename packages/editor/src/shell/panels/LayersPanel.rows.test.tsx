// @vitest-environment jsdom
import type { IconProps } from '@magpdf/ui';
import { act } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageObject } from '../../document/types';
import { editorStore } from '../../store/editorStore';
import { LayersPanel } from './LayersPanel';

/** 数图标画了几次：图层面板每一行画 3 个图标（显示、锁定、种类），画一次行就是 3 次。 */
const drawn = vi.hoisted(() => ({ icons: 0 }));
vi.mock('@magpdf/ui', async (importOriginal) => {
  const actual = await importOriginal<{ Icon: (props: IconProps) => ReactElement }>();
  return {
    ...actual,
    Icon: (props: IconProps) => {
      drawn.icons += 1;
      return actual.Icon(props);
    },
  };
});

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

const COUNT = 300;
const ICONS_PER_ROW = 3;
const box = { x: 0, y: 0, width: 10, height: 10 };
const objects = (): PageObject[] =>
  Array.from({ length: COUNT }, (_, i) => ({
    id: `o${i}`,
    type: i % 3 === 0 ? 'text' : 'path',
    name: `对象 ${i}`,
    bbox: box,
  }));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  drawn.icons = 0;
  editorStore.getState().openDocument({
    id: 'layers-doc',
    name: '测试.pdf',
    dirty: false,
    version: 0,
    pages: [{ index: 0, width: 600, height: 800, objects: objects() }],
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<LayersPanel />));
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  editorStore.getState().closeDocument('layers-doc');
});

const row = (name: string) =>
  [...container!.querySelectorAll<HTMLLIElement>('.mg-layer-row')].find(
    (li) => li.querySelector('.mg-layer-name')?.textContent === name,
  )!;

/** 跑 `change`，返回它让图标多画了几次（各行重画一次是 3 次，另外面板顶上的搜索框图标每次面板重画都算 1 次）。 */
function iconsDrawnBy(change: () => void): number {
  const before = drawn.icons;
  act(change);
  return drawn.icons - before;
}

/** 换掉第 1 页的对象列表。 */
function setObjects(next: readonly PageObject[]) {
  const state = editorStore.getState();
  const snapshot = state.documents['layers-doc']!.snapshot;
  state.updateSnapshot('layers-doc', {
    ...snapshot,
    pages: [{ ...snapshot.pages[0]!, objects: next }],
  });
}

describe('图层面板：只重画变了的行', () => {
  it('一开始每一行都画一遍', () => {
    expect(container!.querySelectorAll('.mg-layer-row')).toHaveLength(COUNT);
    expect(drawn.icons).toBeGreaterThanOrEqual(COUNT * ICONS_PER_ROW);
  });

  it('换选中的对象，只有选中状态变了的行重画', () => {
    const first = iconsDrawnBy(() => editorStore.getState().setSelection('layers-doc', ['o10']));
    expect(first).toBeLessThanOrEqual(ICONS_PER_ROW + 1);
    expect(row('对象 10').classList.contains('mg-on')).toBe(true);

    const second = iconsDrawnBy(() => editorStore.getState().setSelection('layers-doc', ['o200']));
    expect(second).toBeLessThanOrEqual(2 * ICONS_PER_ROW + 1);
    expect(row('对象 10').classList.contains('mg-on')).toBe(false);
    expect(row('对象 200').classList.contains('mg-on')).toBe(true);
  });

  it('引擎重新列了一遍对象、内容没变：一行也不重画，行的元素还是原来的', () => {
    const kept = row('对象 5');
    const drew = iconsDrawnBy(() => setObjects(objects()));
    expect(drew).toBeLessThanOrEqual(1);
    expect(row('对象 5')).toBe(kept);
  });

  it('改了一个对象的名字，只有那一行重画', () => {
    const drew = iconsDrawnBy(() =>
      setObjects(objects().map((o) => (o.id === 'o42' ? { ...o, name: '改过名' } : o))),
    );
    expect(drew).toBeLessThanOrEqual(ICONS_PER_ROW + 1);
    expect(row('改过名')).toBeDefined();
    expect(container!.textContent).not.toContain('对象 42');
  });

  it('只是挪了位置（包围盒变了）：图层面板上没有东西变，一行也不重画', () => {
    const drew = iconsDrawnBy(() =>
      setObjects(objects().map((o) => (o.id === 'o42' ? { ...o, bbox: { ...box, x: 50 } } : o))),
    );
    expect(drew).toBeLessThanOrEqual(1);
  });

  it('隐藏、锁定一个对象，只有那一行重画', () => {
    const hide = iconsDrawnBy(() => editorStore.getState().setHidden('layers-doc', ['o7'], true));
    expect(hide).toBeLessThanOrEqual(ICONS_PER_ROW + 1);
    const lock = iconsDrawnBy(() => editorStore.getState().setLocked('layers-doc', ['o8'], true));
    expect(lock).toBeLessThanOrEqual(ICONS_PER_ROW + 1);
    expect(row('对象 7').querySelector('.mg-layer-hidden')).not.toBeNull();
    expect(row('对象 8').querySelector('.mg-layer-locked')).not.toBeNull();
  });

  it('拖动：开始、经过、放下、结束，重画的只是几行，不是整个列表', () => {
    const fire = (target: Element, type: string, clientY = 0) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clientY', { value: clientY });
      act(() => {
        target.dispatchEvent(event);
      });
    };
    const target = row('对象 5');
    target.getBoundingClientRect = () => ({ top: 100, height: 20 }) as DOMRect;
    const handle = row('对象 20').querySelector('button.mg-layer')!;
    const before = drawn.icons;
    fire(handle, 'dragstart');
    // 拖没选中的行：选中它，那一行重画
    expect(drawn.icons - before).toBeLessThanOrEqual(ICONS_PER_ROW + 1);
    fire(target, 'dragover', 104);
    fire(target, 'drop', 104);
    fire(handle, 'dragend');
    // 放下去之后对象顺序变了、对象 5 的提示线收掉了：列表里有几行换了位置，重画的也只是那几行
    expect(drawn.icons - before).toBeLessThan(30);
    const now = editorStore.getState().documents['layers-doc']!.snapshot.pages[0]!.objects;
    expect(now.findIndex((o) => o.id === 'o20')).toBe(6);
  });
});
