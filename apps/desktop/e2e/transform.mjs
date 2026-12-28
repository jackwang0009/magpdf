/**
 * 自由变换、精确数值、对齐分布（《用户手册》5.2、《交互设计》2.2）：从界面走一遍。
 *
 * 提单样本的一份拷贝（300×440 pt）和一份两页的小文件（每页一根红色长条、一个蓝色的 L 形）：
 *   点右上角蓝色标志块 → Ctrl+T，方向键挪、Esc：原样、版本不动
 *   → Ctrl+T，拖角缩放、框外拖旋转、按住 Ctrl 拖上边中点斜切、角度和参考点 X 改数字（算式）、回车：一步，
 *     Ctrl+Z 一步画面还原
 *   → 右键把标题“BILL OF LADING”水平翻转，撤销
 *   → 三个对象左对齐（再点一次说“已经对齐了”）、垂直分布，撤销
 *   → 只选中一个对象时按页面对齐（设的还是选区），再用选项栏的“页面”“选区”开关换、菜单里跟着变，撤销
 *   → 放一个 Code 128 条码：右键菜单和选项栏里翻转、斜切灰着；转 30° 以后宽高只能一起改
 *   → 选项栏里输入 X、`15+5` 这样的宽，撤销
 *   → 翻转标题，Ctrl+S 保存，关掉重开画面一样
 *   两页的文件：两页各选一根长条一起拖，一步撤销。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/transform.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  subMenuItem,
  tilesSettled,
  vectorPdf,
  viewPageAt,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-transform-'));
const file = join(work, 'transform.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), file);
const two = join(work, 'transform-two.pdf');
/** 长条 [30, 200, 80, 220]，L 形 [150, 100, 210, 160]（PDF 用户空间，pt）。 */
const CONTENT =
  '1 0 0 rg 30 200 50 20 re f 0 0 1 rg 150 100 m 210 100 l 210 115 l 165 115 l 165 160 l 150 160 l h f';
writeFileSync(two, vectorPdf({ width: 100, height: 100 }, [CONTENT, CONTENT]), 'latin1');

/** 提单上右上角蓝色标志块、标题、发货人那一行里的一点（页面坐标 pt） */
const BLOCK = [270, 18];
const TITLE = [20, 26];
const SHIPPER = [40, 79];
/** 放条码的地方 */
const BARCODE_AT = [20, 265];
/** 两页文件里长条中间的一点 */
const BAR = [55, 73];
/** 页面上面这一大块：比画面用 */
const PAGE = [0, 0, 300, 360];
/** 视图定在 100%、这一点居中 */
const ZOOM = 1;
const VIEW = { x: 150, y: 200 };
const MM = 72 / 25.4;

const near = (actual, expected, tolerance = 1) => Math.abs(actual - expected) <= tolerance;
const sameBox = (a, b, tolerance) =>
  near(a.x, b.x, tolerance) &&
  near(a.y, b.y, tolerance) &&
  near(a.width, b.width, tolerance) &&
  near(a.height, b.height, tolerance);

/** 当前文档第 `index` 页上的对象。 */
function objects(page, index = 0) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[index].objects.map((o) => ({
      id: o.id,
      type: o.type,
      bbox: o.bbox,
      component: o.component?.kind ?? null,
    }));
  }, index);
}

const byId = async (page, id, index = 0) => (await objects(page, index)).find((o) => o.id === id);

const statusText = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);
const said = (page, text) =>
  waitFor(`状态栏说“${text}”`, async () => (await statusText(page)) === text, 5_000);

const selection = async (page) => (await documentState(page)).selection;
const selected = (page, count) =>
  waitFor(`选中 ${count} 个对象`, async () => (await selection(page)).length === count, 3_000);

/** 历史记录里做到的最后一步叫什么。 */
async function lastStep(page) {
  const { docId } = await engineDoc(page);
  const list = await engineRequest(page, 'history.list', { docId });
  return list.entries[list.current - 1]?.label ?? null;
}

/** 页面上一块在画面里的截图。 */
async function grab(page, [x0, y0, x1, y1]) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  const a = await pageToScreen(page, x0, y0);
  const b = await pageToScreen(page, x1, y1);
  return page.screenshot({ clip: { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y } });
}

