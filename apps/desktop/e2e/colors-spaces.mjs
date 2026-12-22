/**
 * 按色彩空间读颜色、改颜色和吸管（《接口协议》6.14 `color.*`、6.5 `edit.setStyle`、`edit.insertShape`）：直接给引擎
 * 发命令，不经界面（界面那一半见 colors-panel.mjs）。画面用引擎渲染的位图来比。
 *
 * 在提单样本的一份副本上（页面 300×440 pt）：
 *   文档里的颜色认得出专色和 CMYK → 吸管吸 CMYK 色块、表格线、半透明的专色章、隐藏着的表格线 → 色块换成 60% 的专色、表格线
 *   换成 CMYK 绿、黑条和标题文字一起换成专色（文字记成看到的 RGB）、空白处画一个专色填充 CMYK 描边的矩形
 *   → 不认识的颜色编号、页面外的点被拒绝 → 撤销到头，画面和颜色和打开时一样 → 全部重做
 *   → 保存，关掉程序重开：画面、原色都在，专色照样能用。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/colors-spaces.mjs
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
  editSettled,
  engineDoc,
  engineRequest,
  engineTry,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-colors-spaces-e2e-'));
const pdf = join(work, '提单.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), pdf);

/** 参数不合法（`E_INVALID_ARGUMENT`）。 */
const INVALID_ARGUMENT = 3005;
const SPOT = 'SampleStampRed';
/** CMYK 色块、黑条、表格左边线、专色章描边上各一点（PDF 用户空间，页面左下角是原点）。 */
const POINTS = { block: [280, 420], strip: [250, 395], grid: [12, 330], seal: [252, 78] };
/** 要改的几个对象：类型和外框。 */
const TARGETS = {
  block: ['path', [236, 392, 288, 428]],
  strip: ['path', [236, 392, 288, 398]],
  grid: ['path', [12, 100, 288, 380]],
  title: ['text', [13, 410, 122, 420]],
};
/** 和专色（红）分得开：描边和填充看着一样时吸管给填充。 */
const GREEN = { space: 'cmyk', components: [1, 0, 1, 0] };

const near = (actual, expected, tolerance) =>
  actual.length === expected.length &&
  actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance);

/** 问引擎一个方法，参数里自动带上当前文档。 */
async function ask(page, method, params) {
  const doc = await engineDoc(page);
  return engineRequest(page, method, { docId: doc.docId, ...params });
}

const pageId = async (page) => (await engineDoc(page)).pageIds[0];

const objects = async (page) => ask(page, 'obj.list', { pageId: await pageId(page) });

/** `color.document` 第 1 页的颜色。 */
async function documentColors(page) {
  const id = await pageId(page);
  const [found] = await ask(page, 'color.document', { pageIds: [id] });
  assert.equal(found.pageId, id);
  return found.colors;
}

/** 颜色编号只在这次打开期间有效，跨两次打开比较时去掉。 */
const withoutIds = (colors) =>
  colors.map(({ swatch: { color, rgb, named }, count }) => ({
    space: color.space,
    components: color.components.map((value) => Math.round(value * 1000)),
    rgb,
    named: named ?? null,
    count,
  }));

/** 颜色清单里的专色。 */
function spotIn(colors) {
  const found = colors.find((used) => used.swatch.named?.colorants.includes(SPOT));
  assert.ok(found, `没有专色：${JSON.stringify(colors)}`);
  return found.swatch;
}

const pick = async (page, point, more = {}) =>
  ask(page, 'color.pick', { pageId: await pageId(page), point, scale: 8, ...more });

/** 引擎把第 1 页整页画成的 PNG（Base64）。 */
async function picture(page) {
  const region = await ask(page, 'render.region', {
    pageId: await pageId(page),
    rect: [0, 0, 300, 440],
    dpi: 144,
  });
  return region.png;
}

/** 第 1 页上这一点看到的颜色（0–255）：把它周围 2×2 pt 按 576 dpi 画出来，取中间的像素。 */
async function seenAt(page, [x, y]) {
  const region = await ask(page, 'render.region', {
    pageId: await pageId(page),
    rect: [x - 1, y - 1, x + 1, y + 1],
    dpi: 576,
  });
  return page.evaluate(async (png) => {
    const { data, width, height } = await window.__pixels(png);
    const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  }, region.png);
}

/** 两张整页画面里不一样的像素个数。 */
function differing(page, a, b) {
  return page.evaluate(
    async ([a, b]) => {
      const first = await window.__pixels(a);
      const second = await window.__pixels(b);
      if (first.width !== second.width || first.height !== second.height) return -1;
      let count = 0;
      for (let i = 0; i < first.data.length; i += 4) {
        if ([0, 1, 2].some((c) => first.data[i + c] !== second.data[i + c])) count += 1;
      }
      return count;
    },
    [a, b],
  );
}

