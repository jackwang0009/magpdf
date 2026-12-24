/**
 * 条码回读、编号检查、解散组件（《接口协议》`barcode.read`、`text.checkNumbers`、`comp.dissolve`，《用户手册》9.2、
 * 9.5、9.7）：在真的桌面程序里直接叫引擎，再走一遍真界面。
 *
 * 一次起程序，打开脚本自己拼的一页单证（正文里一个错的箱号、一个对的箱号、一个错的空运单号、一行电话）：
 *   1 编号检查：引擎报出那两个错号；信息面板列出来、点一条选中那行字；页面上虚线框的悬停说明
 *   2 回读：放一个 Code 128，属性面板两行绿勾；盖上白块以后变成“读不出来”，图层面板有标记；撤销。放东西、撤销时
 *     没动过的编号一直标着，不闪
 *   3 解散：放一个带条码的箱号组件，引擎解散前后画面一样；界面右键“解散组件”，再 Ctrl+Z，状态栏上
 *     “已解散…”跟着收掉
 *   4 右键菜单：靠着窗口底边打开，整个在窗口里，不压着指针
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/checks.mjs
 *
 * 环境变量 MAGPDF_DESKTOP_BIN：被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录。
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/checks-*.png。测试窗口不抢焦点，不动真实的鼠标键盘、剪贴板、打印机。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  connect,
  documentState,
  engineDoc,
  engineRequest,
  isRunning,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  viewPageAt,
  waitFor,
  watchStatus,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 界面里的文字（用户手册的原话） */
const TEXT = {
  passed: ['回读验证通过', '尺寸、静区、颜色检查通过'],
  unreadable: '读不出来',
  hint: '箱号 CSQU3054380 的校验位应为 3。',
  dissolved: '已解散 1 个组件',
};

const content = [
  'BT /F1 16 Tf 60 780 Td (PACKING LIST) Tj ET',
  'BT /F1 12 Tf 60 744 Td (CNTR NO: CSQU3054380   SEAL NO: AB123456) Tj ET',
  'BT /F1 12 Tf 60 722 Td (CNTR NO: CSQU3054383) Tj ET',
  'BT /F1 12 Tf 60 700 Td (MAWB NO. 999-12345670) Tj ET',
  'BT /F1 12 Tf 60 678 Td (TEL: 021-12345678) Tj ET',
].join('\n');

const work = mkdtempSync(join(tmpdir(), 'magpdf-checks-'));
const file = join(work, 'packing-list.pdf');
writeFileSync(
  file,
  buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R ' +
      '/Resources << /Font << /F1 5 0 R >> >> >>',
    streamObject('', content),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]),
);

