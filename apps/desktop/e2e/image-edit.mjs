/**
 * 图像裁剪、替换（《接口协议》6.4 `obj.imageCrop`、6.5 `edit.cropImage`、`edit.replaceImage`）：直接给引擎发命令，
 * 不经界面（界面那一半见 image-edit-ui.mjs）。画面用引擎按 144 dpi 画整页来比。
 *
 * 在提单样本的一份副本上（页面 300×440 pt）：
 *   置入一张四色的图（左上红、右上绿、左下蓝、右下黄）→ 裁成左上四分之一，只剩红的那块 → 挪一下，裁掉的还是裁掉
 *   → 撤销到头，画面和打开时一样 → 全部重做 → 增量保存，关掉程序重开：rect、cropped、画面还是那样
 *   → 改裁剪成正中一块 → 恢复整张图 → 换一张品红的图 → 撤销到头，画面和重开时一样。
 *
 * 再拿一份别的软件做的、图翻过的样本裁一次：用系统里的 Edge（无界面）把 CSS 里左右翻、上下翻的图打印成 PDF（Skia
 * 生成），预览图和页面上看到的一致，裁一半、换一张图、撤销。没找到 Edge 时跳过这一步。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/image-edit.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_EDGE      做翻过的样本用的 Edge，默认在两个 Program Files 目录里找 msedge.exe
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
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
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
/** 画页面用的分辨率：1 pt 正好 2 像素。 */
const DPI = 144;
const work = mkdtempSync(join(tmpdir(), 'magpdf-image-crop-e2e-'));
const pdf = join(work, '提单.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), pdf);

/** 一张 RGB PNG 的 Base64，每一点的颜色由 `color(x, y)` 给；不带分辨率信息（引擎按 150 dpi 算）。 */
function png(width, height, color) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 每个分量 8 位
  header[9] = 2; // RGB
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set(color(x, y), y * (1 + width * 3) + 1 + x * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const COLORS = {
  red: [220, 30, 30],
  green: [30, 160, 60],
  blue: [30, 60, 220],
  yellow: [230, 180, 20],
  magenta: [200, 0, 200],
  white: [255, 255, 255],
};
/** 左上红、右上绿、左下蓝、右下黄。 */
const quadrants = (width, height) => (x, y) =>
  COLORS[['red', 'green', 'blue', 'yellow'][(x >= width / 2 ? 1 : 0) + (y >= height / 2 ? 2 : 0)]];

/** 引擎把第 1 页整页画成的 PNG（Base64）。`size` 是页面的宽、高（pt）。 */
async function picture(page, size) {
  const doc = await engineDoc(page);
  const region = await engineRequest(page, 'render.region', {
    docId: doc.docId,
    pageId: doc.pageIds[0],
    rect: [0, 0, size.width, size.height],
    dpi: DPI,
  });
  return region.png;
}

/** 在页面里装一个解码 PNG 的函数：`window.__pixels(base64)` 给 `{ data, width, height }`。 */
function installDecoder(page) {
  return page.evaluate(() => {
    window.__pixels = async (text) => {
      const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, bitmap.width, bitmap.height);
    };
  });
}

/** 图上几个点（像素）各是什么颜色：`COLORS` 里最近的一种，离哪种都远是 'other'。 */
function colorsAt(page, image, points) {
  return page.evaluate(
    async ([image, points, colors]) => {
      const { data, width } = await window.__pixels(image);
      return points.map(([x, y]) => {
        const i = (Math.round(y) * width + Math.round(x)) * 4;
        const found = Object.entries(colors).find(
          ([, [r, g, b]]) =>
            Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b) < 60,
        );
        return found ? found[0] : 'other';
      });
    },
    [image, points, COLORS],
  );
}

/** 页面上的矩形（pt，左上角原点）四等分，各取中点的颜色：左上、右上、左下、右下。 */
function quadrantColors(page, image, { x, y, width, height }) {
  const at = (fx, fy) => [((x + width * fx) * DPI) / 72, ((y + height * fy) * DPI) / 72];
  return colorsAt(page, image, [at(0.25, 0.25), at(0.75, 0.25), at(0.25, 0.75), at(0.75, 0.75)]);
}

