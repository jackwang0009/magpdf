/**
 * 查找文档里的字（《交互设计》6.17）：Ctrl+F 出查找条、焦点在查找框；输入以后出计数，页面上命中的地方标黄、当前这一处
 * 描边（截图取色，转了 90° 的页也对得上）；Enter 翻到第 3 页那一处、Shift+Enter 回来；焦点回到画布以后 F3 照样翻；
 * 拉开写的“收 货 人”、行尾断开的词、内容组里的字都找得到，找不到时写“没有找到”；用界面删掉一处命中的字计数跟着变、
 * 撤销回来；Esc 以后标记没了，再按 Ctrl+F 还是原来的词；不许复制的加密文档也能找，两份文档各记各的。最后看 PDF/A
 * 的那句提示：按 PDF/A-2b 做的文档改过以后第一次存时状态栏说一声，再存不说。
 * 要找页面文字，程序里要有 `text.page`、`text.rects`、`DocInfo.pdfa`。
 *
 *   node apps/desktop/e2e/find.mjs
 *
 * 测试窗口不抢焦点、不动真实的鼠标键盘，不碰系统剪贴板、不弹系统对话框。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  connect,
  fakeClipboard,
  interceptCommands,
  isRunning,
  launchApp,
  pageToScreen,
  repo,
  tilesSettled,
  waitFor,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** A4，第 2 页横着放、转 90° 显示成竖的。 */
const A4 = '[0 0 595 842]';
const TURNED = '[0 0 842 595]';

/** `收 货 人`（UniGB-UCS2-H 的编码，中间是空格）。 */
const SPACED = '<653600208D2700204EBA>';

/** 三页的清单。 */
function sample() {
  const fonts = '/Font << /F1 9 0 R /F2 10 0 R >>';
  const resources = `/Resources << ${fonts} /XObject << /Fm 12 0 R >> >>`;
  const text = (x, y, show) => `BT /F1 14 Tf 0 g ${x} ${y} Td (${show}) Tj ET`;
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox ${A4} /Contents 4 0 R ${resources} >>`,
    streamObject(
      '',
      [
        text(60, 760, 'ACME TRADING CO LTD'),
        // 行尾断开的词
        'BT /F1 14 Tf 0 g 60 640 Td (PARTIAL SHIP-) Tj 0 -18 Td (MENT ALLOWED) Tj ET',
        'q 1 0 0 1 60 500 cm /Fm Do Q',
      ].join('\n'),
    ),
    `<< /Type /Page /Parent 2 0 R /MediaBox ${TURNED} /Rotate 90 /Contents 6 0 R ${resources} >>`,
    streamObject('', text(100, 300, 'ROTATED NOTE')),
    `<< /Type /Page /Parent 2 0 R /MediaBox ${A4} /Contents 8 0 R ${resources} >>`,
    // 拉开写的中文放在不改它的第 3 页
    streamObject('', `${text(60, 760, 'PAY TO ACME')}\nBT /F2 14 Tf 0 g 60 700 Td ${SPACED} Tj ET`),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H ' +
      '/DescendantFonts [11 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /DW 1000 /W [1 95 500] ' +
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> ' +
      '/FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 4 ' +
      '/FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 ' +
      '/StemV 80 >> >>',
    streamObject(
      '/Type /XObject /Subtype /Form /BBox [0 0 200 30] /Resources << /Font << /F1 9 0 R >> >>',
      'BT /F1 14 Tf 0 g 4 10 Td (INSIDE GROUP) Tj ET',
    ),
  ]);
}

/** 声明自己按 PDF/A-2b 做的文档（元数据里写了 pdfaid）：一行字。 */
function archived() {
  const xmp =
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" ' +
    'pdfaid:part="2" pdfaid:conformance="B"/></rdf:RDF></x:xmpmeta>';
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R /Metadata 5 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox ${A4} /Contents 4 0 R ` +
      '/Resources << /Font << /F1 6 0 R >> >> >>',
    streamObject('', 'BT /F1 14 Tf 0 g 60 760 Td (ARCHIVED COPY) Tj ET'),
    streamObject('/Type /Metadata /Subtype /XML', xmp),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]);
}

/** 不许复制的加密文档（打开不用密码）：一行字。 */
function restricted() {
  return buildPdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      `<< /Type /Page /Parent 2 0 R /MediaBox ${A4} /Contents 4 0 R ` +
        '/Resources << /Font << /F1 5 0 R >> >> >>',
      streamObject('', 'BT /F1 14 Tf 0 g 60 760 Td (LOCKED LIST) Tj ET'),
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ],
    // `/P` 第 5 位是复制
    { handler: 'aes-256', permissions: -4 & ~0x10 },
  );
}