const observed = {};
const started = Date.now();
const launched = await launchApp(appBin, [file]);
let browser;
try {
  const connection = await connect(launched.port);
  browser = connection.browser;
  const { page } = connection;
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`控制台报错：${message.text().slice(0, 200)}`);
  });
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await tilesSettled(page, 1);
  await parkMouse(page);
  const status = await watchStatus(page);

  /** 活动文档现在在引擎里的样子 */
  const current = () => engineDoc(page);
  const shot = async (name) => {
    await canvasIdle(page);
    await page.screenshot({ path: join(shots, `checks-${name}.png`) });
  };
  /** 等界面的文档到了第 `version` 版、画完 */
  const reached = async (version) => {
    await waitFor(
      `界面到了第 ${version} 版`,
      async () => (await documentState(page)).version >= version,
      10_000,
    );
    await canvasIdle(page);
  };
  /** 第 1 页上种类是 `kind` 的组件对象（界面里的样子） */
  const component = (kind) =>
    page.evaluate((kind) => {
      const state = window.__magpdf.store.getState();
      const doc = state.documents[state.activeDocumentId];
      return (
        doc.snapshot.pages[0].objects.find((object) => object.component?.kind === kind) ?? null
      );
    }, kind);
  const clickAt = async (x, y, options) => {
    const point = await pageToScreen(page, x, y);
    await page.mouse.click(point.x, point.y, options);
  };

  // ---------- 1 编号检查 ----------
  const first = await current();
  const found = await engineRequest(page, 'text.checkNumbers', {
    docId: first.docId,
    pageId: first.pageIds[0],
  });
  assert.deepEqual(
    found.numbers.map(({ kind, text, corrected }) => [kind, text, corrected]),
    [
      ['container', 'CSQU3054380', 'CSQU3054383'],
      ['awb', '999-12345670', '999-12345675'],
    ],
  );
  await viewPageAt(page, 1, { x: 297, y: 220 });
  await page.locator('.mg-strip-btn[aria-label="打开信息面板"]').click();
  const section = page.locator('section.mg-number-check[aria-label="编号检查"]');
  const items = section.locator('.mg-number-list button');
  await waitFor('信息面板里列出两条', async () => (await items.count()) === 2, 15_000);
  observed.items = await items.allTextContents();
  await items.first().click();
  await waitFor(
    '点一条选中了那行字',
    async () => (await documentState(page)).selection.length === 1,
    5_000,
  );
  await section.scrollIntoViewIfNeeded();
  await shot('1-numbers');
  const [a, , c] = found.numbers[0].quad;
  const hover = await pageToScreen(page, (a[0] + c[0]) / 2, (a[1] + c[1]) / 2);
  await page.mouse.move(hover.x, hover.y);
  await waitFor(
    '虚线框的悬停说明',
    async () =>
      (await page.locator('canvas.mg-canvas-overlay').getAttribute('title'))?.includes(TEXT.hint),
    5_000,
  );
  await sleep(800);
  await shot('2-number-hover');
  await parkMouse(page);

  // ---------- 2 回读 ----------
  // 从这里起记下标着的编号最少时有几个
  await page.evaluate(() => {
    const { store } = window.__magpdf;
    window.__fewestNumbers = Infinity;
    store.subscribe((state) => {
      const { numberPages } = state.documents[state.activeDocumentId];
      const shown = [...numberPages.values()].flatMap((entry) => entry.numbers ?? []).length;
      window.__fewestNumbers = Math.min(window.__fewestNumbers, shown);
    });
  });
  let doc = await current();
  const placed = await engineRequest(page, 'comp.place', {
    docId: doc.docId,
    baseVersion: doc.version,
    pageId: doc.pageIds[0],
    type: 'code128',
    params: { content: 'SHA-2026-001' },
    at: [120, 560],
  });
  await reached(placed.version);
  const bars = (await component('code128')).bbox;
  await viewPageAt(page, 1, { x: 297, y: 260 });
  await clickAt(bars.x + 1, bars.y + bars.height / 2);
  const checks = page.locator('.mg-barcode-checks[role="status"]');
  const lines = async (selector) =>
    (await checks.locator(selector).allTextContents()).map((text) => text.trim());
  await waitFor(
    '两行绿勾',
    async () => {
      const passed = await lines('.mg-check-line:not(.mg-pending):not(.mg-bad):not(.mg-warn)');
      return passed.length === 2;
    },
    15_000,
  );
  observed.passed = await lines('.mg-check-line');
  assert.ok(
    TEXT.passed.every((text, index) => observed.passed[index]?.includes(text)),
    JSON.stringify(observed.passed),
  );
  // 放了条码，那一页要重查编号
  await waitFor(
    '重查完编号',
    async () => (await items.count()) === 2 && !(await section.textContent()).includes('已查'),
    10_000,
  );
  await shot('3-barcode-ok');

  doc = await current();
  const selected = (await documentState(page)).selection[0];
  const engineId = Number(String(selected).match(/\d+$/)?.[0]);
  const read = await engineRequest(page, 'barcode.read', { docId: doc.docId, id: engineId });
  assert.deepEqual(read.checks, []);
  assert.equal(read.barcodes[0].text, 'SHA-2026-001');

  // 盖一块白的：盖住右半边的条和那边的静区
  const covered = await engineRequest(page, 'edit.insertShape', {
    docId: doc.docId,
    baseVersion: doc.version,
    pageId: doc.pageIds[0],
    shape: 'rect',
    from: [bars.x + bars.width / 2, bars.y - 4],
    to: [bars.x + bars.width + 12, bars.y + bars.height + 2],
    style: {
      fill: { space: 'rgb', components: [1, 1, 1] },
      lineWidth: 1,
      dash: 'solid',
      opacity: 1,
    },
  });
  await reached(covered.version);
  await waitFor(
    '变成读不出来',
    async () => (await lines('.mg-check-line.mg-bad')).some((t) => t.includes(TEXT.unreadable)),
    15_000,
  );
  observed.covered = await lines('.mg-check-line');
  const after = await engineRequest(page, 'barcode.read', { docId: doc.docId, id: engineId });
  observed.coveredRead = after.checks;
  assert.ok(after.checks.some((problem) => problem.kind === 'unreadable'));
  await shot('4-barcode-covered');
  await page.locator('.dv-tab', { hasText: '图层' }).click();
  const mark = page.locator('.mg-layer-mark.mg-bad').first();
  await mark.waitFor({ timeout: 5_000 });
  observed.layerMark = await mark.getAttribute('title');
  await shot('5-layer-mark');

  doc = await current();
  const undone = await engineRequest(page, 'history.undo', { docId: doc.docId });
  await reached(undone.version);
  observed.fewestNumbers = await page.evaluate(() => window.__fewestNumbers);
  assert.equal(observed.fewestNumbers, 2, '改页面上别的东西时编号的标记闪了');

  // ---------- 3 解散 ----------
  doc = await current();
  const cntr = await engineRequest(page, 'comp.place', {
    docId: doc.docId,
    baseVersion: doc.version,
    pageId: doc.pageIds[0],
    type: 'container',
    params: {
      content: 'CSQU3054383',
      extra: { sealNo: 'AB123456', barcode: 'code128' },
    },
    at: [300, 420],
  });
  await reached(cntr.version);
  const area = {
    docId: doc.docId,
    pageId: doc.pageIds[0],
    rect: [280, 320, 575, 430],
    dpi: 200,
  };
  const before = await engineRequest(page, 'render.region', area);
  const dissolved = await engineRequest(page, 'comp.dissolve', {
    docId: doc.docId,
    baseVersion: cntr.version,
    ids: [cntr.compId],
  });
  assert.equal(dissolved.dissolved, 1);
  assert.equal(dissolved.keptWhole, 0);
  observed.dissolvedObjects = dissolved.ids.length;
  assert.ok(dissolved.ids.length > 1);
  const picture = await engineRequest(page, 'render.region', area);
  assert.equal(picture.png, before.png, '解散前后画面不一样');
  const restored = await engineRequest(page, 'history.undo', { docId: doc.docId });
  await reached(restored.version);

  const box = await waitFor('箱号组件回来了', () => component('container'), 5_000);
  await viewPageAt(page, 1, { x: 297, y: 420 });
  await clickAt(box.bbox.x + 4, box.bbox.y + box.bbox.height / 2, { button: 'right' });
  const menu = page.getByRole('menuitem', { name: '解散组件' });
  await menu.waitFor({ timeout: 5_000 });
  await shot('6-dissolve-menu');
  await menu.click();
  await waitFor(
    '解散之后选中了拆出来的对象',
    async () => {
      const state = await documentState(page);
      return state.selection.length > 1 && !(await component('container'));
    },
    10_000,
  );
  await waitFor(
    '状态栏说解散了',
    async () => (await status()).some(({ text }) => text.startsWith(TEXT.dissolved)),
    5_000,
  );
  await shot('7-dissolved');
  const version = (await documentState(page)).version;
  await page.keyboard.press('Control+z');
  await reached(version + 1);
  await waitFor('撤销以后组件回来了', () => component('container'), 5_000);
  await waitFor(
    '撤销以后状态栏不再说“已解散”',
    () =>
      page.evaluate(
        (text) => !window.__magpdf.store.getState().statusMessage?.text.startsWith(text),
        TEXT.dissolved,
      ),
    1_000,
  );
  await shot('8-undone');

  // ---------- 4 右键菜单的位置 ----------
  const canvas = await page.locator('canvas.mg-canvas-overlay').boundingBox();
  const pointer = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height - 30 };
  await page.mouse.click(pointer.x, pointer.y, { button: 'right' });
  const popup = page.locator('.mg-menu-popup[role="menu"]');
  await popup.waitFor({ timeout: 5_000 });
  const place = await popup.boundingBox();
  const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  observed.menu = { pointer, place, view };
  assert.ok(place.x >= 0 && place.x + place.width <= view.width + 0.5, '菜单横着出了窗口');
  assert.ok(place.y >= 0 && place.y + place.height <= view.height + 0.5, '菜单竖着出了窗口');
  assert.ok(
    pointer.x <= place.x + 0.5 ||
      pointer.x >= place.x + place.width - 0.5 ||
      pointer.y <= place.y + 0.5 ||
      pointer.y >= place.y + place.height - 0.5,
    '指针压在菜单上',
  );
  await page.screenshot({ path: join(shots, 'checks-9-menu.png') });
  await page.keyboard.press('Escape');

  observed.problems = problems;
  assert.deepEqual(problems, []);
  observed.seconds = Number(((Date.now() - started) / 1000).toFixed(1));
  console.log(JSON.stringify(observed));
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(launched.app.pid)) launched.app.kill();
  await cleanUp(launched.scratch);
  await cleanUp(work);
}