/** 两张整页画面在 `area`（pt，左上角原点；不给就是整页）以外有多少像素不一样。边上多放过 1 像素。 */
function differingOutside(page, a, b, area) {
  const scale = DPI / 72;
  const keep = area
    ? [
        area.x * scale - 1,
        area.y * scale - 1,
        (area.x + area.width) * scale + 1,
        (area.y + area.height) * scale + 1,
      ]
    : [0, 0, 0, 0];
  return page.evaluate(
    async ([a, b, [left, top, right, bottom]]) => {
      const first = await window.__pixels(a);
      const second = await window.__pixels(b);
      if (first.width !== second.width || first.height !== second.height) return -1;
      let count = 0;
      for (let y = 0; y < first.height; y++) {
        for (let x = 0; x < first.width; x++) {
          if (x + 0.5 > left && x + 0.5 < right && y + 0.5 > top && y + 0.5 < bottom) continue;
          const i = (y * first.width + x) * 4;
          if ([0, 1, 2].some((c) => first.data[i + c] !== second.data[i + c])) count++;
        }
      }
      return count;
    },
    [a, b, keep],
  );
}

/** `obj.list` 里第 1 页的对象。 */
async function objects(page) {
  const doc = await engineDoc(page);
  return engineRequest(page, 'obj.list', { docId: doc.docId, pageId: doc.pageIds[0] });
}

/** `obj.list` 的包围盒（PDF 用户空间 `[左, 下, 右, 上]`）换成页面坐标（左上角原点）。 */
function onPage(object, pageHeight) {
  const [left, bottom, right, top] = object.bbox;
  return { x: left, y: pageHeight - top, width: right - left, height: top - bottom };
}

function assertBox(actual, expected, what) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(actual[key] - expected[key]) < 0.05,
      `${what}的 ${key} 应该是 ${expected[key]}，实际是 ${actual[key]}`,
    );
  }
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

/** 撤销或重做 `count` 步。 */
async function history(page, method, count) {
  for (let i = 0; i < count; i++) await edit(page, method, {}, `第 ${i + 1} 次 ${method}`);
}

const imageCrop = async (page, id) => {
  const doc = await engineDoc(page);
  return engineRequest(page, 'obj.imageCrop', { docId: doc.docId, id });
};

function assertRect(actual, expected, what) {
  assert.ok(
    actual.every((value, i) => Math.abs(value - expected[i]) < 0.005),
    `${what}：rect 应该是 ${expected}，实际是 ${actual}`,
  );
}

async function screenshot(page, name) {
  await parkMouse(page);
  await page.screenshot({ path: join(shots, name) });
}

async function withApp(file, body) {
  const { app, port, scratch } = await launchApp(appBin, [file]);
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    await installDecoder(page);
    return await body(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(200);
    await cleanUp(scratch);
  }
}

// ---- 提单样本：置入、裁剪、挪、撤销、保存重开、改、恢复、替换 ----

const PAGE = { width: 300, height: 440 };
/** 图放在 (40, 200)，400×200 像素按 150 dpi 是 192×96 pt。 */
const PLACED = { x: 40, y: 200, width: 192, height: 96 };
const TOP_LEFT = { x: 40, y: 200, width: 96, height: 48 };
/** 挪了右 30、下 20 之后。 */
const MOVED = { x: 70, y: 220, width: 96, height: 48 };

/** 第一次打开：置入、裁剪、挪动、撤销重做、保存。返回打开时和保存时的画面。 */
const cropAndSave = async (page) => {
  const base = await picture(page, PAGE);
  const data = png(400, 200, quadrants(400, 200));
  const placed = await edit(
    page,
    'comp.placeImage',
    { pageId: (await engineDoc(page)).pageIds[0], at: [40, 200], name: '四色.png', data },
    '置入图片',
  );
  const id = placed.compId;
  const full = await picture(page, PAGE);
  assert.deepEqual(await quadrantColors(page, full, PLACED), ['red', 'green', 'blue', 'yellow']);

  const view = await imageCrop(page, id);
  assert.deepEqual([view.width, view.height], [400, 200]);
  assertRect(view.sizePt, [192, 96], '置入后的大小');
  assertRect(view.rect, [0, 0, 1, 1], '没裁过');
  const half = [
    [100, 50],
    [300, 50],
    [100, 150],
    [300, 150],
  ];
  assert.deepEqual(await colorsAt(page, view.png, half), ['red', 'green', 'blue', 'yellow']);

  // 裁成左上四分之一
  await edit(page, 'edit.cropImage', { id, rect: [0, 0, 0.5, 0.5] }, '裁剪');
  let object = (await objects(page)).find((o) => o.id === id);
  assert.equal(object.cropped, true);
  assertBox(onPage(object, PAGE.height), TOP_LEFT, '裁过的图的包围盒');
  const cropped = await picture(page, PAGE);
  assert.deepEqual(await quadrantColors(page, cropped, TOP_LEFT), ['red', 'red', 'red', 'red']);
  assert.equal(
    await differingOutside(page, base, cropped, TOP_LEFT),
    0,
    '裁掉的地方露出原来的页面',
  );
  await screenshot(page, 'image-edit-cropped.png');

  // 挪一下：裁掉的还是裁掉
  await edit(page, 'edit.transform', { ids: [id], matrix: [1, 0, 0, 1, 30, -20] }, '挪动');
  object = (await objects(page)).find((o) => o.id === id);
  assertBox(onPage(object, PAGE.height), MOVED, '挪过之后');
  assertRect((await imageCrop(page, id)).rect, [0, 0, 0.5, 0.5], '挪过之后');
  const moved = await picture(page, PAGE);
  assert.deepEqual(await quadrantColors(page, moved, MOVED), ['red', 'red', 'red', 'red']);
  assert.equal(await differingOutside(page, base, moved, MOVED), 0);

  // 撤销到头和打开时一样，重做回来和刚才一样
  await history(page, 'history.undo', 3);
  assert.equal(await differingOutside(page, base, await picture(page, PAGE)), 0, '撤销到头');
  assert.ok(!(await objects(page)).some((o) => o.image?.name === '四色.png'));
  await history(page, 'history.redo', 3);
  assert.equal(await differingOutside(page, moved, await picture(page, PAGE)), 0, '全部重做');

  const doc = await engineDoc(page);
  const saved = await engineRequest(page, 'doc.save', { docId: doc.docId, mode: 'incremental' });
  assert.equal(saved.mode, 'incremental');
  return { base, moved };
};

