/**
 * 端到端：导出原图（《交互设计》6.16、《接口协议》12.3）。写到哪里用 MAGPDF_EXPORT_OUTPUT 指定，不弹系统对话框。
 *   1. 组件面板置入一张 JPEG（用界面的浏览器现编）→ 对象 > 导出原图… → 状态栏“已导出原图：原图.jpg（240 × 160
 *      像素）”，写出的文件和放进去的逐字节一样；
 *   2. 置入一张各像素不一样、带透明的 PNG → 导出原图 → 原图.png 和放进去的逐像素一样（透明的地方透明）；
 *   3. 把这张裁掉右半 → 再导出：还是整张，状态栏多一句“裁掉的部分也在里面”。导出不改文档。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/export-original.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import {
  cleanUp,
  clickMenu,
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
  vectorPdf,
  waitFor,
  watchStatus,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const PNG_SIZE = { width: 96, height: 64 };
/** 放进去的 PNG 第 (x, y) 个像素：颜色、不透明度都跟着位置变，挪一个像素就看得出来；左边一条全透明。 */
const pixelAt = (x, y) => [
  (x * 5) & 255,
  (y * 9) & 255,
  (x * 3 + y * 7) & 255,
  x < 8 ? 0 : (x * 2 + y) & 255,
];

/** 一张 RGBA 的 PNG，不带分辨率信息（引擎按 150 dpi 算）。 */
function encodePng({ width, height }, pixel) {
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
  header[9] = 6; // RGBA
  const rows = Buffer.concat(
    Array.from({ length: height }, (_, y) =>
      Buffer.from([0, ...Array.from({ length: width }, (_, x) => pixel(x, y)).flat()]),
    ),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 解开一张 8 位、不隔行的 PNG（灰度、RGB，带不带透明度都行）：宽、高，和每个像素的 RGBA。 */
function readPng(path) {
  const bytes = readFileSync(path);
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG', path);
  const data = [];
  let header;
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') header = body;
    if (type === 'IDAT') data.push(body);
    at += 12 + length;
  }
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  assert.deepEqual([header[8], header[12]], [8, 0], `${path}：8 位、不隔行`);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[header[9]];
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  const paeth = (a, b, c) => {
    const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const left = x >= channels ? out[at - channels] : 0;
      const up = y > 0 ? out[at - stride] : 0;
      const corner = x >= channels && y > 0 ? out[at - stride - channels] : 0;
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, corner)][filter];
      out[at] = (raw[y * (stride + 1) + 1 + x] + predicted) & 255;
    }
  }
  const pixel = (x, y) => {
    const v = out.subarray(y * stride + x * channels, y * stride + (x + 1) * channels);
    return channels < 3
      ? [v[0], v[0], v[0], channels === 2 ? v[1] : 255]
      : [v[0], v[1], v[2], channels === 4 ? v[3] : 255];
  };
  return { width, height, pixel };
}

/** 导出的和放进去的逐像素一样：不透明度相同，看得见的地方颜色也相同。 */
function assertSamePixels(path) {
  const found = readPng(path);
  assert.deepEqual([found.width, found.height], [PNG_SIZE.width, PNG_SIZE.height], path);
  for (let y = 0; y < found.height; y++) {
    for (let x = 0; x < found.width; x++) {
      const [want, got] = [pixelAt(x, y), found.pixel(x, y)];
      if (got[3] !== want[3] || (want[3] > 0 && got.some((v, i) => v !== want[i]))) {
        assert.fail(`(${x}, ${y}) 是 ${got}，应当是 ${want}`);
      }
    }
  }
}

/** 用界面的浏览器编一张 240×160 的 JPEG。 */
async function makeJpeg(page) {
  const base64 = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(240, 160);
    const context = canvas.getContext('2d');
    const gradient = context.createLinearGradient(0, 0, 240, 160);
    gradient.addColorStop(0, '#c81e0a');
    gradient.addColorStop(1, '#1e50c8');
    context.fillStyle = gradient;
    context.fillRect(0, 0, 240, 160);
    context.fillStyle = '#fff';
    context.font = '48px sans-serif';
    context.fillText('原图', 24, 90);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    return btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer())));
  });
  return Buffer.from(base64, 'base64');
}

