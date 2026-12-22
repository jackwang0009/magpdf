/**
 * 颜色面板和吸管（《交互设计》2.6）：从界面走一遍，颜色用引擎读出来的原色（color.objects）查。
 *
 * 用三份合成样本（页面 300×200 pt）：
 *   color-separation.pdf：选中 60% 的专色方块，吸管点 100% 的那个 → 面板里把浓度改成 40
 *     → 撤销两步，回到 60%。
 *   color-devicecmyk.pdf：选中品红方块，点“文档里的颜色”里的青色 → 面板里把 K 改成 30
 *     → 撤销两步，回到品红。
 *   color-devicergb.pdf：形状工具、什么也没选，面板里按 CMYK 写成 M 100 Y 100 → 画一个矩形
 *     → 撤销一步。
 * 每一步查版本号和引擎读出来的颜色，画面上比颜色，存截图。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/colors-panel.mjs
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
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const corpus = (name) => join(repo, 'tests/corpus/synthetic', `${name}.pdf`);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const near = (actual, expected, tolerance = 0.01) => Math.abs(actual - expected) <= tolerance;

const storeValue = (page, read) =>
  page.evaluate((path) => {
    let value = window.__magpdf.store.getState();
    for (const key of path.split('.')) value = value?.[key];
    return value;
  }, read);

/** 换到文件名里带 `part` 的那一份文档。 */
async function activate(page, part) {
  await page.evaluate((part) => {
    const state = window.__magpdf.store.getState();
    const doc = Object.values(state.documents).find((d) => d.snapshot.name.includes(part));
    state.activateDocument(doc.snapshot.id);
  }, part);
  await waitFor(`换到 ${part}`, async () => (await documentState(page)).name.includes(part), 5_000);
  await tilesSettled(page, 1);
  await parkMouse(page);
}

/** 第 1 页上盖住这一点（页面坐标，pt）的路径，最上面的那个。 */
function pathAt(page, x, y) {
  return page.evaluate(
    ([x, y]) => {
      const state = window.__magpdf.store.getState();
      const doc = state.documents[state.activeDocumentId];
      const found = doc.snapshot.pages[0].objects.filter(
        ({ type, bbox }) =>
          type === 'path' &&
          x >= bbox.x &&
          x <= bbox.x + bbox.width &&
          y >= bbox.y &&
          y <= bbox.y + bbox.height,
      );
      return found.at(-1)?.id ?? null;
    },
    [x, y],
  );
}

/** 引擎读出来的原色。对象 id 是 `p页-引擎里的编号`。 */
async function colorsOf(page, id) {
  const doc = await engineDoc(page);
  const [found] = await engineRequest(page, 'color.objects', {
    docId: doc.docId,
    ids: [Number(id.split('-')[1])],
  });
  return found;
}

/** 颜色是这个色彩空间、这几个分量。 */
function assertColor(swatch, space, components, what) {
  assert.ok(swatch, `${what}：没有颜色`);
  assert.equal(swatch.color.space, space, `${what}：${JSON.stringify(swatch)}`);
  assert.ok(
    swatch.color.components.length === components.length &&
      swatch.color.components.every((value, i) => near(value, components[i])),
    `${what}：${JSON.stringify(swatch)}`,
  );
}

/** 页面上一点附近（8×8 CSS 像素）的平均颜色（0–255）。 */
async function averageAt(page, x, y) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  const at = await pageToScreen(page, x, y);
  const png = await page.screenshot({ clip: { x: at.x - 4, y: at.y - 4, width: 8, height: 8 } });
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

const sameRgb = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 3);

async function clickAt(page, x, y) {
  const at = await pageToScreen(page, x, y);
  await page.mouse.click(at.x, at.y);
}

