// @vitest-environment jsdom
import { act, useState } from 'react';
import type { RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ShortcutSettings } from '../settings';
import { ShortcutEditor } from './ShortcutEditor';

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
});

function mount(initial: ShortcutSettings = {}) {
  const saved: ShortcutSettings[] = [];
  const cancelRef: RefObject<(() => void) | null> = { current: null };
  function Harness() {
    const [value, setValue] = useState(initial);
    return (
      <ShortcutEditor
        value={value}
        onChange={(next) => {
          saved.push(next);
          setValue(next);
        }}
        disabled={false}
        cancelRef={cancelRef}
      />
    );
  }
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<Harness />));
  const view = container;
  const row = (command: string) =>
    view.querySelector<HTMLElement>(`.mg-shortcut-row[data-command="${command}"]`)!;
  const keys = (command: string) =>
    [...row(command).querySelectorAll('kbd')].map((kbd) => kbd.textContent);
  const button = (label: string) =>
    view.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const textButton = (scope: Element, label: string) =>
    [...scope.querySelectorAll('button')].find((b) => b.textContent === label)!;
  const click = (element: HTMLElement) => {
    act(() => {
      element.focus();
      element.click();
    });
  };
  const capture = () => view.querySelector<HTMLInputElement>('.mg-shortcut-capture');
  /** 在等按键的框里按一下（按下、抬起）；返回按下的事件 */
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const down = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    act(() => {
      capture()!.dispatchEvent(down);
    });
    const up = capture();
    if (up) {
      act(() => {
        up.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, ...init }));
      });
    }
    return down;
  };
  const message = (command: string) => row(command).querySelector('.mg-shortcut-message');
  return {
    view,
    row,
    keys,
    button,
    textButton,
    click,
    capture,
    press,
    message,
    saved,
    cancelRef,
  };
}

