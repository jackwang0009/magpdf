/**
 * 加密文档的权限（《接口协议》12.1），走真程序。先经 CDP 直接调主进程命令，再走界面上的几条路。样本是脚本自己生成的
 * 小 PDF：
 * - 锁住.pdf：不问打开密码，修改、组装、复制、打印都不许，权限密码是中文；
 * - 要密码.pdf：另有打开密码，同样什么都不许；
 * - 低质量.pdf：只许低质量打印。
 *
 * 期望：
 * - 打开时带着 permissions；改对象、旋转、复制、导出、导出原图、提取、拆分、批量、从文件插入、打印各报 2006，
 *   不弹系统对话框；
 * - 解锁：错密码、打开密码报 2003；权限密码解开后能改、能存，存出来还是加密的；
 * - 杀掉引擎：两份都接回来、用记着的权限密码再解一次，没保存的修改还在，接着能改；
 * - 解开过的另存为模板，从它新建的还是有限制的；
 * - 只许低质量打印的打到 PDF 打印机：界面说不按图像打也按图像打，图片不超过 150 dpi；
 * - 强制结束程序、崩溃恢复：恢复出来的还是有限制的（记着的密码只在内存里），没保存的修改还在；
 * - 套打底图不许复制：说是哪一份，不带 data.need（界面不能弹当前文档的密码框）；
 * - 界面：点提示条解锁（错密码标红）、双击文字弹框接着改、Ctrl+P 弹框接着打印、只许低质量打印的对话框写明并照做；
 * - 密码不写进数据目录里的任何文件。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/permissions.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图在 tests/out/e2e/permissions-*.png。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  connect,
  enginePid,
  engineRequest,
  invokeTry,
  launchApp,
  printFromDialog,
  repo,
  sleep,
  waitFor,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);

const OWNER = '权限密码 2026';
const USER = 'open-me-2026';
/** `/P`：打印第 3 位、修改第 4 位、复制第 5 位、组装第 11 位、高质量打印第 12 位；全许可是 -4。 */
const NOTHING = -4 & ~0x41c;
const LOW_QUALITY = -4 & ~0x800;
const LOCKED = { modify: false, assemble: false, copy: false, print: 'none' };
const PRINTER = 'Microsoft Print to PDF';
/** 打印对话框里只许低质量打印时写的话。 */
const LOW_NOTE = '作者只允许低质量打印，按图像 150 dpi 打印';
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 一页 300 × 400 pt：一个矩形、一张图片、一行字。AES-256 加密。 */
function sample({ user, permissions }) {
  return buildPdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R ' +
        '/Resources << /XObject << /Im 5 0 R >> /Font << /F1 6 0 R >> >> >>',
      streamObject(
        '',
        '0.2 0.4 0.8 rg 40 320 80 40 re f q 80 0 0 80 160 120 cm /Im Do Q ' +
          '0 g BT /F1 24 Tf 40 260 Td (LOCKED) Tj ET',
      ),
      streamObject(
        '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB ' +
          '/BitsPerComponent 8',
        '\xff\x00\x00\x00\xff\x00\x00\x00\xff\x80\x80\x80',
      ),
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ],
    {
      handler: 'aes-256',
      user: user ? Buffer.from(user) : undefined,
      owner: Buffer.from(OWNER),
      permissions,
    },
  );
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const work = join(scratch, 'docs');
mkdirSync(work);
const locked = join(work, '锁住.pdf');
const protectedDoc = join(work, '要密码.pdf');
const lowQuality = join(work, '低质量.pdf');
writeFileSync(locked, sample({ permissions: NOTHING }));
writeFileSync(protectedDoc, sample({ user: USER, permissions: NOTHING }));
writeFileSync(lowQuality, sample({ permissions: LOW_QUALITY }));
/** 名字用英文：Node 24.11 在 Windows 上 `rmSync` 删不掉中文名的文件，也不报错。 */
const printed = join(work, 'printed.pdf');

let app;
let browser;

async function start(files, dir) {
  const launched = await launchApp(appBin, files, {
    scratch: dir,
    env: {
      MAGPDF_RECOVERY_INTERVAL_MS: '300',
      MAGPDF_PRINT_OUTPUT: printed,
      MAGPDF_OVERLAY_BASE: locked,
    },
  });
  app = launched.app;
  const connected = await connect(launched.port);
  browser = connected.browser;
  return connected.page;
}

async function stop() {
  await browser?.close().catch(() => undefined);
  app?.kill();
  await sleep(300);
}