/** 要取色的几块（页面坐标，pt，左上角为原点）。 */
const SPOTS = {
  /** 第 1 页开头的 ACME */
  first: { page: 0, x: 63, y: 74, width: 30, height: 7 },
  /** 第 3 页的 ACME */
  third: { page: 2, x: 119, y: 74, width: 30, height: 7 },
  /** 第 2 页竖着的 ROTATED（转 90°：页面上的 (x, y) 就是纸上的 (y, x)） */
  turned: { page: 1, x: 301, y: 104, width: 7, height: 56 },
  /** 第 1 页内容组里的 INSIDE */
  group: { page: 0, x: 66, y: 324, width: 36, height: 7 },
  /** 第 1 页行尾断开的 SHIP- 和下一行的 MENT */
  head: { page: 0, x: 124, y: 194, width: 24, height: 7 },
  tail: { page: 0, x: 62, y: 212, width: 30, height: 7 },
  /** 第 3 页拉开写的“收” */
  spaced: { page: 2, x: 62, y: 133, width: 10, height: 7 },
};

/**
 * 页面上一块（`grow` 是向外扩几 pt）里：`soft` 是偏黄像素的比例（标黄的底色是 #f2c94c 三成不透明），`strong` 是
 * 描边那样的正黄像素个数。那一块不在画面里时都是 0。
 */
async function yellow(page, spot, grow = 0) {
  await canvasIdle(page);
  const corner = await pageToScreen(page, spot.x - grow, spot.y - grow, spot.page);
  const clip = {
    x: corner.x,
    y: corner.y,
    width: (spot.width + 2 * grow) * corner.scale,
    height: (spot.height + 2 * grow) * corner.scale,
  };
  const view =
    page.viewportSize() ??
    (await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    })));
  if (
    clip.x < 0 ||
    clip.y < 0 ||
    clip.x + clip.width > view.width ||
    clip.y + clip.height > view.height
  ) {
    return { soft: 0, strong: 0 };
  }
  const png = await page.screenshot({ clip, scale: 'css' });
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let soft = 0;
    let strong = 0;
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      if (r - b > 30 && g - b > 20) soft++;
      if (r - b > 120 && g - b > 90) strong++;
    }
    return { soft: soft / (data.length / 4), strong };
  }, png.toString('base64'));
}

/** 等那一块标黄（超过一半偏黄）。 */
const marked = (page, what, spot) =>
  waitFor(`${what}标黄`, async () => (await yellow(page, spot)).soft > 0.5, 10_000, 100);

const work = mkdtempSync(join(tmpdir(), 'magpdf-find-e2e-'));
const list = join(work, '清单.pdf');
const locked = join(work, '受限.pdf');
const archive = join(work, '存档.pdf');
writeFileSync(list, sample());
writeFileSync(locked, restricted());
writeFileSync(archive, archived());

