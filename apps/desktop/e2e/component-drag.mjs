/**
 * 从组件面板往页面上拖（《交互设计》4.1）：真引擎、Playwright 的鼠标。打开两份文件：自己拼的三页单证（第 1 页有一个
 * 黑方块供吸附、第 3 页转了 90°）和加密单证（第 1 页连添加都不行）。走一遍：
 *
 * - 停在能拖的卡片上是张开的手；拖着时面板、画布灰底、页面、标尺、菜单栏上都是抓紧的手；连添加都不行的页上是禁止，
 *   松手不放。
 * - 组件定义里的每一种各拖一次：松手前预览的位置、大小和放下以后对象列表里的框对得上（差 ≤ 0.5 pt），画面上的字迹
 *   对得上；方向键马上能挪；撤销一步拿掉。
 * - 50%、100%、200% 和转 90° 的页上同样对得上；拖着滚轮翻到第 2 页放下；靠着页边推进页里；吸附到别的对象的边、
 *   中线（画对齐线），按着 Ctrl 不吸。
 * - Esc、右键、松在面板上、松在灰底上：什么也不放，什么也不留下。
 * - 图片、印章、签名拖到页上以后选文件（Playwright 接住，不弹系统对话框），中心在松手处；拖得超过浏览器许弹的时间时
 *   松手处出“选择图片…”按钮。
 * - 松手到新画面出来之间预览一直在（录下每一帧画面来看）。
 * - 5000 个对象的图纸上拖动时每一帧的耗时（只量、打印，不当断言；要有 tests/out/perf/drawing-5000-objects.pdf）。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/component-drag.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成两行 JSON（拖放、图纸上的耗时各一行），截图存到 tests/out/e2e/component-drag-*.png。测试窗口不抢焦点，不动真实的鼠标键盘和剪贴板。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import {
  canvasIdle,
  cleanUp,
  connect,
  documentState,
  editSettled,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  screenToPage,
  sleep,
  snapOff,
  tilesSettled,
  viewPageAt,
  waitFor,
  watchStatus,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const shot = (name) => join(shots, `component-drag-${name}.png`);

// 组件种类和卡片上的名字从定义里取，不手写数目（Node 24 能直接引 .ts）
const source = (path) => import(pathToFileURL(join(repo, path)).href);
const { COMPONENT_DEFS } = await source('packages/protocol/src/generated/componentDefs.ts');
const { zhCN } = await source('packages/editor/src/i18n/zh-CN.ts');
const KINDS = COMPONENT_DEFS.map((def) => def.kind);
const NAMES = zhCN.components.items;

const work = mkdtempSync(join(tmpdir(), 'magpdf-component-drag-'));
const MAIN = { name: '拖放单证.pdf', path: join(work, '拖放单证.pdf') };
const LOCKED = { name: '加密单证.pdf', path: join(work, '加密单证.pdf') };

const leaf = (contents, extra = '') =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << >> ${extra}` +
  `/Contents ${contents} 0 R >>`;

// 第 1 页的黑方块在页面坐标里是 (250, 100) 起 80×50
writeFileSync(
  MAIN.path,
  buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>',
    leaf(4),
    streamObject('', '0 0 0 rg 250 450 80 50 re f'),
    leaf(6),
    streamObject('', '0.6 0.6 0.6 rg 20 20 10 10 re f'),
    leaf(8, '/Rotate 90 '),
    streamObject('', '0.6 0.6 0.6 rg 20 20 10 10 re f'),
  ]),
);
// 同 read-only.mjs：加密以后第 1 页的内容组补不了资源，只能查看
const lockedLeaf = (contents, resources) =>
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << ${resources} >> ` +
  `/Contents ${contents} 0 R >>`;
const font = (name) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} >>`;
writeFileSync(
  LOCKED.path,
  buildPdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [5 0 R 8 0 R] /Count 2 >>',
      font('Courier-Bold'),
      font('Helvetica'),
      lockedLeaf(6, '/Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Fm 7 0 R >>'),
      streamObject('', 'BT /F2 14 Tf 20 180 Td (Title) Tj ET /Fm Do'),
      streamObject(
        '/Type /XObject /Subtype /Form /BBox [0 0 200 150]',
        'BT /F1 30 Tf 20 100 Td (Form) Tj ET 1 0 0 rg 20 20 60 60 re f',
      ),
      lockedLeaf(9, '/Font << /F2 4 0 R >>'),
      streamObject('', 'BT /F2 14 Tf 20 180 Td (Plain) Tj ET 0 0 1 rg 20 20 40 40 re f'),
    ],
    { handler: 'rc4-128' },
  ),
);

/** 一张纯色 PNG。 */
function solidPng(width, height, color) {
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(color, 1 + x * 3);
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
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG = { name: '红章.png', mimeType: 'image/png', buffer: solidPng(300, 150, [200, 20, 20]) };

/** 组件面板里名字是 `name` 的卡片（“最近使用”里可能也有一张，取第一张）。 */
const card = (page, name) =>
  page
    .locator('.mg-comp-item:not([disabled])', {
      has: page.locator('.mg-comp-name', { hasText: new RegExp(`^${name}$`) }),
    })
    .first();

/** 画布上现在画着的跟手预览（页面坐标）；没有是 null。 */
const preview = (page) => page.evaluate(() => window.__magpdf.controller().carriedPreview);

const waitPreview = (page, what) => waitFor(`${what}：预览出来`, () => preview(page), 10_000);

/** 拖着时的样子：拿着哪一种、窗口的类、小牌出没出。 */
const carryState = (page) =>
  page.evaluate(() => ({
    carrying: window.__magpdf.store.getState().carrying,
    classes: [...document.documentElement.classList].filter((name) => name.startsWith('mg-carry')),
    tag: document.querySelector('.mg-carry-tag')
      ? !document.querySelector('.mg-carry-tag').hidden
      : null,
  }));

/** 窗口里这一点的光标。 */
const cursorAt = (page, point) =>
  page.evaluate(
    ([x, y]) => getComputedStyle(document.elementFromPoint(x, y)).cursor,
    [point.x, point.y],
  );

/** 在卡片上按下。 */
async function grab(page, name) {
  await card(page, name).hover();
  await page.mouse.down();
}

const moveTo = (page, point, steps = 4) => page.mouse.move(point.x, point.y, { steps });

/** 活动文档的版本号、第 `index` 页的对象、选中的对象。 */
const doc = (page, index = 0) =>
  page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const { snapshot, selection } = state.documents[state.activeDocumentId];
    return {
      version: snapshot.version,
      objects: snapshot.pages[index].objects.length,
      selected: snapshot.pages[index].objects.find((o) => o.id === selection[0]) ?? null,
    };
  }, index);

