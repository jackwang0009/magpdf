/**
 * 页面面板（《交互设计》5.4）：打开三页的样本（各页旋转不同），切到「页面」面板：每页一张引擎画的缩略图，
 * 比例和页面的显示宽高一致、上面有内容（不是一片白）。点第 3 页翻过去，Ctrl 点第 1 页加选。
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
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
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
const pdf = join(repo, 'tests/corpus/synthetic/struct-page-rotate.pdf');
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

  console.log(
    JSON.stringify({
      thumbnails: shown.map(({ width, height }) => [width, height]),
      thumbnailsMs,
      selection: after.selection,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
}
