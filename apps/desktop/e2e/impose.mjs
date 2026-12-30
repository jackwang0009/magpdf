/**
 * 拼版（方案 11.7，《交互设计》6.18）：自己生成一份 6 页的 100×60 mm 标签，每页四个角四种颜色的方块、中间大页码和一块
 * 按页码变色的记号；第 1 页有一条批注，第 5 页带 /Rotate 90。走一遍：
 *   1. 页面 > 拼版… → A4 2×4、缩放到格子、按顺序排 → 1 页的新文档：第 1–6 格各是一页（角上的颜色看方向，记号看
 *      页序），第 7、8 格空着；批注画在第 1 格里；示意图里第 5 页的页码横着写、第 1 页有缩略图。
 *   2. 先竖后横、从第 3 格开始 → 位置跟着变。
 *   3. 每页铺满一张纸 → 6 页，每页 8 格都是同一页。
 *   4. 3×8 实际大小 → 对话框说放不下，“拼版”灰着，停上去是同一句话。
 *   5. 画出格子的边框 → 有内容的格子边上有灰线，没内容的格子没有。
 *   6. 存为预设、关掉再开：预设和上次的设置还在；删掉预设。
 *   7. 拼 6000 张时点状态栏的停止 → 不出新文档，状态栏说取消了。
 *   8. 不带批注和表单域里填的内容 → 批注不画。
 *   最后：原文档还是 6 页、没有改动。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/impose.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘，不碰剪贴板。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  connect,
  engineRequest,
  invokeTry,
  launchApp,
  repo,
  runMenu,
  sleep,
  tilesSettled,
  waitFor,
  watchStatus,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const MM = 72 / 25.4;
const A4 = { width: 210, height: 297 };
const LABEL = { width: 100, height: 60 };
/** 四个角上 12×12 mm 的方块：左上角（mm，标签左上角为原点）和颜色。 */
const CORNERS = [
  { name: '左上', x: 4, y: 4, color: [255, 0, 0] },
  { name: '右上', x: 84, y: 4, color: [0, 153, 0] },
  { name: '左下', x: 4, y: 44, color: [0, 0, 255] },
  { name: '右下', x: 84, y: 44, color: [0, 0, 0] },
];
/** 第 n 页中间记号的颜色：红色分量 35n。 */
const marker = (n) => [n * 35, 128, 128];
/** 第 1 页上的批注：一块品红（mm，标签左上角为原点）。 */
const NOTE = { x: 22, y: 4, width: 12, height: 12 };
const WHITE = [255, 255, 255];
const PINK = [255, 0, 255];

/** 一页的内容：四角方块、大页码、按页码变色的记号。 */
function content(n) {
  const rect = (x, y, width, height, [r, g, b]) =>
    `${[r, g, b].map((c) => (c / 255).toFixed(4)).join(' ')} rg ` +
    `${[x, LABEL.height - y - height, width, height].map((mm) => (mm * MM).toFixed(3)).join(' ')} re f`;
  return [
    ...CORNERS.map(({ x, y, color }) => rect(x, y, 12, 12, color)),
    rect(38, 42, 24, 10, marker(n)),
    `BT /F1 60 Tf 0 g ${(44 * MM).toFixed(3)} ${((LABEL.height - 34) * MM).toFixed(3)} Td (${n}) Tj ET`,
  ].join('\n');
}