const { app, port, scratch } = await launchApp(appBin, [archive, locked, list]);
let browser;
try {
  const connection = await connect(port);
  browser = connection.browser;
  const { page } = connection;
  await tilesSettled(page, 1);
  await fakeClipboard(page);
  await interceptCommands(page);
  // 哪一份在前面不管：切到清单
  const tab = (name) => page.locator('.dv-tab', { hasText: name }).first().click();
  const active = () =>
    page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      const doc = state.documents[state.activeDocumentId];
      return {
        name: doc.snapshot.name,
        version: doc.snapshot.version,
        selection: doc.selection,
        query: doc.find?.query ?? null,
        copy: doc.permissions?.copy ?? true,
      };
    });
  await tab('清单');
  await waitFor('清单在前面', async () => (await active()).name === '清单.pdf', 5_000);
  await canvasIdle(page);

  const input = page.locator('.mg-find-input:visible');
  // 计数那一格没字时是空的元素（不算“看得见”），按看得见的查找条找
  const counter = page.locator('.mg-find-bar:visible .mg-find-count');
  const counted = (text) =>
    waitFor(`计数是“${text}”`, async () => (await counter.textContent()) === text, 10_000, 50);
  const focused = () => input.evaluate((element) => element === document.activeElement);
  /** 留一张整个窗口的截图（`tests/out/e2e/find-*.png`），看查找条和标记的样子 */
  const shot = async (name) => {
    await canvasIdle(page);
    await page.screenshot({ path: join(shots, `find-${name}.png`) });
  };
  const search = async (query) => {
    await input.fill('');
    await counted('');
    await input.fill(query);
  };

  assert.ok((await yellow(page, SPOTS.first)).soft < 0.05, '还没查找时没有标记');
  await page.keyboard.press('Control+f');
  await waitFor(
    '查找条出来、焦点在查找框',
    async () => (await input.count()) === 1 && (await focused()),
    5_000,
  );
  await page.keyboard.type('acme');
  await counted('1/2');
  await marked(page, '第 1 页那一处', SPOTS.first);
  assert.ok((await yellow(page, SPOTS.first, 5)).strong > 0, '当前这一处另外描边');
  await shot('first');

  await page.keyboard.press('Enter');
  await counted('2/2');
  await marked(page, '翻到第 3 页那一处', SPOTS.third);
  assert.ok((await yellow(page, SPOTS.third, 5)).strong > 0, '描边跟着当前这一处');
  await shot('third');
  await page.keyboard.press('Shift+Enter');
  await counted('1/2');
  await marked(page, '回到第 1 页', SPOTS.first);
  console.log('Ctrl+F、计数、标黄、Enter 和 Shift+Enter：通过');

  // 焦点回画布（点标尺交汇处，那里没有对象），F3 照样翻
  const ruler = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(ruler.x, ruler.y);
  assert.equal(await focused(), false, '点了画布，焦点离开查找框');
  await page.keyboard.press('F3');
  await counted('2/2');
  await page.keyboard.press('Shift+F3');
  await counted('1/2');
  console.log('F3、Shift+F3：通过');

  for (const [query, spots, name] of [
    ['收货人', [SPOTS.spaced], 'spaced'],
    ['shipment', [SPOTS.head, SPOTS.tail], 'hyphen'],
    ['ship-ment', [SPOTS.head, SPOTS.tail], null],
    ['inside group', [SPOTS.group], 'group'],
    ['rotated', [SPOTS.turned], 'turned'],
  ]) {
    await search(query);
    await counted('1/1');
    for (const spot of spots) await marked(page, `“${query}”`, spot);
    if (name) await shot(name);
  }
  await search('zebra');
  await counted('没有找到');
  await shot('none');
  console.log('拉开写的字、行尾断词、内容组里的字、转过的页、找不到：通过');

  // 删掉第 1 页那一处所在的一行字：计数跟着变；撤销回来
  await page.evaluate(() => window.__magpdf.controller().scrollToPage(0));
  await canvasIdle(page);
  await search('acme');
  await counted('1/2');
  const line = await pageToScreen(page, 80, 77, 0);
  await page.mouse.click(line.x, line.y);
  await waitFor('选中那一行字', async () => (await active()).selection.length === 1, 5_000);
  await page.keyboard.press('Delete');
  await counted('1/1');
  await page.keyboard.press('Control+z');
  await counted('2/2');
  console.log('删掉、撤销以后跟着变：通过');

  // Esc 收起，标记没了；再按 Ctrl+F 原来的词全选
  await input.focus();
  await page.keyboard.press('Escape');
  await waitFor('查找条收起', async () => (await input.count()) === 0, 5_000);
  await page.evaluate(() => window.__magpdf.controller().scrollToPage(0));
  await waitFor(
    '标记去掉了',
    async () => (await yellow(page, SPOTS.first)).soft < 0.05,
    5_000,
    100,
  );
  await page.keyboard.press('Control+f');
  await waitFor(
    '查找框拿到焦点',
    async () => (await input.count()) === 1 && (await focused()),
    5_000,
  );
  assert.deepEqual(
    await input.evaluate((element) => [
      element.value,
      element.selectionStart,
      element.selectionEnd,
    ]),
    ['acme', 0, 4],
  );
  console.log('Esc、再按 Ctrl+F：通过');

  // 不许复制的文档也能找；两份文档各记各的
  await tab('受限');
  await waitFor('受限文档在前面', async () => (await active()).name === '受限.pdf', 5_000);
  await canvasIdle(page);
  assert.equal((await active()).copy, false, '这一份不许复制');
  assert.equal(await input.count(), 0, '别的文档的查找条不跟过来');
  await page.keyboard.press('Control+f');
  await waitFor(
    '查找框拿到焦点',
    async () => (await input.count()) === 1 && (await focused()),
    5_000,
  );
  assert.equal(await input.inputValue(), '');
  await page.keyboard.type('locked');
  await counted('1/1');
  await marked(page, '受限文档里那一处', { page: 0, x: 63, y: 74, width: 40, height: 7 });
  await shot('restricted');
  await tab('清单');
  await waitFor('切回清单', async () => (await active()).name === '清单.pdf', 5_000);
  assert.equal(await input.inputValue(), 'acme');
  console.log('不许复制的文档、每份文档各记各的：通过');

  // PDF/A：改过以后第一次存说一声，再存不说
  await tab('存档');
  await waitFor('存档文档在前面', async () => (await active()).name === '存档.pdf', 5_000);
  await canvasIdle(page);
  const item = await pageToScreen(page, 80, 77, 0);
  await page.mouse.click(item.x, item.y);
  await waitFor('选中那一行字', async () => (await active()).selection.length === 1, 5_000);
  const status = () =>
    page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? '');
  const nudgeAndSave = async (expected) => {
    const { version } = await active();
    await page.keyboard.press('ArrowDown');
    await waitFor('挪了一下', async () => (await active()).version > version, 10_000);
    await page.keyboard.press('Control+s');
    await waitFor(`状态栏说“${expected}”`, async () => (await status()) === expected, 30_000);
  };
  const saved = '已保存“存档.pdf”';
  await nudgeAndSave(`${saved}。这份文档是按 PDF/A-2b 存档标准做的，改过以后可能不再符合这个标准`);
  await nudgeAndSave(saved);
  console.log('PDF/A 的存盘提示只说一次：通过');

  console.log('查找：通过');
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true });
}
