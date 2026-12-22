/**
 * 端到端：套打（方案 10.6，《交互设计》6.7）。底图只在屏幕上显示、打印时不输出，这一条用系统自带的
 * Microsoft Print to PDF 真打一遍来核对：
 *   两页的 PDF（第 1 页是绿的，第 2 页是一张 200×100 mm 的“空白单据”：红框、红块，单据外面有一块蓝的）
 *   → 文件 > 新建套打模板… → 翻到第 2 页，四边裁到单据 → 量两点（核对量出来的数）→ 改成按实际宽度 210 mm 校正
 *   → 新建：一页 210×105 mm 的草稿，画面上有红、没有绿和蓝；底图锁定、点不中、删不掉；提示条、图层面板的“不打印”
 *   → 在格子里放一个文本 → 存储为模板 → 从这份模板新建（卡片上有“套打”标记）
 *   → 打印到文件 → 再开一个实例打开打出来的 PDF：有字，一点红都没有。
 * 然后换两种底图文件：一张没有写分辨率的 JPEG（提醒校正、默认按实际宽度，没填之前不能新建），一份根本不是图片也
 * 不是 PDF 的文件（弹提示框，什么也不建）。
 *
 * 选底图本来要弹系统对话框，这里用 MAGPDF_OVERLAY_BASE 直接指定文件；换底图就是把那个文件的内容换掉（引擎按内容
 * 认格式，不看扩展名）。打印到文件同 print.mjs，用 MAGPDF_PRINT_OUTPUT。机器上没有 Microsoft Print to PDF 时只跳过
 * 打印那一段。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/overlay.mjs。结果打印成一行 JSON，截图存到 tests/out/e2e/overlay-*.png。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  editSettled,
  engineDoc,
  engineRequest,
  engineTry,
  isRunning,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const PRINTER = 'Microsoft Print to PDF';
const MM = 72 / 25.4;
const A4 = { width: 210, height: 297 };
/** 单据在 A4 上的位置（mm，左上角为原点）。 */
const FORM = { x: 5, y: 10, width: 200, height: 100 };

/** A4 上从左上角量的一个矩形（mm）写成内容流里的 `re`。 */
const rect = (x, y, width, height) =>
  [x, A4.height - y - height, width, height].map((v) => (v * MM).toFixed(3)).join(' ') + ' re';