const search = (view: HTMLElement, value: string) => {
  const input = view.querySelector<HTMLInputElement>('.mg-shortcut-search')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const shown = (view: HTMLElement) =>
  [...view.querySelectorAll('.mg-shortcut-name')].map((name) => name.textContent);

describe('快捷键页', () => {
  it('按菜单分组列命令和现在的键；固定的几条灰着、没有按钮；还没做的工具不列', () => {
    const { view, row, keys } = mount();
    expect([...view.querySelectorAll('h3')].map((h) => h.textContent)).toEqual([
      '工具',
      '文件',
      '编辑',
      '对象',
      '文字',
      '页面',
      '视图',
      '窗口',
      '帮助',
    ]);
    expect(keys('tool.select')).toEqual(['V']);
    expect(row('tool.pen')).toBeNull();
    expect(keys('edit.delete')).toEqual(['Delete', 'Backspace']);
    expect(row('edit.delete').textContent).toContain('固定');
    expect(row('edit.delete').querySelector('button')).toBeNull();
    expect(keys('edit.nudgeLeft')).toEqual(['←']);
    expect(row('object.alignLeft').textContent).toContain('无');
    expect(row('object.group').querySelector('.mg-shortcut-restore')).toBeNull();
  });

  it('按名字、按键搜；没有匹配时说一声', () => {
    const { view } = mount();
    search(view, 'ctrl g');
    expect(shown(view)).toEqual(['编组']);
    search(view, '编组');
    expect(shown(view)).toEqual(['编组', '取消编组']);
    search(view, '没有这个');
    expect(shown(view)).toEqual([]);
    expect(view.textContent).toContain('没有找到');
  });

  it('添加：按下就加上，焦点回到“添加”', () => {
    const { view, keys, button, click, capture, press, saved, cancelRef } = mount();
    click(button('给“编组”添加快捷键'));
    expect(capture()).not.toBeNull();
    expect(document.activeElement).toBe(capture());
    expect(capture()!.placeholder).toBe('按下新的快捷键，Esc 取消');
    expect(capture()!.getAttribute('aria-label')).toBe('“编组”的新快捷键');
    expect(cancelRef.current).not.toBeNull();
    const down = press('g', { ctrlKey: true, altKey: true });
    expect(down.defaultPrevented).toBe(true);
    expect(capture()).toBeNull();
    expect(keys('object.group')).toEqual(['Ctrl+G', 'Ctrl+Alt+G']);
    expect(saved).toEqual([{ 'object.group': ['Ctrl+G', 'Ctrl+Alt+G'] }]);
    expect(document.activeElement).toBe(button('给“编组”添加快捷键'));
    expect(cancelRef.current).toBeNull();
    expect(view.querySelector('.mg-shortcut-message')).toBeNull();
  });

  it('不许用的键写原因、接着等；按住回车连着来的不算；Esc 取消', () => {
    const { button, click, capture, press, message, saved } = mount();
    click(button('给“编组”添加快捷键'));
    press('a', { altKey: true });
    expect(message('object.group')?.textContent).toBe('Alt 加字母、数字留给 Windows');
    press('Delete');
    expect(message('object.group')?.textContent).toBe('Delete 固定是“删除”');
    press('c', { ctrlKey: true });
    expect(message('object.group')?.textContent).toBe('Ctrl+C 固定是“复制”');
    press('Tab', { shiftKey: true });
    expect(message('object.group')?.textContent).toBe('这个键固定给别的操作');
    press('a');
    expect(message('object.group')?.textContent).toBe('单个字母、数字只能给工具');
    press('g', { metaKey: true });
    expect(message('object.group')?.textContent).toBe('带 Win 键的组合留给 Windows');
    // 只按了修饰键就松开
    press('Control', { ctrlKey: true });
    expect(message('object.group')?.textContent).toBe('单独的 Ctrl、Shift、Alt 不能当快捷键');
    press('Enter', { repeat: true });
    expect(message('object.group')?.textContent).toBe('单独的 Ctrl、Shift、Alt 不能当快捷键');
    expect(capture()).not.toBeNull();
    press('Escape');
    expect(capture()).toBeNull();
    expect(message('object.group')).toBeNull();
    expect(saved).toEqual([]);
    expect(document.activeElement).toBe(button('给“编组”添加快捷键'));
  });

  it('撞了问“换过来”；换过来以后原来那条能恢复默认（再换回来）', () => {
    const { row, keys, button, textButton, click, press, message, saved } = mount();
    click(button('给“创建副本”添加快捷键'));
    press('g', { ctrlKey: true });
    expect(message('object.duplicate')?.textContent).toContain('Ctrl+G 现在是“编组”');
    const replace = textButton(row('object.duplicate'), '换过来');
    expect(document.activeElement).toBe(replace);
    expect(saved).toEqual([]);
    click(replace);
    expect(keys('object.duplicate')).toEqual(['Ctrl+J', 'Ctrl+G']);
    expect(row('object.group').textContent).toContain('无');

    click(button('“编组”恢复默认'));
    expect(message('object.group')?.textContent).toContain('Ctrl+G 现在是“创建副本”');
    click(textButton(row('object.group'), '换过来'));
    expect(keys('object.group')).toEqual(['Ctrl+G']);
    expect(keys('object.duplicate')).toEqual(['Ctrl+J']);
    expect(saved.at(-1)).toEqual({});
  });

  it('撞了点“取消”什么也不改', () => {
    const { row, keys, button, textButton, click, press, saved } = mount();
    click(button('给“创建副本”添加快捷键'));
    press('g', { ctrlKey: true });
    click(textButton(row('object.duplicate'), '取消'));
    expect(keys('object.group')).toEqual(['Ctrl+G']);
    expect(saved).toEqual([]);
    expect(document.activeElement).toBe(button('给“创建副本”添加快捷键'));
  });

  it('已经是它的键时说一声', () => {
    const { button, click, press, message, saved } = mount();
    click(button('给“编组”添加快捷键'));
    press('g', { ctrlKey: true });
    expect(message('object.group')?.textContent).toBe('Ctrl+G 已经是它的快捷键');
    expect(saved).toEqual([]);
  });

  it('去掉：焦点回到那一行的“添加”；改过的能恢复默认；搜索着键时那一行还在', () => {
    const { view, keys, row, button, click, saved } = mount();
    search(view, 'ctrl 0');
    click(button('去掉“适合页面”的 Ctrl+0'));
    expect(row('view.fitPage').textContent).toContain('无');
    expect(document.activeElement).toBe(button('给“适合页面”添加快捷键'));
    expect(saved).toEqual([{ 'view.fitPage': [] }]);
    click(button('“适合页面”恢复默认'));
    expect(keys('view.fitPage')).toEqual(['Ctrl+0']);
    expect(saved.at(-1)).toEqual({});
    expect(document.activeElement).toBe(button('给“适合页面”添加快捷键'));
  });

  it('一条最多 4 个：加满了“添加”灰着，焦点给最后一个“去掉”', () => {
    const { keys, button, click, press } = mount();
    // F3 默认给了“查找下一处”，这里挑没人用的键
    for (const key of ['F2', 'F5', 'F4']) {
      click(button('给“适合页面”添加快捷键'));
      press(key);
    }
    expect(keys('view.fitPage')).toEqual(['Ctrl+0', 'F2', 'F5', 'F4']);
    expect(button('给“适合页面”添加快捷键').disabled).toBe(true);
    expect(button('给“适合页面”添加快捷键').title).toBe('一条命令最多 4 个快捷键');
    expect(document.activeElement).toBe(button('去掉“适合页面”的 F4'));
  });

  it('本来就都是默认的：“全部恢复默认”灰着；改了一个就能点，点完又灰着', () => {
    const { view, textButton, button, click } = mount({ 'future.command': ['Ctrl+Alt+K'] });
    const reset = () => textButton(view, '全部恢复默认');
    expect([reset().disabled, reset().title]).toEqual([true, '现在都是默认的']);
    click(button('去掉“适合页面”的 Ctrl+0'));
    expect([reset().disabled, reset().title]).toEqual([false, '']);
    click(reset());
    expect(reset().disabled).toBe(true);
  });

  it('全部恢复默认：认不得的命令的记录留着', () => {
    const { view, keys, textButton, click, saved } = mount({
      'object.group': ['F2'],
      'future.command': ['Ctrl+Alt+K'],
    });
    expect(keys('object.group')).toEqual(['F2']);
    click(textButton(view, '全部恢复默认'));
    expect(keys('object.group')).toEqual(['Ctrl+G']);
    expect(saved).toEqual([{ 'future.command': ['Ctrl+Alt+K'] }]);
  });

  it('等按键时换到另一行的“添加”', () => {
    const { row, button, click, capture } = mount();
    click(button('给“编组”添加快捷键'));
    click(button('给“取消编组”添加快捷键'));
    expect(row('object.group').querySelector('.mg-shortcut-capture')).toBeNull();
    expect(row('object.ungroup').querySelector('.mg-shortcut-capture')).toBe(capture());
  });
});
