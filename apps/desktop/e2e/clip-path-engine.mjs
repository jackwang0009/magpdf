/**
 * 剪切路径编辑的引擎部分（《接口协议》6.5 `edit.setClip`）：直接给引擎发命令，不经界面（界面那一半见 clip-path.mjs）。
 * 画面用引擎渲染的位图来比。
 *
 * 在提单样本的一份副本上（页面 300×440 pt，资源里直接写着一个图形状态字典；右上角有一块 CMYK 蓝色块 x 236–288、
 * y 392–428，左上角是标题文字 x 13–122、y 410–420）：
 *   画一个椭圆（x 60–260、y 396–424，盖住色块的左半边和标题的右半边），用它剪切色块和标题：椭圆从页面上消失，色块、标题
 *   只剩椭圆里面的部分，包围盒是露出来的那一块
 *   → 移动：剪切跟着走 → 去掉剪切：整块色块、整行标题在新位置露出来
 *   → 撤销到头，画面和对象和打开时一样 → 全部重做 → 再撤销一步回到剪着的样子，保存，关掉程序重开：画面一样、还是剪着的
 *   → 重开以后照样能去掉剪切。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/clip-path-engine.mjs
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
const work = mkdtempSync(join(tmpdir(), 'magpdf-clip-path-engine-e2e-'));
const pdf = join(work, '提单.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), pdf);

/** 参数不合法（`E_INVALID_ARGUMENT`）。 */
const INVALID_ARGUMENT = 3005;
/** 要剪切的两个对象：类型和外框。 */
const BLOCK = ['path', [236, 392, 288, 428]];
const TITLE = ['text', [13, 410, 122, 420]];
/** 椭圆，显示坐标（左上角是原点）：PDF 用户空间里是 x 60–260、y 396–424。 */
const OVAL = { from: [60, 16], to: [260, 44] };
/** 移动多少（PDF 用户空间）。 */
const MOVE = [-10, -30];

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

/** 对象清单里只看编号、外框和有没有剪切。 */
const outline = (list) =>
  list.map(({ id, bbox, clipped }) => ({
    id,
    bbox: bbox.map((value) => Math.round(value * 10)),
    clipped: clipped ?? false,
  }));

/** 按类型和外框找对象（外框差 1.5 pt 以内算数）。 */
function find(list, [kind, box]) {
  const found = list.filter((object) => object.kind === kind && near(object.bbox, box, 1.5));
  assert.equal(found.length, 1, `${kind} ${box}：${JSON.stringify(found)}`);
  return found[0].id;
}

/** 这几个对象现在的样子：有没有剪切、外框。 */
async function assertObjects(page, ids, clipped, boxes, what) {
  const list = await objects(page);
  for (const [i, id] of ids.entries()) {
    const object = list.find((entry) => entry.id === id);
    assert.ok(object, `${what}：没有对象 ${id}`);
    assert.equal(object.clipped ?? false, clipped, `${what}：${JSON.stringify(object)}`);
    assert.ok(near(object.bbox, boxes[i], 1.5), `${what}：${JSON.stringify(object)}`);
  }
}

/** 引擎把页面上的一块画成的 PNG（Base64）。 */
async function picture(page, rect = [0, 0, 300, 440], dpi = 144) {
  const region = await ask(page, 'render.region', { pageId: await pageId(page), rect, dpi });
  return region.png;
}

/** 第 1 页上这一点看到的颜色（0–255）：把它周围 2×2 pt 按 576 dpi 画出来，取中间的像素。 */
async function seenAt(page, [x, y]) {
  const png = await picture(page, [x - 1, y - 1, x + 1, y + 1], 576);
  return page.evaluate(async (png) => {
    const { data, width, height } = await window.__pixels(png);
    const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  }, png);
}

/** 这一点看到的是这个颜色。 */
async function assertSeen(page, point, rgb, what) {
  const seen = await seenAt(page, point);
  assert.ok(near(seen, rgb, 2), `${what}：${point} 应是 ${rgb}，看到 ${seen}`);
}

/** 两张画面里有一个颜色分量差超过 `tolerance` 的像素个数。 */
function differing(page, a, b, tolerance = 0) {
  return page.evaluate(
    async ([a, b, tolerance]) => {
      const first = await window.__pixels(a);
      const second = await window.__pixels(b);
      if (first.width !== second.width || first.height !== second.height) return -1;
      let count = 0;
      for (let i = 0; i < first.data.length; i += 4) {
        if ([0, 1, 2].some((c) => Math.abs(first.data[i + c] - second.data[i + c]) > tolerance)) {
          count += 1;
        }
      }
      return count;
    },
    [a, b, tolerance],
  );
}

/** 画面里不是白色的像素个数。 */
function inked(page, png) {
  return page.evaluate(async (png) => {
    const { data } = await window.__pixels(png);
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if ([0, 1, 2].some((c) => data[i + c] < 240)) count += 1;
    }
    return count;
  }, png);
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

async function screenshot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `clip-path-engine-${name}.png`) });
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

