/**
 * 以前会被改坏的几种文件（引擎，《接口协议》12.3）：直接给引擎发命令，画面用引擎渲染的位图来比。
 *
 * - 老写法的单证（200×200 pt，两页）：内容组没带 `/Resources`，用页面的字体、图形状态、图像；内容组上面一行标题。
 *   记下内容组那一块的画面 → 第 1 页加一段文字、盖一个文字章、改标题的字 → 那一块逐像素不变 → 增量保存，
 *   原来的字节一个不动 → 关掉重开：两页的那一块逐像素不变。
 * - 坏页文件（同 pdfium 测试集的 `bad_page_type.pdf`）：第 2 页的 `/Type` 是 `/Template`。往第 1 页画一个形状（以前
 *   引擎在这里中止）→ 往第 2 页也画一个 → 增量保存 → 重开：两页都画得出来。
 * - 三页：第 1、2 页内容末尾悬着没画的矩形（第 2 页还带着 `W`），第 3 页的内容组自己的资源只有字体、借页面的图形状态
 *   和图像。每页画一个小方块 → 前两页只多出这一块、第 3 页内容组那一块不变 → 增量保存 → 重开：和画完时一样。
 * - Brotli 压缩的两页（`/BrotliDecode`，PDF 2.0 扩展）：第 1 页打开就画得出来（以前整页空白，加的东西重开就没了）；
 *   第 2 页的数据被截断，解不开，添加被拒绝（3004 带 `readOnly`，说清原因）→ 第 1 页画一个小方块 → 增量保存 → 重开：
 *   和画完时一样。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/page-guard.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import {
  cleanUp,
  connect,
  engineRequest,
  engineTry,
  invokeTry,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-page-guard-e2e-'));
const form = join(work, '老单证.pdf');
const broken = join(work, '坏页.pdf');
const partial = join(work, '缺类和悬着.pdf');
const squeezed = join(work, 'brotli.pdf');

/** 按对象（从 1 号起，1 号是目录）拼一份经典交叉引用表的 PDF。 */
function pdf(objects) {
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, i) => {
    const offset = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;

/** 内容组在页面下面 150 pt 里，用页面的字体 F1、图形状态 GS0、图像 Im。 */
const formStream = (word, resources = '') =>
  stream(
    `/Type /XObject /Subtype /Form /BBox [0 0 200 150] ${resources}`,
    `BT /F1 30 Tf 20 100 Td (${word}) Tj ET q /GS0 gs 1 0 0 rg 20 20 60 60 re f Q ` +
      'q 40 0 0 40 120 30 cm /Im Do Q',
  );
const formPage = (contents) =>
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> ' +
  `/ExtGState << /GS0 5 0 R >> /XObject << /Im 6 0 R /Fm ${contents + 1} 0 R >> >> /Contents ${contents} 0 R >>`;
const TITLE = 'BT /F2 14 Tf 20 180 Td (Title) Tj ET /Fm Do';

const formBytes = pdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [7 0 R 10 0 R] /Count 2 >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  '<< /Type /ExtGState /ca 0.5 >>',
  stream(
    '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 ' +
      '/Filter /ASCIIHexDecode',
    '00ff000000ff0000ff00ff00>',
  ),
  formPage(8),
  stream('', TITLE),
  formStream('Form1'),
  formPage(11),
  stream('', TITLE),
  formStream('Form2'),
]);
const brokenBytes = pdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 200] /Contents 5 0 R >>',
  '<< /Type /Template /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 6 0 R >>',
  stream('', '0 0 1 rg 25 50 50 100 re f'),
  stream('', '1 0 0 rg 50 25 100 50 re f'),
]);
const page = (contents, resources = '') =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] ${resources} /Contents ${contents} 0 R >>`;
const partialBytes = pdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>',
  page(4),
  stream('', '1 0 0 rg 10 10 50 50 re f 100 100 60 60 re'),
  page(6),
  stream('', '1 0 0 rg 10 10 50 50 re f 100 100 60 60 re W'),
  page(
    8,
    '/Resources << /Font << /F1 9 0 R >> /ExtGState << /GS0 10 0 R >> /XObject << /Im 11 0 R /Fm 12 0 R >> >>',
  ),
  stream('', '/Fm Do'),
  '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>',
  '<< /Type /ExtGState /ca 0.5 >>',
  stream(
    '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 ' +
      '/Filter /ASCIIHexDecode',
    '00ff000000ff0000ff00ff00>',
  ),
  formStream('Part', '/Resources << /Font << /F1 9 0 R >> >>'),
]);
const squeezedContent = brotliCompressSync(
  // 引擎命令的坐标从页面左上角起，文字让开后面画方块的左上角
  Buffer.from('0 0 1 rg 25 50 50 100 re f 0 g BT /F1 30 Tf 40 170 Td (Brotli) Tj ET', 'latin1'),
).toString('latin1');
const fontPage = (contents) => page(contents, '/Resources << /Font << /F1 7 0 R >> >>');
const squeezedBytes = pdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
  fontPage(4),
  stream('/Filter /BrotliDecode', squeezedContent),
  fontPage(6),
  stream('/Filter /BrotliDecode', squeezedContent.slice(0, 20)),
  '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>',
]);
writeFileSync(form, formBytes);
writeFileSync(broken, brokenBytes);
writeFileSync(partial, partialBytes);
writeFileSync(squeezed, squeezedBytes);

/** 内容组那一块（PDF 用户空间）。 */
const BLOCK = [0, 0, 200, 150];

/** 打开着的文档里名字带 `name` 的那一份，连同现在的版本号和各页的页编号。 */
async function docNamed(page, name) {
  const opened = await invokeTry(page, 'open_documents');
  assert.ok(opened.ok, `open_documents：${JSON.stringify(opened.err)}`);
  const info = opened.ok.find((doc) => doc.title.includes(name));
  assert.ok(info, `没有打开“${name}”`);
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
  return {
    docId: info.docId,
    version: snapshot.version,
    pageIds: snapshot.pages.map((entry) => entry.pageId),
  };
}

/** 发一条改文档 `name` 的命令（带上现在的版本号）。 */
async function edit(page, name, method, params) {
  const { docId, version } = await docNamed(page, name);
  return engineRequest(page, method, { docId, baseVersion: version, ...params });
}

/** 引擎把页面上的一块画成的 PNG（Base64）。 */
async function picture(page, name, index, rect) {
  const { docId, pageIds } = await docNamed(page, name);
  const region = await engineRequest(page, 'render.region', {
    docId,
    pageId: pageIds[index],
    rect,
    dpi: 144,
  });
  return region.png;
}

/** 两张画面里不一样的像素个数（大小不一样是 -1），和第一张里不是白色的像素个数。 */
function differing(page, a, b) {
  return page.evaluate(
    async ([a, b]) => {
      const first = await window.__pixels(a);
      const second = await window.__pixels(b);
      if (first.width !== second.width || first.height !== second.height) return { count: -1 };
      let count = 0;
      let ink = 0;
      for (let i = 0; i < first.data.length; i += 4) {
        if ([0, 1, 2].some((c) => first.data[i + c] !== second.data[i + c])) count += 1;
        if ([0, 1, 2].some((c) => first.data[i + c] !== 255)) ink += 1;
      }
      return { count, ink };
    },
    [a, b],
  );
}

async function same(page, a, b, what) {
  const { count, ink } = await differing(page, a, b);
  assert.equal(count, 0, what);
  assert.ok(ink > 1000, `${what}：画面是空的`);
}

async function withApp(body) {
  const { app, port, scratch } = await launchApp(appBin, [squeezed, broken, partial, form]);
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    await page.evaluate(() => {
      window.__pixels = async (text) => {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height);
      };
    });
    return await body(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(200);
    await cleanUp(scratch);
  }
}

const black = {
  fill: { space: 'rgb', components: [0, 0, 0] },
  lineWidth: 1,
  dash: 'solid',
  opacity: 1,
};
const square = (pageId) => ({ pageId, shape: 'rect', from: [5, 5], to: [25, 25], style: black });

/** 增量保存：原来的字节原样在前面。 */
async function save(page, name, path, original) {
  const { docId } = await docNamed(page, name);
  const saved = await engineRequest(page, 'doc.save', { docId, mode: 'incremental' });
  assert.equal(saved.mode, 'incremental', JSON.stringify(saved));
  const bytes = readFileSync(path);
  assert.ok(bytes.subarray(0, original.length).equals(original), `${name}：原来的字节变了`);
  return bytes;
}

/** 第一次打开：改、保存。返回重开时要比的画面。 */
async function editAndSave(page) {
  const blocks = [await picture(page, '老单证', 0, BLOCK), await picture(page, '老单证', 1, BLOCK)];
  const { pageIds } = await docNamed(page, '老单证');
  for (const [type, content, at] of [
    ['text', 'Note', [70, 198]],
    ['textstamp', 'COPY', [120, 198]],
  ]) {
    await edit(page, '老单证', 'comp.place', {
      pageId: pageIds[0],
      type,
      params: { content },
      at,
    });
    await same(page, blocks[0], await picture(page, '老单证', 0, BLOCK), `加了 ${type} 以后`);
  }
  const { docId } = await docNamed(page, '老单证');
  const listed = await engineRequest(page, 'obj.list', { docId, pageId: pageIds[0] });
  const title = listed.find((object) => object.kind === 'text' && !object.compId && !object.added);
  assert.ok(title, `标题那一行：${JSON.stringify(listed)}`);
  await edit(page, '老单证', 'edit.setText', { id: title.id, text: 'Titel' });
  await same(page, blocks[0], await picture(page, '老单证', 0, BLOCK), '改了标题以后');
  await save(page, '老单证', form, formBytes);

  // 坏页：画第 1 页时 PDFium 要看全部页，以前在这里中止
  const bad = await docNamed(page, '坏页');
  assert.equal(bad.pageIds.length, 2);
  for (const pageId of bad.pageIds) await edit(page, '坏页', 'edit.insertShape', square(pageId));
  await save(page, '坏页', broken, brokenBytes);
  const pages = [
    await picture(page, '坏页', 0, [0, 0, 100, 200]),
    await picture(page, '坏页', 1, [0, 0, 200, 100]),
  ];
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'page-guard-edited.png') });
  return { blocks, pages, added: await addToPartial(page), squeezed: await addToSqueezed(page) };
}

const FULL = [0, 0, 200, 200];

/** 缺类、悬着路径的三页各画一个方块，保存。返回画完的画面。 */
async function addToPartial(page) {
  const before = [0, 1, 2].map((index) => picture(page, '缺类', index, FULL));
  const plain = await Promise.all(before);
  const block = await picture(page, '缺类', 2, BLOCK);
  const { pageIds } = await docNamed(page, '缺类');
  for (const pageId of pageIds) await edit(page, '缺类', 'edit.insertShape', square(pageId));
  const after = [];
  for (const index of [0, 1, 2]) after.push(await picture(page, '缺类', index, FULL));
  // 20 pt 见方、144 dpi：只多出 40×40 个像素。悬着的矩形被一起填上、方块被它剪掉都对不上
  for (const index of [0, 1]) {
    const { count } = await differing(page, plain[index], after[index]);
    assert.ok(count > 1500 && count < 1700, `悬着路径第 ${index + 1} 页多出 ${count} 个像素`);
  }
  await same(page, block, await picture(page, '缺类', 2, BLOCK), '缺类的内容组');
  await save(page, '缺类', partial, partialBytes);
  return after;
}

const UNDECODED = '这一页的内容解不开，往上加东西会弄丢内容，只能查看';

/** Brotli 的两页：第 1 页画得出来、能添加；第 2 页截断了，拒绝。返回第 1 页画完的画面。 */
async function addToSqueezed(page) {
  const before = await picture(page, 'brotli', 0, FULL);
  const { ink } = await differing(page, before, before);
  assert.ok(ink > 1000, 'Brotli 页打开是空白的');
  const { docId, version, pageIds } = await docNamed(page, 'brotli');
  const refused = await engineTry(page, 'edit.insertShape', {
    docId,
    baseVersion: version,
    ...square(pageIds[1]),
  });
  assert.equal(refused.err?.code, 3004, JSON.stringify(refused));
  assert.equal(refused.err.message, UNDECODED);
  assert.equal(refused.err.data?.readOnly, true, JSON.stringify(refused.err));
  await edit(page, 'brotli', 'edit.insertShape', square(pageIds[0]));
  const after = await picture(page, 'brotli', 0, FULL);
  const { count } = await differing(page, before, after);
  assert.ok(count > 1500 && count < 1700, `Brotli 页多出 ${count} 个像素`);
  await save(page, 'brotli', squeezed, squeezedBytes);
  return after;
}

/** 第二次打开：画面一样。 */
async function reopen(page, first) {
  for (const [index, block] of first.blocks.entries()) {
    await same(page, block, await picture(page, '老单证', index, BLOCK), `重开第 ${index + 1} 页`);
  }
  for (const [index, rect] of [
    [0, [0, 0, 100, 200]],
    [1, [0, 0, 200, 100]],
  ]) {
    await same(
      page,
      first.pages[index],
      await picture(page, '坏页', index, rect),
      `坏页第 ${index + 1} 页`,
    );
  }
  for (const [index, after] of first.added.entries()) {
    await same(page, after, await picture(page, '缺类', index, FULL), `缺类第 ${index + 1} 页`);
  }
  await same(page, first.squeezed, await picture(page, 'brotli', 0, FULL), 'Brotli 页');
}

try {
  const first = await withApp(editAndSave);
  await withApp((page) => reopen(page, first));
  console.log(
    JSON.stringify({
      forms: 'unchanged',
      brokenPages: 2,
      partialPages: 3,
      brotliPages: 2,
      reopened: true,
    }),
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
