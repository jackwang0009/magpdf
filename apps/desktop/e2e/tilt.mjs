/**
 * 扫描页放倒、放歪（《交互设计》5.6、方案 6.2 第 1 步）。一份两页的扫描件：第 1 页横版的图放倒在竖版页上，第 2 页
 * 整页顺时针歪 2°。
 * 直接调命令：`ocr.page` 给出 `turn`、`skew`；`page.rotate`、`page.deskew` 以后再识别都没有了；写得进文字层；撤销三步
 * 逐字节回到原样，再识别又是原来的结果。
 * 真界面：打开后自动识别，顶部提示条说第 1 页放倒了；「全部转正」后提示条没了；第 2 页走「页面 → 纠偏」，状态栏说已
 * 纠偏；Ctrl+Z 撤销，又认出歪了。
 * 要先有本机的 OCR 模型（`models/fetch-models.ps1`）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  clickMenu,
  connect,
  engineRequest,
  invokeTry,
  isRunning,
  launchApp,
  repo,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-tilt-e2e-'));

/** 扫描图的大小（像素）和页面的大小（pt），按 200 dpi 对上。 */
const PIXELS = { width: 1167, height: 828 };
const PAGE = { width: 420, height: 298 };
const SKEW = 2;

/** 画一张白底黑字的提单，存成 JPEG。 */
function drawScan(path) {
  const lines = [
    'SHIPPER: BRIGHT TRADING CO LTD',
    'CONSIGNEE: NORTHWIND IMPORTS GMBH',
    'PORT OF LOADING: YANTIAN CHINA',
    'PORT OF DISCHARGE: HAMBURG',
    'GROSS WEIGHT: 12450 KGS 58.6 CBM',
    'FREIGHT PREPAID ON BOARD 2026-12-20',
  ];
  const script = [
    'Add-Type -AssemblyName System.Drawing',
    `$bitmap = New-Object System.Drawing.Bitmap ${PIXELS.width}, ${PIXELS.height}`,
    '$graphics = [System.Drawing.Graphics]::FromImage($bitmap)',
    '$graphics.Clear([System.Drawing.Color]::White)',
    '$graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias',
    "$font = New-Object System.Drawing.Font 'Arial', 36, ([System.Drawing.GraphicsUnit]::Pixel)",
    '$y = 90',
    `foreach ($line in @(${lines.map((line) => `'${line}'`).join(', ')})) {`,
    '  $graphics.DrawString($line, $font, [System.Drawing.Brushes]::Black, 80, $y)',
    '  $y += 115',
    '}',
    `$bitmap.Save('${path.replaceAll("'", "''")}', [System.Drawing.Imaging.ImageFormat]::Jpeg)`,
    '$graphics.Dispose()',
    '$bitmap.Dispose()',
  ].join('\n');
  execFileSync('powershell', [
    '-NoProfile',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ]);
}

