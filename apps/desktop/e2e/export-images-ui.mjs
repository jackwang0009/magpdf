/**
 * 端到端：导出为图片的界面（《交互设计》6.12）。存到哪里用 MAGPDF_EXPORT_OUTPUT 指定，不弹系统对话框。
 *   1. 三页 288×144 pt → 文件 > 导出为图片…，页码写 1,3、PNG、150 dpi → 状态栏“已导出 2 张图”，后面有
 *      “打开文件夹”（不点它，会弹资源管理器窗口）→ 两个文件是 600×300 像素，中间是那一页的颜色、角上白；
 *   2. 一页红块、蓝块 → 在红块上右键 > 导出为图片… → 对话框写选中的 1 个对象、背景透明、约多少像素 → 图只有
 *      红块那么大（四边多 1 像素），四角透明；
 *   3. 同一页：图层面板藏起蓝块 → 整页导出，上次的 PNG、150 dpi 还在，写着有 1 个隐藏的对象不会导出 → 图里
 *      有红块、没有蓝块。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/export-images-ui.mjs
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  colorShares,
  connect,
  documentState,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  vectorPdf,
  waitFor,
  watchStatus,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 288×144 pt：150 dpi 是 600×300 像素。 */
const SIZE = { width: 101.6, height: 50.8 };
const block = (rgb) => `${rgb} rg 72 36 144 72 re f`;
const threePages = vectorPdf(SIZE, [block('1 0 0'), block('0 1 0'), block('0 0 1')]);
/** 左边红块、右边蓝块（y 从下往上），各 96×48 pt。 */
const twoBlocks = vectorPdf(SIZE, ['1 0 0 rg 25 47 96 48 re f\n0 0 1 rg 165 47 96 48 re f']);

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const spare = [];
const three = join(scratch, '三页.pdf');
const two = join(scratch, '色块.pdf');
writeFileSync(three, threePages, 'latin1');
writeFileSync(two, twoBlocks, 'latin1');
const folder = join(scratch, '导出');
mkdirSync(folder);
const single = join(scratch, '选中.png');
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

/** PNG 文件头：宽、高、颜色类型；最后一块要是 IEND（写完整了）。 */
function pngInfo(path) {
  const bytes = readFileSync(path);
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG', path);
  assert.equal(bytes.subarray(-8, -4).toString('latin1'), 'IEND', `${path} 没写完`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colorType: bytes[25] };
}

/** 用界面的浏览器解开 PNG，取几个点的 RGBA（点用宽、高的比例给）。 */
function pixels(page, path, points) {
  const base64 = readFileSync(path).toString('base64');
  return page.evaluate(
    async ([base64, points]) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
        premultiplyAlpha: 'none',
      });
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      return points.map(([fx, fy]) => [
        ...context.getImageData(
          Math.floor((bitmap.width - 1) * fx),
          Math.floor((bitmap.height - 1) * fy),
          1,
          1,
        ).data,
      ]);
    },
    [base64, points],
  );
}
const near = (rgba, rgb) => rgb.every((value, i) => Math.abs(rgba[i] - value) <= 8);

const dialogOf = (page) => page.locator('.mg-export-dialog');

/** 在对话框里点“导出”，等它关掉、状态栏第 `times` 次写 `text`。 */
async function startExport(page, status, text, times = 1) {
  await dialogOf(page).getByRole('button', { name: '导出', exact: true }).click();
  await dialogOf(page).waitFor({ state: 'detached', timeout: 10_000 });
  await waitFor(
    `状态栏写“${text}”`,
    async () => (await status()).filter((message) => message.text === text).length === times,
    60_000,
    100,
  );
}

/** 第 1 页的对象（从底到顶）。 */
const pageObjects = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[0].objects.map(
      ({ id, bbox }) => ({ id, bbox }),
    );
  });

// 1. 整页：页码 1,3，PNG，150 dpi
await withApp(three, { MAGPDF_EXPORT_OUTPUT: folder }, async (page) => {
  const status = await watchStatus(page);
  await clickMenu(page, '文件', '导出为图片…');
  const dialog = dialogOf(page);
  await dialog.waitFor();
  await dialog.getByRole('textbox', { name: '要导出的页码' }).fill('1,3');
  await dialog.getByRole('radio', { name: 'PNG' }).check();
  await dialog.locator('select').selectOption('150');
  assert.equal(
    await dialog.locator('.mg-export-size').textContent(),
    '导出 2 张，每张 600×300 像素',
  );
  await page.screenshot({ path: join(shots, 'export-images-ui-pages.png') });
  await startExport(page, status, '已导出 2 张图');
  assert.equal(await page.locator('.mg-status-action').textContent(), '打开文件夹');
  await page.screenshot({ path: join(shots, 'export-images-ui-done.png') });

  assert.deepEqual(readdirSync(folder).sort(), ['三页-1.png', '三页-3.png']);
  for (const [name, color] of [
    ['三页-1.png', [255, 0, 0]],
    ['三页-3.png', [0, 0, 255]],
  ]) {
    const file = join(folder, name);
    const { width, height } = pngInfo(file);
    assert.deepEqual([width, height], [600, 300], name);
    const [center, corner] = await pixels(page, file, [
      [0.5, 0.5],
      [0.98, 0.02],
    ]);
    assert.ok(near(center, color), `${name} 中间是 ${center}`);
    assert.ok(near(corner, [255, 255, 255]), `${name} 角上是 ${corner}`);
  }
  summary.pages = readdirSync(folder).length;
});

