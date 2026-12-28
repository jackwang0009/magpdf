/**
 * 端到端：优化保存的界面（《交互设计》6.13）。存到哪里用 MAGPDF_OPTIMIZE_OUTPUT 指定，不弹系统对话框。
 *   三页，每页铺一张一样的大图（各存一份）、一行字（有字就不是扫描页，不会在后台识别），第 1 页上面再放一个红块 →
 *   点红块按 Delete（改一处，不存）→ 文件 > 优化保存… → 状态栏“已存为“优化结果.pdf”，X MB，原来 Y MB” → 存出去的
 *   比原来小得多，原文件一个字节没动，标题栏还带着没保存的星号 → 另开实例看存出去的：三页，第 1 页没有红块、图还在。
 *   另开两个实例分别打开一份已签名的、一份加了密的（两个口令都是空的，不用输）文档：文件菜单里“优化保存…”灰着，
 *   悬停写原因；已签名的页面上方提示保存后签名怎么显示。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/optimize-save-ui.mjs
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  cleanUp,
  clickMenu,
  connect,
  documentState,
  editSettled,
  engineDoc,
  launchApp,
  pageColors,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  waitFor,
  watchStatus,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 图的像素大小；页面的大小（pt），图铺满整页。 */
const IMAGE = { width: 1200, height: 800 };
const PAGE = { width: 288, height: 192 };

/** 左半边绿色杂点、右半边蓝色杂点，一点红色都没有（好认红块）。固定种子的伪随机数，每次都一样。 */
function noiseImage() {
  const data = Buffer.alloc(IMAGE.width * IMAGE.height * 3);
  let seed = 1;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 26;
  };
  for (let y = 0; y < IMAGE.height; y++) {
    for (let x = 0; x < IMAGE.width; x++) {
      const at = (y * IMAGE.width + x) * 3;
      const left = x < IMAGE.width / 2;
      data[at + 1] = (left ? 180 : 0) + random();
      data[at + 2] = (left ? 0 : 180) + random();
    }
  }
  return deflateSync(data, { level: 1 });
}

/** 一个流对象的内容：字典（不含长度）加数据。 */
const stream = (dict, data) =>
  Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`),
    data,
    Buffer.from('\nendstream'),
  ]);

/** 三页，每页各带一份一模一样的大图。 */
function samplePdf() {
  const image = noiseImage();
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const kids = [];
  for (let index = 0; index < 3; index++) {
    const content = [
      `q ${PAGE.width} 0 0 ${PAGE.height} 0 0 cm /Im0 Do Q`,
      '0 0 0 rg BT /F1 12 Tf 8 8 Td (OPTIMIZE SAVE) Tj ET',
      ...(index === 0 ? ['1 0 0 rg 72 48 144 96 re f'] : []),
    ].join('\n');
    // 这一页的三个对象：页面、内容流、图
    const at = objects.length + 1;
    kids.push(`${at} 0 R`);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] ` +
        `/Contents ${at + 1} 0 R /Resources << /Font << /F1 3 0 R >> ` +
        `/XObject << /Im0 ${at + 2} 0 R >> >> >>`,
      stream('', Buffer.from(content)),
      stream(
        `/Type /XObject /Subtype /Image /Width ${IMAGE.width} /Height ${IMAGE.height} ` +
          '/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode',
        image,
      ),
    );
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count 3 >>`;
  return pdfBytes(objects);
}

/** 按对象（从 1 号起，1 号是目录）拼一份经典交叉引用表的 PDF，`trailerExtra` 写进尾部字典。 */
function pdfBytes(objects, trailerExtra = '') {
  const parts = [Buffer.from('%PDF-1.7\n')];
  let length = parts[0].length;
  const offsets = objects.map((body, index) => {
    const at = length;
    const chunk = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      Buffer.from(body),
      Buffer.from('\nendobj\n'),
    ]);
    parts.push(chunk);
    length += chunk.length;
    return at;
  });
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) tail += `${String(at).padStart(10, '0')} 00000 n \n`;
  tail +=
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra} >>\n` +
    `startxref\n${length}\n%%EOF\n`;
  parts.push(Buffer.from(tail));
  return Buffer.concat(parts);
}

/** 一页空白、带一个签过名的签名域。签名值是假的，只为让引擎数到一个签名。 */
const signedPdf = () =>
  pdfBytes([
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /SigFlags 3 >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Annots [4 0 R] >>',
    '<< /FT /Sig /T (Signature1) /Type /Annot /Subtype /Widget /Rect [0 0 0 0] /P 3 0 R /V 5 0 R >>',
    '<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached ' +
      '/ByteRange [0 0 0 0] /Contents <00> >>',
  ]);

/**
 * 一页空白、加了密（标准安全处理器 40 位 RC4，两个口令都是空的，打开时不用输）。`/O`、`/U` 是按空口令和下面这个
 * `/ID` 算好的，和引擎的单元测试（`save.rs`）用的一样。
 */