/** 发一条修改命令（带上现在的版本号），等界面画好新版本。返回应答。 */
async function edit(page, method, params, what) {
  const doc = await engineDoc(page);
  const result = await engineRequest(page, method, {
    docId: doc.docId,
    ...(method.startsWith('history.') ? {} : { baseVersion: doc.version }),
    ...params,
  });
  await editSettled(page, result.version, what);
  return result;
}

/** 按类型和外框找对象（外框差 1.5 pt 以内算数：有的算上了线宽）。 */
function find(list, [kind, box]) {
  const found = list.filter((object) => object.kind === kind && near(object.bbox, box, 1.5));
  assert.equal(found.length, 1, `${kind} ${box}：${JSON.stringify(found)}`);
  return found[0].id;
}

/** `color.objects` 的一个颜色是这个色彩空间、这几个分量。 */
function assertColor(swatch, space, components, what) {
  assert.ok(swatch, `${what}：没有颜色`);
  assert.equal(swatch.color.space, space, `${what}：${JSON.stringify(swatch)}`);
  assert.ok(near(swatch.color.components, components, 1e-3), `${what}：${JSON.stringify(swatch)}`);
  if (space === 'named') {
    assert.deepEqual(swatch.named, { kind: 'separation', colorants: [SPOT] }, what);
  }
}

/** 改完以后这几个对象的原色；标题文字记成专色看到的 RGB。 */
async function assertRecolored(page, ids, spotRgb) {
  const colors = await ask(page, 'color.objects', { ids });
  assert.deepEqual(
    colors.map((entry) => entry.id),
    ids,
  );
  const [block, strip, grid, title, rect] = colors;
  assertColor(block.fill, 'named', [0.6], '色块');
  assertColor(strip.fill, 'named', [1], '黑条');
  assertColor(grid.stroke, 'cmyk', GREEN.components, '表格线');
  assertColor(
    title.fill,
    'rgb',
    spotRgb.map((value) => value / 255),
    '标题',
  );
  assertColor(rect.fill, 'named', [1], '矩形填充');
  assertColor(rect.stroke, 'cmyk', GREEN.components, '矩形描边');
}

async function screenshot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `colors-spaces-${name}.png`) });
}

async function withApp(file, body) {
  const { app, port, scratch } = await launchApp(appBin, [file]);
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    await page.evaluate(() => {
      window.__pixels = async (text) => {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height);
      };
    });
    return await body(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(200);
    await cleanUp(scratch);
  }
}

