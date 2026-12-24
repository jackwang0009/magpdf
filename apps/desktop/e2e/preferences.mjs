/**
 * 偏好设置（《交互设计》6.8）：Ctrl+K 打开，历史记录步数改成 2、方向键微移改成 1 mm，点「确定」；
 * 设置写进数据目录下的 settings.json。选中红方块按三下 → 方块挪了 3 mm，引擎只记得最后两步。
 * 关掉再开（同一个数据目录）：设置还在，引擎一启动就按 2 步记。
 *
 * 用 color-devicergb.pdf（原版 PDFium 下能修改）。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/preferences.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  isRunning,
  launchApp,
  parkMouse,
  repo,
  requestWindowClose,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const pdf = join(repo, 'tests/corpus/synthetic/color-devicergb.pdf');
const MM = 72 / 25.4;

/** 面积最大的几个路径里最靠左上的那个（红方块）。 */
function firstSquare(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const objects = state.documents[state.activeDocumentId].snapshot.pages[0].objects;
    const squares = objects.filter(
      (o) => o.type === 'path' && o.pickable !== false && o.bbox.width > 40 && o.bbox.height > 40,
    );
    squares.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
    return squares[0] ?? null;
  });
}

/** 第 1 页上一点（页面坐标，pt）在窗口里的位置。 */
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
      };
    },
    [x, y],
  );
}

/** 选中红方块，按 `times` 下右方向键，等每一步都改完。返回方块和按完之后的历史记录。 */
async function nudgeSquare(page, times) {
  const square = await firstSquare(page);
  assert.ok(square, '第 1 页上没有找到方块');
  const center = await onPage(
    page,
    square.bbox.x + square.bbox.width / 2,
    square.bbox.y + square.bbox.height / 2,
  );
  await page.mouse.click(center.x, center.y);
  await waitFor(
    '方块被选中',
    async () => (await documentState(page)).selection.join() === square.id,
    3_000,
  );
  let { version } = await documentState(page);
  for (let i = 0; i < times; i++) {
    await page.keyboard.press('ArrowRight');
    version += 1;
    await editSettled(page, version, `第 ${i + 1} 下微移`);
  }
  const history = await waitFor(
    '历史记录更新',
    () =>
      page.evaluate((expected) => {
        const state = window.__magpdf.store.getState();
        const doc = state.documents[state.activeDocumentId];
        return doc.snapshot.version === expected ? doc.history : null;
      }, version),
    5_000,
  );
  return { before: square, after: await firstSquare(page), history };
}

const result = {};
const { app, port, scratch } = await launchApp(appBin, [pdf]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);

  await page.keyboard.press('Control+k');
  const dialog = page.locator('.mg-preferences-dialog');
  await dialog.waitFor();
  // 打开时在“常规”页
  await dialog.getByRole('tab', { name: '编辑', exact: true }).click();
  await dialog.getByLabel('历史记录步数').fill('2');
  await dialog.getByLabel('方向键微移').fill('1');
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  const settings = await page.evaluate(() => window.__magpdf.store.getState().settings);
  assert.equal(settings.historyLimit, 2);
  assert.equal(settings.nudgeMm, 1);
  const file = JSON.parse(readFileSync(join(scratch, 'data', 'roaming', 'settings.json'), 'utf8'));
  assert.equal(file.fmt, 1);
  assert.deepEqual(
    { historyLimit: file.editor.historyLimit, nudgeMm: file.editor.nudgeMm },
    { historyLimit: 2, nudgeMm: 1 },
  );

  const moved = await nudgeSquare(page, 3);
  const dx = moved.after.bbox.x - moved.before.bbox.x;
  assert.ok(Math.abs(dx - 3 * MM) < 0.05, `挪了 ${dx} pt，应该是 3 mm`);
  // 第一条是“打开”，引擎只记得最后两步
  assert.equal(moved.history.length, 3, JSON.stringify(moved.history));
  result.firstRun = { movedPt: Number(dx.toFixed(3)), history: moved.history };

  requestWindowClose(app.pid);
  // 有没保存的修改：关窗时问要不要保存，点「不保存」
  await page.getByRole('button', { name: '不保存' }).click();
  await waitFor('测试窗口退出', () => !isRunning(app.pid), 10_000);
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
}

// 同一个数据目录再开一次：设置还在，引擎一启动就按它
const second = await launchApp(appBin, [pdf], { scratch });
let secondBrowser;
try {
  let page;
  ({ browser: secondBrowser, page } = await connect(second.port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  const settings = await waitFor(
    '设置读回来',
    () =>
      page.evaluate(() => {
        const { settings } = window.__magpdf.store.getState();
        return settings.historyLimit === 2 ? settings : null;
      }),
    5_000,
  );
  assert.equal(settings.nudgeMm, 1);
  const moved = await nudgeSquare(page, 3);
  assert.equal(moved.history.length, 3, JSON.stringify(moved.history));
  result.secondRun = { history: moved.history };

  requestWindowClose(second.app.pid);
  await page.getByRole('button', { name: '不保存' }).click();
  await waitFor('测试窗口退出', () => !isRunning(second.app.pid), 10_000);
} finally {
  await secondBrowser?.close().catch(() => undefined);
  if (isRunning(second.app.pid)) second.app.kill();
  await cleanUp(scratch);
}

console.log(JSON.stringify(result));
console.log('偏好设置：通过');
