/**
 * 连添加内容都不行的页（《接口协议》12.3 的 `readOnly`，《交互设计》9.3）：真引擎判出来的，界面上往这种页加东西的
 * 入口都不开始，说引擎给的原因；别的页、整页的操作照常。样本是脚本自己生成的两份加密 PDF（打开不要密码）：
 *
 * - 加密单证（RC4-128，两页）：第 1 页的内容组借用页面的资源（字体），加密的文件补不了，只能查看；第 2 页是普通的。
 *   提示条、缩略图角标 → 形状工具、文字工具、放组件、粘贴、Ctrl+J 都不做，状态栏说“第 1 页：……” → 点第 2 页能放、
 *   能画 → 旋转第 1 页 → 保存 → 重开：第 1 页还是只能查看，画面和改之前一样。
 * - 加密坏页（AES-256，两页）：第 2 页的 `/Type` 是 `/Template`，整份只能查看。组件面板点了不进放置状态；直接问引擎
 *   也拒绝（3004 带 `readOnly`）；旋转、保存照常。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/read-only.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/read-only-*.png。测试窗口不抢焦点，不动真实的鼠标键盘和剪贴板。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  connect,
  engineDoc,
  engineRequest,
  engineTry,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  snapOff,
  tilesSettled,
  viewPageAt,
  waitFor,
  watchStatusTones,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-read-only-e2e-'));
const FORM = { name: '加密单证.pdf', path: join(work, '加密单证.pdf') };
const BROKEN = { name: '加密坏页.pdf', path: join(work, '加密坏页.pdf') };

const leaf = (type, contents, resources) =>
  `<< /Type /${type} /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << ${resources} >> ` +
  `/Contents ${contents} 0 R >>`;
const font = (name) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} >>`;

FORM.bytes = buildPdf(
  [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [5 0 R 8 0 R] /Count 2 >>',
    font('Courier-Bold'),
    font('Helvetica'),
    leaf('Page', 6, '/Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Fm 7 0 R >>'),
    streamObject('', 'BT /F2 14 Tf 20 180 Td (Title) Tj ET /Fm Do'),
    // 没写 /Resources：用的是页面的 F1
    streamObject(
      '/Type /XObject /Subtype /Form /BBox [0 0 200 150]',
      'BT /F1 30 Tf 20 100 Td (Form) Tj ET 1 0 0 rg 20 20 60 60 re f',
    ),
    leaf('Page', 9, '/Font << /F2 4 0 R >>'),
    streamObject('', 'BT /F2 14 Tf 20 180 Td (Plain) Tj ET 0 0 1 rg 20 20 40 40 re f'),
  ],
  { handler: 'rc4-128' },
);
BROKEN.bytes = buildPdf(
  [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    leaf('Page', 5, ''),
    leaf('Template', 6, ''),
    streamObject('', '0 0 1 rg 50 50 100 100 re f'),
    streamObject('', '1 0 0 rg 50 50 100 100 re f'),
  ],
  { handler: 'aes-256' },
);
for (const { path, bytes } of [FORM, BROKEN]) writeFileSync(path, bytes);

let app;
let browser;
let scratch;

/** 打开一份文件，等画完（有画不出来的页时不等，`settled` 给 false）。返回界面的页面。 */
async function start(path, settled = true) {
  const launched = await launchApp(appBin, [path]);
  ({ app, scratch } = launched);
  let page;
  ({ browser, page } = await connect(launched.port));
  await snapOff(page);
  if (settled) await tilesSettled(page, 1);
  else
    await page.waitForFunction(() => window.__magpdf.controller()?.scheduler.stats.completed > 0);
  await parkMouse(page);
  return page;
}

async function stop() {
  await browser?.close().catch(() => undefined);
  app?.kill();
  await sleep(200);
  if (scratch) await cleanUp(scratch);
  browser = app = scratch = undefined;
}

/** 活动文档：版本号、当前工具、要放的组件、各页的结论和对象。 */
const state = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const { snapshot, selection } = state.documents[state.activeDocumentId];
    return {
      version: snapshot.version,
      dirty: Boolean(snapshot.dirty),
      tool: state.activeTool,
      placing: state.placing,
      selection,
      pages: snapshot.pages.map((entry) => ({
        overlayOnly: entry.overlayOnly ?? null,
        objects: entry.objects.map(({ id, bbox }) => ({ id, bbox })),
      })),
    };
  });

/** 引擎里第 1 页的旋转。 */
async function rotation(page) {
  const { docId, pageIds } = await engineDoc(page);
  const params = { docId, pageIds: pageIds.slice(0, 1) };
  return (await engineRequest(page, 'doc.snapshot', params)).pages[0].rotate;
}

const banners = (page) => page.locator('.mg-doc-banner').allInnerTexts();
const cursor = (page) =>
  page.evaluate(() => window.__magpdf.controller().overlayCanvas.style.cursor);