// 2、3. 右键导出选中的对象；藏起一个再导整页
await withApp(two, { MAGPDF_EXPORT_OUTPUT: single }, async (page) => {
  const status = await watchStatus(page);
  const objects = await waitFor(
    '两个色块列出来',
    async () => {
      const found = await pageObjects(page);
      return found.length === 2 ? found : null;
    },
    10_000,
  );
  const red = objects.findIndex((object) => object.bbox.x < 100);
  const blue = 1 - red;
  assert.ok(red >= 0, `认不出红块：${JSON.stringify(objects)}`);

  // 红块中间（页面坐标，左上角为原点）
  const at = await pageToScreen(page, 73, 73);
  await page.mouse.click(at.x, at.y, { button: 'right' });
  const item = page.locator('.mg-canvas-menu [role="menuitem"]', { hasText: '导出为图片…' });
  await item.waitFor({ timeout: 10_000 });
  assert.equal((await documentState(page)).selection.join(), objects[red].id, '右键选中红块');
  await item.click();
  const dialog = dialogOf(page);
  await dialog.waitFor();
  const text = await dialog.textContent();
  assert.ok(text.includes('选中的 1 个对象') && text.includes('背景透明'), text);
  await dialog.getByRole('radio', { name: 'JPEG' }).check();
  assert.ok((await dialog.textContent()).includes('背景白色'));
  await dialog.getByRole('radio', { name: 'PNG' }).check();
  await dialog.locator('select').selectOption('150');
  const line = await dialog.locator('.mg-export-size').textContent();
  const shown = /约 (\d+)×(\d+) 像素/.exec(line);
  assert.ok(shown, line);
  await page.screenshot({ path: join(shots, 'export-images-ui-selection.png') });
  await startExport(page, status, '已导出 1 张图');

  // 96×48 pt 在 150 dpi 是 200×100 像素，四边各多 1 像素左右
  const info = pngInfo(single);
  assert.equal(info.colorType, 6, '要带透明');
  assert.ok(
    Math.abs(info.width - 202) <= 1 && Math.abs(info.height - 102) <= 1,
    `选中的红块导出来是 ${info.width}×${info.height}`,
  );
  assert.ok(
    Math.abs(info.width - Number(shown[1])) <= 1 && Math.abs(info.height - Number(shown[2])) <= 1,
    `对话框写的是 ${line}，实际 ${info.width}×${info.height}`,
  );
  const [center, ...corners] = await pixels(page, single, [
    [0.5, 0.5],
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ]);
  assert.ok(near(center, [255, 0, 0, 255]), `中间是 ${center}`);
  for (const corner of corners) assert.equal(corner[3], 0, `四角应该透明：${corners}`);
  summary.selection = `${info.width}×${info.height}`;

  // 藏起蓝块：图层面板顶层在上，第 i 个对象在倒数第 i + 1 行
  await page.locator('.dv-tab', { hasText: '图层' }).click();
  await page
    .locator('.mg-layers li')
    .nth(objects.length - 1 - blue)
    .locator('.mg-layer-toggle')
    .first()
    .click();
  await waitFor(
    '蓝块藏起来了',
    () =>
      page.evaluate((id) => {
        const state = window.__magpdf.store.getState();
        return (state.documents[state.activeDocumentId].hidden ?? []).join() === id;
      }, objects[blue].id),
    5_000,
  );
  await clickMenu(page, '文件', '导出为图片…');
  await dialog.waitFor();
  assert.equal(
    await dialog.locator('.mg-export-hidden').textContent(),
    '有 1 个隐藏的对象不会导出',
  );
  // 上次用的格式和分辨率还在
  assert.ok(await dialog.getByRole('radio', { name: 'PNG' }).isChecked());
  assert.equal(await dialog.locator('select').inputValue(), '150');
  await startExport(page, status, '已导出 1 张图', 2);
  const whole = pngInfo(single);
  assert.deepEqual([whole.width, whole.height], [600, 300], '单张可以覆盖原来那一张');
  const colors = await colorShares(page, readFileSync(single).toString('base64'));
  assert.ok(colors.red > 0.02 && colors.blue < 0.001, `应该只有红色：${JSON.stringify(colors)}`);
  summary.hidden = colors;
});

console.log(JSON.stringify(summary));
for (const dir of [scratch, ...spare]) await cleanUp(dir);