/** 第二次打开保存过的文件：改裁剪、恢复、替换，撤销到头。`first` 是第一次返回的画面。 */
const reopenAndReplace = async (page, first) => {
  const reopened = await picture(page, PAGE);
  assert.equal(await differingOutside(page, first.moved, reopened), 0, '重开的画面和保存前一样');
  const listed = await objects(page);
  const object = listed.find((o) => o.image?.name === '四色.png');
  assert.ok(object, '重开后图还在');
  const id = object.id;
  assert.equal(object.cropped, true);
  assertBox(onPage(object, PAGE.height), MOVED, '重开后');
  assertRect((await imageCrop(page, id)).rect, [0, 0, 0.5, 0.5], '重开后');

  // 改裁剪：正中一块，四种颜色各占一角
  await edit(page, 'edit.cropImage', { id, rect: [0.25, 0.25, 0.75, 0.75] }, '改裁剪');
  const center = { x: MOVED.x + 48, y: MOVED.y + 24, width: 96, height: 48 };
  assertBox(
    onPage(
      (await objects(page)).find((o) => o.id === id),
      PAGE.height,
    ),
    center,
    '改裁剪后',
  );
  const changed = await picture(page, PAGE);
  assert.deepEqual(await quadrantColors(page, changed, center), ['red', 'green', 'blue', 'yellow']);
  assert.equal(await differingOutside(page, first.base, changed, center), 0);

  // 恢复整张图
  await edit(page, 'edit.cropImage', { id, rect: null }, '恢复整张图');
  const whole = { x: MOVED.x, y: MOVED.y, width: 192, height: 96 };
  const listedWhole = (await objects(page)).find((o) => o.id === id);
  assert.ok(!('cropped' in listedWhole), '没裁过的不带 cropped');
  assertBox(onPage(listedWhole, PAGE.height), whole, '恢复后');
  const restored = await picture(page, PAGE);
  assert.deepEqual(await quadrantColors(page, restored, whole), ['red', 'green', 'blue', 'yellow']);
  assert.equal(await differingOutside(page, first.base, restored, whole), 0);

  // 换一张正方形的图：按比例放进原来的框，居中
  const data = png(100, 100, () => COLORS.magenta);
  await edit(page, 'edit.replaceImage', { id, name: 'C:\\图\\品红.png', data }, '替换');
  const square = { x: MOVED.x + 48, y: MOVED.y, width: 96, height: 96 };
  const after = (await objects(page)).find((o) => o.id === id);
  assert.equal(after.image.name, '品红.png');
  assert.equal(after.image.pixelWidth, 100);
  assertBox(onPage(after, PAGE.height), square, '换图后');
  const replaced = await picture(page, PAGE);
  assert.deepEqual(await quadrantColors(page, replaced, square), [
    'magenta',
    'magenta',
    'magenta',
    'magenta',
  ]);
  assert.equal(await differingOutside(page, first.base, replaced, square), 0);
  await screenshot(page, 'image-edit-replaced.png');

  await history(page, 'history.undo', 3);
  assert.equal(await differingOutside(page, reopened, await picture(page, PAGE)), 0, '撤销到头');
  assert.deepEqual(await objects(page), listed);
};

// ---- 别的软件做的、图翻过的样本 ----

