/**
 * 吸附、参考线、网格（《用户手册》“吸附、参考线和网格”、《交互设计》2.2、8）：从界面走一遍。
 *
 * 两份一样的小文件（页面 100×100 mm，一个 40×40 pt 的红色方块，左上角在 (100, 40)），视图定在 100%：
 *   → 把方块拖到左边离页边还差 4 px 的地方松手：左边正好对上页边
 *   → 按着 Ctrl 同样拖：不吸
 *   → 从左边的标尺往右拖出一条竖直参考线，把方块拖到差 4 px 处：左边正好对上参考线
 *   → Ctrl+' 打开网格（5 mm），把方块拖到离网格线几个像素处：左边、上边都对上网格线
 *   → 方块再吸到参考线上，Ctrl+S 保存；参考线拖回标尺上删掉，文档不算改过
 *   → 第二份（没有参考线、不开网格）：属性面板里把方块挪到同样的位置，保存
 *   → 两份存好的文件重开：都没有参考线，画面一样
 * 除第一步外每步之后撤销。每一步查版本号、方块的位置和参考线，存几张截图。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/guides.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const work = mkdtempSync(join(tmpdir(), 'magpdf-guides-'));

const MM = 72 / 25.4;
/** 页面边长（mm），页面是正方形的 */
const SIZE = 100;
const PAGE = SIZE * MM;
/** 红色方块在页面上的位置和边长（页面坐标，pt，左上角为原点） */
const SQUARE = { x: 100, y: 40, side: 40 };
/** 网格的默认间距（pt）：5 mm */
const GRID = 5 * MM;
const ZOOM = 1;
const VIEW = { x: PAGE / 2, y: PAGE / 2 };

const bottom = (PAGE - SQUARE.y - SQUARE.side).toFixed(3);
const CONTENT = `0 0 0 rg 0 0 0 RG 1 0 0 rg ${SQUARE.x} ${bottom} ${SQUARE.side} ${SQUARE.side} re f`;
const names = ['a.pdf', 'b.pdf'];
const files = names.map((name) => join(work, name));
for (const file of files) {
  writeFileSync(file, vectorPdf({ width: SIZE, height: SIZE }, [CONTENT]), 'latin1');
}

const near = (actual, expected, tolerance = 0.01) => Math.abs(actual - expected) <= tolerance;

/** 当前文档第 1 页上唯一的对象（那个方块）的包围盒。 */
function square(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[0].objects[0]?.bbox ?? null;
  });
}

/** 当前文档上的参考线：只在界面的状态里，不存进文件。 */
function guides(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return [...(state.documents[state.activeDocumentId].guides?.values() ?? [])].flat();
  });
}

const dirty = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.dirty;
  });

const gridShown = (page) => page.evaluate(() => window.__magpdf.store.getState().viewAids.showGrid);

const statusText = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);
const said = (page, text) =>
  waitFor(`状态栏说“${text}”`, async () => (await statusText(page)) === text, 5_000);

const containerRect = (page) =>
  page.evaluate(() => {
    const { left, top } = window.__magpdf.controller().container.getBoundingClientRect();
    return { left, top };
  });

/** 左边标尺上和页面第 `y`（pt）一样高的地方（窗口坐标）。 */
async function onRuler(page, y) {
  const at = await pageToScreen(page, 0, y);
  return { x: (await containerRect(page)).left + 8, y: at.y };
}

/** 从 `from` 拖到 `to`（窗口坐标）；`ctrl` 为真时按下鼠标以后一直按着 Ctrl，到松手为止。 */
async function drag(page, from, to, ctrl = false) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  if (ctrl) await page.keyboard.down('Control');
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  if (ctrl) await page.keyboard.up('Control');
}

/** 把方块横着拖到左边离页面上 x = `line`（pt）还差 `px` 个像素的地方（负数是拖过了）。 */
async function dragSquare(page, line, px, ctrl = false) {
  const box = await square(page);
  const from = await pageToScreen(page, box.x + box.width / 2, box.y + box.height / 2);
  const to = { x: from.x + (line - box.x) * from.scale + px, y: from.y };
  await drag(page, from, to, ctrl);
}

/** 鼠标挪开、画面画完以后截整页。 */
async function grab(page) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  const a = await pageToScreen(page, 0, 0);
  const b = await pageToScreen(page, PAGE, PAGE);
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

async function shot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `guides-${name}.png`) });
}

/** 换到文件名是 `name` 的那一份，视图定到 100%、页面居中。 */
async function activate(page, name) {
  await page.evaluate((name) => {
    const state = window.__magpdf.store.getState();
    const doc = Object.values(state.documents).find((d) => d.snapshot.name === name);
    state.activateDocument(doc.snapshot.id);
  }, name);
  await waitFor(`换到 ${name}`, async () => (await documentState(page)).name === name, 5_000);
  await tilesSettled(page, 1);
  await viewPageAt(page, ZOOM, VIEW);
  await waitFor('读到方块', async () => (await square(page)) !== null, 10_000);
}