/** 取消选中以后截一块：选框不算在画面里。 */
async function picture(page) {
  await page.keyboard.press('Escape');
  await selected(page, 0);
  return grab(page, PAGE);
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

/** 画面和 `expected` 一样。 */
async function same(page, expected, what) {
  const share = await differing(page, expected, await picture(page));
  assert.ok(share < 0.001, `${what}：画面差了 ${(share * 100).toFixed(2)}%`);
}

/** 鼠标挪开、画面画完以后截整个窗口。 */
async function shot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `transform-${name}.png`) });
}

async function click(page, [x, y], shift = false, index = 0) {
  const at = await pageToScreen(page, x, y, index);
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.click(at.x, at.y);
  if (shift) await page.keyboard.up('Shift');
}

/** 从 `from` 拖到 `to`（页面坐标）；`key` 全程按住。 */
async function drag(page, from, to, key, index = 0) {
  const a = await pageToScreen(page, ...from, index);
  const b = await pageToScreen(page, ...to, index);
  if (key) await page.keyboard.down(key);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
  if (key) await page.keyboard.up(key);
}

/** 自由变换框上的一点（页面坐标）：起始框里按比例 `(u, v)` 的点经过现在的变换。 */
function framePoint(page, u, v) {
  return page.evaluate(
    ([u, v]) => {
      const controller = window.__magpdf.controller();
      const session = window.__magpdf.store.getState().transform;
      const { x, y, width, height } = session.start;
      const [a, b, c, d, e, f] = session.pose.matrix;
      const [px, py] = [x + width * u, y + height * v];
      const at = controller.pageLayout.pageRect(0);
      return [a * px + c * py + e - at.x, b * px + d * py + f - at.y];
    },
    [u, v],
  );
}

const shift = ([x, y], dx, dy) => [x + dx, y + dy];

const field = (page, label) => page.locator(`.mg-options input[aria-label="${label}"]`);
const bar = (page) => page.locator('.mg-transform-bar');
const button = (page, label) => page.locator(`.mg-options button[aria-label="${label}"]`);

/** 数值框里写上 `text`、回车。 */
async function type(page, label, text) {
  await field(page, label).fill(text);
  await field(page, label).press('Enter');
}

/** 打开“对象”菜单里的子菜单，点那一项。 */
async function objectMenu(page, submenu, label) {
  await page.locator('.mg-menu', { hasText: '对象' }).click();
  await page.locator(`.mg-menu-popup button:has(.mg-menu-label:text-is("${submenu}"))`).click();
  await page.locator(`.mg-submenu button:has(.mg-menu-label:text-is("${label}"))`).click();
}

/** 在 `point` 上点右键，返回右键菜单“变换”下一级里写着 `label` 的那一项。 */
async function contextItem(page, point, label) {
  const at = await pageToScreen(page, ...point);
  await page.mouse.click(at.x, at.y, { button: 'right' });
  const menu = page.locator('.mg-canvas-menu');
  await menu.waitFor({ timeout: 3_000 });
  const item = await subMenuItem(menu, '变换', label);
  await item.waitFor({ timeout: 3_000 });
  return item;
}

/** 换到文件名是 `name` 的那一份文档，等它画完。 */
async function switchTo(page, name) {
  await page.evaluate((name) => {
    const state = window.__magpdf.store.getState();
    const doc = Object.values(state.documents).find((d) => d.snapshot.name === name);
    state.activateDocument(doc.snapshot.id);
  }, name);
  await waitFor(`换到 ${name}`, async () => (await documentState(page)).name === name, 5_000);
  await tilesSettled(page, 1);
}

/** 换到 `name`，把视图定到 `zoom`、`view` 居中。 */
async function activate(page, name, zoom, view) {
  await switchTo(page, name);
  await viewPageAt(page, zoom, view);
  await waitFor('读到第 1 页的对象', async () => (await objects(page)).length > 0, 10_000);
}

