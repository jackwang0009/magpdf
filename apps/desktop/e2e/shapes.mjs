/**
 * 形状工具和路径外观（《接口协议》6.4 `obj.get` 的 `style`，6.5 `edit.insertShape`、`edit.setStyle`、缩放画的
 * 图形）：直接给引擎发命令，不经界面（界面那一半见 shapes-ui.mjs）。画面用引擎按 144 dpi 画整页来比。
 *
 * 在提单样本的一份副本上（页面 300×440 pt）：
 *   画矩形、圆角矩形、椭圆、直线，读出样子、看颜色 → 改线宽、填充、不透明度、描边、线型，去掉描边、填充
 *   → 横向拉长画的矩形，线还是那么粗 → 撤销到头，画面和打开时一样 → 全部重做
 *   → 页面转 90°，在转过的页面上画矩形和直线，位置按显示出来的页面 → 增量保存，关掉程序重开：
 *   画面、样子都和保存前一样，认得是画的（缩放后线不变粗）。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/shapes.mjs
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
const DPI = 144;
const work = mkdtempSync(join(tmpdir(), 'magpdf-shapes-e2e-'));
const pdf = join(work, '提单.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), pdf);

const COLORS = {
  red: [220, 30, 30],
  green: [30, 160, 60],
  blue: [30, 60, 220],
  yellow: [240, 200, 20],
  magenta: [200, 0, 200],
  black: [0, 0, 0],
  white: [255, 255, 255],
};
const rgb = (name) => ({ space: 'rgb', components: COLORS[name].map((c) => c / 255) });

/** `edit.insertShape` 的 `style`。 */
function shapeStyle(fill, stroke, lineWidth = 1) {
  return {
    ...(fill ? { fill: rgb(fill) } : {}),
    ...(stroke ? { stroke: rgb(stroke) } : {}),
    lineWidth,
    dash: 'solid',
    opacity: 1,
  };
}

/** 引擎把第 1 页整页画成的 PNG（Base64）。`rect` 是页面在用户空间的范围。 */
async function picture(page) {
  const doc = await engineDoc(page);
  const region = await engineRequest(page, 'render.region', {
    docId: doc.docId,
    pageId: doc.pageIds[0],
    rect: [0, 0, 300, 440],
    dpi: DPI,
  });
  return region.png;
}

/** 画面上几个点（显示出来的页面坐标，pt）的颜色：`COLORS` 里最近的一种，离哪种都远是 'other'。 */
function colorsAt(page, image, points) {
  return page.evaluate(
    async ([image, points, colors, scale]) => {
      const { data, width } = await window.__pixels(image);
      return points.map(([x, y]) => {
        const i = (Math.round(y * scale) * width + Math.round(x * scale)) * 4;
        const found = Object.entries(colors).find(
          ([, [r, g, b]]) =>
            Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b) < 60,
        );
        return found ? found[0] : 'other';
      });
    },
    [image, points, COLORS, DPI / 72],
  );
}

/** 两张整页画面里不一样的像素个数；给了 `points`（pt）时只比这几个点。 */
function differing(page, a, b, points) {
  return page.evaluate(
    async ([a, b, points, scale]) => {
      const first = await window.__pixels(a);
      const second = await window.__pixels(b);
      if (first.width !== second.width || first.height !== second.height) return -1;
      const same = (i) => [0, 1, 2].every((c) => first.data[i + c] === second.data[i + c]);
      const indexes = points
        ? points.map(([x, y]) => (Math.round(y * scale) * first.width + Math.round(x * scale)) * 4)
        : Array.from({ length: first.width * first.height }, (_, k) => k * 4);
      return indexes.filter((i) => !same(i)).length;
    },
    [a, b, points ?? null, DPI / 72],
  );
}

/** `obj.list` 里第 1 页的对象。 */
async function objects(page) {
  const doc = await engineDoc(page);
  return engineRequest(page, 'obj.list', { docId: doc.docId, pageId: doc.pageIds[0] });
}

const boxOf = async (page, id) => (await objects(page)).find((o) => o.id === id).bbox;

/** `obj.get` 的样子，颜色换回 0–255。 */
async function styleOf(page, id) {
  const doc = await engineDoc(page);
  const [detail] = await engineRequest(page, 'obj.get', {
    docId: doc.docId,
    ids: [id],
    detail: 'style',
  });
  const bytes = (color) => color && color.components.map((c) => Math.round(c * 255));
  const { fill, stroke, ...rest } = detail.style;
  return {
    ...(fill ? { fill: bytes(fill) } : {}),
    ...(stroke ? { stroke: bytes(stroke) } : {}),
    ...rest,
  };
}

