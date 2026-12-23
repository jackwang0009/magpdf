/**
 * 编组、锁定、图层改名（《交互设计》2.1、5.2、8）：从界面走一遍。
 *
 * 打开提单样本的一份拷贝（300×440 pt）：
 *   点选发货人那一行字、按着 Shift 点收货人那一行和右上角的蓝色标志块 → Ctrl+G 编组（画面不变）
 *   → Esc → 点蓝块选中整组 → 拖动整组 → 双击进到组里，单独拖蓝块 → Esc 出来
 *   → 图层面板里锁定这一组、双击组名改名“抬头” → 画布上点不中
 *   → 撤销到头画面和打开时一样 → 重做到头，Ctrl+S 保存，关掉重开：编组、名字、锁定、位置都还在
 *   → 图层面板里解锁，取消编组 → 撤销两步，编组、名字、锁定回来，画面和重开时一样
 * 每一步查版本号、对象的包围盒和编组、状态栏，存截图。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/group-lock.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
  viewPageAt,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-group-'));
const file = join(work, 'group-lock.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), file);

/** 提单上发货人、收货人那一行字和右上角蓝色标志块里的一点（页面坐标 pt） */
const SHIPPER = [40, 79];
const CONSIGNEE = [40, 129];
const BLOCK = [270, 18];
/** 整组拖动的距离 */
const DRAG = [8, 24];
/** 进到组里以后把蓝块往下单独拖多远 */
const NUDGE = 30;
/** 整组拖过以后蓝块上、别的东西都没压着的一点（在表格线右边） */
const ALONE = [292, 66];
/** 页面上面这一大块：打开时、撤销到头时比画面用（整页在画布里放不下） */
const PAGE = [0, 0, 300, 300];
/** 视图定在 125%、这一点居中 */
const ZOOM = 1.25;
const VIEW = { x: 150, y: 150 };

const near = (actual, expected, tolerance = 1.5) => Math.abs(actual - expected) <= tolerance;
/** `box` 是 `base` 挪了 `(dx, dy)` 的样子。 */
const moved = (box, base, dx, dy) =>
  near(box.x, base.x + dx) &&
  near(box.y, base.y + dy) &&
  near(box.width, base.width) &&
  near(box.height, base.height);

/** 当前文档第 1 页上的对象。 */
function objects(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[0].objects.map((o) => ({
      id: o.id,
      type: o.type,
      bbox: o.bbox,
      locked: o.locked === true,
      groups: (o.groups ?? []).map((g) => ({ id: g.id, name: g.name ?? null })),
    }));
  });
}

/** 这几个对象现在的样子，按给的先后。 */
async function byIds(page, ids) {
  const all = new Map((await objects(page)).map((o) => [o.id, o]));
  return ids.map((id) => {
    const found = all.get(id);
    assert.ok(found, `对象 ${id} 还在`);
    return found;
  });
}

/** 在组里的对象。 */
const grouped = async (page) => (await objects(page)).filter((o) => o.groups.length > 0);

const scope = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].groupScope?.ids ?? null;
  });

const statusText = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);
const said = (page, text) =>
  waitFor(`状态栏说“${text}”`, async () => (await statusText(page)) === text, 5_000);

const selection = async (page) => (await documentState(page)).selection;
const selected = (page, count) =>
  waitFor(`选中 ${count} 个对象`, async () => (await selection(page)).length === count, 3_000);

/** 页面上一块在画面里的截图。 */
async function grab(page, [x0, y0, x1, y1]) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  const a = await pageToScreen(page, x0, y0);
  const b = await pageToScreen(page, x1, y1);
  return page.screenshot({ clip: { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y } });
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

/** 画面应该和 `expected` 一样。 */
async function looksLike(page, expected, what) {
  const differ = await differing(page, expected, await grab(page, PAGE));
  assert.ok(differ < 0.001, `${what}画面差了 ${(differ * 100).toFixed(2)}%`);
}

/** 鼠标挪开、画面画完以后截整个窗口。 */
async function shot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `group-lock-${name}.png`) });
}

