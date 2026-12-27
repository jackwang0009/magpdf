// @vitest-environment node
// 每个对话框恰好一个主按钮（《交互设计》6）。按源码查：新加的对话框忘了给主按钮时这里就报出来。
// 写成 .mjs：编辑器包的类型里没有 Node 的 fs。
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SHELL = dirname(fileURLToPath(import.meta.url));

/** 外壳里所有组件的源码，按相对路径。 */
const sources = readdirSync(SHELL, { recursive: true })
  .filter((name) => name.endsWith('.tsx') && !name.endsWith('.test.tsx'))
  .map((name) => [
    relative(SHELL, join(SHELL, name)).replaceAll('\\', '/'),
    readFileSync(join(SHELL, name), 'utf8'),
  ]);

/** `start` 处的开标签到配对的闭标签之间的全部源码。按钮一排里没有自闭合的同名标签。 */
function element(source, start) {
  const tag = /^<([a-z]+)/.exec(source.slice(start))[1];
  const tags = new RegExp(`<${tag}\\b|</${tag}>`, 'g');
  tags.lastIndex = start;
  let depth = 0;
  for (let found = tags.exec(source); found; found = tags.exec(source)) {
    depth += found[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return source.slice(start, tags.lastIndex);
  }
  throw new Error(`<${tag}> 没有配对`);
}

describe('对话框的按钮', () => {
  it('每一排按钮恰好一个主按钮（提交、回车触发的那个）', () => {
    const rows = [];
    for (const [path, source] of sources) {
      // 按钮一排，还有打印对话框盖在上面的确认条
      for (const found of source.matchAll(
        /<(?:footer|div)\s+className=(?:"|\{`)(?:mg-dialog-actions|mg-print-confirm)\b/g,
      )) {
        const block = element(source, found.index);
        rows.push([path, block.match(/\bmg-primary\b/g)?.length ?? 0]);
      }
    }
    // 找得到才算查过：对话框有二十来个
    expect(rows.length).toBeGreaterThan(20);
    // 导出诊断包的按钮一排有两种状态（导出前、导出后），各一个
    const expected = (path) => (path === 'DiagnosticsDialog.tsx' ? 2 : 1);
    expect(rows.filter(([path, count]) => count !== expected(path))).toEqual([]);
  });
});