/** 调主进程命令。检查漏了的话会弹系统对话框、一直等着，这里十秒算失败。 */
async function command(page, name, args) {
  return Promise.race([
    invokeTry(page, name, args),
    sleep(10_000).then(() => ({ err: { message: '超时：多半弹出了系统对话框' } })),
  ]);
}

async function ok(page, name, args) {
  const result = await command(page, name, args);
  assert.ok(!result.err, `${name}：${JSON.stringify(result.err)}`);
  return result.ok;
}

/** 这条命令报 `code`；给了 `need` 时是缺那一样权限。 */
async function fails(page, name, args, code, need) {
  const result = await command(page, name, args);
  assert.equal(result.err?.code, code, `${name}：${JSON.stringify(result)}`);
  if (need) assert.equal(result.err.data?.need, need, `${name}：${JSON.stringify(result.err)}`);
}

const engine = (method, params) => ['engine_request', { method, params }];

/** 主进程记着的、标题是 `title` 的文档。 */
const documentNamed = (page, title) =>
  waitFor(
    `打开了 ${title}`,
    async () => {
      const docs = await invokeTry(page, 'open_documents');
      return docs.ok?.find((doc) => doc.title === title);
    },
    15_000,
    100,
  );

async function pageOf(page, docId) {
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId });
  return { pageId: snapshot.pages[0].pageId, version: snapshot.version };
}

/** 画一个矩形，用现在的版本号。 */
async function draw(page, docId) {
  const { pageId, version } = await pageOf(page, docId);
  return engine('edit.insertShape', {
    docId,
    baseVersion: version,
    pageId,
    shape: 'rect',
    from: [10, 10],
    to: [40, 40],
    style: {
      fill: { space: 'rgb', components: [1, 0, 0] },
      lineWidth: 1,
      dash: 'solid',
      opacity: 1,
    },
  });
}

const printSettings = (printer) => ({
  printer,
  devmode: null,
  paperId: null,
  copies: 1,
  collate: false,
  scale: { mode: 'actual' },
  duplex: 'none',
  color: 'color',
  annotations: 'docAndAnnots',
  offsetMm: [0, 0],
  asImage: false,
  label: false,
});

/** 要锁住时全都报 2006 的主进程命令和引擎方法。 */
async function assertLocked(page, doc) {
  const { docId } = doc;
  const { pageId, version } = await pageOf(page, docId);
  const objects = await engineRequest(page, 'obj.list', { docId, pageId });
  const image = objects.find((object) => object.kind === 'image');
  const ids = [image.id];
  await fails(page, ...(await draw(page, docId)), 2006, 'modify');
  const rotate = { docId, baseVersion: version, pageIds: [pageId], angle: 90 };
  await fails(page, ...engine('page.rotate', rotate), 2006, 'assemble');
  await fails(page, ...engine('clipboard.copy', { docId, ids }), 2006, 'copy');
  await fails(
    page,
    'export_images',
    {
      params: {
        docId,
        pageIds: [pageId],
        pageNumbers: [1],
        format: 'png',
        dpi: 150,
        quality: 90,
        backdrop: true,
      },
    },
    2006,
    'copy',
  );
  await fails(page, 'export_original', { params: { docId, id: image.id } }, 2006, 'copy');
  await fails(page, 'extract_pages_dialog', { docId, pageIds: [pageId] }, 2006, 'copy');
  const margins = { top: 0, right: 0, bottom: 0, left: 0 };
  const grid = { docId, pageIds: [pageId], cols: 2, rows: 2, margins, labelSize: null };
  await fails(page, 'split_grid', { params: grid }, 2006, 'copy');
  await fails(page, 'batch_serial', { docId, total: 2, start: 1, step: 1 }, 2006, 'modify');
  const insert = { docId, baseVersion: version, at: 0 };
  await fails(page, 'insert_pages_dialog', insert, 2006, 'assemble');
  const settings = printSettings(PRINTER);
  const print = { params: { docId, pageIds: [pageId], settings, hidden: [] } };
  await fails(page, 'print_start', print, 2006, 'print');
}

/** 监听主进程发给界面的引擎事件，记下引擎重启后接回来的文档。 */
function watchRestores(page) {
  return page.evaluate(async () => {
    window.__restored = [];
    const handler = window.__TAURI_INTERNALS__.transformCallback((event) => {
      if (event.payload.method === 'engine.restored') window.__restored.push(event.payload.params);
    });
    await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', {
      event: 'engine-event',
      target: { kind: 'Any' },
      handler,
    });
  });
}

