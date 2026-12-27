// @vitest-environment jsdom
// 右键菜单里的下一级（《交互设计》7）：悬停 150 ms、点一下立刻展开，离开留 300 ms，键盘 → ← Enter Esc。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ContextMenu,
  ContextMenuItem,
  ContextSubmenu,
  SUBMENU_CLOSE_MS,
  SUBMENU_OPEN_MS,
} from './ContextMenu';

declare global {
  // React 要求测试环境显式声明支持 act()
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let closed = 0;
let chosen: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  closed = 0;
  chosen = [];
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

function open() {
  container = document.body.appendChild(document.createElement('div'));
  // 当作打开菜单的那个元素，Esc 关掉时焦点回到它
  container.tabIndex = -1;
  root = createRoot(container);
  const item = (label: string) => (
    <ContextMenuItem label={label} onSelect={() => chosen.push(label)} />
  );
  act(() =>
    root!.render(
      <ContextMenu x={10} y={10} label="菜单" opener={container} onClose={() => closed++}>
        {item('甲')}
        <ContextSubmenu label="排列">
          <ContextMenuItem
            label="置顶"
            shortcut="Ctrl+Shift+]"
            onSelect={() => chosen.push('置顶')}
          />
          <ContextMenuItem label="置底" disabled title="原因" onSelect={() => undefined} />
          {item('下移')}
        </ContextSubmenu>
        <ContextSubmenu label="变换">{item('翻转')}</ContextSubmenu>
        {item('乙')}
      </ContextMenu>,
    ),
  );
}

const menus = () => [...document.querySelectorAll<HTMLElement>('[role="menu"]')];
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (each) => each.querySelector('.mg-menu-label')?.textContent === label,
  );
const submenu = () => document.querySelector<HTMLElement>('.mg-submenu-flyout');
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const pointer = (type: 'pointerover' | 'pointerout', target: Element, related?: Element) =>
  act(() => {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: related ?? null }));
  });
const key = (name: string) =>
  act(() => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }),
    );
  });

describe('右键菜单的下一级', () => {
  it('鼠标停 150 ms 展开；离开以后留 300 ms，移进下一级就不关', () => {
    open();
    const parent = button('排列')!;
    expect(parent.getAttribute('aria-haspopup')).toBe('menu');
    expect(parent.getAttribute('aria-expanded')).toBe('false');
    pointer('pointerover', parent);
    wait(SUBMENU_OPEN_MS - 1);
    expect(submenu()).toBeNull();
    wait(1);
    expect(submenu()!.getAttribute('aria-label')).toBe('排列');
    expect(parent.getAttribute('aria-expanded')).toBe('true');
    expect(button('置顶')!.querySelector('.mg-menu-key')!.textContent).toBe('Ctrl+Shift+]');
    // 斜着移过去：离开父项、经过别的项、进到下一级
    pointer('pointerout', parent, button('乙'));
    wait(SUBMENU_CLOSE_MS - 1);
    expect(submenu()).not.toBeNull();
    pointer('pointerout', button('乙')!, submenu()!);
    wait(SUBMENU_CLOSE_MS * 2);
    expect(submenu()).not.toBeNull();
    pointer('pointerout', submenu()!, button('甲'));
    wait(SUBMENU_CLOSE_MS);
    expect(submenu()).toBeNull();
    expect(parent.getAttribute('aria-expanded')).toBe('false');
  });

  it('点一下立刻展开；停到另一项上换过去，同时只开一个', () => {
    open();
    act(() => {
      button('排列')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(submenu()!.getAttribute('aria-label')).toBe('排列');
    pointer('pointerover', button('变换')!);
    wait(SUBMENU_OPEN_MS);
    expect(menus()).toHaveLength(2);
    expect(submenu()!.getAttribute('aria-label')).toBe('变换');
    act(() => button('翻转')!.click());
    expect(chosen).toEqual(['翻转']);
  });

  it('键盘：→ 展开到第一项，上下只在这一级走，←、Esc 只收这一级、焦点回父项', () => {
    open();
    expect(document.activeElement).toBe(button('甲'));
    key('ArrowDown');
    expect(document.activeElement).toBe(button('排列'));
    key('ArrowRight');
    expect(document.activeElement).toBe(button('置顶'));
    // 灰着的项跳过
    key('ArrowDown');
    expect(document.activeElement).toBe(button('下移'));
    key('ArrowDown');
    expect(document.activeElement).toBe(button('置顶'));
    key('ArrowLeft');
    expect(submenu()).toBeNull();
    expect(document.activeElement).toBe(button('排列'));
    // Enter 在按钮上就是一次点击（detail 0）
    act(() => button('排列')!.click());
    expect(document.activeElement).toBe(button('置顶'));
    key('Escape');
    expect(submenu()).toBeNull();
    expect(closed).toBe(0);
    expect(document.activeElement).toBe(button('排列'));
    // 下一级开着时，这一级的上下键跳过它里面的项，走过去就收起来
    act(() => {
      button('排列')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(submenu()).not.toBeNull();
    key('ArrowDown');
    expect(document.activeElement).toBe(button('变换'));
    expect(submenu()).toBeNull();
    key('Escape');
    expect(closed).toBe(1);
    expect(document.activeElement).toBe(container);
  });

  it('点下一级里面不算点外面；点外面整个关掉', () => {
    open();
    act(() => button('排列')!.click());
    act(() => {
      submenu()!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(closed).toBe(0);
    act(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(closed).toBe(1);
  });
});
