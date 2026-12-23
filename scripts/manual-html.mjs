// 把用户手册（Markdown）转成一个单独能打开的 HTML：样式写在页面里，图片内嵌成 data: 地址，不引用网络上的东西，
// 二、三级标题列成目录。仓库里没有 Markdown 库，这里只认手册用得到的写法（GitHub 风格的一个子集）：
//
// - 标题 `#`…`######`；段落（接着写的下一行并进来，中文之间不加空格）
// - 表格（`|` 开头，第二行是分隔行）
// - 无序列表 `-`、`*`、`+`，有序列表 `1.`；按缩进嵌套，列表项里空一行、缩进着接着写是新的一段
// - 代码块 ```、行内代码 `…`；引用 `>`；分隔线 `---`
// - 加粗 `**…**`、链接 `[字](地址)`、图片 `![说明](相对路径)`、反斜杠转义
//
// 别的写法原样当文字。图片读不到、链接指向没打进页面的文件或不存在的标题时报错，免得装到用户那里才发现。

import { readFileSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve } from 'node:path';

const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/** 从 `baseDir` 里读手册引用的图片；只认这个目录里的图片文件。 */
export function imageReader(baseDir) {
  return (src) => {
    const path = resolve(baseDir, decodeURI(src));
    const inside = relative(baseDir, path);
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || inside.startsWith('..') || isAbsolute(inside)) {
      throw new Error(`图片要放在手册所在的文件夹里：${src}`);
    }
    const type = IMAGE_TYPES[extname(path).toLowerCase()];
    if (!type) throw new Error(`不认得的图片格式：${src}`);
    try {
      return { type, data: readFileSync(path) };
    } catch (error) {
      throw new Error(`读不到图片 ${src}：${error.message}`, { cause: error });
    }
  };
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

function escapeHtml(text) {
  return text.replace(/[&<>"]/g, (ch) => ESCAPES[ch]);
}

function unescapeHtml(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/** 中文、全角标点：换行接起来时两边不加空格。 */
const WIDE = /[\u2018-\u201d\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** 一段里的几行接起来。 */
function joinLines(lines) {
  let text = '';
  for (const line of lines) {
    if (!text) text = line;
    else if (WIDE.test(text.at(-1)) || WIDE.test(line[0] ?? '')) text += line;
    else text += ` ${line}`;
  }
  return text;
}

// ---------------------------------------------------------------------------------------------
// 分块

const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const DIVIDER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

const indentOf = (line) => line.length - line.trimStart().length;
const blank = (line) => line.trim() === '';

function isTableStart(lines, i) {
  return lines[i].trimStart().startsWith('|') && i + 1 < lines.length && DIVIDER.test(lines[i + 1]);
}

/** 这一行能不能打断上面的段落。 */
function startsBlock(lines, i) {
  const line = lines[i];
  const item = ITEM.exec(line);
  return (
    HEADING.test(line) ||
    FENCE.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    isTableStart(lines, i) ||
    // 有序列表从 1 开始才打断段落，免得“1998.”之类打头的行被当成列表
    (item !== null && (!/\d/.test(item[2]) || item[2].slice(0, -1) === '1'))
  );
}

/** 表格一行拆成格子；行内代码里的、`\|` 写的竖线不拆。 */
function cells(line) {
  const out = [];
  let cell = '';
  let code = false;
  const text = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '|') {
      cell += '|';
      i++;
      continue;
    }
    if (ch === '`') code = !code;
    if (ch === '|' && !code) {
      out.push(cell.trim());
      cell = '';
    } else cell += ch;
  }
  out.push(cell.trim());
  return out;
}

/** 从第 `start` 行（一个列表项）起读一个列表；返回它和下一行的行号。 */
function parseList(lines, start) {
  const first = ITEM.exec(lines[start]);
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const list = { type: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items: [] };
  const sameList = (line) => {
    const item = ITEM.exec(line);
    return item && item[1].length === base && /\d/.test(item[2]) === ordered ? item : null;
  };
  /** 第 `from` 行起第一个不是空行的行号 */
  const nextText = (from) => {
    let j = from;
    while (j < lines.length && blank(lines[j])) j++;
    return j;
  };
  let i = start;
  let item;
  while (i < lines.length && (item = sameList(lines[i]))) {
    const blocks = [];
    let text = item[3] ? [item[3].trim()] : [];
    const flush = () => {
      if (text.length) blocks.push({ type: 'paragraph', text: joinLines(text) });
      text = [];
    };
    i++;
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) {
        const j = nextText(i);
        if (j >= lines.length || indentOf(lines[j]) <= base) break;
        flush();
        i = j;
        continue;
      }
      const sub = ITEM.exec(line);
      if (sub) {
        if (sub[1].length <= base) break;
        flush();
        const [child, after] = parseList(lines, i);
        blocks.push(child);
        i = after;
        continue;
      }
      // 缩进着的接着写；紧跟着上一行没缩进的普通文字也并进来
      if (indentOf(line) <= base && (!text.length || startsBlock(lines, i))) break;
      text.push(line.trim());
      i++;
    }
    flush();
    list.items.push(blocks);
    // 两项之间空了行
    if (i < lines.length && blank(lines[i])) {
      const j = nextText(i);
      if (j < lines.length && sameList(lines[j])) i = j;
    }
  }
  return [list, i];
}