/** 松手以后等放下的东西：版本号加一、重画完、它被选中。 */
async function placed(page, before, what, index = 0) {
  await editSettled(page, before + 1, what);
  return waitFor(`${what}：新对象被选中`, async () => (await doc(page, index)).selected, 10_000);
}

/** 撤销，等回到上一版。 */
async function undo(page, version, what) {
  await page.keyboard.press('Control+z');
  await editSettled(page, version, `${what}撤销`);
}

/** 页面坐标里的框在窗口里（CSS 像素），四周多量一个像素（贴着框边的线也算上）。 */
async function screenRect(page, rect, index = 0) {
  const at = await pageToScreen(page, rect.x, rect.y, index);
  return {
    x: at.x - 1,
    y: at.y - 1,
    width: rect.width * at.scale + 2,
    height: rect.height * at.scale + 2,
  };
}

/**
 * 截图 PNG 里 `region` 这一块的字迹：有墨（离纸白三分之一以上）的范围、按覆盖度加权的重心、覆盖度总和。强调色
 * （预览外面那一圈、选框）不算。
 */
function inkOf(page, png, region) {
  return page.evaluate(
    async ([base64, region]) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const left = Math.max(0, Math.floor(region.x));
      const top = Math.max(0, Math.floor(region.y));
      const width = Math.min(bitmap.width, Math.ceil(region.x + region.width)) - left;
      const height = Math.min(bitmap.height, Math.ceil(region.y + region.height)) - top;
      const { data } = context.getImageData(left, top, width, height);
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -1;
      let y1 = -1;
      let mass = 0;
      let sumX = 0;
      let sumY = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          if (data[i + 2] > data[i] + 60) continue;
          const cover = 1 - Math.min(data[i], data[i + 1], data[i + 2]) / 255;
          mass += cover;
          sumX += cover * (x + 0.5);
          sumY += cover * (y + 0.5);
          if (cover >= 0.35) {
            x0 = Math.min(x0, x);
            x1 = Math.max(x1, x);
            y0 = Math.min(y0, y);
            y1 = Math.max(y1, y);
          }
        }
      }
      return {
        ink:
          x1 < 0
            ? null
            : { left: left + x0, top: top + y0, right: left + x1 + 1, bottom: top + y1 + 1 },
        centroid: mass > 0 ? { x: left + sumX / mass, y: top + sumY / mass } : null,
        mass,
      };
    },
    [png.toString('base64'), region],
  );
}

