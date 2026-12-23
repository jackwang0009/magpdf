/**
 * 图片、印章、签名（《组件参数定义》4.4、4.8、4.9）：在组件面板里选一张 PNG，再点页面放下。
 * 印章和签名按正片叠底盖在页面上，属性面板可以调不透明度。
 *
 * 用提单样本（页面 300×440 pt，落点都要在页面里面：点在页面外面不放置），走一遍：
 *   图片：选 200×100 的 PNG → 点页面：按 150 dpi 放成 96×48 pt，左上角在点的位置，图层里用文件名
 *   → 印章：选 300×300 的红色 PNG → 点页面：宽 40 mm，不透明度 95%，画面上那一块变红
 *   → 属性面板把不透明度改成 60%：画面变淡；写 20：提示范围，不发命令
 *   → 签名：宽 30 mm → 选了图片又按 Esc：不放了 → 撤销四步，对象回到原样。
 *
 * 文件对话框不点：直接把文件交给面板里隐藏的文件输入框，和用户选了文件之后是同一条路。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/images.mjs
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

/** 一张纯色的 RGBA PNG，不带分辨率信息（引擎按 150 dpi 算）。 */
function solidPng(width, height, [r, g, b, a]) {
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
  header[9] = 6; // RGBA
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) row.set([r, g, b, a], 1 + x * 4);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const work = mkdtempSync(join(tmpdir(), 'magpdf-images-e2e-'));
const files = {
  photo: join(work, 'photo.png'),
  seal: join(work, '公章.png'),
  signature: join(work, 'sign.png'),
};
writeFileSync(files.photo, solidPng(200, 100, [40, 90, 200, 255]));
writeFileSync(files.seal, solidPng(300, 300, [255, 0, 0, 255]));
writeFileSync(files.signature, solidPng(300, 100, [20, 20, 20, 255]));

/** 第 1 页上一点（页面坐标，pt）在窗口里的位置，和每 pt 多少 CSS 像素。 */
function onPage(page, x, y) {
  return page.evaluate(
    ([x, y]) => {
      const controller = window.__magpdf.controller();
      const view = controller.view;
      const rect = controller.pageLayout.pageRect(0);
      const scale = (view.zoom * 96) / 72;
      const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
      return {
        x: canvas.left + (rect.x + x - view.x) * scale,
        y: canvas.top + (rect.y + y - view.y) * scale,
        scale,
      };
    },
    [x, y],
  );
}

/** 选中的那一个对象，是置入的图片时返回它（编号、名字、包围盒、图片信息、是否新加的）。 */
function selectedImage(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    if (doc.selection.length !== 1) return null;
    const object = doc.snapshot.pages[0].objects.find((o) => o.id === doc.selection[0]);
    return object?.image
      ? {
          id: object.id,
          name: object.name,
          bbox: object.bbox,
          image: object.image,
          added: object.added,
        }
      : null;
  });
}

const placing = (page) =>
  page.evaluate(() => {
    const now = window.__magpdf.store.getState().placing;
    return now && typeof now !== 'string' ? { kind: now.kind, name: now.file.name } : now;
  });

/** 在组件面板里给“图片 / 印章 / 签名”选一个文件（面板里同名的按钮有几个，用第一个）。 */
async function choose(page, name, file) {
  const item = page
    .locator('.mg-comp-items li')
    .filter({ has: page.locator('.mg-comp-name', { hasText: new RegExp(`^${name}$`) }) })
    .first();
  await item.locator('input[type="file"]').setInputFiles(file);
}

/** 截图里这一块（窗口坐标）：偏红的像素占多少，这些像素的绿色分量平均是多少（越淡越高）。 */
async function redness(page, clip) {
  const png = await page.screenshot({ clip });
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let red = 0;
    let green = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 150 && data[i] - data[i + 1] > 60) {
        red++;
        green += data[i + 1];
      }
    }
    return { share: red / (data.length / 4), green: red ? green / red : 0 };
  }, png.toString('base64'));
}

const near = (actual, expected, tolerance = 0.5) => Math.abs(actual - expected) < tolerance;

