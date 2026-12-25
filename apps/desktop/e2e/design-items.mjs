/**
 * 端到端：混合模式、PDF 图层行、Code 128 的可读文字、带无障碍标签的提示（《交互设计》5.2、5.3）。
 *   一页 A4（蓝块，上面叠一半的黄块，黄块在名叫“底纹”的 PDF 图层里，文件带无障碍标签）→ 图层面板有“底纹”一行，信息
 *   面板写着图层名 → 选中黄块，属性面板的混合模式改成正片叠底：叠着的一块变黑，撤销变回来，重做 → 放一个 Code 128，
 *   勾“显示可读文字”：条码下面多出字 → 保存：第一次存提醒标签可能不完整，第二次存不再提 → 另开实例：混合模式、图层、
 *   可读文字都在。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/design-items.mjs
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  colorShares,
  connect,
  documentState,
  editSettled,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  runMenu,
  sleep,
  tilesSettled,
  viewPageAt,
  waitFor,
  watchStatus,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const PAGE_HEIGHT = 841.89;

function samplePdf() {
  const content = '0 0 1 rg 100 600 160 120 re f\n/OC /L1 BDC\n1 1 0 rg 180 600 160 120 re f\nEMC';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /MarkInfo << /Marked true >> /StructTreeRoot 6 0 R ' +
      '/OCProperties << /OCGs [5 0 R] /D << /Order [5 0 R] /ON [5 0 R] >> >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 ${PAGE_HEIGHT}] /Contents 4 0 R ` +
      '/Resources << /Properties << /L1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /OCG /Name <FEFF5E957EB9> >>',
    '<< /Type /StructTreeRoot /K [] >>',
  ];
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

/** 第 1 页的对象（从底到顶）。 */
const pageObjects = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[0].objects.map(
      ({ id, type, layer, bbox, component }) => ({ id, type, layer, bbox, component }),
    );
  });

/** 画布上页面的一块（页面坐标，pt，左上角为原点：左、上、右、下）里各种颜色的占比。 */
async function canvasColors(page, [left, top, right, bottom]) {
  await parkMouse(page);
  await canvasIdle(page);
  const from = await pageToScreen(page, left, top);
  const to = await pageToScreen(page, right, bottom);
  const clip = { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y };
  return colorShares(page, (await page.screenshot({ clip })).toString('base64'));
}

/** 蓝块、黄块叠着的那一块，四边往里收，不碰选框。 */
const OVERLAP = [190, PAGE_HEIGHT - 700, 250, PAGE_HEIGHT - 620];
/** 叠着的地方黑了没有：黄乘蓝是黑。 */
const overlapDark = async (page) => (await canvasColors(page, OVERLAP)).dark > 0.95;

const tab = (page, name) => page.locator('.dv-tab', { hasText: name }).click();
const layerRow = (page) => page.locator('.mg-layers li', { hasText: '底纹' }).first();
const blendSelect = (page) => page.getByLabel('混合模式', { exact: true });

async function select(page, id, what) {
  await page.evaluate((id) => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, [id]);
  }, id);
  await waitFor(
    `${what}选中了`,
    async () => (await documentState(page)).selection.join() === id,
    5_000,
  );
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const spare = [];
const pdf = join(scratch, '小项.pdf');
writeFileSync(pdf, samplePdf(), 'latin1');