/** 第一次打开：读颜色、吸管、改颜色、撤销重做、保存。返回重开时要比的东西。 */
async function recolorAndSave(page) {
  const base = await picture(page);
  const initial = await documentColors(page);
  const listed = await objects(page);
  const block = find(listed, TARGETS.block);
  const strip = find(listed, TARGETS.strip);
  const grid = find(listed, TARGETS.grid);
  const title = find(listed, TARGETS.title);

  // 1. 文档里的颜色：专色、CMYK 认得出来，看到的颜色和 color.show 一样
  const spot = spotIn(initial);
  assert.deepEqual(spot.named, { kind: 'separation', colorants: [SPOT] });
  const blue = initial.find(
    ({ swatch: { color } }) =>
      color.space === 'cmyk' && near(color.components, [1, 0.6, 0, 0], 1e-3),
  )?.swatch;
  assert.ok(blue, `没有 CMYK 蓝：${JSON.stringify(initial)}`);
  for (const swatch of [spot, blue]) {
    const shown = await ask(page, 'color.show', { color: swatch.color });
    assert.deepEqual(shown.rgb, swatch.rgb);
  }

  // 2. 吸管：原色照给；半透明叠出来的只给看到的颜色
  for (const [point, source, object, space] of [
    [POINTS.block, 'fill', block, 'cmyk'],
    [POINTS.strip, 'fill', strip, 'cmyk'],
    [POINTS.grid, 'stroke', grid, 'gray'],
    [POINTS.seal, 'pixel', undefined, 'rgb'],
  ]) {
    const picked = await pick(page, point);
    assert.deepEqual(
      [picked.source, picked.object, picked.swatch.color.space],
      [source, object, space],
      JSON.stringify(picked),
    );
    const seen = await seenAt(page, point);
    assert.ok(
      near(picked.swatch.rgb, seen, 2),
      `${point}：吸到 ${picked.swatch.rgb}，看到 ${seen}`,
    );
  }
  // 界面上隐藏着的当它不在：表格线下面是白纸
  const behind = await pick(page, POINTS.grid, { hidden: [grid] });
  assert.deepEqual(
    [behind.source, behind.object, behind.swatch.rgb],
    ['pixel', undefined, [255, 255, 255]],
    JSON.stringify(behind),
  );

  // 3. 改颜色：四步
  const tint = { ...spot.color, components: [0.6] };
  const tintRgb = (await ask(page, 'color.show', { color: tint })).rgb;
  await edit(page, 'edit.setStyle', { ids: [block], fill: tint }, '色块换专色');
  await edit(page, 'edit.setStyle', { ids: [grid], stroke: GREEN }, '表格线换 CMYK');
  await edit(page, 'edit.setStyle', { ids: [strip, title], fill: spot.color }, '黑条和标题换专色');
  const placed = await edit(
    page,
    'edit.insertShape',
    {
      pageId: await pageId(page),
      shape: 'rect',
      from: [240, 322],
      to: [280, 335],
      style: { fill: spot.color, stroke: GREEN, lineWidth: 2, dash: 'solid', opacity: 1 },
    },
    '画专色矩形',
  );
  const steps = 4;
  const ids = [block, strip, grid, title, placed.compId];
  await assertRecolored(page, ids, spot.rgb);
  const greenRgb = (await ask(page, 'color.show', { color: GREEN })).rgb;
  for (const [point, source, object, space, rgb] of [
    [POINTS.block, 'fill', block, 'named', tintRgb],
    [POINTS.grid, 'stroke', grid, 'cmyk', greenRgb],
    // 画出来的矩形占用户空间 [240, 105]–[280, 118]
    [[260, 111], 'fill', placed.compId, 'named', spot.rgb],
    [[240, 111], 'stroke', placed.compId, 'cmyk', greenRgb],
  ]) {
    const picked = await pick(page, point);
    assert.deepEqual(
      [picked.source, picked.object, picked.swatch.color.space],
      [source, object, space],
      JSON.stringify(picked),
    );
    const seen = await seenAt(page, point);
    assert.ok(near(seen, rgb, 2), `${point}：应是 ${rgb}，看到 ${seen}`);
  }
  const after = await picture(page);
  assert.ok((await differing(page, base, after)) > 0);
  const recolored = await documentColors(page);
  await screenshot(page, 'recolored');

  // 4. 拒绝：不认识的颜色编号、页面外的点；版本号不动
  const doc = await engineDoc(page);
  const unknown = { space: 'named', components: [1], id: 999 };
  for (const [method, params] of [
    ['color.show', { color: unknown }],
    ['edit.setStyle', { baseVersion: doc.version, ids: [block], fill: unknown }],
    ['color.pick', { pageId: doc.pageIds[0], point: [1000, 0], scale: 1 }],
  ]) {
    const refused = await engineTry(page, method, { docId: doc.docId, ...params });
    assert.equal(refused.err?.code, INVALID_ARGUMENT, `${method}：${JSON.stringify(refused)}`);
  }
  assert.equal((await engineDoc(page)).version, doc.version);

  // 5. 撤销到头和打开时一样，全部重做回来
  for (let i = 0; i < steps; i++) await edit(page, 'history.undo', {}, `第 ${i + 1} 次撤销`);
  assert.equal(await differing(page, base, await picture(page)), 0, '撤销到头');
  assert.deepEqual(await documentColors(page), initial);
  for (let i = 0; i < steps; i++) await edit(page, 'history.redo', {}, `第 ${i + 1} 次重做`);
  assert.equal(await differing(page, after, await picture(page)), 0, '全部重做');
  assert.deepEqual(await documentColors(page), recolored);

  // 6. 保存
  const order = (await objects(page)).map((object) => object.id);
  const saved = await ask(page, 'doc.save', { mode: 'full' });
  assert.equal(saved.mode, 'full');
  return {
    picture: after,
    colors: withoutIds(recolored),
    at: ids.map((id) => order.indexOf(id)),
    spotRgb: spot.rgb,
  };
}

/** 第二次打开：画面、原色都和保存前一样，按新的编号专色照样能用。 */
async function reopenAndCheck(page, first) {
  const reopened = await picture(page);
  assert.equal(await differing(page, first.picture, reopened), 0, '重开的画面和保存前一样');
  const colors = await documentColors(page);
  assert.deepEqual(withoutIds(colors), first.colors);
  const listed = await objects(page);
  const ids = first.at.map((z) => listed[z].id);
  await assertRecolored(page, ids, first.spotRgb);

  const grid = ids[2];
  await edit(page, 'edit.setStyle', { ids: [grid], stroke: spotIn(colors).color }, '表格线换专色');
  const picked = await pick(page, POINTS.grid);
  assert.deepEqual([picked.source, picked.object], ['stroke', grid], JSON.stringify(picked));
  assertColor(picked.swatch, 'named', [1], '吸回专色');
  await screenshot(page, 'reopened');
  await edit(page, 'history.undo', {}, '撤销');
  assert.equal(await differing(page, reopened, await picture(page)), 0, '撤销之后和重开时一样');
}

try {
  const first = await withApp(pdf, recolorAndSave);
  await withApp(pdf, (page) => reopenAndCheck(page, first));
  console.log(JSON.stringify({ colors: first.colors.length, objects: 5, reopened: true }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