const { app, port, scratch } = await launchApp(appBin, [pdf]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await snapOff(page);
  await tilesSettled(page, 1);
  await parkMouse(page);
  const before = await documentState(page);
  assert.equal(before.version, 0);

  // 1. 图片：选文件，点页面。没有分辨率信息，按 150 dpi 放成 96×48 pt
  await choose(page, '图片', files.photo);
  assert.deepEqual(await placing(page), { kind: 'image', name: 'photo.png' });
  const photoAt = await onPage(page, 60, 80);
  await page.mouse.click(photoAt.x, photoAt.y);
  await editSettled(page, 1, '置入图片');
  const photo = await waitFor('新放的图片被选中', () => selectedImage(page), 5_000);
  assert.equal(photo.name, 'photo.png');
  assert.equal(photo.added, true);
  assert.ok(
    near(photo.bbox.x, 60) &&
      near(photo.bbox.y, 80) &&
      near(photo.bbox.width, 96) &&
      near(photo.bbox.height, 48),
    `图片的位置和大小：${JSON.stringify(photo.bbox)}`,
  );
  assert.equal(photo.image.kind, 'image');
  assert.deepEqual([photo.image.pixelWidth, photo.image.pixelHeight], [200, 100]);
  assert.ok(near(photo.image.dpi, 150, 0.1) && photo.image.opacity === undefined);
  assert.equal(await placing(page), null);
  assert.equal(await page.locator('#mg-image-opacity').count(), 0, '普通图片没有不透明度');

  // 2. 印章：宽 40 mm，不透明度 95%，画面上那一块变红
  const sealAt = await onPage(page, 150, 250);
  const side = 40 * MM;
  const area = {
    x: sealAt.x + 4,
    y: sealAt.y + 4,
    width: side * sealAt.scale - 8,
    height: side * sealAt.scale - 8,
  };
  const redBefore = await redness(page, area);
  await choose(page, '印章', files.seal);
  assert.deepEqual(await placing(page), { kind: 'seal', name: '公章.png' });
  await page.mouse.click(sealAt.x, sealAt.y);
  await editSettled(page, 2, '置入印章');
  const seal = await waitFor(
    '新放的印章被选中',
    async () => {
      const found = await selectedImage(page);
      return found?.image.kind === 'seal' ? found : null;
    },
    5_000,
  );
  assert.equal(seal.name, '公章.png');
  assert.ok(
    near(seal.bbox.x, 150) &&
      near(seal.bbox.y, 250) &&
      near(seal.bbox.width, side) &&
      near(seal.bbox.height, side),
    `印章的位置和大小：${JSON.stringify(seal.bbox)}`,
  );
  assert.ok(near(seal.image.opacity, 0.95, 0.001));
  await parkMouse(page);
  await tilesSettled(page, 1);
  const redPlaced = await redness(page, area);
  assert.ok(
    redPlaced.share - redBefore.share > 0.5,
    `印章画出来了：偏红的像素 ${redBefore.share} → ${redPlaced.share}`,
  );
  assert.equal(await page.locator('#mg-image-opacity').inputValue(), '95');
  await page.screenshot({ path: join(shots, 'images-seal.png') });
  await page
    .locator('.mg-properties-panel')
    .screenshot({ path: join(shots, 'images-seal-properties.png') });

  // 3. 不透明度改成 60%：画面变淡；写 20：提示范围，不发命令
  await page.locator('#mg-image-opacity').fill('60');
  await page.locator('#mg-image-opacity').press('Enter');
  await editSettled(page, 3, '改不透明度');
  const faded = await waitFor(
    '不透明度改成了 60%',
    async () => {
      const found = await selectedImage(page);
      return found && near(found.image.opacity ?? 0, 0.6, 0.001) ? found : null;
    },
    5_000,
  );
  assert.deepEqual(faded.bbox, seal.bbox, '改不透明度不动位置和大小');
  await parkMouse(page);
  await tilesSettled(page, 1);
  const redFaded = await redness(page, area);
  assert.ok(
    redFaded.green - redPlaced.green > 40,
    `印章变淡了：偏红像素的绿色分量 ${redPlaced.green} → ${redFaded.green}`,
  );
  await page.locator('#mg-image-opacity').fill('20');
  await page.locator('#mg-image-opacity').press('Enter');
  await page.locator('.mg-properties-panel [role="alert"]').waitFor({ timeout: 2_000 });
  assert.equal((await documentState(page)).version, 3, '超出范围的不透明度不发给引擎');
  await page.locator('#mg-image-opacity').press('Escape');
  assert.equal(await page.locator('#mg-image-opacity').inputValue(), '60');

  // 4. 签名：宽 30 mm，高度按比例
  await choose(page, '签名', files.signature);
  assert.deepEqual(await placing(page), { kind: 'signature', name: 'sign.png' });
  const signAt = await onPage(page, 60, 160);
  await page.mouse.click(signAt.x, signAt.y);
  await editSettled(page, 4, '置入签名');
  const signature = await waitFor(
    '新放的签名被选中',
    async () => {
      const found = await selectedImage(page);
      return found?.image.kind === 'signature' ? found : null;
    },
    5_000,
  );
  assert.ok(
    near(signature.bbox.width, 30 * MM) && near(signature.bbox.height, 10 * MM),
    `签名的大小：${JSON.stringify(signature.bbox)}`,
  );
  assert.ok(near(signature.image.opacity, 0.95, 0.001));

  // 5. 选了图片又按 Esc：不放了
  await choose(page, '图片', files.photo);
  assert.deepEqual(await placing(page), { kind: 'image', name: 'photo.png' });
  await page.keyboard.press('Escape');
  assert.equal(await placing(page), null);

  // 6. 撤销四步：签名、不透明度、印章、图片（点画布让输入框交出焦点再按 Ctrl+Z）
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  for (let version = 5; version <= 8; version++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, version, `第 ${version - 4} 次撤销`);
  }
  const after = await documentState(page);
  assert.equal(after.objects, before.objects, '撤销之后对象数回到原样');
  await parkMouse(page);
  await tilesSettled(page, 1);
  const redUndone = await redness(page, area);
  assert.ok(near(redUndone.share, redBefore.share, 0.02), '撤销之后印章那一块回到原样');

  console.log(
    JSON.stringify({
      objects: before.objects,
      photoPt: [+photo.bbox.width.toFixed(1), +photo.bbox.height.toFixed(1)],
      sealPt: +seal.bbox.width.toFixed(1),
      signaturePt: [+signature.bbox.width.toFixed(1), +signature.bbox.height.toFixed(1)],
      redShare: { before: +redBefore.share.toFixed(3), placed: +redPlaced.share.toFixed(3) },
      green: { placed: +redPlaced.green.toFixed(1), faded: +redFaded.green.toFixed(1) },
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