/** 整窗口截图（一个像素对应一个 CSS 像素）里这一块的字迹，带着那张截图。 */
async function ink(page, region) {
  const png = await page.screenshot({ scale: 'css' });
  return { ...(await inkOf(page, png, region)), png };
}

const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;

function assertSameRect(expected, actual, what, tolerance = 0.5) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      near(expected[key], actual[key], tolerance),
      `${what}：${key} 预览 ${expected[key].toFixed(2)}、放下 ${actual[key].toFixed(2)}`,
    );
  }
}

/**
 * 把组件拖到第 `index` 页的 `point`（页面坐标）松手，返回松手前的预览框、放下的对象。`check` 时还比画面上的字迹：
 * 松手前预览里的和放下以后渲染出来的。
 */
async function dragComponent(page, kind, point, index = 0, check = false) {
  const before = await doc(page, index);
  await grab(page, NAMES[kind]);
  await moveTo(page, await pageToScreen(page, point.x, point.y, index));
  const shown = await waitPreview(page, NAMES[kind]);
  assert.equal(shown.page, index, `${kind}：预览在第 ${index + 1} 页`);
  let region;
  let previewInk;
  if (check) {
    region = await screenRect(page, shown.rect, index);
    previewInk = await ink(page, region);
  }
  await page.mouse.up();
  const object = await placed(page, before.version, `拖 ${NAMES[kind]}`, index);
  assert.equal(object.component?.kind, kind);
  assertSameRect(shown.rect, object.bbox, NAMES[kind]);
  if (check) {
    // 选框、控制点画在上面：取消选择再看画出来的样子
    await page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      state.setSelection(state.activeDocumentId, []);
    });
    await parkMouse(page);
    await canvasIdle(page);
    const drawnInk = await ink(page, region);
    compareInk(previewInk, drawnInk, NAMES[kind]);
    await page.evaluate((id) => {
      const state = window.__magpdf.store.getState();
      state.setSelection(state.activeDocumentId, [id]);
    }, object.id);
  }
  return { rect: shown.rect, object, version: before.version + 1 };
}

/** 两张截图里同一块的字迹对得上：有墨的范围、重心。对不上时两张截图存下来。 */
function compareInk(previewInk, drawnInk, what) {
  try {
    assertSameInk(previewInk, drawnInk, what);
  } catch (error) {
    writeFileSync(shot('mismatch-preview'), previewInk.png);
    writeFileSync(shot('mismatch-placed'), drawnInk.png);
    console.error(
      JSON.stringify({ preview: { ...previewInk, png: 0 }, placed: { ...drawnInk, png: 0 } }),
    );
    throw error;
  }
}

function assertSameInk(previewInk, drawnInk, what) {
  assert.ok(previewInk.ink && drawnInk.ink, `${what}：预览和放下以后都画出了东西`);
  for (const key of ['left', 'top', 'right', 'bottom']) {
    assert.ok(
      near(previewInk.ink[key], drawnInk.ink[key], 2),
      `${what}：字迹的 ${key} 预览 ${previewInk.ink[key]}、放下 ${drawnInk.ink[key]}`,
    );
  }
  for (const key of ['x', 'y']) {
    assert.ok(
      near(previewInk.centroid[key], drawnInk.centroid[key], 1),
      `${what}：字迹重心 ${key} 预览 ${previewInk.centroid[key].toFixed(2)}、放下 ${drawnInk.centroid[key].toFixed(2)}`,
    );
  }
}