/** 期望的样子：颜色用 `COLORS` 里的名字。 */
function expected(fill, stroke, lineWidth, dash, opacity = 1) {
  return {
    ...(fill ? { fill: COLORS[fill] } : {}),
    ...(stroke ? { stroke: COLORS[stroke], lineWidth, dash } : {}),
    opacity,
    blendMode: 'normal',
  };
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

async function insert(page, shape, from, to, style, radius) {
  const doc = await engineDoc(page);
  const placed = await edit(
    page,
    'edit.insertShape',
    { pageId: doc.pageIds[0], shape, from, to, style, ...(radius ? { radius } : {}) },
    `画 ${shape}`,
  );
  return placed.compId;
}

const setStyle = (page, id, change) =>
  edit(page, 'edit.setStyle', { ids: [id], ...change }, `改样式 ${JSON.stringify(change)}`);

async function screenshot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `shapes-engine-${name}.png`) });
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

/** 第一次打开：画、改、拉长、撤销重做、转页再画、保存。返回重开时要比的东西。 */
async function drawAndSave(page) {
  const base = await picture(page);
  const before = (await objects(page)).length;
  let steps = 0;
  const change = async (id, what) => {
    await setStyle(page, id, what);
    steps += 1;
  };

  // 1. 四种形状
  const rect = await insert(page, 'rect', [30, 30], [90, 80], shapeStyle('red', 'blue', 6));
  const round = await insert(page, 'roundRect', [150, 30], [270, 80], shapeStyle('green'), 16);
  const ellipse = await insert(
    page,
    'ellipse',
    [30, 100],
    [130, 170],
    shapeStyle(null, 'magenta', 8),
  );
  const line = await insert(page, 'line', [150, 135], [270, 135], shapeStyle(null, 'blue', 6));
  steps += 4;
  const listed = await objects(page);
  assert.equal(listed.length, before + 4);
  for (const object of listed.slice(before)) {
    assert.equal(object.kind, 'path');
    assert.equal(object.added, true);
    assert.ok(!object.comp, '画出来的不是组件');
  }
  assert.deepEqual(await styleOf(page, rect), expected('red', 'blue', 6, 'solid'));
  assert.deepEqual(await styleOf(page, round), expected('green'));
  assert.deepEqual(await styleOf(page, ellipse), expected(null, 'magenta', 8, 'solid'));
  assert.deepEqual(await styleOf(page, line), expected(null, 'blue', 6, 'solid'));
  const drawn = await picture(page);
  const points = [
    [60, 55],
    [60, 30],
    [210, 55],
    [80, 100],
    [210, 135],
  ];
  assert.deepEqual(await colorsAt(page, drawn, points), [
    'red',
    'blue',
    'green',
    'magenta',
    'blue',
  ]);
  // 圆角外面的角上、椭圆中间还是原来的页面
  const untouched = [
    [151, 31],
    [80, 135],
  ];
  assert.equal(await differing(page, base, drawn, untouched), 0);
  await screenshot(page, 'drawn');

  // 2. 一样一样地改
  await change(rect, { lineWidth: 12 });
  await change(rect, { fill: rgb('yellow') });
  assert.deepEqual(await styleOf(page, rect), expected('yellow', 'blue', 12, 'solid'));
  assert.deepEqual(
    await colorsAt(page, await picture(page), [
      [60, 35],
      [60, 55],
    ]),
    ['blue', 'yellow'],
  );
  await change(round, { opacity: 0.5 });
  assert.deepEqual(await styleOf(page, round), expected('green', null, 1, 'solid', 0.5));
  await change(round, { stroke: rgb('black') });
  assert.deepEqual(await styleOf(page, round), expected('green', 'black', 1, 'solid', 0.5));
  await change(round, { dash: 'dashed' });
  assert.deepEqual(await styleOf(page, round), expected('green', 'black', 1, 'dashed', 0.5));
  await change(round, { noStroke: true });
  assert.deepEqual(await styleOf(page, round), expected('green', null, 1, 'solid', 0.5));
  await change(ellipse, { fill: rgb('green') });
  await change(ellipse, { dash: 'dotted' });
  assert.deepEqual(await styleOf(page, ellipse), expected('green', 'magenta', 8, 'dotted'));
  await change(rect, { noFill: true });
  assert.deepEqual(await styleOf(page, rect), expected(null, 'blue', 12, 'solid'));
  await change(line, { lineWidth: 10 });
  await change(line, { dash: 'dashed' });
  assert.deepEqual(await styleOf(page, line), expected(null, 'blue', 10, 'dashed'));
  const restyled = await picture(page);
  assert.deepEqual(
    await colorsAt(page, restyled, [
      [170, 135],
      [230, 135],
      [80, 135],
    ]),
    ['blue', 'blue', 'green'],
  );
  // 虚线的空档、去掉填充的矩形里面还是原来的页面
  assert.equal(
    await differing(page, base, restyled, [
      [200, 135],
      [60, 55],
    ]),
    0,
  );
  await screenshot(page, 'restyled');

  // 3. 横向拉长矩形（左边不动，x' = 1.8x − 24）：线还是 12 pt
  await edit(page, 'edit.transform', { ids: [rect], matrix: [1.8, 0, 0, 1, -24, 0] }, '拉长');
  steps += 1;
  assert.deepEqual(await styleOf(page, rect), expected(null, 'blue', 12, 'solid'));
  const [left, , right] = await boxOf(page, rect);
  // 外框不含线宽：60 pt 宽的矩形正好拉成 108
  assert.ok(Math.abs(right - left - 108) < 0.05, `宽 ${right - left}`);
  const stretched = await picture(page);
  assert.deepEqual(
    await colorsAt(page, stretched, [
      [34, 55],
      [134, 55],
      [142, 55],
    ]),
    ['blue', 'blue', 'blue'],
  );
  assert.equal(
    await differing(page, base, stretched, [
      [39, 55],
      [129, 55],
      [147, 55],
    ]),
    0,
  );
  await screenshot(page, 'stretched');

  // 4. 撤销到头和打开时一样，全部重做回来
  for (let i = 0; i < steps; i++) await edit(page, 'history.undo', {}, `第 ${i + 1} 次撤销`);
  assert.equal((await objects(page)).length, before);
  assert.equal(await differing(page, base, await picture(page)), 0, '撤销到头');
  for (let i = 0; i < steps; i++) await edit(page, 'history.redo', {}, `第 ${i + 1} 次重做`);
  assert.equal(await differing(page, stretched, await picture(page)), 0, '全部重做');

  // 5. 页面转 90°：显示出来是 440×300，左上角是原来的左下角（显示 (X, Y) 是用户空间的 (Y, X)）
  const doc = await engineDoc(page);
  await edit(page, 'page.rotate', { pageIds: [doc.pageIds[0]], angle: 90 }, '转页');
  const turnedBase = await picture(page);
  const box = await insert(page, 'rect', [300, 40], [380, 90], shapeStyle('red'));
  const rule = await insert(page, 'line', [40, 260], [200, 260], shapeStyle(null, 'blue', 6));
  const [l, b, r, t] = await boxOf(page, box);
  for (const [got, want] of [
    [l, 40],
    [b, 300],
    [r, 90],
    [t, 380],
  ]) {
    assert.ok(Math.abs(got - want) < 0.05, `转过的页面上矩形在 ${[l, b, r, t]}`);
  }
  const [ruleLeft, ruleBottom, ruleRight, ruleTop] = await boxOf(page, rule);
  assert.ok(
    ruleRight - ruleLeft < 0.05 && Math.abs(ruleTop - ruleBottom - 160) < 0.05,
    `转过的页面上线是横的：${[ruleLeft, ruleBottom, ruleRight, ruleTop]}`,
  );
  const turned = await picture(page);
  assert.deepEqual(
    await colorsAt(page, turned, [
      [340, 65],
      [120, 260],
    ]),
    ['red', 'blue'],
  );
  assert.equal(
    await differing(page, turnedBase, turned, [
      [295, 65],
      [120, 250],
    ]),
    0,
  );
  await screenshot(page, 'rotated');

  // 6. 增量保存
  const styles = [];
  for (const id of [rect, round, ellipse, line, box, rule]) styles.push(await styleOf(page, id));
  const saved = await engineRequest(page, 'doc.save', { docId: doc.docId, mode: 'incremental' });
  assert.equal(saved.mode, 'incremental');
  return { picture: turned, styles, count: before + 6 };
}

