/**
 * 剪切路径编辑（《交互设计》6.15）：从界面走一遍。
 *
 * 用提单样本的一份拷贝（页面 300×440 pt），右上角有一块蓝色的标志块（x 236–288、y 12–48）：
 *   U 换到形状工具，画一个压住蓝块左半边的椭圆（x 220–264、y 14–44）
 *   → V 回选择：点蓝块、按着 Shift 点椭圆 → “对象 > 用最上面的形状剪切”：
 *     椭圆不见了，蓝块只剩椭圆里面的部分，选框是露出来的那一块
 *   → 把剪过的蓝块往左拖 60 pt：剪切跟着走
 *   → 属性面板“剪切”一节点“去掉剪切”：整块在新位置露出来
 *   → 撤销到头，画面和打开时一样
 *   → 只选一个对象时“用最上面的形状剪切”按不动
 *   → 重做到剪好的样子，Ctrl+S 保存，关掉重开：蓝块还是剪着的
 * 每一步查版本号、对象的包围盒和画面上的颜色，存截图。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/clip-path.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_PDF       打开的 PDF，默认 tests/corpus/synthetic/freight-bl-composite.pdf
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  colorShares,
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
  viewPageAt,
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
const work = mkdtempSync(join(tmpdir(), 'magpdf-clip-'));
const file = join(work, 'clip-path.pdf');
copyFileSync(pdf, file);

/** 蓝块里、椭圆里面的一小块（页面坐标 pt：左、上、右、下），和蓝块里、椭圆外面的一小块 */
const INSIDE = [246, 17, 252, 21];
const OUTSIDE = [276, 16, 284, 22];
/** 拖 60 pt 以后同样的两块 */
const MOVED_INSIDE = [186, 17, 192, 21];
const MOVED_OUTSIDE = [216, 16, 224, 22];
/** 页眉这一带：打开时、撤销到头时比画面用 */
const HEADER = [10, 5, 292, 56];
/** 视图定在 150%、这一点居中：页眉、蓝块和拖过去的地方都在画布里 */
const ZOOM = 1.5;
const VIEW = { x: 150, y: 100 };

const near = (actual, expected, tolerance = 2.5) => Math.abs(actual - expected) <= tolerance;
const within = (box, [left, top, right, bottom]) =>
  near(box.x, left) &&
  near(box.y, top) &&
  near(box.x + box.width, right) &&
  near(box.y + box.height, bottom);

/** 第 1 页上的对象；给了 `id` 只要那一个。 */
function objects(page, id) {
  return page.evaluate((id) => {
    const state = window.__magpdf.store.getState();
    const all = state.documents[state.activeDocumentId].snapshot.pages[0].objects.map((o) => ({
      id: o.id,
      type: o.type,
      bbox: o.bbox,
      clipped: o.clipped === true,
    }));
    return id ? (all.find((o) => o.id === id) ?? null) : all;
  }, id);
}

const statusText = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);

/** 页面上一块在画面里的截图。 */
async function grab(page, [x0, y0, x1, y1]) {
  const a = await pageToScreen(page, x0, y0);
  const b = await pageToScreen(page, x1, y1);
  return page.screenshot({ clip: { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y } });
}

/** 这一块里蓝色占多少。 */
async function blue(page, area) {
  const png = await grab(page, area);
  return (await colorShares(page, png.toString('base64'))).blue;
}

/** 两张一样大的截图里差得明显的像素占多少。 */
function differing(page, a, b) {
  return page.evaluate(
    async ([a, b]) => {
      const read = async (text) => {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      };
      const [x, y] = [await read(a), await read(b)];
      if (x.length !== y.length) return 1;
      let count = 0;
      for (let i = 0; i < x.length; i += 4) {
        const apart =
          Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]);
        if (apart > 60) count++;
      }
      return count / (x.length / 4);
    },
    [a.toString('base64'), b.toString('base64')],
  );
}

