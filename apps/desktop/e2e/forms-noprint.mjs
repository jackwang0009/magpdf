/**
 * 端到端：表单域里填的内容在屏幕上看得见；把对象设为不打印（《交互设计》2.7、方案 10.6）。
 *   一页 A4（红块、一行黑字、一个填了绿字的表单域，域没有外观流）→ 画布、缩略图里有绿字，文档没有变成改过的
 *   → 打印对话框的“内容”三项：文档和批注（红、绿都有）、仅文档（没有绿）、仅表单域内容（只有绿）
 *   → 选中红块，「对象 > 设为不打印」：画布上还在，图层面板带“不打印”；预览里没有红色，下面写“有 1 个设为不打印的
 *   对象”；打印到 PDF → 撤销、重做 → 保存 → 另开实例：标记还在，预览里照样没有红色；打出来的文件里没有红色、有绿字
 *   → 「恢复打印」再保存：文件里不剩我们的图层。
 *
 * 打印只用系统自带的 Microsoft Print to PDF（MAGPDF_PRINT_OUTPUT 指定输出文件）；没有它时打印那一遍跳过（打印一行
 * 说明），别的照测。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/forms-noprint.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  pageColors,
  pageToScreen,
  parkMouse,
  printFromDialog,
  repo,
  runMenu,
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

/** 表单域在页面上的位置（PDF 坐标：左、下、右、上）。 */
const FIELD = [320, 540, 540, 600];
const PAGE_HEIGHT = 841.89;

function formPdf() {
  const content = [
    '1 0 0 rg 80 520 180 140 re f',
    '0 0 0 rg BT /F1 24 Tf 80 440 Td (FORM AND NO PRINT) Tj ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] ' +
      '/DR << /Font << /Helv 5 0 R >> >> /DA (/Helv 0 Tf 0 g) >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 ${PAGE_HEIGHT}] /Contents 4 0 R ` +
      '/Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /Annot /Subtype /Widget /FT /Tx /T (booking) /V (BKG 12345) /F 4 /P 3 0 R ` +
      `/Rect [${FIELD.join(' ')}] /DA (/Helv 32 Tf 0 0.6 0 rg) >>`,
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
      ({ id, type, noPrint }) => ({ id, type, noPrint: noPrint === true }),
    );
  });

/** 画布上页面的一块（PDF 坐标：左、下、右、上）里各种颜色的占比。 */
async function canvasColors(page, [left, bottom, right, top]) {
  await canvasIdle(page);
  const from = await pageToScreen(page, left, PAGE_HEIGHT - top);
  const to = await pageToScreen(page, right, PAGE_HEIGHT - bottom);
  const clip = { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y };
  return colorShares(page, (await page.screenshot({ clip })).toString('base64'));
}

/** 等预览按现在的设置画好（不是压暗着的旧图），返回里面各种颜色的占比。 */
function previewColors(page) {
  const dialog = page.locator('.mg-print-dialog');
  const image = dialog.locator('.mg-print-sheet img');
  return waitFor(
    '预览画好',
    async () => {
      if ((await dialog.locator('.mg-print-stale').count()) > 0) return null;
      const src = (await image.count()) > 0 ? await image.getAttribute('src') : null;
      if (!src?.startsWith('data:image/png;base64,')) return null;
      return colorShares(page, src.slice('data:image/png;base64,'.length));
    },
    20_000,
    100,
  );
}

