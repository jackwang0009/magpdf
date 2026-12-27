/**
 * 端到端：偏好设置补齐的界面（方案 8.3、8.4，《交互设计》6.8、8）。主进程那一半另有 settings-shortcuts.mjs，历史记录
 * 步数、微移另有 preferences.mjs。
 *
 *   界面颜色：点一档马上换（对话框后面的画布也跟着）→“取消”换回去 → 五档各“确定”一次，查画布、菜单栏、选项栏
 *   的颜色，各截一张图 → 最后停在“白”
 *   → 界面字号：点“大”马上换（字号、菜单栏和状态栏的高度）→“取消”换回去 → 再点“大”“确定”，后面几步都按大字走
 *   → 快捷键：给“编组”加 Ctrl+Alt+G、把 Ctrl+G 换给“吸附”→ 菜单上的字变了，按键按新的做事
 *   → 打印机记录（先用命令记两台编的打印机）：改偏移、超范围退回、删掉一台
 *   → 关掉重开（同一个数据目录）：界面颜色、字号、快捷键、打印机记录都还在，不让界面脚本跑起来时页面底色已经是
 *   “白”的、字号已经是“大”的（启动不先闪深色、不先按小字排）→ 快捷键全部恢复默认，界面颜色、字号改回默认。
 *
 * 用 color-devicergb.pdf（原版 PDFium 下能修改）。打印机名是编的，不碰真打印机。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/preferences-ui.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/preferences-ui-*.png。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  invokeTry,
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
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const shot = (page, name) => page.screenshot({ path: join(shots, `preferences-ui-${name}.png`) });

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-preferences-ui-'));
const settingsFile = () =>
  JSON.parse(readFileSync(join(scratch, 'data', 'roaming', 'settings.json'), 'utf8'));

/** 五档界面颜色：选项名、设置里的值、画布底色、菜单栏（外壳）、选项栏（面板）。见 packages/ui/src/tokens.ts。 */
const THEMES = [
  { label: '最深', id: 'dark-1', backdrop: 0x14, shell: 0x1c, panel: 0x22 },
  { label: '深（默认）', id: 'dark-2', backdrop: 0x1f, shell: 0x2b, panel: 0x32 },
  { label: '中灰', id: 'dark-3', backdrop: 0x2c, shell: 0x3a, panel: 0x42 },
  { label: '浅灰', id: 'dark-4', backdrop: 0x3a, shell: 0x4a, panel: 0x53 },
  { label: '白', id: 'light', backdrop: 0xc9, shell: 0xe4, panel: 0xf3 },
];
const theme = (id) => THEMES.find((found) => found.id === id);
/** 界面字号两档下量得到的几样：字号、菜单栏高、状态栏高。见 packages/ui/src/tokens.ts。 */
const FONT_SIZES = {
  standard: { label: '标准', font: '12px', menubar: '28px', status: '22px' },
  large: { label: '大', font: '14px', menubar: '32px', status: '26px' },
};
const gray = (value) => [value, value, value];
const closeTo = (actual, expected) => actual.every((v, i) => Math.abs(v - expected[i]) <= 3);

/** 一点附近 4×4 CSS 像素的平均颜色（0–255）。 */
async function colorAt(page, [x, y]) {
  const png = await page.screenshot({ clip: { x: x - 2, y: y - 2, width: 4, height: 4 } });
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const sum = [0, 0, 0];
    for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
    return sum.map((s) => Math.round(s / (data.length / 4)));
  }, png.toString('base64'));
}

/** 画布底色、菜单栏、选项栏各找一个只有底色的点。 */
async function samplePoints(page) {
  const points = await page.evaluate(() => {
    const controller = window.__magpdf.controller();
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    const view = controller.view;
    const rect = controller.pageLayout.pageRect(0);
    const scale = (view.zoom * 96) / 72;
    const left = canvas.left + (rect.x - view.x) * scale;
    const top = canvas.top + (rect.y - view.y) * scale;
    const right = left + rect.width * scale;
    const bottom = top + rect.height * scale;
    const backdrop = [
      [canvas.left + 30, canvas.bottom - 30],
      [canvas.right - 30, canvas.bottom - 30],
      [canvas.left + 30, canvas.top + 30],
    ].find(([x, y]) => x < left - 10 || x > right + 10 || y < top - 10 || y > bottom + 10);
    /** 这一条上从右往左找一个点到的就是它自己（不是里面的控件）的位置 */
    const blank = (selectors) => {
      const bar = document.querySelector(selectors[0]).getBoundingClientRect();
      const y = bar.top + 4;
      for (let x = bar.right - 8; x > bar.left; x -= 8) {
        if (selectors.some((s) => document.elementFromPoint(x, y)?.matches(s))) return [x, y];
      }
      return null;
    };
    return {
      backdrop: backdrop ?? null,
      shell: blank(['.mg-menubar', '.mg-menus']),
      panel: blank(['.mg-topbar', '.mg-options']),
    };
  });
  for (const [name, point] of Object.entries(points)) assert.ok(point, `没找到 ${name} 的取色点`);
  return points;
}

