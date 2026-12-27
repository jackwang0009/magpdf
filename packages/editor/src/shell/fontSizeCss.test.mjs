// @vitest-environment node
// 界面字号“大”（方案 8.3）：放一行字的控件不许写死高度，要跟着 `--mg-row-height` 或字号走，大字下才撑得开。
// 写成 .mjs：编辑器包的类型里没有 Node 的 fs。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const sheets = {
  'shell.css': join(here, 'shell.css'),
  'ui.css': join(here, '../../../ui/src/ui.css'),
};

/** 写死了高度、又不放字的：选择器 → 为什么可以。 */
const NO_TEXT = {
  '.mg-toolbar': '工具栏里只有图标按钮',
  '.mg-tool': '工具按钮只有图标',
  '.mg-swatches': '填充、描边色块',
  '.mg-swatch': '色块',
  '.mg-comp-preview': '组件的小图',
  ".mg-comp-items[data-view='list'] .mg-comp-preview": '组件的小图',
  ".mg-comp-items[data-view='grid'] .mg-comp-preview": '组件的小图',
  '.mg-strip-btn': '图标条上只有图标',
  '.mg-props-object-icon': '属性面板开头的对象图标',
  '.mg-layer-toggle': '图层行上的眼睛、锁，只有图标',
  '.mg-layer-fold': '图层行上的展开箭头',
  '.mg-start-remove': '启动页一行末尾的 ×，只有图标',
  '.mg-preferences-swatch': '界面颜色的色块',
  '.mg-colors-paint': '颜色面板的色块',
  '.mg-seam-file-thumb': '章图的小图',
  '.mg-overlay-point': '套打底图上的定位点',
  '.mg-overlay-point::before': '定位点的十字线',
  '.mg-ibtn-sm': '小图标按钮',
  '.mg-vsep': '分隔线',
};

/**
 * 样式表里的每条声明：`[选择器, 属性, 值]`。选择器只取最里面那一层（`@container`、`@media` 里的也一样看）。
 */
function declarations(path) {
  const text = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const found = [];
  const stack = [];
  let start = 0;
  let parens = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') parens++;
    else if (ch === ')') parens--;
    if (parens > 0) continue;
    if (ch === '{') {
      stack.push(text.slice(start, i).replace(/\s+/g, ' ').trim());
      start = i + 1;
    } else if (ch === ';' || ch === '}') {
      const piece = text.slice(start, i);
      const colon = piece.indexOf(':');
      if (colon > 0 && stack.length > 0) {
        const name = piece.slice(0, colon).trim();
        const value = piece
          .slice(colon + 1)
          .replace(/\s+/g, ' ')
          .trim();
        if (value) found.push([stack[stack.length - 1], name, value]);
      }
      start = i + 1;
      if (ch === '}') stack.pop();
    }
  }
  return found;
}

describe.each(Object.entries(sheets))('%s 里跟着字号走的尺寸', (_name, path) => {
  const all = declarations(path);

  it('放一行字的控件不写死高度（18–34 px 的 height、min-height）', () => {
    const fixed = all.filter(([selector, name, value]) => {
      const px = /^(\d+(?:\.\d+)?)px$/.exec(value);
      return (
        (name === 'height' || name === 'min-height') &&
        px !== null &&
        Number(px[1]) >= 18 &&
        Number(px[1]) <= 34 &&
        !(selector in NO_TEXT)
      );
    });
    expect(fixed).toEqual([]);
  });

  it('行高、字号不写死像素（可以是主题变量加减几像素）', () => {
    const fixed = all.filter(
      ([, name, value]) =>
        (name === 'line-height' || name === 'font-size' || name === 'font') &&
        /\dpx\b/.test(value) &&
        !value.includes('var(--mg-'),
    );
    expect(fixed).toEqual([]);
  });
});

describe('允许清单', () => {
  it('清单里的选择器都还在样式表里', () => {
    const selectors = new Set(
      Object.values(sheets).flatMap((path) => declarations(path).map(([selector]) => selector)),
    );
    expect(Object.keys(NO_TEXT).filter((selector) => !selectors.has(selector))).toEqual([]);
  });
});
