import { describe, expect, it } from 'vitest';
import { applyTheme, themeCssVariables } from './theme';
import { DEFAULT_THEME, palette, themeNames, themes } from './tokens';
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

describe('界面灰度', () => {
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
    });
  });

  it('四档都是中性灰、深底浅字，一档比一档浅', () => {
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
    for (const name of themeNames) {
      const theme = themes[name];
      expect(Object.keys(theme).sort(), name).toEqual(Object.keys(palette).sort());
      for (const key of greys) expect(theme[key], `${name} ${key}`).toMatch(GREY);
      expect(luminance(theme.text), name).toBeGreaterThan(luminance(theme.panel));
    }
    const panels = themeNames.map((name) => luminance(themes[name].panel));
    expect(panels).toEqual([...panels].sort((a, b) => a - b));
    expect(new Set(panels).size).toBe(4);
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
      for (const color of ['accentText', 'danger', 'success'] as const) {
        const ratio = contrast(theme[color], theme.panel);
        expect(ratio, `${name} ${color} / panel`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('强调色四档一样；深的两档拿它写字，浅的两档换浅一点的蓝', () => {
    for (const name of themeNames) expect(themes[name].accent, name).toBe(palette.accent);
    expect(themes['dark-1'].accentText).toBe(palette.accent);
    for (const name of ['dark-3', 'dark-4'] as const) {
      expect(luminance(themes[name].accentText), name).toBeGreaterThan(luminance(palette.accent));
    }
  });

  it('按档写 CSS 变量，清理时去掉', () => {
    expect(themeCssVariables()['--mg-panel']).toBe(palette.panel);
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
