/**
 * 端到端：套打的字段（方案 10.6，《交互设计》6.7）——有框的文本、放不下时缩小字号、字段名、填写顺序，用真引擎走一遍：
 *   画着四个格子的 A4 单据 → 新建套打模板 → 用文字工具一格接一格地拖框：
 *     甲：长地址，字号自动缩小，字都在框里；乙：短的；丙：很窄，缩到最小字号还放不下，状态栏提示、标红；丁：空着
 *   → 双击打开再按 Ctrl+Enter，什么都没改就没有新的一步
 *   → 拖乙的右边、左边改框：字号不变，拖左边时左上角跟着走，撤销一步回去
 *   → 属性面板里改框高，只多一步；起名字
 *   → 视图 > 显示填写顺序：先点丁、再点乙；再点甲时顺序没变，不多一步
 *   → 存储为模板，从它新建：框、名字、顺序、放不下的标记都在。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/overlay-fields.mjs。结果打印成一行 JSON，截图存到 tests/out/e2e/overlay-fields-*.png。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  connect,
  editSettled,
  engineDoc,
  engineRequest,
  isRunning,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  vectorPdf,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const MM = 72 / 25.4;
const A4 = { width: 210, height: 297 };
/** 单据上的格子（mm，左上角为原点）：甲、乙一行，丙、丁一行。 */
const CELLS = {
  甲: { x: 20, y: 30, width: 80, height: 20 },
  乙: { x: 110, y: 30, width: 80, height: 20 },
  丙: { x: 20, y: 60, width: 30, height: 6 },
  丁: { x: 110, y: 60, width: 60, height: 10 },
};
const ADDRESS =
  'SAMPLE TRADING CO., LTD.\nROOM 1208, BUILDING 3, NO. 88 SAMPLE ROAD, BEILUN DISTRICT, NINGBO, ZHEJIANG, CHINA\n' +
  '宁波市北仑区示例路 88 号 3 号楼 1208 室，电话 0574-00000000';
const TOO_LONG =
  'LED DESK LAMPS, USB CHARGING CABLES, ADAPTERS AND OTHER ACCESSORIES, 20 CARTONS IN TOTAL';

const formPdf = () =>
  vectorPdf(A4, [
    `1 0 0 RG 1 w ${Object.values(CELLS)
      .map((cell) =>
        [cell.x, A4.height - cell.y - cell.height, cell.width, cell.height]
          .map((v) => (v * MM).toFixed(3))
          .join(' '),
      )
      .map((numbers) => `${numbers} re S`)
      .join(' ')}`,
  ]);

/** 活动文档第 1 页上的文本组件（按建的先后）、选区、状态栏。位置换成 mm。 */
const state = (page) =>
  page.evaluate(() => {
    const store = window.__magpdf.store.getState();
    const doc = store.documents[store.activeDocumentId];
    const mm = (v) => (v * 25.4) / 72;
    return {
      name: doc.snapshot.name,
      count: store.documentOrder.length,
      version: doc.snapshot.version,
      objects: doc.snapshot.pages[0].objects.length,
      texts: doc.snapshot.pages[0].objects
        .filter((o) => o.component?.kind === 'text')
        .map((o) => ({
          id: o.id,
          content: o.component.values.content,
          size: o.component.values.size,
          extra: o.component.values.extra,
          box: o.component.box ?? null,
          field: o.component.field ?? null,
          rect: {
            x: mm(o.bbox.x),
            y: mm(o.bbox.y),
            width: mm(o.bbox.width),
            height: mm(o.bbox.height),
          },
        })),
      selection: [...doc.selection],
      status: store.statusMessage?.text ?? null,
      ordering: doc.tabOrder !== undefined,
    };
  });

function assertRect(actual, expected, tolerance, what) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(actual[key] - expected[key]) <= tolerance,
      `${what}：${key} 是 ${actual[key]} mm，应当是 ${expected[key]} mm`,
    );
  }
}

/** 按住左键从一点拖到另一点（页面坐标，mm）。 */
async function drag(page, from, to) {
  const a = await pageToScreen(page, from.x * MM, from.y * MM);
  const b = await pageToScreen(page, to.x * MM, to.y * MM);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
}

const EDITOR = 'textarea.mg-canvas-text-box';