/** 录下松手前后画面的每一帧，量 `region`（CSS 像素）里的字迹；返回各帧的覆盖度总和。 */
async function recordFrames(page, region, release) {
  const session = await page.context().newCDPSession(page);
  const frames = [];
  session.on('Page.screencastFrame', ({ data, sessionId }) => {
    frames.push(data);
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
  });
  await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  await waitFor('录屏出第一帧', () => frames.length > 0, 5_000);
  await release();
  await sleep(300);
  await session.send('Page.stopScreencast');
  await session.detach();
  const ratio = await page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    return bitmap.width / window.innerWidth;
  }, frames[0]);
  const scaled = Object.fromEntries(Object.entries(region).map(([k, v]) => [k, v * ratio]));
  const masses = [];
  for (const data of frames) {
    masses.push((await inkOf(page, Buffer.from(data, 'base64'), scaled)).mass);
  }
  return masses;
}

function assertNeverBlank(masses, what) {
  const last = masses.at(-1);
  assert.ok(last > 0, `${what}：最后一帧有东西`);
  const least = Math.min(...masses);
  assert.ok(
    least > last * 0.5,
    `${what}：有一帧空了（各帧字迹 ${masses.map((m) => m.toFixed(0)).join(', ')}）`,
  );
}

/** 选文件框由 Playwright 接住（不弹系统对话框）：`release` 之后把文件交给它。 */
async function chooseAfter(page, release, file) {
  const chooser = page.waitForEvent('filechooser', { timeout: 5_000 });
  await release();
  const found = await chooser;
  if (file) await found.setFiles(file);
}