/** 引擎画的一页（PNG，Base64）。 */
async function picture(page, index) {
  const { docId, pageIds } = await engineDoc(page);
  const { png } = await engineRequest(page, 'render.region', {
    docId,
    pageId: pageIds[index],
    rect: [0, 0, 200, 200],
    dpi: 144,
  });
  return png;
}

/** 发一个合成的剪贴板事件（不碰系统剪贴板）。 */
const clipboard = (page, type) =>
  page.evaluate((type) => {
    if (type !== 'paste') window.__e2eClipboard = new DataTransfer();
    document.body.dispatchEvent(
      new ClipboardEvent(type, {
        clipboardData: window.__e2eClipboard,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, type);

/** 第 `index` 页上一点（页面坐标，pt）露在画布正中，点一下。 */
async function clickOn(page, index, x, y) {
  await viewPageAt(page, 1.5, { x: 100, y: 100 }, index);
  const at = await pageToScreen(page, x, y, index);
  await page.mouse.move(at.x, at.y);
  await page.mouse.click(at.x, at.y);
}

async function dragOn(page, index, from, to) {
  await viewPageAt(page, 1.5, { x: 100, y: 100 }, index);
  const a = await pageToScreen(page, ...from, index);
  const b = await pageToScreen(page, ...to, index);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
}

const reaches = (page, version, what) =>
  waitFor(what, async () => (await state(page)).version === version, 10_000);

/** 存过了，还加着密（加密的文档写不了增量，整份重写，《方案》9.1）。 */
function assertStillEncrypted({ name, path, bytes }) {
  const saved = readFileSync(path);
  assert.ok(!saved.equals(bytes), `${name}：没写出去`);
  assert.ok(saved.includes('/Encrypt '), `${name}：存出来的没有加密`);
}

/** 点组件面板里的一个组件。 */
const pick = (page, name) =>
  page.locator('.mg-comp-item:not([disabled])', { hasText: name }).first().click();

/** 做 `action`，状态栏要用警告的样子说 `text`，文档一点没变。 */
async function refused(page, statuses, text, what, action) {
  const before = await state(page);
  // 上一次说的也是这一句：先清掉，看得出又说了一遍
  await page.evaluate(() => window.__magpdf.store.getState().setStatusMessage(null));
  const from = (await statuses()).length;
  await action();
  const said = await waitFor(
    `${what}：说原因`,
    async () => (await statuses()).slice(from).find((entry) => entry.text === text),
    5_000,
  );
  assert.equal(said.tone, 'warning', what);
  // 真要是发了命令，等它回来
  await sleep(200);
  const after = await state(page);
  assert.equal(after.version, before.version, `${what}：版本号变了`);
  assert.deepEqual(after.pages, before.pages, `${what}：页面变了`);
}

async function borrowedForm() {
  let page = await start(FORM.path);
  const statuses = await watchStatusTones(page);
  const overlay = await waitFor(
    '第 1 页查出来只能查看',
    async () => (await state(page)).pages[0].overlayOnly,
    15_000,
  );
  assert.equal(overlay.readOnly, true, JSON.stringify(overlay));
  assert.match(overlay.reason, /[\u4e00-\u9fff]/, '原因是写给用户看的');
  const reason = `第 1 页：${overlay.reason}`;
  assert.deepEqual(await banners(page), [reason], '提示条');
  await page.locator('.dv-tab', { hasText: '页面' }).click();
  const flag = page.locator('.mg-pages [role="option"]').first().locator('.mg-page-flag');
  assert.equal(await flag.getAttribute('title'), `只能查看\n${overlay.reason}`, '角标');
  assert.equal((await state(page)).version, 0);
  const plain = [await picture(page, 0), await picture(page, 1)];

  // 第 1 页：什么也加不上
  await page.keyboard.press('u');
  await refused(page, statuses, reason, '形状工具', () => dragOn(page, 0, [100, 20], [180, 60]));
  assert.equal(await cursor(page), 'not-allowed', '形状工具的光标');
  await page.screenshot({ path: join(shots, 'read-only-shape.png') });
  await page.keyboard.press('t');
  await refused(page, statuses, reason, '文字工具', () => clickOn(page, 0, 150, 60));
  assert.equal(await page.locator('textarea.mg-canvas-text-box').count(), 0, '没开文字框');
  await page.keyboard.press('v');
  await pick(page, '文本');
  await refused(page, statuses, reason, '放组件', () => clickOn(page, 0, 150, 60));
  assert.equal((await state(page)).placing, 'text', '放置状态留着');

  // 点到第 2 页就放下了
  await clickOn(page, 1, 100, 60);
  await reaches(page, 1, '组件放到第 2 页');
  // 对象列表回来之后才选中，比版本号晚一点
  await waitFor(
    '放好的在第 2 页、选中着',
    async () => (await state(page)).selection[0]?.startsWith('p1-'),
    5_000,
  );

  // 复制它，粘到第 1 页不行、粘到第 2 页行
  await clipboard(page, 'copy');
  await waitFor(
    '复制好了',
    () => page.evaluate(() => (window.__e2eClipboard?.types.length ?? 0) > 0),
    5_000,
  );
  await viewPageAt(page, 1.5, { x: 100, y: 100 }, 0);
  await waitFor(
    '当前页是第 1 页',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return state.documents[state.activeDocumentId].currentPage === 0;
      }),
    5_000,
  );
  await parkMouse(page);
  await refused(page, statuses, reason, '粘贴', () => clipboard(page, 'paste'));

  // 选中第 1 页的标题按 Ctrl+J
  await clickOn(page, 0, 30, 16);
  await waitFor(
    '选中第 1 页的标题',
    async () => (await state(page)).selection[0]?.startsWith('p0-'),
    5_000,
  );
  await refused(page, statuses, reason, '复制对象', () => page.keyboard.press('Control+j'));
  await page.screenshot({ path: join(shots, 'read-only-page.png') });

  // 第 2 页照常画
  await page.keyboard.press('u');
  await dragOn(page, 1, [120, 120], [180, 180]);
  await reaches(page, 2, '在第 2 页画形状');
  await page.keyboard.press('v');
  assert.ok((await picture(page, 0)) === plain[0], '第 1 页的画面没变');
  assert.ok((await picture(page, 1)) !== plain[1], '第 2 页加上了东西');

  // 整页的操作照常：旋转第 1 页，存盘
  await viewPageAt(page, 1.5, { x: 100, y: 100 }, 0);
  await clickMenu(page, '页面', '顺时针旋转 90°');
  await waitFor('第 1 页转了', async () => (await rotation(page)) === 90, 10_000);
  const turned = await picture(page, 0);
  await parkMouse(page);
  await page.keyboard.press('Control+s');
  await waitFor('存好了', async () => !(await state(page)).dirty, 15_000);
  assertStillEncrypted(FORM);
  await stop();

  // 重开：还是只能查看，画面和存之前一样
  page = await start(FORM.path);
  const again = await waitFor(
    '重开后第 1 页还是只能查看',
    async () => (await state(page)).pages[0].overlayOnly,
    15_000,
  );
  assert.deepEqual(again, overlay);
  assert.equal(await rotation(page), 90);
  assert.ok((await picture(page, 0)) === turned, '重开后第 1 页的画面');
  await stop();
  return overlay.reason;
}

async function brokenPages() {
  // 第 2 页 PDFium 读不出来，瓦片到不齐
  const page = await start(BROKEN.path, false);
  const statuses = await watchStatusTones(page);
  const overlays = await waitFor(
    '两页都只能查看',
    async () => {
      const found = (await state(page)).pages.map((entry) => entry.overlayOnly);
      return found.every((overlay) => overlay?.readOnly) && found;
    },
    15_000,
  );
  assert.equal(overlays.length, 2);
  const [{ reason }] = overlays;
  assert.deepEqual(await banners(page), [reason], '整份都这样，不列页码');

  // 哪一页都放不下：组件面板点了不进放置状态，形状不换工具
  for (const name of ['文本', '矩形']) {
    await refused(page, statuses, `第 1 页：${reason}`, `点组件“${name}”`, () => pick(page, name));
  }
  const { placing, tool } = await state(page);
  assert.equal(placing, null);
  assert.equal(tool, 'select');
  await page.screenshot({ path: join(shots, 'read-only-broken.png') });

  // 直接问引擎也拒绝，说的是同一句
  const { docId, version, pageIds } = await engineDoc(page);
  const answer = await engineTry(page, 'edit.insertShape', {
    docId,
    baseVersion: version,
    pageId: pageIds[0],
    shape: 'rect',
    from: [5, 5],
    to: [25, 25],
    style: {
      fill: { space: 'rgb', components: [0, 0, 0] },
      lineWidth: 1,
      dash: 'solid',
      opacity: 1,
    },
  });
  assert.equal(answer.err?.code, 3004, JSON.stringify(answer));
  assert.equal(answer.err.message, reason);
  assert.equal(answer.err.data?.readOnly, true, JSON.stringify(answer.err));

  await clickMenu(page, '页面', '顺时针旋转 90°');
  await waitFor('第 1 页转了', async () => (await rotation(page)) === 90, 10_000);
  await parkMouse(page);
  await page.keyboard.press('Control+s');
  await waitFor('存好了', async () => !(await state(page)).dirty, 15_000);
  assertStillEncrypted(BROKEN);
  await stop();
  return reason;
}

try {
  const form = await borrowedForm();
  const broken = await brokenPages();
  console.log(JSON.stringify({ form, broken, reopened: true }));
} finally {
  await stop();
  rmSync(work, { recursive: true, force: true });
}