/** 数据目录里的文件（日志、恢复文件、设置、模板）都不能有密码。 */
function assertNoPasswordIn(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) {
      assertNoPasswordIn(file);
      continue;
    }
    const bytes = readFileSync(file);
    for (const password of [OWNER, USER]) {
      assert.ok(!bytes.includes(password), `${file} 里有密码`);
    }
  }
}

const results = {};
const started = Date.now();
try {
  let page = await start([locked, lowQuality, protectedDoc], scratch);
  const first = await documentNamed(page, '锁住.pdf');
  assert.deepEqual(first.permissions, LOCKED);
  await assertLocked(page, first);

  results.refused = true;

  // 套打底图不许复制：说是哪一份；不带 data.need，带了界面会给当前文档弹权限密码框
  await ok(page, 'overlay_pick_base');
  const cut = { page: 0, crop: [0, 0, 300, 400], scale: 1 };
  const overlay = await command(page, 'overlay_create', { cut });
  assert.equal(overlay.err?.code, 2006, JSON.stringify(overlay));
  assert.equal(overlay.err.message, '作者不允许复制“锁住.pdf”的内容');
  assert.equal(overlay.err.data, undefined);

  await fails(page, 'unlock_document', { docId: first.docId, password: 'wrong' }, 2003);
  const unlocked = await ok(page, 'unlock_document', { docId: first.docId, password: OWNER });
  assert.equal(unlocked.permissions, undefined);
  assert.equal((await documentNamed(page, '锁住.pdf')).permissions, undefined);
  await ok(page, ...(await draw(page, first.docId)));
  await ok(page, ...engine('doc.save', { docId: first.docId }));
  assert.ok(readFileSync(locked).includes('/Encrypt'), '存出来还要是加密的');
  results.unlocked = true;

  // 要密码的那一份：直接调命令用打开密码打开（界面上问密码的框不影响），打开密码解不开限制
  const [request] = await waitFor(
    '问打开密码',
    async () => {
      const waiting = await ok(page, 'pending_passwords');
      return waiting.length > 0 ? waiting : null;
    },
    15_000,
    100,
  );
  const second = await ok(page, 'open_with_password', { token: request.token, password: USER });
  assert.deepEqual(second.permissions, LOCKED);
  await fails(page, 'unlock_document', { docId: second.docId, password: USER }, 2003);
  await ok(page, 'unlock_document', { docId: second.docId, password: OWNER });
  // 改一处不存，等自动备份
  await ok(page, ...(await draw(page, second.docId)));
  await backedUp(protectedDoc);

  await watchRestores(page);
  const before = enginePid(app.pid);
  assert.ok(before, '找得到自己起的引擎进程');
  process.kill(before);
  const restored = await waitFor(
    '引擎重启后接回文档',
    () => page.evaluate(() => window.__restored[0]),
    20_000,
    200,
  );
  const byTitle = (title) => restored.docs.find((doc) => doc.title === title);
  for (const title of ['锁住.pdf', '要密码.pdf', '低质量.pdf']) {
    assert.ok(byTitle(title), `${title} 接回来了`);
  }
  assert.equal(byTitle('锁住.pdf').permissions, undefined, '解开过的再解一次');
  assert.equal(byTitle('要密码.pdf').permissions, undefined, '解开过的再解一次');
  assert.equal(byTitle('低质量.pdf').permissions.print, 'low');
  assert.equal(byTitle('要密码.pdf').unsaved, true, '没保存的修改还在');
  for (const title of ['锁住.pdf', '要密码.pdf']) {
    const { docId } = byTitle(title);
    await ok(page, ...(await draw(page, docId)));
    await ok(page, ...engine('doc.save', { docId }));
  }
  results.engineRestarted = true;

  // 解开过的另存为模板，从它新建的还是有限制的
  const lockedId = byTitle('锁住.pdf').docId;
  const template = await ok(page, 'store_template', {
    docId: lockedId,
    name: '锁住的模板',
    category: '',
  });
  const created = await ok(page, 'create_document', { templateId: template.id, blank: null });
  assert.deepEqual(created.permissions, LOCKED);
  await fails(page, ...(await draw(page, created.docId)), 2006, 'modify');
  await ok(page, ...engine('doc.close', { docId: created.docId }));
  results.template = true;

  // 只许低质量打印：界面说不按图像打也按图像打，不超过 150 dpi
  const printers = await ok(page, 'printers_list');
  if (printers.some((printer) => printer.name === PRINTER)) {
    const { docId } = byTitle('低质量.pdf');
    const { pageId } = await pageOf(page, docId);
    const params = { docId, pageIds: [pageId], settings: printSettings(PRINTER), hidden: [] };
    await ok(page, 'print_start', { params });
    results.lowQualityPrint = await assertLowQuality();
  } else {
    results.lowQualityPrint = 'skipped';
  }

  // 改一处不存，强制结束程序：崩溃恢复出来的还是有限制的
  const open = await ok(page, 'open_documents');
  await ok(page, ...(await draw(page, open.find((doc) => doc.title === '锁住.pdf').docId)));
  await backedUp(locked);
  await stop();
  page = await start([], scratch);
  const listed = await waitFor(
    '有可以恢复的文档',
    async () => {
      const found = await ok(page, 'recoverable_documents');
      return found.length > 0 ? found : null;
    },
    15_000,
    100,
  );
  const ids = listed.map((doc) => doc.id);
  const recovered = await ok(page, 'recover_documents', { ids });
  const restoredLocked = recovered.find((doc) => doc.title === '锁住.pdf');
  assert.deepEqual(restoredLocked.permissions, LOCKED);
  assert.equal(restoredLocked.unsaved, true, '没保存的修改还在');
  await fails(page, ...(await draw(page, restoredLocked.docId)), 2006, 'modify');
  await ok(page, 'unlock_document', { docId: restoredLocked.docId, password: OWNER });
  await ok(page, ...(await draw(page, restoredLocked.docId)));
  results.recovered = true;

  assertNoPasswordIn(join(scratch, 'data'));
  await stop();

  await uiFlows(join(scratch, 'ui'), results);
  assertNoPasswordIn(join(scratch, 'ui', 'data'));
  results.noPasswordOnDisk = true;

  console.log(JSON.stringify({ ...results, seconds: Math.round((Date.now() - started) / 1000) }));
} finally {
  await stop();
  await cleanUp(scratch);
}