const result = {};
const { app, port, scratch } = await launchApp(appBin, [LOCKED.path, MAIN.path]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await snapOff(page);
  await tilesSettled(page, 1);
  await parkMouse(page);
  await viewPageAt(page, 1, { x: 200, y: 300 });
  const statuses = await watchStatus(page);

  // 1. 停在卡片上是张开的手；骑缝章不能拖，还是手指
  await card(page, NAMES.code128).hover();
  assert.equal(
    await card(page, NAMES.code128).evaluate((el) => getComputedStyle(el).cursor),
    'grab',
  );
  assert.equal(
    await card(page, NAMES.seamseal).evaluate((el) => getComputedStyle(el).cursor),
    'pointer',
  );

  // 2. 拖着时哪里都是抓紧的手；页面外是小牌，页面上换成预览
  const overlay = await page.locator('.mg-canvas-overlay').boundingBox();
  const pageLeft = (await pageToScreen(page, 0, 300)).x;
  assert.ok(pageLeft - overlay.x > 40, '页面两边要露出灰底');
  const center = async (selector) => {
    const box = await page.locator(selector).first().boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const spots = {
    panel: await center('.mg-components-panel .mg-comp-heading'),
    grey: { x: overlay.x + 30, y: overlay.y + overlay.height / 2 },
    page: await pageToScreen(page, 200, 350),
    ruler: { x: overlay.x + 200, y: overlay.y + 6 },
    menubar: await center('.mg-menubar'),
    status: await center('.mg-status'),
  };
  await grab(page, NAMES.qr);
  const seen = {};
  for (const [name, point] of Object.entries(spots)) {
    await moveTo(page, point);
    seen[name] = await cursorAt(page, point);
  }
  assert.deepEqual(seen, Object.fromEntries(Object.keys(spots).map((name) => [name, 'grabbing'])));
  await moveTo(page, spots.grey);
  assert.deepEqual(await carryState(page), {
    carrying: 'qr',
    classes: ['mg-carrying'],
    tag: true,
  });
  await page.screenshot({ path: shot('grey') });
  await moveTo(page, spots.page);
  await waitPreview(page, 'QR 码');
  assert.equal((await carryState(page)).tag, false, '页面上收起小牌');
  await page.screenshot({ path: shot('preview-qr') });
  // Esc 放弃：什么也不放，什么也不留下
  const untouched = await doc(page);
  await page.keyboard.press('Escape');
  assert.deepEqual(await carryState(page), { carrying: null, classes: [], tag: null });
  assert.equal(await preview(page), null);
  await page.mouse.up();
  await sleep(300);
  assert.deepEqual(await doc(page), untouched);

  // 3. 右键、松在面板上：不放、不说话；松在灰底上：说一声
  await grab(page, NAMES.text);
  await moveTo(page, spots.page);
  await waitPreview(page, '文本');
  await page.mouse.down({ button: 'right' });
  await page.mouse.up({ button: 'right' });
  assert.deepEqual(await carryState(page), { carrying: null, classes: [], tag: null });
  await page.mouse.up();
  assert.equal(await page.locator('.mg-context-menu, .mg-canvas-menu').count(), 0, '不弹右键菜单');
  const said = (await statuses()).length;
  await grab(page, NAMES.text);
  await moveTo(page, spots.page);
  await moveTo(page, spots.panel);
  await page.mouse.up();
  await sleep(200);
  assert.equal((await statuses()).length, said, '松在面板上什么也不说');
  await grab(page, NAMES.text);
  await moveTo(page, spots.grey);
  await page.mouse.up();
  await waitFor(
    '状态栏说没有放下',
    async () => (await statuses()).at(-1)?.text === zhCN.components.notDropped,
    5_000,
  );
  await sleep(300);
  assert.deepEqual(await doc(page), untouched);
  assert.equal(
    await page.evaluate(() => window.__magpdf.store.getState().placing),
    null,
    '拖过以后不进放置状态',
  );

  // 4. 每一种组件各拖一次：预览和放下的框、字迹对得上；撤销一步拿掉
  const sizes = {};
  for (const kind of KINDS) {
    await viewPageAt(page, 1, { x: 200, y: 300 });
    const dropped = await dragComponent(page, kind, { x: 200, y: 350 }, 0, true);
    // 序号组件：预览按 1、1 画，放下的宽应当一样（上面已经按 0.5 pt 比过），记下来
    sizes[kind] = {
      preview: [+dropped.rect.width.toFixed(2), +dropped.rect.height.toFixed(2)],
      placed: [+dropped.object.bbox.width.toFixed(2), +dropped.object.bbox.height.toFixed(2)],
    };
    if (kind === KINDS[0]) {
      // 放下以后焦点在画布上：方向键马上挪得动
      await page.keyboard.press('ArrowRight');
      await editSettled(page, dropped.version + 1, '方向键微移');
      await undo(page, dropped.version + 2, '微移');
      await undo(page, dropped.version + 3, NAMES[kind]);
    } else {
      await undo(page, dropped.version + 1, NAMES[kind]);
    }
    assert.equal((await doc(page)).objects, untouched.objects, `撤销以后 ${kind} 没了`);
    if (['text', 'textstamp', 'amountwords'].includes(kind)) {
      await grab(page, NAMES[kind]);
      await moveTo(page, await pageToScreen(page, 200, 350));
      await waitPreview(page, NAMES[kind]);
      await page.screenshot({ path: shot(`preview-${kind}`) });
      await page.keyboard.press('Escape');
      await page.mouse.up();
    }
  }
  result.kinds = KINDS.length;
  result.sizes = sizes;

  // 5. 50%、200%，和转了 90° 的第 3 页
  for (const zoom of [0.5, 2]) {
    await viewPageAt(page, zoom, { x: 200, y: 300 });
    const dropped = await dragComponent(page, 'qr', { x: 180, y: 320 }, 0, true);
    await undo(page, dropped.version + 1, `${zoom * 100}% 上的 QR 码`);
  }
  for (const kind of ['code128', 'text']) {
    await viewPageAt(page, 1, { x: 300, y: 200 }, 2);
    const dropped = await dragComponent(page, kind, { x: 300, y: 200 }, 2, true);
    await page.screenshot({ path: shot(`rotated-${kind}`) });
    await undo(page, dropped.version + 1, `转页上的 ${kind}`);
  }

  // 6. 拖着滚轮翻到第 2 页放下；按着 Ctrl 滚轮缩放
  await viewPageAt(page, 1, { x: 200, y: 450 });
  const start = await doc(page, 1);
  await grab(page, NAMES.code128);
  const pointer = await pageToScreen(page, 200, 500);
  await moveTo(page, pointer);
  await waitPreview(page, 'Code 128');
  for (let i = 0; i < 10 && (await preview(page))?.page !== 1; i++) {
    await page.mouse.wheel(0, 120);
    await sleep(100);
  }
  assert.equal((await preview(page))?.page, 1, '滚到第 2 页');
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await sleep(100);
  const zoomed = await waitPreview(page, '缩放以后');
  const under = await screenToPage(page, pointer.x, pointer.y, zoomed.page);
  assert.ok(
    near(zoomed.rect.x + zoomed.rect.width / 2, under.x, 0.8) &&
      near(zoomed.rect.y + zoomed.rect.height / 2, under.y, 0.8),
    '缩放以后预览还在指针正中',
  );
  await page.mouse.up();
  const onSecond = await placed(page, start.version, '滚到第 2 页放下', zoomed.page);
  assertSameRect(zoomed.rect, onSecond.bbox, '第 2 页');
  await undo(page, start.version + 2, '第 2 页');

  // 7. 靠着页边：整个推进页里
  await viewPageAt(page, 1, { x: 200, y: 300 });
  const beforeEdge = await doc(page);
  await grab(page, NAMES.code128);
  await moveTo(page, await pageToScreen(page, 2, 300));
  const pushed = await waitPreview(page, '靠边');
  assert.ok(near(pushed.rect.x, 0, 0.01), `推进页里：${JSON.stringify(pushed.rect)}`);
  await page.mouse.up();
  const edge = await placed(page, beforeEdge.version, '靠边放下');
  assertSameRect(pushed.rect, edge.bbox, '靠边');
  await undo(page, beforeEdge.version + 2, '靠边');

  // 8. 吸附到黑方块的下边、中线（画对齐线），按着 Ctrl 不吸
  await page.evaluate(() => window.__magpdf.store.getState().setViewAids({ snap: true }));
  await viewPageAt(page, 1, { x: 200, y: 300 });
  await grab(page, NAMES.qr);
  await moveTo(page, await pageToScreen(page, 100, 300));
  const size = (await waitPreview(page, '吸附')).rect;
  // 上边离黑方块下边（150）1.5 pt
  await moveTo(page, await pageToScreen(page, 100, 151.5 + size.height / 2));
  assert.ok(near((await preview(page)).rect.y, 150, 0.01), '吸到下边上');
  await page.screenshot({ path: shot('snap') });
  const guide = await pageToScreen(page, 0, 150);
  const gap = {
    x: (await pageToScreen(page, 100 + size.width / 2 + 4, 0)).x,
    y: guide.y - 2,
    width: ((250 - (100 + size.width / 2) - 8) * 96) / 72,
    height: 4,
  };
  assert.ok((await magentaPixels(page, gap)) > gap.width / 2, '画出了对齐线');
  await page.keyboard.down('Control');
  assert.ok(near((await preview(page)).rect.y, 151.5, 0.8), '按着 Ctrl 不吸');
  await page.keyboard.up('Control');
  assert.ok(near((await preview(page)).rect.y, 150, 0.01), '放开 Ctrl 又吸');
  // 框的中线离黑方块中线（125）1.5 pt
  await moveTo(page, await pageToScreen(page, 100, 126.5));
  const centered = (await preview(page)).rect;
  assert.ok(near(centered.y + centered.height / 2, 125, 0.01), '吸到中线上');
  const beforeSnap = await doc(page);
  await page.mouse.up();
  const snapped = await placed(page, beforeSnap.version, '吸附放下');
  assertSameRect(centered, snapped.bbox, '吸附');
  await undo(page, beforeSnap.version + 2, '吸附');
  await page.evaluate(() => window.__magpdf.store.getState().setViewAids({ snap: false }));

  // 9. 松手到新画面出来之间预览一直在
  await viewPageAt(page, 1, { x: 200, y: 300 });
  const frames = {};
  for (const kind of ['code128', 'amountwords']) {
    const before = await doc(page);
    await grab(page, NAMES[kind]);
    await moveTo(page, await pageToScreen(page, 200, 350));
    const rect = (await waitPreview(page, kind)).rect;
    const region = await screenRect(page, rect);
    const masses = await recordFrames(page, region, async () => {
      await page.mouse.up();
      await placed(page, before.version, `录屏放 ${kind}`);
    });
    assertNeverBlank(masses, kind);
    frames[kind] = masses.length;
    await undo(page, before.version + 2, kind);
  }

  // 10. 图片、印章、签名：拖到页上选文件，中心在松手处
  const release = { x: 200, y: 350 };
  for (const [kind, width] of [
    ['image', 144],
    ['seal', (40 * 72) / 25.4],
    ['signature', (30 * 72) / 25.4],
  ]) {
    const before = await doc(page);
    await grab(page, NAMES[kind]);
    await moveTo(page, await pageToScreen(page, release.x, release.y));
    const box = await waitPreview(page, kind);
    assert.ok(near(box.rect.x + box.rect.width / 2, release.x, 0.8), `${kind}：虚线框在指针上`);
    if (kind === 'seal') await page.screenshot({ path: shot('preview-seal') });
    await chooseAfter(page, () => page.mouse.up(), PNG);
    const object = await placed(page, before.version, `拖 ${kind}`);
    const { x, y, width: w, height: h } = object.bbox;
    assert.ok(
      near(x + w / 2, release.x, 0.8) && near(y + h / 2, release.y, 0.8),
      `${kind}：中心在松手处 ${JSON.stringify(object.bbox)}`,
    );
    assert.ok(near(w, width, 0.5) && near(h, width / 2, 0.5), `${kind}：大小照引擎的规矩`);
    await undo(page, before.version + 2, kind);
  }
  // 选文件框里取消：什么也不放
  const beforeCancel = await doc(page);
  await grab(page, NAMES.seal);
  await moveTo(page, await pageToScreen(page, release.x, release.y));
  await chooseAfter(page, () => page.mouse.up(), null);
  await sleep(500);
  assert.deepEqual(await doc(page), beforeCancel);

  // 拖得久了（超过浏览器许弹选图框的几秒）：松手处放按钮，点它再选
  await grab(page, NAMES.seal);
  await moveTo(page, await pageToScreen(page, release.x, release.y));
  await sleep(5_500);
  await page.mouse.up();
  const button = page.locator('.mg-canvas-pick');
  await button.waitFor({ timeout: 2_000 });
  const spot = await button.boundingBox();
  const expected = await pageToScreen(page, release.x, release.y);
  assert.ok(
    near(spot.x + spot.width / 2, expected.x, 2) && near(spot.y + spot.height / 2, expected.y, 2),
    '按钮在松手处',
  );
  await page.screenshot({ path: shot('pick-button') });
  await chooseAfter(page, () => button.click(), PNG);
  const late = (await placed(page, beforeCancel.version, '点按钮选图')).bbox;
  assert.ok(near(late.x + late.width / 2, release.x, 0.8), '放在松手处');
  await undo(page, beforeCancel.version + 2, '按钮放下的印章');

  // 11. 只能查看的页：禁止的光标、说原因、松手不放；能加的第 2 页照常
  await page.locator('.dv-tab', { hasText: '加密单证' }).click();
  await waitFor(
    '切到加密单证',
    () =>
      page.evaluate((name) => {
        const state = window.__magpdf.store.getState();
        return state.documents[state.activeDocumentId].snapshot.name === name;
      }, LOCKED.name),
    5_000,
  );
  await viewPageAt(page, 1, { x: 100, y: 100 });
  const locked = await doc(page);
  await grab(page, NAMES.text);
  const onLocked = await pageToScreen(page, 100, 100);
  await moveTo(page, onLocked);
  await waitFor(
    '光标换成禁止',
    async () => (await cursorAt(page, onLocked)) === 'not-allowed',
    5_000,
  );
  assert.equal(await preview(page), null);
  assert.match((await statuses()).at(-1).text, /^第 1 页：/);
  await page.screenshot({ path: shot('blocked') });
  // 挪开以后状态栏上的原因收掉，回来又说
  const refusal = () =>
    page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);
  await moveTo(page, spots.grey);
  assert.equal(await refusal(), null, '挪开以后不再说第 1 页的事');
  await moveTo(page, onLocked);
  assert.match(await refusal(), /^第 1 页：/);
  await page.mouse.up();
  await sleep(300);
  assert.deepEqual(await doc(page), locked);
  await viewPageAt(page, 1, { x: 100, y: 100 }, 1);
  await grab(page, NAMES.text);
  const onPlain = await pageToScreen(page, 100, 100, 1);
  await moveTo(page, onPlain);
  await waitPreview(page, '第 2 页');
  assert.equal(await cursorAt(page, onPlain), 'grabbing');
  await page.keyboard.press('Escape');
  await page.mouse.up();

  // 12. 浅色界面、大字号下的小牌和框
  await page.locator('.dv-tab', { hasText: '拖放单证' }).click();
  await canvasIdle(page);
  await viewPageAt(page, 1, { x: 200, y: 300 });
  for (const [theme, fontSize] of [
    ['light', 'large'],
    ['dark-4', 'standard'],
  ]) {
    await page.evaluate(
      ([theme, fontSize]) => {
        const state = window.__magpdf.store.getState();
        state.previewTheme(theme);
        state.previewFontSize(fontSize);
      },
      [theme, fontSize],
    );
    await grab(page, NAMES.blno);
    await moveTo(page, { x: overlay.x + 30, y: overlay.y + overlay.height / 2 });
    await page.screenshot({ path: shot(`${theme}-tag`) });
    await moveTo(page, await pageToScreen(page, 200, 350));
    await waitPreview(page, theme);
    await page.screenshot({ path: shot(`${theme}-preview`) });
    await page.keyboard.press('Escape');
    await page.mouse.up();
  }
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.previewTheme(null);
    state.previewFontSize(null);
  });
  result.frames = frames;
  console.log(JSON.stringify(result));
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true });
}