/** 每页一张整页的图：`pages` 是各页的大小（pt）和放图的矩阵。 */
function scanPdf(jpeg, pages) {
  const chunks = [];
  const offsets = [];
  let length = 0;
  const push = (data) => {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id, dictionary, stream) => {
    offsets[id] = length;
    if (!stream) {
      push(`${id} 0 obj\n${dictionary}\nendobj\n`);
      return;
    }
    push(`${id} 0 obj\n${dictionary}\nstream\n`);
    push(stream);
    push('\nendstream\nendobj\n');
  };
  const pageIds = pages.map((_, index) => 4 + index * 2);
  push('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(
    2,
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  );
  object(
    3,
    `<< /Type /XObject /Subtype /Image /Width ${PIXELS.width} /Height ${PIXELS.height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`,
    jpeg,
  );
  pages.forEach(({ width, height, matrix }, index) => {
    const id = pageIds[index];
    const content = Buffer.from(
      `q ${matrix.map((value) => value.toFixed(4)).join(' ')} cm /Im0 Do Q`,
      'latin1',
    );
    object(
      id,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
        `/Resources << /XObject << /Im0 3 0 R >> >> /Contents ${id + 1} 0 R >>`,
    );
    object(id + 1, `<< /Length ${content.length} >>`, content);
  });
  const xref = length;
  const size = offsets.length;
  push(`xref\n0 ${size}\n0000000000 65535 f \n`);
  for (let id = 1; id < size; id++) push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

/** 第 1 页：图逆时针转 90° 放在竖版页上（要顺时针转 90° 才正）。第 2 页：整页顺时针歪 `SKEW`°。 */
function tiltedPages() {
  const { width, height } = PAGE;
  const sideways = { width: height, height: width, matrix: [0, width, -height, 0, height, 0] };
  const radians = (SKEW * Math.PI) / 180;
  const [sin, cos] = [Math.sin(radians), Math.cos(radians)];
  // 顺时针转（PDF 用户空间 y 向上），绕页面中心
  const [a, b, c, d] = [width * cos, -width * sin, height * sin, height * cos];
  const skewed = {
    width,
    height,
    matrix: [a, b, c, d, width / 2 - (a + c) / 2, height / 2 - (b + d) / 2],
  };
  return [sideways, skewed];
}

const scan = join(work, '扫描件.pdf');
const commands = join(work, '命令.pdf');
const picture = join(work, 'scan.jpg');
drawScan(picture);
writeFileSync(scan, scanPdf(readFileSync(picture), tiltedPages()));
copyFileSync(scan, commands);

/** 认出来的结果和这份样本对得上：第 1 页放倒（要转 90°），第 2 页歪 `SKEW`°。 */
function checkTilted(first, second) {
  assert.equal(
    first.turn,
    90,
    `第 1 页：${JSON.stringify({ turn: first.turn, skew: first.skew })}`,
  );
  assert.equal(second.turn, undefined);
  assert.ok(Math.abs(second.skew - SKEW) <= 0.3, `第 2 页歪 ${second.skew}°，应为 ${SKEW}°`);
}

/** 直接调命令走一遍（在不是活动文档的那一份上）。 */
async function byCommands(page) {
  const opened = await invokeTry(page, 'open_documents');
  const { docId } = opened.ok.find((doc) => doc.title === '命令.pdf');
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId });
  const pageIds = snapshot.pages.map((entry) => entry.pageId);
  const read = (index) =>
    engineRequest(page, 'ocr.page', { docId, pageId: pageIds[index], language: 'mixed' });
  const shown = () =>
    Promise.all(
      pageIds.map(async (pageId) => {
        const params = { docId, pageId, width: 800, height: 800 };
        return (await engineRequest(page, 'render.thumbnail', params)).png;
      }),
    );

  const [first, second] = [await read(0), await read(1)];
  checkTilted(first, second);
  const before = await shown();

  let { version } = snapshot;
  const change = async (method, params) => {
    ({ version } = await engineRequest(page, method, { docId, baseVersion: version, ...params }));
  };
  await change('page.rotate', { pageIds: [pageIds[0]], angle: first.turn });
  await change('page.deskew', { pages: [{ pageId: pageIds[1], angle: -second.skew }] });
  const [turned, straightened] = [await read(0), await read(1)];
  for (const [index, result] of [turned, straightened].entries()) {
    assert.deepEqual(
      [result.turn, result.skew],
      [undefined, undefined],
      `第 ${index + 1} 页做完以后还是不正`,
    );
  }
  assert.ok(turned.lines.some((line) => /NORTHWIND/.test(line.text)));

  await change('ocr.applyLayers', {
    pages: [turned, straightened].map((result, index) => ({
      pageId: pageIds[index],
      language: 'mixed',
      lines: result.lines.map(({ text, quad }) => ({ text, quad })),
    })),
  });
  for (const pageId of pageIds) {
    const objects = await engineRequest(page, 'obj.list', { docId, pageId });
    assert.ok(
      objects.some((object) => object.ocrText),
      '写进了文字层',
    );
  }

  for (let step = 0; step < 3; step++) await engineRequest(page, 'history.undo', { docId });
  assert.deepEqual(await shown(), before, '撤销三步，画面和原来逐字节一样');
  checkTilted(await read(0), await read(1));
  console.log(
    `命令：turn ${first.turn}，skew ${second.skew}° → page.rotate、page.deskew 后都没有了，撤销回到原样`,
  );
}

/** 活动文档两页的样子：页面大小和识别状态。 */
function activePages(page) {
  return page.evaluate(() => {
    const state = window.__magpdf?.store.getState();
    const doc = state?.documents[state.activeDocumentId];
    if (!doc) return null;
    return doc.snapshot.pages.map((entry, index) => ({
      width: entry.width,
      height: entry.height,
      ocr: doc.ocr?.[index] ?? null,
    }));
  });
}