/** 打印出来的文件里各张图片的像素宽；等文件写完。 */
function printedWidths() {
  return waitFor(
    '打印出来的文件',
    () => {
      if (!existsSync(printed)) return null;
      const text = readFileSync(printed).toString('latin1');
      if (!text.includes('%%EOF')) return null;
      return [...text.matchAll(/\/Width\s+(\d+)/g)].map((match) => Number(match[1]));
    },
    30_000,
    300,
  );
}

/**
 * 打出来的是按图像、不超过 150 dpi 的：页面宽 300 pt，150 dpi 是 625 个像素（样本自己的图片只有 2 个像素宽：按矢量
 * 打的话最宽的就是它）。返回最宽的一张。
 */
async function assertLowQuality() {
  const widths = await printedWidths();
  const widest = Math.max(0, ...widths);
  assert.ok(widest >= 600 && widest <= 626, `应该按图像打、不超过 150 dpi：${widths}`);
  return widest;
}

/** 换到标题是 `title` 的文档，等画布画好。 */
async function activate(page, title) {
  await page.waitForFunction(
    (name) => {
      const state = window.__magpdf?.store.getState();
      const id = state?.documentOrder.find((doc) => state.documents[doc].snapshot.name === name);
      if (!id) return false;
      state.activateDocument(id);
      return true;
    },
    title,
    { timeout: 15_000 },
  );
  await canvasIdle(page);
}

/** 第 1 页上那行字的中心在屏幕上的位置（CSS 像素）。 */
function textCenter(page) {
  return waitFor(
    '读到第 1 页的文字对象',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        const doc = state.documents[state.activeDocumentId];
        const text = doc?.snapshot.pages[0].objects.find((object) => object.type === 'text');
        const controller = window.__magpdf.controller();
        if (!text || !controller) return null;
        const view = controller.view;
        const scale = (view.zoom * 96) / 72;
        const pageRect = controller.pageLayout.pageRect(0);
        const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
        const { x, y, width, height } = text.bbox;
        return {
          x: canvas.left + (pageRect.x + x + width / 2 - view.x) * scale,
          y: canvas.top + (pageRect.y + y + height / 2 - view.y) * scale,
        };
      }),
    15_000,
    100,
  );
}

/** 第 1 页上那行字现在是什么。 */
async function lineText(page, docId) {
  const { pageId } = await pageOf(page, docId);
  const objects = await engineRequest(page, 'obj.list', { docId, pageId });
  const text = objects.find((object) => object.kind === 'text');
  return (await engineRequest(page, 'text.line', { docId, id: text.id })).text;
}

/**
 * 界面上的几条路：点提示条解锁、双击文字弹框接着改、Ctrl+P 弹框接着打印、只许低质量打印的照常打印。每条一份样本，
 * 免得互相解开；数据目录和前面分开。
 */