async function click(page, [x, y], shift = false) {
  const at = await pageToScreen(page, x, y);
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.click(at.x, at.y);
  if (shift) await page.keyboard.up('Shift');
}

/** 在页面上从 `from` 拖到 `to`。 */
async function drag(page, from, to) {
  const a = await pageToScreen(page, ...from);
  const b = await pageToScreen(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
}

/** Esc 到什么也没选（在组里面时要多按几下）。 */
async function deselect(page) {
  for (let i = 0; i < 4 && ((await selection(page)).length > 0 || (await scope(page))); i++) {
    await page.keyboard.press('Escape');
  }
  await selected(page, 0);
}

/** 把一个面板标签页切到前面。 */
async function showTab(page, title) {
  await page
    .locator('.dv-tab', { hasText: new RegExp(`^${title}$`) })
    .first()
    .click();
  await page.locator('.mg-layers').waitFor({ timeout: 5_000 });
}

/** 图层面板里名字是 `name` 的那一行。 */
const layerRow = (page, name) =>
  page
    .locator('.mg-layers li.mg-layer-row')
    .filter({ has: page.locator('.mg-layer-name', { hasText: new RegExp(`^${name}$`) }) });

/** 打开文档。 */
async function start() {
  const launched = await launchApp(appBin, [file]);
  const { browser, page } = await connect(launched.port);
  await snapOff(page);
  await waitFor(
    '文档打开了',
    () => page.evaluate(() => window.__magpdf?.store.getState().documentOrder.length === 1),
    10_000,
  );
  await tilesSettled(page, 1);
  await viewPageAt(page, ZOOM, VIEW);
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
  run = await start();
  let { page } = run;
  const opened = await grab(page, PAGE);

  // 1. 选三个，编组：画面一点不变
  await click(page, SHIPPER);
  await selected(page, 1);
  await click(page, CONSIGNEE, true);
  await selected(page, 2);
  await click(page, BLOCK, true);
  await selected(page, 3);
  const ids = await selection(page);
  const before = await byIds(page, ids);
  const block = before.find((o) => o.type === 'path');
  assert.ok(block && before.filter((o) => o.type === 'text').length === 2, JSON.stringify(before));
  await page.keyboard.press('Control+g');
  await editSettled(page, 1, '编组');
  await said(page, '已编组 3 个对象');
  const members = await byIds(page, ids);
  const groupId = members[0].groups[0]?.id;
  assert.ok(
    members.every((o) => o.groups.length === 1 && o.groups[0].id === groupId),
    `编组：${JSON.stringify(members)}`,
  );
  assert.ok((await page.locator('.mg-status').textContent()).includes('已选 1 个编组（3 个对象）'));
  await shot(page, 'grouped');
  await deselect(page);
  await looksLike(page, opened, '编组后');

  // 2. 单击其中一个选中整组
  await click(page, BLOCK);
  await selected(page, 3);

  // 3. 拖动整组：三个一起走
  await drag(page, BLOCK, [BLOCK[0] + DRAG[0], BLOCK[1] + DRAG[1]]);
  await editSettled(page, 2, '拖动整组');
  for (const [i, o] of (await byIds(page, ids)).entries()) {
    assert.ok(moved(o.bbox, before[i].bbox, ...DRAG), `整组拖动：${JSON.stringify(o)}`);
  }

  // 4. 双击进到组里，单独拖蓝块
  const at = await pageToScreen(page, ...ALONE);
  await page.mouse.dblclick(at.x, at.y);
  await selected(page, 1);
  assert.deepEqual(await selection(page), [block.id]);
  assert.deepEqual(await scope(page), [groupId]);
  await shot(page, 'inside');
  await drag(page, ALONE, [ALONE[0], ALONE[1] + NUDGE]);
  await editSettled(page, 3, '单独拖蓝块');
  const nudged = await byIds(page, ids);
  for (const [i, o] of nudged.entries()) {
    const dy = o.id === block.id ? DRAG[1] + NUDGE : DRAG[1];
    assert.ok(moved(o.bbox, before[i].bbox, DRAG[0], dy), `组里单独改：${JSON.stringify(o)}`);
  }
  await page.keyboard.press('Escape');
  await selected(page, 3);
  assert.equal(await scope(page), null);

  // 5. 图层面板里锁定这一组、改名
  await showTab(page, '图层');
  await layerRow(page, '编组').locator('.mg-layer-toggle').nth(1).click();
  await editSettled(page, 4, '锁定');
  await selected(page, 0);
  await layerRow(page, '编组').locator('.mg-layer').dblclick();
  await page.locator('.mg-layer-rename').fill('抬头');
  await page.locator('.mg-layer-rename').press('Enter');
  await editSettled(page, 5, '改名');
  const locked = await byIds(page, ids);
  assert.ok(
    locked.every((o) => o.locked && o.groups[0]?.name === '抬头'),
    `锁定、改名：${JSON.stringify(locked)}`,
  );
  await shot(page, 'locked');
  const point = [ALONE[0], ALONE[1] + NUDGE];
  await click(page, point);
  await sleep(100);
  assert.deepEqual(await selection(page), [], '锁着的组点不中');

  // 6. 撤销到头和打开时一样，重做到头
  const edited = await grab(page, PAGE);
  for (let step = 1; step <= 5; step++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, 5 + step, `第 ${step} 次撤销`);
  }
  await deselect(page);
  await looksLike(page, opened, '撤销到头');
  assert.equal((await grouped(page)).length, 0);
  for (let step = 1; step <= 5; step++) {
    await page.keyboard.press('Control+Shift+Z');
    await editSettled(page, 10 + step, `第 ${step} 次重做`);
  }
  await deselect(page);
  await looksLike(page, edited, '重做到头');

  // 7. 保存，关掉重开：编组、名字、锁定、位置都还在
  await page.keyboard.press('Control+s');
  await said(page, '已保存“group-lock.pdf”');
  await run.stop();
  run = await start();
  ({ page } = run);
  const reopened = await grouped(page);
  assert.equal(reopened.length, 3, `重开后的编组：${JSON.stringify(reopened)}`);
  assert.ok(
    reopened.every((o) => o.locked && o.groups[0].name === '抬头'),
    `重开后的名字、锁定：${JSON.stringify(reopened)}`,
  );
  for (const o of locked) {
    assert.ok(
      reopened.some((r) => r.type === o.type && moved(r.bbox, o.bbox, 0, 0)),
      `重开后还在原处：${JSON.stringify(o)}`,
    );
  }
  await looksLike(page, edited, '重开后');
  await click(page, point);
  await sleep(100);
  assert.deepEqual(await selection(page), [], '重开后还是点不中');
  await shot(page, 'reopened');

  // 8. 解锁、取消编组，撤销两步
  await showTab(page, '图层');
  await layerRow(page, '抬头').locator('.mg-layer-toggle').nth(1).click();
  await editSettled(page, 1, '解锁');
  await layerRow(page, '抬头').locator('.mg-layer').click();
  await selected(page, 3);
  await page.keyboard.press('Control+Shift+G');
  await editSettled(page, 2, '取消编组');
  await said(page, '已取消编组');
  assert.equal((await grouped(page)).length, 0);
  for (let step = 1; step <= 2; step++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, 2 + step, `重开后第 ${step} 次撤销`);
  }
  const restored = await grouped(page);
  assert.ok(
    restored.length === 3 && restored.every((o) => o.locked && o.groups[0].name === '抬头'),
    `撤销后：${JSON.stringify(restored)}`,
  );
  await deselect(page);
  await looksLike(page, edited, '撤销取消编组以后');
  await shot(page, 'undone');

  console.log(
    JSON.stringify({
      grouped: ids.length,
      movedPt: DRAG,
      editedInside: true,
      lockedAndRenamed: true,
      reopened: reopened.length,
      undone: true,
    }),
  );
} finally {
  await run?.stop();
  rmSync(work, { recursive: true, force: true });
}