/** 点一下标尺交汇处，让面板里的控件交出焦点，再按 Ctrl+Z。 */
async function undo(page, version, what) {
  const corner = await page.evaluate(() => {
    const found = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: found.left + 6, y: found.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  await page.keyboard.press('Control+z');
  await editSettled(page, version, what);
}

/** 页面坐标（pt，y 向下）里样本上几个方块的中心。 */
const SPOT_FULL = [50, 55];
const SPOT_60 = [120, 55];
const CYAN_SQUARE = [45, 55];
const MAGENTA_SQUARE = [105, 55];

const { app, port, scratch } = await launchApp(appBin, [
  corpus('color-separation'),
  corpus('color-devicecmyk'),
  corpus('color-devicergb'),
]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  const panel = page.locator('.mg-colors-panel');
  const fillChip = () => panel.locator('.mg-colors-chip-fill').getAttribute('aria-label');
  const setBox = async (label, text) => {
    const input = panel.locator(`input[aria-label="${label}"]:not([type="range"])`);
    await input.fill(text);
    await input.press('Enter');
  };

  // 1. 专色：点工具栏的填充色块打开颜色面板；选中 60% 的方块，吸管吸 100% 的
  await activate(page, 'color-separation');
  await page.locator('.mg-swatch-fill').click();
  await panel.waitFor({ timeout: 5_000 });
  await clickAt(page, ...SPOT_60);
  const tinted = await waitFor('选中 60% 的方块', () => pathAt(page, ...SPOT_60), 5_000);
  await waitFor('选中了', async () => (await documentState(page)).selection.length === 1, 2_000);
  await waitFor(
    '面板写着专色和浓度',
    async () => (await fillChip())?.includes('SampleOrange（60%）'),
    5_000,
  );
  assertColor((await colorsOf(page, tinted)).fill, 'named', [0.6], '原来是 60%');
  const full = await averageAt(page, ...SPOT_FULL);
  const light = await averageAt(page, ...SPOT_60);

  await page.keyboard.press('i');
  await waitFor(
    '换到吸管',
    async () => (await storeValue(page, 'activeTool')) === 'eyedropper',
    2_000,
  );
  await clickAt(page, ...SPOT_FULL);
  await editSettled(page, 1, '吸管吸专色');
  const picked = (await colorsOf(page, tinted)).fill;
  assertColor(picked, 'named', [1], '吸到 100% 专色');
  assert.deepEqual(picked.named?.colorants, ['SampleOrange']);
  assert.ok(
    (await storeValue(page, 'statusMessage.text')).includes('SampleOrange'),
    '状态栏写吸到了什么',
  );
  assert.ok(sameRgb(await averageAt(page, ...SPOT_60), full), '两个方块一个颜色');
  await page.screenshot({ path: join(shots, 'colors-panel-picked.png') });

  // 2. 面板里把浓度改成 40%
  await waitFor(
    '面板读回新颜色',
    async () => (await fillChip())?.includes('SampleOrange（100%）'),
    5_000,
  );
  await setBox('SampleOrange', '40');
  await editSettled(page, 2, '改浓度');
  assertColor((await colorsOf(page, tinted)).fill, 'named', [0.4], '浓度改成 40%');
  const faint = await averageAt(page, ...SPOT_60);
  assert.ok(faint[1] > full[1], `浓度低了颜色浅：${faint} 对 ${full}`);
  await page.screenshot({ path: join(shots, 'colors-panel-tint.png') });

  await undo(page, 3, '撤销改浓度');
  await undo(page, 4, '撤销吸色');
  assertColor((await colorsOf(page, tinted)).fill, 'named', [0.6], '撤销回到 60%');
  assert.ok(sameRgb(await averageAt(page, ...SPOT_60), light), '画面回到原样');

  // 3. CMYK：点文档里的颜色，再改 K
  await page.keyboard.press('v');
  await activate(page, 'color-devicecmyk');
  await clickAt(page, ...MAGENTA_SQUARE);
  const square = await waitFor('选中品红方块', () => pathAt(page, ...MAGENTA_SQUARE), 5_000);
  await waitFor('选中了', async () => (await documentState(page)).selection.length === 1, 2_000);
  assertColor((await colorsOf(page, square)).fill, 'cmyk', [0, 1, 0, 0], '原来是品红');
  const magenta = await averageAt(page, ...MAGENTA_SQUARE);
  await panel.locator('button[aria-label^="CMYK 100/0/0/0，"]').click();
  await editSettled(page, 1, '点文档颜色');
  assertColor((await colorsOf(page, square)).fill, 'cmyk', [1, 0, 0, 0], '换成青色');
  const cyan = await averageAt(page, ...CYAN_SQUARE);
  assert.ok(sameRgb(await averageAt(page, ...MAGENTA_SQUARE), cyan), '和青色方块一个颜色');
  await waitFor('面板读回青色', async () => (await fillChip())?.includes('CMYK 100/0/0/0'), 5_000);
  await setBox('K', '30');
  await editSettled(page, 2, '改 K');
  assertColor((await colorsOf(page, square)).fill, 'cmyk', [1, 0, 0, 0.3], 'K 改成 30');
  await page.screenshot({ path: join(shots, 'colors-panel-cmyk.png') });

  await undo(page, 3, '撤销改 K');
  await undo(page, 4, '撤销点文档颜色');
  assertColor((await colorsOf(page, square)).fill, 'cmyk', [0, 1, 0, 0], '撤销回到品红');
  assert.ok(sameRgb(await averageAt(page, ...MAGENTA_SQUARE), magenta), '画面回到原样');

  // 4. 形状工具：没有选中时按 CMYK 设填充色，画一个矩形
  await activate(page, 'color-devicergb');
  await page.keyboard.press('u');
  await waitFor(
    '换到形状工具',
    async () => (await storeValue(page, 'activeTool')) === 'shape',
    2_000,
  );
  const before = (await documentState(page)).objects;
  await panel.locator('.mg-colors-chip-fill').click();
  await panel.locator('select').selectOption('cmyk');
  await setBox('M', '100');
  await setBox('Y', '100');
  assert.deepEqual(
    await storeValue(page, 'shapeSettings.fillOriginal.color.components'),
    [0, 1, 1, 0],
    '形状工具记着 CMYK',
  );
  const from = await pageToScreen(page, 250, 20);
  const to = await pageToScreen(page, 290, 80);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
  await editSettled(page, 1, '画矩形');
  const drawn = await waitFor('选中画好的矩形', () => pathAt(page, 270, 50), 5_000);
  assertColor((await colorsOf(page, drawn)).fill, 'cmyk', [0, 1, 1, 0], '矩形按 CMYK 填');
  await parkMouse(page);
  await tilesSettled(page, 1);
  const a = await pageToScreen(page, 255, 30);
  const b = await pageToScreen(page, 285, 70);
  const inside = await page.screenshot({
    clip: { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y },
  });
  const shares = await colorShares(page, inside.toString('base64'));
  assert.ok(shares.red > 0.9, `里面是红的：${JSON.stringify(shares)}`);
  await page.screenshot({ path: join(shots, 'colors-panel-shape.png') });

  await undo(page, 2, '撤销画矩形');
  await waitFor('矩形没了', async () => (await documentState(page)).objects === before, 5_000);

  console.log(JSON.stringify({ spot: picked.color, full, faint, magenta, cyan, shares }));
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
}