/** 用 Edge 打印一页：上面一张图左右翻过，下面一张上下翻过。返回 PDF 的路径；没有 Edge 时返回 null。 */
async function makeFlippedSample() {
  const edge = [
    process.env.MAGPDF_E2E_EDGE,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].find((path) => path && existsSync(path));
  if (!edge) return null;
  const image = png(200, 100, quadrants(200, 100));
  const html = join(work, 'flipped.html');
  writeFileSync(
    html,
    `<!doctype html><meta charset="utf-8">
<style>@page { size: 300px 400px; margin: 0 } body { margin: 0 }
img { position: absolute; left: 50px; width: 200px; height: 100px }</style>
<img src="data:image/png;base64,${image}" style="top: 40px; transform: scale(-1, 1)">
<img src="data:image/png;base64,${image}" style="top: 220px; transform: scale(1, -1)">
`,
  );
  const out = join(work, '翻过的图.pdf');
  execFileSync(
    edge,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      `--user-data-dir=${join(work, 'edge')}`,
      '--no-pdf-header-footer',
      `--print-to-pdf=${out}`,
      pathToFileURL(html).href,
    ],
    { timeout: 60_000, stdio: 'ignore' },
  );
  await waitFor('Edge 打印出 PDF', () => existsSync(out) && statSync(out).size > 0, 30_000, 200);
  return out;
}

async function cropFlipped(page) {
  // 页面是 300×400 CSS 像素（225×300 pt 左右），图在上面是 1 CSS 像素 = 0.75 pt
  const size = await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const { width, height } = state.documents[state.activeDocumentId].snapshot.pages[0];
    return { width, height };
  });
  const images = (await objects(page)).filter((o) => o.kind === 'image');
  assert.equal(images.length, 2, '两张图');
  const boxes = images.map((o) => onPage(o, size.height));
  // 从上到下
  const order = boxes[0].y < boxes[1].y ? [0, 1] : [1, 0];
  const [mirrored, upsideDown] = order.map((i) => ({ id: images[i].id, box: boxes[i] }));
  assertBox(mirrored.box, { x: 37.5, y: 30, width: 150, height: 75 }, '左右翻过的图');
  const base = await picture(page, size);
  const seen = [
    ['green', 'red', 'yellow', 'blue'],
    ['blue', 'yellow', 'red', 'green'],
  ];
  const quarters = [
    [50, 25],
    [150, 25],
    [50, 75],
    [150, 75],
  ];
  for (const [index, { id, box }] of [mirrored, upsideDown].entries()) {
    assert.deepEqual(await quadrantColors(page, base, box), seen[index]);
    // 预览图和页面上看到的一样
    const view = await imageCrop(page, id);
    assert.deepEqual(await colorsAt(page, view.png, quarters), seen[index]);
    assertRect(view.sizePt, [150, 75], '翻过的图的大小');
  }

  // 两张都裁掉右半边：剩下的左半和原来一样，右半边露出白纸
  for (const [index, { id, box }] of [mirrored, upsideDown].entries()) {
    await edit(page, 'edit.cropImage', { id, rect: [0, 0, 0.5, 1] }, `裁第 ${index + 1} 张`);
    const object = (await objects(page)).find((o) => o.id === id);
    assertBox(onPage(object, size.height), { ...box, width: box.width / 2 }, '裁半边');
    assertRect((await imageCrop(page, id)).rect, [0, 0, 0.5, 1], '裁半边');
  }
  const cropped = await picture(page, size);
  for (const [index, { box }] of [mirrored, upsideDown].entries()) {
    const [a, , c] = seen[index];
    assert.deepEqual(await quadrantColors(page, cropped, box), [a, 'white', c, 'white']);
  }
  await screenshot(page, 'image-edit-flipped.png');

  // 换上面那张：放在露出来的左半边里（75×75），方向正着
  const data = png(100, 100, quadrants(100, 100));
  await edit(page, 'edit.replaceImage', { id: mirrored.id, name: '正的.png', data }, '换翻过的图');
  const replaced = await picture(page, size);
  const framed = { x: mirrored.box.x, y: mirrored.box.y, width: 75, height: 75 };
  assert.deepEqual(await quadrantColors(page, replaced, framed), [
    'red',
    'green',
    'blue',
    'yellow',
  ]);

  await history(page, 'history.undo', 3);
  assert.equal(await differingOutside(page, base, await picture(page, size)), 0, '撤销到头');
}

try {
  const first = await withApp(pdf, cropAndSave);
  await withApp(pdf, (page) => reopenAndReplace(page, first));
  const flipped = await makeFlippedSample();
  if (flipped) await withApp(flipped, cropFlipped);
  console.log(
    JSON.stringify({
      cropped: 'ok',
      reopened: 'ok',
      replaced: 'ok',
      savedBytes: statSync(pdf).size,
      flippedByEdge: flipped ? 'ok' : '跳过（没找到 Edge）',
    }),
  );
} finally {
  await cleanUp(work);
}
