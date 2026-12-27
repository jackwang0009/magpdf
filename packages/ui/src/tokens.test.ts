import { describe, expect, it } from 'vitest';
import { applyTheme, themeCssVariables } from './theme';
import {
  DEFAULT_FONT_SIZE,
  DEFAULT_THEME,
  fontSizeNames,
  metrics,
  metricsFor,
  palette,
  themeNames,
  themes,
} from './tokens';
import type { PaletteKey } from './tokens';

/** WCAG 的相对亮度。`color` 是 `#rrggbb`。 */
function luminance(color: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const s = parseInt(color.slice(at, at + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
}

/** 中性灰：红绿蓝一样。 */
const GREY = /^#([0-9a-f]{2})\1\1$/;
/** 深色的四档。 */
const DARK = ['dark-1', 'dark-2', 'dark-3', 'dark-4'] as const;

describe('界面颜色', () => {
  it('默认是 dark-2，就是原来那一套颜色', () => {
    expect(DEFAULT_THEME).toBe('dark-2');
    expect(themes['dark-2']).toBe(palette);
    expect(palette).toMatchObject({
      shell: '#2b2b2b',
      panel: '#323232',
      input: '#1e1e1e',
      canvasBackdrop: '#1f1f1f',
      text: '#d6d6d6',
      textMuted: '#9a9a9a',
      accent: '#3d8ee6',
      accentText: '#3d8ee6',
      danger: '#e5534b',
      success: '#6cc070',
      warning: '#f2c94c',
    });
  });

  /** 底色和文字这几项是中性灰。 */
  const greys: readonly PaletteKey[] = [
    'shell',
    'panel',
    'input',
    'canvasBackdrop',
    'text',
    'textMuted',
    'separator',
    'line',
    'toolbarSeparator',
    'controlActive',
    'toolActive',
    'tabActive',
    'cellBackground',
    'cellBorder',
    'rulerTick',
  ];

  it('每一档的项目一样齐，底色和文字都是中性灰', () => {
    for (const name of themeNames) {
      const theme = themes[name];
      expect(Object.keys(theme).sort(), name).toEqual(Object.keys(palette).sort());
      for (const key of greys) expect(theme[key], `${name} ${key}`).toMatch(GREY);
    }
  });

  it('深色四档是深底浅字，一档比一档浅', () => {
    for (const name of DARK) {
      expect(luminance(themes[name].text), name).toBeGreaterThan(luminance(themes[name].panel));
    }
    const panels = DARK.map((name) => luminance(themes[name].panel));
    expect(panels).toEqual([...panels].sort((a, b) => a - b));
    expect(new Set(panels).size).toBe(4);
  });

  it('“白”是浅底深字，面板比深色哪一档都浅', () => {
    const light = themes.light;
    for (const key of ['shell', 'panel', 'input', 'cellBackground', 'tabActive'] as const) {
      expect(luminance(light.text), key).toBeLessThan(luminance(light[key]));
    }
    for (const name of DARK) {
      expect(luminance(light.panel), name).toBeGreaterThan(luminance(themes[name].panel));
    }
    // 画布外的底色比白纸深，纸的边看得出来
    expect(contrast(light.canvasBackdrop, '#ffffff')).toBeGreaterThan(1.5);
  });

  it('文字在各种底色上都看得清（WCAG 对比度）', () => {
    for (const name of themeNames) {
      const theme = themes[name];
      for (const text of ['text', 'textMuted'] as const) {
        for (const background of ['shell', 'panel', 'input', 'cellBackground'] as const) {
          const ratio = contrast(theme[text], theme[background]);
          expect(ratio, `${name} ${text} / ${background}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const color of ['accentText', 'danger', 'success', 'warning'] as const) {
        const ratio = contrast(theme[color], theme.panel);
        expect(ratio, `${name} ${color} / panel`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('强调色各档一样；拿它写字时深色里浅的两档换浅一点的蓝，“白”换深一点的', () => {
    for (const name of themeNames) expect(themes[name].accent, name).toBe(palette.accent);
    expect(themes['dark-1'].accentText).toBe(palette.accent);
    for (const name of ['dark-3', 'dark-4'] as const) {
      expect(luminance(themes[name].accentText), name).toBeGreaterThan(luminance(palette.accent));
    }
    expect(luminance(themes.light.accentText)).toBeLessThan(luminance(palette.accent));
  });

  it('占位提示、高亮行的次文字：默认档照原样，别的档看得清', () => {
    // 默认档的样子不改：占位提示是浏览器原来的灰，高亮行上是次文字色
    expect(palette.placeholder).toBe('#757575');
    expect(palette.textMutedOnActive).toBe(palette.textMuted);
    for (const name of themeNames.filter((theme) => theme !== DEFAULT_THEME)) {
      const theme = themes[name];
      expect(contrast(theme.placeholder, theme.input), name).toBeGreaterThanOrEqual(4.5);
    }
    for (const name of ['dark-3', 'dark-4', 'light'] as const) {
      const theme = themes[name];
      for (const background of ['tabActive', 'controlActive'] as const) {
        const ratio = contrast(theme.textMutedOnActive, theme[background]);
        expect(ratio, `${name} ${background}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('色块的边圈、浅色字的深底、滑块的颜色', () => {
    for (const name of themeNames) {
      const theme = themes[name];
      expect(contrast(theme.swatchRing, theme.panel), name).toBeGreaterThanOrEqual(3);
      expect(contrast('#ffffff', theme.inkBackdrop), name).toBeGreaterThanOrEqual(4.5);
    }
    for (const name of DARK) expect(themes[name].rangeAccent, name).toBe(palette.accent);
    // 和浅色的滑槽（#efefef）比不到 3:1 时 Chromium 会换成深色滑槽
    expect(contrast(themes.light.rangeAccent, '#efefef')).toBeGreaterThanOrEqual(3);
  });

  it('按档写 CSS 变量，清理时去掉', () => {
    expect(themeCssVariables()['--mg-panel']).toBe(palette.panel);
    expect(themeCssVariables()).toMatchObject({
      '--mg-warning': '#f2c94c',
      '--mg-color-scheme': 'dark',
    });
    expect(themeCssVariables('light')).toMatchObject({
      '--mg-panel': '#f3f3f3',
      '--mg-warning': '#8a5a00',
      '--mg-color-scheme': 'light',
    });
    expect(themeCssVariables('dark-4')).toMatchObject({
      '--mg-panel': '#535353',
      '--mg-accent-text': themes['dark-4'].accentText,
      '--mg-row-height': '24px',
    });
    const written = new Map<string, string>();
    const element = {
      style: {
        setProperty: (name: string, value: string) => void written.set(name, value),
        removeProperty: (name: string) => void written.delete(name),
      },
    } as unknown as HTMLElement;
    const remove = applyTheme(element, 'dark-1');
    expect(written.get('--mg-canvas-backdrop')).toBe(themes['dark-1'].canvasBackdrop);
    remove();
    expect(written.size).toBe(0);
  });
});

describe('界面字号', () => {
  it('默认是标准，就是原来那一套尺寸', () => {
    expect(DEFAULT_FONT_SIZE).toBe('standard');
    expect(metricsFor('standard')).toBe(metrics);
    expect(metrics).toEqual({
      fontSize: 12,
      fontSizeSmall: 11,
      rowHeight: 24,
      panelPadding: 8,
      iconSize: 16,
      menuBarHeight: 28,
      optionsBarHeight: 36,
      documentTabsHeight: 28,
      rulerSize: 20,
      statusBarHeight: 22,
      dockPanelWidth: 280,
      collapsedDockWidth: 32,
      componentPanelWidth: 240,
      componentPanelMinWidth: 200,
      componentPanelMaxWidth: 400,
      componentGridCell: 72,
      handleCount: 8,
      handleSize: 7,
      selectionStroke: 1,
    });
  });

  it('“大”只放大字和放一行字的高度，别的和标准一样', () => {
    for (const size of fontSizeNames) {
      expect(Object.keys(metricsFor(size)), size).toEqual(Object.keys(metrics));
    }
    expect(metricsFor('large')).toEqual({
      ...metrics,
      fontSize: 14,
      fontSizeSmall: 13,
      rowHeight: 28,
      menuBarHeight: 32,
      optionsBarHeight: 40,
      documentTabsHeight: 32,
      statusBarHeight: 26,
    });
  });

  it('CSS 变量跟着字号走，标准字号下放大倍数是 1；颜色不受字号影响', () => {
    expect(themeCssVariables()).toMatchObject({
      '--mg-font-size': '12px',
      '--mg-row-height': '24px',
      '--mg-font-scale': '1',
    });
    const large = themeCssVariables('light', 'large');
    expect(large).toMatchObject({
      '--mg-font-size': '14px',
      '--mg-font-size-small': '13px',
      '--mg-row-height': '28px',
      '--mg-menu-bar-height': '32px',
      '--mg-ruler-size': '20px',
      '--mg-panel': '#f3f3f3',
    });
    expect(Number(large['--mg-font-scale'])).toBeCloseTo(14 / 12, 12);
    const written = new Map<string, string>();
    const element = {
      style: {
        setProperty: (name: string, value: string) => void written.set(name, value),
        removeProperty: (name: string) => void written.delete(name),
      },
    } as unknown as HTMLElement;
    const remove = applyTheme(element, 'dark-2', 'large');
    expect(written.get('--mg-row-height')).toBe('28px');
    remove();
    expect(written.size).toBe(0);
  });
});