/** 6 页的标签：第 1 页带批注（FreeText，外观是一块品红），第 5 页 /Rotate 90。 */
function labels() {
  const box = `[0 0 ${(LABEL.width * MM).toFixed(3)} ${(LABEL.height * MM).toFixed(3)}]`;
  const pages = [1, 2, 3, 4, 5, 6];
  const pageObject = (n) => 4 + 2 * (n - 1);
  const annot = 4 + 2 * pages.length;
  const noteBox = [
    NOTE.x,
    LABEL.height - NOTE.y - NOTE.height,
    NOTE.x + NOTE.width,
    LABEL.height - NOTE.y,
  ].map((mm) => (mm * MM).toFixed(3));
  const side = [NOTE.width, NOTE.height].map((mm) => (mm * MM).toFixed(3));
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((n) => `${pageObject(n)} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  for (const n of pages) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Contents ${pageObject(n) + 1} 0 R ` +
        `/Resources << /Font << /F1 3 0 R >> >>${n === 1 ? ` /Annots [${annot} 0 R]` : ''}` +
        `${n === 5 ? ' /Rotate 90' : ''} >>`,
      streamObject('', content(n)),
    );
  }
  objects.push(
    `<< /Type /Annot /Subtype /FreeText /Rect [${noteBox.join(' ')}] /F 4 /Contents (note) ` +
      `/DA (/Helv 10 Tf 0 g) /AP << /N ${annot + 1} 0 R >> >>`,
    streamObject(
      `/Type /XObject /Subtype /Form /BBox [0 0 ${side.join(' ')}]`,
      `1 0 1 rg 0 0 ${side.join(' ')} re f`,
    ),
  );
  return buildPdf(objects);
}

/**
 * `cols` × `rows` 的 A4（页边距、间距 0，缩放到正好放进格子）上，第 `col` 列第 `row` 行格子里，标签上一点
 * （mm，左上角为原点）落在大纸上的哪里。
 */
function inCell(cols, rows, col, row, [x, y]) {
  const [width, height] = [A4.width / cols, A4.height / rows];
  const scale = Math.min(width / LABEL.width, height / LABEL.height);
  return [
    col * width + (width - LABEL.width * scale) / 2 + x * scale,
    row * height + (height - LABEL.height * scale) / 2 + y * scale,
  ];
}

/** 打开的文档（主进程的清单）。 */
async function openDocuments(page) {
  const result = await invokeTry(page, 'open_documents');
  assert.ok(result.ok, `open_documents：${JSON.stringify(result.err)}`);
  return result.ok;
}

/** 引擎按 `dpi` 画出 `docId` 第 `index` 页上的一块（mm，左上角为原点，不给就是整页），返回 PNG（base64）。 */
async function render(page, docId, index, dpi, area) {
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId });
  const info = snapshot.pages[index];
  const rect = area
    ? [
        area.x * MM,
        info.height - (area.y + area.height) * MM,
        (area.x + area.width) * MM,
        info.height - area.y * MM,
      ]
    : [0, 0, info.width, info.height];
  const { png } = await engineRequest(page, 'render.region', {
    docId,
    pageId: info.pageId,
    rect,
    dpi,
  });
  return png;
}

/** PNG 在页面里解开，取 `pixels`（像素坐标）处的颜色；不给就取每个像素的亮度最小值。 */
function readPixels(page, png, pixels) {
  return page.evaluate(
    async ({ png, pixels }) => {
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
      if (!pixels) {
        let darkest = 255;
        for (let i = 0; i < data.length; i += 4) {
          darkest = Math.min(darkest, (data[i] + data[i + 1] + data[i + 2]) / 3);
        }
        return darkest;
      }
      return pixels.map(([x, y]) => {
        const at = (y * bitmap.width + x) * 4;
        return Array.from(data.subarray(at, at + 3));
      });
    },
    { png, pixels },
  );
}

/** 第 `index` 页上 `points`（mm）处的颜色。 */
async function colorsAt(page, docId, index, points) {
  const dpi = 100;
  const png = await render(page, docId, index, dpi);
  return readPixels(
    page,
    png,
    points.map(([x, y]) => [x, y].map((mm) => Math.floor((mm * dpi) / 25.4))),
  );
}

/** 大纸上一小块里最暗的像素多暗（0–255），看有没有边框线。 */
async function darkest(page, docId, x, y) {
  const png = await render(page, docId, 0, 600, { x, y, width: 2, height: 2 });
  return readPixels(page, png, null);
}

function close(actual, expected) {
  return actual.every((value, i) => Math.abs(value - expected[i]) <= 8);
}