/** 打开几份文档。 */
async function start(files) {
  const launched = await launchApp(appBin, files);
  const { browser, page } = await connect(launched.port);
  await waitFor(
    '文档都打开了',
    () =>
      page.evaluate(
        (count) => window.__magpdf?.store.getState().documentOrder.length === count,
        files.length,
      ),
    10_000,
  );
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
  run = await start([file, two]);
  let { page } = run;
  await activate(page, 'transform.pdf', ZOOM, VIEW);
  const opened = await picture(page);
  let version = 0;
  const settled = (what) => editSettled(page, ++version, what);
  const undo = async (what) => {
    await page.keyboard.press('Control+z');
    await settled(`撤销${what}`);
  };

  // 1. 进自由变换，挪一挪，Esc：原样
  await click(page, BLOCK);
  await selected(page, 1);
  const [blockId] = await selection(page);
  const block = await byId(page, blockId);
  assert.equal(block.type, 'path', JSON.stringify(block));
  await page.keyboard.press('Control+t');
  await bar(page).waitFor({ timeout: 3_000 });
  await said(
    page,
    '自由变换：拖控制点缩放，框外拖旋转，按住 Ctrl 拖边中点斜切；回车确定，Esc 取消',
  );
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await bar(page).waitFor({ state: 'detached', timeout: 3_000 });
  await said(page, '已取消变换');
  assert.equal((await documentState(page)).version, 0, '取消不改文档');

  // 2. 缩放、旋转、斜切、改数字、回车
  await page.keyboard.press('Control+t');
  await bar(page).waitFor({ timeout: 3_000 });
  const corner = await framePoint(page, 1, 1);
  await drag(page, corner, shift(corner, -18, 18));
  assert.notEqual(await field(page, '宽').inputValue(), '100.00', '缩放过');
  const outside = shift(await framePoint(page, 0, 1), -15, 15);
  await drag(page, outside, shift(outside, 0, -40));
  assert.notEqual(await field(page, '角度').inputValue(), '0.00', '转过');
  const top = await framePoint(page, 0.5, 0);
  await drag(page, top, shift(top, 16, 0), 'Control');
  assert.notEqual(await field(page, '斜切').inputValue(), '0.00', '斜过');
  await type(page, '角度', '15');
  assert.equal(await field(page, '角度').inputValue(), '15.00');
  const x = Number(await field(page, '参考点 X').inputValue());
  await type(page, '参考点 X', `${x}-10`);
  assert.ok(near(Number(await field(page, '参考点 X').inputValue()), x - 10, 0.02));
  await shot(page, 'session');
  // 框里没改过时回车就是确定
  await field(page, '参考点 X').press('Enter');
  await settled('确定变换');
  await said(page, '已确定变换');
  assert.equal(await bar(page).count(), 0);
  assert.match(await lastStep(page), /^(移动|变换) 1 个对象$/);
  const transformed = await byId(page, blockId);
  assert.ok(!sameBox(transformed.bbox, block.bbox), JSON.stringify(transformed));
  await shot(page, 'committed');
  await undo('自由变换');
  await same(page, opened, '一步撤销');

  // 3. 翻转：右键把标题左右翻过来
  await click(page, TITLE);
  await selected(page, 1);
  await (await contextItem(page, TITLE, '水平翻转')).click();
  await settled('水平翻转');
  assert.equal(await lastStep(page), '翻转 1 个对象');
  const flipped = await picture(page);
  assert.ok((await differing(page, opened, flipped)) > 0.001, '翻转以后画面变了');
  await undo('翻转');
  await same(page, opened, '撤销翻转');

  // 4. 三个对象左对齐、垂直分布
  await click(page, TITLE);
  await selected(page, 1);
  await click(page, BLOCK, true);
  await selected(page, 2);
  await click(page, SHIPPER, true);
  await selected(page, 3);
  const ids = await selection(page);
  const boxes = async () => {
    const all = await objects(page);
    return ids.map((id) => all.find((o) => o.id === id).bbox);
  };
  const left = Math.min(...(await boxes()).map((b) => b.x));
  await button(page, '左对齐').click();
  await settled('左对齐');
  assert.ok(
    (await boxes()).every((b) => near(b.x, left, 0.5)),
    `左对齐：${JSON.stringify(await boxes())}`,
  );
  assert.equal(await lastStep(page), '对齐 2 个对象');
  await button(page, '左对齐').click();
  await said(page, '已经对齐了');
  assert.equal((await documentState(page)).version, version, '已经对齐的不进撤销');
  await button(page, '垂直分布').click();
  await settled('垂直分布');
  const [first, second, third] = (await boxes()).sort((a, b) => a.y - b.y);
  const gaps = [second.y - (first.y + first.height), third.y - (second.y + second.height)];
  assert.ok(near(gaps[0], gaps[1], 0.5), `垂直分布：间距 ${gaps}`);
  assert.match(await lastStep(page), /^分布 \d 个对象$/);
  await shot(page, 'aligned');
  await undo('分布');
  await undo('对齐');
  await same(page, opened, '撤销对齐、分布');

  // 5. 一个对象对齐到页面
  await click(page, BLOCK);
  await selected(page, 1);
  const target = () =>
    page.evaluate(() => {
      const pressed = (label) =>
        document.querySelector(`.mg-options [aria-label="${label}"]`).ariaPressed === 'true';
      return {
        setting: window.__magpdf.store.getState().alignTo,
        selection: pressed('对齐到选区'),
        page: pressed('对齐到页面'),
      };
    });
  assert.deepEqual(await target(), { setting: 'selection', selection: true, page: false });
  assert.equal(
    await button(page, '左对齐').getAttribute('title'),
    '左对齐（只选中一个，按页面对齐）',
  );
  await button(page, '左对齐').click();
  await settled('只选中一个，左对齐');
  assert.ok(near((await byId(page, blockId)).bbox.x, 0, 0.5), '只选中一个：靠到页面左边');
  assert.equal((await target()).setting, 'selection', '设置没有跟着变');
  await undo('只选中一个，左对齐');
  await button(page, '对齐到页面').click();
  assert.deepEqual(await target(), { setting: 'page', selection: false, page: true });
  assert.equal(await button(page, '左对齐').getAttribute('title'), '左对齐');
  await button(page, '顶对齐').click();
  await settled('对齐到页面');
  assert.ok(near((await byId(page, blockId)).bbox.y, 0, 0.5), '靠到页面顶上');
  await objectMenu(page, '对齐', '对齐到选区');
  assert.deepEqual(await target(), { setting: 'selection', selection: true, page: false });
  await undo('对齐到页面');

  // 6. 条码：翻转、斜切灰着
  await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
  const at = await pageToScreen(page, ...BARCODE_AT);
  await page.mouse.click(at.x, at.y);
  await settled('放条码');
  await waitFor(
    '新放的条码被选中',
    async () => {
      const now = await selection(page);
      return now.length === 1 && (await byId(page, now[0]))?.component === 'code128';
    },
    5_000,
  );
  const [barcodeId] = await selection(page);
  const barcode = await byId(page, barcodeId);
  const middle = [
    barcode.bbox.x + barcode.bbox.width / 2,
    barcode.bbox.y + barcode.bbox.height / 2,
  ];
  const flip = await contextItem(page, middle, '水平翻转');
  assert.ok(await flip.isDisabled(), '右键菜单里翻转灰着');
  assert.equal(await flip.getAttribute('title'), '条码翻转或斜切后扫不出来');
  // 一下收起“变换”，再一下关掉右键菜单
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('.mg-canvas-menu').waitFor({ state: 'detached', timeout: 3_000 });
  await page.keyboard.press('Control+t');
  await bar(page).waitFor({ timeout: 3_000 });
  assert.ok(await page.locator('.mg-transform-bar button', { hasText: '水平翻转' }).isDisabled());
  assert.ok(await field(page, '斜切').isDisabled(), '斜切框灰着');
  await shot(page, 'barcode');
  // 转 30° 以后宽高只能一起改：再进自由变换，锁开着、点不动，改宽时高跟着变
  await type(page, '角度', '30');
  await field(page, '角度').press('Enter');
  await bar(page).waitFor({ state: 'detached', timeout: 3_000 });
  await settled('转条码');
  const turned = await byId(page, barcodeId);
  await page.keyboard.press('Control+t');
  await bar(page).waitFor({ timeout: 3_000 });
  const ratio = button(page, '保持宽高比');
  assert.ok(await ratio.isDisabled(), '斜着的条码：比例锁点不动');
  assert.match(await ratio.getAttribute('title'), /宽高只能一起改/);
  await type(page, '宽', '120');
  assert.equal(await field(page, '高').inputValue(), '120.00', '高跟着宽变');
  await field(page, '宽').press('Enter');
  await bar(page).waitFor({ state: 'detached', timeout: 3_000 });
  await settled('放大斜着的条码');
  const grown = await byId(page, barcodeId);
  assert.ok(near(grown.bbox.width, turned.bbox.width * 1.2, 0.5), JSON.stringify(grown.bbox));
  assert.ok(near(grown.bbox.height, turned.bbox.height * 1.2, 0.5), JSON.stringify(grown.bbox));
  await undo('放大斜着的条码');
  await undo('转条码');
  await undo('放条码');

  // 7. 选项栏里写 X 和算式的宽
  await click(page, BLOCK);
  await selected(page, 1);
  await type(page, '选区 X', '10');
  await settled('改 X');
  assert.ok(near((await byId(page, blockId)).bbox.x, 10 * MM, 0.5));
  await type(page, '选区 W', '15+5');
  await settled('改宽');
  assert.ok(near((await byId(page, blockId)).bbox.width, 20 * MM, 0.5));
  // 焦点还在输入框里的话，Ctrl+Z 是输入框自己的撤销
  await page.evaluate(() => document.activeElement?.blur());
  await undo('改宽');
  await undo('改 X');
  await same(page, opened, '撤销输入的数');

  // 8. 翻转标题，保存，关掉重开
  await click(page, TITLE);
  await selected(page, 1);
  await (await contextItem(page, TITLE, '水平翻转')).click();
  await settled('保存前翻转');
  const kept = await picture(page);
  await page.keyboard.press('Control+s');
  await said(page, '已保存“transform.pdf”');
  const view = () => page.evaluate(() => window.__magpdf.controller().view);
  const viewBefore = await view();

  // 9. 两页各选一根长条一起拖：一步
  await activate(page, 'transform-two.pdf', 0.5, { x: 141, y: 283 });
  await waitFor('读到第 2 页的对象', async () => (await objects(page, 1)).length > 0, 10_000);
  await click(page, BAR);
  await selected(page, 1);
  await click(page, BAR, true, 1);
  await selected(page, 2);
  const chosen = await selection(page);
  const bars = async () => [
    (await objects(page, 0)).find((o) => chosen.includes(o.id)).bbox,
    (await objects(page, 1)).find((o) => chosen.includes(o.id)).bbox,
  ];
  const before = await bars();
  await drag(page, BAR, shift(BAR, 30, 20));
  await editSettled(page, 1, '两页一起拖');
  const moved = await bars();
  moved.forEach((box, i) => {
    const expected = { ...before[i], x: before[i].x + 30, y: before[i].y + 20 };
    assert.ok(sameBox(box, expected, 1.5), `第 ${i + 1} 页：${JSON.stringify(box)}`);
  });
  assert.match(await lastStep(page), /^(移动|变换) 2 个对象$/);
  await page.keyboard.press('Control+z');
  await editSettled(page, 2, '撤销两页一起拖');
  (await bars()).forEach((box, i) =>
    assert.ok(sameBox(box, before[i], 0.5), `撤销后第 ${i + 1} 页：${JSON.stringify(box)}`),
  );

  // 切回第一份文档：缩放和位置还是离开时的
  await switchTo(page, 'transform.pdf');
  await parkMouse(page);
  assert.deepEqual(await view(), viewBefore, '切标签页不动视图');

  await run.stop();
  run = await start([file]);
  ({ page } = run);
  await activate(page, 'transform.pdf', ZOOM, VIEW);
  await same(page, kept, '重开');
  await shot(page, 'reopened');

  console.log(
    JSON.stringify({
      transformedPt: +(transformed.bbox.x - block.bbox.x).toFixed(2),
      flip: true,
      align: true,
      alignToPage: true,
      barcodeGrayed: true,
      numbers: true,
      acrossPages: true,
      reopened: true,
    }),
  );
} finally {
  await run?.stop();
  rmSync(work, { recursive: true, force: true });
}