/** 打开打印对话框，看一眼预览（`look` 可以接着动对话框），再关掉。 */
async function withPreview(page, look) {
  await page.keyboard.press('Control+p');
  const dialog = page.locator('.mg-print-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  await look(dialog, await previewColors(page));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
}

function assertColors(colors, want, what) {
  for (const [name, present] of Object.entries(want)) {
    const ok = present ? colors[name] > 0.0005 : colors[name] < 0.0001;
    assert.ok(ok, `${what}：${present ? '应该有' : '不该有'}${name}：${JSON.stringify(colors)}`);
  }
}

const selectRed = async (page) => {
  const [red] = await pageObjects(page);
  await page.locator('.dv-tab', { hasText: '图层' }).click();
  await page.locator('.mg-layers li').last().locator('button.mg-layer').click();
  await waitFor(
    '红块选中了',
    async () => (await documentState(page)).selection.join() === red.id,
    5_000,
  );
};
const redMarked = async (page) => (await pageObjects(page))[0].noPrint;

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const spare = [];
const pdf = join(scratch, '表单.pdf');
writeFileSync(pdf, formPdf(), 'latin1');
const output = join(scratch, '打印输出.pdf');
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
    await waitFor('第 1 页的对象列出来', async () => (await pageObjects(page)).length > 0, 10_000);
    return await run(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

await withApp(pdf, { MAGPDF_PRINT_OUTPUT: output }, async (page) => {
  // 1. 屏幕上看得见表单域里填的字，文档没有变成改过的
  const opened = await documentState(page);
  assertColors(await canvasColors(page, FIELD), { green: true }, '画布上的表单域');
  assertColors(await pageColors(page), { red: true, green: true, dark: true }, '缩略图');
  assert.equal((await pageObjects(page)).length, 2, '表单域不算页面上的对象');
  await page.screenshot({ path: join(shots, 'forms-screen.png') });

  // 2. 打印对话框的“内容”
  await withPreview(page, async (dialog, colors) => {
    assertColors(colors, { red: true, green: true, dark: true }, '文档和批注');
    const content = dialog.getByLabel('内容', { exact: true });
    await content.selectOption({ label: '仅文档' });
    assertColors(await previewColors(page), { red: true, green: false, dark: true }, '仅文档');
    await content.selectOption({ label: '仅表单域内容' });
    assertColors(
      await previewColors(page),
      { red: false, green: true, dark: false },
      '仅表单域内容',
    );
    await page.screenshot({ path: join(shots, 'forms-only.png') });
  });

  // 3. 红块设为不打印：画布上还在，图层面板带标签，预览里没有
  await selectRed(page);
  await runMenu(page, '对象', '设为不打印');
  await editSettled(page, opened.version + 1, '设为不打印');
  await waitFor('红块记着不打印', () => redMarked(page), 5_000);
  const row = page.locator('.mg-layers li').last();
  assert.match(await row.textContent(), /不打印/, '图层面板带“不打印”');
  assertColors(await canvasColors(page, [80, 520, 260, 660]), { red: true }, '画布上的红块');
  await withPreview(page, async (dialog, colors) => {
    assertColors(colors, { red: false, green: true, dark: true }, '设为不打印以后的预览');
    assert.match(await dialog.textContent(), /有 1 个设为不打印的对象/);
    await page.screenshot({ path: join(shots, 'noprint-preview.png') });
  });

  // 4. 撤销、重做
  await page.keyboard.press('Control+z');
  await waitFor('撤销以后照常打印', async () => !(await redMarked(page)), 5_000);
  await withPreview(page, async (_, colors) => {
    assertColors(colors, { red: true, green: true }, '撤销以后的预览');
  });
  await page.keyboard.press('Control+Shift+z');
  await waitFor('重做以后又不打印', () => redMarked(page), 5_000);

  // 5. 真的打一遍
  await page.keyboard.press('Control+p');
  const status = await watchStatus(page);
  if (await printFromDialog(page, output, { paper: 'A4' })) {
    await waitFor(
      '状态栏说打好了',
      async () => (await status()).some(({ text }) => text === '已打印到“打印输出.pdf”，共 1 页'),
      30_000,
      100,
    );
    summary.printed = true;
  } else {
    summary.skipped = '这台机器上没有 Microsoft Print to PDF，打印那一遍没跑';
  }

  // 6. 保存
  await page.keyboard.press('Control+s');
  await waitFor(
    '存好了',
    async () => (await status()).some(({ text }) => text.startsWith('已保存“表单.pdf”')),
    30_000,
  );
});
assert.ok(readFileSync(pdf).includes('MagPDFNoPrint'), '存下来的文件里有不打印的图层');

// 7. 打出来的文件：没有红色，有表单里的绿字
if (existsSync(output)) {
  summary.output = await withApp(output, {}, pageColors);
  assertColors(summary.output, { red: false, green: true, dark: true }, '打出来的文件');
}

// 8. 重开：标记、表单域都在；改回照常打印再存，图层清干净
await withApp(pdf, {}, async (page) => {
  assert.ok(await redMarked(page), '重开以后还是不打印');
  assertColors(await pageColors(page), { red: true, green: true }, '重开以后的缩略图');
  await withPreview(page, async (_, colors) => {
    assertColors(colors, { red: false, green: true, dark: true }, '重开以后的预览');
  });
  await selectRed(page);
  const status = await watchStatus(page);
  await runMenu(page, '对象', '恢复打印');
  await waitFor('恢复打印了', async () => !(await redMarked(page)), 5_000);
  await withPreview(page, async (_, colors) => {
    assertColors(colors, { red: true, green: true }, '恢复打印以后的预览');
  });
  await page.keyboard.press('Control+s');
  await waitFor(
    '又存好了',
    async () => (await status()).some(({ text }) => text.startsWith('已保存“表单.pdf”')),
    30_000,
  );
});
summary.reverted = await withApp(pdf, {}, async (page) => {
  assert.ok(!(await redMarked(page)), '重开以后照常打印');
  let colors;
  await withPreview(page, async (_, seen) => {
    colors = seen;
  });
  assertColors(colors, { red: true, green: true, dark: true }, '改回以后重开的预览');
  return colors;
});

console.log(JSON.stringify(summary));
for (const dir of [scratch, ...spare]) await cleanUp(dir);