/** 文字工具拖出一个格子，等编辑框开好。 */
async function dragCell(page, cell) {
  await drag(page, cell, { x: cell.x + cell.width, y: cell.y + cell.height });
  const editor = page.locator(EDITOR);
  await waitFor(
    '编辑框开了，是空的',
    async () => (await editor.count()) === 1 && (await editor.inputValue()) === '',
    5_000,
  );
  return editor;
}

/** 页面上一块（mm）里深色像素的外框（mm，页面坐标）；没有深色的是 null。 */
async function darkBounds(page, area) {
  const doc = await engineDoc(page);
  const dpi = 200;
  const region = await engineRequest(page, 'render.region', {
    docId: doc.docId,
    pageId: doc.pageIds[0],
    rect: [
      area.x * MM,
      (A4.height - area.y - area.height) * MM,
      (area.x + area.width) * MM,
      (A4.height - area.y) * MM,
    ],
    dpi,
  });
  const box = await page.evaluate(async (png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data, width } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let found = null;
    for (let i = 0; i < data.length; i += 4) {
      // 按最亮的通道看：格子的红线不算深色
      if (Math.max(data[i], data[i + 1], data[i + 2]) > 100) continue;
      const x = (i / 4) % width;
      const y = Math.floor(i / 4 / width);
      found = found
        ? {
            left: Math.min(found.left, x),
            top: Math.min(found.top, y),
            right: Math.max(found.right, x + 1),
            bottom: Math.max(found.bottom, y + 1),
          }
        : { left: x, top: y, right: x + 1, bottom: y + 1 };
    }
    return found;
  }, region.png);
  if (!box) return null;
  const mm = (pixels) => (pixels * 25.4) / dpi;
  return {
    left: area.x + mm(box.left),
    top: area.y + mm(box.top),
    right: area.x + mm(box.right),
    bottom: area.y + mm(box.bottom),
  };
}

const around = (cell, margin) => ({
  x: cell.x - margin,
  y: cell.y - margin,
  width: cell.width + 2 * margin,
  height: cell.height + 2 * margin,
});

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const base = join(scratch, '四个格子.pdf');
writeFileSync(base, formPdf(), 'latin1');
const summary = {};

