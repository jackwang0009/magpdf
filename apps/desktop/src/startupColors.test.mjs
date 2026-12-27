// @vitest-environment jsdom
// 启动时先用上次那一档的颜色：界面记下来，public/theme-boot.js 在画第一帧之前写上。
import { themes } from '@magpdf/ui';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { keepStartupColors, STARTUP_COLORS_KEY } from './startupColors';

const here = dirname(fileURLToPath(import.meta.url));
const boot = readFileSync(resolve(here, '../public/theme-boot.js'), 'utf8');
const runBoot = () => new Function(boot)();
const style = () => document.documentElement.style;
const written = () =>
  ['--mg-shell', '--mg-text', '--mg-color-scheme'].map((name) => style().getPropertyValue(name));

/** 只有偏好设置的小状态仓库。 */
function store(theme) {
  let state = { settings: { theme } };
  const listeners = new Set();
  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next) => {
      state = { settings: { theme: next } };
      for (const listener of listeners) listener();
    },
  };
}

afterEach(() => {
  window.localStorage.clear();
  style().cssText = '';
});

describe('启动时的颜色', () => {
  it('换一档记一次，下次启动脚本照着写上', () => {
    const settings = store('dark-2');
    const stop = keepStartupColors(settings);
    runBoot();
    expect(written()).toEqual([themes['dark-2'].shell, themes['dark-2'].text, 'dark']);

    settings.set('light');
    style().cssText = '';
    runBoot();
    expect(written()).toEqual([themes.light.shell, themes.light.text, 'light']);

    stop();
    settings.set('dark-4');
    expect(window.localStorage.getItem(STARTUP_COLORS_KEY)).toContain(themes.light.shell);
  });

  it('没记过、记的东西坏了：什么也不写，不出错', () => {
    runBoot();
    expect(written()).toEqual(['', '', '']);
    window.localStorage.setItem(STARTUP_COLORS_KEY, '{不是 JSON');
    runBoot();
    expect(written()).toEqual(['', '', '']);
  });
});