function parseBlocks(lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const code = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) {
        code.push(lines[i]);
      }
      i++;
      blocks.push({ type: 'code', text: code.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: 'rule' });
      i++;
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map((mark) => {
        if (mark.endsWith(':')) return mark.startsWith(':') ? 'center' : 'right';
        return '';
      });
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trimStart().startsWith('|'); i++) {
        rows.push(cells(lines[i]));
      }
      blocks.push({ type: 'table', head, align, rows });
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) {
        quoted.push(lines[i].replace(QUOTE, ''));
      }
      blocks.push({ type: 'quote', blocks: parseBlocks(quoted) });
      continue;
    }
    if (ITEM.test(line)) {
      const [list, after] = parseList(lines, i);
      blocks.push(list);
      i = after;
      continue;
    }
    const text = [line.trim()];
    for (i++; i < lines.length && !blank(lines[i]) && !startsBlock(lines, i); i++) {
      text.push(lines[i].trim());
    }
    blocks.push({ type: 'paragraph', text: joinLines(text) });
  }
  return blocks;
}

// ---------------------------------------------------------------------------------------------
// 行内

/** 占位符：行内代码、图片这些先收起来，免得里面的符号再被当成写法。 */
const KEPT = /\ue000(\d+)\ue001/g;

/** 一段行内文字转成 HTML；`context` 读图片、记下页内链接。 */
function inline(source, context) {
  const kept = [];
  const keep = (html) => `\ue000${kept.push(html) - 1}\ue001`;
  const restore = (text) => text.replace(KEPT, (_, index) => restore(kept[Number(index)]));
  let text = source
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks, code) =>
      keep(`<code>${escapeHtml(code.replace(/^ (.*) $/, '$1'))}</code>`),
    )
    .replace(/\\([!-/:-@[-`{-~])/g, (_, ch) => keep(escapeHtml(ch)));
  text = escapeHtml(text);
  text = text.replace(/!\[([^\]]*)\]\(([^()\s]+)\)/g, (_, alt, src) => {
    const { type, data } = context.readImage(unescapeHtml(src));
    const plain = restore(alt).replace(/<[^>]*>/g, '');
    const url = `data:${type};base64,${Buffer.from(data).toString('base64')}`;
    return keep(`<img src="${url}" alt="${plain}">`);
  });
  text = text.replace(/\[([^\]]+)\]\(([^()\s]+)\)/g, (_, label, href) => {
    const target = unescapeHtml(href);
    if (target.startsWith('#')) context.anchors.push(decodeURIComponent(target.slice(1)));
    else if (!/^(https?|mailto):/i.test(target)) {
      throw new Error(`链接指向没有打进手册的文件：${target}`);
    }
    return `${keep(`<a href="${href}">`)}${label}</a>`;
  });
  text = text.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
  return restore(text);
}

/** 标题的锚点，和 GitHub 的叫法一样：小写，去掉标点，空格换成连字符；重名的加序号。 */
function slugger() {
  const used = new Map();
  return (text) => {
    const base =
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .trim()
        .replace(/\s/g, '-') || 'section';
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
}

// ---------------------------------------------------------------------------------------------
// 出页面

function renderBlocks(blocks, context) {
  return blocks.map((block) => render(block, context)).join('\n');
}

function render(block, context) {
  switch (block.type) {
    case 'heading': {
      const html = inline(block.text, context);
      const plain = unescapeHtml(html.replace(/<[^>]*>/g, ''));
      const id = context.slug(plain);
      context.headings.push({ level: block.level, id, html: html.replace(/<\/?a[^>]*>/g, '') });
      return `<h${block.level} id="${escapeHtml(id)}">${html}</h${block.level}>`;
    }
    case 'paragraph': {
      const html = inline(block.text, context);
      return /^<img [^>]*>$/.test(html) ? `<p class="figure">${html}</p>` : `<p>${html}</p>`;
    }
    case 'code':
      return `<pre><code>${escapeHtml(block.text)}</code></pre>`;
    case 'rule':
      return '<hr>';
    case 'quote':
      return `<blockquote>\n${renderBlocks(block.blocks, context)}\n</blockquote>`;
    case 'table': {
      const row = (values, tag) =>
        `<tr>${block.head
          .map((_, column) => {
            const align = block.align[column];
            const style = align ? ` style="text-align:${align}"` : '';
            return `<${tag}${style}>${inline(values[column] ?? '', context)}</${tag}>`;
          })
          .join('')}</tr>`;
      const head = row(block.head, 'th');
      const body = block.rows.map((values) => row(values, 'td')).join('\n');
      return `<div class="table"><table>\n<thead>${head}</thead>\n<tbody>\n${body}\n</tbody>\n</table></div>`;
    }
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul';
      const start = block.ordered && block.start !== 1 ? ` start="${block.start}"` : '';
      const items = block.items.map((blocks) => {
        const [first, ...rest] = blocks;
        // 开头那一段直接写在 li 里，紧凑一些
        const head =
          first?.type === 'paragraph'
            ? inline(first.text, context)
            : first
              ? render(first, context)
              : '';
        const tail = rest.length ? `\n${renderBlocks(rest, context)}` : '';
        return `<li>${head}${tail}</li>`;
      });
      return `<${tag}${start}>\n${items.join('\n')}\n</${tag}>`;
    }
    default:
      throw new Error(`没有处理的内容：${block.type}`);
  }
}

/** 二、三级标题的目录。 */
function tableOfContents(headings) {
  const entries = headings.filter((heading) => heading.level === 2 || heading.level === 3);
  if (!entries.length) return '';
  const link = (heading) => `<a href="#${escapeHtml(heading.id)}">${heading.html}</a>`;
  let html = '';
  let inner = false;
  for (const [index, heading] of entries.entries()) {
    if (heading.level === 2) {
      if (inner) html += '</ul>';
      inner = false;
      html += `${index ? '</li>\n' : ''}<li>${link(heading)}`;
    } else {
      if (!inner) html += `${index ? '' : '<li>'}<ul>`;
      inner = true;
      html += `<li>${link(heading)}</li>`;
    }
  }
  html += `${inner ? '</ul>' : ''}</li>`;
  return `<nav class="toc" aria-label="目录">\n<p class="toc-title">目录</p>\n<ul>\n${html}\n</ul>\n</nav>`;
}

const STYLE = `
:root { color-scheme: light dark; --text: #1f2328; --muted: #59636e; --page: #ffffff; --panel: #f6f8fa;
  --line: #d1d9e0; --link: #0969da; }
@media (prefers-color-scheme: dark) {
  :root { --text: #e6edf3; --muted: #9198a1; --page: #16191e; --panel: #1f242b; --line: #3d444d; --link: #6cb1ff; }
}
body { margin: 0; background: var(--page); color: var(--text); line-height: 1.7; font-size: 15px;
  font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 24px 32px 64px; }
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
h1, h2, h3, h4, h5, h6 { line-height: 1.35; margin: 1.6em 0 0.6em; }
h1 { font-size: 26px; margin-top: 0; }
h2 { font-size: 21px; padding-bottom: 0.3em; border-bottom: 1px solid var(--line); }
h3 { font-size: 17px; }
h4, h5, h6 { font-size: 15px; }
p, ul, ol, pre, blockquote, .table { margin: 0 0 0.9em; }
li > ul, li > ol, li > p { margin: 0.3em 0; }
code { font-family: Consolas, "Cascadia Mono", monospace; font-size: 0.92em; background: var(--panel);
  border-radius: 3px; padding: 0.1em 0.35em; overflow-wrap: anywhere; }
pre { background: var(--panel); border-radius: 4px; padding: 10px 14px; overflow-x: auto; }
pre code { padding: 0; background: none; overflow-wrap: normal; }
blockquote { padding: 0 14px; border-left: 3px solid var(--line); color: var(--muted); }
hr { border: 0; border-top: 1px solid var(--line); margin: 1.5em 0; }
.table { overflow-x: auto; }
table { border-collapse: collapse; }
th, td { border: 1px solid var(--line); padding: 5px 12px; text-align: left; vertical-align: top; }
th { background: var(--panel); }
img { max-width: 100%; height: auto; }
.figure img { border: 1px solid var(--line); border-radius: 4px; }
.toc { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 10px 16px;
  margin: 0 0 1.5em; font-size: 14px; }
.toc-title { margin: 0 0 4px; font-weight: 600; }
.toc ul { list-style: none; margin: 0; padding: 0; }
.toc ul ul { padding-left: 14px; }
@media screen and (min-width: 1180px) {
  body { padding-left: 300px; }
  .toc { position: fixed; inset: 0 auto 0 0; width: 267px; overflow: auto; margin: 0; border-width: 0 1px 0 0;
    border-radius: 0; }
}
@media print {
  main { max-width: none; padding: 0; }
  .table, pre { overflow: visible; }
  h2, h3, h4 { break-after: avoid; }
  img, tr { break-inside: avoid; }
}
`;

/** 去掉大标题和第一节之间的表格、分隔线：那是写手册的人看的（状态、负责人），不给用户看。 */
function withoutFrontMatter(blocks) {
  const first = blocks.findIndex((block) => block.type === 'heading' && block.level === 2);
  return blocks.filter(
    (block, i) => i >= first || (block.type !== 'table' && block.type !== 'rule'),
  );
}

/**
 * 手册的 Markdown 转成整个页面。`readImage(src)` 给出图片的 `{ type, data }`（见 {@link imageReader}）。
 * 页面标题取第一个一级标题，目录放在第一个二级标题前面。
 */
export function manualToHtml(markdown, { readImage }) {
  const lines = markdown.replace(/^\ufeff/, '').split(/\r\n?|\n/);
  const context = { readImage, slug: slugger(), headings: [], anchors: [] };
  const blocks = withoutFrontMatter(parseBlocks(lines));
  const parts = blocks.map((block) => render(block, context));
  const ids = new Set(context.headings.map((heading) => heading.id));
  const missing = context.anchors.find((anchor) => !ids.has(anchor));
  if (missing !== undefined) throw new Error(`页内链接指向没有的标题：#${missing}`);
  const toc = tableOfContents(context.headings);
  const at = blocks.findIndex((block) => block.type === 'heading' && block.level === 2);
  parts.splice(at < 0 ? parts.length : at, 0, toc);
  const top = context.headings.find((heading) => heading.level === 1);
  const title = top ? top.html.replace(/<[^>]*>/g, '') : '用户手册';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${parts.filter(Boolean).join('\n')}
</main>
</body>
</html>
`;
}
