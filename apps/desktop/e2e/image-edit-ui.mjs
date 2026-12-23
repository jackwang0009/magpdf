/**
 * 裁剪图片、替换图片（《交互设计》6.14）：从界面走一遍。
 *
 * 用提单样本（页面 300×440 pt）：
 *   置入一张 400×200 的图（左半红、右半蓝，按 150 dpi 放成 192×96 pt）
 *   → 右键“裁剪图片…”：拖左边的手柄到图的正中，格子写 33.9 mm，截图 → “裁剪”：露出来的只有蓝的那一半
 *   → 从属性面板再打开：整张图都在，框还停在正中 → “恢复整张图” → “裁剪”：回到原样
 *   → “替换图片…”选一张 100×100 的绿图：按比例放进原来的框、居中（96×96 pt），截图
 *   → 撤销三步：换回原图、回到裁过的样子、回到置入时的样子。
 *
 * 系统的选文件框不点：用 Playwright 的 filechooser 事件接住，直接把文件交给它。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/image-edit-ui.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_PDF       打开的 PDF，默认 tests/corpus/synthetic/freight-bl-composite.pdf
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  snapOff,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const pdf = resolve(
  process.env.MAGPDF_E2E_PDF ?? join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const MM = 72 / 25.4;

/** 一张 RGB PNG，每一点的颜色由 `color(x, y)` 给；不带分辨率信息（引擎按 150 dpi 算）。 */
function png(width, height, color) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 每个分量 8 位
  header[9] = 2; // RGB
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set(color(x, y), y * (1 + width * 3) + 1 + x * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const work = mkdtempSync(join(tmpdir(), 'magpdf-image-edit-e2e-'));
const files = { photo: join(work, 'photo.png'), green: join(work, 'green.png') };
writeFileSync(
  files.photo,
  png(400, 200, (x) => (x < 200 ? [220, 30, 30] : [30, 60, 220])),
);
writeFileSync(
  files.green,
  png(100, 100, () => [20, 160, 60]),
);

/** 选中的那一张图：包围盒、裁过没有、名字。 */
function selectedImage(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    if (doc.selection.length !== 1) return null;
    const object = doc.snapshot.pages[0].objects.find((o) => o.id === doc.selection[0]);
    return object?.type === 'image'
      ? {
          id: object.id,
          bbox: object.bbox,
          cropped: object.cropped === true,
          name: object.image?.name ?? null,
        }
      : null;
  });
}

/** 页面上一块（页面坐标，pt）里红、蓝、绿像素各占多少。 */
async function colors(page, { x, y, width, height }) {
  const from = await pageToScreen(page, x, y);
  const clip = {
    x: from.x + 2,
    y: from.y + 2,
    width: width * from.scale - 4,
    height: height * from.scale - 4,
  };
  const shot = await page.screenshot({ clip });
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const count = { red: 0, blue: 0, green: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      if (r > 150 && g < 100 && b < 100) count.red++;
      if (b > 150 && r < 100 && g < 120) count.blue++;
      if (g > 120 && r < 90 && b < 120) count.green++;
    }
    const total = data.length / 4;
    return { red: count.red / total, blue: count.blue / total, green: count.green / total };
  }, shot.toString('base64'));
}

const near = (actual, expected, tolerance = 0.6) => Math.abs(actual - expected) < tolerance;
const boxIs = (bbox, x, y, width, height) =>
  near(bbox.x, x) && near(bbox.y, y) && near(bbox.width, width) && near(bbox.height, height);

/** 页面上的东西都画完、鼠标挪开以后截一张整个窗口的图。 */
async function shot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `image-edit-${name}.png`) });
}