/** 第二次打开：画面、样子都和保存前一样；缩放时还认得是画的。 */
async function reopenAndScale(page, first) {
  const reopened = await picture(page);
  assert.equal(await differing(page, first.picture, reopened), 0, '重开的画面和保存前一样');
  const listed = await objects(page);
  assert.equal(listed.length, first.count);
  const ids = listed.slice(-6).map((o) => o.id);
  const styles = [];
  for (const id of ids) styles.push(await styleOf(page, id));
  assert.deepEqual(styles, first.styles);
  // 椭圆（点线）放大 1.2 倍：线宽、点线不变
  const [, , ellipse] = ids;
  const [left, bottom, right, top] = await boxOf(page, ellipse);
  const [cx, cy] = [(left + right) / 2, (bottom + top) / 2];
  await edit(
    page,
    'edit.transform',
    { ids: [ellipse], matrix: [1.2, 0, 0, 1.2, -0.2 * cx, -0.2 * cy] },
    '放大椭圆',
  );
  assert.deepEqual(await styleOf(page, ellipse), first.styles[2]);
  const [l, , r] = await boxOf(page, ellipse);
  assert.ok(Math.abs(r - l - 1.2 * (right - left)) < 0.05, `放大了：${r - l}`);
  await screenshot(page, 'reopened');
  await edit(page, 'history.undo', {}, '撤销放大');
  assert.equal(await differing(page, reopened, await picture(page)), 0, '撤销之后和重开时一样');
}

try {
  const first = await withApp(pdf, drawAndSave);
  await withApp(pdf, (page) => reopenAndScale(page, first));
  console.log(JSON.stringify({ shapes: 6, styles: first.styles.length, reopened: true }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