async function start() {
  const launched = await launchApp(appBin, files);
  const { browser, page } = await connect(launched.port);
  await waitFor(
    '两份文档都打开了',
    () => page.evaluate(() => window.__magpdf?.store.getState().documentOrder.length === 2),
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
  run = await start();
  let { page } = run;
  await activate(page, 'a.pdf');
  const original = await square(page);
  assert.ok(
    near(original.x, SQUARE.x) && near(original.y, SQUARE.y),
    `打开时的方块：${JSON.stringify(original)}`,
  );
  let version = 0;
  const settled = (what) => editSettled(page, ++version, what);
  const undo = async (what) => {
    await page.keyboard.press('Control+z');
    await settled(`撤销${what}`);
  };

  // 1. 拖到离页面左边还差 4 px：对上页边
  await dragSquare(page, 0, 4);
  await settled('拖到页边');
  let box = await square(page);
  assert.ok(near(box.x, 0) && near(box.y, SQUARE.y), `对上页边：${JSON.stringify(box)}`);
  await shot(page, 'edge');
  await undo('拖到页边');

  // 2. 按着 Ctrl 同样拖：差的还是差着（4 px 在 100% 下是 3 pt）
  await dragSquare(page, 0, 4, true);
  await settled('按着 Ctrl 拖');
  box = await square(page);
  assert.ok(box.x > 1.5 && near(box.x, 3, 1), `按着 Ctrl 不吸：x = ${box.x}`);
  await undo('按着 Ctrl 拖');

  // 3. 从左边的标尺拖出一条竖直参考线，方块吸上去
  await drag(page, await onRuler(page, 150), await pageToScreen(page, 150, 150));
  const [guide] = await waitFor(
    '拖出了一条参考线',
    async () => {
      const all = await guides(page);
      return all.length === 1 ? all : null;
    },
    3_000,
  );
  assert.ok(guide.axis === 'x' && near(guide.position, 150, 1), JSON.stringify(guide));
  await dragSquare(page, guide.position, 4);
  await settled('拖到参考线');
  box = await square(page);
  assert.ok(near(box.x, guide.position), `对上参考线 ${guide.position}：x = ${box.x}`);
  await shot(page, 'guide');
  await undo('拖到参考线');

  // 4. 网格：从页面左上角起每 5 mm 一条。左边拖过第 5 条 2 px，上边本来离第 3 条 2.5 pt
  await page.keyboard.press("Control+'");
  await waitFor('网格打开了', () => gridShown(page), 2_000);
  await dragSquare(page, 5 * GRID, -2);
  await settled('拖到网格线');
  box = await square(page);
  assert.ok(near(box.x, 5 * GRID) && near(box.y, 3 * GRID), `对上网格线：${JSON.stringify(box)}`);
  await shot(page, 'grid');
  await undo('拖到网格线');
  await page.keyboard.press("Control+'");
  await waitFor('网格关掉了', async () => !(await gridShown(page)), 2_000);

  // 5. 再吸到参考线上，保存；参考线拖回标尺上删掉：不进撤销，文档不算改过
  await dragSquare(page, guide.position, 4);
  await settled('再拖到参考线');
  const placed = await square(page);
  assert.ok(near(placed.x, guide.position) && near(placed.y, SQUARE.y), JSON.stringify(placed));
  await page.keyboard.press('Control+s');
  await said(page, '已保存“a.pdf”');
  await drag(page, await pageToScreen(page, guide.position, 200), await onRuler(page, 200));
  await waitFor('参考线删掉了', async () => (await guides(page)).length === 0, 3_000);
  assert.equal(await dirty(page), false, '删参考线不算改过');
  assert.equal((await documentState(page)).version, version, '参考线不进撤销');

  // 6. 第二份：不用参考线，在属性面板里把方块挪到同样的位置
  await activate(page, 'b.pdf');
  const center = await pageToScreen(page, SQUARE.x + SQUARE.side / 2, SQUARE.y + SQUARE.side / 2);
  await page.mouse.click(center.x, center.y);
  await waitFor('选中方块', async () => (await documentState(page)).selection.length === 1, 3_000);
  const field = page.locator('input[aria-label="X"]');
  await field.fill((placed.x / MM).toFixed(3));
  await field.press('Enter');
  await editSettled(page, 1, '改 X');
  // 点一下标尺交汇处让输入框交出焦点
  const rect = await containerRect(page);
  await page.mouse.click(rect.left + 6, rect.top + 6);
  await page.keyboard.press('Control+s');
  await said(page, '已保存“b.pdf”');

  // 7. 重开：没有参考线，两份画面一样
  await run.stop();
  run = await start();
  ({ page } = run);
  const pictures = [];
  for (const name of names) {
    await activate(page, name);
    assert.deepEqual(await guides(page), [], `${name} 重开没有参考线`);
    box = await square(page);
    assert.ok(near(box.x, placed.x) && near(box.y, placed.y), `${name}：${JSON.stringify(box)}`);
    pictures.push(await grab(page));
    await shot(page, `reopened-${name.slice(0, 1)}`);
  }
  const share = await differing(page, ...pictures);
  assert.ok(share < 0.001, `两份画面差了 ${(share * 100).toFixed(2)}%`);

  console.log(
    JSON.stringify({
      snappedToPage: true,
      ctrlSkips: true,
      guide: +guide.position.toFixed(2),
      grid: true,
      savedWithoutGuides: true,
    }),
  );
} finally {
  await run?.stop();
  rmSync(work, { recursive: true, force: true });
}
