/**
 * 页面面板（《交互设计》5.4）：打开三页的样本（各页旋转不同），切到「页面」面板：每页一张引擎画的缩略图，
 * 比例和页面的显示宽高一致、上面有内容（不是一片白）。点第 3 页翻过去，Ctrl 点第 1 页加选。
 * 右键「顺时针旋转 90°」：选中的两页显示宽高对调，缩略图和画布跟着变；Ctrl+Z 转回来。
 * 右键「删除页面」删掉第 2 页：面板剩两页，画布跟着排；Ctrl+S 增量保存，文件末尾追加的页树只有两页；
 * Ctrl+Z 放回来。样本先复制到临时目录，不改动样本本身。
 *
 * 用 struct-page-rotate.pdf（三页，横的 300×200 pt，/Rotate 90、180、270：显示出来竖、横、竖）。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/pages.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  editSettled,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const work = mkdtempSync(join(tmpdir(), 'magpdf-pages-e2e-'));
const pdf = join(work, 'rotate.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/struct-page-rotate.pdf'), pdf);
const original = readFileSync(pdf);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 页面面板里每一行的缩略图：图片的像素宽高、深色像素的个数（没取到是 null）。 */
function thumbnails(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.mg-pages [role="option"]')].map((row) => {
      const image = row.querySelector('img');
      if (!image || !image.complete || image.naturalWidth === 0) return null;
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let dark = 0;
      for (let i = 0; i < data.length; i += 4)
        if (data[i] + data[i + 1] + data[i + 2] < 600) dark++;
      return { width: image.naturalWidth, height: image.naturalHeight, dark };
    }),
  );
}

function pagesState(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return {
      sizes: doc.snapshot.pages.map((p) => [p.width, p.height]),
      currentPage: doc.currentPage,
      selection: doc.pageSelection ?? null,
    };
  });
}

const { app, port, scratch } = await launchApp(appBin, [pdf]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  await page.locator('.dv-tab', { hasText: '页面' }).click();

  const started = Date.now();
  const shown = await waitFor(
    '三页的缩略图都画出来了',
    async () => {
      const all = await thumbnails(page);
      return all.length === 3 && all.every(Boolean) ? all : null;
    },
    15_000,
  );
  const thumbnailsMs = Date.now() - started;
  const { sizes } = await pagesState(page);
  shown.forEach((thumbnail, index) => {
    const [width, height] = sizes[index];
    const ratio = thumbnail.width / thumbnail.height;
    assert.ok(
      Math.abs(ratio - width / height) < 0.05,
      `第 ${index + 1} 页缩略图的比例 ${ratio.toFixed(3)}，页面是 ${(width / height).toFixed(3)}`,
    );
    assert.ok(
      thumbnail.dark > 20,
      `第 ${index + 1} 页缩略图上有内容：${thumbnail.dark} 个深色像素`,
    );
  });

  const rows = page.locator('.mg-pages [role="option"]');
  await rows.nth(2).click();
  await waitFor('翻到第 3 页', async () => (await pagesState(page)).currentPage === 2, 3_000);
  await rows.nth(0).click({ modifiers: ['Control'] });
  const after = await pagesState(page);
  assert.deepEqual(after.selection, [0, 2], 'Ctrl 点加选第 1 页');
  assert.equal(after.currentPage, 2, 'Ctrl 点不翻页');
  await page.locator('.mg-pages').screenshot({ path: join(shots, 'pages-panel.png') });

  // 右键选中的页，顺时针转 90°：第 1、3 页宽高对调，第 2 页不动；缩略图重新画成新的比例
  await rows.nth(0).click({ button: 'right' });
  await page.locator('.mg-page-context-menu button', { hasText: '顺时针旋转 90°' }).click();
  await editSettled(page, 1, '旋转两页');
  const swapped = sizes.map(([width, height], index) =>
    index === 1 ? [width, height] : [height, width],
  );
  await waitFor(
    '页面尺寸换成转过之后的',
    async () => JSON.stringify((await pagesState(page)).sizes) === JSON.stringify(swapped),
    5_000,
  );
  const rotated = await waitFor(
    '缩略图换成新的比例',
    async () => {
      const all = await thumbnails(page);
      if (!all.every(Boolean)) return null;
      const fits = all.every(
        (t, i) => Math.abs(t.width / t.height - swapped[i][0] / swapped[i][1]) < 0.05,
      );
      return fits ? all : null;
    },
    10_000,
  );
  const layout = await page.evaluate(() => {
    const layout = window.__magpdf.controller().pageLayout;
    return [0, 1, 2].map((i) => {
      const size = layout.pageSize(i);
      return [size.width, size.height];
    });
  });
  assert.deepEqual(layout, swapped, '画布按转过之后的尺寸排页');
  await page.screenshot({ path: join(shots, 'pages-rotated.png') });

  // 撤销：转回来
  await page.keyboard.press('Control+z');
  await editSettled(page, 2, '撤销旋转');
  await waitFor(
    '撤销之后尺寸复原',
    async () => JSON.stringify((await pagesState(page)).sizes) === JSON.stringify(sizes),
    5_000,
  );

  // 右键第 2 页删掉它：剩第 1、3 页，选中、翻到原来第 2 页的位置（现在是原来的第 3 页）
  await rows.nth(1).click();
  await rows.nth(1).click({ button: 'right' });
  await page.locator('.mg-page-context-menu button', { hasText: '删除页面' }).click();
  await editSettled(page, 3, '删除第 2 页');
  const left = await waitFor(
    '页面面板剩两页',
    async () => {
      const state = await pagesState(page);
      return state.sizes.length === 2 && (await rows.count()) === 2 ? state : null;
    },
    5_000,
  );
  assert.deepEqual(left.sizes, [sizes[0], sizes[2]], '删掉的是第 2 页');
  assert.deepEqual(left.selection, [1], '选中原来第 2 页位置上的页');
  const canvasPages = await page.evaluate(() => window.__magpdf.controller().pageLayout.pageCount);
  assert.equal(canvasPages, 2, '画布按两页排');
  await waitFor(
    '两页的缩略图都画出来了',
    async () => {
      const all = await thumbnails(page);
      return all.length === 2 && all.every(Boolean) ? all : null;
    },
    10_000,
  );
  await page.screenshot({ path: join(shots, 'pages-deleted.png') });

  // Ctrl+S：增量保存，原来的字节不动，追加的页树只剩两页
  await page.keyboard.press('Control+s');
  await waitFor(
    '保存完',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return !state.documents[state.activeDocumentId].snapshot.dirty;
      }),
    10_000,
  );
  const saved = readFileSync(pdf);
  assert.ok(saved.subarray(0, original.length).equals(original), '增量保存：原来的字节不动');
  const appended = saved.subarray(original.length).toString('latin1');
  assert.match(appended, /\/Count 2\b/, '追加的页树只有两页');

  // 撤销删除：三页又回来了
  await page.keyboard.press('Control+z');
  await editSettled(page, 4, '撤销删除');
  await waitFor('撤销之后三页', async () => (await pagesState(page)).sizes.length === 3, 5_000);

  console.log(
    JSON.stringify({
      thumbnails: shown.map(({ width, height }) => [width, height]),
      thumbnailsMs,
      selection: after.selection,
      rotated: rotated.map(({ width, height }) => [width, height]),
      savedBytes: [original.length, saved.length],
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true });
}