/** 第一次打开：剪切、移动、去掉剪切、撤销重做、保存。返回重开时要比的东西。 */
async function clipAndSave(page) {
  const base = await picture(page);
  const initial = outline(await objects(page));
  const listed = await objects(page);
  const block = find(listed, BLOCK);
  const title = find(listed, TITLE);
  const ids = [block, title];
  const blue = await seenAt(page, [240, 410]);
  const strip = await seenAt(page, [280, 395]);
  const titleLeft = [12, 408, 58, 422];
  const titleRight = [100, 409, 121, 420];
  const rightBefore = await picture(page, titleRight, 576);
  assert.ok((await inked(page, await picture(page, titleLeft, 288))) > 0);

  // 1. 画椭圆；形状不能同时是要剪切的对象
  const placed = await edit(
    page,
    'edit.insertShape',
    {
      pageId: await pageId(page),
      shape: 'ellipse',
      ...OVAL,
      style: {
        fill: { space: 'rgb', components: [1, 0, 0] },
        lineWidth: 1,
        dash: 'solid',
        opacity: 1,
      },
    },
    '画椭圆',
  );
  const oval = placed.compId;
  const doc = await engineDoc(page);
  const refused = await engineTry(page, 'edit.setClip', {
    docId: doc.docId,
    baseVersion: doc.version,
    ids: [block, oval],
    shape: oval,
  });
  assert.equal(refused.err?.code, INVALID_ARGUMENT, JSON.stringify(refused));
  assert.equal((await engineDoc(page)).version, doc.version);

  // 2. 用椭圆剪切色块和标题
  await edit(page, 'edit.setClip', { ids, shape: oval }, '剪切');
  assert.ok(!(await objects(page)).some((object) => object.id === oval), '椭圆从页面上拿走了');
  await assertObjects(
    page,
    ids,
    true,
    [
      [236, 396, 260, 424],
      [60, 410, 122, 420],
    ],
    '剪切后',
  );
  await assertSeen(page, [240, 410], blue, '椭圆里面的色块照旧');
  await assertSeen(page, [280, 410], [255, 255, 255], '椭圆外面的色块不见了');
  await assertSeen(page, [258, 422], [255, 255, 255], '椭圆外接矩形角上的不见了');
  await assertSeen(page, [280, 395], strip, '没选的黑条照旧');
  assert.equal(await inked(page, await picture(page, titleLeft, 288)), 0, '椭圆左边的标题不见了');
  assert.equal(
    await differing(page, rightBefore, await picture(page, titleRight, 576), 8),
    0,
    '椭圆里面的标题照旧',
  );
  await screenshot(page, 'clipped');

  // 3. 移动：剪切跟着走
  const [dx, dy] = MOVE;
  await edit(page, 'edit.transform', { ids, matrix: [1, 0, 0, 1, dx, dy] }, '移动');
  await assertObjects(
    page,
    ids,
    true,
    [
      [236 + dx, 396 + dy, 260 + dx, 424 + dy],
      [60 + dx, 410 + dy, 122 + dx, 420 + dy],
    ],
    '移动后',
  );
  await assertSeen(page, [230, 376], blue, '跟过来的色块');
  await assertSeen(page, [265, 372], [255, 255, 255], '剪切跟着走了');
  await assertSeen(page, [256, 410], [255, 255, 255], '原来的位置空了');
  const movedTitleLeft = [3, 381, 48, 389];
  assert.equal(await inked(page, await picture(page, movedTitleLeft, 288)), 0);
  const moved = await picture(page);
  const movedOutline = outline(await objects(page));

  // 4. 去掉剪切：整块、整行在新位置露出来
  await edit(page, 'edit.setClip', { ids, shape: null }, '去掉剪切');
  await assertObjects(
    page,
    ids,
    false,
    [BLOCK, TITLE].map(([, [l, b, r, t]]) => [l + dx, b + dy, r + dx, t + dy]),
    '去掉剪切后',
  );
  await assertSeen(page, [265, 372], blue, '藏着的色块露出来了');
  assert.ok((await inked(page, await picture(page, movedTitleLeft, 288))) > 0, '标题露全了');
  const restored = await picture(page);
  const restoredOutline = outline(await objects(page));
  await screenshot(page, 'removed');

  // 5. 撤销到头和打开时一样，全部重做回来
  const steps = 4;
  for (let i = 0; i < steps; i++) await edit(page, 'history.undo', {}, `第 ${i + 1} 次撤销`);
  assert.equal(await differing(page, base, await picture(page)), 0, '撤销到头');
  assert.deepEqual(outline(await objects(page)), initial);
  for (let i = 0; i < steps; i++) await edit(page, 'history.redo', {}, `第 ${i + 1} 次重做`);
  assert.equal(await differing(page, restored, await picture(page)), 0, '全部重做');
  assert.deepEqual(outline(await objects(page)), restoredOutline);

  // 6. 回到剪着的样子保存
  await edit(page, 'history.undo', {}, '撤销去掉剪切');
  assert.equal(await differing(page, moved, await picture(page)), 0, '回到剪着的样子');
  assert.deepEqual(outline(await objects(page)), movedOutline);
  const order = movedOutline.map((object) => object.id);
  const saved = await ask(page, 'doc.save', { mode: 'full' });
  assert.equal(saved.mode, 'full');
  return { moved, restored, at: ids.map((id) => order.indexOf(id)), blue };
}

/** 第二次打开：画面一样、还是剪着的，照样能去掉剪切。 */
async function reopenAndRemove(page, first) {
  assert.equal(await differing(page, first.moved, await picture(page)), 0, '重开的画面');
  const listed = await objects(page);
  const ids = first.at.map((z) => listed[z].id);
  const [dx, dy] = MOVE;
  await assertObjects(
    page,
    ids,
    true,
    [
      [236 + dx, 396 + dy, 260 + dx, 424 + dy],
      [60 + dx, 410 + dy, 122 + dx, 420 + dy],
    ],
    '重开后',
  );
  await edit(page, 'edit.setClip', { ids, shape: null }, '重开后去掉剪切');
  await assertSeen(page, [265, 372], first.blue, '重开后藏着的色块露出来了');
  assert.ok((await differing(page, first.restored, await picture(page), 16)) <= 20, '和保存前一样');
  await screenshot(page, 'reopened');
}

try {
  const first = await withApp(pdf, clipAndSave);
  await withApp(pdf, (page) => reopenAndRemove(page, first));
  console.log(JSON.stringify({ clipped: 2, removed: 2, reopened: true }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
