import { afterEach, describe, expect, it } from 'vitest';

import { blockBrowserMenu } from './browserMenu';

/** 在 `element` 上点右键；返回浏览器自己的菜单还弹不弹。 */
function browserMenuShows(element: Element): boolean {
  return element.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }),
  );
}

describe('浏览器自己的右键菜单', () => {
  let stop: (() => void) | undefined;
  afterEach(() => {
    stop?.();
    document.body.innerHTML = '';
  });

  it('按钮、文字、空白处不弹，输入框里照样弹', () => {
    document.body.innerHTML =
      '<button>打开</button><p>说明</p><input type="text"><input type="checkbox"><textarea></textarea>';
    stop = blockBrowserMenu(window);
    const shows = (selector: string) => browserMenuShows(document.querySelector(selector)!);
    expect(shows('button')).toBe(false);
    expect(shows('p')).toBe(false);
    expect(shows('body')).toBe(false);
    expect(shows('input[type="checkbox"]')).toBe(false);
    expect(shows('input[type="text"]')).toBe(true);
    expect(shows('textarea')).toBe(true);
  });
});