const { app, port } = await launchApp(appBin, [], {
  scratch,
  env: { MAGPDF_OVERLAY_BASE: base },
});
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);

  // 1. 新建套打模板（不裁、不校正）
  await clickMenu(page, '文件', '新建套打模板…');
  const dialog = page.locator('dialog.mg-overlay-dialog');
  await dialog.waitFor({ timeout: 15_000 });
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 30_000 });
  await waitFor(
    '底图的对象列表回来',
    () =>
      page.evaluate(() => {
        const store = window.__magpdf.store.getState();
        const doc = store.documents[store.activeDocumentId];
        return doc?.snapshot.pages[0].objects.some((o) => o.backdrop) ?? false;
      }),
    20_000,
  );
  await parkMouse(page);
  await tilesSettled(page, 1);
  let version = (await state(page)).version;

  // 2. 文字工具拖框。甲：地址比格子长，字号缩小到放得下
  await page.keyboard.press('t');
  let editor = await dragCell(page, CELLS.甲);
  await editor.fill(ADDRESS);
  await page.screenshot({ path: join(shots, 'overlay-fields-editing.png') });
  await editor.press('Control+Enter');
  await editSettled(page, (version += 1), '写甲');
  let now = await state(page);
  const [first] = now.texts;
  assertRect(first.rect, CELLS.甲, 0.6, '甲的外框就是拖出来的框');
  assert.equal(first.content, ADDRESS);
  assert.equal(first.extra.overflow, 'shrink', '套打页上拖出来的框带“缩小字号”');
  assert.equal(first.size, 12, '参数里的字号不变');
  assert.ok(
    first.box.size < 12 && first.box.size >= 6 && !first.box.overflow,
    `甲缩小到放得下：${JSON.stringify(first.box)}`,
  );
  const ink = await darkBounds(page, around(CELLS.甲, 6));
  summary.shrunk = { size: first.box.size, ink };
  assert.ok(ink, '甲里有字');
  assert.ok(
    ink.left >= first.rect.x - 0.2 &&
      ink.top >= first.rect.y - 0.2 &&
      ink.right <= first.rect.x + first.rect.width + 0.2 &&
      ink.bottom <= first.rect.y + first.rect.height + 0.2,
    `甲的字都在框里：${JSON.stringify(ink)}，框 ${JSON.stringify(first.rect)}`,
  );

  // 3. 一格接一格：乙写着的时候直接去拖丙，乙先交掉，丙的框照样开出来
  editor = await dragCell(page, CELLS.乙);
  await editor.fill('LOS ANGELES');
  editor = await dragCell(page, CELLS.丙);
  await waitFor(
    '乙交掉了',
    async () => (await state(page)).texts.some((text) => text.content === 'LOS ANGELES'),
    10_000,
  );
  version += 1;
  await editor.fill(TOO_LONG);
  await editor.press('Control+Enter');
  await editSettled(page, (version += 1), '写丙');
  now = await state(page);
  assert.equal(now.texts.length, 3);
  assertRect(now.texts[1].rect, CELLS.乙, 0.6, '乙的外框');
  assert.deepEqual(
    { size: now.texts[1].box.size, overflow: now.texts[1].box.overflow },
    { size: 12, overflow: false },
    '乙放得下，不缩小',
  );
  assert.deepEqual(
    { size: now.texts[2].box.size, overflow: now.texts[2].box.overflow },
    { size: 6, overflow: true },
    '丙缩到最小还放不下',
  );
  assert.equal(
    now.status,
    '“LED DESK LAM…”已缩到最小字号 6 pt，仍超出格子。请精简内容或调大格子。',
  );

  // 4. 丁：什么都不写，照样是一个空格子
  editor = await dragCell(page, CELLS.丁);
  await editor.press('Control+Enter');
  await editSettled(page, (version += 1), '拖出空的丁');
  now = await state(page);
  assert.equal(now.texts[3].content, '');
  assertRect(now.texts[3].rect, CELLS.丁, 0.6, '空格子也有外框');
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, 'overlay-fields-cells.png') });

  // 5. 双击打开、什么都没改就交掉：没有新的一步
  await page.keyboard.press('v');
  const inside = async (cell) =>
    pageToScreen(page, (cell.x + 12) * MM, (cell.y + cell.height / 2) * MM);
  let spot = await pageToScreen(page, (CELLS.乙.x + 10) * MM, (CELLS.乙.y + 3) * MM);
  await page.mouse.dblclick(spot.x, spot.y);
  await page.locator(EDITOR).waitFor({ timeout: 5_000 });
  assert.equal(await page.locator(EDITOR).inputValue(), 'LOS ANGELES');
  await page.locator(EDITOR).press('Control+Enter');
  await page.locator(EDITOR).waitFor({ state: 'detached', timeout: 5_000 });
  await sleep(300);
  assert.equal((await engineDoc(page)).version, version, '没改就没有新的一步');

  // 6. 拖乙的右边、左边：改的是框，字号不变；拖左边时左上角跟着走。撤销一步回去
  await page.mouse.click(spot.x, spot.y);
  const target = now.texts[1];
  assert.deepEqual((await state(page)).selection, [target.id]);
  const middle = CELLS.乙.y + CELLS.乙.height / 2;
  await drag(page, { x: 190, y: middle }, { x: 170, y: middle });
  await editSettled(page, (version += 1), '拖右边');
  let second = (await state(page)).texts[1];
  assertRect(second.rect, { ...CELLS.乙, width: 60 }, 0.8, '拖右边');
  assert.equal(second.size, 12, '字号没变');
  assert.equal(second.box.size, 12);
  await drag(page, { x: 110, y: middle }, { x: 120, y: middle });
  await editSettled(page, (version += 1), '拖左边');
  second = (await state(page)).texts[1];
  assertRect(second.rect, { ...CELLS.乙, x: 120, width: 50 }, 0.8, '拖左边');
  await page.keyboard.press('Control+z');
  await waitFor(
    '撤销拖左边',
    async () => Math.abs((await state(page)).texts[1].rect.x - 110) < 0.8,
    10_000,
  );
  assertRect((await state(page)).texts[1].rect, { ...CELLS.乙, width: 60 }, 0.8, '一步撤回去');
  version = (await engineDoc(page)).version;

  // 7. 属性面板：改框高，回车之后再离开输入框，只多一步；起名字也只多一步
  await page.locator('.dv-tab', { hasText: '属性' }).click();
  const height = page.locator('#mg-comp-extra-box-height');
  await height.fill('15');
  await height.press('Enter');
  await editSettled(page, (version += 1), '改框高');
  await height.blur();
  const name = page.locator('#mg-field-name');
  await name.fill('目的站');
  await name.press('Enter');
  await editSettled(page, (version += 1), '起名字');
  await name.blur();
  await sleep(300);
  assert.equal((await engineDoc(page)).version, version, '回车之后离开输入框，没有多出一步');
  second = (await state(page)).texts[1];
  assertRect(second.rect, { ...CELLS.乙, width: 60, height: 15 }, 0.8, '改了框高');
  assert.deepEqual(second.field, { name: '目的站' });
  await page.screenshot({ path: join(shots, 'overlay-fields-named.png') });

  // 8. 填写顺序：先点丁，再点乙；没点的甲、丙接在后面。接着点甲，它本来就排第 3，没有新的一步
  await clickMenu(page, '视图', '显示填写顺序');
  now = await state(page);
  assert.equal(now.ordering, true);
  assert.equal(now.status, '点第 1 个要填的格子……');
  spot = await inside(CELLS.丁);
  await page.mouse.click(spot.x, spot.y);
  await editSettled(page, (version += 1), '点丁');
  spot = await inside(CELLS.乙);
  await page.mouse.click(spot.x, spot.y);
  await editSettled(page, (version += 1), '点乙');
  spot = await inside(CELLS.甲);
  await page.mouse.click(spot.x, spot.y);
  await waitFor(
    '点甲之后问第 4 个',
    async () => (await state(page)).status === '点第 4 个要填的格子……',
    5_000,
  );
  await sleep(300);
  assert.equal((await engineDoc(page)).version, version, '顺序没变就没有新的一步');
  now = await state(page);
  const tabs = (texts) => texts.map((text) => text.field?.tab ?? null);
  assert.deepEqual(tabs(now.texts), [3, 2, 4, 1], '丁 1、乙 2、甲 3、丙 4');
  assert.deepEqual(now.selection, [], '点格子只编号，不选中');
  await page.screenshot({ path: join(shots, 'overlay-fields-order.png') });
  await page.keyboard.press('Escape');
  assert.equal((await state(page)).ordering, false, 'Esc 结束');

  // 9. 存储为模板，从它新建：框、名字、顺序都在
  await clickMenu(page, '文件', '存储为模板…');
  const store = page.locator('dialog', { has: page.locator('.mg-template-fields') });
  await store.waitFor({ timeout: 10_000 });
  await store.locator('.mg-template-fields input').first().fill('四格套打');
  await store.locator('button[type="submit"]').click();
  await store.waitFor({ state: 'detached', timeout: 20_000 });
  await page.keyboard.press('Control+n');
  const fresh = page.locator('dialog.mg-new-dialog');
  await fresh.waitFor({ timeout: 10_000 });
  await fresh.locator('label.mg-new-group', { hasText: '我的模板' }).click();
  await fresh.locator('.mg-template-card', { hasText: '四格套打' }).click();
  await fresh.getByRole('button', { name: '新建', exact: true }).click();
  await fresh.waitFor({ state: 'detached', timeout: 20_000 });
  const copy = await waitFor(
    '从模板新建的文档打开',
    async () => {
      const doc = await state(page);
      return doc.count === 2 && doc.texts.length === 4 ? doc : null;
    },
    20_000,
  );
  const saved = (texts) =>
    texts.map(({ content, size, extra, box, field }) => ({ content, size, extra, box, field }));
  assert.deepEqual(saved(copy.texts), saved(now.texts), '模板里的框、名字、顺序和存之前一样');
  copy.texts.forEach((text, i) => assertRect(text.rect, now.texts[i].rect, 0.05, `第 ${i + 1} 格`));
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, 'overlay-fields-copy.png') });
  summary.boxes = copy.texts.map((text) => text.box);
  summary.fields = copy.texts.map((text) => text.field);
  assert.deepEqual(problems, [], '页面里没有抛异常');

  console.log(JSON.stringify(summary));
  console.log('套打字段：通过');
} catch (error) {
  // 失败时留一张当时的样子
  await browser
    ?.contexts()[0]
    ?.pages()[0]
    ?.screenshot({ path: join(shots, 'overlay-fields-failure.png') })
    .catch(() => undefined);
  throw error;
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await sleep(500);
  await cleanUp(scratch);
}
