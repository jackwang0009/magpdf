/**
 * 启动时主题变量还没写上的那一小会儿用什么颜色、字号（方案 8.3）：界面颜色、字号一变就把这一档的底色、文字色、
 * 深浅和字号记在本机，下次启动由 `public/theme-boot.js` 在画第一帧之前写上。不记的话，“白”这一档的人每次启动都
 * 先闪一下深色，“大”字号的人先按小字排一下。
 */
import { themeCssVariables } from '@magpdf/ui';
import type { FontSizeName, ThemeName } from '@magpdf/ui';

/** 记在本机存储里的键；`public/theme-boot.js` 读的是同一个。 */
export const STARTUP_STYLE_KEY = 'magpdf.startupStyle';

/** 主题变量写上之前就用得着的几个：页面的底色、文字色，浏览器自带部分的深浅，字号。 */
const STARTUP_VARIABLES = [
  '--mg-shell',
  '--mg-text',
  '--mg-color-scheme',
  '--mg-font-size',
] as const;

export function rememberStartupStyle(theme: ThemeName, fontSize: FontSizeName): void {
  const variables = themeCssVariables(theme, fontSize);
  const saved = Object.fromEntries(STARTUP_VARIABLES.map((name) => [name, variables[name]]));
  try {
    window.localStorage.setItem(STARTUP_STYLE_KEY, JSON.stringify(saved));
  } catch (error) {
    console.warn('没能记下界面颜色和字号，下次启动先按默认画', error);
  }
}

/** 现在记一次，以后偏好设置里的界面颜色、字号一变就记下（试看的不算）。返回停止记的函数。 */
export function keepStartupStyle(store: {
  getState(): {
    readonly settings: { readonly theme: ThemeName; readonly fontSize: FontSizeName };
  };
  subscribe(listener: () => void): () => void;
}): () => void {
  let last = '';
  const remember = () => {
    const { theme, fontSize } = store.getState().settings;
    if (`${theme} ${fontSize}` === last) return;
    last = `${theme} ${fontSize}`;
    rememberStartupStyle(theme, fontSize);
  };
  remember();
  return store.subscribe(remember);
}