/** 画布、菜单栏、选项栏是不是这一档的颜色；CSS 变量也要对得上。 */
async function looksLike(page, id) {
  const expected = theme(id);
  await parkMouse(page);
  const points = await samplePoints(page);
  await waitFor(
    `界面换成 ${expected.label}`,
    async () => {
      const [backdrop, shell, panel] = [
        await colorAt(page, points.backdrop),
        await colorAt(page, points.shell),
        await colorAt(page, points.panel),
      ];
      return (
        closeTo(backdrop, gray(expected.backdrop)) &&
        closeTo(shell, gray(expected.shell)) &&
        closeTo(panel, gray(expected.panel))
      );
    },
    10_000,
    100,
  );
  assert.equal(await cssPanel(page), `#${expected.panel.toString(16).repeat(3)}`);
}

/** 字号、菜单栏和状态栏的高度是不是这一档的。 */
async function sizedLike(page, id) {
  const { label, ...expected } = FONT_SIZES[id];
  await waitFor(
    `界面字号换成“${label}”`,
    async () => {
      const got = await page.evaluate(() => {
        const style = (selector) => getComputedStyle(document.querySelector(selector));
        return {
          font: style('.mg-menubar').fontSize,
          menubar: style('.mg-menubar').height,
          status: style('.mg-status').height,
        };
      });
      return JSON.stringify(got) === JSON.stringify(expected);
    },
    10_000,
    100,
  );
}

/**
 * 界面脚本跑起来以前页面长什么样：不让它加载、重新载入，底色已经是“白”那一档的外壳色、字号已经是“大”的
 * （public/theme-boot.js），不是默认的深色小字。看完照常载回来。
 */
async function startsAsLeft(page) {
  const scripts = /\/assets\/[^/]+\.js$/;
  await page.route(scripts, (route) => route.abort());
  await page.reload();
  const before = await page.evaluate(() => ({
    mounted: document.getElementById('root').childElementCount,
    background: getComputedStyle(document.documentElement).backgroundColor,
    scheme: getComputedStyle(document.documentElement).colorScheme,
    font: getComputedStyle(document.documentElement).fontSize,
  }));
  assert.deepEqual(before, {
    mounted: 0,
    background: 'rgb(228, 228, 228)',
    scheme: 'light',
    font: '14px',
  });
  await page.unroute(scripts);
  await page.reload();
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await tilesSettled(page, 1);
  await parkMouse(page);
}

const cssPanel = (page) =>
  page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--mg-panel').trim(),
  );

async function openPreferences(page, tab) {
  await page.keyboard.press('Control+k');
  const dialog = page.locator('.mg-preferences-dialog');
  await dialog.waitFor();
  if (tab) await dialog.getByRole('tab', { name: tab, exact: true }).click();
  return dialog;
}

async function confirm(dialog) {
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
}

/** 菜单里这一项右边写的快捷键。 */
async function menuKey(page, menu, label) {
  const trigger = page.locator('.mg-menubar .mg-menu', { hasText: menu });
  await trigger.click();
  const item = page.locator('.mg-menubar .mg-menu-item', {
    has: page.locator('.mg-menu-label', { hasText: new RegExp(`^${label}$`) }),
  });
  const key = await item.locator('.mg-menu-key').textContent();
  await trigger.click();
  return key;
}

/** “快捷键”页：给 `name` 按一个键；撞了就“换过来”。 */
async function assign(dialog, name, keys) {
  await dialog.getByRole('button', { name: `给“${name}”添加快捷键`, exact: true }).click();
  const capture = dialog.locator('.mg-shortcut-capture');
  await capture.waitFor();
  await dialog.page().keyboard.press(keys);
  await capture.waitFor({ state: 'detached' });
  const replace = dialog.getByRole('button', { name: '换过来', exact: true });
  if (await replace.isVisible()) await replace.click();
}

/** 第 1 页上编进组里的对象数。 */
const groupedCount = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const objects = state.documents[state.activeDocumentId].snapshot.pages[0].objects;
    return objects.filter((object) => (object.groups ?? []).length > 0).length;
  });