/** 这一页识别完了、结果对得上现在的画面。 */
function fresh(entry) {
  return entry?.ocr?.status === 'done' && !entry.ocr.stale;
}

/** 在真界面上走一遍。 */
async function byHand(page) {
  const started = Date.now();
  const recognized = await waitFor(
    '两页都自动识别完',
    async () => {
      const pages = await activePages(page);
      return pages?.every(fresh) ? pages : null;
    },
    60_000,
    100,
  );
  checkTilted(recognized[0].ocr, recognized[1].ocr);
  console.log(`打开到两页自动识别完：${Date.now() - started} ms`);

  const banner = page.locator('.mg-tilt-banner');
  await banner.waitFor();
  assert.equal(await banner.locator('.mg-tilt-banner-text').textContent(), '第 1 页看起来放倒了。');
  await canvasIdle(page);
  await page.screenshot({ path: join(shots, 'tilt-1-banner.png') });

  await banner.getByRole('button', { name: '全部转正', exact: true }).click();
  await waitFor(
    '第 1 页转正、重新识别完',
    async () => {
      const [first] = (await activePages(page)) ?? [];
      return first && first.width > first.height && fresh(first) && first.ocr.turn === undefined;
    },
    60_000,
    100,
  );
  assert.equal(await banner.count(), 0, '提示条没了');
  await canvasIdle(page);
  await page.screenshot({ path: join(shots, 'tilt-2-turned.png') });

  await page.evaluate(() => window.__magpdf.controller().scrollToPage(1));
  await waitFor(
    '翻到第 2 页',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return state.documents[state.activeDocumentId].currentPage === 1;
      }),
    5_000,
  );
  await clickMenu(page, '页面', '纠偏');
  const message = await waitFor(
    '状态栏说纠偏完了',
    () =>
      page.evaluate(() => {
        const text = window.__magpdf.store.getState().statusMessage?.text ?? '';
        return /纠偏/.test(text) && !/正在/.test(text) ? text : null;
      }),
    30_000,
  );
  assert.equal(message, '已纠偏第 2 页');
  await waitFor(
    '第 2 页重新识别完，不歪了',
    async () => {
      const second = (await activePages(page))?.[1];
      return fresh(second) && second.ocr.skew === undefined && second.ocr.turn === undefined;
    },
    60_000,
    100,
  );
  await canvasIdle(page);
  await page.screenshot({ path: join(shots, 'tilt-3-deskewed.png') });

  // 焦点离开菜单（点标尺交汇处，那里没有对象），撤销
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  await page.keyboard.press('Control+z');
  await waitFor(
    '撤销纠偏，重新识别又认出歪了',
    async () => {
      const second = (await activePages(page))?.[1];
      return fresh(second) && Math.abs((second.ocr.skew ?? 0) - SKEW) <= 0.3;
    },
    60_000,
    100,
  );
  await canvasIdle(page);
  await page.screenshot({ path: join(shots, 'tilt-4-undone.png') });
  // 再撤销一次，转正也撤掉：提示条又出来
  await page.keyboard.press('Control+z');
  await waitFor(
    '撤销转正，第 1 页又认出放倒了',
    async () => {
      const [first] = (await activePages(page)) ?? [];
      return first && first.width < first.height && fresh(first) && first.ocr.turn === 90;
    },
    60_000,
    100,
  );
  await banner.waitFor();
  console.log('界面：提示条 → 全部转正 → 页面菜单纠偏 → 撤销两步，通过');
}

const started = Date.now();
// 最后一份是活动文档
const { app, port, scratch } = await launchApp(appBin, [commands, scan]);
let browser;
try {
  const connection = await connect(port);
  browser = connection.browser;
  const { page } = connection;
  await waitFor(
    '两份都打开了',
    async () => (await invokeTry(page, 'open_documents')).ok?.length === 2,
    30_000,
  );
  await byHand(page);
  await byCommands(page);
  console.log(`放倒、放歪的扫描页：通过（${Date.now() - started} ms）`);
} finally {
  await browser?.close().catch(() => undefined);
  // 两份都改过（撤销到头也算改过），关窗口会问要不要保存：直接结束进程
  if (isRunning(app.pid)) app.kill();
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true });
}
