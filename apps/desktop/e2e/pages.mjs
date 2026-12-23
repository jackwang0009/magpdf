/**
 * 页面面板（《交互设计》5.4）：打开三页的样本（各页旋转不同），切到「页面」面板：每页一张引擎画的缩略图，
 * 比例和页面的显示宽高一致、上面有内容（不是一片白）。点第 3 页翻过去，Ctrl 点第 1 页加选。
 * 右键「顺时针旋转 90°」：选中的两页显示宽高对调，缩略图和画布跟着变；Ctrl+Z 转回来。
 * 右键「删除页面」删掉第 2 页：面板剩两页，画布跟着排；Ctrl+S 增量保存，文件末尾追加的页树只有两页；
 * Ctrl+Z 放回来。把第 2 页的缩略图拖到第 1 页上半边：第 2 页挪到最前；Alt+↓ 挪回去；Ctrl+Z 又回到拖过之后。
 * 右键「在后面插入空白页」：多一页一样大的白页，选中、翻过去；Ctrl+Z 拿掉。「从文件插入页面…」「提取页面…」能点
 *（系统的对话框不点）；界面直接发带文件的 `page.insert`、`page.extract` 被主进程拒绝。菜单栏「页面」>「顺时针旋转
 * 90°」转选中的页，Ctrl+Z 转回来。裁剪工具在第 1 页最大的对象外面拖一个框：这一页裁成框的大小，对象的页面坐标跟着
 * 挪；「页面」>「取消裁剪」恢复，Ctrl+Z 又裁回来。
 * 样本先复制到临时目录，不改动样本本身。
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
  snapOff,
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
  await snapOff(page);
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

  // 拖第 2 页的缩略图放到第 1 页的上半边：第 2 页挪到最前，选中它。面板只露出一页半，两行都要在看得到的
  // 地方：Playwright 的 dragTo 在按下鼠标之后才把目标滚进来，Chromium 按滚过之后按下的位置找拖的那一行
  await page.locator('.mg-pages').evaluate((list) => {
    list.scrollTop = 0;
  });
  const first = await rows.nth(0).boundingBox();
  const second = await rows.nth(1).boundingBox();
  const x = first.x + first.width / 2;
  await page.mouse.move(x, second.y + 20);
  await page.mouse.down();
  await page.mouse.move(x, first.y + 40, { steps: 8 });
  await page.mouse.move(x, first.y + 20, { steps: 2 });
  await page.mouse.up();
  await editSettled(page, 5, '移动第 2 页');
  const moved = await waitFor(
    '第 2 页挪到了最前',
    async () => {
      const state = await pagesState(page);
      return JSON.stringify(state.sizes) === JSON.stringify([sizes[1], sizes[0], sizes[2]])
        ? state
        : null;
    },
    5_000,
  );
  assert.deepEqual(moved.selection, [0], '挪过去的页选中');
  await waitFor(
    '挪过之后缩略图跟着排',
    async () => {
      const all = await thumbnails(page);
      return all.length === 3 &&
        all.every(Boolean) &&
        all.map(({ width, height }) => width > height).join() === 'true,false,false'
        ? all
        : null;
    },
    10_000,
  );
  await page.screenshot({ path: join(shots, 'pages-moved.png') });

  // Alt+↓：选中的页往下挪一页，回到原来的先后
  await page.keyboard.press('Alt+ArrowDown');
  await editSettled(page, 6, 'Alt+↓ 挪页');
  const back = await waitFor(
    'Alt+↓ 之后回到原来的先后',
    async () => {
      const state = await pagesState(page);
      return JSON.stringify(state.sizes) === JSON.stringify(sizes) ? state : null;
    },
    5_000,
  );
  assert.deepEqual(back.selection, [1], 'Alt+↓ 之后选中第 2 页');

  // 撤销一次：回到拖过之后的先后
  await page.keyboard.press('Control+z');
  await editSettled(page, 7, '撤销 Alt+↓');
  await waitFor(
    '撤销之后第 2 页又在最前',
    async () =>
      JSON.stringify((await pagesState(page)).sizes) ===
      JSON.stringify([sizes[1], sizes[0], sizes[2]]),
    5_000,
  );

  // 右键第 1 页「在后面插入空白页」：插一页和它一样大的空白页，选中、翻过去；Ctrl+Z 拿掉。先把列表滚到顶：
  // 右键时 Playwright 才滚的话，滚动事件到得比菜单晚，菜单一滚就关
  await page.locator('.mg-pages').evaluate((list) => {
    list.scrollTop = 0;
  });
  await sleep(100);
  await rows.nth(0).click({ button: 'right' });
  // 桌面版能从文件插入、提取（对话框是系统的，这里不点）
  for (const label of ['从文件插入页面', '提取页面']) {
    assert.ok(
      await page.locator('.mg-page-context-menu button', { hasText: label }).isEnabled(),
      `「${label}…」能点`,
    );
  }
  await page.locator('.mg-page-context-menu button', { hasText: '在后面插入空白页' }).click();
  await editSettled(page, 8, '插入空白页');
  const withBlank = await waitFor(
    '面板里多了一页',
    async () => {
      const state = await pagesState(page);
      return state.sizes.length === 4 && (await rows.count()) === 4 ? state : null;
    },
    5_000,
  );
  assert.deepEqual(
    withBlank.sizes,
    [sizes[1], sizes[1], sizes[0], sizes[2]],
    '插在第 1 页后面，和第 1 页一样大',
  );
  assert.deepEqual(withBlank.selection, [1], '选中新插的页');
  assert.equal(withBlank.currentPage, 1, '翻到新插的页');
  const blankThumb = await waitFor(
    '新页的缩略图是白的',
    async () => {
      const all = await thumbnails(page);
      return all.length >= 2 && all[1] ? all[1] : null;
    },
    10_000,
  );
  assert.equal(blankThumb.dark, 0, '空白页上什么也没有');
  await page.screenshot({ path: join(shots, 'pages-inserted.png') });
  await page.keyboard.press('Control+z');
  await editSettled(page, 9, '撤销插入');
  await waitFor('撤销之后三页', async () => (await pagesState(page)).sizes.length === 3, 5_000);

  // 界面直接发带文件的 page.insert：主进程拒绝（路径只能由它给）
  const refused = await page.evaluate(() =>
    window.__magpdfTransport
      .request('page.insert', {
        docId: 1,
        baseVersion: 0,
        at: 0,
        source: { file: { path: 'C:\\Windows\\win.ini' } },
      })
      .then(
        () => null,
        (error) => error?.code ?? String(error),
      ),
  );
  assert.equal(refused, 3005, '界面不能指定要插入的文件');
  const extractRefused = await page.evaluate(() =>
    window.__magpdfTransport
      .request('page.extract', { docId: 1, pageIds: [0], path: 'C:\\x.pdf' })
      .then(
        () => null,
        (error) => error?.code ?? String(error),
      ),
  );
  assert.equal(extractRefused, 1001, '界面不能直接提取（路径只能由主进程给）');

  // 菜单栏「页面」>「顺时针旋转 90°」：对页面面板里选中的页（第 1 页）；Ctrl+Z 转回来
  await page.locator('.mg-pages').evaluate((list) => {
    list.scrollTop = 0;
  });
  await sleep(100);
  await rows.nth(0).click();
  const beforeMenu = (await pagesState(page)).sizes;
  await page.locator('.mg-menubar .mg-menu', { hasText: '页面' }).click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: '顺时针旋转 90°' }),
    })
    .click();
  await editSettled(page, 10, '菜单栏旋转');
  await waitFor(
    '菜单栏旋转了第 1 页',
    async () =>
      JSON.stringify((await pagesState(page)).sizes) ===
      JSON.stringify([[beforeMenu[0][1], beforeMenu[0][0]], beforeMenu[1], beforeMenu[2]]),
    5_000,
  );
  await page.keyboard.press('Control+z');
  await editSettled(page, 11, '撤销菜单栏旋转');

  // 裁剪工具：在第 1 页上拖一个框，这一页只留框里的部分；菜单栏「页面」>「取消裁剪」恢复，Ctrl+Z 又裁回来
  await page.getByRole('button', { name: '裁剪（C）' }).click();
  assert.equal(await page.evaluate(() => window.__magpdf.store.getState().activeTool), 'crop');
  // 框画在第 1 页最大的那个对象外面一圈（页面坐标），换成屏幕坐标去拖
  const plan = await page.evaluate(() => {
    const controller = window.__magpdf.controller();
    const state = window.__magpdf.store.getState();
    const first = state.documents[state.activeDocumentId].snapshot.pages[0];
    const area = (o) => o.bbox.width * o.bbox.height;
    const target = [...first.objects].sort((a, b) => area(b) - area(a))[0];
    const margin = 10;
    const box = {
      x: Math.max(0, target.bbox.x - margin),
      y: Math.max(0, target.bbox.y - margin),
      right: Math.min(first.width, target.bbox.x + target.bbox.width + margin),
      bottom: Math.min(first.height, target.bbox.y + target.bbox.height + margin),
    };
    const view = controller.view;
    const scale = (view.zoom * 96) / 72;
    const origin = controller.pageLayout.pageRect(0);
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    const screen = (x, y) => ({
      x: canvas.left + (origin.x + x - view.x) * scale,
      y: canvas.top + (origin.y + y - view.y) * scale,
    });
    return {
      id: target.id,
      bbox: target.bbox,
      box,
      from: screen(box.x, box.y),
      to: screen(box.right, box.bottom),
      scale,
    };
  });
  const { from, to, scale } = plan;
  const uncropped = (await pagesState(page)).sizes;
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await editSettled(page, 12, '裁剪');
  const cropWanted = [(to.x - from.x) / scale, (to.y - from.y) / scale];
  const cropped = await waitFor(
    '第 1 页裁成了框的大小',
    async () => {
      const { sizes } = await pagesState(page);
      const [w, h] = sizes[0];
      return Math.abs(w - cropWanted[0]) < 2 && Math.abs(h - cropWanted[1]) < 2 ? sizes : null;
    },
    5_000,
  );
  // 对象在 PDF 里没动：页面坐标从框的左上角量起，挪了 (box.x, box.y)
  const shifted = await waitFor(
    '对象按新的可见区域重新换算',
    () =>
      page.evaluate(({ id, bbox, box }) => {
        const state = window.__magpdf.store.getState();
        const object = state.documents[state.activeDocumentId].snapshot.pages[0].objects.find(
          (o) => o.id === id,
        );
        if (!object) return null;
        const dx = object.bbox.x - (bbox.x - box.x);
        const dy = object.bbox.y - (bbox.y - box.y);
        return Math.abs(dx) < 1.5 && Math.abs(dy) < 1.5 ? object.bbox : null;
      }, plan),
    5_000,
  );
  assert.deepEqual(cropped.slice(1), uncropped.slice(1), '别的页不动');
  await tilesSettled(page, 1);
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'pages-crop.png') });

  await page.locator('.mg-menubar .mg-menu', { hasText: '页面' }).click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: '取消裁剪' }),
    })
    .click();
  await editSettled(page, 13, '取消裁剪');
  await waitFor(
    '取消裁剪后回到原来的大小',
    async () => JSON.stringify((await pagesState(page)).sizes) === JSON.stringify(uncropped),
    5_000,
  );
  await page.keyboard.press('Control+z');
  await editSettled(page, 14, '撤销取消裁剪');
  await waitFor(
    '撤销后又是裁过的',
    async () => JSON.stringify((await pagesState(page)).sizes) === JSON.stringify(cropped),
    5_000,
  );

  console.log(
    JSON.stringify({
      thumbnails: shown.map(({ width, height }) => [width, height]),
      thumbnailsMs,
      selection: after.selection,
      rotated: rotated.map(({ width, height }) => [width, height]),
      savedBytes: [original.length, saved.length],
      cropped: cropped[0].map((v) => Math.round(v)),
      croppedObject: [shifted.x, shifted.y].map((v) => Math.round(v)),
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true });
}