/** 在组件面板里给“图片”选文件，点页面上 `at` 放下，等它成为第 `version` 版。 */
async function place(page, file, at, version) {
  const item = page
    .locator('.mg-comp-items li')
    .filter({ has: page.locator('.mg-comp-name', { hasText: /^图片$/ }) })
    .first();
  await item.locator('input[type="file"]').setInputFiles(file);
  const point = await pageToScreen(page, ...at);
  await page.mouse.click(point.x, point.y);
  await editSettled(page, version, `置入 ${file}`);
  await waitFor(
    '新放的图片被选中',
    () => documentState(page).then((state) => state.selection.length === 1),
    5_000,
  );
}

/** 对象 > 导出原图…，等状态栏写结果，应当是 `text`；文档不变。 */
async function exportOriginal(page, status, text) {
  const before = await documentState(page);
  const seen = (await status()).length;
  await clickMenu(page, '对象', '导出原图…');
  const result = await waitFor(
    `状态栏写“${text}”`,
    async () => (await status()).slice(seen).find((entry) => /^(已|没能)导出原图/.test(entry.text)),
    15_000,
  );
  assert.equal(result.text, text);
  assert.deepEqual(await documentState(page), before, '导出原图不改文档');
}

const work = mkdtempSync(join(tmpdir(), 'magpdf-original-e2e-'));
const pdf = join(work, '单页.pdf');
writeFileSync(pdf, vectorPdf({ width: 150, height: 100 }, ['0 0 10 10 re f']), 'latin1');
const jpegFile = join(work, '照片.jpg');
const pngFile = join(work, '图标.png');
writeFileSync(pngFile, encodePng(PNG_SIZE, pixelAt));
const output = join(work, '原图');
const summary = {};

const { app, port, scratch } = await launchApp(appBin, [pdf], {
  env: { MAGPDF_EXPORT_OUTPUT: output },
});
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await snapOff(page);
  await tilesSettled(page, 1);
  await parkMouse(page);
  const status = await watchStatus(page);

  // 1. JPEG：原样取出来，逐字节一样
  const jpeg = await makeJpeg(page);
  writeFileSync(jpegFile, jpeg);
  await place(page, jpegFile, [40, 40], 1);
  await exportOriginal(page, status, '已导出原图：原图.jpg（240 × 160 像素）');
  assert.ok(readFileSync(`${output}.jpg`).equals(jpeg), '导出的 JPEG 和放进去的不一样');
  summary.jpegBytes = jpeg.length;

  // 2. 带透明的 PNG：逐像素一样
  await place(page, pngFile, [40, 160], 2);
  const [selected] = (await documentState(page)).selection;
  const size = `${PNG_SIZE.width} × ${PNG_SIZE.height} 像素`;
  await exportOriginal(page, status, `已导出原图：原图.png（${size}）`);
  assertSamePixels(`${output}.png`);

  // 3. 裁掉右半：导出的还是整张
  // 删掉上一步写的那个（主进程不肯悄悄盖掉补扩展名才撞上的文件）。不用 rmSync：Node 24.11 在 Windows 上对中文名
  // 不报错也不删
  unlinkSync(`${output}.png`);
  const doc = await engineDoc(page);
  await engineRequest(page, 'edit.cropImage', {
    docId: doc.docId,
    baseVersion: doc.version,
    id: Number(selected.split('-')[1]),
    rect: [0, 0, 0.5, 1],
  });
  await editSettled(page, 3, '裁剪');
  await exportOriginal(page, status, `已导出原图：原图.png（${size}），裁掉的部分也在里面`);
  assertSamePixels(`${output}.png`);

  await page.screenshot({ path: join(shots, 'export-original.png') });
  summary.ok = true;
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(500);
  await cleanUp(scratch);
  await cleanUp(work);
  console.log(JSON.stringify(summary));
}