/** 起一个实例打开 `pdf`，等画好、对象列出来了做 `run`，做完关掉。 */
async function withApp(run) {
  const dir = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  spare.push(dir);
  const { app, port } = await launchApp(appBin, [pdf], { scratch: dir });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    await waitFor('对象列出来', async () => (await pageObjects(page)).length >= 2, 10_000);
    return await run(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

const summary = {};
await withApp(async (page) => {
  const status = await watchStatus(page);
  const said = async (text) => (await status()).filter((message) => message.text === text).length;
  const [blue, yellow] = await pageObjects(page);

  // 1. PDF 图层：图层面板有一行，信息面板写着名字
  assert.equal(blue.layer, undefined, '蓝块不在图层里');
  assert.equal(yellow.layer, '底纹');
  await tab(page, '图层');
  await layerRow(page).waitFor({ timeout: 5_000 });
  await page.screenshot({ path: join(shots, 'design-layer-row.png') });

  // 2. 混合模式：属性面板改，画面跟着变，撤销、重做
  await select(page, yellow.id, '黄块');
  await tab(page, '属性');
  await blendSelect(page).waitFor({ timeout: 5_000 });
  assert.equal(await blendSelect(page).inputValue(), 'normal');
  assert.ok(!(await overlapDark(page)), '改之前黄块盖住蓝块');
  await blendSelect(page).selectOption({ label: '正片叠底' });
  await editSettled(page, 1, '改混合模式');
  assert.ok(await overlapDark(page), '正片叠底以后叠着的地方是黑的');
  await page.screenshot({ path: join(shots, 'design-blend.png') });
  await page.keyboard.press('Control+z');
  await waitFor(
    '撤销以后是正常',
    async () => (await blendSelect(page).inputValue()) === 'normal',
    5_000,
  );
  assert.ok(!(await overlapDark(page)), '撤销以后黄块又盖住蓝块');
  await page.keyboard.press('Control+Shift+z');
  await waitFor(
    '重做以后是正片叠底',
    async () => (await blendSelect(page).inputValue()) === 'multiply',
    5_000,
  );

  // 3. Code 128 的可读文字
  const at = await pageToScreen(page, 100, 300);
  await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
  await page.mouse.click(at.x, at.y);
  const barcode = async () => (await pageObjects(page)).find((object) => object.component);
  const plain = await waitFor('条码放好了', barcode, 10_000);
  // 字只有 7 pt，放大了看
  await viewPageAt(page, 2, { x: 180, y: 320 });
  const below = [plain.bbox.x, plain.bbox.y + 37, plain.bbox.x + plain.bbox.width, 0];
  below[3] = below[1] + 9;
  assert.equal((await canvasColors(page, below)).dark, 0, '不勾时条码下面没有字');
  await page.getByRole('checkbox', { name: '显示可读文字' }).check();
  const labelled = await waitFor(
    '条码带上字，外框高了',
    async () => {
      const now = await barcode();
      return now && now.bbox.height > plain.bbox.height + 5 ? now : null;
    },
    10_000,
  );
  assert.equal(labelled.component.values.extra?.showText, true);
  summary.text = (await canvasColors(page, below)).dark;
  assert.ok(summary.text > 0.02, `条码下面应该有字：${summary.text}`);
  await page.screenshot({ path: join(shots, 'design-code128-text.png') });

  // 4. 带无障碍标签：改过以后第一次存提一句，再存不提
  const saved = '已保存“小项.pdf”';
  await page.keyboard.press('Control+s');
  await waitFor(
    '存好了，说了标签的事',
    async () => (await said(`${saved}。这份文档带无障碍标签，改动过的地方标签可能不完整`)) === 1,
    30_000,
  );
  await select(page, blue.id, '蓝块');
  const { version } = await documentState(page);
  await page.keyboard.press('ArrowDown');
  await editSettled(page, version + 1, '挪蓝块');
  await page.keyboard.press('Control+s');
  await waitFor('又存好了', async () => (await said(saved)) === 1, 30_000);
});

await withApp(async (page) => {
  const objects = await pageObjects(page);
  assert.equal(objects.length, 3, '重开以后还是三个对象');
  const yellow = objects.find((object) => object.layer === '底纹');
  assert.ok(yellow, `图层还在：${JSON.stringify(objects)}`);
  const barcode = objects.find((object) => object.component);
  assert.equal(barcode?.component.values.extra?.showText, true, '可读文字还在');
  assert.ok(await overlapDark(page), '重开以后叠着的地方还是黑的');
  await select(page, yellow.id, '黄块');
  await tab(page, '属性');
  await waitFor(
    '混合模式还是正片叠底',
    async () => (await blendSelect(page).inputValue()) === 'multiply',
    5_000,
  );
  // 信息面板写着所在的图层
  await runMenu(page, '窗口', '信息');
  const info = page.locator('.mg-info');
  await info.waitFor({ timeout: 5_000 });
  await waitFor('信息面板写着图层', async () => /图层\s*底纹/.test(await info.innerText()), 5_000);
  await page.screenshot({ path: join(shots, 'design-info-layer.png') });
});

console.log(JSON.stringify(summary));
for (const dir of [scratch, ...spare]) await cleanUp(dir);
