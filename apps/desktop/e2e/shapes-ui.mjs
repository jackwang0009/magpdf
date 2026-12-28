/**
 * 形状工具和路径外观（《交互设计》2.5、5.3）：从界面走一遍。
 *
 * 用提单样本（页面 300×440 pt）：
 *   U 换到形状工具 → 点一下（太小，不算）、拖到一半按 Esc（放弃）
 *   → 选项栏里填充红、描边蓝、粗细 4 → 拖一个矩形（拖动中就是红底蓝边的预览）
 *   → Shift+U 换到直线，按住 Shift 拖一条差不多水平的线（画出来是正水平的）
 *   → V 回选择：点在水平线旁边 2 像素选中它、往下拖 40 pt（细线要好抓）
 *   → 选中矩形，属性面板里改线宽、线型、不透明度、去掉填充
 *   → 组件面板的“线条”卡片拖到页面上：30 mm 的水平线
 *   → 撤销八步，页面回到原样。
 * 每一步查版本号、对象的包围盒和引擎读出来的样子（obj.get 的 style），画面上查颜色，存截图。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/shapes-ui.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_PDF       打开的 PDF，默认 tests/corpus/synthetic/freight-bl-composite.pdf
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  colorShares,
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
  snapOff,
  tilesSettled,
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
const MM = 72 / 25.4;
const RED = '#d01010';
const BLUE = '#1030d0';

const near = (actual, expected, tolerance = 1.5) => Math.abs(actual - expected) <= tolerance;

/** 外框正好是从 `from` 到 `to` 画的那一块（不含线宽，只差拖动时像素取整的误差）。 */
function frames(bbox, [x0, y0], [x1, y1]) {
  const sides = [x0 - bbox.x, y0 - bbox.y, bbox.x + bbox.width - x1, bbox.y + bbox.height - y1];
  return sides.every((extra) => near(extra, 0));
}

/** 选中的那一个对象。 */
function selectedObject(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    if (doc.selection.length !== 1) return null;
    const object = doc.snapshot.pages[0].objects.find((o) => o.id === doc.selection[0]);
    return object ? { id: object.id, type: object.type, bbox: object.bbox } : null;
  });
}

/** 等到选中了一个和 `previous` 不一样的对象（画好、拖进来的新对象）。 */
function newObject(page, what, previous = null) {
  return waitFor(
    what,
    async () => {
      const found = await selectedObject(page);
      return found && found.id !== previous ? found : null;
    },
    5_000,
  );
}

const storeValue = (page, read) =>
  page.evaluate((path) => {
    let value = window.__magpdf.store.getState();
    for (const key of path.split('.')) value = value[key];
    return value;
  }, read);

/** 页面上一块（页面坐标，pt）里各种颜色占多少。 */
async function colors(page, [x0, y0, x1, y1]) {
  const a = await pageToScreen(page, x0, y0);
  const b = await pageToScreen(page, x1, y1);
  const png = await page.screenshot({
    clip: { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y },
  });
  return colorShares(page, png.toString('base64'));
}

/** 页面上的东西都画完、鼠标挪开以后截一张整个窗口的图。 */
async function shot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `shapes-${name}.png`) });
}

