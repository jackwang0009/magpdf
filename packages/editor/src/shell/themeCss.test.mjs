// @vitest-environment node
// 样式表里和界面颜色有关的两条（方案 8.3）。写成 .mjs：编辑器包的类型里没有 Node 的 fs。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** 样式表，去掉注释。 */
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'shell.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

describe('样式表里的界面颜色', () => {
  it('不用 light-dark()：打包时会被改写成认不出深浅的写法，整条声明失效', () => {
    expect(css).not.toContain('light-dark(');
  });

  it('深浅跟着界面颜色走，不写死', () => {
    const schemes = [...css.matchAll(/color-scheme:\s*([^;]+);/g)].map((found) => found[1]);
    expect(schemes.length).toBeGreaterThan(0);
    for (const value of schemes) expect(value).toBe('var(--mg-color-scheme, dark)');
  });
});