const { app, port, scratch } = await launchApp(appBin, [pdf]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await snapOff(page);
  await tilesSettled(page, 1);
  await parkMouse(page);
  assert.equal((await documentState(page)).version, 0);
  const dialog = page.locator('.mg-image-crop-dialog');
  const fields = () =>
    dialog.locator('.mg-image-crop-field input').evaluateAll((all) => all.map((i) => i.value));
  const confirm = () => dialog.locator('button[type="submit"]').click();

  // 1. 置入：图的左上角在 (40, 60)，192×96 pt
  await page
    .locator('.mg-comp-items li')
    .filter({ has: page.locator('.mg-comp-name', { hasText: /^图片$/ }) })
    .first()
    .locator('input[type="file"]')
    .setInputFiles(files.photo);
  const at = await pageToScreen(page, 40, 60);
  await page.mouse.click(at.x, at.y);
  await editSettled(page, 1, '置入图片');
  const placed = await waitFor('新放的图片被选中', () => selectedImage(page), 5_000);
  assert.ok(boxIs(placed.bbox, 40, 60, 192, 96), `置入的位置：${JSON.stringify(placed.bbox)}`);
  const left = { x: 40, y: 60, width: 96, height: 96 };
  const right = { x: 136, y: 60, width: 96, height: 96 };
  await parkMouse(page);
  await tilesSettled(page, 1);
  assert.ok((await colors(page, left)).red > 0.9, '左半是红的');
  assert.ok((await colors(page, right)).blue > 0.9, '右半是蓝的');

  // 2. 右键“裁剪图片…”，拖左边的手柄到图的正中
  const center = await pageToScreen(page, 136, 108);
  await page.mouse.click(center.x, center.y, { button: 'right' });
  await page.locator('.mg-canvas-menu [role="menuitem"]', { hasText: '裁剪图片…' }).click();
  await dialog.locator('.mg-overlay-box').waitFor({ timeout: 10_000 });
  assert.deepEqual(await fields(), ['0.0', '0.0', '0.0', '0.0']);
  assert.ok(await dialog.locator('button[type="submit"]').isDisabled(), '没改动时“裁剪”灰着');
  const stage = await dialog.locator('.mg-overlay-stage').boundingBox();
  const handle = await dialog.locator('[data-handle="w"]').boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(stage.x + stage.width / 2, handle.y + handle.height / 2, { steps: 8 });
  await page.mouse.up();
  const [leftMm, ...others] = await fields();
  assert.ok(near(Number(leftMm), 96 / MM, 0.4), `左边裁掉 ${leftMm} mm`);
  assert.deepEqual(others, ['0.0', '0.0', '0.0']);
  await dialog.screenshot({ path: join(shots, 'image-edit-dialog.png') });
  await confirm();
  await dialog.waitFor({ state: 'hidden' });
  await editSettled(page, 2, '裁剪图片');
  const cropped = await waitFor(
    '裁过的图',
    async () => {
      const found = await selectedImage(page);
      return found?.cropped ? found : null;
    },
    5_000,
  );
  assert.ok(
    boxIs(cropped.bbox, 136, 60, 96, 96),
    `露出来的那一块：${JSON.stringify(cropped.bbox)}`,
  );
  await parkMouse(page);
  await tilesSettled(page, 1);
  assert.ok((await colors(page, left)).red < 0.02, '裁掉的左半不画了');
  assert.ok((await colors(page, right)).blue > 0.9, '右半原地不动');
  await shot(page, 'cropped');

  // 3. 从属性面板再打开：整张图都在，框停在正中
  const panel = page.locator('.mg-properties-panel');
  assert.ok((await panel.textContent()).includes('已裁剪'));
  await panel.locator('.mg-props-action', { hasText: '裁剪图片…' }).click();
  await dialog.locator('.mg-overlay-box').waitFor({ timeout: 10_000 });
  assert.equal((await fields())[0], leftMm);
  const again = await dialog.locator('.mg-overlay-stage').boundingBox();
  const box = await dialog.locator('.mg-overlay-box').boundingBox();
  assert.ok(
    near(box.x - again.x, again.width / 2, 3) && near(box.width, again.width / 2, 3),
    `框在右半边：${JSON.stringify({ box, stage: again })}`,
  );
  await dialog.screenshot({ path: join(shots, 'image-edit-reopen.png') });

  // 4. 恢复整张图
  await dialog.getByRole('button', { name: '恢复整张图' }).click();
  assert.deepEqual(await fields(), ['0.0', '0.0', '0.0', '0.0']);
  await confirm();
  await dialog.waitFor({ state: 'hidden' });
  await editSettled(page, 3, '恢复整张图');
  const restored = await selectedImage(page);
  assert.ok(!restored.cropped && boxIs(restored.bbox, 40, 60, 192, 96), JSON.stringify(restored));

  // 5. 替换：100×100 的绿图放进 192×96 的框，居中是 96×96
  const chooser = page.waitForEvent('filechooser');
  await panel.locator('.mg-props-action', { hasText: '替换图片…' }).click();
  await (await chooser).setFiles(files.green);
  await editSettled(page, 4, '替换图片');
  const replaced = await waitFor(
    '换好的图',
    async () => {
      const found = await selectedImage(page);
      return found?.name === 'green.png' ? found : null;
    },
    5_000,
  );
  assert.ok(boxIs(replaced.bbox, 88, 60, 96, 96), `新图的位置：${JSON.stringify(replaced.bbox)}`);
  await waitFor(
    '状态栏说换好了',
    () =>
      page.evaluate(() =>
        window.__magpdf.store.getState().statusMessage?.text.includes('green.png'),
      ),
    5_000,
  );
  await parkMouse(page);
  await tilesSettled(page, 1);
  assert.ok((await colors(page, { x: 88, y: 60, width: 96, height: 96 })).green > 0.9);
  assert.ok((await colors(page, { x: 40, y: 60, width: 46, height: 96 })).red < 0.02);
  await shot(page, 'replaced');

  // 6. 撤销三步：换回原图、回到裁过的样子、回到置入时的样子（点画布让面板交出焦点再按 Ctrl+Z）
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  const undone = [];
  for (let version = 5; version <= 7; version++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, version, `第 ${version - 4} 次撤销`);
    const object = await page.evaluate((id) => {
      const state = window.__magpdf.store.getState();
      const doc = state.documents[state.activeDocumentId];
      const found = doc.snapshot.pages[0].objects.find((o) => o.id === id);
      return { bbox: found.bbox, cropped: found.cropped === true, name: found.image?.name };
    }, placed.id);
    undone.push(object);
  }
  assert.equal(undone[0].name, 'photo.png');
  assert.ok(boxIs(undone[0].bbox, 40, 60, 192, 96), JSON.stringify(undone[0]));
  assert.ok(undone[1].cropped && boxIs(undone[1].bbox, 136, 60, 96, 96), JSON.stringify(undone[1]));
  assert.ok(
    !undone[2].cropped && boxIs(undone[2].bbox, 40, 60, 192, 96),
    JSON.stringify(undone[2]),
  );
  await parkMouse(page);
  await tilesSettled(page, 1);
  assert.ok((await colors(page, left)).red > 0.9, '撤销之后左半回来了');

  console.log(
    JSON.stringify({
      placed: [+placed.bbox.width.toFixed(1), +placed.bbox.height.toFixed(1)],
      leftMm: Number(leftMm),
      cropped: [+cropped.bbox.x.toFixed(1), +cropped.bbox.width.toFixed(1)],
      replaced: [+replaced.bbox.x.toFixed(1), +replaced.bbox.width.toFixed(1)],
      undone: true,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true });
}
