/**
 * 启动时主题变量还没写上的那一小会儿用什么颜色（方案 8.3）：界面颜色一变就把这一档的底色、文字色记在本机，下次启动
 * 由 `public/theme-boot.js` 在画第一帧之前写上。不记的话，“白”这一档的人每次启动都先闪一下深色。
 */
import { themeCssVariables } from '@magpdf/ui';
import type { ThemeName } from '@magpdf/ui';

/** 记在本机存储里的键；`public/theme-boot.js` 读的是同一个。 */
export const STARTUP_COLORS_KEY = 'magpdf.startupColors';

/** 主题变量写上之前就用得着的几个：页面的底色、文字色，浏览器自带部分的深浅。 */
const STARTUP_VARIABLES = ['--mg-shell', '--mg-text', '--mg-color-scheme'] as const;

export function rememberStartupColors(theme: ThemeName): void {
  const variables = themeCssVariables(theme);
  const saved = Object.fromEntries(STARTUP_VARIABLES.map((name) => [name, variables[name]]));
  try {
    window.localStorage.setItem(STARTUP_COLORS_KEY, JSON.stringify(saved));
  } catch (error) {
    console.warn('没能记下界面颜色，下次启动先按默认画', error);
  }
}

/** 现在记一次，以后偏好设置里的界面颜色一变就记下（试看的不算）。返回停止记的函数。 */
export function keepStartupColors(store: {
  getState(): { readonly settings: { readonly theme: ThemeName } };
  subscribe(listener: () => void): () => void;
}): () => void {
  let last: ThemeName | undefined;
  const remember = () => {
    const { theme } = store.getState().settings;
    if (theme === last) return;
    last = theme;
    rememberStartupColors(theme);
  };
  remember();
  return store.subscribe(remember);
}
