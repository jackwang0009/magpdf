// @vitest-environment node
// 安装包里用户手册的生成脚本（scripts/manual-html.mjs）。
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { imageReader, manualToHtml } from '../../../scripts/manual-html.mjs';

const DOCS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs');
const PIXEL = new Uint8Array([1, 2, 3]);

/** 页面里 `<main>` 中间的部分。 */
function body(markdown, readImage = () => ({ type: 'image/png', data: PIXEL })) {
  const html = manualToHtml(markdown, { readImage });
  return html.slice(html.indexOf('<main>') + 7, html.indexOf('</main>')).trim();
}

describe('用户手册转 HTML', () => {
  it('标题有锚点，目录列出二、三级标题；重名的锚点带序号', () => {
    const html = body('# 手册\n\n开头\n\n## 1. 打开\n\n### 保存（Ctrl + S）\n\n## 1. 打开\n');
    expect(html).toContain('<h2 id="1-打开">1. 打开</h2>');
    expect(html).toContain('<h3 id="保存ctrl--s">');
    expect(html).toContain('<h2 id="1-打开-1">');
    const toc = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));
    expect(toc).toContain(
      '<li><a href="#1-打开">1. 打开</a><ul><li><a href="#保存ctrl--s">保存（Ctrl + S）</a></li></ul></li>',
    );
    expect(toc).toContain('<a href="#1-打开-1">');
    // 目录在第一个二级标题前面，标题和开头的话后面
    expect(html.indexOf('<p>开头</p>')).toBeLessThan(html.indexOf('<nav'));
    expect(html.indexOf('</nav>')).toBeLessThan(html.indexOf('<h2'));
    expect(manualToHtml('# 手 册 & 说明\n', { readImage: imageReader(DOCS) })).toContain(
      '<title>手 册 &amp; 说明</title>',
    );
  });

  it('段落里换行接起来：中文之间不加空格，英文之间加', () => {
    expect(body('第一行，\n第二行\nPDF\nfile end')).toBe('<p>第一行，第二行PDF file end</p>');
  });

  it('表格、加粗、行内代码和链接', () => {
    const html = body(
      '| 项 | 说明 |\n|:--|--:|\n| **菜单** | `a|b <版本号> *` |\n| 竖线 \\| 字 | [官网](https://example.com/?a=1&b=2) |\n',
    );
    expect(html).toContain(
      '<thead><tr><th>项</th><th style="text-align:right">说明</th></tr></thead>',
    );
    expect(html).toContain('<td><strong>菜单</strong></td>');
    expect(html).toContain('<code>a|b &lt;版本号&gt; *</code>');
    expect(html).toContain('<td>竖线 | 字</td>');
    expect(html).toContain('<a href="https://example.com/?a=1&amp;b=2">官网</a>');
  });

  it('无序、有序和嵌套的列表，空一行缩进着接着写是列表项里的新一段', () => {
    const markdown = [
      '可以：',
      '- 甲',
      '  - 甲一',
      '- 乙',
      '  接着写',
      '',
      '3. 丙',
      '   - **丙一**',
      '',
      '   丙的第二段。',
      '4. 丁',
      '',
      '末段',
    ].join('\n');
    expect(body(markdown)).toBe(
      [
        '<p>可以：</p>',
        '<ul>',
        '<li>甲',
        '<ul>',
        '<li>甲一</li>',
        '</ul></li>',
        '<li>乙接着写</li>',
        '</ul>',
        '<ol start="3">',
        '<li>丙',
        '<ul>',
        '<li><strong>丙一</strong></li>',
        '</ul>',
        '<p>丙的第二段。</p></li>',
        '<li>丁</li>',
        '</ol>',
        '<p>末段</p>',
      ].join('\n'),
    );
  });

  it('代码块原样放，里面的 HTML 转义；引用和分隔线', () => {
    expect(body('```\n<a> **b**\n  缩进\n```\n\n> 注意\n\n---\n')).toBe(
      '<pre><code>&lt;a&gt; **b**\n  缩进</code></pre>\n<blockquote>\n<p>注意</p>\n</blockquote>\n<hr>',
    );
  });

  it('图片内嵌成 data: 地址；找不到、指向网上或文件夹外面的图片时报错', () => {
    const asked = [];
    const html = body('![主 界面](images/a.png)', (src) => {
      asked.push(src);
      return { type: 'image/png', data: PIXEL };
    });
    expect(asked).toEqual(['images/a.png']);
    expect(html).toBe('<p class="figure"><img src="data:image/png;base64,AQID" alt="主 界面"></p>');
    const read = imageReader(DOCS);
    expect(() => read('images/没有这张.png')).toThrow('读不到图片');
    expect(() => read('https://example.com/a.png')).toThrow('图片要放在手册所在的文件夹里');
    expect(() => read('../README.md')).toThrow('图片要放在手册所在的文件夹里');
  });

  it('链接到没打进页面的文件、不存在的标题时报错', () => {
    expect(() => body('[规范](工程规范.md)')).toThrow('没有打进手册的文件');
    expect(() => body('[x](javascript:alert)')).toThrow('没有打进手册的文件');
    expect(() => body('## 甲\n\n[乙](#乙)')).toThrow('没有的标题');
    expect(body('## 甲\n\n[甲](#甲)')).toContain('<a href="#甲">甲</a>');
  });

  it('大标题下面写手册用的那张表（状态、负责人）不进页面，后面的表格照放', () => {
    const table = '| 项 | 内容 |\n|---|---|\n| 状态 | 草稿 |\n';
    const html = body(`# 手册\n\n${table}\n---\n\n开头\n\n## 1. 打开\n\n${table}`);
    const [front, rest] = html.split('<h2');
    expect(front).toContain('<p>开头</p>');
    expect(front).not.toMatch(/<table|<hr|草稿/);
    expect(rest).toContain('<td>草稿</td>');
  });

  it('现在的用户手册整个转得出来：标记没有漏下，锚点对得上，图片都内嵌，不引用网络上的东西', () => {
    const html = manualToHtml(readFileSync(join(DOCS, '用户手册.md'), 'utf8'), {
      readImage: imageReader(DOCS),
    });
    const text = html
      .replace(/<style>[\s\S]*?<\/style>/, '')
      .replace(/<(pre|code)[^>]*>[\s\S]*?<\/\1>/g, '')
      .replace(/<[^>]+>/g, '');
    expect(text).not.toMatch(/\*\*|`|\]\(|^\s*\|/m);
    expect(text).not.toMatch(/^\s*(#{1,6}|[-*]) /m);
    expect(text).not.toContain('负责人');
    const ids = new Set([...html.matchAll(/ id="([^"]*)"/g)].map((match) => match[1]));
    const anchors = [...html.matchAll(/href="#([^"]*)"/g)].map((match) => match[1]);
    expect(anchors.length).toBeGreaterThan(20);
    expect(anchors.filter((anchor) => !ids.has(anchor))).toEqual([]);
    const images = [...html.matchAll(/<img src="([^"]*)"/g)].map((match) => match[1]);
    expect(images.length).toBeGreaterThan(0);
    expect(images.every((src) => src.startsWith('data:image/'))).toBe(true);
    expect(html).not.toMatch(/<(script|link|iframe)|url\(|@import/);
  });
});