/** 鼠标挪开、画面画完以后截整个窗口。 */
async function shot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `clip-path-${name}.png`) });
}

async function click(page, [x, y], shift = false) {
  const at = await pageToScreen(page, x, y);
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.click(at.x, at.y);
  if (shift) await page.keyboard.up('Shift');
}

/** 按住左键从页面上一点拖到另一点；按住 Ctrl 不吸附，挪的距离才准。 */
async function drag(page, from, to, hold) {
  const a = await pageToScreen(page, ...from);
  const b = await pageToScreen(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  if (hold) await page.keyboard.down(hold);
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
  if (hold) await page.keyboard.up(hold);
}

const selection = async (page) => (await documentState(page)).selection;
const selected = (page, count) =>
  waitFor(`选中 ${count} 个对象`, async () => (await selection(page)).length === count, 3_000);

/** 打开一份文档，等画好、定好视图。 */
async function start(files) {
  const launched = await launchApp(appBin, files);
  const { browser, page } = await connect(launched.port);
  await snapOff(page);
  await tilesSettled(page, 1);
  await viewPageAt(page, ZOOM, VIEW);
  await parkMouse(page);
  await waitFor('读到第 1 页的对象', async () => (await objects(page)).length > 0, 10_000);
  const stop = async () => {
    await browser.close().catch(() => undefined);
    launched.app.kill();
    await sleep(200);
    await cleanUp(launched.scratch);
  };
  return { page, stop };
}

let run;
try {
  run = await start([file]);
  let { page } = run;
  const opened = await grab(page, HEADER);
  const count = (await objects(page)).length;
  assert.ok((await blue(page, INSIDE)) > 0.9 && (await blue(page, OUTSIDE)) > 0.9, '蓝块在原处');

  // 1. 画一个椭圆压在蓝块上
  await page.keyboard.press('u');
  await page.locator('.mg-options select[aria-label="形状"]').selectOption('ellipse');
  await drag(page, [220, 14], [264, 44]);
  await editSettled(page, 1, '画椭圆');
  await shot(page, 'drawn');

  // 2. 点蓝块、Shift 点椭圆（蓝块外面的那一边），用菜单剪切
  await page.keyboard.press('v');
  await page.keyboard.press('Escape');
  await selected(page, 0);
  await click(page, [280, 18]);
  await selected(page, 1);
  const [block] = await selection(page);
  await click(page, [224, 29], true);
  await selected(page, 2);
  await clickMenu(page, '对象', '用最上面的形状剪切');
  await editSettled(page, 2, '剪切');
  await waitFor(
    '状态栏说剪好了',
    async () => (await statusText(page)) === '用形状剪切了 1 个对象，Ctrl+Z 撤销',
    5_000,
  );
  await selected(page, 1);
  assert.deepEqual(await selection(page), [block], '选中剪过的蓝块');
  assert.equal((await objects(page)).length, count, '椭圆拿走了');
  const clipped = await objects(page, block);
  assert.ok(clipped.clipped, '蓝块记着有剪切');
  assert.ok(within(clipped.bbox, [236, 14, 264, 44]), `选框：${JSON.stringify(clipped.bbox)}`);
  await shot(page, 'clipped');
  assert.ok((await blue(page, INSIDE)) > 0.9, '椭圆里面还是蓝的');
  assert.ok((await blue(page, OUTSIDE)) < 0.05, '椭圆外面露不出来');
  const panel = page.locator('.mg-properties-panel');
  await panel.getByText('只露出一部分').waitFor({ timeout: 3_000 });

  // 3. 往左拖 60 pt：剪切跟着走
  await drag(page, [250, 18], [190, 18], 'Control');
  await editSettled(page, 3, '拖动');
  const moved = await waitFor(
    '蓝块挪过去了',
    async () => {
      const found = await objects(page, block);
      return found && found.bbox.x < clipped.bbox.x - 40 ? found : null;
    },
    5_000,
  );
  assert.ok(within(moved.bbox, [176, 14, 204, 44]), `挪过去的：${JSON.stringify(moved.bbox)}`);
  await shot(page, 'moved');
  assert.ok((await blue(page, MOVED_INSIDE)) > 0.9, '新位置椭圆里面是蓝的');
  assert.ok((await blue(page, MOVED_OUTSIDE)) < 0.05, '新位置椭圆外面照样露不出来');
  assert.ok((await blue(page, INSIDE)) < 0.05, '原处没有了');

  // 4. 属性面板去掉剪切：整块露出来
  await panel.locator('button', { hasText: '去掉剪切' }).click();
  await editSettled(page, 4, '去掉剪切');
  const whole = await waitFor(
    '整块回来了',
    async () => {
      const found = await objects(page, block);
      return found && !found.clipped ? found : null;
    },
    5_000,
  );
  assert.ok(within(whole.bbox, [176, 12, 228, 48]), `整块：${JSON.stringify(whole.bbox)}`);
  await shot(page, 'released');
  assert.ok((await blue(page, MOVED_OUTSIDE)) > 0.9, '藏着的部分露出来了');

  // 5. 撤销到头，画面和打开时一样
  for (let undo = 1; undo <= 4; undo++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, 4 + undo, `第 ${undo} 次撤销`);
  }
  await page.keyboard.press('Escape');
  await selected(page, 0);
  await shot(page, 'undone');
  const differ = await differing(page, opened, await grab(page, HEADER));
  assert.ok(differ < 0.001, `撤销到头和打开时差了 ${(differ * 100).toFixed(2)}%`);

  // 6. 只选一个时按不动
  await click(page, [280, 18]);
  await selected(page, 1);
  await page.locator('.mg-menubar .mg-menu', { hasText: '对象' }).click();
  const item = page.locator('.mg-menubar .mg-menu-item', {
    has: page.locator('.mg-menu-label', { hasText: '用最上面的形状剪切' }),
  });
  assert.ok(await item.isDisabled(), '只选一个时灰着');
  // 停上去两行：做什么用、要怎样才能用
  assert.equal(
    await item.getAttribute('title'),
    '让别的对象只露出最上面那个形状里的部分\n至少选中两个对象：最上面的形状用来剪切其余的',
  );
  await page.locator('.mg-menubar .mg-menu', { hasText: '对象' }).click();

  // 7. 重做到剪好的样子，保存，关掉重开
  await page.keyboard.press('Control+Shift+Z');
  await editSettled(page, 9, '重做画椭圆');
  await page.keyboard.press('Control+Shift+Z');
  await editSettled(page, 10, '重做剪切');
  await page.keyboard.press('Control+s');
  await waitFor('存好了', async () => (await statusText(page)) === '已保存“clip-path.pdf”', 10_000);
  await run.stop();
  run = await start([file]);
  ({ page } = run);
  const kept = (await objects(page)).filter((o) => o.clipped);
  assert.equal(kept.length, 1, `重开后有剪切的对象：${JSON.stringify(kept)}`);
  assert.ok(within(kept[0].bbox, [236, 14, 264, 44]), `重开后：${JSON.stringify(kept[0].bbox)}`);
  await shot(page, 'reopened');
  assert.ok((await blue(page, INSIDE)) > 0.9 && (await blue(page, OUTSIDE)) < 0.05, '重开照样剪着');

  console.log(
    JSON.stringify({
      clipped: [+clipped.bbox.width.toFixed(1), +clipped.bbox.height.toFixed(1)],
      moved: +(clipped.bbox.x - moved.bbox.x).toFixed(1),
      released: +whole.bbox.width.toFixed(1),
      undone: true,
      reopened: true,
    }),
  );
} finally {
  await run?.stop();
  rmSync(work, { recursive: true, force: true });
}