const encryptedPdf = () =>
  pdfBytes(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
      '<< /Filter /Standard /V 1 /R 2 /P -4 ' +
        '/O <2055C756C72E1AD702608E8196ACAD447AD32D17CFF583235F6DD15FED7DAB67> ' +
        '/U <B6271BB74F4FD4BF931172DCDE8682912EDC27B84AD0DC7CB83DC19FB91734D5> >>',
    ],
    '/Encrypt 4 0 R /ID [<000102030405060708090A0B0C0D0E0F> <000102030405060708090A0B0C0D0E0F>]',
  );

/** 和界面上一样的大小说法（`shell/formatSize.ts`，这里的文件都在 1 KB 以上、1 GB 以下）。 */
const sizeText = (bytes) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const spare = [];
const pdf = join(scratch, '三图.pdf');
const original = samplePdf();
writeFileSync(pdf, original);
const output = join(scratch, '优化结果.pdf');
const summary = {};

/** 起一个实例打开 `file`，等画好了做 `run`，做完关掉。 */
async function withApp(file, env, run) {
  const dir = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  spare.push(dir);
  const { app, port } = await launchApp(appBin, [file], { scratch: dir, env });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    return await run(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

/** 第 1 页的对象（从底到顶）。 */
const pageObjects = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[0].objects.map(
      ({ id, type }) => ({ id, type }),
    );
  });

await withApp(pdf, { MAGPDF_OPTIMIZE_OUTPUT: output }, async (page) => {
  const status = await watchStatus(page);
  const objects = await waitFor(
    '第 1 页的三个对象列出来',
    async () => {
      const found = await pageObjects(page);
      return found.length === 3 ? found : null;
    },
    10_000,
  );
  const red = objects.find((object) => object.type === 'path');
  assert.ok(red, `认不出红块：${JSON.stringify(objects)}`);
  assert.ok((await pageColors(page)).red > 0.1, '改之前第 1 页有红块');

  // 改一处：点红块（页面中间）删掉，不存
  const { version } = await documentState(page);
  const at = await pageToScreen(page, PAGE.width / 2, PAGE.height / 2);
  await page.mouse.click(at.x, at.y);
  await waitFor(
    '红块选中了',
    async () => (await documentState(page)).selection.join() === red.id,
    5_000,
  );
  await page.keyboard.press('Delete');
  await editSettled(page, version + 1, '删掉红块');
  assert.match(await page.title(), /\*/, '删完是没保存的');

  await clickMenu(page, '文件', '优化保存…');
  const done = await waitFor(
    '状态栏说存好了',
    async () => (await status()).find((message) => message.text.startsWith('已存为')),
    60_000,
    100,
  );
  const [before, after] = [statSync(pdf).size, statSync(output).size];
  assert.equal(before, original.length);
  assert.ok(after < before / 2, `三张一样的图只该留一张：原来 ${before}，存出去 ${after}`);
  assert.equal(done.text, `已存为“优化结果.pdf”，${sizeText(after)}，原来 ${sizeText(before)}`);
  await page.screenshot({ path: join(shots, 'optimize-save-ui.png') });
  assert.equal(await page.locator('.mg-status-action').count(), 0, '提示后面没有按钮');
  await waitFor(
    '进度收起来',
    async () => (await page.locator('.mg-status-batch').count()) === 0,
    5_000,
  );
  // 开着的还是原来那份：名字不变、还是没保存、磁盘上的原文件没动
  assert.equal((await documentState(page)).name, '三图.pdf');
  assert.match(await page.title(), /三图\.pdf\*/);
  assert.ok(readFileSync(pdf).equals(original), '原文件不该动');
  summary.sizes = { before, after };
  summary.message = done.text;
});

// 另开实例看存出去的：删掉的红块确实没了，图还在
await withApp(output, {}, async (page) => {
  assert.equal((await engineDoc(page)).pageIds.length, 3);
  const colors = await pageColors(page);
  assert.ok(
    colors.red < 0.001 && colors.green > 0.2 && colors.blue > 0.2,
    `应该没有红色、有绿有蓝：${JSON.stringify(colors)}`,
  );
  summary.colors = colors;
});

// 已签名的、加了密的做不了：一打开，文件菜单里这一项就灰着，悬停写原因。已签名的页面上方还有一条提示
for (const [name, bytes, reason, banners] of [
  [
    '签过名.pdf',
    signedPdf(),
    '已签名的文档不能优化：完整重写会让签名失效',
    ['本文档已签名。保存后，签名会显示为"签名后已修改"。'],
  ],
  ['加了密.pdf', encryptedPdf(), '加密的文档不能优化保存', []],
]) {
  const file = join(scratch, name);
  writeFileSync(file, bytes);
  await withApp(file, {}, async (page) => {
    await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
    const item = page.locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: '优化保存…' }),
    });
    assert.equal(await item.isDisabled(), true, `${name} 的菜单项该灰着`);
    // 停上去两行：做什么用、为什么做不了
    assert.equal(
      await item.getAttribute('title'),
      `另存一份更小的文件，原文件不动，适合发邮件\n${reason}`,
    );
    assert.deepEqual(await page.locator('.mg-doc-banner').allTextContents(), banners, name);
    await page.keyboard.press('Escape');
    if (banners.length > 0) await page.screenshot({ path: join(shots, 'signed-banner.png') });
  });
}

console.log(JSON.stringify(summary));
for (const dir of [scratch, ...spare]) await cleanUp(dir);