/**
 * 第 `index` 张纸上每一格是哪一页：`expected(col, row)` 给页码，null 是空格子。每页查四个角的方块和中间的记号。
 */
async function assertSheet(page, docId, index, cols, rows, expected) {
  const spots = [...CORNERS.map(({ x, y }) => [x + 6, y + 6]), [50, 47]];
  const cells = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) cells.push([col, row]);
  }
  const colors = await colorsAt(
    page,
    docId,
    index,
    cells.flatMap(([col, row]) => spots.map((spot) => inCell(cols, rows, col, row, spot))),
  );
  cells.forEach(([col, row], cell) => {
    const n = expected(col, row);
    const want = n === null ? spots.map(() => WHITE) : [...CORNERS.map((c) => c.color), marker(n)];
    const got = colors.slice(cell * spots.length, (cell + 1) * spots.length);
    got.forEach((color, i) => {
      assert.ok(
        close(color, want[i]),
        `第 ${index + 1} 张第 ${col + 1} 列第 ${row + 1} 行应当是第 ${n} 页，${CORNERS[i]?.name ?? '记号'}是 ${color}`,
      );
    });
  });
}

/** 批注在第 `col` 列第 `row` 行里画出来没有。 */
async function noteShown(page, docId, cols, rows, col, row) {
  const at = inCell(cols, rows, col, row, [NOTE.x + NOTE.width / 2, NOTE.y + NOTE.height / 2]);
  const [color] = await colorsAt(page, docId, 0, [at]);
  if (close(color, PINK)) return true;
  assert.ok(close(color, WHITE), `批注的地方是 ${color}`);
  return false;
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const pdf = join(scratch, '标签.pdf');
writeFileSync(pdf, labels());
const { app, port } = await launchApp(appBin, [pdf], { scratch });
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  const source = await page.evaluate(() => window.__magpdf.store.getState().activeDocumentId);
  const statuses = await watchStatus(page);
  const dialog = page.locator('.mg-impose-dialog');
  const primary = dialog.locator('.mg-impose-form > footer button.mg-primary');
  const option = (text) =>
    dialog.locator('label.mg-impose-option', { hasText: text }).locator('input');
  const field = (label) =>
    dialog.locator('label.mg-impose-field', { hasText: label }).locator('input');
  const preset = dialog.locator('select[aria-label="预设"]');
  const summary = () => dialog.locator('.mg-impose-result [role="status"]').first().textContent();

  /** 回到原文档，页面 > 拼版… */
  const openImpose = async () => {
    await page.evaluate((id) => window.__magpdf.store.getState().activateDocument(id), source);
    await runMenu(page, '页面', '拼版…');
    await dialog.waitFor({ timeout: 10_000 });
  };
  /** 回到 A4 2×4、缩放到格子、按顺序排、不画框、带批注（上次的设置都记着，要一项项改回来）。 */
  const usual = async () => {
    await preset.selectOption({ label: 'A4 等分 2×4（每格 105 × 74.3 mm）' });
    await option('缩放到正好放进格子').check();
    await option('按顺序排').check();
    await dialog.locator('.mg-impose-start').fill('1');
    await option('先横后竖').check();
    await option('画出格子的边框').uncheck();
    await option('带上批注和表单域里填的内容').check();
  };
  /** 点“拼版”，等状态栏说做完、新文档切到前面，返回它在主进程里的清单项。 */
  const impose = async (sheets) => {
    const before = new Set((await openDocuments(page)).map((doc) => doc.docId));
    const seen = (await statuses()).length;
    await primary.click();
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
    const done = `拼版完成，共 ${sheets} 张`;
    await waitFor(
      done,
      async () => (await statuses()).slice(seen).some(({ text }) => text === done),
      60_000,
      100,
    );
    const opened = (await openDocuments(page)).find((doc) => !before.has(doc.docId));
    assert.ok(opened, '主进程里多了拼出来的文档');
    assert.ok(opened.title.startsWith('标签-拼版'), opened.title);
    assert.equal(opened.pageCount, sheets);
    const active = await page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      return state.documents[state.activeDocumentId].snapshot.name;
    });
    assert.equal(active, opened.title, '新文档切到前面');
    return opened;
  };

  /** 示意图里的缩略图画上去了再截图（缩略图是异步渲染的） */
  const snapshot = async (name) => {
    await dialog
      .locator('g[data-page] image')
      .first()
      .waitFor({ state: 'attached', timeout: 10_000 });
    await page.screenshot({ path: join(shots, name) });
  };

  // 0. 第一次打开是默认设置：A4 2×2、实际大小；横的标签转 90° 放进竖的格子
  await openImpose();
  assert.equal(await summary(), '共 6 页，排成 2 张纸，每张 4 格');
  await snapshot('impose-default.png');

  // 1. A4 2×4、缩放到格子、按顺序排
  await usual();
  assert.equal(await summary(), '共 6 页，排成 1 张纸，每张 8 格');
  await dialog.locator('g[data-page="1"] image').waitFor({ state: 'attached', timeout: 10_000 });
  assert.equal(await dialog.locator('.mg-impose-number').count(), 6);
  const turned = (n) => dialog.locator(`g[data-page="${n}"] text`).getAttribute('transform');
  assert.match(await turned(5), /^rotate\(-90 /, '第 5 页转过');
  assert.equal(await turned(1), null);
  await page.screenshot({ path: join(shots, 'impose-dialog.png') });
  const first = await impose(1);
  const across = (col, row) => {
    const n = row * 2 + col + 1;
    return n <= 6 ? n : null;
  };
  await assertSheet(page, first.docId, 0, 2, 4, across);
  assert.ok(await noteShown(page, first.docId, 2, 4, 0, 0), '默认带上批注');
  assert.ok((await darkest(page, first.docId, 104, 1)) >= 250, '默认不画格子的边框');
  await canvasIdle(page);
  await page.screenshot({ path: join(shots, 'impose-result.png') });

  // 2. 上次的设置记着；先竖后横、从第 3 格开始
  await openImpose();
  assert.equal(await field('列数').inputValue(), '2');
  assert.equal(await field('行数').inputValue(), '4');
  assert.ok(await option('缩放到正好放进格子').isChecked());
  await option('先竖后横').check();
  await dialog.locator('.mg-impose-start').fill('3');
  await snapshot('impose-start.png');
  const second = await impose(1);
  await assertSheet(page, second.docId, 0, 2, 4, (col, row) => {
    const n = col * 4 + row - 1;
    return n >= 1 && n <= 6 ? n : null;
  });

  // 3. 每页铺满一张纸
  await openImpose();
  await usual();
  await option('每页铺满一张纸').check();
  assert.equal(await dialog.locator('.mg-impose-start').count(), 0, '铺满时不问从第几格开始');
  assert.equal(await summary(), '共 6 页，排成 6 张纸，每张 8 格');
  await snapshot('impose-fill.png');
  const filled = await impose(6);
  for (let sheet = 0; sheet < 6; sheet++) {
    await assertSheet(page, filled.docId, sheet, 2, 4, () => sheet + 1);
  }

  // 4. 实际大小放不下
  await openImpose();
  await preset.selectOption({ label: 'A4 等分 3×8（每格 70 × 37.1 mm）' });
  await option('按顺序排').check();
  await option('实际大小').check();
  const reason =
    '第 1 页是 100 × 60 mm，比格子（70 × 37.1 mm）大，放不下，还有 5 页也是；请选“缩放到正好放进格子”，或者改行列';
  assert.equal(await dialog.locator('.mg-impose-result [role="alert"]').textContent(), reason);
  assert.ok(await primary.isDisabled());
  assert.equal(await primary.getAttribute('title'), reason);
  await page.screenshot({ path: join(shots, 'impose-too-big.png') });
  await dialog.locator('.mg-impose-form > footer button', { hasText: '取消' }).click();
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });

  // 5. 画出格子的边框：有内容的格子边上有线，空格子之间没有
  await openImpose();
  await usual();
  await option('画出格子的边框').check();
  const bordered = await impose(1);
  await assertSheet(page, bordered.docId, 0, 2, 4, across);
  for (const [x, y] of [
    [104, 1],
    [50, 73.25],
    [50, 221.75],
  ]) {
    const value = await darkest(page, bordered.docId, x, y);
    assert.ok(value < 200, `(${x}, ${y}) 处要有边框，最暗 ${value}`);
  }
  assert.ok((await darkest(page, bordered.docId, 104, 260)) >= 250, '空格子不画框');

  // 6. 存为预设，关掉再开还在；删掉
  await openImpose();
  await field('列数').fill('3');
  await field('行数').fill('5');
  await field('上').fill('8');
  await dialog.locator('button', { hasText: '存为预设…' }).click();
  const save = page.locator('dialog[aria-label="存为预设"]');
  await save.locator('input').fill('三列五行');
  await save.locator('button.mg-primary').click();
  await save.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal(await preset.inputValue(), 'user:三列五行');
  await dialog.locator('.mg-impose-form > footer button', { hasText: '取消' }).click();
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  await openImpose();
  assert.equal(await preset.inputValue(), 'user:三列五行');
  assert.equal(await field('列数').inputValue(), '3');
  assert.equal(await field('行数').inputValue(), '5');
  assert.equal(await field('上').inputValue(), '8');
  await dialog.locator('button', { hasText: '删除预设' }).click();
  const remove = page.locator('dialog[aria-label="删除预设"]');
  await remove.locator('button.mg-primary').click();
  await remove.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal(await preset.locator('option', { hasText: '三列五行' }).count(), 0);
  assert.equal(await preset.inputValue(), 'custom');

  // 7. 拼到一半点停止：不出新文档
  await usual();
  await field('列数').fill('1');
  await field('行数').fill('1');
  await option('每页重复').check();
  await dialog.locator('input[aria-label="每页几份"]').fill('1000');
  assert.equal(await summary(), '共 6 页，排成 6000 张纸，每张 1 格');
  const count = (await openDocuments(page)).length;
  const seen = (await statuses()).length;
  // 6000 张不到一秒就拼完了，等进度出来再从外面去点来不及（机器忙的时候点到之前任务已经做完）：让页面在状态栏的
  // “取消”一出现时就点下去
  await page.evaluate(() => {
    const watch = new MutationObserver(() => {
      const stop = document.querySelector('.mg-status-batch button');
      if (!stop) return;
      watch.disconnect();
      stop.click();
    });
    watch.observe(document.body, { childList: true, subtree: true });
    window.__imposeStopWatch = watch;
  });
  await primary.click();
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  await waitFor(
    '状态栏说取消了',
    async () => (await statuses()).slice(seen).some(({ text }) => text === '已取消拼版'),
    20_000,
    100,
  );
  // 没等到按钮的话别留着它去点后面的任务
  await page.evaluate(() => window.__imposeStopWatch.disconnect());
  await sleep(1000);
  assert.equal((await openDocuments(page)).length, count, '取消了不出新文档');
  assert.equal(await page.locator('.mg-status-batch').count(), 0);

  // 8. 不带批注和表单域里填的内容
  await openImpose();
  await usual();
  await option('带上批注和表单域里填的内容').uncheck();
  const bare = await impose(1);
  await assertSheet(page, bare.docId, 0, 2, 4, across);
  assert.equal(await noteShown(page, bare.docId, 2, 4, 0, 0), false, '不带时批注不画');

  // 原文档不变
  const after = await page.evaluate((id) => {
    const { snapshot } = window.__magpdf.store.getState().documents[id];
    return { pages: snapshot.pages.length, dirty: snapshot.dirty };
  }, source);
  assert.deepEqual(after, { pages: 6, dirty: false });

  console.log(
    JSON.stringify({
      results: [first, second, filled, bordered, bare].map((doc) => [doc.title, doc.pageCount]),
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await new Promise((done) => setTimeout(done, 200));
  await cleanUp(scratch);
}