/** 两页 A4：第 1 页中间一块绿；第 2 页是单据（红框、单据里 (10,10) 起 50×10 mm 的红块），单据下面一块蓝。 */
function basePdf() {
  const pages = [
    `0 0.698 0 rg ${rect(50, 100, 100, 80)} f`,
    `1 0 0 RG 5 w ${rect(FORM.x + 2, FORM.y + 2, FORM.width - 4, FORM.height - 4)} S ` +
      `1 0 0 rg ${rect(FORM.x + 10, FORM.y + 10, 50, 10)} f ` +
      `0 0 1 rg ${rect(50, 150, 100, 80)} f`,
  ];
  const box = `[0 0 ${(A4.width * MM).toFixed(3)} ${(A4.height * MM).toFixed(3)}]`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + 2 * i} 0 R`).join(' ')}] /Count 2 >>`,
  ];
  pages.forEach((content, i) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Contents ${4 + 2 * i} 0 R /Resources << >> >>`,
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    );
  });
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => {
    const at = Buffer.byteLength(out);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

/** 一张 PNG 里红、绿、蓝、深色的像素各占多少。 */
const colorShares = (page, png) =>
  page.evaluate(async (png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const found = { red: 0, green: 0, blue: 0, dark: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      // 只要偏向一种颜色就算：抗锯齿的淡红边也不能漏
      if (r - Math.max(g, b) > 24) found.red += 1;
      else if (g - Math.max(r, b) > 24) found.green += 1;
      else if (b - Math.max(r, g) > 24) found.blue += 1;
      else if (r + g + b < 3 * 100) found.dark += 1;
    }
    const total = data.length / 4;
    return Object.fromEntries(Object.entries(found).map(([key, n]) => [key, n / total]));
  }, png);

/** 活动文档第 1 页在引擎里渲染的缩略图里各种颜色占多少。 */
async function pageColors(page) {
  const doc = await engineDoc(page);
  const thumb = await engineRequest(page, 'render.thumbnail', {
    docId: doc.docId,
    pageId: doc.pageIds[0],
    width: 800,
    height: 800,
  });
  return colorShares(page, thumb.png);
}

/** 活动文档：标题、各页尺寸（mm）、第 1 页的对象、选区。 */
const activeDocument = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    if (!doc) return null;
    return {
      name: doc.snapshot.name,
      count: state.documentOrder.length,
      sizes: doc.snapshot.pages.map((p) => [(p.width * 25.4) / 72, (p.height * 25.4) / 72]),
      objects: doc.snapshot.pages[0].objects.map((o) => ({
        id: o.id,
        name: o.name,
        kind: o.component?.kind ?? o.type,
        backdrop: o.backdrop === true,
        locked: o.locked,
        pickable: o.pickable,
      })),
      selection: [...doc.selection],
      status: state.statusMessage?.text ?? null,
    };
  });

/** 第 `count` 份文档打开、第 1 页的对象取来之后返回它。 */
const openedDocument = (page, count) =>
  waitFor(
    `第 ${count} 份文档打开，对象列表回来`,
    async () => {
      const doc = await activeDocument(page);
      return doc && doc.count === count && doc.objects.length > 0 ? doc : null;
    },
    20_000,
  );

const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;

function assertBackdrop(doc, size, what) {
  assert.equal(doc.sizes.length, 1, `${what}：一页`);
  assert.ok(
    near(doc.sizes[0][0], size[0], 0.02) && near(doc.sizes[0][1], size[1], 0.02),
    `${what}：页面 ${doc.sizes[0]} mm，应当是 ${size} mm`,
  );
  const [bottom] = doc.objects;
  assert.deepEqual(
    { ...bottom, id: null },
    {
      id: null,
      name: '套打底图',
      kind: bottom.kind,
      backdrop: true,
      locked: true,
      pickable: false,
    },
    `${what}：最下面是底图，锁定、点不中`,
  );
}

/** 点“文件”菜单里的一项。 */
async function fileMenu(page, label) {
  await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: label }),
    })
    .click();
}

/** 文件 > 新建套打模板…，等对话框出来。 */
async function openOverlayDialog(page) {
  await fileMenu(page, '新建套打模板…');
  const dialog = page.locator('dialog.mg-overlay-dialog');
  await dialog.waitFor({ timeout: 15_000 });
  return dialog;
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const base = join(scratch, '空白单据.pdf');
const printed = join(scratch, '打出来的.pdf');
writeFileSync(base, basePdf(), 'latin1');
let scratch2;
let hasPrinter = true;
const summary = {};

async function main() {
  const { app, port } = await launchApp(appBin, [], {
    scratch,
    env: { MAGPDF_OVERLAY_BASE: base, MAGPDF_PRINT_OUTPUT: printed },
  });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    const problems = [];
    page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);

    // 1. 没开文档也能新建套打模板。翻到第 2 页，四边裁到单据
    let dialog = await openOverlayDialog(page);
    const create = () => dialog.getByRole('button', { name: '新建', exact: true });
    const result = () => dialog.locator('.mg-overlay-result p').first().textContent();
    assert.equal(await dialog.locator('.mg-overlay-file-name').textContent(), '空白单据.pdf');
    assert.equal(await result(), '新文档的页面：210.0 × 297.0 mm');
    assert.equal(await dialog.locator('.mg-overlay-warning').count(), 0, 'PDF 的尺寸不是猜的');
    const image = dialog.locator('.mg-overlay-image');
    const firstPage = await image.getAttribute('src');
    await dialog.getByRole('button', { name: '下一页' }).click();
    await waitFor(
      '换成第 2 页',
      async () => (await image.getAttribute('src')) !== firstPage,
      15_000,
    );
    const insets = {
      left: FORM.x,
      top: FORM.y,
      right: A4.width - FORM.x - FORM.width,
      bottom: A4.height - FORM.y - FORM.height,
    };
    for (const [side, value] of Object.entries(insets)) {
      await dialog.locator(`input[data-side="${side}"]`).fill(String(value));
    }
    assert.equal(await result(), '新文档的页面：200.0 × 100.0 mm');
    await page.screenshot({ path: join(shots, 'overlay-crop.png') });

    // 2. 量两点：红块的左右两端隔 50 mm。点歪一个像素大约差 0.5 mm
    await dialog.getByRole('radio', { name: '量两点' }).check();
    assert.equal(await dialog.getByRole('radio', { name: '按两点的实际距离' }).isChecked(), true);
    assert.equal(await create().isDisabled(), true, '还没点两个点，不能新建');
    const stage = await dialog.locator('.mg-overlay-stage').boundingBox();
    const perMm = stage.width / A4.width;
    for (const x of [FORM.x + 10, FORM.x + 60]) {
      await page.mouse.click(stage.x + x * perMm, stage.y + (FORM.y + 15) * perMm);
    }
    const measured = Number(
      /([\d.]+) mm/.exec(await dialog.locator('.mg-overlay-measured').textContent())[1],
    );
    assert.ok(near(measured, 50, 1.5), `量得 ${measured} mm，应当在 50 mm 上下`);
    await dialog.getByLabel('两点的实际距离（mm）').fill(String(measured * 2));
    assert.match(await result(), /^新文档的页面：400\.0 × 200\.0 mm（放大到 200\.0%）$/);
    await page.screenshot({ path: join(shots, 'overlay-measure.png') });
    summary.measured = measured;

    // 3. 改成按单据的实际宽度校正：210 mm，放大到 105%。新建
    await dialog.getByLabel('单据的实际宽度（mm）').fill('210');
    assert.equal(await result(), '新文档的页面：210.0 × 105.0 mm（放大到 105.0%）');
    await create().click();
    await dialog.waitFor({ state: 'detached', timeout: 30_000 });
    let doc = await openedDocument(page, 1);
    assert.match(doc.name, /^未命名-\d+\.pdf$/);
    assertBackdrop(doc, [210, 105], '新建的套打文档');
    assert.equal(doc.objects.length, 1, '页面上只有底图');
    assert.match(doc.status, /^底图只显示、不打印。/);
    await parkMouse(page);
    await tilesSettled(page, 1);
    const shown = await pageColors(page);
    summary.shown = shown;
    // 红块 50×10、框线 1.76 mm，约占页面的 2.5% 加 4%
    assert.ok(shown.red > 0.04, `屏幕上看得见底图：红色占 ${shown.red}`);
    assert.equal(shown.green, 0, '没有第 1 页的绿块');
    assert.equal(shown.blue, 0, '裁掉了单据外面的蓝块');

    // 4. 底图：提示条、图层面板的标记；点不中、全选不到、删不掉
    const banner = page.locator('.mg-doc-banner', { hasText: '底图只用于对位，不会打印。' });
    await banner.waitFor({ timeout: 5_000 });
    await page.locator('.dv-tab', { hasText: '图层' }).click();
    await page
      .locator('.mg-layer-badge', { hasText: '不打印' })
      .waitFor({ state: 'visible', timeout: 5_000 });
    await page.screenshot({ path: join(shots, 'overlay-created.png') });
    const onPage = (x, y) => pageToScreen(page, x * MM, y * MM);
    const block = await onPage(35 * 1.05, 15 * 1.05);
    await page.mouse.click(block.x, block.y);
    assert.deepEqual((await activeDocument(page)).selection, [], '点红块：什么也没选中');
    await page.keyboard.press('Control+a');
    assert.deepEqual((await activeDocument(page)).selection, [], '全选不包括底图');
    let engine = await engineDoc(page);
    const [backdrop] = await engineRequest(page, 'obj.list', {
      docId: engine.docId,
      pageId: engine.pageIds[0],
    });
    assert.equal(backdrop.backdrop, true);
    const refused = await engineTry(page, 'edit.delete', {
      docId: engine.docId,
      baseVersion: engine.version,
      ids: [backdrop.id],
    });
    assert.equal(refused.err?.code, 3003, `删底图应当报“对象已锁定”：${JSON.stringify(refused)}`);
    assert.equal((await engineDoc(page)).version, engine.version, '文档没有变');

    // 5. 在格子里放一个文本，改成大一点的字（打印出来好认）
    await page.locator('.dv-tab', { hasText: '组件' }).click();
    await page.locator('.mg-comp-item:not([disabled])', { hasText: '文本' }).first().click();
    const spot = await onPage(80, 50);
    await page.mouse.click(spot.x, spot.y);
    await editSettled(page, 1, '放文本');
    const content = page.locator('#mg-comp-content');
    await content.fill('SHIPPER 套打 123');
    await content.press('Control+Enter');
    await editSettled(page, 2, '改内容');
    doc = await activeDocument(page);
    assert.deepEqual(doc.objects.map((o) => o.kind).slice(1), ['text'], '底图上面多了一个文本组件');
    assertBackdrop(doc, [210, 105], '放了文本之后');
    await tilesSettled(page, 1);

    // 6. 存储为模板，再从它新建：卡片上有“套打”，新文档里底图还在、还是锁定的
    await fileMenu(page, '存储为模板…');
    const store = page.locator('dialog', { has: page.locator('.mg-template-fields') });
    await store.waitFor({ timeout: 10_000 });
    await store.locator('.mg-template-fields input').first().fill('提单套打');
    await store.locator('button[type="submit"]').click();
    await store.waitFor({ state: 'detached', timeout: 20_000 });
    await page.keyboard.press('Control+n');
    const fresh = page.locator('dialog.mg-new-dialog');
    await fresh.waitFor({ timeout: 10_000 });
    await fresh.locator('label.mg-new-group', { hasText: '我的模板' }).click();
    const card = fresh.locator('.mg-template-card', { hasText: '提单套打' });
    await card.waitFor({ timeout: 15_000 });
    assert.equal(await card.locator('.mg-template-tag').textContent(), '套打');
    await page.screenshot({ path: join(shots, 'overlay-template.png') });
    await card.click();
    await fresh.getByRole('button', { name: '新建', exact: true }).click();
    await fresh.waitFor({ state: 'detached', timeout: 20_000 });
    doc = await openedDocument(page, 2);
    assertBackdrop(doc, [210, 105], '从套打模板新建的文档');
    assert.deepEqual(doc.objects.map((o) => o.kind).slice(1), ['text']);
    assert.equal(doc.status, '已从套打模板“提单套打”新建。底图只显示、不打印。');
    await tilesSettled(page, 1);
    const reopened = await pageColors(page);
    assert.ok(
      reopened.red > 0.04 && reopened.dark > 0,
      `底图和文字都在：${JSON.stringify(reopened)}`,
    );

    // 7. 打印到文件：预览里就没有红
    await printToFile(page);

    // 8. 没有写分辨率的 JPEG：提醒校正，默认按实际宽度，没填不能新建；填 120 mm，得到 120×60 mm
    const jpeg = await page.evaluate(async () => {
      const canvas = new OffscreenCanvas(1200, 600);
      const context = canvas.getContext('2d');
      context.fillStyle = '#fff';
      context.fillRect(0, 0, 1200, 600);
      context.fillStyle = '#f00';
      context.fillRect(100, 100, 400, 200);
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
      let text = '';
      for (const byte of new Uint8Array(await blob.arrayBuffer()))
        text += String.fromCharCode(byte);
      return btoa(text);
    });
    writeFileSync(base, Buffer.from(jpeg, 'base64'));
    dialog = await openOverlayDialog(page);
    assert.match(await dialog.locator('.mg-overlay-warning').textContent(), /没有写分辨率/);
    assert.equal(await dialog.getByRole('radio', { name: '按单据的实际宽度' }).isChecked(), true);
    assert.equal(await create().isDisabled(), true);
    await dialog.getByLabel('单据的实际宽度（mm）').fill('120');
    assert.match(await result(), /^新文档的页面：120\.0 × 60\.0 mm（缩小到 /);
    await page.screenshot({ path: join(shots, 'overlay-jpeg.png') });
    await create().click();
    await dialog.waitFor({ state: 'detached', timeout: 30_000 });
    doc = await openedDocument(page, 3);
    assertBackdrop(doc, [120, 60], 'JPEG 底图');
    await tilesSettled(page, 1);
    const photo = await pageColors(page);
    assert.ok(near(photo.red, 80_000 / 720_000, 0.01), `红块占九分之一：${photo.red}`);

    // 9. 不认识的文件：弹提示框，不开对话框、不新建
    writeFileSync(base, '这不是图片也不是 PDF');
    await fileMenu(page, '新建套打模板…');
    const notice = page.locator('.mg-notice .mg-notice-message');
    await notice.waitFor({ timeout: 15_000 });
    summary.refusedFile = await notice.textContent();
    assert.match(summary.refusedFile, /底图要选 PDF、JPEG 或 PNG 文件/);
    assert.equal(await page.locator('dialog.mg-overlay-dialog').count(), 0);
    await page.locator('.mg-notice button').first().click();
    assert.equal((await activeDocument(page)).count, 3, '没有多出文档');
    engine = await engineDoc(page);
    assert.equal(engine.pageIds.length, 1);
    assert.deepEqual(problems, [], '页面里没有抛异常');
  } catch (error) {
    // 失败时留一张当时的样子
    await browser
      ?.contexts()[0]
      ?.pages()[0]
      ?.screenshot({ path: join(shots, 'overlay-failure.png') })
      .catch(() => undefined);
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    if (isRunning(app.pid)) app.kill();
    await sleep(500);
  }
}

/** 打印活动文档到 `printed`；没有这台打印机时跳过，`hasPrinter` 变成假。 */
async function printToFile(page) {
  await fileMenu(page, '打印…');
  const dialog = page.locator('.mg-print-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  const printers = dialog.locator('select').first();
  await waitFor(
    '打印机列表有了',
    async () => (await printers.locator('option').count()) > 0,
    10_000,
  );
  const names = await printers.locator('option').allTextContents();
  if (!names.some((name) => name.includes(PRINTER))) {
    hasPrinter = false;
    console.log(`跳过打印：这台机器上没有 ${PRINTER}`);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
    return;
  }
  await printers.selectOption(PRINTER);
  const preview = dialog.locator('.mg-print-sheet img');
  const colors = await waitFor(
    '预览里有字',
    async () => {
      if ((await dialog.locator('.mg-print-stale').count()) > 0) return null;
      const src = (await preview.count()) > 0 ? await preview.getAttribute('src') : null;
      if (!src?.startsWith('data:image/png;base64,')) return null;
      const found = await colorShares(page, src.slice('data:image/png;base64,'.length));
      return found.dark > 0 ? found : null;
    },
    20_000,
    100,
  );
  summary.preview = colors;
  assert.equal(colors.red, 0, '打印预览里没有底图');
  await page.screenshot({ path: join(shots, 'overlay-print.png') });
  await waitFor(
    '条码检查查完',
    async () =>
      (await dialog.locator('.mg-print-check-headline').allTextContents()).join('') ===
      '没有找到条码。',
    60_000,
    100,
  );
  await dialog.locator('button[type="submit"]').click();
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  let last = -1;
  await waitFor(
    '输出文件写完',
    async () => {
      if (!existsSync(printed)) return null;
      const size = statSync(printed).size;
      if (size > 0 && size === last) return size;
      last = size;
      await sleep(400);
      return null;
    },
    30_000,
    200,
  );
}

/** 打出来的 PDF 再开一个实例打开：有字，没有一个红像素。 */
async function checkPrinted() {
  scratch2 = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  const { app, port } = await launchApp(appBin, [printed], { scratch: scratch2 });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    const colors = await pageColors(page);
    summary.printed = colors;
    await page.screenshot({ path: join(shots, 'overlay-printed.png') });
    assert.ok(colors.dark > 0, '打出来有字');
    assert.equal(colors.red, 0, '打出来没有底图');
  } finally {
    await browser?.close().catch(() => undefined);
    if (isRunning(app.pid)) app.kill();
    await sleep(500);
  }
}

try {
  await main();
  if (hasPrinter) await checkPrinted();
  console.log(JSON.stringify(summary));
  console.log('套打底图：通过');
} finally {
  await cleanUp(scratch);
  if (scratch2) await cleanUp(scratch2);
}