/** 按住左键从页面上一点拖到另一点（pt）；`during` 在松开之前做。 */
async function drag(page, from, to, during) {
  const a = await pageToScreen(page, ...from);
  const b = await pageToScreen(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await during?.();
  await page.mouse.up();
}

/** 引擎读出来的样子。对象 id 是 `p页-引擎里的编号`。 */
async function styleOf(page, id) {
  const doc = await engineDoc(page);
  const [detail] = await engineRequest(page, 'obj.get', {
    docId: doc.docId,
    ids: [Number(id.split('-')[1])],
    detail: 'style',
  });
  return detail.style;
}

const { app, port, scratch } = await launchApp(appBin, [pdf]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await snapOff(page);
  await tilesSettled(page, 1);
  await parkMouse(page);
  assert.equal((await documentState(page)).version, 0);
  const before = await waitFor(
    '读到第 1 页的对象',
    async () => (await documentState(page)).objects,
    10_000,
  );
  const version = async () => (await documentState(page)).version;
  // 矩形里面、直线经过的两块：样本原来的颜色，改完、撤销完拿它比
  const inside = [60, 80, 140, 120];
  const onLine = [60, 199, 140, 201];
  const plain = { inside: await colors(page, inside), onLine: await colors(page, onLine) };

  // 1. 形状工具：太小的不算，拖到一半按 Esc 放弃
  await page.keyboard.press('u');
  await waitFor(
    '换到形状工具',
    async () => (await storeValue(page, 'activeTool')) === 'shape',
    2_000,
  );
  const options = page.locator('.mg-options');
  await options.locator('select[aria-label="形状"]').selectOption('rect');
  const tiny = await pageToScreen(page, 200, 400);
  await page.mouse.click(tiny.x, tiny.y);
  await drag(page, [200, 360], [260, 400], () => page.keyboard.press('Escape'));
  await sleep(300);
  assert.equal(await version(), 0, '没画出东西');

  // 2. 红底蓝边、4 pt 的矩形，拖动中就看得见
  const type = async (label, text) => {
    const input = options.locator(`input[aria-label="${label}"]`);
    await input.fill(text);
    await input.press('Enter');
  };
  await type('填充', RED);
  await type('描边', BLUE);
  await type('粗细', '4');
  await options.locator('select[aria-label="线型"]').selectOption('solid');
  let preview;
  await drag(page, [40, 60], [160, 140], async () => {
    await sleep(200);
    preview = await colors(page, inside);
    await page.screenshot({ path: join(shots, 'shapes-drawing.png') });
  });
  assert.ok(preview.red > 0.9, `预览是红的：${JSON.stringify(preview)}`);
  await editSettled(page, 1, '画矩形');
  const rect = await newObject(page, '画好的矩形被选中');
  assert.equal(rect.type, 'path');
  assert.ok(frames(rect.bbox, [40, 60], [160, 140]), `矩形的位置：${JSON.stringify(rect.bbox)}`);
  assert.equal(await storeValue(page, 'activeTool'), 'shape', '画完工具不换');
  const drawn = await styleOf(page, rect.id);
  assert.ok(drawn.fill && drawn.stroke, JSON.stringify(drawn));
  assert.ok(near(drawn.lineWidth, 4, 0.02) && drawn.dash === 'solid', JSON.stringify(drawn));
  assert.ok(near(drawn.opacity, 1, 0.01), JSON.stringify(drawn));
  await shot(page, 'rect');
  assert.ok((await colors(page, inside)).red > 0.9, '里面是红的');
  assert.ok((await colors(page, [70, 59, 130, 61])).blue > 0.8, '上边是蓝的');

  // 3. Shift+U 换到直线，按住 Shift 画水平线
  for (const kind of ['roundRect', 'ellipse', 'line']) {
    await page.keyboard.press('Shift+U');
    await waitFor(
      `换到 ${kind}`,
      async () => (await storeValue(page, 'shapeSettings.shape')) === kind,
      2_000,
    );
  }
  assert.equal(await options.locator('input[aria-label="填充"]').count(), 0, '直线没有填充');
  await page.keyboard.down('Shift');
  await drag(page, [40, 200], [160, 204]);
  await page.keyboard.up('Shift');
  await editSettled(page, 2, '画直线');
  const line = await newObject(page, '画好的线被选中', rect.id);
  assert.ok(frames(line.bbox, [40, 200], [160, 200]), `线是水平的：${JSON.stringify(line.bbox)}`);
  const lineStyle = await styleOf(page, line.id);
  assert.ok(!lineStyle.fill && lineStyle.stroke, JSON.stringify(lineStyle));
  await shot(page, 'line');
  assert.ok((await colors(page, onLine)).blue > 0.6, '线是蓝的');

  // 4. 回选择工具：先取消选中，点在线的上边 2 像素能选中它，往下拖
  await page.keyboard.press('v');
  await page.keyboard.press('Escape');
  await waitFor('取消选中', async () => (await selectedObject(page)) === null, 2_000);
  const grab = await pageToScreen(page, 70, line.bbox.y);
  await page.mouse.click(grab.x, grab.y - 2);
  const picked = await newObject(page, '点在线旁边选中了线');
  assert.equal(picked.id, line.id);
  await page.mouse.move(grab.x, grab.y - 2);
  await page.mouse.down();
  // 按住 Ctrl 不吸附，挪的距离才准
  await page.keyboard.down('Control');
  await page.mouse.move(grab.x, grab.y - 2 + 40 * grab.scale, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Control');
  await editSettled(page, 3, '拖动直线');
  const moved = await waitFor(
    '线挪到下面',
    async () => {
      const found = await selectedObject(page);
      return found && found.bbox.y > line.bbox.y + 20 ? found : null;
    },
    5_000,
  );
  assert.ok(near(moved.bbox.y - line.bbox.y, 40), `挪了 ${moved.bbox.y - line.bbox.y} pt`);
  assert.ok(near((await styleOf(page, line.id)).lineWidth, 4, 0.02), '线宽没变');

  // 5. 属性面板改矩形的外观
  const middle = await pageToScreen(page, 100, 100);
  await page.mouse.click(middle.x, middle.y);
  await waitFor('选中矩形', async () => (await selectedObject(page))?.id === rect.id, 2_000);
  const panel = page.locator('.mg-properties-panel');
  const set = async (label, text) => {
    const input = panel.locator(`input[aria-label="${label}"]`);
    await input.fill(text);
    await input.press('Enter');
  };
  await set('线宽', '8');
  await editSettled(page, 4, '改线宽');
  assert.ok(near((await styleOf(page, rect.id)).lineWidth, 8, 0.02));
  await panel.locator('select[aria-label="线型"]').selectOption('dashed');
  await editSettled(page, 5, '改线型');
  const dashed = await styleOf(page, rect.id);
  assert.ok(dashed.dash === 'dashed' && dashed.fill, JSON.stringify(dashed));
  await shot(page, 'dashed');
  const edge = await colors(page, [50, 58, 150, 62]);
  assert.ok(edge.blue > 0.4 && edge.blue < 0.9, `虚线有实有空：${JSON.stringify(edge)}`);
  await set('不透明度', '50');
  await editSettled(page, 6, '改不透明度');
  assert.ok(near((await styleOf(page, rect.id)).opacity, 0.5, 0.01));
  await panel.locator('button[aria-label="无填充"]').click();
  await editSettled(page, 7, '去掉填充');
  const hollow = await styleOf(page, rect.id);
  assert.ok(!hollow.fill && hollow.stroke && hollow.dash === 'dashed', JSON.stringify(hollow));
  await shot(page, 'panel');
  assert.ok((await colors(page, inside)).red < plain.inside.red + 0.05, '里面不红了');

  // 8 pt 的粗线：拖右边中间的控制点加宽 60 pt，左边不动、右边正好到指针那里，线还是 8 pt
  const frame = (await selectedObject(page)).bbox;
  const right = frame.x + frame.width;
  const handle = await pageToScreen(page, right, frame.y + frame.height / 2);
  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  await page.mouse.move(handle.x + 60 * handle.scale, handle.y, { steps: 8 });
  await page.mouse.up();
  await editSettled(page, 8, '拖控制点加宽');
  const wide = await waitFor(
    '矩形变宽了',
    async () => {
      const found = await selectedObject(page);
      return found && found.bbox.width > frame.width + 30 ? found.bbox : null;
    },
    5_000,
  );
  assert.ok(
    near(wide.x, frame.x, 0.1) && near(wide.width - frame.width, 60, 1),
    `左边不动、宽加 60：${JSON.stringify({ frame, wide })}`,
  );
  assert.ok(near((await styleOf(page, rect.id)).lineWidth, 8, 0.02), '线宽没被拉变');
  await shot(page, 'wide');

  // 6. 组件面板的“线条”拖到页面上：30 mm 的线，中心在松手处，样子照形状工具现在的设置
  const overlay = page.locator('.mg-canvas-overlay');
  const box = await overlay.boundingBox();
  const dropAt = await pageToScreen(page, 70, 300);
  await page
    .locator('.mg-comp-item', { has: page.locator('.mg-comp-name', { hasText: /^线条$/ }) })
    // 前面画过线条，“最近使用”里也有一个
    .first()
    .dragTo(overlay, { targetPosition: { x: dropAt.x - box.x, y: dropAt.y - box.y } });
  await editSettled(page, 9, '拖进线条');
  const card = await newObject(page, '拖进来的线被选中', rect.id);
  assert.ok(
    frames(card.bbox, [70 - 15 * MM, 300], [70 + 15 * MM, 300]),
    `线条的位置：${JSON.stringify(card.bbox)}`,
  );
  assert.ok(near((await styleOf(page, card.id)).lineWidth, 4, 0.02));
  await shot(page, 'card');

  // 7. 撤销九步，回到打开时的样子（点标尺交汇处让面板交出焦点）
  const corner = await page.evaluate(() => {
    const found = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: found.left + 6, y: found.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  for (let undo = 1; undo <= 9; undo++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, 9 + undo, `第 ${undo} 次撤销`);
  }
  await waitFor(
    '对象数回到打开时',
    async () => (await documentState(page)).objects === before,
    5_000,
  );
  await shot(page, 'undone');
  assert.ok((await colors(page, onLine)).blue < plain.onLine.blue + 0.05, '线没了');

  console.log(
    JSON.stringify({
      rect: [+rect.bbox.width.toFixed(1), +rect.bbox.height.toFixed(1)],
      line: [+line.bbox.width.toFixed(1), +line.bbox.height.toFixed(1)],
      moved: +(moved.bbox.y - line.bbox.y).toFixed(1),
      card: +card.bbox.width.toFixed(1),
      undone: true,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
}