/** 全选第 1 页的对象。 */
async function selectAll(page) {
  await page.keyboard.press('Control+a');
  return waitFor(
    '选中了对象',
    async () => {
      const { selection } = await documentState(page);
      return selection.length >= 2 ? selection.length : null;
    },
    5_000,
  );
}

/** 按一下改文档的键，等改完。 */
async function edit(page, keys, what) {
  const { version } = await documentState(page);
  await page.keyboard.press(keys);
  await editSettled(page, version + 1, what);
}

const snap = (page) => page.evaluate(() => window.__magpdf.store.getState().viewAids.snap);

async function call(page, command, args) {
  const result = await invokeTry(page, command, args);
  assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
  return result.ok;
}

/** 这个脚本自己开的程序：最后还在的结束掉。 */
const launched = [];

async function start() {
  const running = await launchApp(appBin, [pdf], { scratch });
  launched.push(running.app);
  const { browser, page } = await connect(running.port);
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await tilesSettled(page, 1);
  await parkMouse(page);
  return { app: running.app, browser, page, problems };
}

/** 关窗口；改过文档的话问要不要保存，点“不保存”。 */
async function quit(run) {
  requestWindowClose(run.app.pid);
  await waitFor(
    '测试窗口退出',
    async () => {
      if (!isRunning(run.app.pid)) return true;
      const discard = run.page.getByRole('button', { name: '不保存' });
      if (await discard.isVisible().catch(() => false))
        await discard.click().catch(() => undefined);
      return false;
    },
    15_000,
    200,
  );
  await run.browser.close().catch(() => undefined);
  assert.deepEqual(run.problems, []);
}