async function uiFlows(dir, results) {
  const files = [
    ['提示条.pdf', NOTHING],
    ['双击.pdf', NOTHING],
    ['打印.pdf', NOTHING],
    ['低质量打印.pdf', LOW_QUALITY],
  ].map(([name, permissions]) => {
    const file = join(work, name);
    writeFileSync(file, sample({ permissions }));
    return file;
  });
  const page = await start(files, dir);
  // 命令行给的几份挨个打开、开一份成一份当前文档：等最后一份开好了再换来换去
  await page.waitForFunction(
    (last) => {
      const state = window.__magpdf?.store.getState();
      return state?.documents[state.activeDocumentId]?.snapshot.name === last;
    },
    '低质量打印.pdf',
    { timeout: 15_000 },
  );
  const dialog = page.locator('dialog.mg-permission-password');
  const answer = async (password) => {
    await dialog.locator('input[type="password"]').fill(password);
    await dialog.locator('button[type="submit"]').click();
  };
  const unlockedNow = async (title) =>
    assert.equal((await documentNamed(page, title)).permissions, undefined, `${title} 解开了`);

  await activate(page, '提示条.pdf');
  const banner = page.locator('.mg-permission-banner:visible');
  await banner.locator('button').waitFor({ timeout: 10_000 });
  await page.screenshot({ path: join(shots, 'permissions-banner.png') });
  await banner.locator('button').click({ timeout: 10_000 });
  await answer('wrong');
  await waitFor(
    '说密码不对',
    async () =>
      (await dialog.locator('[role="alert"]').allTextContents()).join('') ===
      '权限密码不对，请重新输入',
    10_000,
  );
  await page.screenshot({ path: join(shots, 'permissions-wrong.png') });
  await answer(OWNER);
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  await banner.waitFor({ state: 'hidden', timeout: 5_000 });
  await unlockedNow('提示条.pdf');
  results.bannerUnlock = true;

  await activate(page, '双击.pdf');
  const center = await textCenter(page);
  await page.mouse.dblclick(center.x, center.y);
  await dialog.waitFor({ timeout: 5_000 });
  assert.match(await dialog.textContent(), /修改/);
  await answer(OWNER);
  const editor = page.locator('input.mg-canvas-text-edit');
  await editor.waitFor({ timeout: 10_000 });
  assert.equal(await editor.inputValue(), 'LOCKED');
  await editor.fill('OPENED');
  await editor.press('Enter');
  const { docId } = await documentNamed(page, '双击.pdf');
  await waitFor('改好的字', async () => (await lineText(page, docId)) === 'OPENED', 10_000, 100);
  results.doubleClickEdit = true;

  await activate(page, '打印.pdf');
  await page.keyboard.press('Control+p');
  await dialog.waitFor({ timeout: 5_000 });
  assert.match(await dialog.textContent(), /打印/);
  await answer(OWNER);
  const printDialog = page.locator('.mg-print-dialog');
  await printDialog.waitFor({ timeout: 10_000 });
  await unlockedNow('打印.pdf');
  assert.equal(await printDialog.locator('.mg-print-restricted').count(), 0);
  rmSync(printed, { force: true });
  if (await printFromDialog(page, printed)) {
    const widths = await printedWidths();
    assert.ok(Math.max(0, ...widths) < 600, `解开以后不再按图像打：${widths}`);
    results.printAfterUnlock = true;
  } else {
    results.printAfterUnlock = 'skipped';
  }

  await activate(page, '低质量打印.pdf');
  await page.keyboard.press('Control+p');
  await printDialog.waitFor({ timeout: 10_000 });
  assert.equal(await dialog.count(), 0, '低质量打印不用权限密码');
  assert.equal(await printDialog.locator('.mg-print-restricted').textContent(), LOW_NOTE);
  await page.screenshot({ path: join(shots, 'permissions-print.png') });
  rmSync(printed, { force: true });
  results.lowQualityDialog = (await printFromDialog(page, printed))
    ? await assertLowQuality()
    : 'skipped';
}

/** 等到 `doc` 有自动备份。 */
async function backedUp(doc) {
  const recoveryDir = join(scratch, 'data', 'local', 'recovery');
  const file = join(recoveryDir, `session-${app.pid}.json`);
  await waitFor(
    `${doc} 的自动备份`,
    () => {
      if (!existsSync(file)) return false;
      const entry = (JSON.parse(readFileSync(file, 'utf8')).docs ?? []).find(
        (other) => other.path === doc,
      );
      return entry?.snapshot && existsSync(entry.snapshot);
    },
    10_000,
    200,
  );
}