// 13. 5000 个对象的图纸上拖动时每一帧的耗时（另开一个程序）
const perfPdf = join(repo, 'tests/out/perf/drawing-5000-objects.pdf');
if (existsSync(perfPdf)) console.log(JSON.stringify(await measureDrag(perfPdf)));
else console.log(JSON.stringify({ perf: `没有 ${perfPdf}，没量` }));

/** 量拖着组件在对象很多的一页上来回时：帧间隔、画一帧的脚本时间（开着吸附）。 */
async function measureDrag(path) {
  const launched = await launchApp(appBin, [path]);
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(launched.port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    const measures = {};
    for (const snap of [true, false]) {
      await page.evaluate((snap) => window.__magpdf.store.getState().setViewAids({ snap }), snap);
      await grab(page, NAMES.code128);
      const area = await page.locator('.mg-canvas-overlay').boundingBox();
      const at = (t) => ({
        x: area.x + area.width * (0.5 + 0.35 * Math.sin(t * 2.3)),
        y: area.y + area.height * (0.5 + 0.35 * Math.sin(t * 3.1)),
      });
      await moveTo(page, at(0));
      await waitPreview(page, '图纸上');
      await page.evaluate(() => {
        const { store } = window.__magpdf;
        if (!store.getState().showFrameStats) store.getState().toggleFrameStats();
        window.__magpdf.controller().stats.reset();
      });
      const started = performance.now();
      let moves = 0;
      while (performance.now() - started < 3_000) {
        const point = at(moves++ / 60);
        await page.mouse.move(point.x, point.y);
      }
      const stats = await page.evaluate(() => {
        const stats = window.__magpdf.controller().stats.summary();
        const state = window.__magpdf.store.getState();
        if (state.showFrameStats) state.toggleFrameStats();
        return stats;
      });
      await page.keyboard.press('Escape');
      await page.mouse.up();
      measures[snap ? '吸附开着' : '吸附关着'] = {
        frames: stats.samples,
        intervalP50: +stats.intervalP50.toFixed(1),
        intervalP95: +stats.intervalP95.toFixed(1),
        scriptP50: +stats.workP50.toFixed(2),
        scriptP95: +stats.workP95.toFixed(2),
        scriptMax: +stats.workMax.toFixed(2),
        moves,
      };
    }
    return { perf: measures, objects: (await documentState(page)).objects };
  } finally {
    await browser?.close().catch(() => undefined);
    launched.app.kill();
    await sleep(200);
    await cleanUp(launched.scratch);
  }
}

/** 截图里这一块有多少个洋红的像素（对齐线的颜色 #e6007e）。 */
async function magentaPixels(page, region) {
  const png = await page.screenshot({ scale: 'css' });
  return page.evaluate(
    async ([base64, region]) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const { data } = context.getImageData(
        Math.floor(region.x),
        Math.floor(region.y),
        Math.ceil(region.width),
        Math.ceil(region.height),
      );
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 150 && data[i + 1] < 120 && data[i + 2] > 60) count++;
      }
      return count;
    },
    [png.toString('base64'), region],
  );
}