const result = {};
let run;
try {
  run = await start();
  let { page } = run;

  // ---------- 界面颜色 ----------
  await looksLike(page, 'dark-2');
  // 取色点要在对话框开着以前找
  const points = await samplePoints(page);
  let dialog = await openPreferences(page);
  assert.equal(
    await dialog.getByRole('tab', { name: '常规' }).getAttribute('aria-selected'),
    'true',
  );
  assert.equal(
    await dialog.getByRole('radio', { name: '深（默认）', exact: true }).isChecked(),
    true,
  );
  // 对话框开着时后面的画布蒙着一层，也跟着变亮
  const dimmed = await colorAt(page, points.backdrop);
  await dialog.getByRole('radio', { name: '浅灰', exact: true }).check();
  await waitFor(
    '对话框后面的画布跟着换',
    async () => (await colorAt(page, points.backdrop))[0] > dimmed[0] + 8,
    10_000,
    100,
  );
  assert.equal(await cssPanel(page), '#535353');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await looksLike(page, 'dark-2');

  for (const id of ['dark-1', 'dark-3', 'dark-2', 'dark-4', 'light']) {
    dialog = await openPreferences(page);
    await dialog.getByRole('radio', { name: theme(id).label, exact: true }).check();
    await confirm(dialog);
    await looksLike(page, id);
    assert.equal(settingsFile().ui.theme, id);
    await shot(page, id);
  }

  // ---------- 界面字号 ----------
  await sizedLike(page, 'standard');
  dialog = await openPreferences(page);
  assert.equal(await dialog.getByRole('radio', { name: '标准', exact: true }).isChecked(), true);
  await dialog.getByRole('radio', { name: '大', exact: true }).check();
  await sizedLike(page, 'large');
  await shot(page, 'large-preview');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await sizedLike(page, 'standard');
  dialog = await openPreferences(page);
  await dialog.getByRole('radio', { name: '大', exact: true }).check();
  await confirm(dialog);
  await sizedLike(page, 'large');
  assert.equal(settingsFile().ui.fontSize, 'large');
  await looksLike(page, 'light');
  await shot(page, 'large');

  // ---------- 快捷键 ----------
  assert.equal(await menuKey(page, '对象', '编组'), 'Ctrl+G');
  assert.equal(await menuKey(page, '视图', '吸附'), '');
  dialog = await openPreferences(page, '快捷键');
  await assign(dialog, '编组', 'Control+Alt+g');
  await assign(dialog, '吸附', 'Control+g');
  await shot(page, 'shortcuts');
  await confirm(dialog);
  assert.deepEqual(settingsFile().shortcuts, {
    'object.group': ['Ctrl+Alt+G'],
    'view.toggleSnap': ['Ctrl+G'],
  });
  assert.equal(await menuKey(page, '对象', '编组'), 'Ctrl+Alt+G');
  assert.equal(await menuKey(page, '视图', '吸附'), 'Ctrl+G');

  await selectAll(page);
  await edit(page, 'Control+Alt+g', '编组');
  assert.ok((await groupedCount(page)) >= 2, '按 Ctrl+Alt+G 编了组');
  await edit(page, 'Control+Shift+G', '取消编组');
  assert.equal(await groupedCount(page), 0);
  const before = await snap(page);
  await page.keyboard.press('Control+g');
  await waitFor('Ctrl+G 现在开关吸附', async () => (await snap(page)) !== before, 5_000);
  assert.equal(await groupedCount(page), 0, 'Ctrl+G 不再编组');
  await page.keyboard.press('Control+g');
  await waitFor('吸附开回来', async () => (await snap(page)) === before, 5_000);

  // ---------- 打印机记录 ----------
  for (const [printer, offsetMm] of [
    ['MagPDF 测试机 A', [1.5, -0.5]],
    ['MagPDF 测试机 B', [0, 0]],
  ]) {
    await call(page, 'printer_remember_offset', { params: { printer, offsetMm } });
  }
  dialog = await openPreferences(page, '打印');
  const offsetX = dialog.getByLabel('“MagPDF 测试机 A”的偏移 X（mm）');
  await offsetX.waitFor();
  assert.equal(await offsetX.inputValue(), '1.50');
  await offsetX.fill('2.25');
  await offsetX.press('Enter');
  await waitFor(
    '偏移存进去了',
    async () => (await call(page, 'printer_memories'))[0]?.offsetMm?.[0] === 2.25,
    5_000,
  );
  assert.equal(await dialog.isVisible(), true, '回车不关对话框');
  await offsetX.fill('200');
  await offsetX.press('Enter');
  await dialog.getByRole('alert').waitFor();
  assert.equal(await offsetX.inputValue(), '2.25');
  await shot(page, 'printers');
  await dialog.getByRole('button', { name: '删除“MagPDF 测试机 B”的记录' }).click();
  await waitFor(
    '删掉了一台',
    async () => (await call(page, 'printer_memories')).length === 1,
    5_000,
  );
  await confirm(dialog);
  result.firstRun = { printers: await call(page, 'printer_memories') };
  await quit(run);

  // ---------- 重启：都还在 ----------
  run = await start();
  ({ page } = run);
  await looksLike(page, 'light');
  await sizedLike(page, 'large');
  await startsAsLeft(page);
  assert.equal(await menuKey(page, '对象', '编组'), 'Ctrl+Alt+G');
  assert.equal(await menuKey(page, '视图', '吸附'), 'Ctrl+G');
  await selectAll(page);
  await edit(page, 'Control+Alt+g', '重启后编组');
  assert.ok((await groupedCount(page)) >= 2);
  await edit(page, 'Control+Shift+G', '取消编组');

  // ---------- 恢复默认 ----------
  dialog = await openPreferences(page, '快捷键');
  await dialog.getByRole('button', { name: '全部恢复默认', exact: true }).click();
  await confirm(dialog);
  assert.deepEqual(settingsFile().shortcuts ?? {}, {});
  assert.equal(await menuKey(page, '对象', '编组'), 'Ctrl+G');
  assert.equal(await menuKey(page, '视图', '吸附'), '');
  await selectAll(page);
  await edit(page, 'Control+g', '恢复默认后 Ctrl+G 编组');
  assert.ok((await groupedCount(page)) >= 2);

  dialog = await openPreferences(page);
  assert.equal(await dialog.getByRole('radio', { name: '白', exact: true }).isChecked(), true);
  assert.equal(await dialog.getByRole('radio', { name: '大', exact: true }).isChecked(), true);
  await dialog.getByRole('radio', { name: '深（默认）', exact: true }).check();
  await dialog.getByRole('radio', { name: '标准', exact: true }).check();
  await confirm(dialog);
  await looksLike(page, 'dark-2');
  await sizedLike(page, 'standard');
  const { ui } = settingsFile();
  assert.deepEqual([ui.theme, ui.fontSize], ['dark-2', 'standard']);

  dialog = await openPreferences(page, '打印');
  const kept = dialog.getByLabel('“MagPDF 测试机 A”的偏移 X（mm）');
  await kept.waitFor();
  assert.equal(await kept.inputValue(), '2.25');
  assert.equal(await dialog.getByLabel('“MagPDF 测试机 B”的偏移 X（mm）').count(), 0);
  await confirm(dialog);
  await quit(run);

  console.log(JSON.stringify(result));
  console.log('偏好设置界面：通过');
} finally {
  await run?.browser.close().catch(() => undefined);
  for (const app of launched) if (isRunning(app.pid)) app.kill();
  await cleanUp(scratch);
}
