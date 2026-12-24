/**
 * 提取印章（方案 11.6、《用户手册》9.3、《交互设计》6.11）：在真的桌面程序（WebView2、真引擎、真 CSP）里，把印章库对话框里的
 * 「提取印章…」、「提取印章」对话框（来源、框、预览、颜色、强度、去杂点、颜色处理、名称、存入）、引擎的 `render.region`、
 * 印章库的落盘、置入和骑缝章的印章列表连起来跑一遍。样本（照片、扫描件 PDF、带 EXIF 方向的 JPEG、出错的文件）都由脚本自己造：
 * 图在页面里用画布画（固定的伪随机数），连同“每个像素有没有章、有没有黑字”的真值一起记在页面里；提取出来、存进库里的 PNG
 * 读出来，按真值比（对准、方向、留下多少、多出多少、黑字的痕迹、颜色）。
 *
 * 分几次起程序（每次一份新的数据目录；`MAGPDF_E2E_ONLY` 可以只跑其中几次）：
 *   S 自检：量具对不对（真值、对准、方向的判断本身；不涉及被测程序）
 *   A 主路径：扫描件 PDF 的一页 → 框住章 → 预览 → 存入；读出库里的 PNG 和真值比；置入（正片叠底、40 mm）；骑缝章对话框的列表；
 *     保存重开；只读（版本号、历史、已修改标记不动）
 *   B 转过方向（/Rotate 90、180、270）、CropBox 有偏移的页；未保存的修改（先放一枚印章）；批注
 *   C 图片文件：PNG、4000×3000 的 JPEG、EXIF 方向 6/3/8、蓝章、黑色签名（“签名”标签页）、把文件拖进对话框（页面里合成事件）
 *   D 调整：强度 0 到 100、去杂点、统一颜色/保留原色、预览背景、改颜色（红章选蓝）、改名称
 *   E 框：拖出、整个挪、八个手柄、拖出图外被夹住、只点一下；键盘；`render.region` 的请求数（停手才发）；晚到的旧结果；换页
 *   F 出错：不是图片、坏 PNG、超过 24 MiB、超过 3200 万像素、页面太大；存的时候失败再恢复；引擎直接问的错误说法
 *   G 没有打开文档：来源、置入、照样能提取和存入
 *   H 键盘和焦点：Esc 只关提取对话框；“正在保存…”时 Esc 和取消不起作用；Tab 顺序；单选、滑块的键盘操作
 *   I 窗口：最小窗口、默认窗口各一张；Windows 缩放 150%（用 CDP 模拟）时框的位置和取到的内容对得上
 *   K 更接近真实的照片：噪点、模糊、阴影、JPEG 压缩、倾斜、淡章；从哪里开始变差
 * 耗时（任务书第 12 条）不单列会话，在 A（页面来源松手到预览）和 C（4000×3000 照片选中到出图、松手到预览、
 * 拖滑块每次重算）里量，数字都在摘要的 observed 里。
 *
 * 程序的行为和任务书、用户手册不一致时，那条断言照期望写：不过的记进“发现的问题”，脚本接着往下走，
 * 最后统一打印，并以非零退出码结束；脚本自己的步骤出了错（找不到元素、等不到状态）记进“步骤失败”，一样接着走。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/stamp-extract.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_ONLY      只跑哪几次（字母，逗号隔开，如 A,C），调试脚本用；平常不设
 *
 * 结果打印成一行 JSON（各步实际看到的文字、数值、用时），截图存到 tests/out/e2e/stamp-extract-*.png。生成的图片和 PDF
 * 放在 target/xe-stamp-extract-work/，跑完留着，方便看。每次起程序都用自己的一份数据目录（临时目录里），不碰用户自己的
 * 印章库和设置。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
  engineTry,
  invokeTry,
  isRunning,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  resizeWindow,
  sleep,
  tilesSettled,
  viewPageAt,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = join(repo, 'target/xe-stamp-extract-work');
rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
mkdirSync(work, { recursive: true });
const only = (process.env.MAGPDF_E2E_ONLY ?? '').split(',').filter(Boolean);

/** 所在的盘剩得太少就停下来报告，别把盘写满（大图样本、截图、每个会话的数据目录都占地方）。 */
const MIN_FREE_BYTES = 2 * 1024 ** 3;
function freeBytes() {
  const info = statfsSync(repo);
  return info.bavail * info.bsize;
}

const MM = 72 / 25.4;
const DIALOG = 'dialog.mg-extract-dialog';
const LIBRARY = 'dialog.mg-stamp-library';
/** 停手之后到预览出来之前，界面等 200 ms 再取高清的一块：脚本等得比它久一点再看 */
const DEBOUNCE_WAIT = 320;
/** 界面里的文字（任务书、用户手册、`zh-CN.ts` 里的原话） */
const TEXT = {
  title: '提取印章',
  titleSignature: '提取签名',
  sourceFile: '图片文件',
  sourcePage: '当前文档的页面',
  hint: '拖动框出印章，框比印章大一点',
  previewEmpty: '框出印章后，这里显示提取的结果',
  notice: '请只提取本单位已授权使用的印章。印章图片不等于有法律效力的电子签章。',
  save: '存入印章库',
  saving: '正在保存…',
  needBox: '先在左边框出印章',
  noFile: '选一张照片或扫描图（PNG、JPEG），也可以把图片拖到这里',
  noInkBlue: '框里没有找到蓝色的印迹，换个颜色或把强度调大',
  noInkAuto: '框里没有找到印迹，换个颜色或把强度调大',
  recognizedRed: '认出的是红色',
  recognizedBlue: '认出的是蓝色',
  recognizedBlack: '认出的是黑色',
  notImage: '这不是 PNG 或 JPEG 图片',
  decodeFailed: '这张图片打不开，可能已经损坏',
  tooLarge: '单张图片不能超过 24 MiB',
  tooManyPixels: '这张图片的像素太多了（超过 3200 万），请先缩小再试',
  libraryEmpty: '这里还没有印章',
  selectPdf: '打开 PDF 后可从库中置入。',
  saveFailed: '没有存进印章库：',
};

// ---------- 记录结果 ----------

const summary = { steps: {}, observed: {}, checks: 0 };
/** 程序的行为和期望不一致 */
const findings = [];
/** 脚本自己的步骤没走完 */
const failures = [];

/** 记下一步实际看到的东西，最后打印在 JSON 摘要里。 */
function observe(key, value) {
  summary.observed[key] = value;
}

/** 期望 `ok`；不成立就记一条发现的问题，不中断。 */
function expectThat(stepName, ok, expected, observed) {
  summary.checks++;
  if (ok) return true;
  findings.push({ step: stepName, expected, observed });
  console.log(
    `发现的问题 [${stepName}]：期望 ${expected}；实际 ${typeof observed === 'string' ? observed : JSON.stringify(observed)}`,
  );
  return false;
}

function describeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n').slice(0, 6).join(' | ');
}

/** 现在在跑哪个步骤：页面里报错时记下是哪一步引起的。 */
let currentStep = '';

/** 跑一个步骤：出错记进“步骤失败”，截一张图，接着往下走。 */
async function step(name, page, body) {
  const started = Date.now();
  currentStep = name;
  try {
    await body();
  } catch (error) {
    failures.push({ step: name, error: describeError(error) });
    console.log(`步骤失败 [${name}]：${describeError(error).split(' | ')[0]}`);
    await page
      .screenshot({ path: join(shots, `stamp-extract-failure-${name.split(' ')[0]}.png`) })
      .catch(() => undefined);
    // 把可能还开着的对话框关掉，免得拖累后面的步骤
    await closeDialogs(page).catch(() => undefined);
  }
  summary.steps[name] = Number(((Date.now() - started) / 1000).toFixed(1));
}

/** 截图：整个窗口，或者一块（窗口里的矩形，CSS 像素）。 */
async function shot(page, name, clip = null) {
  await page.screenshot({
    path: join(shots, `stamp-extract-${name}.png`),
    ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height } } : {}),
  });
}

/** 把页面里算出来的 PNG（Base64）存成图，用 Read 看。 */
function saveImage(name, base64) {
  writeFileSync(join(shots, `stamp-extract-${name}.png`), Buffer.from(base64, 'base64'));
}

const near = (actual, expected, tolerance) =>
  typeof actual === 'number' && Math.abs(actual - expected) <= tolerance;
const round1 = (value) => (typeof value === 'number' ? Number(value.toFixed(1)) : value);
const round2 = (value) => (typeof value === 'number' ? Number(value.toFixed(2)) : value);
const round3 = (value) => (typeof value === 'number' ? Number(value.toFixed(3)) : value);

// ---------- 起程序、停程序 ----------

/** 这个脚本起的、还没停的程序：脚本出了意外时在最后统一关掉（只关自己起的）。 */
const liveRuns = new Set();

/** 起一个程序，连上，返回 `{ app, browser, page, scratch, problems }`。 */
async function start(files, options = {}) {
  const launched = await launchApp(appBin, files, options);
  let browser;
  try {
    const connection = await connect(launched.port);
    browser = connection.browser;
    const { page } = connection;
    page.setDefaultTimeout(15_000);
    const problems = [];
    page.on('pageerror', (error) =>
      problems.push(`页面里抛了异常（${currentStep}）：${error.message}`),
    );
    page.on('console', (message) => {
      if (message.type() === 'error') {
        problems.push(`控制台报错（${currentStep}）：${message.text().slice(0, 240)}`);
      }
    });
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    if (files.length > 0) {
      await tilesSettled(page, 1);
      await parkMouse(page);
    }
    await page.evaluate(pageTools);
    const run = { ...launched, browser, page, problems };
    liveRuns.add(run);
    return run;
  } catch (error) {
    // 没起好：把自己起的程序关掉，不然它会拖着脚本不退出
    await browser?.close().catch(() => undefined);
    if (isRunning(launched.app.pid)) launched.app.kill();
    await sleep(500);
    await cleanUp(launched.scratch);
    throw error;
  }
}

/**
 * 停程序。整个会话里页面没有抛异常、控制台没有报错、没有 CSP 拒绝、没有未处理的拒绝，才算过（任务书第 10 条）。
 * `expectedProblems` 里列的正则：故意让引擎或库报错的会话里，控制台的这几种报错只记下来，不算问题。
 */
async function stop(run, name, { keep = false, expectedProblems = [] } = {}) {
  let tools = null;
  try {
    tools = await run.page.evaluate(() => ({
      violations: window.__ex?.violations ?? [],
      errors: window.__ex?.errors ?? [],
    }));
  } catch {
    // 页面已经没了：下面不查 CSP 和未处理的异常
  }
  const expected = run.problems.filter((text) => expectedProblems.some((re) => re.test(text)));
  const rest = run.problems.filter((text) => !expected.includes(text));
  if (run.problems.length > 0) observe(`${name}-页面报错`, run.problems.slice(0, 6));
  expectThat(
    `${name} 控制台`,
    rest.length === 0,
    '整个会话里页面没有抛异常、控制台没有报错',
    rest.slice(0, 6),
  );
  if (tools) {
    expectThat(
      `${name} CSP`,
      tools.violations.length === 0,
      '整个会话里没有内容安全策略（CSP）拒绝',
      tools.violations.slice(0, 6),
    );
    const errors = tools.errors.filter((text) => !expectedProblems.some((re) => re.test(text)));
    expectThat(
      `${name} 未处理的异常`,
      errors.length === 0,
      '整个会话里没有未处理的异常和 Promise 拒绝',
      errors.slice(0, 6),
    );
  }
  await run.browser?.close().catch(() => undefined);
  if (isRunning(run.app.pid)) run.app.kill();
  liveRuns.delete(run);
  await sleep(500);
  if (!keep) await cleanUp(run.scratch);
}

/** 关掉所有开着的对话框（Esc 一层层关），最多按几次。 */
async function closeDialogs(page) {
  for (let i = 0; i < 4; i++) {
    const open = await page.evaluate(() => document.querySelectorAll('dialog[open]').length);
    if (open === 0) return;
    await page.keyboard.press('Escape');
    await sleep(80);
  }
}

// ---------- 造文件：PNG、EXIF、PDF ----------

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 灰度 PNG：`value(x, y)` 给出每个像素。宽高很大时（超过 3200 万像素的样本）压缩出来也只有几百 KB。 */
function pngGray(width, height, value = () => 255) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 每个分量 8 位
  header[9] = 0; // 灰度
  const stride = 1 + width;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw[y * stride + 1 + x] = value(x, y);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 文件头是好的（读得出尺寸）、图像数据是坏的：解不开。 */
function brokenPng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    Buffer.from('这不是图像数据，只是凑数的字节，凑到解码器读不下去为止。'.repeat(8)),
  ]);
}

/** 给 JPEG 加一段 EXIF，里面只有“方向”（1–8）。插在 SOI 后面。 */
function withExifOrientation(jpeg, orientation) {
  const tiff = Buffer.from([
    0x49,
    0x49,
    0x2a,
    0x00,
    0x08,
    0x00,
    0x00,
    0x00, // 小端、第一个目录在偏移 8
    0x01,
    0x00, // 一条
    0x12,
    0x01,
    0x03,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    orientation,
    0x00,
    0x00,
    0x00, // 0x0112，SHORT，1 个值
    0x00,
    0x00,
    0x00,
    0x00, // 没有下一个目录
  ]);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length + 2);
  return Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from([0xff, 0xe1]),
    length,
    payload,
    jpeg.subarray(2),
  ]);
}

const latin1 = (text) => Buffer.from(text, 'latin1');

/**
 * 一页的几何：MediaBox 的原点和大小、CropBox（向里缩多少）、/Rotate。`display` 是显示出来的宽高（pt）。
 * 公式按 /Rotate 的定义自己写的（和 seam-seal.mjs 里的一样）：用户空间 ↔ 显示（左上角为原点，向右、向下为正）。
 */
function pageGeometry(spec) {
  const [ox, oy] = spec.origin ?? [0, 0];
  const media = [ox, oy, ox + spec.width, oy + spec.height];
  const inset = spec.crop ?? { left: 0, bottom: 0, right: 0, top: 0 };
  const box = [
    media[0] + inset.left,
    media[1] + inset.bottom,
    media[2] - inset.right,
    media[3] - inset.top,
  ];
  const turn = ((((spec.rotate ?? 0) / 90) % 4) + 4) % 4;
  const wide = box[2] - box[0];
  const tall = box[3] - box[1];
  return {
    media,
    box,
    turn,
    cropped: Boolean(spec.crop),
    display: turn % 2 === 0 ? [wide, tall] : [tall, wide],
  };
}

function userToDisplay(g, [x, y]) {
  const [cl, cb, cr, ct] = g.box;
  if (g.turn === 0) return [x - cl, ct - y];
  if (g.turn === 1) return [y - cb, x - cl];
  if (g.turn === 2) return [cr - x, y - cb];
  return [ct - y, cr - x];
}

function displayToUser(g, [dx, dy]) {
  const [cl, cb, cr, ct] = g.box;
  if (g.turn === 0) return [dx + cl, ct - dy];
  if (g.turn === 1) return [dy + cl, dx + cb];
  if (g.turn === 2) return [cr - dx, dy + cb];
  return [cr - dy, ct - dx];
}

/** 扫描图（整版铺满 MediaBox）上的像素坐标 ↔ 用户空间。`image` 是 `{ width, height }`（像素）。 */
function scanToUser(g, image, [u, v]) {
  const [l, b, r, t] = g.media;
  return [l + (u / image.width) * (r - l), b + (1 - v / image.height) * (t - b)];
}

function userToScan(g, image, [x, y]) {
  const [l, b, r, t] = g.media;
  return [((x - l) / (r - l)) * image.width, (1 - (y - b) / (t - b)) * image.height];
}

/** 扫描图上的一个像素坐标，在显示出来的页面上是哪里（pt）。 */
function scanToDisplay(g, image, point) {
  return userToDisplay(g, scanToUser(g, image, point));
}

/**
 * 把一次 `render.region` 取回来的那一块（`rect` 是用户空间，`width` × `height` 是像素）的像素，对到扫描图的像素上：
 * 返回仿射变换 `{ a, b, c, d, e, f }`：扫描图上的 `u = a·X + c·Y + e`，`v = b·X + d·Y + f`，`X`、`Y` 是取回来那块图上的
 * 连续坐标（像素中心是 +0.5）。取三个点定出来，旋转、CropBox 偏移都包含在内。
 */
function regionMap(g, image, region) {
  const [l, b, r, t] = region.rect;
  const [x0, y0] = userToDisplay(g, [l, t]);
  const [x1, y1] = userToDisplay(g, [r, b]);
  const left = Math.min(x0, x1);
  const top = Math.min(y0, y1);
  const right = Math.max(x0, x1);
  const bottom = Math.max(y0, y1);
  const toScan = (X, Y) =>
    userToScan(
      g,
      image,
      displayToUser(g, [
        left + (X / region.width) * (right - left),
        top + (Y / region.height) * (bottom - top),
      ]),
    );
  const [u0, v0] = toScan(0, 0);
  const [u1, v1] = toScan(1, 0);
  const [u2, v2] = toScan(0, 1);
  return { a: u1 - u0, b: v1 - v0, c: u2 - u0, d: v2 - v0, e: u0, f: v0 };
}

/** 文件来源：框（图的比例）取整成原图上的像素范围，再按长边不超过 1600 缩小，得到取回来那块的大小和对法。 */
function fileRegion(image, box) {
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const x0 = clamp(Math.round(box.x * image.width), 0, Math.max(0, image.width - 1));
  const y0 = clamp(Math.round(box.y * image.height), 0, Math.max(0, image.height - 1));
  const x1 = clamp(Math.round((box.x + box.width) * image.width), x0 + 1, image.width);
  const y1 = clamp(Math.round((box.y + box.height) * image.height), y0 + 1, image.height);
  const width = x1 - x0;
  const height = y1 - y0;
  const scale = Math.min(1, 1600 / Math.max(width, height));
  const rw = Math.max(1, Math.round(width * scale));
  const rh = Math.max(1, Math.round(height * scale));
  return {
    rw,
    rh,
    map: { a: width / rw, b: 0, c: 0, d: height / rh, e: x0, f: y0 },
  };
}

/**
 * 把 `pages` 写成 PDF 文件，交叉引用表按实际字节算；返回路径。每页：`width`、`height`（pt）、`rotate`、`origin`（MediaBox 的
 * 左下角）、`crop`（CropBox 向里缩多少）、`image`（`jpegs` 里的键，整版铺满 MediaBox）、`content`（再追加的内容流）、
 * `annot`（一个批注：`{ rect: [l, b, r, t], content }`，`content` 是它的外观流）。
 */
function writePdf(path, pages, jpegs = {}) {
  const imageKeys = [...new Set(pages.map((spec) => spec.image).filter(Boolean))];
  let next = 4;
  const imageNumber = new Map(imageKeys.map((key) => [key, next++]));
  const slots = pages.map((spec) => {
    const slot = { page: next++, content: next++ };
    if (spec.annot) {
      slot.annot = next++;
      slot.ap = next++;
    }
    return slot;
  });
  const total = next - 1;
  const objects = new Map();
  const stream = (dict, data) =>
    Buffer.concat([
      latin1(`<< ${dict} /Length ${data.length} >>\nstream\n`),
      data,
      latin1('\nendstream'),
    ]);
  objects.set(1, latin1('<< /Type /Catalog /Pages 2 0 R >>'));
  objects.set(
    2,
    latin1(
      `<< /Type /Pages /Kids [${slots.map((slot) => `${slot.page} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    ),
  );
  objects.set(3, latin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'));
  for (const [key, number] of imageNumber) {
    const { jpeg, width, height } = jpegs[key];
    objects.set(
      number,
      stream(
        `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`,
        jpeg,
      ),
    );
  }
  pages.forEach((spec, index) => {
    const slot = slots[index];
    const g = pageGeometry(spec);
    const [l, b, r, t] = g.media;
    const draw = spec.image ? `q ${r - l} 0 0 ${t - b} ${l} ${b} cm /Im0 Do Q\n` : '';
    const xobject = spec.image ? `/XObject << /Im0 ${imageNumber.get(spec.image)} 0 R >>` : '';
    objects.set(
      slot.page,
      latin1(
        `<< ${[
          '/Type /Page',
          '/Parent 2 0 R',
          `/MediaBox [${g.media.join(' ')}]`,
          g.cropped ? `/CropBox [${g.box.join(' ')}]` : '',
          spec.rotate ? `/Rotate ${spec.rotate}` : '',
          `/Contents ${slot.content} 0 R`,
          `/Resources << /Font << /F1 3 0 R >> ${xobject} >>`,
          slot.annot ? `/Annots [${slot.annot} 0 R]` : '',
        ]
          .filter(Boolean)
          .join(' ')} >>`,
      ),
    );
    objects.set(slot.content, stream('', latin1(`${draw}${spec.content ?? ''}`)));
    if (spec.annot) {
      const [al, ab, ar, at] = spec.annot.rect;
      objects.set(
        slot.annot,
        latin1(
          `<< /Type /Annot /Subtype /Stamp /Rect [${spec.annot.rect.join(' ')}] /F 4 /Contents (annotation) /AP << /N ${slot.ap} 0 R >> >>`,
        ),
      );
      objects.set(
        slot.ap,
        stream(
          `/Type /XObject /Subtype /Form /BBox [0 0 ${ar - al} ${at - ab}] /Resources << >>`,
          latin1(spec.annot.content),
        ),
      );
    }
  });
  const parts = [latin1('%PDF-1.7\n')];
  let length = parts[0].length;
  const offsets = [];
  for (let number = 1; number <= total; number++) {
    offsets.push(length);
    const head = latin1(`${number} 0 obj\n`);
    const body = objects.get(number);
    const tail = latin1('\nendobj\n');
    parts.push(head, body, tail);
    length += head.length + body.length + tail.length;
  }
  const xref = [
    `xref\n0 ${total + 1}\n0000000000 65535 f \n`,
    ...offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`),
  ].join('');
  parts.push(
    latin1(`${xref}trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`),
  );
  writeFileSync(path, Buffer.concat(parts));
  return path;
}

// ---------- 页面里的工具 ----------

/**
 * 在页面里装一批工具（`window.__ex`；用 `page.evaluate(pageTools)` 装，函数里不能用外面的变量）：
 *   记录      命令（`render.region`、印章库）的发出和返回时刻、预览和来源图的重画时刻、指针松手的时刻、CSP 拒绝、未处理的异常；
 *             `ex.delays` 可以让指定命令的应答晚几百毫秒回来（测晚到的旧结果、“正在保存…”）
 *   dialog    提取对话框现在的样子（文字、单选、框、预览、按钮、焦点）
 *   makeScene 在页面里画一张“照片/扫描件”（纸、黑字、章、蓝章、签名、灰尘，噪点、阴影、模糊、倾斜、JPEG 压缩），
 *             连同每个像素有没有章（`seal`）、有没有黑字（`text`）、有没有别的颜色（`other`）的真值记下来
 *   analyze   把存进库里的 PNG 和真值比：对准（软交并比）、留下多少、多出多少、黑字的痕迹、颜色、方向、尺寸
 *   sheet     把几张提取结果放大了排在白底和灰底上，存成一张图，用眼睛看
 */
function pageTools() {
  if (window.__ex) return;
  const ex = {
    calls: [],
    draws: [],
    pointerUps: [],
    violations: [],
    errors: [],
    delays: new Map(),
    truth: {},
  };
  window.__ex = ex;

  document.addEventListener('securitypolicyviolation', (event) => {
    ex.violations.push(`${event.violatedDirective} 拦了 ${event.blockedURI}`);
  });
  window.addEventListener('error', (event) => ex.errors.push(`error：${event.message}`));
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    ex.errors.push(`unhandledrejection：${reason?.message ?? String(reason)}`);
  });
  window.addEventListener('pointerup', () => ex.pointerUps.push(performance.now()), true);
  // 输入和选文件的时刻：算滑块、选文件到画出来的用时
  ex.inputs = [];
  const noteInput = (change) => (event) =>
    ex.inputs.push({
      t: performance.now(),
      change,
      cls: String(event.target?.className ?? ''),
      type: String(event.target?.type ?? ''),
    });
  document.addEventListener('input', noteInput(false), true);
  document.addEventListener('change', noteInput(true), true);
  /** 每次输入（类名含 `cls`、`change` 指选文件那类 change 事件）到随后第一次画 `kind`（preview/source）的毫秒数 */
  ex.latency = (match, kind) =>
    ex.inputs.filter(match).map((input) => {
      const draw = ex.draws.find((d) => d.kind === kind && d.t > input.t);
      return draw ? Math.round(draw.t - input.t) : null;
    });

  // 命令：记下 `render.region` 和印章库的请求。Tauri 的 `invoke` 改不了（不可写），但它走
  // `fetch('http://ipc.localhost/<命令>')`，在 fetch 这一层包一下。`ex.delays` 里有的命令，应答晚点（或扣住直到放行）再交回去。
  const realFetch = window.fetch.bind(window);
  const watched = new Set([
    'render.region',
    'render.thumbnail',
    'stamp_library_import',
    'stamp_library_list',
    'stamp_library_read',
    'stamp_library_remove',
  ]);
  /** 扣住的应答：`ex.holds.get(label)` 是一组等放行的 resolve */
  ex.holds = new Map();
  /** 放行扣住的应答（`label` 缺省是全部）。 */
  ex.release = (label) => {
    for (const [name, waiting] of ex.holds) {
      if (label && name !== label) continue;
      for (const resolve of waiting) resolve();
      waiting.length = 0;
    }
  };
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    const match = /ipc\.localhost\/([\w.]+)/.exec(url);
    if (!match) return realFetch(input, init);
    let label = match[1];
    let params = null;
    if (label === 'engine_request' && typeof init?.body === 'string') {
      try {
        const body = JSON.parse(init.body);
        label = String(body.method);
        params = body.params ?? null;
      } catch {
        // 不是 JSON：当普通命令
      }
    }
    if (!watched.has(label)) return realFetch(input, init);
    const entry = { label, t0: performance.now(), t1: null, ok: null, order: ex.calls.length };
    if (label === 'render.region') entry.params = params;
    ex.calls.push(entry);
    try {
      const response = await realFetch(input, init);
      entry.ok = response.headers.get('Tauri-Response') !== 'error';
      if (label === 'render.region') {
        try {
          const body = await response.clone().json();
          if (entry.ok) {
            entry.result = {
              pageId: body.pageId,
              rect: body.rect,
              width: body.width,
              height: body.height,
            };
          } else {
            entry.error = typeof body === 'string' ? body : (body?.message ?? JSON.stringify(body));
          }
        } catch {
          // 读不出就算了
        }
      }
      const rule = ex.delays.get(label);
      if (rule && rule.remaining > 0) {
        rule.remaining--;
        entry.delayed = true;
        if (rule.hold) {
          await new Promise((resolve) => {
            if (!ex.holds.has(label)) ex.holds.set(label, []);
            ex.holds.get(label).push(resolve);
          });
        } else {
          await new Promise((done) => setTimeout(done, rule.ms));
        }
      }
      entry.t1 = performance.now();
      return response;
    } catch (error) {
      entry.t1 = performance.now();
      entry.ok = false;
      entry.error = String(error?.message ?? error);
      throw error;
    }
  };

  // 画布：预览（putImageData）和来源图（drawImage）每画一次记一笔
  const put = CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData = function (...args) {
    const canvas = this.canvas;
    if (canvas?.classList?.contains('mg-extract-result')) {
      ex.draws.push({ kind: 'preview', t: performance.now(), w: canvas.width, h: canvas.height });
    }
    return put.apply(this, args);
  };
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (...args) {
    const canvas = this.canvas;
    if (canvas?.classList?.contains('mg-extract-source-canvas')) {
      ex.draws.push({ kind: 'source', t: performance.now(), w: canvas.width, h: canvas.height });
    }
    return draw.apply(this, args);
  };

  // ---- 小工具 ----
  const rng = (seed) => {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const toBase64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let text = '';
    for (let at = 0; at < bytes.length; at += 0x8000) {
      text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    }
    return btoa(text);
  };
  const decode = async (base64, mime = 'image/png') => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0);
    return { bitmap, width: bitmap.width, height: bitmap.height, context };
  };
  ex.decode = decode;
  const describe = (el) =>
    el
      ? {
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type'),
          label:
            el.getAttribute('aria-label') ??
            (el.closest('label')?.textContent ?? el.textContent ?? '').trim().slice(0, 30),
          cls: String(el.className ?? '').slice(0, 60),
          checked: el.checked ?? null,
          inDialog: Boolean(el.closest('dialog.mg-extract-dialog')),
        }
      : null;
  ex.active = () => describe(document.activeElement);

  // ---- 提取对话框现在的样子 ----
  ex.dialog = () => {
    const d = document.querySelector('dialog.mg-extract-dialog');
    if (!d) return null;
    const q = (selector) => d.querySelector(selector);
    const text = (selector) => q(selector)?.textContent?.trim() ?? null;
    const group = (label) =>
      [...d.querySelectorAll(`[role="radiogroup"][aria-label="${label}"] input[type="radio"]`)].map(
        (input) => ({
          label: input.closest('label')?.textContent?.trim() ?? '',
          checked: input.checked,
          disabled: input.disabled,
        }),
      );
    const rect = (node) => {
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const percent = (value) => parseFloat(value) / 100;
    const stage = q('.mg-extract-stage');
    const boxNode = q('.mg-extract-box');
    const area = q('.mg-extract-preview-area');
    const result = q('canvas.mg-extract-result');
    const sourceCanvas = q('canvas.mg-extract-source-canvas');
    const submit = q('footer.mg-extract-actions button[type="submit"]');
    const cancel = q('footer.mg-extract-actions button:not([type="submit"])');
    const pager = q('.mg-extract-pager');
    return {
      open: d.open,
      label: d.getAttribute('aria-label'),
      title: text('.mg-dialog-title'),
      source: group('来源'),
      fileName: text('.mg-extract-file-name'),
      choose: q('button.mg-extract-choose')
        ? {
            text: text('button.mg-extract-choose'),
            disabled: q('button.mg-extract-choose').disabled,
          }
        : null,
      pager: pager
        ? {
            page: q('input.mg-extract-page')?.value ?? null,
            note: text('.mg-extract-pager .mg-extract-note'),
            prevDisabled: q('button[aria-label="上一页"]')?.disabled ?? null,
            nextDisabled: q('button[aria-label="下一页"]')?.disabled ?? null,
          }
        : null,
      stage: stage
        ? {
            rect: rect(stage),
            canvas: sourceCanvas
              ? { width: sourceCanvas.width, height: sourceCanvas.height }
              : null,
            tabIndex: stage.tabIndex,
            label: stage.getAttribute('aria-label'),
          }
        : null,
      stageBusy: q('.mg-extract-stage-area')?.getAttribute('aria-busy') ?? null,
      box: boxNode
        ? {
            x: percent(boxNode.style.left),
            y: percent(boxNode.style.top),
            width: percent(boxNode.style.width),
            height: percent(boxNode.style.height),
          }
        : null,
      boxRect: rect(boxNode),
      boxLabel: boxNode?.getAttribute('aria-label') ?? null,
      handles: [...d.querySelectorAll('.mg-extract-handle')].map((h) => h.dataset.handle),
      hint: text('.mg-extract-hint'),
      placeholders: [...d.querySelectorAll('.mg-extract-placeholder')].map((n) => ({
        text: n.textContent.trim(),
        role: n.getAttribute('role'),
        inPreview: Boolean(n.closest('.mg-extract-preview-area')),
      })),
      errors: [...d.querySelectorAll('.mg-extract-error')].map((n) => ({
        text: n.textContent.trim(),
        role: n.getAttribute('role'),
        save: n.classList.contains('mg-extract-save-error'),
        inPreview: Boolean(n.closest('.mg-extract-preview-area')),
      })),
      busy: area?.getAttribute('aria-busy') ?? null,
      background: area?.dataset.background ?? null,
      backgroundStyle: area ? getComputedStyle(area).backgroundImage : null,
      backgroundGroup: group('预览背景'),
      caption: text('figcaption.mg-extract-caption'),
      result: result
        ? {
            width: result.width,
            height: result.height,
            rect: rect(result),
            role: result.getAttribute('role'),
          }
        : null,
      ink: group('颜色'),
      inkNote: text('.mg-extract-note[aria-live]'),
      strength: q('input.mg-extract-strength')?.value ?? null,
      strengthDisabled: q('input.mg-extract-strength')?.disabled ?? null,
      despeckle: q('input[type="checkbox"]')?.checked ?? null,
      despeckleDisabled: q('input[type="checkbox"]')?.disabled ?? null,
      colorMode: group('颜色处理'),
      name: q('input.mg-extract-name')?.value ?? null,
      nameDisabled: q('input.mg-extract-name')?.disabled ?? null,
      saveError: text('p.mg-extract-save-error'),
      notice: text('p.mg-extract-notice'),
      submit: submit
        ? { text: submit.textContent.trim(), disabled: submit.disabled, title: submit.title }
        : null,
      cancel: cancel ? { text: cancel.textContent.trim(), disabled: cancel.disabled } : null,
      footer: rect(q('footer.mg-extract-actions')),
      dialogRect: rect(d),
      active: describe(document.activeElement),
    };
  };

  /** 预览画布上的像素：不透明度总量、非零个数、几种颜色、连通块、哈希（看预览变没变）。 */
  ex.previewStats = () => {
    const canvas = document.querySelector('dialog.mg-extract-dialog canvas.mg-extract-result');
    if (!canvas) return null;
    const w = canvas.width;
    const h = canvas.height;
    const { data } = canvas.getContext('2d').getImageData(0, 0, w, h);
    let mass = 0;
    let nonzero = 0;
    let opaque = 0;
    let hash = 2166136261;
    let rgbHash = 2166136261;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    const colors = new Set();
    const counts = new Map();
    const label = new Int32Array(w * h);
    const sizes = [];
    for (let i = 0; i < w * h; i++) {
      const a = data[i * 4 + 3];
      hash = Math.imul(hash ^ a, 16777619);
      if (a === 0) continue;
      nonzero++;
      mass += a / 255;
      if (a >= 250) {
        opaque++;
        sumR += data[i * 4];
        sumG += data[i * 4 + 1];
        sumB += data[i * 4 + 2];
      }
      if (a >= 128) {
        const packed = (data[i * 4] << 16) | (data[i * 4 + 1] << 8) | data[i * 4 + 2];
        if (colors.size < 400 || colors.has(packed)) colors.add(packed);
        counts.set(packed, (counts.get(packed) ?? 0) + 1);
      }
      if (a >= 128)
        rgbHash = Math.imul(
          rgbHash ^ ((data[i * 4] << 16) | (data[i * 4 + 1] << 8) | data[i * 4 + 2]),
          16777619,
        );
    }
    // 连通块（8 邻，不透明度大于 0 的算）
    const stack = [];
    for (let start = 0; start < w * h; start++) {
      if (data[start * 4 + 3] === 0 || label[start]) continue;
      let size = 0;
      stack.push(start);
      label[start] = 1;
      while (stack.length > 0) {
        const p = stack.pop();
        size++;
        const x = p % w;
        const y = (p - x) / w;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const q = ny * w + nx;
            if (data[q * 4 + 3] === 0 || label[q]) continue;
            label[q] = 1;
            stack.push(q);
          }
        }
      }
      sizes.push(size);
    }
    sizes.sort((a, b) => b - a);
    return {
      width: w,
      height: h,
      mass: Math.round(mass),
      nonzero,
      opaque,
      colors: colors.size,
      hash,
      rgbHash,
      // 几乎不透明（≥ 250）的像素的平均颜色：半透明像素的颜色读回来会有预乘的舍入，不稳；这个稳
      solidColor:
        opaque > 0
          ? [Math.round(sumR / opaque), Math.round(sumG / opaque), Math.round(sumB / opaque)]
          : null,
      top: [...counts.entries()]
        .sort((p, q) => q[1] - p[1])
        .slice(0, 8)
        .map(([c, n]) => [(c >> 16) & 255, (c >> 8) & 255, c & 255, n]),
      components: sizes.length,
      smallComponents: sizes.filter((s) => s < 30).length,
      biggest: sizes[0] ?? 0,
    };
  };

  /** 一张 PNG（Base64）的不透明度哈希，算法和 `previewStats` 的 `hash` 一样（比预览和存进去的是否逐像素一样）。 */
  ex.alphaHash = async (png) => {
    const image = await decode(png);
    const { data } = image.context.getImageData(0, 0, image.width, image.height);
    let hash = 2166136261;
    for (let i = 0; i < image.width * image.height; i++)
      hash = Math.imul(hash ^ data[i * 4 + 3], 16777619);
    return hash;
  };

  /** 来源图（左边的画布）上按图的比例取一点的颜色。 */
  ex.stageColor = (fx, fy) => {
    const canvas = document.querySelector(
      'dialog.mg-extract-dialog canvas.mg-extract-source-canvas',
    );
    if (!canvas) return null;
    const x = Math.min(canvas.width - 1, Math.max(0, Math.round(fx * canvas.width)));
    const y = Math.min(canvas.height - 1, Math.max(0, Math.round(fy * canvas.height)));
    return Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data);
  };

  // ---- 画一张“照片”和它的真值 ----
  const lattice = (W, H, cell, seed) => {
    const gw = Math.ceil(W / cell) + 2;
    const gh = Math.ceil(H / cell) + 2;
    const next = rng(seed);
    const grid = new Float32Array(gw * gh);
    for (let i = 0; i < grid.length; i++) grid[i] = next();
    return (x, y) => {
      const fx = x / cell;
      const fy = y / cell;
      const ix = Math.floor(fx);
      const iy = Math.floor(fy);
      const tx = fx - ix;
      const ty = fy - iy;
      const a = grid[iy * gw + ix];
      const b = grid[iy * gw + ix + 1];
      const c = grid[(iy + 1) * gw + ix];
      const d = grid[(iy + 1) * gw + ix + 1];
      return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
    };
  };

  /**
   * 参数 `o`：key、width、height、seed、paper（纸色）、shade（`{ kind: 'ltr'|'diag'|'none', min }` 光照不均）、
   * noise（噪点的标准差，0–255）、grain（纸的纹理，比例）、lines（黑字：`{ x, y, text, size }`）、
   * seals（章：`{ cx, cy, r, ink, density, text, role }`，`role` 是 `target`（要提取的）或 `other`）、
   * dates（方的日期章：`{ x, y, w, h, ink, density, text, role }`）、signature（签名：`{ points, width, ink, density }`）、
   * dust（灰尘：`{ count, size, ink, role }`，`role` 是 `text`（黑点）或 `other`（红点）、tilt 或 blur、
   * jpeg（质量 0–1，没有就是 PNG）、exif（1、3、6、8：把像素转成这个方向存，加 EXIF 由脚本做）、keepPixels。
   * 返回 `{ key, mime, b64, width, height, sealBox, rawWidth, rawHeight }`。真值记在 `ex.truth[key]`。
   */
  ex.makeScene = async (o) => {
    const W = o.width;
    const H = o.height;
    const n = W * H;
    const rand = rng(o.seed ?? 1);
    const paper = o.paper ?? [236, 229, 208];
    const mask = (paint) => {
      const canvas = new OffscreenCanvas(W, H);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.fillStyle = '#fff';
      context.strokeStyle = '#fff';
      context.lineCap = 'round';
      context.lineJoin = 'round';
      paint(context);
      const { data } = context.getImageData(0, 0, W, H);
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = data[i * 4 + 3];
      return out;
    };
    const FONT = '"Microsoft YaHei", "SimHei", "SimSun", sans-serif';
    const drawSeal = (c, s) => {
      const { cx, cy, r } = s;
      const ring = r * 0.07;
      c.lineWidth = ring;
      c.beginPath();
      c.arc(cx, cy, r - ring / 2, 0, Math.PI * 2);
      c.stroke();
      c.lineWidth = r * 0.025;
      c.beginPath();
      c.arc(cx, cy, r * 0.86, 0, Math.PI * 2);
      c.stroke();
      // 五角星，尖朝上
      const star = [];
      for (let i = 0; i < 10; i++) {
        const angle = -Math.PI / 2 + (i * Math.PI) / 5;
        const radius = i % 2 === 0 ? r * 0.3 : r * 0.12;
        star.push([cx + radius * Math.cos(angle), cy - r * 0.15 + radius * Math.sin(angle)]);
      }
      c.beginPath();
      star.forEach(([x, y], i) => (i === 0 ? c.moveTo(x, y) : c.lineTo(x, y)));
      c.closePath();
      c.fill();
      // 下半圈的字
      c.font = `bold ${Math.round(r * 0.22)}px ${FONT}`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(s.text ?? '测试专用章', cx, cy + r * 0.52);
      // 左下的三道刻度：让左右不对称，镜像一眼看得出
      c.lineWidth = r * 0.03;
      for (const degrees of [150, 160, 170]) {
        const angle = (degrees * Math.PI) / 180;
        c.beginPath();
        c.moveTo(cx + r * 0.7 * Math.cos(angle), cy + r * 0.7 * Math.sin(angle));
        c.lineTo(cx + r * 0.8 * Math.cos(angle), cy + r * 0.8 * Math.sin(angle));
        c.stroke();
      }
    };
    const drawDate = (c, d) => {
      c.lineWidth = Math.max(3, d.h * 0.06);
      c.strokeRect(d.x, d.y, d.w, d.h);
      c.font = `bold ${Math.round(d.h * 0.42)}px ${FONT}`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(d.text ?? '2026.12.15', d.x + d.w / 2, d.y + d.h / 2);
    };
    const drawSignature = (c, g) => {
      c.lineWidth = g.width;
      c.beginPath();
      const p = g.points;
      c.moveTo(p[0][0], p[0][1]);
      for (let i = 1; i + 1 < p.length; i += 2) {
        c.quadraticCurveTo(p[i][0], p[i][1], p[i + 1][0], p[i + 1][1]);
      }
      c.stroke();
    };
    const layers = [];
    if (o.lines?.length) {
      layers.push({
        role: 'text',
        ink: [26, 26, 30],
        density: 0.97,
        cov: mask((c) => {
          for (const line of o.lines) {
            c.font = `${line.size ?? 36}px ${FONT}`;
            c.textAlign = 'left';
            c.textBaseline = 'alphabetic';
            c.fillText(line.text, line.x, line.y);
          }
        }),
      });
    }
    for (const s of o.seals ?? []) {
      layers.push({
        role: s.role ?? 'target',
        ink: s.ink,
        density: s.density ?? 1,
        cov: mask((c) => drawSeal(c, s)),
      });
    }
    for (const d of o.dates ?? []) {
      layers.push({
        role: d.role ?? 'other',
        ink: d.ink,
        density: d.density ?? 1,
        cov: mask((c) => drawDate(c, d)),
      });
    }
    if (o.signature) {
      layers.push({
        role: 'target',
        ink: o.signature.ink ?? [24, 24, 30],
        density: o.signature.density ?? 0.95,
        cov: mask((c) => drawSignature(c, o.signature)),
      });
    }
    if (o.dust) {
      const next = rng((o.seed ?? 1) * 7 + 3);
      layers.push({
        role: o.dust.role ?? 'text',
        ink: o.dust.ink ?? [30, 30, 34],
        density: 0.9,
        cov: mask((c) => {
          const area = o.dust.area ?? { x: 0, y: 0, w: W, h: H };
          for (let i = 0; i < o.dust.count; i++) {
            const radius = (o.dust.size ?? 1.5) * (0.6 + 0.8 * next());
            c.beginPath();
            c.arc(area.x + next() * area.w, area.y + next() * area.h, radius, 0, Math.PI * 2);
            c.fill();
          }
        }),
      });
    }
    const unite = (role) => {
      const out = new Uint8Array(n);
      for (const layer of layers) {
        if (layer.role !== role) continue;
        for (let i = 0; i < n; i++) if (layer.cov[i] > out[i]) out[i] = layer.cov[i];
      }
      return out;
    };
    let truthSeal = unite('target');
    let truthText = unite('text');
    let truthOther = unite('other');

    // 合成：纸 × 光照 × 纹理，再乘上每一层的印迹（正片叠底），最后加噪点
    const shade = o.shade ?? { kind: 'none', min: 1 };
    const sigma = o.noise ?? 0;
    const grain = o.grain ?? 0;
    const inkNoise1 = lattice(W, H, 28, 101);
    const inkNoise2 = lattice(W, H, 6, 202);
    let pixels = new Uint8ClampedArray(n * 4);
    // 章（要提取的）里没有别的东西压着的地方，记下按纸色校正之后的颜色：“统一颜色”提出来的色该接近它
    const inkR = [];
    const inkG = [];
    const inkB = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        let t = 0;
        if (shade.kind === 'ltr') t = x / Math.max(1, W - 1);
        else if (shade.kind === 'diag') t = (x / Math.max(1, W - 1) + y / Math.max(1, H - 1)) / 2;
        const lit = (1 - (1 - shade.min) * t) * (1 + grain * (rand() + rand() - 1) * 2);
        let r = paper[0] * lit;
        let g = paper[1] * lit;
        let b = paper[2] * lit;
        for (const layer of layers) {
          const cov = layer.cov[i];
          if (cov === 0) continue;
          let d = (cov / 255) * layer.density;
          if (layer.role !== 'text') d *= 1 - 0.18 * inkNoise1(x, y) - 0.07 * inkNoise2(x, y);
          r *= 1 - d * (1 - layer.ink[0] / 255);
          g *= 1 - d * (1 - layer.ink[1] / 255);
          b *= 1 - d * (1 - layer.ink[2] / 255);
        }
        if (truthSeal[i] >= 242 && truthText[i] < 5 && truthOther[i] < 5 && i % 3 === 0) {
          inkR.push((r / (paper[0] * lit)) * 255);
          inkG.push((g / (paper[1] * lit)) * 255);
          inkB.push((b / (paper[2] * lit)) * 255);
        }
        if (sigma > 0) {
          const common = (rand() + rand() + rand() - 1.5) * 2 * sigma;
          r += common + (rand() - 0.5) * sigma * 0.6;
          g += common + (rand() - 0.5) * sigma * 0.6;
          b += common + (rand() - 0.5) * sigma * 0.6;
        }
        pixels[i * 4] = r;
        pixels[i * 4 + 1] = g;
        pixels[i * 4 + 2] = b;
        pixels[i * 4 + 3] = 255;
      }
    }

    // 模糊
    if (o.blur > 0) {
      const source = new OffscreenCanvas(W, H);
      source.getContext('2d').putImageData(new ImageData(pixels, W, H), 0, 0);
      const target = new OffscreenCanvas(W, H);
      const context = target.getContext('2d', { willReadFrequently: true });
      context.fillStyle = `rgb(${paper[0]}, ${paper[1]}, ${paper[2]})`;
      context.fillRect(0, 0, W, H);
      context.filter = `blur(${o.blur}px)`;
      context.drawImage(source, 0, 0);
      pixels = context.getImageData(0, 0, W, H).data;
    }

    // 倾斜、透视：目标像素按逆变换去原图上取（双线性），露出来的角落填成桌面的颜色；真值一起变
    if (o.warp) {
      const { degrees = 0, gx = 0, gy = 0 } = o.warp;
      const th = (degrees * Math.PI) / 180;
      const cs = Math.cos(th);
      const sn = Math.sin(th);
      const cx = W / 2;
      const cy = H / 2;
      const table = o.warp.table ?? [92, 78, 64];
      const out = new Uint8ClampedArray(n * 4);
      const outSeal = new Uint8Array(n);
      const outText = new Uint8Array(n);
      const outOther = new Uint8Array(n);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const dx = x - cx;
          const dy = y - cy;
          const w = 1 + gx * dx + gy * dy;
          const sx = (cs * dx + sn * dy) / w + cx;
          const sy = (-sn * dx + cs * dy) / w + cy;
          const o4 = (y * W + x) * 4;
          if (sx < 0 || sy < 0 || sx > W - 1 || sy > H - 1) {
            out[o4] = table[0];
            out[o4 + 1] = table[1];
            out[o4 + 2] = table[2];
            out[o4 + 3] = 255;
            continue;
          }
          const x0 = Math.floor(sx);
          const y0 = Math.floor(sy);
          const x1 = Math.min(W - 1, x0 + 1);
          const y1 = Math.min(H - 1, y0 + 1);
          const fx = sx - x0;
          const fy = sy - y0;
          const w00 = (1 - fx) * (1 - fy);
          const w10 = fx * (1 - fy);
          const w01 = (1 - fx) * fy;
          const w11 = fx * fy;
          const p00 = (y0 * W + x0) * 4;
          const p10 = (y0 * W + x1) * 4;
          const p01 = (y1 * W + x0) * 4;
          const p11 = (y1 * W + x1) * 4;
          for (let c = 0; c < 3; c++) {
            out[o4 + c] =
              pixels[p00 + c] * w00 +
              pixels[p10 + c] * w10 +
              pixels[p01 + c] * w01 +
              pixels[p11 + c] * w11;
          }
          out[o4 + 3] = 255;
          const q = y * W + x;
          const bilinear = (arr) =>
            arr[y0 * W + x0] * w00 +
            arr[y0 * W + x1] * w10 +
            arr[y1 * W + x0] * w01 +
            arr[y1 * W + x1] * w11;
          outSeal[q] = bilinear(truthSeal);
          outText[q] = bilinear(truthText);
          outOther[q] = bilinear(truthOther);
        }
      }
      pixels = out;
      truthSeal = outSeal;
      truthText = outText;
      truthOther = outOther;
    }

    // 真值的外框（章的覆盖大于 2% 的范围）
    let x0 = W;
    let y0 = H;
    let x1 = -1;
    let y1 = -1;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (truthSeal[y * W + x] <= 5) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    const middleOf = (list, picks) => {
      if (list.length === 0) return null;
      const values = Float32Array.from(picks ?? list.keys(), (k) => list[k]).sort();
      return Math.round(values[values.length >> 1]);
    };
    let ink = null;
    if (inkR.length > 0) {
      const order = Array.from(inkR.keys()).sort(
        (p, q) => inkR[p] + inkG[p] + inkB[p] - (inkR[q] + inkG[q] + inkB[q]),
      );
      const darkest = order.slice(0, Math.max(1, Math.floor(order.length * 0.4)));
      ink = {
        median: [middleOf(inkR), middleOf(inkG), middleOf(inkB)],
        dark: [middleOf(inkR, darkest), middleOf(inkG, darkest), middleOf(inkB, darkest)],
        samples: inkR.length,
      };
    }
    ex.truth[o.key] = {
      w: W,
      h: H,
      seal: truthSeal,
      text: truthText,
      other: truthOther,
      rgba: o.keepPixels ? new Uint8ClampedArray(pixels) : null,
      paper,
      ink,
    };
    const sealBox = x1 >= 0 ? { x0, y0, x1: x1 + 1, y1: y1 + 1 } : null;
    if (o.skipEncode) return { key: o.key, width: W, height: H, sealBox, ink };

    // 按 EXIF 方向把像素转成“相机存的样子”：显示（正的）= 把存的转回来
    let rawWidth = W;
    let rawHeight = H;
    let rawPixels = pixels;
    if (o.exif === 3 || o.exif === 6 || o.exif === 8) {
      const swap = o.exif !== 3;
      rawWidth = swap ? H : W;
      rawHeight = swap ? W : H;
      rawPixels = new Uint8ClampedArray(rawWidth * rawHeight * 4);
      for (let ry = 0; ry < rawHeight; ry++) {
        for (let rx = 0; rx < rawWidth; rx++) {
          let sx;
          let sy;
          if (o.exif === 3) {
            sx = W - 1 - rx;
            sy = H - 1 - ry;
          } else if (o.exif === 6) {
            sx = W - 1 - ry;
            sy = rx;
          } else {
            sx = ry;
            sy = H - 1 - rx;
          }
          const from = (sy * W + sx) * 4;
          const to = (ry * rawWidth + rx) * 4;
          rawPixels[to] = pixels[from];
          rawPixels[to + 1] = pixels[from + 1];
          rawPixels[to + 2] = pixels[from + 2];
          rawPixels[to + 3] = 255;
        }
      }
    }
    const canvas = new OffscreenCanvas(rawWidth, rawHeight);
    canvas.getContext('2d').putImageData(new ImageData(rawPixels, rawWidth, rawHeight), 0, 0);
    const mime = o.jpeg ? 'image/jpeg' : 'image/png';
    const blob = await canvas.convertToBlob({ type: mime, quality: o.jpeg ?? undefined });
    return {
      key: o.key,
      mime,
      b64: await toBase64(blob),
      width: W,
      height: H,
      rawWidth,
      rawHeight,
      sealBox,
      ink,
    };
  };

  // ---- 和真值比 ----

  /** 双线性取真值数组（0–255 → 0–1）；`u`、`v` 是连续的像素坐标（像素中心是 +0.5）。 */
  const sampler = (arr, TW, TH) => (u, v) => {
    const x = u - 0.5;
    const y = v - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    if (x0 < -1 || y0 < -1 || x0 >= TW || y0 >= TH) return 0;
    const fx = x - x0;
    const fy = y - y0;
    const at = (xx, yy) => (xx < 0 || yy < 0 || xx >= TW || yy >= TH ? 0 : arr[yy * TW + xx]);
    return (
      ((at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) +
        (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy) /
      255
    );
  };

  /** 在 `src`（宽 sw、高 sh）上做方形的最大值或最小值滤波（半径 radius，分横竖两遍）。 */
  const morph = (src, sw, sh, radius, wantMax) => {
    const tmp = new Float32Array(sw * sh);
    const out = new Float32Array(sw * sh);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        let best = wantMax ? -1 : 2;
        for (let k = Math.max(0, x - radius); k <= Math.min(sw - 1, x + radius); k++) {
          const v = src[y * sw + k];
          if (wantMax ? v > best : v < best) best = v;
        }
        tmp[y * sw + x] = best;
      }
    }
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        let best = wantMax ? -1 : 2;
        for (let k = Math.max(0, y - radius); k <= Math.min(sh - 1, y + radius); k++) {
          const v = tmp[k * sw + x];
          if (wantMax ? v > best : v < best) best = v;
        }
        out[y * sw + x] = best;
      }
    }
    return out;
  };

  /** 软交并比：`a`（aw×ah）放在 `t`（tw×th）的 (ox, oy) 处。 */
  const iouAt = (a, aw, ah, t, tw, th, ox, oy, sumA, sumT) => {
    let inter = 0;
    const rows = Math.min(ah, th - oy);
    const cols = Math.min(aw, tw - ox);
    for (let y = 0; y < rows; y++) {
      const ta = (y + oy) * tw + ox;
      const aa = y * aw;
      for (let x = 0; x < cols; x++) {
        const p = a[aa + x];
        const q = t[ta + x];
        inter += p < q ? p : q;
      }
    }
    const union = sumA + sumT - inter;
    return union > 0 ? inter / union : 0;
  };

  const shrink = (arr, aw, ah, k) => {
    const bw = Math.ceil(aw / k);
    const bh = Math.ceil(ah / k);
    const out = new Float32Array(bw * bh);
    for (let y = 0; y < ah; y++) {
      for (let x = 0; x < aw; x++)
        out[Math.floor(y / k) * bw + Math.floor(x / k)] += arr[y * aw + x];
    }
    for (let i = 0; i < out.length; i++) out[i] /= k * k;
    return { data: out, w: bw, h: bh };
  };

  const sum = (arr) => {
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    return s;
  };

  /** 在真值 `t`（tw×th）里找 `a`（aw×ah）放哪最合适：先缩小了粗找，再原尺寸细找。返回 `{ ox, oy, iou }`。 */
  const register = (a, aw, ah, t, tw, th) => {
    const maxX = Math.max(0, tw - aw);
    const maxY = Math.max(0, th - ah);
    const k = Math.max(1, Math.round(Math.min(aw, ah) / 70));
    let bestX = 0;
    let bestY = 0;
    if (k > 1 && (maxX > 0 || maxY > 0)) {
      const sa = shrink(a, aw, ah, k);
      const st = shrink(t, tw, th, k);
      const sumA = sum(sa.data);
      const sumT = sum(st.data);
      let best = -1;
      for (let cy = 0; cy <= Math.floor(maxY / k); cy++) {
        for (let cx = 0; cx <= Math.floor(maxX / k); cx++) {
          const score = iouAt(sa.data, sa.w, sa.h, st.data, st.w, st.h, cx, cy, sumA, sumT);
          if (score > best) {
            best = score;
            bestX = cx * k;
            bestY = cy * k;
          }
        }
      }
    } else if (maxX > 0 || maxY > 0) {
      bestX = Math.floor(maxX / 2);
      bestY = Math.floor(maxY / 2);
    }
    const sumA = sum(a);
    const sumT = sum(t);
    let best = -1;
    let ox = bestX;
    let oy = bestY;
    const span = k + 1;
    for (let y = Math.max(0, bestY - span); y <= Math.min(maxY, bestY + span); y++) {
      for (let x = Math.max(0, bestX - span); x <= Math.min(maxX, bestX + span); x++) {
        const score = iouAt(a, aw, ah, t, tw, th, x, y, sumA, sumT);
        if (score > best) {
          best = score;
          ox = x;
          oy = y;
        }
      }
    }
    return { ox, oy, iou: best };
  };

  const flipped = (a, aw, ah, flipX, flipY) => {
    const out = new Float32Array(aw * ah);
    for (let y = 0; y < ah; y++) {
      for (let x = 0; x < aw; x++) {
        out[y * aw + x] = a[(flipY ? ah - 1 - y : y) * aw + (flipX ? aw - 1 - x : x)];
      }
    }
    return out;
  };

  /**
   * 把存进库里的 PNG（`png`，Base64）和真值（`key`）比。`map` 是取回来那块图（`rw` × `rh`）的像素到真值图像素的仿射变换，
   * `ink` 是章应该有的颜色。判断的口径照 `stampExtractFixtures.ts` 的 `measureScene`：
   *   kept      该有的地方（真值覆盖 ≥ 0.95、离黑字和别的颜色几个像素以上、里面缩了 2 个像素）留下的比例（不透明度 ≥ 0.5）
   *   leftover  不该有的地方（离章 3 个像素以上，含黑字）有不透明度 > 0.1 的比例
   *   textTrace 黑字（覆盖 ≥ 0.5、离章 3 个像素以上）上有不透明度 > 0.1 的比例；otherTrace 是别的颜色的东西
   *   stray     不该有、也不是黑字的地方的杂点个数，对章的面积的比例（不看框画得多松）
   */
  ex.analyze = async ({ png, key, map, rw, rh, ink, band = 3 }) => {
    const truth = ex.truth[key];
    if (!truth) throw new Error(`没有这个真值：${key}`);
    const image = await decode(png);
    const w = image.width;
    const h = image.height;
    const px = image.context.getImageData(0, 0, w, h).data;
    const alpha = new Float32Array(w * h);
    for (let i = 0; i < alpha.length; i++) alpha[i] = px[i * 4 + 3] / 255;
    const sealAt = sampler(truth.seal, truth.w, truth.h);
    const textAt = sampler(truth.text, truth.w, truth.h);
    const otherAt = sampler(truth.other, truth.w, truth.h);
    const T = new Float32Array(rw * rh);
    const X = new Float32Array(rw * rh);
    const O = new Float32Array(rw * rh);
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const cx = x + 0.5;
        const cy = y + 0.5;
        const u = map.a * cx + map.c * cy + map.e;
        const v = map.b * cx + map.d * cy + map.f;
        T[y * rw + x] = sealAt(u, v);
        X[y * rw + x] = textAt(u, v);
        O[y * rw + x] = otherAt(u, v);
      }
    }
    // 对准：原样、左右翻、上下翻、转 180°，各找最合适的位置，原样的比别的高才算方向对
    const original = register(alpha, w, h, T, rw, rh);
    const variants = {
      flipX: register(flipped(alpha, w, h, true, false), w, h, T, rw, rh).iou,
      flipY: register(flipped(alpha, w, h, false, true), w, h, T, rw, rh).iou,
      rotate180: register(flipped(alpha, w, h, true, true), w, h, T, rw, rh).iou,
    };
    const { ox, oy } = original;
    const full = new Float32Array(rw * rh);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (y + oy < rh && x + ox < rw) full[(y + oy) * rw + x + ox] = alpha[y * w + x];
      }
    }
    const nearSeal = morph(T, rw, rh, band, true);
    const insideSeal = morph(T, rw, rh, 2, false);
    const nearText = morph(X, rw, rh, 4, true);
    const nearOther = morph(O, rw, rh, 4, true);
    let should = 0;
    let kept = 0;
    let shouldNot = 0;
    let leftover = 0;
    let textPixels = 0;
    let textTrace = 0;
    let otherPixels = 0;
    let otherTrace = 0;
    let stray = 0;
    let sealArea = 0;
    let sx0 = rw;
    let sy0 = rh;
    let sx1 = -1;
    let sy1 = -1;
    for (let i = 0; i < rw * rh; i++) {
      const a = full[i];
      if (T[i] >= 0.5) {
        sealArea++;
        const x = i % rw;
        const y = (i - x) / rw;
        if (x < sx0) sx0 = x;
        if (x > sx1) sx1 = x;
        if (y < sy0) sy0 = y;
        if (y > sy1) sy1 = y;
      }
      if (insideSeal[i] >= 0.95 && nearText[i] < 0.02 && nearOther[i] < 0.02) {
        should++;
        if (a >= 0.5) kept++;
      } else if (nearSeal[i] < 0.02) {
        shouldNot++;
        if (a > 0.1) leftover++;
      }
      if (nearSeal[i] < 0.02) {
        if (X[i] >= 0.5) {
          textPixels++;
          if (a > 0.1) textTrace++;
        } else if (O[i] >= 0.5) {
          otherPixels++;
          if (a > 0.1) otherTrace++;
        } else if (a > 0.1) {
          stray++;
        }
      }
    }
    // 颜色：不透明度接近满的像素，三个通道各取中位数
    const channel = [[], [], []];
    let transparent = 0;
    let minAlpha = 255;
    let maxAlpha = 0;
    const palette = new Set();
    for (let i = 0; i < w * h; i++) {
      const a = px[i * 4 + 3];
      if (a === 0) transparent++;
      if (a < minAlpha) minAlpha = a;
      if (a > maxAlpha) maxAlpha = a;
      if (a >= 250) {
        for (let c = 0; c < 3; c++) channel[c].push(px[i * 4 + c]);
      }
      if (a >= 128 && palette.size < 100) {
        palette.add((px[i * 4] << 16) | (px[i * 4 + 1] << 8) | px[i * 4 + 2]);
      }
    }
    const middle = (list) => {
      if (list.length === 0) return null;
      list.sort((p, q) => p - q);
      return list[list.length >> 1];
    };
    const color = channel.map(middle);
    // 和“照片上看到的印色”（按纸色校正之后的中位数）比；也记下和造图时写的墨色、最深的 40% 的差
    const seen = truth.ink?.median ?? ink;
    const diff = (a, b) => (a[0] === null ? 255 : Math.max(...a.map((v, c) => Math.abs(v - b[c]))));
    const colorError = diff(color, seen);
    const colorErrorNominal = diff(color, ink);
    const colorErrorDark = truth.ink ? diff(color, truth.ink.dark) : colorError;
    const corner = (x, y) => px[(y * w + x) * 4 + 3];
    const original2 = original.iou;
    const others = Math.max(variants.flipX, variants.flipY, variants.rotate180);
    return {
      width: w,
      height: h,
      offset: { x: ox, y: oy },
      iou: original2,
      iouFlipX: variants.flipX,
      iouFlipY: variants.flipY,
      iouRotate180: variants.rotate180,
      orientationOk: original2 > others + 0.02,
      kept: should === 0 ? 1 : kept / should,
      should,
      leftover: shouldNot === 0 ? 0 : leftover / shouldNot,
      textPixels,
      textTrace: textPixels === 0 ? 0 : textTrace / textPixels,
      otherPixels,
      otherTrace: otherPixels === 0 ? 0 : otherTrace / otherPixels,
      stray: sealArea === 0 ? 0 : stray / sealArea,
      sealArea,
      sealBox: sx1 >= 0 ? { width: sx1 + 1 - sx0, height: sy1 + 1 - sy0 } : null,
      color,
      colorError,
      colorErrorNominal,
      colorErrorDark,
      seenInk: truth.ink?.median ?? null,
      distinctColors: palette.size,
      transparentShare: transparent / (w * h),
      minAlpha,
      maxAlpha,
      corners: [corner(0, 0), corner(w - 1, 0), corner(0, h - 1), corner(w - 1, h - 1)],
    };
  };

  /** 几张提取结果放大了排成一张图：每格上面一块白底、下面一块灰底（灰底上看得出边缘有没有白边）。 */
  ex.sheet = async ({ items, cell = 300, columns = 3 }) => {
    const rows = Math.ceil(items.length / columns);
    const label = 26;
    const cellH = label + cell * 2 + 10;
    const canvas = new OffscreenCanvas(columns * (cell + 10) + 10, rows * cellH + 10);
    const c = canvas.getContext('2d');
    c.fillStyle = '#d8d8d8';
    c.fillRect(0, 0, canvas.width, canvas.height);
    let index = 0;
    for (const item of items) {
      const col = index % columns;
      const row = Math.floor(index / columns);
      const x0 = 10 + col * (cell + 10);
      const y0 = 10 + row * cellH;
      c.fillStyle = '#000';
      c.font = '15px "Microsoft YaHei", sans-serif';
      c.textBaseline = 'top';
      c.fillText(item.label, x0, y0 + 4);
      const { bitmap } = await decode(item.png);
      const scale = Math.min(cell / bitmap.width, cell / bitmap.height, 6);
      const dw = Math.round(bitmap.width * scale);
      const dh = Math.round(bitmap.height * scale);
      c.imageSmoothingEnabled = scale < 2;
      for (const [k, back] of ['#ffffff', '#777777'].entries()) {
        const y = y0 + label + k * cell;
        c.fillStyle = back;
        c.fillRect(x0, y, cell, cell);
        c.drawImage(
          bitmap,
          x0 + Math.round((cell - dw) / 2),
          y + Math.round((cell - dh) / 2),
          dw,
          dh,
        );
      }
      index++;
    }
    return toBase64(await canvas.convertToBlob({ type: 'image/png' }));
  };

  /** 把一张 PNG 的一块放大（最近邻，看得见每个像素），白底和灰底各一半并排；返回 PNG 的 Base64。 */
  ex.zoom = async ({ png, x, y, w, h, scale }) => {
    const { bitmap } = await decode(png);
    const canvas = new OffscreenCanvas(w * scale * 2 + 30, h * scale + 20);
    const c = canvas.getContext('2d');
    c.fillStyle = '#d8d8d8';
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.imageSmoothingEnabled = false;
    for (const [k, back] of ['#ffffff', '#777777'].entries()) {
      const x0 = 10 + k * (w * scale + 10);
      c.fillStyle = back;
      c.fillRect(x0, 10, w * scale, h * scale);
      c.drawImage(bitmap, x, y, w, h, x0, 10, w * scale, h * scale);
    }
    return toBase64(await canvas.convertToBlob({ type: 'image/png' }));
  };

  /** 来源图（左边的画布）是不是摆正的：按场景 `key` 的像素缩成同样大小，和原样、转 180°、左右翻、上下翻比相关。 */
  ex.stageOrientation = (key) => {
    const truth = ex.truth[key];
    const canvas = document.querySelector(
      'dialog.mg-extract-dialog canvas.mg-extract-source-canvas',
    );
    if (!truth?.rgba || !canvas) return null;
    const side = 48;
    const gray = (source, sw, sh, flipX, flipY) => {
      const small = new OffscreenCanvas(side, side);
      const context = small.getContext('2d', { willReadFrequently: true });
      context.fillStyle = '#fff';
      context.fillRect(0, 0, side, side);
      context.save();
      context.translate(flipX ? side : 0, flipY ? side : 0);
      context.scale(flipX ? -1 : 1, flipY ? -1 : 1);
      context.drawImage(source, 0, 0, sw, sh, 0, 0, side, side);
      context.restore();
      const { data } = context.getImageData(0, 0, side, side);
      const out = new Float32Array(side * side);
      for (let i = 0; i < out.length; i++)
        out[i] = data[i * 4] * 0.3 + data[i * 4 + 1] * 0.59 + data[i * 4 + 2] * 0.11;
      return out;
    };
    const correlation = (p, q) => {
      let mp = 0;
      let mq = 0;
      for (let i = 0; i < p.length; i++) {
        mp += p[i];
        mq += q[i];
      }
      mp /= p.length;
      mq /= q.length;
      let pq = 0;
      let pp = 0;
      let qq = 0;
      for (let i = 0; i < p.length; i++) {
        pq += (p[i] - mp) * (q[i] - mq);
        pp += (p[i] - mp) ** 2;
        qq += (q[i] - mq) ** 2;
      }
      return pq / Math.sqrt(pp * qq || 1);
    };
    const source = new OffscreenCanvas(truth.w, truth.h);
    source.getContext('2d').putImageData(new ImageData(truth.rgba, truth.w, truth.h), 0, 0);
    const shown = gray(canvas, canvas.width, canvas.height, false, false);
    const sameAspect = Math.abs(canvas.width / canvas.height - truth.w / truth.h) < 0.03;
    return {
      sameAspect,
      identity: correlation(shown, gray(source, truth.w, truth.h, false, false)),
      rotate180: correlation(shown, gray(source, truth.w, truth.h, true, true)),
      flipX: correlation(shown, gray(source, truth.w, truth.h, true, false)),
      flipY: correlation(shown, gray(source, truth.w, truth.h, false, true)),
    };
  };

  /**
   * 自检用：按真值造一张“提取结果”——章的覆盖当不透明度，统一一种颜色，裁到外框加 `margin`。
   * `box` 是真值图上的范围（`x`、`y`、`w`、`h`）；`flipX`、`flipY` 翻过来；`grow` 向外长这么多像素（模拟一圈光晕）；
   * `leftHalf` 只留左半（模拟丢了一半）。
   */
  ex.fakeResult = async ({
    key,
    box,
    color,
    flipX = false,
    flipY = false,
    grow = 0,
    leftHalf = false,
    margin = 4,
  }) => {
    const truth = ex.truth[key];
    const { w, h } = box;
    let a = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++)
        a[y * w + x] = truth.seal[(box.y + y) * truth.w + box.x + x] / 255;
    }
    if (grow > 0) a = morph(a, w, h, grow, true);
    if (leftHalf) {
      for (let y = 0; y < h; y++) for (let x = Math.floor(w / 2); x < w; x++) a[y * w + x] = 0;
    }
    let x0 = w;
    let y0 = h;
    let x1 = -1;
    let y1 = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (a[y * w + x] <= 0.01) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    x0 = Math.max(0, x0 - margin);
    y0 = Math.max(0, y0 - margin);
    x1 = Math.min(w - 1, x1 + margin);
    y1 = Math.min(h - 1, y1 + margin);
    const cw = x1 - x0 + 1;
    const ch = y1 - y0 + 1;
    const crop = new Float32Array(cw * ch);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) crop[y * cw + x] = a[(y0 + y) * w + x0 + x];
    }
    const shown = flipped(crop, cw, ch, flipX, flipY);
    const data = new Uint8ClampedArray(cw * ch * 4);
    for (let i = 0; i < cw * ch; i++) {
      data[i * 4] = color[0];
      data[i * 4 + 1] = color[1];
      data[i * 4 + 2] = color[2];
      data[i * 4 + 3] = Math.round(shown[i] * 255);
    }
    const canvas = new OffscreenCanvas(cw, ch);
    canvas.getContext('2d').putImageData(new ImageData(data, cw, ch), 0, 0);
    return { b64: await toBase64(await canvas.convertToBlob({ type: 'image/png' })), x: x0, y: y0 };
  };

  /** PNG（Base64）上取几个点的颜色（四舍五入到像素）。 */
  ex.samplePng = async (png, points) => {
    const image = await decode(png);
    return points.map(([x, y]) => {
      const px = Math.min(image.width - 1, Math.max(0, Math.round(x)));
      const py = Math.min(image.height - 1, Math.max(0, Math.round(y)));
      return Array.from(image.context.getImageData(px, py, 1, 1).data);
    });
  };

  /** 一张 PNG 里最“实”的地方：不透明度 ≥ 250、周围 `radius` 个像素以内也都是的像素，按到边的距离挑最里面的几个。 */
  ex.solidPoints = async (png, radius, count) => {
    const image = await decode(png);
    const { width: w, height: h } = image;
    const { data } = image.context.getImageData(0, 0, w, h);
    const solid = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) solid[i] = data[i * 4 + 3] >= 250 ? 1 : 0;
    const inner = morph(solid, w, h, radius, false);
    const found = [];
    for (let i = 0; i < w * h; i++) if (inner[i] === 1) found.push(i);
    // 在里面的点里隔得远一些地挑
    const picked = [];
    const stride = Math.max(1, Math.floor(found.length / count));
    for (let k = 0; k < found.length && picked.length < count; k += stride) {
      picked.push([(found[k] % w) + 0.5, Math.floor(found[k] / w) + 0.5]);
    }
    return { width: w, height: h, points: picked, total: found.length };
  };

  /** 不透明度 ≥ 0.1 的外框（像素），没有墨时返回 null。 */
  const inkBounds = (data, w, h) => {
    let x0 = w;
    let y0 = h;
    let x1 = -1;
    let y1 = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] < 26) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
  };

  /** 一张 PNG 的不透明度：裁到有墨的外框，按外框中心分成四块，各块的总量（比形状的朝向用）。 */
  ex.quadrants = async (png) => {
    const image = await decode(png);
    const { width: w, height: h } = image;
    const { data } = image.context.getImageData(0, 0, w, h);
    const b = inkBounds(data, w, h);
    if (!b) return null;
    const cx = (b.x0 + b.x1) / 2;
    const cy = (b.y0 + b.y1) / 2;
    const mass = { tl: 0, tr: 0, bl: 0, br: 0 };
    for (let y = b.y0; y < b.y1; y++) {
      for (let x = b.x0; x < b.x1; x++) {
        const a = data[(y * w + x) * 4 + 3] / 255;
        if (a < 0.1) continue;
        mass[(y < cy ? 't' : 'b') + (x < cx ? 'l' : 'r')] += a;
      }
    }
    return { width: b.x1 - b.x0, height: b.y1 - b.y0, ...mass };
  };

  /** 两张 PNG 的形状像不像：各自裁到有墨的外框、缩成 128×128，比不透明度的交并比（0–1）。 */
  ex.shapeIou = async (pngA, pngB) => {
    const side = 128;
    const alphaOf = async (png) => {
      const image = await decode(png);
      const { width: w, height: h } = image;
      const b = inkBounds(image.context.getImageData(0, 0, w, h).data, w, h);
      if (!b) return null;
      const canvas = new OffscreenCanvas(side, side);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.imageSmoothingQuality = 'high';
      context.drawImage(image.bitmap, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 0, 0, side, side);
      const { data } = context.getImageData(0, 0, side, side);
      return Float32Array.from({ length: side * side }, (_, i) => data[i * 4 + 3] / 255);
    };
    const a = await alphaOf(pngA);
    const b = await alphaOf(pngB);
    if (!a || !b) return 0;
    let inter = 0;
    let union = 0;
    for (let i = 0; i < a.length; i++) {
      inter += Math.min(a[i], b[i]);
      union += Math.max(a[i], b[i]);
    }
    return union > 0 ? inter / union : 0;
  };

  /** 预览画布和一张 PNG（存进库里的）的不透明度逐像素比：大小一样时返回最大差，不一样返回大小。 */
  ex.comparePreview = async (png) => {
    const canvas = document.querySelector('dialog.mg-extract-dialog canvas.mg-extract-result');
    if (!canvas) return null;
    const image = await decode(png);
    if (image.width !== canvas.width || image.height !== canvas.height) {
      return { sizeMismatch: [canvas.width, canvas.height, image.width, image.height] };
    }
    const a = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    const b = image.context.getImageData(0, 0, image.width, image.height).data;
    let maxDiff = 0;
    for (let i = 3; i < a.length; i += 4) maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i]));
    return { maxAlphaDiff: maxDiff, width: image.width, height: image.height };
  };
}

// ---------- 样本 ----------

const SENTENCES = [
  '货物已按合同约定装船，数量与提单记载一致。',
  '收货人须凭正本提单提货，电放提单不另出具正本。',
  '运费预付，目的港费用由收货人承担，请核对。',
  '本单一式三份，其中一份完成提货手续后其余失效。',
];
const RED_INK = [205, 42, 46];
const BLUE_INK = [30, 70, 190];
const BLACK_INK = [24, 24, 30];
/** 一整版的扫描件：A4、150 dpi */
const SCAN = { width: 1240, height: 1754 };
const A4 = { width: 595, height: 842 };
/** 章在扫描件上的位置：几行黑字从它下面穿过 */
const SEAL_AT = { cx: 790, cy: 1210, r: 130 };

/** 满页的黑字，一行一行；日期章那一块让开；有四行穿过章。 */
function scanLines() {
  const lines = [];
  for (let y = 150, k = 0; y < 1680; y += 68, k++) {
    if (y > 520 && y < 700) continue;
    lines.push({ x: 130, y, size: 36, text: SENTENCES[k % SENTENCES.length] });
  }
  return lines;
}

/** 红章的扫描件：灰黄的纸、左暗右亮、黑字压着章、旁边有一枚蓝色的日期章。JPEG 压缩。 */
const scanRed = {
  key: 'scanRed',
  ...SCAN,
  seed: 11,
  paper: [233, 227, 206],
  shade: { kind: 'ltr', min: 0.94 },
  noise: 1.8,
  grain: 0.01,
  lines: scanLines(),
  seals: [{ ...SEAL_AT, ink: RED_INK, density: 0.92 }],
  dates: [{ x: 150, y: 560, w: 300, h: 100, ink: BLUE_INK, density: 0.9 }],
  jpeg: 0.9,
};
/** 同一个位置上盖的是蓝章：换页时框不动，内容换了 */
const scanBlue = {
  key: 'scanBlue',
  ...SCAN,
  seed: 12,
  paper: [233, 227, 206],
  shade: { kind: 'ltr', min: 0.94 },
  noise: 1.8,
  grain: 0.01,
  lines: scanLines(),
  seals: [{ ...SEAL_AT, ink: BLUE_INK, density: 0.92 }],
  jpeg: 0.9,
};

/** 造两份扫描件的 JPEG（在一个没开文档的程序里画），存进 work 里；真值每个会话自己重画（固定的伪随机数，画出来一样）。 */
let scansCache = null;
async function getScans() {
  if (scansCache) return scansCache;
  const run = await start([]);
  try {
    const made = {};
    for (const opts of [scanRed, scanBlue]) {
      const scene = await run.page.evaluate((o) => window.__ex.makeScene(o), opts);
      made[opts.key] = {
        jpeg: Buffer.from(scene.b64, 'base64'),
        width: scene.width,
        height: scene.height,
        sealBox: scene.sealBox,
      };
      writeFileSync(join(work, `${opts.key}.jpg`), made[opts.key].jpeg);
    }
    scansCache = made;
  } finally {
    await stop(run, 'scans');
  }
  return scansCache;
}

/** 在页面里画出一张场景（只要真值，不编码）。 */
function ensureTruth(page, opts) {
  return page.evaluate((o) => window.__ex.makeScene(o), { ...opts, skipEncode: true });
}

// ---------- 提取对话框的操作 ----------

const readDialog = (page) => page.evaluate(() => window.__ex.dialog());
const callsOf = (page, label) =>
  page.evaluate((wanted) => window.__ex.calls.filter((call) => call.label === wanted), label);
const clearCalls = (page) =>
  page.evaluate(() => {
    window.__ex.calls.length = 0;
    window.__ex.draws.length = 0;
    window.__ex.pointerUps.length = 0;
    window.__ex.inputs.length = 0;
  });
const libraryButton = (page) => page.getByRole('button', { name: '印章库', exact: true });

async function openLibrary(page) {
  await libraryButton(page).click();
  const dialog = page.locator(LIBRARY);
  await dialog.waitFor();
  await dialog.getByText('正在读取印章库…').waitFor({ state: 'hidden' });
  return dialog;
}

/**
 * 在印章库对话框里点「提取印章…」（印章库没开就先开；`tab` 是“签名”时先切过去），等提取对话框出来。
 * `ready` 为 `page` 时再等页面的缩略图出来。
 */
async function openExtract(page, { tab = null, ready = null } = {}) {
  if ((await page.locator(LIBRARY).count()) === 0) await openLibrary(page);
  if (tab) {
    await page.locator(`${LIBRARY} .mg-stamp-library-tabs button`).filter({ hasText: tab }).click();
  }
  await page.locator(`${LIBRARY} button.mg-stamp-library-extract`).click();
  await page.locator(DIALOG).waitFor();
  if (ready === 'page') {
    await waitFor(
      '页面的缩略图出来了',
      async () => {
        const state = await readDialog(page);
        return state?.stage?.canvas && state.stageBusy === 'false' ? state : null;
      },
      15_000,
    );
  }
  return readDialog(page);
}

/** 停手后等预览：先等过去抖的 200 ms，再等“正在取图”的标记没了。 */
async function settle(page, timeout = 20_000) {
  await sleep(DEBOUNCE_WAIT);
  await page.waitForFunction(
    () =>
      document
        .querySelector('dialog.mg-extract-dialog .mg-extract-preview-area')
        ?.getAttribute('aria-busy') === 'false',
    null,
    { timeout, polling: 25 },
  );
  await sleep(80);
}

const stageBox = async (page) => {
  const box = await page.locator(`${DIALOG} .mg-extract-stage`).boundingBox();
  if (!box) throw new Error('没有来源图');
  return box;
};

/**
 * 在来源图上按图的比例拖：从 `from` 拖到 `to`（比例，可以超出 0–1）；`hold` 为真时不松手。
 * 先按下、挪几个像素，等界面稳住（第一次画框时提示文字消失，对话框会重新居中，来源图会动一下），
 * 再按新的位置算终点：和真人“看着框拖”一样。`adapt` 为假时终点按按下之前的位置算。
 */
async function dragOnStage(page, from, to, { steps = 8, hold = false, adapt = true } = {}) {
  const first = await stageBox(page);
  const place = (rect, p) => ({ x: rect.x + p.x * rect.width, y: rect.y + p.y * rect.height });
  const a = place(first, from);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  let rect = first;
  if (adapt) {
    const b = place(first, to);
    // 先往终点的方向挪一小步
    await page.mouse.move(a.x + (b.x - a.x) * 0.1, a.y + (b.y - a.y) * 0.1, { steps: 2 });
    await sleep(60);
    rect = await stageBox(page);
  }
  const target = place(rect, to);
  await page.mouse.move(target.x, target.y, { steps });
  if (!hold) await page.mouse.up();
}

/** 最近一次松手到随后第一次画预览（`putImageData`）的毫秒数，和这期间发了几次 `render.region`。 */
const releaseToPreview = (page) =>
  page.evaluate(() => {
    const ex = window.__ex;
    const up = ex.pointerUps.at(-1) ?? null;
    const draw = up === null ? null : ex.draws.find((d) => d.kind === 'preview' && d.t > up);
    const regions = ex.calls.filter(
      (c) => c.label === 'render.region' && up !== null && c.t0 >= up,
    );
    return {
      ms: draw ? Math.round(draw.t - up) : null,
      regionRequests: regions.length,
      engineMs:
        regions.length > 0 && regions[0].t1 ? Math.round(regions[0].t1 - regions[0].t0) : null,
    };
  });

/** 让下一次（或接下来 `count` 次）这个命令的应答晚 `ms` 毫秒到；`hold` 为真时扣住，直到 `releaseHeld`。 */
const delayNext = (page, label, { ms = 0, hold = false, count = 1 } = {}) =>
  page.evaluate(
    ([label, rule]) => window.__ex.delays.set(label, rule),
    [label, { ms, hold, remaining: count }],
  );
const releaseHeld = (page, label) => page.evaluate((name) => window.__ex.release(name), label);

/** 章的外框（扫描图像素）换成显示出来的页面上的框（比例）：外框四边各放大 `margin`（比例）。 */
function sealFrame(g, image, sealBox, margin = 0.2) {
  const corners = [
    [sealBox.x0, sealBox.y0],
    [sealBox.x1, sealBox.y0],
    [sealBox.x0, sealBox.y1],
    [sealBox.x1, sealBox.y1],
  ].map((point) => scanToDisplay(g, image, point));
  const [dw, dh] = g.display;
  const xs = corners.map((c) => c[0] / dw);
  const ys = corners.map((c) => c[1] / dh);
  const seal = {
    x0: Math.min(...xs),
    y0: Math.min(...ys),
    x1: Math.max(...xs),
    y1: Math.max(...ys),
  };
  const mx = (seal.x1 - seal.x0) * margin;
  const my = (seal.y1 - seal.y0) * margin;
  return {
    from: { x: seal.x0 - mx, y: seal.y0 - my },
    to: { x: seal.x1 + mx, y: seal.y1 + my },
    seal,
  };
}

/** 框（图的比例）对应的用户空间矩形 `[left, bottom, right, top]`：界面该发给引擎的。 */
function userRectOfBox(g, box) {
  const [dw, dh] = g.display;
  const p = displayToUser(g, [box.x * dw, box.y * dh]);
  const q = displayToUser(g, [(box.x + box.width) * dw, (box.y + box.height) * dh]);
  return [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[0], q[0]), Math.max(p[1], q[1])];
}

const sameNumbers = (actual, expected, tolerance) =>
  Array.isArray(actual) &&
  actual.length === expected.length &&
  expected.every((value, i) => near(actual[i], value, tolerance));

/** 页面来源的默认分辨率：400 dpi，长边超过 1600 像素时调低，不低于 72；总是整数（引擎不收小数）。 */
function expectedDpi(widthPt, heightPt) {
  const fitting = (1600 * 72) / Math.max(widthPt, heightPt);
  return Math.floor(Math.max(72, Math.min(400, fitting)) + 1e-6);
}

/** 点「存入印章库」，等对话框关掉。 */
async function submitExtract(page) {
  await page.locator(`${DIALOG} button[type="submit"]`).click();
  await page.locator(DIALOG).waitFor({ state: 'detached', timeout: 20_000 });
}

const libraryEntries = async (page) => {
  const result = await invokeTry(page, 'stamp_library_list');
  if (result.err) throw new Error(`stamp_library_list：${JSON.stringify(result.err)}`);
  return result.ok;
};

async function readStamp(page, kind, id) {
  const result = await invokeTry(page, 'stamp_library_read', { kind, id });
  if (result.err) throw new Error(`stamp_library_read：${JSON.stringify(result.err)}`);
  return { ...result.ok, bytes: Buffer.from(result.ok.data, 'base64') };
}

/** 点存入之后：库里新多的那一条（按内容的哈希是 id）读出来。 */
async function saveAndRead(page, kind = 'seal') {
  const before = (await libraryEntries(page)).map((entry) => entry.id);
  await submitExtract(page);
  const after = await libraryEntries(page);
  const added = after.filter((entry) => !before.includes(entry.id));
  if (added.length !== 1) {
    throw new Error(
      `存入之后库里新多了 ${added.length} 条（之前 ${before.length}，之后 ${after.length}）`,
    );
  }
  const entry = added[0];
  const stamp = await readStamp(page, kind, entry.id);
  return { entry, ...stamp, count: after.length };
}

function pngFacts(bytes) {
  return {
    signature: bytes.subarray(0, 8).equals(PNG_SIGNATURE),
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    bitDepth: bytes[24],
    colorType: bytes[25],
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

const analyzeStamp = (page, args) =>
  page.evaluate((a) => window.__ex.analyze(a), { ...args, png: args.bytes.toString('base64') });

/** 最后一次成功的 `render.region`（按发出的先后）。 */
const lastRegion = (page) =>
  page.evaluate(() => {
    const done = window.__ex.calls.filter((c) => c.label === 'render.region' && c.ok);
    return done.length > 0 ? done[done.length - 1] : null;
  });

/** 提取结果和真值比的几条断言（口径见 `ex.analyze`）；返回精简后的数字。 */
function expectQuality(label, m, options = {}) {
  const { keptMin = 0.95, leftoverMax = 0.01, traceMax = 0.01, colorMax = 40 } = options;
  expectThat(label, m.should > 500, '真值里有足够多“该有章”的像素可比', m.should);
  expectThat(
    label,
    m.kept >= keptMin,
    `章该有的地方至少 ${keptMin * 100}% 不透明度 ≥ 0.5`,
    round3(m.kept),
  );
  expectThat(
    label,
    m.leftover <= leftoverMax,
    `不该有的地方不到 ${leftoverMax * 100}% 不透明度 > 0.1`,
    round3(m.leftover),
  );
  expectThat(label, m.textTrace <= traceMax, '黑字没有留下痕迹（章以外原来是黑字的地方透明）', {
    trace: round3(m.textTrace),
    pixels: m.textPixels,
  });
  expectThat(label, m.otherTrace <= traceMax, '别的颜色的字、章没有留下痕迹', {
    trace: round3(m.otherTrace),
    pixels: m.otherPixels,
  });
  expectThat(
    label,
    m.colorError <= colorMax,
    `颜色偏差不大（和照片上看到的印色，三个通道最大差 ≤ ${colorMax}）`,
    { color: m.color, seen: m.seenInk, error: m.colorError, nominalError: m.colorErrorNominal },
  );
  expectThat(label, m.orientationOk, '上下左右方向没有颠倒（原样的交并比比翻转的都高）', {
    iou: round3(m.iou),
    flipX: round3(m.iouFlipX),
    flipY: round3(m.iouFlipY),
    rotate180: round3(m.iouRotate180),
  });
  expectThat(label, m.transparentShare > 0.05 && m.minAlpha === 0, '背景是透明的', {
    transparent: round3(m.transparentShare),
    minAlpha: m.minAlpha,
  });
  return {
    size: [m.width, m.height],
    iou: round3(m.iou),
    kept: round3(m.kept),
    leftover: round3(m.leftover),
    textTrace: round3(m.textTrace),
    otherTrace: round3(m.otherTrace),
    stray: round3(m.stray),
    color: m.color,
    seenInk: m.seenInk,
    colorError: m.colorError,
    colorErrorNominal: m.colorErrorNominal,
    sealBox: m.sealBox,
  };
}

/** 把几张提取结果排成一张图存下来（白底和灰底各一行），用 Read 看。 */
async function saveSheet(page, name, items, options = {}) {
  const b64 = await page.evaluate((a) => window.__ex.sheet(a), { items, ...options });
  saveImage(name, b64);
}

// ---------- 会话 S：自检 ----------

async function sessionS() {
  const run = await start([]);
  const { page } = run;
  try {
    await step('S1 量具：真值、对准、方向', page, async () => {
      const scene = await ensureTruth(page, scanRed);
      const { sealBox } = scene;
      observe('S1-真值外框', sealBox);
      // 在真值图上取包住章的一块（四周多 60 像素），当作“框”
      const box = {
        x: sealBox.x0 - 60,
        y: sealBox.y0 - 60,
        w: sealBox.x1 - sealBox.x0 + 120,
        h: sealBox.y1 - sealBox.y0 + 120,
      };
      const map = { a: 1, b: 0, c: 0, d: 1, e: box.x, f: box.y };
      const run1 = async (label, patch) => {
        const fake = await page.evaluate((a) => window.__ex.fakeResult(a), {
          key: 'scanRed',
          box,
          // 颜色用照片上实际看到的印色（按纸色校正过的中位数），不是标称的 RED_INK
          color: scene.ink.median,
          ...patch,
        });
        return page.evaluate((a) => window.__ex.analyze(a), {
          png: fake.b64,
          key: 'scanRed',
          map,
          rw: box.w,
          rh: box.h,
          ink: RED_INK,
          label,
        });
      };
      const exact = await run1('原样', {});
      observe('S1-原样', expectQualitySilent(exact));
      expectThat('S1 原样', exact.kept >= 0.99, '按真值造的结果：留下 ≥99%', round3(exact.kept));
      expectThat('S1 原样', exact.leftover <= 0.002, '多出来的 ≤0.2%', round3(exact.leftover));
      expectThat('S1 原样', exact.textTrace === 0, '黑字没有痕迹', exact.textTrace);
      expectThat('S1 原样', exact.iou >= 0.97, '交并比 ≥0.97', round3(exact.iou));
      expectThat('S1 原样', exact.orientationOk, '方向判断为对', {
        iou: exact.iou,
        flipX: exact.iouFlipX,
      });
      expectThat('S1 原样', exact.colorError === 0, '颜色没偏差', exact.colorError);
      for (const [label, patch] of [
        ['左右翻', { flipX: true }],
        ['上下翻', { flipY: true }],
        ['转 180°', { flipX: true, flipY: true }],
      ]) {
        const flipped = await run1(label, patch);
        observe(`S1-${label}`, {
          iou: round3(flipped.iou),
          flipX: round3(flipped.iouFlipX),
          flipY: round3(flipped.iouFlipY),
          rotate180: round3(flipped.iouRotate180),
        });
        // 翻过来的图，在“翻回去”的那个变体上交并比最高，所以原样的交并比比不过它
        expectThat(`S1 ${label}`, !flipped.orientationOk, '翻过来的结果，方向判断为不对', {
          iou: flipped.iou,
          flipX: flipped.iouFlipX,
          flipY: flipped.iouFlipY,
          rotate180: flipped.iouRotate180,
        });
      }
      const halo = await run1('光晕', { grow: 6 });
      observe('S1-光晕', { leftover: round3(halo.leftover), stray: round3(halo.stray) });
      expectThat(
        'S1 光晕',
        halo.stray > 0.05,
        '外面长了一圈 6 像素的光晕，“多出来的杂点”比例看得出来',
        round3(halo.stray),
      );
      const half = await run1('丢一半', { leftHalf: true });
      observe('S1-丢一半', { kept: round3(half.kept) });
      expectThat(
        'S1 丢一半',
        half.kept < 0.7,
        '只留左半，“该有的留下”比例明显低',
        round3(half.kept),
      );
    });
  } finally {
    await stop(run, 'S');
  }
}

/** 自检里只要数字，不记发现的问题。 */
function expectQualitySilent(m) {
  return {
    size: [m.width, m.height],
    iou: round3(m.iou),
    kept: round3(m.kept),
    leftover: round3(m.leftover),
    stray: round3(m.stray),
  };
}

// ---------- 会话 A：主路径 ----------

async function selectedImage(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    if (doc.selection.length !== 1) return null;
    for (const entry of doc.snapshot.pages) {
      const object = entry.objects.find((o) => o.id === doc.selection[0]);
      if (object?.image) {
        return {
          id: object.id,
          name: object.name,
          bbox: object.bbox,
          image: object.image,
          added: object.added,
        };
      }
    }
    return null;
  });
}

const storeInfo = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return {
      name: doc.snapshot.name,
      version: doc.snapshot.version,
      dirty: doc.snapshot.dirty,
      history: doc.history.length,
      currentPage: doc.currentPage,
      pages: doc.snapshot.pages.map((p) => ({
        width: p.width,
        height: p.height,
        objects: p.objects.length,
      })),
    };
  });

/** 从印章库里选一条、点「置入」、点页面放下；返回放下的那个对象。 */
async function placeFromLibrary(page, name, pageIndex, x, y) {
  const dialog =
    (await page.locator(LIBRARY).count()) === 0 ? await openLibrary(page) : page.locator(LIBRARY);
  await dialog.locator('button.mg-stamp-library-item').filter({ hasText: name }).first().click();
  await dialog.locator('button.mg-stamp-library-place').click();
  await dialog.waitFor({ state: 'detached' });
  const before = await documentState(page);
  const target = await pageToScreen(page, x, y, pageIndex);
  await page.mouse.click(target.x, target.y);
  await editSettled(page, before.version + 1, '从印章库置入');
  const placed = await waitFor('置入的印章被选中', () => selectedImage(page), 5_000);
  return placed;
}

async function sessionA() {
  const scans = await getScans();
  const specs = [
    // 第 1 页：右下角铺一块中灰，置入印章后看正片叠底
    { ...A4, image: 'scanRed', content: '0.5 0.5 0.5 rg\n330 20 240 150 re f\n' },
    { ...A4, image: 'scanBlue' },
  ];
  const pdf = writePdf(join(work, 'scan.pdf'), specs, scans);
  const scratch = join(work, 'A-scratch');
  mkdirSync(scratch, { recursive: true });
  const g = pageGeometry(specs[0]);
  const image = { width: SCAN.width, height: SCAN.height };
  const sealBox = scans.scanRed.sealBox;
  const run = await start([pdf], { scratch });
  const { page } = run;
  let stamp = null;
  let savedColor = null;
  let previewAlphaHash = null;
  let before = null;
  try {
    await ensureTruth(page, scanRed);
    await step('A0 打开扫描件', page, async () => {
      const size = await page.evaluate(() => ({
        width: innerWidth,
        height: innerHeight,
        ratio: devicePixelRatio,
      }));
      observe('A0-窗口', size);
      before = await storeInfo(page);
      expectThat(
        'A0',
        before.pages.length === 2 &&
          near(before.pages[0].width, 595, 0.5) &&
          near(before.pages[0].height, 842, 0.5),
        '两页 A4（595×842 pt）',
        before.pages,
      );
      expectThat('A0', before.dirty === false && before.history <= 1, '刚打开：没有修改', before);
      await shot(page, 'a-document');
    });

    await step('A1 印章库里的入口', page, async () => {
      const dialog = await openLibrary(page);
      const buttons = await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            `dialog.mg-stamp-library footer.mg-stamp-library-actions button`,
          ),
        ].map((b) => ({ text: b.textContent.trim(), disabled: b.disabled, cls: b.className })),
      );
      observe('A1-按钮', buttons);
      expectThat(
        'A1',
        JSON.stringify(buttons.map((b) => b.text)) ===
          JSON.stringify(['导入图片…', '提取印章…', '密码…', '移除…', '置入']),
        '底部按钮依次是“导入图片…”“提取印章…”“密码…”“移除…”“置入”',
        buttons.map((b) => b.text),
      );
      expectThat(
        'A1',
        buttons[1]?.disabled === false && buttons[1].cls.includes('mg-stamp-library-extract'),
        '“提取印章…”能点',
        buttons[1],
      );
      expectThat(
        'A1',
        (await dialog.getByText(TEXT.libraryEmpty, { exact: false }).count()) === 1,
        `库是空的时写“${TEXT.libraryEmpty}”`,
        await dialog.innerText(),
      );
      await shot(page, 'a-library', await dialog.boundingBox());
    });

    await step('A2 打开提取印章：默认状态', page, async () => {
      const s = await openExtract(page, { ready: 'page' });
      observe('A2-默认', {
        source: s.source,
        pager: s.pager,
        stage: s.stage,
        ink: s.ink,
        strength: s.strength,
        despeckle: s.despeckle,
        colorMode: s.colorMode,
        name: s.name,
        background: s.background,
      });
      expectThat(
        'A2',
        s.label === TEXT.title && s.title === TEXT.title,
        '标题和 aria-label 都是“提取印章”',
        {
          label: s.label,
          title: s.title,
        },
      );
      expectThat(
        'A2',
        JSON.stringify(s.source.map((r) => [r.label, r.checked])) ===
          JSON.stringify([
            [TEXT.sourceFile, false],
            [TEXT.sourcePage, true],
          ]),
        '来源两个单选“图片文件”“当前文档的页面”，默认后者',
        s.source,
      );
      expectThat(
        'A2',
        s.pager?.page === '1' &&
          s.pager.note === '共 2 页' &&
          s.pager.prevDisabled === true &&
          s.pager.nextDisabled === false,
        '页码框是当前页 1，写“共 2 页”，“上一页”灰、“下一页”能点',
        s.pager,
      );
      expectThat(
        'A2',
        s.stage?.canvas && Math.max(s.stage.canvas.width, s.stage.canvas.height) === 1024,
        '来源图是页面的缩略图（长边 1024 像素）',
        s.stage,
      );
      expectThat('A2', s.hint === TEXT.hint, `没画框之前提示“${TEXT.hint}”`, s.hint);
      expectThat('A2', s.box === null, '还没有框', s.box);
      expectThat(
        'A2',
        s.placeholders.some((p) => p.inPreview && p.text === TEXT.previewEmpty),
        `预览处写“${TEXT.previewEmpty}”`,
        s.placeholders,
      );
      expectThat(
        'A2',
        s.submit?.disabled === true &&
          s.submit.text === TEXT.save &&
          s.submit.title === TEXT.needBox,
        '“存入印章库”点不了，鼠标停在上面说“先在左边框出印章”',
        s.submit,
      );
      expectThat(
        'A2',
        s.cancel?.text === '取消' && s.cancel.disabled === false,
        '“取消”能点',
        s.cancel,
      );
      expectThat('A2', s.notice === TEXT.notice, `底部小字是“${TEXT.notice}”`, s.notice);
      expectThat(
        'A2',
        JSON.stringify(s.ink.map((r) => [r.label, r.checked])) ===
          JSON.stringify([
            ['自动', true],
            ['红', false],
            ['蓝', false],
            ['黑', false],
          ]),
        '颜色“自动、红、蓝、黑”，默认自动',
        s.ink,
      );
      expectThat('A2', s.strength === '50', '强度默认 50', s.strength);
      expectThat('A2', s.despeckle === true, '去杂点默认勾上', s.despeckle);
      expectThat(
        'A2',
        JSON.stringify(s.colorMode.map((r) => [r.label, r.checked])) ===
          JSON.stringify([
            ['统一颜色', true],
            ['保留原色', false],
          ]),
        '颜色处理默认“统一颜色”',
        s.colorMode,
      );
      expectThat('A2', s.name === '提取的印章', '名称默认“提取的印章”', s.name);
      expectThat('A2', s.background === 'checker', '预览背景默认透明（棋盘格）', s.background);
      // 来源图上：章的位置应该是红的（页面缩略图画对了）
      const ring = await page.evaluate(
        ([fx, fy]) => window.__ex.stageColor(fx, fy),
        [(SEAL_AT.cx + SEAL_AT.r - 4) / SCAN.width, SEAL_AT.cy / SCAN.height],
      );
      observe('A2-来源图上章的环', ring);
      expectThat(
        'A2',
        ring && ring[0] > 150 && ring[1] < 120,
        '来源图上章的环的位置是红色（缩略图和扫描件对得上）',
        ring,
      );
      await shot(page, 'a-dialog-empty');
    });

    await step('A3 框住章：预览', page, async () => {
      const frame = sealFrame(g, image, sealBox);
      await clearCalls(page);
      const stageBefore = await stageBox(page);
      const dialogBefore = (await readDialog(page)).dialogRect;
      await dragOnStage(page, frame.from, frame.to);
      await settle(page);
      const s = await readDialog(page);
      const stageAfter = await stageBox(page);
      const release = await releaseToPreview(page);
      observe('A3-松手到预览（毫秒）', release);
      expectThat(
        'A3',
        release.ms !== null && release.ms < 2000,
        '页面来源：松手到预览出来在 2 秒之内',
        release,
      );
      observe('A3-画框前后来源图的位置', {
        before: stageBefore,
        after: stageAfter,
        dialogBefore,
        dialogAfter: s.dialogRect,
      });
      expectThat(
        'A3',
        near(stageAfter.y, stageBefore.y, 1) && near(stageAfter.height, stageBefore.height, 1),
        '画第一个框时来源图不跳（提示文字消失不能让对话框重新居中）',
        { before: stageBefore, after: stageAfter },
      );
      observe('A3-框', s.box);
      expectThat(
        'A3',
        s.box &&
          near(s.box.x, frame.from.x, 0.012) &&
          near(s.box.y, frame.from.y, 0.012) &&
          near(s.box.x + s.box.width, frame.to.x, 0.012) &&
          near(s.box.y + s.box.height, frame.to.y, 0.012),
        '框就是拖出来的那一块',
        { box: s.box, frame },
      );
      const regions = await callsOf(page, 'render.region');
      expectThat(
        'A3',
        regions.length === 1,
        '松手之后只向引擎要一次 render.region',
        regions.length,
      );
      const call = regions[0];
      if (call && s.box) {
        const wantRect = userRectOfBox(g, s.box);
        expectThat(
          'A3',
          sameNumbers(call.params.rect, wantRect, 0.02),
          '发给引擎的 rect 是框换算成用户空间的矩形',
          { sent: call.params.rect, want: wantRect },
        );
        const [dw, dh] = g.display;
        const wantDpi = expectedDpi(s.box.width * dw, s.box.height * dh);
        expectThat(
          'A3',
          near(call.params.dpi, wantDpi, 0.001),
          `分辨率 ${wantDpi} dpi`,
          call.params.dpi,
        );
        observe('A3-请求', {
          dpi: call.params.dpi,
          size: [call.result?.width, call.result?.height],
          ms: round1(call.t1 - call.t0),
        });
        expectThat('A3', call.ok === true, 'render.region 成功', call);
      }
      expectThat('A3', !s.hint, '画了框之后提示的文字没有了（那一行留着，来源图不跳）', s.hint);
      expectThat(
        'A3',
        s.result !== null && /^提取结果 \d+ × \d+ 像素$/.test(s.caption ?? ''),
        '预览出来了，下面写“提取结果 W × H 像素”',
        { caption: s.caption, result: s.result },
      );
      const sizeMatch = /(\d+) × (\d+)/.exec(s.caption ?? '');
      expectThat(
        'A3',
        s.result &&
          sizeMatch &&
          Number(sizeMatch[1]) === s.result.width &&
          Number(sizeMatch[2]) === s.result.height,
        '说明里的宽高就是预览画布的像素宽高',
        { caption: s.caption, result: s.result },
      );
      expectThat(
        'A3',
        s.inkNote === TEXT.recognizedRed,
        `认出红色：“${TEXT.recognizedRed}”`,
        s.inkNote,
      );
      expectThat('A3', s.submit?.disabled === false, '“存入印章库”能点了', s.submit);
      expectThat('A3', s.errors.length === 0, '没有报错', s.errors);
      await shot(page, 'a-preview');
      await shot(page, 'a-preview-dialog', s.dialogRect);
    });

    await step('A4 存入印章库', page, async () => {
      const preview = await readDialog(page);
      previewAlphaHash = (await page.evaluate(() => window.__ex.previewStats()))?.hash ?? null;
      const saved = await saveAndRead(page);
      stamp = saved;
      const facts = pngFacts(saved.bytes);
      observe('A4-库里的条目', {
        name: saved.entry.name,
        id: saved.entry.id.slice(0, 12),
        ...facts,
        sha256: undefined,
      });
      const library = page.locator(LIBRARY);
      expectThat('A4', (await page.locator(DIALOG).count()) === 0, '存好之后提取对话框关了', null);
      expectThat('A4', (await library.count()) === 1, '印章库对话框还在', null);
      const items = await page.evaluate(() =>
        [...document.querySelectorAll('dialog.mg-stamp-library button.mg-stamp-library-item')].map(
          (b) => ({
            name: b.title,
            pressed: b.getAttribute('aria-pressed'),
          }),
        ),
      );
      expectThat(
        'A4',
        items.length === 1 && items[0].pressed === 'true',
        '库里多了一条并选中',
        items,
      );
      expectThat(
        'A4',
        saved.entry.name === '提取的印章.png',
        '条目名是“提取的印章.png”',
        saved.entry.name,
      );
      expectThat(
        'A4',
        saved.entry.kind === 'seal' && saved.mime === 'image/png',
        '存的是“印章”类、PNG',
        {
          kind: saved.entry.kind,
          mime: saved.mime,
        },
      );
      const active = await page.evaluate(() => window.__ex.active());
      expectThat(
        'A4',
        active?.cls.includes('mg-stamp-library-extract'),
        '焦点回到“提取印章…”按钮',
        active,
      );
      expectThat(
        'A4',
        facts.signature && facts.colorType === 6 && facts.bitDepth === 8,
        'PNG：8 位 RGBA（有透明通道）',
        facts,
      );
      expectThat('A4', facts.sha256 === saved.entry.id, '条目 id 是 PNG 内容的 SHA-256', {
        id: saved.entry.id,
        sha256: facts.sha256,
      });
      // 数据目录里的 source.bin 就是库里读出来的这份
      const file = join(
        dataDir(run),
        'roaming',
        'components',
        'stamp-images',
        'seal',
        saved.entry.id,
        'source.bin',
      );
      expectThat(
        'A4',
        existsSync(file) && readFileSync(file).equals(saved.bytes),
        '数据目录里的 source.bin 和库里读出来的一样',
        file,
      );
      const caption = /(\d+) × (\d+)/.exec(preview.caption ?? '');
      expectThat(
        'A4',
        caption && Number(caption[1]) === facts.width && Number(caption[2]) === facts.height,
        '存进去的 PNG 大小就是预览上写的',
        { caption: preview.caption, png: [facts.width, facts.height] },
      );
      await shot(page, 'a-saved', await library.boundingBox());
    });

    await step('A5 存进库里的 PNG 和真值比', page, async () => {
      const call = await lastRegion(page);
      const map = regionMap(g, image, call.result);
      const m = await analyzeStamp(page, {
        bytes: stamp.bytes,
        key: 'scanRed',
        map,
        rw: call.result.width,
        rh: call.result.height,
        ink: RED_INK,
      });
      savedColor = m.color;
      observe('A5-和真值比', expectQuality('A5', m));
      const savedHash = await page.evaluate(
        (png) => window.__ex.alphaHash(png),
        stamp.bytes.toString('base64'),
      );
      expectThat(
        'A5',
        previewAlphaHash !== null && savedHash === previewAlphaHash,
        '存进库里的 PNG 和存之前预览上看到的不透明度逐像素一样',
        { preview: previewAlphaHash, saved: savedHash },
      );
      const cropW = m.sealBox ? m.width / m.sealBox.width : null;
      const cropH = m.sealBox ? m.height / m.sealBox.height : null;
      observe('A5-裁边比例', { w: round2(cropW), h: round2(cropH) });
      expectThat(
        'A5',
        cropW !== null && cropW < 1.15 && cropH < 1.15 && cropW >= 1 && cropH >= 1,
        '裁得贴着章（比章的外框大不到 15%）',
        { cropW, cropH },
      );
      await saveSheet(
        page,
        'a-result-sheet',
        [{ label: 'A 提取出来的章', png: stamp.bytes.toString('base64') }],
        {
          cell: 420,
          columns: 1,
        },
      );
      // 放大了看：星和外圈（上）、下半圈的字（下）；每个像素都看得见
      const zooms = [
        ['a-result-zoom-star', { x: 200, y: 20, w: 330, h: 330 }],
        ['a-result-zoom-text', { x: 150, y: 490, w: 420, h: 110 }],
      ];
      for (const [name, rect] of zooms) {
        const png = stamp.bytes.toString('base64');
        saveImage(
          name,
          await page.evaluate((a) => window.__ex.zoom(a), { png, ...rect, scale: 2 }),
        );
      }
    });

    await step('A6 提取不改文档（只读）', page, async () => {
      const after = await storeInfo(page);
      expectThat(
        'A6',
        after.version === before.version &&
          after.dirty === false &&
          after.history === before.history,
        '提取之后文档的版本号、已修改标记、历史记录都没动',
        { before, after },
      );
      const doc = await engineDoc(page);
      const history = await engineRequest(page, 'history.list', { docId: doc.docId });
      expectThat(
        'A6',
        history.entries.length === 0,
        '引擎里的撤销记录是空的',
        history.entries.length,
      );
    });

    await step('A7 置入：印章对象、正片叠底、宽 40 mm', page, async () => {
      const state = await storeInfo(page);
      // 第 1 页右下角的灰块要看得见：把视图定到 100%，让它落在画布正中
      await viewPageAt(page, 1, { x: 450, y: 700 }, 0);
      const placed = await placeFromLibrary(page, '提取的印章', 0, 380, 700);
      observe('A7-置入的对象', { name: placed.name, bbox: placed.bbox, image: placed.image });
      expectThat('A7', placed.image.kind === 'seal', '是“印章”对象', placed.image.kind);
      expectThat(
        'A7',
        near(placed.bbox.width, 40 * MM, 0.6),
        '默认宽 40 mm（113.4 pt）',
        round2(placed.bbox.width),
      );
      const aspect = stamp ? pngFacts(stamp.bytes) : null;
      expectThat(
        'A7',
        aspect && near(placed.bbox.height, (placed.bbox.width * aspect.height) / aspect.width, 0.6),
        '高度按图片的比例',
        { bbox: placed.bbox, png: aspect && [aspect.width, aspect.height] },
      );
      expectThat(
        'A7',
        near(placed.image.opacity ?? 0, 0.95, 0.001),
        '不透明度 95%',
        placed.image.opacity,
      );
      expectThat(
        'A7',
        placed.added === true && placed.name === '提取的印章.png',
        '新加的对象，名字是库里的名字',
        {
          added: placed.added,
          name: placed.name,
        },
      );
      expectThat(
        'A7',
        near(placed.bbox.x, 380, 0.6) && near(placed.bbox.y, 700, 0.6),
        '左上角在点下去的地方',
        placed.bbox,
      );
      const after = await storeInfo(page);
      expectThat(
        'A7',
        after.version === state.version + 1 && after.dirty === true,
        '文档多了一步修改',
        after,
      );
      // 正片叠底：下面是中灰（128），印章实心的地方应该是 灰 × 印章颜色（红通道约 104），不是印章自己的颜色（红通道约 201）
      const doc = await engineDoc(page);
      const thumb = await engineRequest(page, 'render.thumbnail', {
        docId: doc.docId,
        pageId: doc.pageIds[0],
        width: 1024,
        height: 1024,
      });
      const solid = await page.evaluate(
        ([png]) => window.__ex.solidPoints(png, 6, 3),
        [stamp.bytes.toString('base64')],
      );
      const pageW = after.pages[0].width;
      const scale = thumb.width / pageW;
      const points = solid.points.map(([x, y]) => [
        (placed.bbox.x + (x / solid.width) * placed.bbox.width) * scale,
        (placed.bbox.y + (y / solid.height) * placed.bbox.height) * scale,
      ]);
      const colors = await page.evaluate(
        ([png, pts]) => window.__ex.samplePng(png, pts),
        [thumb.png, points],
      );
      const under = 127.5;
      // 正片叠底（不透明度 0.95）：下面 × 印章颜色；颜色用库里那张 PNG 自己的（上一步量出来的）
      const want = (savedColor ?? RED_INK).map((v) => under * (0.05 + (0.95 * v) / 255));
      observe('A7-正片叠底取样', {
        points: points.map((p) => p.map(round1)),
        colors,
        want: want.map(round1),
        solid: solid.total,
      });
      expectThat('A7', solid.points.length > 0, '印章 PNG 里找得到不透明的实心点', solid.total);
      const ok = colors.length > 0 && colors.every((c) => want.every((v, i) => near(c[i], v, 18)));
      expectThat('A7', ok, '正片叠底：灰块上的实心处等于 灰 × 印章颜色（不是印章自己的颜色）', {
        colors,
        want,
      });
      await shot(page, 'a-placed');
    });

    await step('A8 骑缝章对话框的印章库列表里有它', page, async () => {
      await page.locator('button.mg-comp-item[aria-haspopup="dialog"]').first().click();
      const dialog = page.locator('dialog.mg-seam-dialog[aria-label="骑缝章"]');
      await dialog.waitFor();
      await waitFor(
        '骑缝章对话框里的印章库读完',
        async () => !(await dialog.innerText()).includes('正在读取印章库'),
        10_000,
      );
      const names = await dialog.locator('.mg-seam-stamp-name').allTextContents();
      observe('A8-列表', names);
      expectThat(
        'A8',
        names.includes('提取的印章.png'),
        '骑缝章对话框里的印章库列表有“提取的印章.png”',
        names,
      );
      await shot(page, 'a-seam-dialog');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    });

    await step('A9 保存', page, async () => {
      await page.keyboard.press('Control+s');
      await page
        .locator('.mg-status')
        .getByText(/已保存/)
        .waitFor();
    });
    const pending = { stampId: stamp?.entry.id ?? null };
    await stop(run, 'A', { keep: true });

    const second = await start([pdf], { scratch });
    try {
      await step('A10 保存后重开', second.page, async () => {
        const state = await storeInfo(second.page);
        const found = await second.page.evaluate(() => {
          const s = window.__magpdf.store.getState();
          const doc = s.documents[s.activeDocumentId];
          return doc.snapshot.pages[0].objects.flatMap((o) =>
            o.image ? [{ name: o.name, kind: o.image.kind, bbox: o.bbox }] : [],
          );
        });
        observe('A10-重开后第 1 页的图片', found);
        expectThat('A10', state.dirty === false, '重开之后没有未保存的修改', state);
        expectThat(
          'A10',
          found.some((o) => o.kind === 'seal' && o.name === '提取的印章.png'),
          '保存的 PDF 里还有那枚印章（名字、类型都在）',
          found,
        );
        const entries = await libraryEntries(second.page);
        expectThat(
          'A10',
          entries.some((e) => e.id === pending.stampId && e.kind === 'seal'),
          '重开程序之后印章库里的条目还在',
          entries.map((e) => [e.name, e.kind]),
        );
        const again = await readStamp(second.page, 'seal', pending.stampId);
        expectThat(
          'A10',
          again.bytes.equals(stamp.bytes),
          '读出来的 PNG 和提取时存的一模一样',
          null,
        );
      });
    } finally {
      await stop(second, 'A-重开');
    }
    return;
  } finally {
    if (liveRuns.has(run)) await stop(run, 'A');
  }
}

/** 这个程序的数据目录（`launchApp` 把它放在临时目录的 `data` 下）。 */
const dataDir = (run) => join(run.scratch, 'data');

// ---------- 公用：从一页框出章、和真值比 ----------

/** 章的外框（原图像素）换成框（图的比例）：四边各放大 `margin`（按章的宽高算）。用于文件来源。 */
function fileFrame(sealBox, width, height, margin = 0.2) {
  const mx = (sealBox.x1 - sealBox.x0) * margin;
  const my = (sealBox.y1 - sealBox.y0) * margin;
  return {
    from: { x: (sealBox.x0 - mx) / width, y: (sealBox.y0 - my) / height },
    to: { x: (sealBox.x1 + mx) / width, y: (sealBox.y1 + my) / height },
  };
}

/** 在对话框里翻到第 `n` 页（点“上一页”“下一页”），等那一页的缩略图出来（给了 `aspect` 时宽高比也要对得上）。 */
async function gotoPage(page, n, aspect = null) {
  for (let i = 0; i < 30; i++) {
    const s = await readDialog(page);
    const at = Number(s.pager.page);
    if (at === n) break;
    await page.locator(`${DIALOG} button[aria-label="${at < n ? '下一页' : '上一页'}"]`).click();
    await sleep(50);
  }
  return waitFor(
    `第 ${n} 页的缩略图`,
    async () => {
      const s = await readDialog(page);
      if (s?.pager?.page !== String(n) || s.stageBusy !== 'false' || !s.stage?.canvas) return false;
      if (aspect === null) return s;
      return near(s.stage.canvas.width / s.stage.canvas.height, aspect, 0.02) ? s : false;
    },
    15_000,
  );
}

/**
 * 页面来源：打开提取对话框，翻到第 `pageNumber` 页，框住章，等预览，核对框、发给引擎的矩形、分辨率、认出的颜色。
 * 对话框留着（接着存或者再试别的）。返回 `{ g, s, call, frame }`。
 */
async function extractFromPage(page, o) {
  const { label, pageNumber, spec, image, sealBox, margin = 0.2 } = o;
  const g = pageGeometry(spec);
  await openExtract(page, { ready: 'page' });
  await gotoPage(page, pageNumber, g.display[0] / g.display[1]);
  const frame = sealFrame(g, image, sealBox, margin);
  await clearCalls(page);
  await dragOnStage(page, frame.from, frame.to);
  await settle(page);
  const s = await readDialog(page);
  expectThat(
    label,
    s.box &&
      near(s.box.x, frame.from.x, 0.012) &&
      near(s.box.y, frame.from.y, 0.012) &&
      near(s.box.x + s.box.width, frame.to.x, 0.012) &&
      near(s.box.y + s.box.height, frame.to.y, 0.012),
    '框就是拖出来的那一块',
    { box: s.box, frame },
  );
  const regions = await callsOf(page, 'render.region');
  expectThat(label, regions.length === 1, '松手之后只向引擎要一次 render.region', regions.length);
  const call = regions.at(-1);
  if (call && s.box) {
    const want = userRectOfBox(g, s.box);
    expectThat(
      label,
      sameNumbers(call.params.rect, want, 0.02),
      '发给引擎的 rect 是框换算成用户空间的矩形',
      {
        sent: call.params.rect,
        want,
      },
    );
    const [dw, dh] = g.display;
    const wantDpi = expectedDpi(s.box.width * dw, s.box.height * dh);
    expectThat(
      label,
      near(call.params.dpi, wantDpi, 0.01),
      `分辨率 ${wantDpi} dpi`,
      call.params.dpi,
    );
    expectThat(
      label,
      call.ok === true && sameNumbers(call.result.rect, want, 0.02),
      '引擎取回的就是请求的那一块（没有被裁掉）',
      { ok: call.ok, error: call.error, got: call.result?.rect, want },
    );
  }
  expectThat(
    label,
    s.inkNote === TEXT.recognizedRed,
    `认出红色：“${TEXT.recognizedRed}”`,
    s.inkNote,
  );
  expectThat(label, s.result !== null && s.errors.length === 0, '预览出来了，没有报错', {
    result: s.result,
    errors: s.errors,
  });
  return { g, s, call, frame };
}

/** 存入并按真值比（页面来源，红章）；`label` 是断言用的步骤名。 */
async function saveAndCompare(
  page,
  { label, g, image, key = 'scanRed', ink = RED_INK, kind = 'seal', options },
) {
  const call = await lastRegion(page);
  const saved = await saveAndRead(page, kind);
  const m = await analyzeStamp(page, {
    bytes: saved.bytes,
    key,
    map: regionMap(g, image, call.result),
    rw: call.result.width,
    rh: call.result.height,
    ink,
  });
  return { saved, m, quality: expectQuality(label, m, options), call };
}

// ---------- 会话 B：转过方向、CropBox 有偏移、未保存的修改、批注 ----------

const CROP = { left: 40, bottom: 90, right: 30, top: 60 };
/** 第 6 页：一个红色的“L”形批注（左边一竖、下边一横；方向一眼看得出） */
const ANNOT = { rect: [200, 500, 320, 620], content: '1 0 0 rg 0 0 40 120 re f 0 0 120 40 re f\n' };
const rotSpecs = [
  { ...A4, rotate: 90, image: 'scanRed' },
  { ...A4, rotate: 180, image: 'scanRed' },
  { ...A4, rotate: 270, image: 'scanRed' },
  { ...A4, origin: [100, 50], crop: CROP, image: 'scanRed' },
  { ...A4, rotate: 90, origin: [100, 50], crop: CROP, image: 'scanRed' },
  { ...A4, annot: ANNOT },
];

async function sessionB() {
  const scans = await getScans();
  const pdf = writePdf(join(work, 'rotated.pdf'), rotSpecs, scans);
  const image = { width: SCAN.width, height: SCAN.height };
  const sealBox = scans.scanRed.sealBox;
  const run = await start([pdf]);
  const { page } = run;
  try {
    await ensureTruth(page, scanRed);
    await step('B0 打开 6 页的文件：各页显示出来的大小', page, async () => {
      const info = await storeInfo(page);
      const got = info.pages.map((p) => [round1(p.width), round1(p.height)]);
      const want = rotSpecs.map((spec) => pageGeometry(spec).display.map(round1));
      observe('B0-各页显示大小', { got, want });
      expectThat(
        'B0',
        got.length === 6 &&
          got.every((s, i) => near(s[0], want[i][0], 0.6) && near(s[1], want[i][1], 0.6)),
        '各页的宽高是显示出来的（/Rotate 90、270 对调，CropBox 裁掉边）',
        { got, want },
      );
    });

    const cases = [
      ['/Rotate 90', 0, '转90'],
      ['/Rotate 180', 1, '转180'],
      ['/Rotate 270', 2, '转270'],
      ['CropBox 有偏移（MediaBox 原点不在 0）', 3, '裁剪框'],
      ['/Rotate 90 加 CropBox 加原点偏移', 4, '转90加裁剪'],
    ];
    const results = [];
    for (const [title, index, name] of cases) {
      const label = `B${index + 1}`;
      await step(`${label} ${title}`, page, async () => {
        const spec = rotSpecs[index];
        const r = await extractFromPage(page, {
          label,
          pageNumber: index + 1,
          spec,
          image,
          sealBox,
        });
        await page.locator(`${DIALOG} input.mg-extract-name`).fill(name);
        await shot(page, `b${index + 1}-preview`);
        const done = await saveAndCompare(page, { label, g: r.g, image });
        observe(`${label}-和真值比`, done.quality);
        expectThat(
          label,
          done.saved.entry.name === `${name}.png`,
          '库里的名字是填的名称',
          done.saved.entry.name,
        );
        results.push({
          label: title,
          png: done.saved.bytes.toString('base64'),
          bytes: done.saved.bytes,
        });
      });
    }
    if (results.length > 0) {
      await saveSheet(
        page,
        'b-result-sheet',
        results.map((r) => ({ label: r.label, png: r.png })),
        {
          cell: 260,
          columns: 3,
        },
      );
    }

    await step('B6 批注也画得出来', page, async () => {
      const spec = rotSpecs[5];
      const g = pageGeometry(spec);
      await openExtract(page, { ready: 'page' });
      await gotoPage(page, 6, g.display[0] / g.display[1]);
      const [dw, dh] = g.display;
      const r = ANNOT.rect;
      const frame = {
        from: { x: (r[0] - 12) / dw, y: (dh - r[3] - 12) / dh },
        to: { x: (r[2] + 12) / dw, y: (dh - r[1] + 12) / dh },
      };
      await clearCalls(page);
      await dragOnStage(page, frame.from, frame.to);
      await settle(page);
      const s = await readDialog(page);
      expectThat(
        'B6',
        s.inkNote === TEXT.recognizedRed && s.result !== null,
        '批注的红色认出来了、预览出来了',
        {
          note: s.inkNote,
          caption: s.caption,
          placeholders: s.placeholders,
        },
      );
      await shot(page, 'b6-annotation');
      const call = await lastRegion(page);
      const done = await saveAndRead(page);
      const q = await page.evaluate(
        (png) => window.__ex.quadrants(png),
        done.bytes.toString('base64'),
      );
      observe('B6-批注取出来的四块不透明度', q);
      expectThat(
        'B6',
        q !== null &&
          q.tr < 0.15 * Math.max(q.tl, q.bl, q.br) &&
          q.bl > q.tl * 0.9 &&
          q.tl > q.tr * 4,
        '“L”形的批注取出来方向对：左边一竖、下边一横，右上角是空的',
        q,
      );
      expectThat(
        'B6',
        q !== null && call && near(q.width, (120 / 72) * call.params.dpi, 24),
        '批注 120 pt 宽，按所用的分辨率换算出的像素宽对得上',
        { width: q?.width, dpi: call?.params.dpi },
      );
    });

    await step('B7 未保存的修改：先放一枚印章，框里有它', page, async () => {
      await viewPageAt(page, 1, { x: 400, y: 200 }, 5);
      const placed = await placeFromLibrary(page, '转90', 5, 350, 150);
      const info = await storeInfo(page);
      expectThat('B7', info.dirty === true, '放上去之后文档是已修改（没有保存）', info);
      await openExtract(page, { ready: 'page' });
      const s0 = await readDialog(page);
      expectThat('B7', s0.pager?.page === '6', '打开时是当前页（第 6 页）', s0.pager);
      const g = pageGeometry(rotSpecs[5]);
      const [dw, dh] = g.display;
      const b = placed.bbox;
      const frame = {
        from: { x: (b.x - 8) / dw, y: (b.y - 8) / dh },
        to: { x: (b.x + b.width + 8) / dw, y: (b.y + b.height + 8) / dh },
      };
      await clearCalls(page);
      await dragOnStage(page, frame.from, frame.to);
      await settle(page);
      const s = await readDialog(page);
      expectThat(
        'B7',
        s.result !== null && s.inkNote === TEXT.recognizedRed,
        '框里取得到刚放上去的印章（认出红色）',
        {
          note: s.inkNote,
          placeholders: s.placeholders,
          caption: s.caption,
        },
      );
      await shot(page, 'b7-unsaved');
      const done = await saveAndRead(page);
      const first = results[0];
      const iou = first
        ? await page.evaluate(
            ([a, c]) => window.__ex.shapeIou(a, c),
            [done.bytes.toString('base64'), first.png],
          )
        : null;
      observe('B7-和放上去的那枚的形状交并比', iou === null ? null : round3(iou));
      expectThat(
        'B7',
        iou !== null && iou >= 0.55,
        '重新取出来的章和放上去的那枚形状相近（交并比 ≥ 0.55）',
        iou,
      );
      const after = await storeInfo(page);
      expectThat(
        'B7',
        after.dirty === true && after.version === info.version,
        '提取没有改文档（版本号不变、仍是已修改）',
        {
          before: info,
          after,
        },
      );
    });
  } finally {
    await stop(run, 'B');
  }
}

// ---------- 会话 C：图片文件 ----------

/** 满纸的黑字：从 `y0` 到 `y1`，每 `step` 一行，字号 `size`，`skip` 里列出的 y 区间让开。 */
function photoLines({ x, y0, y1, step, size, skip = [] }) {
  const lines = [];
  for (let y = y0, k = 0; y < y1; y += step, k++) {
    if (skip.some(([a, b]) => y > a && y < b)) continue;
    lines.push({ x, y, size, text: SENTENCES[k % SENTENCES.length] });
  }
  return lines;
}

/** 图片文件样本：键是文件名（放在 work/files/ 里）。 */
const FILE_SCENES = {
  'seal-red.png': {
    key: 'filePng',
    width: 1200,
    height: 900,
    seed: 21,
    paper: [250, 248, 243],
    shade: { kind: 'ltr', min: 0.96 },
    noise: 1.5,
    lines: photoLines({ x: 60, y0: 90, y1: 880, step: 62, size: 34 }),
    seals: [{ cx: 700, cy: 470, r: 170, ink: RED_INK, density: 0.92 }],
    keepPixels: true,
  },
  'photo-4000x3000.jpg': {
    key: 'fileBig',
    width: 4000,
    height: 3000,
    seed: 22,
    paper: [226, 221, 208],
    shade: { kind: 'diag', min: 0.88 },
    noise: 2.5,
    grain: 0.012,
    lines: photoLines({ x: 220, y0: 260, y1: 2900, step: 190, size: 92, skip: [[1300, 1900]] }),
    seals: [{ cx: 2500, cy: 1650, r: 400, ink: RED_INK, density: 0.92 }],
    dates: [{ x: 360, y: 1350, w: 760, h: 240, ink: BLUE_INK, density: 0.9 }],
    jpeg: 0.85,
  },
  'exif6.jpg': exifScene('fileExif6', 6),
  'exif3.jpg': exifScene('fileExif3', 3),
  'exif8.jpg': exifScene('fileExif8', 8),
  'seal-blue.jpg': {
    key: 'fileBlue',
    width: 1400,
    height: 1000,
    seed: 26,
    paper: [236, 232, 222],
    shade: { kind: 'diag', min: 0.92 },
    noise: 2,
    lines: photoLines({ x: 70, y0: 100, y1: 960, step: 66, size: 36 }),
    seals: [{ cx: 800, cy: 540, r: 200, ink: BLUE_INK, density: 0.9 }],
    dates: [{ x: 80, y: 800, w: 330, h: 110, ink: RED_INK, density: 0.9 }],
    jpeg: 0.9,
    keepPixels: true,
  },
  // 调整用：印不深的章，周围撒红色小点
  'adjust-seal.png': {
    key: 'adjSeal',
    width: 1000,
    height: 800,
    seed: 31,
    paper: [248, 246, 240],
    noise: 1.2,
    seals: [{ cx: 500, cy: 400, r: 200, ink: RED_INK, density: 0.6 }],
    dust: {
      count: 160,
      size: 1.3,
      ink: RED_INK,
      role: 'other',
      area: { x: 40, y: 40, w: 920, h: 720 },
    },
  },
  // 调整用：签名，周围撒黑色小点
  'adjust-sig.png': {
    key: 'adjSig',
    width: 1200,
    height: 700,
    seed: 32,
    paper: [244, 242, 236],
    noise: 1.2,
    signature: {
      points: [
        [180, 430],
        [260, 250],
        [330, 430],
        [400, 300],
        [470, 420],
        [520, 260],
        [600, 440],
        [700, 330],
        [780, 430],
        [860, 300],
        [980, 420],
      ],
      width: 9,
      ink: BLACK_INK,
      density: 0.95,
    },
    dust: {
      count: 220,
      size: 1.3,
      ink: BLACK_INK,
      role: 'other',
      area: { x: 100, y: 180, w: 1000, h: 330 },
    },
  },
  'signature.png': {
    key: 'fileSig',
    width: 1200,
    height: 700,
    seed: 27,
    paper: [244, 242, 236],
    shade: { kind: 'ltr', min: 0.95 },
    noise: 1.5,
    signature: {
      points: [
        [180, 430],
        [260, 250],
        [330, 430],
        [400, 300],
        [470, 420],
        [520, 260],
        [600, 440],
        [700, 330],
        [780, 430],
        [860, 300],
        [980, 420],
      ],
      width: 9,
      ink: BLACK_INK,
      density: 0.95,
    },
    dates: [{ x: 700, y: 380, w: 330, h: 110, ink: RED_INK, density: 0.9, role: 'other' }],
    keepPixels: true,
  },
};

/** 带 EXIF 方向的 JPEG 样本：像素按“相机存的样子”转过，EXIF 写方向，摆正之后和真值一样。 */
function exifScene(key, orientation) {
  return {
    key,
    width: 1600,
    height: 1200,
    seed: 23 + orientation,
    paper: [232, 226, 210],
    shade: { kind: 'ltr', min: 0.93 },
    noise: 2,
    lines: photoLines({ x: 80, y0: 110, y1: 1150, step: 80, size: 40 }),
    seals: [{ cx: 1000, cy: 640, r: 230, ink: RED_INK, density: 0.92 }],
    jpeg: 0.9,
    exif: orientation,
    keepPixels: true,
  };
}

/** 在页面里画出所有图片文件样本，存进 work/files/；返回 `{ 文件名: { path, scene } }`。 */
async function makeFiles(page, names = Object.keys(FILE_SCENES)) {
  mkdirSync(join(work, 'files'), { recursive: true });
  const made = {};
  for (const name of names) {
    const opts = FILE_SCENES[name];
    const scene = await page.evaluate((o) => window.__ex.makeScene(o), opts);
    let bytes = Buffer.from(scene.b64, 'base64');
    if (opts.exif) bytes = withExifOrientation(bytes, opts.exif);
    const path = join(work, 'files', name);
    writeFileSync(path, bytes);
    delete scene.b64;
    made[name] = { path, scene, bytes: bytes.length };
  }
  observe(
    'C-样本文件大小（字节）',
    Object.fromEntries(Object.entries(made).map(([k, v]) => [k, v.bytes])),
  );
  return made;
}

/** 选中“图片文件”来源（对话框开着、文档开着时默认是页面来源）。 */
async function chooseFileSource(page) {
  const s = await readDialog(page);
  if (
    s.source.some((r) => r.label === TEXT.sourcePage) &&
    s.source.find((r) => r.checked)?.label !== TEXT.sourceFile
  ) {
    await page
      .locator(`${DIALOG} [role="radiogroup"][aria-label="来源"] label`)
      .filter({ hasText: TEXT.sourceFile })
      .click();
  }
}

/** 选一个文件（隐藏的 input），等来源图画出来。返回对话框的样子和“选中到画出来”的毫秒数。 */
async function pickFile(page, path) {
  await clearCalls(page);
  await page.locator(`${DIALOG} input[type="file"]`).setInputFiles(path);
  const s = await waitFor(
    '来源图画出来',
    async () => {
      const d = await readDialog(page);
      const drawn = await page.evaluate(() => window.__ex.draws.some((x) => x.kind === 'source'));
      return d?.stage?.canvas && drawn ? d : false;
    },
    60_000,
  );
  const [ms] = await page.evaluate(() =>
    window.__ex.latency((i) => i.change && i.type === 'file', 'source'),
  );
  return { s, ms };
}

/**
 * 文件来源：框住章、等预览、检查框和预览；`scene` 是 `makeScene` 返回的（`width`、`height`、`sealBox`）。
 * 对话框留着。返回 `{ s, region, frame }`，`region` 是 `fileRegion` 算的（取回那一块的大小和对法）。
 */
async function frameFile(page, { label, scene, margin = 0.2, note = TEXT.recognizedRed }) {
  const frame = fileFrame(scene.sealBox, scene.width, scene.height, margin);
  await dragOnStage(page, frame.from, frame.to);
  await settle(page, 60_000);
  const s = await readDialog(page);
  expectThat(
    label,
    s.box &&
      near(s.box.x, frame.from.x, 0.012) &&
      near(s.box.y, frame.from.y, 0.012) &&
      near(s.box.x + s.box.width, frame.to.x, 0.012) &&
      near(s.box.y + s.box.height, frame.to.y, 0.012),
    '框就是拖出来的那一块',
    { box: s.box, frame },
  );
  if (note !== null) {
    expectThat(label, s.inkNote === note, `认出的颜色：“${note}”`, s.inkNote);
  }
  expectThat(label, s.result !== null && s.errors.length === 0, '预览出来了，没有报错', {
    result: s.result,
    errors: s.errors,
    placeholders: s.placeholders,
  });
  const region = s.box ? fileRegion(scene, s.box) : null;
  if (region && s.result) {
    expectThat(
      label,
      s.result.width <= region.rw + 1 && s.result.width >= 1,
      '预览的大小不超过框在原图上取出来（长边 ≤ 1600）的那一块',
      { result: s.result, region: [region.rw, region.rh] },
    );
  }
  return { s, region, frame };
}

async function sessionC() {
  const scans = await getScans();
  const pdf = writePdf(join(work, 'scan.pdf'), [{ ...A4, image: 'scanRed' }], scans);
  const run = await start([pdf]);
  const { page } = run;
  let files = null;
  const sheet = [];
  try {
    await step('C0 画样本文件', page, async () => {
      const started = Date.now();
      files = await makeFiles(page, [
        'seal-red.png',
        'photo-4000x3000.jpg',
        'exif6.jpg',
        'exif3.jpg',
        'exif8.jpg',
        'seal-blue.jpg',
        'signature.png',
      ]);
      observe('C0-画样本用时（秒）', Number(((Date.now() - started) / 1000).toFixed(1)));
    });
    if (files === null) return;

    // 逐个文件：选、框、存、和真值比
    const cases = [
      ['C1 PNG 图片', 'seal-red.png', { ink: RED_INK, note: TEXT.recognizedRed }],
      [
        'C2 4000×3000 的 JPEG（大图）',
        'photo-4000x3000.jpg',
        { ink: RED_INK, note: TEXT.recognizedRed, big: true },
      ],
      [
        'C3 EXIF 方向 6（顺时针 90°）的 JPEG',
        'exif6.jpg',
        { ink: RED_INK, note: TEXT.recognizedRed, upright: true },
      ],
      [
        'C4 EXIF 方向 3（转 180°）的 JPEG',
        'exif3.jpg',
        { ink: RED_INK, note: TEXT.recognizedRed, upright: true },
      ],
      [
        'C5 EXIF 方向 8（逆时针 90°）的 JPEG',
        'exif8.jpg',
        { ink: RED_INK, note: TEXT.recognizedRed, upright: true },
      ],
      ['C6 蓝章', 'seal-blue.jpg', { ink: BLUE_INK, note: TEXT.recognizedBlue }],
    ];
    for (const [title, name, o] of cases) {
      const label = title.split(' ')[0];
      await step(title, page, async () => {
        const file = files[name];
        const scene = file.scene;
        await openExtract(page, {});
        await chooseFileSource(page);
        const picked = await pickFile(page, file.path);
        observe(`${label}-选中到来源图画出来（毫秒）`, picked.ms);
        const s0 = picked.s;
        expectThat(label, s0.fileName === name, '文件名显示在“选择文件…”旁边', s0.fileName);
        expectThat(
          label,
          near(s0.stage.canvas.width / s0.stage.canvas.height, scene.width / scene.height, 0.02) &&
            Math.max(s0.stage.canvas.width, s0.stage.canvas.height) <= 1024,
          '来源图是摆正之后的（宽高比和图一样，长边 ≤ 1024）',
          { canvas: s0.stage.canvas, image: [scene.width, scene.height] },
        );
        expectThat(
          label,
          s0.name === stripExt(name),
          `名称默认是文件名去掉扩展名“${stripExt(name)}”`,
          s0.name,
        );
        if (o.upright) {
          const orient = await page.evaluate((key) => window.__ex.stageOrientation(key), scene.key);
          observe(
            `${label}-来源图方向`,
            orient &&
              Object.fromEntries(
                Object.entries(orient).map(([k, v]) => [k, typeof v === 'number' ? round3(v) : v]),
              ),
          );
          expectThat(
            label,
            orient !== null &&
              orient.sameAspect &&
              orient.identity > Math.max(orient.rotate180, orient.flipX, orient.flipY) + 0.05,
            '来源图摆正了（和摆正的原图最像，不是转 180° 或翻转的）',
            orient,
          );
        }
        const framed = await frameFile(page, { label, scene, note: o.note });
        if (o.big) {
          const release = await releaseToPreview(page);
          observe(`${label}-松手到预览（毫秒）`, release);
          // 拖滑块：左右各按几下（间隔 300 ms），量每一下输入到预览重画的用时；按完回到 50
          await clearCalls(page);
          const slider = page.locator(`${DIALOG} input.mg-extract-strength`);
          await slider.focus();
          for (let k = 0; k < 10; k++) {
            await page.keyboard.press(k % 2 === 0 ? 'ArrowRight' : 'ArrowLeft');
            await sleep(300);
          }
          const latency = await page.evaluate(() =>
            window.__ex.latency(
              (i) => i.cls.includes('mg-extract-strength') && !i.change,
              'preview',
            ),
          );
          const known = latency.filter((v) => v !== null).sort((a, b) => a - b);
          observe(`${label}-滑块每按一下到预览重画（毫秒）`, {
            all: latency,
            median: known[known.length >> 1] ?? null,
            max: known.at(-1) ?? null,
          });
          expectThat(
            label,
            known.length === latency.length && (known.at(-1) ?? 0) < 1500,
            '拖滑块每次都重画预览，每次在 1.5 秒内',
            latency,
          );
          const back = await readDialog(page);
          expectThat(label, back.strength === '50', '左右各按 5 下，滑块回到 50', back.strength);
        }
        await shot(page, `${label.toLowerCase()}-preview`);
        const saved = await saveAndRead(page);
        const m = await analyzeStamp(page, {
          bytes: saved.bytes,
          key: scene.key,
          map: framed.region.map,
          rw: framed.region.rw,
          rh: framed.region.rh,
          ink: o.ink,
        });
        observe(`${label}-和真值比`, expectQuality(label, m, { colorMax: 45 }));
        expectThat(
          label,
          saved.entry.name === `${stripExt(name)}.png`,
          '库里的名字是文件名.png',
          saved.entry.name,
        );
        sheet.push({ label: title, png: saved.bytes.toString('base64') });
        if (o.big) {
          // 大图：来源图、预览的用时已经量过；再把滑块拖一遍的用时在 J 里量
          await page.evaluate((key) => delete window.__ex.truth[key], scene.key);
        }
      });
    }
    if (sheet.length > 0) {
      await saveSheet(
        page,
        'c-result-sheet',
        sheet.map((r) => ({ label: r.label.slice(0, 22), png: r.png })),
        {
          cell: 260,
          columns: 3,
        },
      );
    }

    await step('C7 黑色签名：从“签名”标签页打开', page, async () => {
      const file = files['signature.png'];
      const scene = file.scene;
      const s0 = await openExtract(page, { tab: '签名' });
      observe('C7-默认', {
        title: s0.title,
        label: s0.label,
        ink: s0.ink,
        name: s0.name,
        source: s0.source,
      });
      expectThat(
        'C7',
        s0.title === TEXT.titleSignature && s0.label === TEXT.titleSignature,
        '标题是“提取签名”',
        {
          title: s0.title,
          label: s0.label,
        },
      );
      expectThat('C7', s0.ink.find((r) => r.checked)?.label === '黑', '颜色默认选“黑”', s0.ink);
      expectThat('C7', s0.name === '提取的签名', '名称默认“提取的签名”', s0.name);
      await chooseFileSource(page);
      await pickFile(page, file.path);
      const framed = await frameFile(page, { label: 'C7', scene, note: null });
      const s = framed.s;
      expectThat('C7', s.inkNote === null, '颜色是手选的“黑”，不显示“认出的是…”', s.inkNote);
      await shot(page, 'c7-signature');
      const saved = await saveAndRead(page, 'signature');
      expectThat('C7', saved.entry.kind === 'signature', '存进了“签名”这一类', saved.entry.kind);
      const tabNow = await page
        .locator(`${LIBRARY} .mg-stamp-library-tabs button[aria-pressed="true"]`)
        .innerText();
      expectThat('C7', tabNow === '签名', '库对话框还停在“签名”标签页，新条目在里面', tabNow);
      const m = await analyzeStamp(page, {
        bytes: saved.bytes,
        key: scene.key,
        map: framed.region.map,
        rw: framed.region.rw,
        rh: framed.region.rh,
        ink: BLACK_INK,
      });
      observe('C7-和真值比', expectQuality('C7', m, { colorMax: 45 }));
      await saveSheet(
        page,
        'c7-signature-sheet',
        [{ label: '签名', png: saved.bytes.toString('base64') }],
        {
          cell: 420,
          columns: 1,
        },
      );
    });

    await step('C8 把文件拖进对话框（页面里合成的拖放事件）', page, async () => {
      const file = files['seal-red.png'];
      await openExtract(page, { tab: '印章' });
      const before = await readDialog(page);
      const result = await page.evaluate(
        async ([b64, name]) => {
          const dialog = document.querySelector('dialog.mg-extract-dialog');
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const make = (type) => {
            const transfer = new DataTransfer();
            transfer.items.add(new File([bytes], name, { type: 'image/png' }));
            return new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer });
          };
          const over = make('dragover');
          dialog.dispatchEvent(over);
          const drop = make('drop');
          dialog.dispatchEvent(drop);
          // 文本拖进来不拦
          const text = new DataTransfer();
          text.setData('text/plain', 'abc');
          const other = new DragEvent('dragover', {
            bubbles: true,
            cancelable: true,
            dataTransfer: text,
          });
          dialog.dispatchEvent(other);
          return {
            overPrevented: over.defaultPrevented,
            dropEffect: over.dataTransfer.dropEffect,
            dropPrevented: drop.defaultPrevented,
            textPrevented: other.defaultPrevented,
          };
        },
        [readFileSync(file.path).toString('base64'), 'dropped-seal.png'],
      );
      observe('C8-事件', result);
      // dropEffect 在页面里 new 出来的 DataTransfer 上设不进去（浏览器只认真拖放的），这里只看有没有被接下
      expectThat(
        'C8',
        result.overPrevented,
        '文件拖过来时 dragover 被接下（preventDefault）',
        result,
      );
      expectThat('C8', result.dropPrevented, 'drop 被接下（浏览器不会把文件当网页打开）', result);
      expectThat('C8', !result.textPrevented, '拖进来的不是文件时不拦', result);
      const s = await waitFor(
        '拖进来的文件载入',
        async () => {
          const d = await readDialog(page);
          return d?.fileName === 'dropped-seal.png' && d.stage?.canvas ? d : false;
        },
        15_000,
      );
      expectThat(
        'C8',
        s.source.find((r) => r.checked)?.label === TEXT.sourceFile && s.name === 'dropped-seal',
        '来源切到“图片文件”，名称是文件名',
        { source: s.source, name: s.name },
      );
      expectThat('C8', before.fileName === null, '拖之前没有选过文件', before.fileName);
      // 再试 CDP 的真拖放事件（文件由浏览器按路径读，不是页面里 new 出来的 File）：WebView2 能不能收到，收到了认不认
      let cdp;
      try {
        const session = await page.context().newCDPSession(page);
        const box = await page.locator(DIALOG).boundingBox();
        const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const data = { items: [], files: [file.path], dragOperationsMask: 1 };
        await session.send('Input.dispatchDragEvent', { type: 'dragEnter', ...at, data });
        await session.send('Input.dispatchDragEvent', { type: 'dragOver', ...at, data });
        await session.send('Input.dispatchDragEvent', { type: 'drop', ...at, data });
        await sleep(800);
        const after = await readDialog(page);
        cdp = `CDP 的 drop 之后文件名是 ${after?.fileName}`;
        expectThat(
          'C8',
          after?.fileName === 'seal-red.png',
          'CDP 注入的真文件拖放也能载入（文件名变成 seal-red.png）',
          after?.fileName,
        );
        await session.detach();
      } catch (error) {
        cdp = `CDP 拖放出错：${describeError(error).slice(0, 120)}`;
      }
      observe('C8-CDP 真拖放', cdp);
      await shot(page, 'c8-dropped');
      await closeDialogs(page);
    });
  } finally {
    await stop(run, 'C');
  }
}

/** 文件名去掉最后一个扩展名。 */
const stripExt = (name) =>
  name.lastIndexOf('.') > 0 ? name.slice(0, name.lastIndexOf('.')) : name;

// ---------- 会话 D：调整 ----------

const previewStats = (page) => page.evaluate(() => window.__ex.previewStats());
const slider = (page) => page.locator(`${DIALOG} input.mg-extract-strength`);

/** 键盘把滑块调到 `target`（先 Home 到 0，再按右方向键）；返回滑块上显示的值。 */
async function setStrength(page, target) {
  const box = slider(page);
  await box.focus();
  await page.keyboard.press('Home');
  for (let k = 0; k < target; k++) await page.keyboard.press('ArrowRight');
  await settle(page);
  return (await readDialog(page)).strength;
}

async function sessionD() {
  const run = await start([]);
  const { page } = run;
  let files = null;
  try {
    await step('D0 画样本文件', page, async () => {
      files = await makeFiles(page, ['adjust-seal.png', 'adjust-sig.png']);
    });
    if (files === null) return;

    await step('D1 强度 0、25、50、75、100：结果单调变多', page, async () => {
      const scene = files['adjust-seal.png'].scene;
      await openExtract(page, {});
      await pickFile(page, files['adjust-seal.png'].path);
      const framed = await frameFile(page, { label: 'D1', scene, margin: 0.12 });
      const at50 = await previewStats(page);
      const rows = {};
      for (const target of [0, 25, 50, 75, 100]) {
        const shown = await setStrength(page, target);
        const s = await readDialog(page);
        const stats = await previewStats(page);
        rows[target] = {
          shown,
          out: await page.locator(`${DIALOG} output`).innerText(),
          mass: stats?.mass ?? 0,
          nonzero: stats?.nonzero ?? 0,
          note: s.inkNote,
          placeholder: s.placeholders.find((p) => p.inPreview)?.text ?? null,
          hash: stats?.hash ?? null,
        };
      }
      observe('D1-各强度的不透明度总量', rows);
      const masses = [0, 25, 50, 75, 100].map((k) => rows[k].mass);
      expectThat(
        'D1',
        masses.every((m, i) => i === 0 || m >= masses[i - 1]),
        '强度越大，不透明度总量不减（单调变多）',
        masses,
      );
      expectThat('D1', masses[4] > masses[0], '强度 100 比强度 0 明显多', masses);
      expectThat(
        'D1',
        masses[4] > masses[2] * 1.02 || masses[2] > masses[0] * 1.02,
        '强度的变化真的影响结果（不是全程不变）',
        masses,
      );
      expectThat(
        'D1',
        [0, 25, 50, 75, 100].every((k) => rows[k].shown === String(k) && rows[k].out === String(k)),
        '滑块旁边显示的数字就是它的值',
        rows,
      );
      expectThat(
        'D1',
        at50 !== null && rows[50].hash === at50.hash,
        '来回调之后回到 50，预览和一开始的 50 逐像素一样（结果只和设置有关）',
        { first: at50?.hash, again: rows[50].hash },
      );
      expectThat('D1', framed.s.result !== null, '默认强度下预览出来了', framed.s.caption);
      await setStrength(page, 0);
      await shot(page, 'd1-strength0');
      await setStrength(page, 100);
      await shot(page, 'd1-strength100');
      await setStrength(page, 50);
      await closeDialogs(page);
    });

    await step('D2 去杂点：红色小点（自动识别）', page, async () => {
      const scene = files['adjust-seal.png'].scene;
      await openExtract(page, {});
      await pickFile(page, files['adjust-seal.png'].path);
      await frameFile(page, { label: 'D2', scene, margin: 0.12 });
      const box = page.locator(`${DIALOG} input[type="checkbox"]`);
      expectThat('D2', await box.isChecked(), '去杂点默认勾上', null);
      const on = await previewStats(page);
      await box.uncheck();
      await settle(page);
      const off = await previewStats(page);
      observe('D2-去杂点开关', {
        on: pick(on, ['components', 'smallComponents', 'mass']),
        off: pick(off, ['components', 'smallComponents', 'mass']),
      });
      expectThat(
        'D2',
        on && off && off.smallComponents > on.smallComponents + 20,
        '关掉去杂点，小斑点（面积 < 30 像素的连通块）明显变多',
        {
          on: pick(on, ['smallComponents', 'components']),
          off: pick(off, ['smallComponents', 'components']),
        },
      );
      expectThat(
        'D2',
        on && off && Math.abs(on.mass - off.mass) < 0.1 * on.mass,
        '去杂点只去小点，章本身的不透明度总量变化不到 10%',
        { on: on?.mass, off: off?.mass },
      );
      await shot(page, 'd2-despeckle-off');
      await box.check();
      await settle(page);
      const again = await previewStats(page);
      expectThat('D2', again?.hash === on?.hash, '重新勾上，预览回到原来的样子（逐像素一样）', {
        on: on?.hash,
        again: again?.hash,
      });
      await closeDialogs(page);
    });

    await step('D3 去杂点：黑色小点（签名，颜色选黑）', page, async () => {
      await openExtract(page, { tab: '签名' });
      await pickFile(page, files['adjust-sig.png'].path);
      const frame = { from: { x: 0.08, y: 0.2 }, to: { x: 0.92, y: 0.8 } };
      await dragOnStage(page, frame.from, frame.to);
      await settle(page);
      const on = await previewStats(page);
      const box = page.locator(`${DIALOG} input[type="checkbox"]`);
      await box.uncheck();
      await settle(page);
      const off = await previewStats(page);
      observe('D3-去杂点开关（黑色小点）', {
        on: pick(on, ['components', 'smallComponents', 'mass']),
        off: pick(off, ['components', 'smallComponents', 'mass']),
      });
      expectThat(
        'D3',
        on && off && off.smallComponents > on.smallComponents + 20,
        '黑色小点：关掉去杂点，小斑点明显变多',
        {
          on: pick(on, ['smallComponents', 'components']),
          off: pick(off, ['smallComponents', 'components']),
        },
      );
      expectThat(
        'D3',
        on && on.smallComponents <= 5,
        '勾上去杂点之后，小斑点只剩很少（≤ 5）',
        pick(on, ['smallComponents']),
      );
      expectThat(
        'D3',
        on && on.biggest > 0.5 * on.mass * 0.5,
        '签名的笔画还在（最大的连通块占大头）',
        pick(on, ['biggest', 'mass']),
      );
      await shot(page, 'd3-despeckle-signature-off');
      await closeDialogs(page);
    });

    await step('D4 统一颜色 / 保留原色、预览背景', page, async () => {
      const scene = files['adjust-seal.png'].scene;
      await openExtract(page, {});
      await pickFile(page, files['adjust-seal.png'].path);
      await frameFile(page, { label: 'D4', scene, margin: 0.12 });
      const solid = await previewStats(page);
      const group = (name) => page.locator(`${DIALOG} [role="radiogroup"][aria-label="${name}"]`);
      await group('颜色处理').locator('label').filter({ hasText: '保留原色' }).click();
      await settle(page);
      const original = await previewStats(page);
      observe('D4-颜色处理', {
        solidColors: solid?.colors,
        originalColors: original?.colors,
        solidMass: solid?.mass,
        originalMass: original?.mass,
      });
      // 画布按预乘的不透明度存颜色，半透明的像素读回来会差 1、2；所以“一种颜色”实际上是十来个相近的值
      observe('D4-统一颜色最多的几种', solid?.top);
      expectThat(
        'D4',
        solid && solid.colors <= 16,
        '统一颜色：不透明度 ≥ 0.5 的地方只有一种颜色（读回来允许有舍入出来的十几个相近值）',
        { colors: solid?.colors, top: solid?.top },
      );
      expectThat(
        'D4',
        original && original.colors > 20,
        '保留原色：保留照片上深浅不一的颜色（> 20 种）',
        original?.colors,
      );
      expectThat(
        'D4',
        original && solid && original.hash === solid.hash,
        '两种颜色处理的不透明度一样（只是颜色不同）',
        { solid: solid?.hash, original: original?.hash },
      );
      await shot(page, 'd4-original-color');
      await group('颜色处理').locator('label').filter({ hasText: '统一颜色' }).click();
      await settle(page);
      const back = await previewStats(page);
      // 半透明像素的颜色读回来有预乘的舍入（读几次、走不走显卡都会差 1），所以颜色只比几乎不透明的像素
      expectThat(
        'D4',
        back?.hash === solid?.hash &&
          back?.solidColor &&
          solid?.solidColor &&
          back.solidColor.every((v, i) => near(v, solid.solidColor[i], 1)),
        '切回统一颜色，预览回到原来的样子（不透明度逐像素一样、颜色一样）',
        { solid: pick(solid, ['hash', 'solidColor']), back: pick(back, ['hash', 'solidColor']) },
      );
      expectThat(
        'D4',
        original?.solidColor &&
          solid?.solidColor &&
          original.solidColor.every((v, i) => near(v, solid.solidColor[i], 25)),
        '保留原色的平均颜色和统一颜色接近（都是这枚章的红）',
        { solid: solid?.solidColor, original: original?.solidColor },
      );

      // 预览背景
      const s0 = await readDialog(page);
      await group('预览背景').locator('label').filter({ hasText: '盖在白纸上' }).click();
      const s1 = await readDialog(page);
      const white = await previewStats(page);
      observe('D4-预览背景', {
        before: [s0.background, s0.backgroundStyle.slice(0, 40)],
        after: [s1.background, s1.backgroundStyle.slice(0, 40)],
      });
      expectThat(
        'D4',
        s0.background === 'checker' && s1.background === 'white',
        '预览背景在“透明背景”和“盖在白纸上”之间切换',
        { before: s0.background, after: s1.background },
      );
      expectThat(
        'D4',
        s0.backgroundStyle !== 'none' && s1.backgroundStyle === 'none',
        '透明背景是棋盘格（有背景图）、白纸是纯白（没有背景图）',
        { checker: s0.backgroundStyle.slice(0, 60), white: s1.backgroundStyle },
      );
      expectThat('D4', white?.hash === solid?.hash, '切换背景不改预览画布上的像素', {
        before: solid?.hash,
        after: white?.hash,
      });
      await shot(page, 'd4-background-white', s1.dialogRect);
      await group('预览背景').locator('label').filter({ hasText: '透明背景' }).click();
      await closeDialogs(page);
    });

    await step('D5 颜色选“蓝”：红章框里没有蓝色', page, async () => {
      const scene = files['adjust-seal.png'].scene;
      await openExtract(page, {});
      await pickFile(page, files['adjust-seal.png'].path);
      await frameFile(page, { label: 'D5', scene, margin: 0.12 });
      const group = (name) => page.locator(`${DIALOG} [role="radiogroup"][aria-label="${name}"]`);
      await group('颜色').locator('label').filter({ hasText: '蓝' }).click();
      await settle(page);
      const s = await readDialog(page);
      const status = s.placeholders.find((p) => p.inPreview);
      observe('D5-选蓝之后', {
        placeholder: status,
        submit: s.submit,
        result: s.result,
        caption: s.caption,
        inkNote: s.inkNote,
      });
      expectThat('D5', status?.text === TEXT.noInkBlue, `预览处写“${TEXT.noInkBlue}”`, status);
      expectThat('D5', status?.role === 'status', '这句话是 role=status（读屏软件能读到）', status);
      expectThat('D5', s.submit?.disabled === true, '“存入印章库”点不了', s.submit);
      expectThat(
        'D5',
        s.submit?.title !== TEXT.needBox,
        '已经框好了、只是没有这个颜色时，“存入印章库”的提示不该说“先在左边框出印章”',
        s.submit?.title,
      );
      // 提示文字在棋盘格上看得清吗（WCAG 对比度，普通文字至少 4.5）
      const paint = await page.evaluate(() => {
        const d = document.querySelector('dialog.mg-extract-dialog');
        const text = getComputedStyle(
          d.querySelector('.mg-extract-preview-area .mg-extract-placeholder'),
        );
        const area = getComputedStyle(d.querySelector('.mg-extract-preview-area'));
        return {
          color: text.color,
          size: text.fontSize,
          opacity: text.opacity,
          own: text.backgroundColor,
          image: area.backgroundImage,
          back: area.backgroundColor,
        };
      });
      // 全透明的不算一种底色（`rgba(0, 0, 0, 0)` 不是黑）
      const rgbs = (text) =>
        [...text.matchAll(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/g)]
          .filter((m) => m[4] === undefined || Number(m[4]) > 0)
          .map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
      const lum = ([r, g, b]) => {
        const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const fore = rgbs(paint.color)[0];
      // 文字自己垫了不透明的底，就只和这块底比；没有垫，和预览处背景里的每一种颜色比
      const backs = /^rgb\(/.test(paint.own)
        ? rgbs(paint.own)
        : [...rgbs(paint.image), ...rgbs(paint.back)];
      const ratios = fore
        ? backs.map(
            (b) => (Math.max(lum(fore), lum(b)) + 0.05) / (Math.min(lum(fore), lum(b)) + 0.05),
          )
        : [];
      const worst = ratios.length > 0 ? Math.min(...ratios) : null;
      observe('D5-提示文字的对比度', {
        color: paint.color,
        size: paint.size,
        opacity: paint.opacity,
        backs,
        worst: worst && round2(worst),
      });
      expectThat(
        'D5',
        worst !== null && worst >= 4.5,
        '预览处的提示文字和它背后的颜色的对比度至少 4.5:1',
        { paint, worst },
      );
      expectThat(
        'D5',
        s.result === null && s.caption === '',
        '没有预览画布、没有“提取结果 W × H”',
        { result: s.result, caption: s.caption },
      );
      await shot(page, 'd5-no-blue');
      // 黑色在红章里也找不到
      await group('颜色').locator('label').filter({ hasText: '黑' }).click();
      await settle(page);
      const black = await readDialog(page);
      expectThat(
        'D5',
        black.placeholders.some((p) => p.inPreview && p.text.includes('黑色的印迹')),
        '选“黑”：写“框里没有找到黑色的印迹…”',
        black.placeholders,
      );
      // 选“自动”回来，又认出红色
      await group('颜色').locator('label').filter({ hasText: '自动' }).click();
      await settle(page);
      const auto = await readDialog(page);
      expectThat(
        'D5',
        auto.result !== null &&
          auto.inkNote === TEXT.recognizedRed &&
          auto.submit?.disabled === false,
        '选回“自动”：又认出红色，能存',
        { note: auto.inkNote, submit: auto.submit },
      );
      await closeDialogs(page);
    });

    await step('D6 改名称：库里的名字对', page, async () => {
      const scene = files['adjust-seal.png'].scene;
      await openExtract(page, {});
      await pickFile(page, files['adjust-seal.png'].path);
      await frameFile(page, { label: 'D6', scene, margin: 0.12 });
      const name = page.locator(`${DIALOG} input.mg-extract-name`);
      await name.fill('财务专用章（测试）');
      const first = await saveAndRead(page);
      expectThat(
        'D6',
        first.entry.name === '财务专用章（测试）.png',
        '库里的名字是“财务专用章（测试）.png”',
        first.entry.name,
      );
      const shown = await page.locator(`${LIBRARY} .mg-stamp-library-name`).allTextContents();
      expectThat(
        'D6',
        shown.includes('财务专用章（测试）.png'),
        '印章库对话框的列表里写的也是这个名字',
        shown,
      );
      // 把名称清空（空格也算空）：用默认名（文件名去掉扩展名）；换个强度让内容不一样，免得和上一条重复
      await openExtract(page, {});
      await pickFile(page, files['adjust-seal.png'].path);
      await frameFile(page, { label: 'D6', scene, margin: 0.12 });
      await setStrength(page, 80);
      await name.fill('   ');
      const second = await saveAndRead(page);
      expectThat(
        'D6',
        second.entry.name === 'adjust-seal.png',
        '名称是空的（只有空格）：用默认名“adjust-seal.png”',
        second.entry.name,
      );
      await shot(page, 'd6-library', await page.locator(LIBRARY).boundingBox());
    });
  } finally {
    await stop(run, 'D');
  }
}

/** 取对象里的几项。 */
const pick = (object, keys) =>
  object === null || object === undefined
    ? object
    : Object.fromEntries(keys.map((k) => [k, object[k]]));

// ---------- 会话 E：框 ----------

const boxNow = async (page) => (await readDialog(page))?.box ?? null;
const clamp01 = (v, low = 0, high = 1) => Math.min(high, Math.max(low, v));

/** 屏幕上（CSS 像素）手柄的中心。 */
const handleCenter = (page, name) =>
  page.evaluate((n) => {
    const el = document.querySelector(
      `dialog.mg-extract-dialog .mg-extract-handle[data-handle="${n}"]`,
    );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
  }, name);

/** 屏幕上的绝对位置拖：`hold` 为真时不松手。 */
async function dragScreen(page, a, b, { steps = 8, hold = false } = {}) {
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps });
  if (!hold) await page.mouse.up();
}

/** 按“框的使用说明”算拖手柄之后该有的框：手柄对着的边跟着动，另一侧不动，不翻过去，最小 0.02，不出图。 */
function expectedResize(b, handle, dx, dy) {
  const MIN = 0.02;
  let left = b.x;
  let top = b.y;
  let right = b.x + b.width;
  let bottom = b.y + b.height;
  if (handle.includes('w')) left = clamp01(left + dx, 0, right - MIN);
  if (handle.includes('e')) right = clamp01(right + dx, left + MIN, 1);
  if (handle.includes('n')) top = clamp01(top + dy, 0, bottom - MIN);
  if (handle.includes('s')) bottom = clamp01(bottom + dy, top + MIN, 1);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const sameBox = (a, b, tolerance) =>
  a !== null &&
  b !== null &&
  ['x', 'y', 'width', 'height'].every((key) => near(a[key], b[key], tolerance));

const round3Box = (b) =>
  b && { x: round3(b.x), y: round3(b.y), width: round3(b.width), height: round3(b.height) };

async function sessionE() {
  const scans = await getScans();
  const specs = [
    { ...A4, image: 'scanRed' },
    { ...A4, image: 'scanBlue' },
  ];
  const pdf = writePdf(join(work, 'scan.pdf'), specs, scans);
  const g = pageGeometry(specs[0]);
  const image = { width: SCAN.width, height: SCAN.height };
  const sealBox = scans.scanRed.sealBox;
  const run = await start([pdf]);
  const { page } = run;
  try {
    await step('E1 画框；只点一下、拖得太小不算', page, async () => {
      await openExtract(page, { ready: 'page' });
      const r = await stageBox(page);
      await clearCalls(page);
      // 没有框时点一下
      await page.mouse.click(r.x + r.width * 0.5, r.y + r.height * 0.5);
      await sleep(450);
      const afterClick = await readDialog(page);
      expectThat(
        'E1',
        afterClick.box === null && afterClick.hint === TEXT.hint,
        '没有框时只点一下：不出框，提示还在',
        { box: afterClick.box, hint: afterClick.hint },
      );
      // 拖了 3 个像素：不到图宽的 2%，不算
      await dragScreen(page, { x: r.x + 60, y: r.y + 60 }, { x: r.x + 63, y: r.y + 62 });
      await sleep(450);
      const tiny = await readDialog(page);
      expectThat('E1', tiny.box === null, '拖得太小（3 像素）：不出框', tiny.box);
      expectThat(
        'E1',
        (await callsOf(page, 'render.region')).length === 0,
        '这两下都没有向引擎要图',
        (await callsOf(page, 'render.region')).length,
      );
      // 画一个框：从 (0.3, 0.35) 到 (0.7, 0.65)
      await dragOnStage(page, { x: 0.3, y: 0.35 }, { x: 0.7, y: 0.65 });
      await settle(page);
      const drawn = await readDialog(page);
      observe('E1-画出来的框', round3Box(drawn.box));
      expectThat(
        'E1',
        sameBox(drawn.box, { x: 0.3, y: 0.35, width: 0.4, height: 0.3 }, 0.012),
        '框是拖出来的那一块',
        round3Box(drawn.box),
      );
      expectThat(
        'E1',
        JSON.stringify(drawn.handles.sort()) ===
          JSON.stringify(['e', 'n', 'ne', 'nw', 's', 'se', 'sw', 'w']),
        '框上有八个手柄',
        drawn.handles,
      );
      expectThat(
        'E1',
        drawn.boxLabel === '提取范围',
        '框的 aria-label 是“提取范围”',
        drawn.boxLabel,
      );
      // 有框时，在框外点一下：框不变，也不重新取图
      await clearCalls(page);
      const r2 = await stageBox(page);
      await page.mouse.click(r2.x + r2.width * 0.08, r2.y + r2.height * 0.08);
      await sleep(500);
      const kept = await readDialog(page);
      expectThat('E1', sameBox(kept.box, drawn.box, 0.0005), '有框时在框外只点一下：框原样留着', {
        before: round3Box(drawn.box),
        after: round3Box(kept.box),
      });
      const refetch = (await callsOf(page, 'render.region')).length;
      expectThat('E1', refetch === 0, '只点一下没有改框，不重新向引擎要图', refetch);
      await shot(page, 'e1-box');
      await closeDialogs(page);
    });

    await step('E2 整个挪；拖出图外被夹住', page, async () => {
      await openExtract(page, { ready: 'page' });
      await dragOnStage(page, { x: 0.3, y: 0.35 }, { x: 0.7, y: 0.65 });
      await settle(page);
      const before = await boxNow(page);
      const r = await stageBox(page);
      const c = {
        x: r.x + (before.x + before.width / 2) * r.width,
        y: r.y + (before.y + before.height / 2) * r.height,
      };
      await dragScreen(page, c, { x: c.x + 0.1 * r.width, y: c.y + 0.08 * r.height });
      const moved = await boxNow(page);
      observe('E2-挪了 (0.1, 0.08)', { before: round3Box(before), after: round3Box(moved) });
      expectThat(
        'E2',
        sameBox(moved, { ...before, x: before.x + 0.1, y: before.y + 0.08 }, 0.01),
        '整个框跟着挪了 (0.1, 0.08)，大小不变',
        { before: round3Box(before), after: round3Box(moved) },
      );
      // 往右下拖得很远：贴着右下边，大小不变
      const c2 = {
        x: r.x + (moved.x + moved.width / 2) * r.width,
        y: r.y + (moved.y + moved.height / 2) * r.height,
      };
      await dragScreen(page, c2, { x: c2.x + 2 * r.width, y: c2.y + 2 * r.height });
      const br = await boxNow(page);
      expectThat(
        'E2',
        near(br.x + br.width, 1, 0.002) &&
          near(br.y + br.height, 1, 0.002) &&
          near(br.width, before.width, 0.004) &&
          near(br.height, before.height, 0.004),
        '往右下拖出图外：框贴着右下边、大小不变',
        round3Box(br),
      );
      const c3 = {
        x: r.x + (br.x + br.width / 2) * r.width,
        y: r.y + (br.y + br.height / 2) * r.height,
      };
      await dragScreen(page, c3, { x: c3.x - 2 * r.width, y: c3.y - 2 * r.height });
      const tl = await boxNow(page);
      expectThat(
        'E2',
        near(tl.x, 0, 0.002) && near(tl.y, 0, 0.002) && near(tl.width, before.width, 0.004),
        '往左上拖出图外：框贴着左上边、大小不变',
        round3Box(tl),
      );
      await settle(page);
      await closeDialogs(page);
    });

    await step('E3 八个手柄各拖一次（再拖回来）', page, async () => {
      await openExtract(page, { ready: 'page' });
      await dragOnStage(page, { x: 0.3, y: 0.3 }, { x: 0.7, y: 0.7 });
      await settle(page);
      const r = await stageBox(page);
      const base = await boxNow(page);
      const table = [
        ['nw', -0.06, -0.05],
        ['n', 0.04, -0.06],
        ['ne', 0.06, -0.05],
        ['e', 0.06, 0.04],
        ['se', 0.06, 0.05],
        ['s', -0.04, 0.06],
        ['sw', -0.06, 0.05],
        ['w', -0.06, -0.04],
      ];
      const results = {};
      for (const [name, dx, dy] of table) {
        const before = await boxNow(page);
        const at = await handleCenter(page, name);
        if (!at) {
          expectThat('E3', false, `手柄 ${name} 找得到`, null);
          continue;
        }
        await dragScreen(
          page,
          at,
          { x: at.x + dx * r.width, y: at.y + dy * r.height },
          { steps: 6 },
        );
        const after = await boxNow(page);
        const want = expectedResize(before, name, dx, dy);
        results[name] = {
          size: [at.w, at.h],
          before: round3Box(before),
          after: round3Box(after),
          want: round3Box(want),
        };
        expectThat(
          'E3',
          sameBox(after, want, 0.01),
          `拖手柄 ${name}（${dx}, ${dy}）：对着的边跟着动，另一侧不动`,
          results[name],
        );
        // 拖回去
        const back = await handleCenter(page, name);
        await dragScreen(
          page,
          back,
          { x: back.x - dx * r.width, y: back.y - dy * r.height },
          { steps: 6 },
        );
        const restored = await boxNow(page);
        expectThat(
          'E3',
          sameBox(restored, before, 0.012),
          `手柄 ${name} 拖回去，框回到原来的样子`,
          { before: round3Box(before), restored: round3Box(restored) },
        );
      }
      observe('E3-各手柄', results);
      expectThat(
        'E3',
        sameBox(await boxNow(page), base, 0.02),
        '八个都拖完拖回，框还是最初的样子',
        { base: round3Box(base), now: round3Box(await boxNow(page)) },
      );
      // 夹住：南东手柄拖出图外、西北手柄拖出图外
      const se = await handleCenter(page, 'se');
      await dragScreen(page, se, { x: se.x + 2 * r.width, y: se.y + 2 * r.height });
      const b1 = await boxNow(page);
      expectThat(
        'E3',
        near(b1.x + b1.width, 1, 0.002) &&
          near(b1.y + b1.height, 1, 0.002) &&
          near(b1.x, base.x, 0.01),
        'se 手柄拖出图外：右下贴边，左上不动',
        round3Box(b1),
      );
      const nw = await handleCenter(page, 'nw');
      await dragScreen(page, nw, { x: nw.x - 2 * r.width, y: nw.y - 2 * r.height });
      const b2 = await boxNow(page);
      expectThat(
        'E3',
        near(b2.x, 0, 0.002) && near(b2.y, 0, 0.002) && near(b2.x + b2.width, 1, 0.002),
        'nw 手柄拖出图外：左上贴边',
        round3Box(b2),
      );
      // 翻不过去：w 手柄一直拖到右边去，框窄到最小就停
      const w = await handleCenter(page, 'w');
      await dragScreen(page, w, { x: w.x + 3 * r.width, y: w.y });
      const b3 = await boxNow(page);
      expectThat(
        'E3',
        near(b3.width, 0.02, 0.004) && near(b3.x + b3.width, 1, 0.002),
        'w 手柄拖过对面的边：窄到 2% 就停，不翻过去',
        round3Box(b3),
      );
      await closeDialogs(page);
    });

    await step('E4 从里面拖到图外：框夹在图里', page, async () => {
      await openExtract(page, { ready: 'page' });
      await dragOnStage(page, { x: 0.9, y: 0.9 }, { x: -0.4, y: -0.3 });
      const a = await boxNow(page);
      expectThat(
        'E4',
        near(a.x, 0, 0.002) &&
          near(a.y, 0, 0.002) &&
          near(a.x + a.width, 0.9, 0.012) &&
          near(a.y + a.height, 0.9, 0.012),
        '拖到图的左上外面：框夹在图边上',
        round3Box(a),
      );
      await dragOnStage(page, { x: 0.96, y: 0.96 }, { x: 1.8, y: 1.7 });
      const b = await boxNow(page);
      expectThat(
        'E4',
        near(b.x + b.width, 1, 0.002) && near(b.y + b.height, 1, 0.002) && near(b.x, 0.96, 0.012),
        '拖到图的右下外面：框夹在图边上',
        round3Box(b),
      );
      await closeDialogs(page);
    });

    await step('E5 键盘：Enter 放框、方向键、Shift、Alt 加方向键', page, async () => {
      await openExtract(page, { ready: 'page' });
      const stage = page.locator(`${DIALOG} .mg-extract-stage`);
      await stage.focus();
      const before = await readDialog(page);
      expectThat('E5', before.box === null, '还没有框', before.box);
      await page.keyboard.press('Enter');
      await sleep(100);
      const s1 = await readDialog(page);
      const aspect = s1.stage.canvas.width / s1.stage.canvas.height;
      const want = { x: 0.2, y: (1 - 0.6 * aspect) / 2, width: 0.6, height: 0.6 * aspect };
      observe('E5-Enter 放出的框', round3Box(s1.box));
      expectThat(
        'E5',
        sameBox(s1.box, want, 0.004),
        'Enter 在图正中放一个框（占短边 60%，像素上是正方形）',
        { got: round3Box(s1.box), want: round3Box(want) },
      );
      expectThat(
        'E5',
        s1.active?.cls?.includes('mg-extract-box'),
        '焦点转到框上（接着用方向键）',
        s1.active,
      );
      const press = async (key, modifiers = []) => {
        for (const m of modifiers) await page.keyboard.down(m);
        await page.keyboard.press(key);
        for (const m of modifiers.reverse()) await page.keyboard.up(m);
        return boxNow(page);
      };
      let b = s1.box;
      let n = await press('ArrowRight');
      expectThat('E5', sameBox(n, { ...b, x: b.x + 0.01 }, 0.0006), '→ 把框右挪 1%', {
        before: round3Box(b),
        after: round3Box(n),
      });
      b = n;
      n = await press('ArrowDown');
      expectThat('E5', sameBox(n, { ...b, y: b.y + 0.01 }, 0.0006), '↓ 把框下挪 1%', {
        before: round3Box(b),
        after: round3Box(n),
      });
      b = n;
      n = await press('ArrowLeft', ['Shift']);
      expectThat('E5', sameBox(n, { ...b, x: b.x - 0.05 }, 0.0006), 'Shift+← 左挪 5%', {
        before: round3Box(b),
        after: round3Box(n),
      });
      b = n;
      n = await press('ArrowUp', ['Shift']);
      expectThat('E5', sameBox(n, { ...b, y: b.y - 0.05 }, 0.0006), 'Shift+↑ 上挪 5%', {
        before: round3Box(b),
        after: round3Box(n),
      });
      b = n;
      n = await press('ArrowRight', ['Alt']);
      expectThat(
        'E5',
        sameBox(n, { ...b, width: b.width + 0.01 }, 0.0006),
        'Alt+→ 右下角跟着动：宽加 1%（左上不动）',
        { before: round3Box(b), after: round3Box(n) },
      );
      b = n;
      n = await press('ArrowDown', ['Alt', 'Shift']);
      expectThat(
        'E5',
        sameBox(n, { ...b, height: b.height + 0.05 }, 0.0006),
        'Alt+Shift+↓ 高加 5%',
        { before: round3Box(b), after: round3Box(n) },
      );
      b = n;
      n = await press('ArrowLeft', ['Alt']);
      expectThat('E5', sameBox(n, { ...b, width: b.width - 0.01 }, 0.0006), 'Alt+← 宽减 1%', {
        before: round3Box(b),
        after: round3Box(n),
      });
      // 一直按到边：夹住
      for (let k = 0; k < 40; k++) await page.keyboard.press('ArrowLeft', { delay: 0 });
      const edge = await boxNow(page);
      expectThat('E5', near(edge.x, 0, 0.0006), '← 一直按：框停在左边（x = 0）', round3Box(edge));
      for (let k = 0; k < 12; k++) await press('ArrowDown', ['Shift']);
      const edgeY = await boxNow(page);
      expectThat(
        'E5',
        near(edgeY.y + edgeY.height, 1, 0.0006) && near(edgeY.height, edge.height, 0.0006),
        'Shift+↓ 一直按：框停在底边，大小不变',
        round3Box(edgeY),
      );
      // 框在时再按 Enter 不改框（要在 stage 上按）
      await stage.focus();
      await page.keyboard.press('Space');
      expectThat(
        'E5',
        sameBox(await boxNow(page), edgeY, 0.0001),
        '框已经在时，在来源图上按空格不改框',
        round3Box(await boxNow(page)),
      );
      await settle(page);
      const done = await readDialog(page);
      const failed = (await callsOf(page, 'render.region')).filter((c) => c.ok === false);
      observe('E5-最后的框和请求', {
        box: round3Box(done.box),
        errors: done.errors,
        failed: failed.map((c) => ({ params: c.params, error: c.error })),
        last: (await callsOf(page, 'render.region')).at(-1),
      });
      expectThat(
        'E5',
        done.errors.length === 0 &&
          (done.result !== null || done.placeholders.some((p) => p.inPreview)),
        '键盘放的框同样会触发取图和预览，框贴着页边（x = 0、底边 = 页底）时也取得到，不报错',
        {
          caption: done.caption,
          placeholders: done.placeholders,
          errors: done.errors,
          failed: failed.map((c) => ({ params: c.params, error: c.error })),
        },
      );
      await shot(page, 'e5-keyboard');
      await closeDialogs(page);
    });

    await step('E6 连续拖的时候不发请求，停手才发一次', page, async () => {
      await openExtract(page, { ready: 'page' });
      await dragOnStage(page, { x: 0.35, y: 0.4 }, { x: 0.75, y: 0.7 });
      await settle(page);
      const r = await stageBox(page);
      const box = await boxNow(page);
      const c = {
        x: r.x + (box.x + box.width / 2) * r.width,
        y: r.y + (box.y + box.height / 2) * r.height,
      };
      await clearCalls(page);
      // 按住，挪来挪去 1.5 秒（比去抖的 200 ms 长得多），不松手
      await page.mouse.move(c.x, c.y);
      await page.mouse.down();
      for (let k = 0; k < 50; k++) {
        await page.mouse.move(c.x + 40 * Math.sin(k / 4), c.y + 30 * Math.cos(k / 5));
        await sleep(30);
      }
      const during = (await callsOf(page, 'render.region')).length;
      observe('E6-按住拖 1.5 秒时已发的请求', during);
      expectThat('E6', during === 0, '连续拖（按着没松手）的时候一个 render.region 都没发', during);
      await page.mouse.up();
      await sleep(120);
      const soon = (await callsOf(page, 'render.region')).length;
      await settle(page);
      const calls = await callsOf(page, 'render.region');
      const gap = await page.evaluate(() => {
        const up = window.__ex.pointerUps.at(-1);
        const first = window.__ex.calls.find((c) => c.label === 'render.region');
        return first ? Math.round(first.t0 - up) : null;
      });
      observe('E6-松手后', {
        requestsAt120ms: soon,
        requestsTotal: calls.length,
        firstRequestAfterRelease: gap,
      });
      expectThat('E6', calls.length === 1, '松手之后只发一次 render.region', calls.length);
      expectThat(
        'E6',
        gap !== null && gap >= 150,
        '松手后过了去抖的时间（约 200 ms）才发请求',
        gap,
      );
      // 画新框：松手后 100 ms 内又按下去拖，第一次的等待作废，只发最后那一次
      await clearCalls(page);
      const r2 = await stageBox(page);
      await dragScreen(
        page,
        { x: r2.x + r2.width * 0.05, y: r2.y + r2.height * 0.05 },
        { x: r2.x + r2.width * 0.2, y: r2.y + r2.height * 0.15 },
      );
      await sleep(100);
      await dragScreen(
        page,
        { x: r2.x + r2.width * 0.8, y: r2.y + r2.height * 0.8 },
        { x: r2.x + r2.width * 0.95, y: r2.y + r2.height * 0.92 },
      );
      await settle(page);
      const burst = await callsOf(page, 'render.region');
      expectThat(
        'E6',
        burst.length === 1,
        '连着画两个框（间隔不到 200 ms）：只为最后一个发请求',
        burst.length,
      );
      const last = await boxNow(page);
      const g1 = pageGeometry(specs[0]);
      expectThat(
        'E6',
        burst.length === 1 && sameNumbers(burst[0].params.rect, userRectOfBox(g1, last), 0.02),
        '发的请求就是最后那个框',
        { sent: burst[0]?.params.rect, want: userRectOfBox(g1, last) },
      );
      await closeDialogs(page);
    });

    await step('E7 晚到的旧结果不会盖掉新的', page, async () => {
      await openExtract(page, { ready: 'page' });
      const frameA = sealFrame(g, image, sealBox);
      await clearCalls(page);
      // 第一个请求（框 A 的）扣住不放
      await delayNext(page, 'render.region', { hold: true, count: 1 });
      await dragOnStage(page, frameA.from, frameA.to);
      await sleep(DEBOUNCE_WAIT + 300);
      const first = await callsOf(page, 'render.region');
      expectThat(
        'E7',
        first.length === 1 && first[0].t1 === null,
        '框 A 的请求发出去了，应答还扣着',
        first.length,
      );
      const busy1 = await readDialog(page);
      observe('E7-扣着时', { busy: busy1.busy, caption: busy1.caption });
      // 换一个框 B：纸最上面一条空白，没有印迹（在黑字上面）
      const rB = await stageBox(page);
      await dragScreen(
        page,
        { x: rB.x + rB.width * 0.3, y: rB.y + rB.height * 0.006 },
        { x: rB.x + rB.width * 0.5, y: rB.y + rB.height * 0.04 },
      );
      await sleep(DEBOUNCE_WAIT + 400);
      const mid = await readDialog(page);
      const second = await callsOf(page, 'render.region');
      observe('E7-框 B 的结果出来后', {
        requests: second.length,
        placeholders: mid.placeholders,
        hasResult: mid.result !== null,
      });
      expectThat(
        'E7',
        second.length >= 2 && mid.result === null,
        '框 B（纸的空白处）的结果先到：预览里没有印章',
        { requests: second.length, result: mid.result, placeholders: mid.placeholders },
      );
      // 放行框 A 的旧应答
      await releaseHeld(page, 'render.region');
      await sleep(900);
      const late = await readDialog(page);
      const lateStats = await previewStats(page);
      observe('E7-旧应答到了之后', {
        hasResult: late.result !== null,
        placeholders: late.placeholders,
        busy: late.busy,
      });
      expectThat(
        'E7',
        late.result === null && lateStats === null,
        '旧的（框 A）应答晚到：不盖掉框 B 的结果，预览里仍然没有印章',
        {
          result: late.result,
          placeholders: late.placeholders,
          stats: pick(lateStats, ['mass', 'components']),
        },
      );
      expectThat('E7', late.busy === 'false', '晚到之后不再显示“正在取图”', late.busy);
      await shot(page, 'e7-stale');
      await closeDialogs(page);
    });

    await step('E8 换页：框还在，内容换了', page, async () => {
      await openExtract(page, { ready: 'page' });
      const frame = sealFrame(g, image, sealBox);
      await dragOnStage(page, frame.from, frame.to);
      await settle(page);
      const p1 = await readDialog(page);
      const stats1 = await previewStats(page);
      expectThat(
        'E8',
        p1.pager.prevDisabled === true && p1.pager.nextDisabled === false,
        '第 1 页：“上一页”灰、“下一页”能点',
        p1.pager,
      );
      expectThat('E8', p1.inkNote === TEXT.recognizedRed, '第 1 页是红章', p1.inkNote);
      await clearCalls(page);
      await gotoPage(page, 2);
      await settle(page);
      const p2 = await readDialog(page);
      const stats2 = await previewStats(page);
      const call2 = (await callsOf(page, 'render.region')).at(-1);
      observe('E8-换到第 2 页', {
        page: p2.pager.page,
        box: round3Box(p2.box),
        note: p2.inkNote,
        pager: p2.pager,
        request: call2 && { pageId: call2.params.pageId, rect: call2.params.rect },
      });
      expectThat(
        'E8',
        p2.pager.page === '2' && p2.pager.nextDisabled === true && p2.pager.prevDisabled === false,
        '第 2 页：“下一页”灰、“上一页”能点',
        p2.pager,
      );
      expectThat('E8', sameBox(p2.box, p1.box, 0.0005), '换页之后框还在原来的位置', {
        before: round3Box(p1.box),
        after: round3Box(p2.box),
      });
      expectThat(
        'E8',
        p2.inkNote === TEXT.recognizedBlue,
        '第 2 页是蓝章：认出的是蓝色',
        p2.inkNote,
      );
      expectThat(
        'E8',
        stats2 &&
          stats1 &&
          stats2.hash !== stats1.hash &&
          stats2.top?.[0] &&
          stats2.top[0][2] > stats2.top[0][0],
        '预览换成了蓝章的内容',
        { red: stats1?.top?.[0], blue: stats2?.top?.[0] },
      );
      expectThat(
        'E8',
        call2 && call2.params.pageId === 1,
        '换页之后向引擎要的是第 2 页（pageId 1）',
        call2 && call2.params,
      );
      // 直接在页码框里填：2 → 1
      await page.locator(`${DIALOG} input.mg-extract-page`).fill('1');
      await waitFor(
        '回到第 1 页',
        async () => {
          const d = await readDialog(page);
          return d.pager.page === '1' && d.stageBusy === 'false' && d.stage?.canvas;
        },
        10_000,
      );
      await settle(page);
      const back = await readDialog(page);
      expectThat(
        'E8',
        back.pager.page === '1' &&
          back.inkNote === TEXT.recognizedRed &&
          sameBox(back.box, p1.box, 0.0005),
        '在页码框里填 1：回到第 1 页，框还在，又是红章',
        { pager: back.pager, note: back.inkNote },
      );
      // 填超出范围的页码：不换页、不出错
      await page.locator(`${DIALOG} input.mg-extract-page`).fill('9');
      await sleep(400);
      const out = await readDialog(page);
      expectThat(
        'E8',
        out.stage !== null && out.errors.length === 0 && out.inkNote === TEXT.recognizedRed,
        '页码框里填 9（超出 2 页）：停在原来那页，不出错',
        { pager: out.pager, errors: out.errors, note: out.inkNote },
      );
      await closeDialogs(page);
    });

    await step('E9 大一点的框（长边超过 288 pt）也取得到', page, async () => {
      await openExtract(page, { ready: 'page' });
      await clearCalls(page);
      await dragOnStage(page, { x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 });
      await settle(page);
      const s = await readDialog(page);
      const calls = await callsOf(page, 'render.region');
      const last = calls.at(-1);
      observe('E9-大框的请求', {
        params: last?.params,
        ok: last?.ok,
        error: last?.error,
        errors: s.errors,
        caption: s.caption,
      });
      expectThat(
        'E9',
        last?.ok === true && s.errors.length === 0 && s.result !== null,
        '长边超过 288 pt 的大框也取得到（分辨率按长边 ≤ 1600 像素调低），预览出来',
        { ok: last?.ok, error: last?.error, errors: s.errors, params: last?.params },
      );
      expectThat(
        'E9',
        Number.isInteger(last?.params.dpi),
        '发给引擎的 dpi 是整数（引擎协议里 dpi 是 u32）',
        last?.params.dpi,
      );
      // 直接问引擎，看是不是小数的 dpi 被拒了
      const doc = await engineDoc(page);
      const rect = last?.params.rect ?? [100, 100, 500, 700];
      const fractional = await engineTry(page, 'render.region', {
        docId: doc.docId,
        pageId: doc.pageIds[0],
        rect,
        dpi: 171.123,
      });
      const whole = await engineTry(page, 'render.region', {
        docId: doc.docId,
        pageId: doc.pageIds[0],
        rect,
        dpi: 171,
      });
      observe('E9-直接问引擎', {
        fractionalDpi: fractional.err ?? {
          ok: true,
          size: [fractional.ok.width, fractional.ok.height],
        },
        wholeDpi: whole.err ?? { ok: true, size: [whole.ok.width, whole.ok.height] },
      });
      await shot(page, 'e9-big-box');
      await closeDialogs(page);
    });
  } finally {
    await stop(run, 'E');
  }
}

// ---------- 会话 F：出错 ----------

/** 把印章库里“印章”那一类的目录换成同名的文件（存不进去），或者换回来。 */
function sabotageLibrary(run, on) {
  const root = join(dataDir(run), 'roaming', 'components', 'stamp-images');
  const dir = join(root, 'seal');
  const backup = join(root, 'seal.bak');
  if (on) {
    renameSync(dir, backup);
    writeFileSync(dir, '这是一个文件，不是目录：印章库写不进去。');
  } else {
    rmSync(dir, { force: true });
    renameSync(backup, dir);
  }
}

async function sessionF() {
  const scans = await getScans();
  const pdf = writePdf(join(work, 'scan.pdf'), [{ ...A4, image: 'scanRed' }], scans);
  const run = await start([pdf]);
  const { page } = run;
  const bad = join(work, 'files');
  mkdirSync(bad, { recursive: true });
  try {
    await step('F0 造出错的样本文件', page, async () => {
      writeFileSync(
        join(bad, 'not-image.png'),
        '这不是图片，只是把文本文件改了扩展名。\n'.repeat(20),
      );
      writeFileSync(join(bad, 'broken.png'), brokenPng(800, 600));
      writeFileSync(join(bad, 'huge-24MiB-plus-1.png'), Buffer.alloc(24 * 1024 * 1024 + 1));
      writeFileSync(join(bad, 'too-many-pixels.png'), pngGray(8000, 4200));
      await makeFiles(page, ['seal-red.png']);
      observe('F0-样本大小（字节）', {
        notImage: statSync(join(bad, 'not-image.png')).size,
        broken: statSync(join(bad, 'broken.png')).size,
        huge: statSync(join(bad, 'huge-24MiB-plus-1.png')).size,
        pixels: statSync(join(bad, 'too-many-pixels.png')).size,
      });
    });

    await step('F1 四种坏文件：各有看得懂的说法，对话框还能用', page, async () => {
      await openExtract(page, {});
      await chooseFileSource(page);
      const cases = [
        ['改了扩展名的文本', 'not-image.png', TEXT.notImage],
        ['头是好的、数据是坏的 PNG', 'broken.png', TEXT.decodeFailed],
        ['超过 24 MiB 的文件', 'huge-24MiB-plus-1.png', TEXT.tooLarge],
        ['超过 3200 万像素的图（8000×4200）', 'too-many-pixels.png', TEXT.tooManyPixels],
      ];
      const shown = {};
      for (const [what, name, want] of cases) {
        await page.locator(`${DIALOG} input[type="file"]`).setInputFiles(join(bad, name));
        const s = await waitFor(
          `“${what}”的提示`,
          async () => {
            const d = await readDialog(page);
            return d.errors.length > 0 ? d : false;
          },
          15_000,
        );
        const alert = s.errors.find((e) => !e.save);
        shown[name] = {
          text: alert?.text,
          role: alert?.role,
          stage: Boolean(s.stage),
          submit: s.submit?.disabled,
          file: s.fileName,
        };
        expectThat('F1', alert?.text === want, `${what}：提示“${want}”`, alert);
        expectThat('F1', alert?.role === 'alert', '提示是 role=alert', alert);
        expectThat('F1', s.submit?.disabled === true, '不能存入（没有预览）', s.submit);
        expectThat('F1', s.stage === null, '没有来源图', s.stage);
        await shot(page, `f1-${name.replace(/\.png$/, '')}`);
      }
      observe('F1-各种提示', shown);
      // 提示都不是技术话：不含英文异常名、文件路径、“undefined”
      for (const [name, v] of Object.entries(shown)) {
        expectThat(
          'F1',
          typeof v.text === 'string' && !/undefined|Error|Exception|\\|\//i.test(v.text),
          `提示不含技术话（${name}）`,
          v.text,
        );
      }
      // 之后选好文件，一切照常
      await pickFile(page, join(work, 'files', 'seal-red.png'));
      const after = await readDialog(page);
      expectThat(
        'F1',
        after.errors.length === 0 && after.stage !== null && after.fileName === 'seal-red.png',
        '出过错之后再选一张好图：提示没了，来源图出来了',
        { errors: after.errors, file: after.fileName },
      );
      await dragOnStage(page, { x: 0.3, y: 0.2 }, { x: 0.8, y: 0.8 });
      await settle(page);
      const done = await readDialog(page);
      expectThat(
        'F1',
        done.result !== null && done.submit?.disabled === false,
        '接着框章、出预览、能存',
        { caption: done.caption, submit: done.submit },
      );
      await closeDialogs(page);
    });

    await step('F2 存的时候失败：底部写原因、对话框留着，恢复后再存成功', page, async () => {
      // 先存一张，让“印章”目录建出来
      await openExtract(page, {});
      await chooseFileSource(page);
      await pickFile(page, join(work, 'files', 'seal-red.png'));
      await dragOnStage(page, { x: 0.3, y: 0.2 }, { x: 0.8, y: 0.8 });
      await settle(page);
      await saveAndRead(page);
      // 再开一次，框好之后把印章库目录换成文件（框换一点，免得和上一张一模一样被库当成重复）
      await openExtract(page, {});
      await chooseFileSource(page);
      await pickFile(page, join(work, 'files', 'seal-red.png'));
      await dragOnStage(page, { x: 0.25, y: 0.15 }, { x: 0.85, y: 0.85 });
      await settle(page);
      await page.locator(`${DIALOG} input.mg-extract-name`).fill('存不进去的章');
      sabotageLibrary(run, true);
      let sabotaged = true;
      try {
        await page.locator(`${DIALOG} button[type="submit"]`).click();
        const s = await waitFor(
          '存失败的提示',
          async () => {
            const d = await readDialog(page);
            return d?.saveError ? d : false;
          },
          15_000,
        );
        observe('F2-失败时', {
          saveError: s.saveError,
          submit: s.submit,
          cancel: s.cancel,
          name: s.name,
          nameDisabled: s.nameDisabled,
          open: s.open,
        });
        expectThat(
          'F2',
          s.saveError.startsWith(TEXT.saveFailed) &&
            s.saveError.length > TEXT.saveFailed.length + 2,
          `底部写“${TEXT.saveFailed}原因”`,
          s.saveError,
        );
        expectThat(
          'F2',
          !/undefined|Error|Exception|os error|\\\\/i.test(s.saveError),
          '原因是看得懂的话（没有英文异常、路径）',
          s.saveError,
        );
        const errNode = s.errors.find((e) => e.save);
        expectThat('F2', errNode?.role === 'alert', '失败提示是 role=alert', errNode);
        expectThat(
          'F2',
          s.open === true &&
            s.submit?.disabled === false &&
            s.cancel?.disabled === false &&
            s.nameDisabled === false &&
            s.submit.text === TEXT.save,
          '对话框还在、预览还在，“存入印章库”回到能点的状态，名称和取消也能用',
          s,
        );
        expectThat('F2', s.result !== null, '预览还在', s.caption);
        await shot(page, 'f2-save-failed');
        // 恢复之后再存
        sabotageLibrary(run, false);
        sabotaged = false;
        await page.locator(`${DIALOG} button[type="submit"]`).click();
        await page.locator(DIALOG).waitFor({ state: 'detached', timeout: 20_000 });
        const names = await page.locator(`${LIBRARY} .mg-stamp-library-name`).allTextContents();
        observe('F2-恢复后库里', names);
        expectThat(
          'F2',
          names.includes('存不进去的章.png'),
          '恢复之后再点存入：存成功，库里有“存不进去的章.png”',
          names,
        );
      } finally {
        if (sabotaged) sabotageLibrary(run, false);
      }
    });

    await step('F3 引擎直接回答的错误说法', page, async () => {
      const doc = await engineDoc(page);
      const base = { docId: doc.docId, pageId: doc.pageIds[0] };
      const ask = async (what, params) => {
        const r = await engineTry(page, 'render.region', { ...base, ...params });
        return {
          what,
          err: r.err ?? null,
          ok: r.ok ? { w: r.ok.width, h: r.ok.height, rect: r.ok.rect } : null,
        };
      };
      const outside = await ask('矩形整块在页外', { rect: [700, 100, 800, 200], dpi: 200 });
      const tiny = await ask('矩形不到 1 pt', { rect: [100, 100, 100.5, 200], dpi: 200 });
      const lowDpi = await ask('dpi 太低', { rect: [100, 100, 200, 200], dpi: 20 });
      const highDpi = await ask('dpi 太高', { rect: [100, 100, 200, 200], dpi: 5000 });
      const fractional = await ask('dpi 带小数', { rect: [100, 100, 200, 200], dpi: 171.5 });
      const clipped = await ask('矩形伸出页外一部分（裁到页内）', {
        rect: [500, 700, 800, 1000],
        dpi: 100,
      });
      observe('F3-引擎的回答', { outside, tiny, lowDpi, highDpi, fractional, clipped });
      const message = (r) => r.err?.message ?? JSON.stringify(r.err);
      expectThat(
        'F3',
        outside.err && /页面外/.test(message(outside)),
        '整块在页面外：说“在页面外面”',
        message(outside),
      );
      expectThat(
        'F3',
        tiny.err && /1 pt/.test(message(tiny)),
        '宽不到 1 pt：说“不到 1 pt”',
        message(tiny),
      );
      expectThat(
        'F3',
        lowDpi.err && /36/.test(message(lowDpi)) && /1200/.test(message(lowDpi)),
        'dpi 太低：说“36 到 1200”',
        message(lowDpi),
      );
      expectThat(
        'F3',
        highDpi.err && /1200/.test(message(highDpi)),
        'dpi 太高：说“36 到 1200”',
        message(highDpi),
      );
      expectThat(
        'F3',
        clipped.ok !== null && clipped.ok.rect[2] <= 595.5 && clipped.ok.rect[3] <= 842.5,
        '伸出页外一部分：裁到页内，照样画',
        clipped,
      );
      // 带小数的 dpi 引擎不收（协议里 dpi 是 u32）；界面发小数就会被拒（见 E9），这里只记引擎怎么答的
    });
  } finally {
    await stop(run, 'F');
  }
}

async function sessionF2() {
  // 页面 14400×14400 pt：框一大块，按最低的 72 dpi 也画不下
  const pdf = writePdf(
    join(work, 'giant.pdf'),
    [{ width: 14400, height: 14400, content: '1 0 0 rg 6000 6000 2400 2400 re f\n' }],
    {},
  );
  const run = await start([pdf]);
  const { page } = run;
  try {
    await step('F4 页面很大：框大了画不下', page, async () => {
      await openExtract(page, { ready: 'page' });
      await clearCalls(page);
      await dragOnStage(page, { x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 });
      await settle(page);
      const s = await readDialog(page);
      const call = (await callsOf(page, 'render.region')).at(-1);
      observe('F4-大框', {
        params: call?.params,
        ok: call?.ok,
        error: call?.error,
        errors: s.errors,
        submit: s.submit,
      });
      const alert = s.errors.find((e) => e.inPreview);
      expectThat('F4', alert?.text?.includes('太大'), '画不下时预览处有“太大”的提示', alert);
      expectThat(
        'F4',
        !/调低分辨率/.test(alert?.text ?? ''),
        '提示不该让用户“调低分辨率”（对话框里没有这个选项，该说把框画小一点）',
        alert?.text,
      );
      expectThat('F4', s.submit?.disabled === true, '不能存入', s.submit);
      await shot(page, 'f4-too-big');
      // 框小一点就行：把左上、右下两个手柄往里拖，框成页面正中 0.4–0.6（红方块在 0.417–0.583）
      const rect = await stageBox(page);
      const nw = await handleCenter(page, 'nw');
      await dragScreen(page, nw, { x: rect.x + rect.width * 0.4, y: rect.y + rect.height * 0.4 });
      const se = await handleCenter(page, 'se');
      await dragScreen(page, se, { x: rect.x + rect.width * 0.6, y: rect.y + rect.height * 0.6 });
      await settle(page, 60_000);
      const small = await readDialog(page);
      observe('F4-小一点的框', {
        box: round3Box(small.box),
        caption: small.caption,
        errors: small.errors,
        note: small.inkNote,
      });
      expectThat(
        'F4',
        small.result !== null && small.errors.length === 0,
        '框画小一点（占页面 24%）：取得到，认出红色',
        { caption: small.caption, errors: small.errors },
      );
      await closeDialogs(page);
    });
  } finally {
    await stop(run, 'F2');
  }
}

// ---------- 会话 G：没有打开文档 ----------

async function sessionG() {
  const run = await start([]);
  const { page } = run;
  let files = null;
  try {
    await step('G0 造样本文件', page, async () => {
      files = await makeFiles(page, ['seal-red.png']);
    });
    if (files === null) return;

    await step('G1 没打开文档：印章库和提取对话框的样子', page, async () => {
      await openLibrary(page);
      const library = await page.evaluate(() => {
        const root = document.querySelector('dialog.mg-stamp-library');
        const info = (node) => (node ? { disabled: node.disabled, title: node.title } : null);
        return {
          extract: info(root.querySelector('button.mg-stamp-library-extract')),
          place: info(root.querySelector('button.mg-stamp-library-place')),
          text: root.innerText,
        };
      });
      observe('G1-印章库', library);
      expectThat(
        'G1',
        library.extract?.disabled === false,
        '没打开文档时“提取印章…”能点（图片文件不需要文档）',
        library.extract,
      );
      expectThat(
        'G1',
        library.place?.disabled === true && library.place.title === TEXT.selectPdf,
        `“置入”点不了，鼠标停上去提示“${TEXT.selectPdf}”`,
        library.place,
      );
      expectThat(
        'G1',
        library.text.includes(TEXT.libraryEmpty),
        `空库的提示里有“${TEXT.libraryEmpty}”`,
        library.text,
      );
      const s = await openExtract(page, {});
      const checked = s.source.filter((r) => r.checked).map((r) => r.label);
      observe('G1-提取对话框', {
        source: s.source,
        choose: s.choose,
        pager: s.pager,
        placeholders: s.placeholders,
        submit: s.submit,
      });
      expectThat(
        'G1',
        s.source.length === 1 && checked[0] === TEXT.sourceFile,
        '来源只有“图片文件”一项，已选中；没有“当前文档的页面”',
        s.source,
      );
      expectThat('G1', s.pager === null, '没有页码栏', s.pager);
      const noFile = s.placeholders.some((p) => p.text === TEXT.noFile);
      expectThat(
        'G1',
        s.choose?.disabled === false && noFile,
        `能选文件，来源图的位置写着“${TEXT.noFile}”`,
        { choose: s.choose, placeholders: s.placeholders },
      );
      expectThat(
        'G1',
        s.submit?.disabled === true && s.submit.title === TEXT.needBox,
        '“存入印章库”点不了，提示先框出印章',
        s.submit,
      );
      expectThat('G1', s.notice === TEXT.notice, '底下有授权提示', s.notice);
      await shot(page, 'g-no-document');
      await closeDialogs(page);
    });

    await step('G2 没有文档也能提取、存入，置入仍点不了', page, async () => {
      const { scene, path } = files['seal-red.png'];
      await openExtract(page, {});
      await pickFile(page, path);
      const framed = await frameFile(page, { label: 'G2', scene });
      const saved = await saveAndRead(page);
      const m = await analyzeStamp(page, {
        bytes: saved.bytes,
        key: scene.key,
        map: framed.region.map,
        rw: framed.region.rw,
        rh: framed.region.rh,
        ink: RED_INK,
      });
      observe('G2-和真值比', expectQuality('G2', m, { colorMax: 45 }));
      const after = await page.evaluate(() => {
        const root = document.querySelector('dialog.mg-stamp-library');
        const place = root?.querySelector('button.mg-stamp-library-place');
        const names = [...(root?.querySelectorAll('.mg-stamp-library-name') ?? [])];
        return {
          open: Boolean(root),
          names: names.map((n) => n.textContent.trim()),
          place: place ? { disabled: place.disabled, title: place.title } : null,
          documents: Object.keys(window.__magpdf.store.getState().documents).length,
        };
      });
      observe('G2-存入之后', after);
      expectThat(
        'G2',
        after.open && after.names.includes('seal-red.png'),
        '提取对话框关了，印章库里多了“seal-red.png”',
        after,
      );
      expectThat(
        'G2',
        after.place?.disabled === true && after.place.title === TEXT.selectPdf,
        '选中它之后“置入”还是点不了（没有文档）',
        after.place,
      );
      expectThat('G2', after.documents === 0, '整个过程没有文档被打开', after.documents);
      await shot(page, 'g-saved');
      await closeDialogs(page);
    });
  } finally {
    await stop(run, 'G');
  }
}

// ---------- 会话 H：键盘和焦点 ----------

/** 页面来源、有框、有预览时，Tab 一圈该停的地方（按屏幕上从上到下、从左到右的顺序）。 */
const TAB_STOPS = [
  ['来源（单选）', (a) => a.type === 'radio' && a.label === TEXT.sourcePage],
  ['页码', (a) => a.cls.includes('mg-extract-page')],
  ['下一页', (a) => a.label === '下一页'],
  ['来源图', (a) => a.label === '来源图像'],
  ['提取范围', (a) => a.label === '提取范围'],
  ['预览背景（单选）', (a) => a.type === 'radio' && a.label === '透明背景'],
  ['颜色（单选）', (a) => a.type === 'radio' && a.label === '自动'],
  ['强度', (a) => a.cls.includes('mg-extract-strength')],
  ['去杂点', (a) => a.type === 'checkbox'],
  ['颜色处理（单选）', (a) => a.type === 'radio' && a.label === '统一颜色'],
  ['名称', (a) => a.cls.includes('mg-extract-name')],
  ['取消', (a) => a.label === '取消'],
  ['存入印章库', (a) => a.label === TEXT.save],
];

const activeNow = (page) => page.evaluate(() => window.__ex.active());
const radioLabel = (group) => group.find((r) => r.checked)?.label ?? null;

async function sessionH() {
  const scans = await getScans();
  const spec = { ...A4, image: 'scanRed' };
  const pdf = writePdf(join(work, 'keys.pdf'), [spec, { ...A4, image: 'scanBlue' }], scans);
  const image = { width: SCAN.width, height: SCAN.height };
  const sealBox = scans.scanRed.sealBox;
  const run = await start([pdf]);
  const { page } = run;
  const framing = { pageNumber: 1, spec, image, sealBox };
  try {
    await ensureTruth(page, scanRed);

    await step('H1 Esc 只关提取对话框，印章库留着，焦点回到“提取印章…”', page, async () => {
      await openExtract(page, { ready: 'page' });
      await page.keyboard.press('Escape');
      await waitFor('提取对话框关了', async () => (await readDialog(page)) === null, 5_000);
      const library = await page.locator(LIBRARY).count();
      const focus = await activeNow(page);
      observe('H1-Esc 之后', { library, focus });
      expectThat('H1', library === 1, '一次 Esc 只关最上面的提取对话框，印章库还开着', library);
      expectThat(
        'H1',
        focus?.cls.includes('mg-stamp-library-extract'),
        '焦点回到印章库里的“提取印章…”按钮',
        focus,
      );
      await page.keyboard.press('Escape');
      await waitFor('印章库也关了', async () => (await page.locator(LIBRARY).count()) === 0, 5_000);
    });

    await step('H2 Tab 的顺序：从上到下、没有多余的停靠点', page, async () => {
      await extractFromPage(page, { label: 'H2', ...framing });
      await page.evaluate(() =>
        document
          .querySelector('dialog.mg-extract-dialog [role="radiogroup"] input[type="radio"]:checked')
          .focus(),
      );
      const first = await activeNow(page);
      const stops = [first];
      // 最后一个按钮之后 Tab 会离开网页内容（落到 body），之后再按 Tab 没有反应：走到离开为止
      let after = null;
      for (let i = 0; i < 20 && after === null; i++) {
        await page.keyboard.press('Tab');
        const now = await activeNow(page);
        if (now?.inDialog && JSON.stringify(now) !== JSON.stringify(first)) stops.push(now);
        else after = now;
      }
      observe('H2-Tab 经过的地方', {
        stops: stops.map((a) => `${a.tag}${a.type ? `:${a.type}` : ''} ${a.label || a.cls}`),
        after: after && `${after.tag} 在对话框里：${after.inDialog}`,
      });
      const at = TAB_STOPS.map(([, match]) => stops.findIndex(match));
      const missing = TAB_STOPS.filter((_, i) => at[i] < 0).map(([name]) => name);
      expectThat('H2', missing.length === 0, '该停的地方都停到了', missing);
      expectThat(
        'H2',
        at.every((v, i) => i === 0 || v > at[i - 1]),
        '停的先后和屏幕上从上到下、从左到右的顺序一致',
        at,
      );
      expectThat(
        'H2',
        stops.length === TAB_STOPS.length,
        '没有多余的停靠点（框上的八个手柄不用停）',
        stops.length,
      );
      // 反方向：从“存入印章库”按 Shift+Tab 到“取消”
      await page.locator(`${DIALOG} button[type="submit"]`).focus();
      await page.keyboard.press('Shift+Tab');
      const back = await activeNow(page);
      expectThat(
        'H2',
        back?.label === '取消' && back.inDialog,
        'Shift+Tab：从“存入印章库”退到“取消”',
        back,
      );
      await closeDialogs(page);
    });

    await step('H3 单选、滑块、勾选都能用键盘', page, async () => {
      await extractFromPage(page, { label: 'H3', ...framing });
      // 颜色：右箭头 自动 → 红 → 蓝，左箭头退回
      await page.locator(`${DIALOG} [role="radiogroup"][aria-label="颜色"] input:checked`).focus();
      await page.keyboard.press('ArrowRight');
      await settle(page);
      const red = await readDialog(page);
      await page.keyboard.press('ArrowRight');
      await settle(page);
      const blue = await readDialog(page);
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await settle(page);
      const auto = await readDialog(page);
      observe('H3-颜色', {
        red: [radioLabel(red.ink), red.inkNote, red.result !== null],
        blue: [radioLabel(blue.ink), blue.result !== null, blue.placeholders],
        auto: [radioLabel(auto.ink), auto.inkNote, auto.result !== null],
      });
      expectThat(
        'H3',
        radioLabel(red.ink) === '红' && red.inkNote === null && red.result !== null,
        '右箭头：自动 → 红，不再写“认出的是…”，预览还在',
        { ink: radioLabel(red.ink), note: red.inkNote },
      );
      expectThat(
        'H3',
        radioLabel(blue.ink) === '蓝' &&
          blue.result === null &&
          blue.placeholders.some((p) => p.text === TEXT.noInkBlue),
        '再按一下：蓝，框里没有蓝色，预览换成提示',
        { ink: radioLabel(blue.ink), placeholders: blue.placeholders },
      );
      expectThat(
        'H3',
        radioLabel(auto.ink) === '自动' && auto.inkNote === TEXT.recognizedRed,
        '左箭头两下回到自动，又认出红色',
        { ink: radioLabel(auto.ink), note: auto.inkNote },
      );
      // 滑块：Home、End、左右、PageUp/PageDown（一次 10）
      await slider(page).focus();
      const seen = {};
      for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp']) {
        await page.keyboard.press(key);
        seen[key] = (await readDialog(page)).strength;
      }
      const shown = await page.evaluate(() => ({
        output: document.querySelector('dialog.mg-extract-dialog output')?.textContent,
        valueText: document
          .querySelector('dialog.mg-extract-dialog input.mg-extract-strength')
          ?.getAttribute('aria-valuetext'),
      }));
      observe('H3-滑块', { seen, shown });
      expectThat(
        'H3',
        JSON.stringify(Object.values(seen)) ===
          JSON.stringify(['0', '100', '99', '100', '90', '100']),
        '滑块：Home 0、End 100、左 99、右 100、PageDown 90、PageUp 100',
        seen,
      );
      expectThat(
        'H3',
        shown.output === '100' && shown.valueText === '100',
        '滑块旁边的数字和 aria-valuetext 跟着变',
        shown,
      );
      await settle(page);
      // 去杂点：空格勾选、取消
      await page.locator(`${DIALOG} input[type="checkbox"]`).focus();
      await page.keyboard.press('Space');
      const off = (await readDialog(page)).despeckle;
      await page.keyboard.press('Space');
      const on = (await readDialog(page)).despeckle;
      expectThat('H3', off === false && on === true, '空格键切换“去杂点”', { off, on });
      // 颜色处理、预览背景：右箭头换
      const mode = page.locator(
        `${DIALOG} [role="radiogroup"][aria-label="颜色处理"] input:checked`,
      );
      await mode.focus();
      await page.keyboard.press('ArrowRight');
      const original = radioLabel((await readDialog(page)).colorMode);
      await page.keyboard.press('ArrowLeft');
      const solid = radioLabel((await readDialog(page)).colorMode);
      expectThat(
        'H3',
        original === '保留原色' && solid === '统一颜色',
        '颜色处理：右箭头保留原色，左箭头统一颜色',
        { original, solid },
      );
      const ground = page.locator(
        `${DIALOG} [role="radiogroup"][aria-label="预览背景"] input:checked`,
      );
      await ground.focus();
      await page.keyboard.press('ArrowRight');
      const white = (await readDialog(page)).background;
      await page.keyboard.press('ArrowLeft');
      const checker = (await readDialog(page)).background;
      expectThat(
        'H3',
        white === 'white' && checker === 'checker',
        '预览背景：右箭头盖在白纸上，左箭头回到棋盘格',
        { white, checker },
      );
      await closeDialogs(page);
    });

    await step('H4 页码框：回车是确认页码，不是存入；乱填失焦后回到当前页', page, async () => {
      await openExtract(page, { ready: 'page' });
      const input = page.locator(`${DIALOG} input.mg-extract-page`);
      await clearCalls(page);
      await input.fill('2');
      await input.press('Enter');
      await waitFor(
        '换到第 2 页',
        async () => {
          const d = await readDialog(page);
          return d?.pager?.page === '2' && d.stageBusy === 'false';
        },
        10_000,
      );
      await sleep(300);
      const s = await readDialog(page);
      const imports = await callsOf(page, 'stamp_library_import');
      expectThat(
        'H4',
        s !== null && s.open && imports.length === 0,
        '回车只确认页码：对话框还开着，没有向印章库存东西',
        { open: s?.open, imports: imports.length },
      );
      const drafts = {};
      for (const draft of ['99', '0', '']) {
        await input.fill(draft);
        await page.keyboard.press('Tab');
        drafts[draft] = (await readDialog(page)).pager.page;
      }
      observe('H4-乱填之后失焦', drafts);
      expectThat(
        'H4',
        Object.values(drafts).every((v) => v === '2'),
        '填 99、0 或清空，失焦后都回到当前页码 2',
        drafts,
      );
      await closeDialogs(page);
    });

    await step('H5 “正在保存…”：Esc、取消、拖框、改设置都不起作用', page, async () => {
      await extractFromPage(page, { label: 'H5', ...framing });
      const before = await readDialog(page);
      await delayNext(page, 'stamp_library_import', { hold: true });
      await page.locator(`${DIALOG} button[type="submit"]`).click();
      const busy = await waitFor(
        '进入“正在保存…”',
        async () => {
          const d = await readDialog(page);
          return d?.submit?.text === TEXT.saving ? d : false;
        },
        5_000,
      );
      const disabled = {
        submit: busy.submit.disabled,
        cancel: busy.cancel.disabled,
        name: busy.nameDisabled,
        strength: busy.strengthDisabled,
        despeckle: busy.despeckleDisabled,
        ink: busy.ink.every((r) => r.disabled),
        colorMode: busy.colorMode.every((r) => r.disabled),
        source: busy.source.every((r) => r.disabled),
      };
      observe('H5-保存中各控件是否点不了', disabled);
      expectThat(
        'H5',
        Object.values(disabled).every(Boolean),
        '保存中：存入、取消、名称、强度、去杂点、颜色、颜色处理、来源都点不了',
        disabled,
      );
      // Esc：两层对话框都不关
      await page.keyboard.press('Escape');
      await sleep(300);
      const afterEsc = await readDialog(page);
      const libraries = await page.locator(LIBRARY).count();
      expectThat(
        'H5',
        afterEsc?.open === true && libraries === 1,
        '保存中按 Esc：提取对话框和印章库对话框都还开着',
        { extract: afterEsc?.open, libraries },
      );
      // 取消按钮是禁用的：按它的位置点一下，还是不关
      const cancel = await page
        .locator(`${DIALOG} footer.mg-extract-actions button:not([type="submit"])`)
        .boundingBox();
      await page.mouse.click(cancel.x + cancel.width / 2, cancel.y + cancel.height / 2);
      await sleep(300);
      expectThat(
        'H5',
        (await readDialog(page))?.open === true,
        '保存中点“取消”的位置：对话框不关',
        null,
      );
      // 拖框：不动
      await dragOnStage(page, { x: 0.05, y: 0.05 }, { x: 0.2, y: 0.2 });
      const now = await readDialog(page);
      expectThat('H5', sameBox(now.box, before.box, 0.0005), '保存中在来源图上拖：框不动', {
        before: round3Box(before.box),
        now: round3Box(now.box),
      });
      // 浏览器要是还是把对话框关了（比如 close()）：马上重新打开
      await page.evaluate(() => document.querySelector('dialog.mg-extract-dialog').close());
      await sleep(250);
      const reopened = await page.evaluate(
        () => document.querySelector('dialog.mg-extract-dialog')?.open === true,
      );
      expectThat('H5', reopened, '保存中对话框被 close() 关掉，会马上重新打开', reopened);
      // 放行：存成功，对话框关，焦点回到“提取印章…”
      await releaseHeld(page, 'stamp_library_import');
      await page.locator(DIALOG).waitFor({ state: 'detached', timeout: 15_000 });
      const focus = await activeNow(page);
      const entries = await libraryEntries(page);
      observe('H5-放行之后', { focus, entries: entries.map((e) => e.name) });
      expectThat('H5', entries.length === 1, '放行之后存成功，库里有 1 条', entries.length);
      expectThat(
        'H5',
        focus?.cls.includes('mg-stamp-library-extract'),
        '存完之后焦点回到“提取印章…”',
        focus,
      );
      await closeDialogs(page);
    });
  } finally {
    await stop(run, 'H');
  }
}

// ---------- 会话 I：窗口大小、Windows 缩放 ----------

/** 对话框里各个能点、能看的东西在不在窗口里、有没有被截断（量几何，不看图）。 */
const layoutFacts = (page) =>
  page.evaluate(() => {
    const dialog = document.querySelector('dialog.mg-extract-dialog');
    const width = window.innerWidth;
    const height = window.innerHeight;
    const box = (node) => {
      const b = node.getBoundingClientRect();
      return {
        x: Math.round(b.x),
        y: Math.round(b.y),
        w: Math.round(b.width),
        h: Math.round(b.height),
      };
    };
    const nameOf = (node) =>
      node.getAttribute('aria-label') ||
      (node.textContent ?? '').trim().slice(0, 12) ||
      node.className;
    const outside = [];
    const clipped = [];
    const wanted =
      'button, input:not([hidden]), .mg-extract-stage, .mg-extract-preview-area, .mg-extract-notice';
    for (const node of dialog.querySelectorAll(wanted)) {
      const b = node.getBoundingClientRect();
      if (b.width === 0 || b.height === 0) continue;
      if (b.left < -0.5 || b.top < -0.5 || b.right > width + 0.5 || b.bottom > height + 0.5) {
        outside.push({ name: nameOf(node), ...box(node) });
      }
      const hides = getComputedStyle(node).overflowX !== 'visible';
      if (hides && node.scrollWidth > node.clientWidth + 1) {
        clipped.push({ name: nameOf(node), scroll: node.scrollWidth, client: node.clientWidth });
      }
    }
    return {
      viewport: { width, height, dpr: window.devicePixelRatio },
      dialog: box(dialog),
      dialogScroll: {
        width: dialog.scrollWidth,
        clientWidth: dialog.clientWidth,
        height: dialog.scrollHeight,
        clientHeight: dialog.clientHeight,
      },
      stage: box(dialog.querySelector('.mg-extract-stage')),
      preview: box(dialog.querySelector('.mg-extract-preview-area')),
      footer: box(dialog.querySelector('footer.mg-extract-actions')),
      outside,
      clipped,
    };
  });

/** 对话框整个在窗口里：按钮、输入框、来源图、预览都没被切掉，没有横向滚动，文字没有被截断。 */
function expectFits(label, facts) {
  expectThat(
    label,
    facts.outside.length === 0,
    '按钮、输入框、来源图、预览、提示都在窗口里（没有被切掉）',
    facts.outside,
  );
  expectThat(label, facts.clipped.length === 0, '没有文字被截断', facts.clipped);
  expectThat(
    label,
    facts.dialogScroll.width <= facts.dialogScroll.clientWidth + 1,
    '对话框没有横向滚动条',
    facts.dialogScroll,
  );
}

async function sessionI() {
  const scans = await getScans();
  const spec = { ...A4, image: 'scanRed' };
  const pdf = writePdf(join(work, 'sizes.pdf'), [spec], scans);
  const image = { width: SCAN.width, height: SCAN.height };
  const sealBox = scans.scanRed.sealBox;
  const run = await start([pdf]);
  const { page } = run;
  const framing = { pageNumber: 1, spec, image, sealBox };
  try {
    await ensureTruth(page, scanRed);

    await step('I1 默认窗口：对话框的位置和大小', page, async () => {
      await extractFromPage(page, { label: 'I1', ...framing });
      const facts = await layoutFacts(page);
      observe('I1-默认窗口', facts);
      expectFits('I1', facts);
      await shot(page, 'i1-default-window');
      await closeDialogs(page);
    });

    await step('I2 Windows 缩放 150%（CDP 模拟）：框和取到的内容对得上', page, async () => {
      const cdp = await page.context().newCDPSession(page);
      try {
        const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: size.width,
          height: size.height,
          deviceScaleFactor: 1.5,
          mobile: false,
        });
        await waitFor(
          '缩放生效',
          async () => (await page.evaluate(() => window.devicePixelRatio)) === 1.5,
          5_000,
        );
        const r = await extractFromPage(page, { label: 'I2', ...framing });
        const facts = await layoutFacts(page);
        observe('I2-缩放 150%', facts);
        expectFits('I2', facts);
        await shot(page, 'i2-dpr-1-5');
        const done = await saveAndCompare(page, { label: 'I2', g: r.g, image });
        observe('I2-和真值比', done.quality);
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
        await cdp.detach().catch(() => undefined);
      }
    });

    await step('I3 最小窗口 960×600：对话框装得下', page, async () => {
      resizeWindow(run.app.pid, { width: 960, height: 600 });
      const size = await waitFor(
        '窗口缩小了',
        async () => {
          const v = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
          return v.width <= 960 && v.height <= 600 ? v : false;
        },
        10_000,
      );
      observe('I3-窗口里面的大小', size);
      await extractFromPage(page, { label: 'I3', ...framing });
      const facts = await layoutFacts(page);
      observe('I3-最小窗口', facts);
      expectFits('I3', facts);
      await shot(page, 'i3-min-window');
      await closeDialogs(page);
    });
  } finally {
    await stop(run, 'I');
  }
}

// ---------- 会话 K：更接近真实的照片 ----------

const PHOTO_SEAL = { cx: 700, cy: 470, r: 170, ink: RED_INK, density: 0.92 };
/** 满纸黑字、当中一枚红章的照片；各个条件在它上面改一两样。 */
const PHOTO_BASE = {
  width: 1200,
  height: 900,
  paper: [236, 229, 208],
  shade: { kind: 'ltr', min: 0.96 },
  noise: 1.5,
  lines: photoLines({ x: 60, y0: 90, y1: 880, step: 62, size: 34 }),
  seals: [PHOTO_SEAL],
  jpeg: 0.9,
};

/**
 * 逐样加重的条件：`mild` 为真的是“轻度”，该提得很好（断言）；重的只记数字、看从哪里开始变差。
 * 阴影用 `diag`：从左上到右下逐渐变暗到 `min`。
 */
const PHOTO_CASES = [
  { group: '基准', label: '基准（几乎干净的照片）', over: {}, mild: true },
  ...[4, 8, 14, 22, 35, 50].map((v) => ({
    group: '噪点',
    label: `噪点 ${v}`,
    over: { noise: v },
    mild: v <= 4,
  })),
  ...[1, 2, 3.5, 5, 8, 12].map((v) => ({
    group: '模糊',
    label: `模糊 ${v} px`,
    over: { blur: v },
    mild: v <= 1,
  })),
  ...[0.85, 0.7, 0.55, 0.4, 0.25].map((v) => ({
    group: '阴影',
    label: `阴影 右下最暗 ${v}`,
    over: { shade: { kind: 'diag', min: v } },
    mild: v >= 0.85,
  })),
  ...[0.6, 0.35, 0.15, 0.05, 0.02].map((v) => ({
    group: 'JPEG 压缩',
    label: `JPEG 质量 ${v}`,
    over: { jpeg: v },
    mild: v >= 0.6,
  })),
  ...[2, 5, 10, 20].map((v) => ({
    group: '倾斜',
    label: `倾斜 ${v}°`,
    over: { warp: { degrees: v, gx: 0.0002 } },
    mild: v <= 2,
  })),
  ...[0.6, 0.4, 0.3, 0.25, 0.2, 0.15].map((v) => ({
    group: '淡章',
    label: `印泥浓度 ${v}`,
    over: { seals: [{ ...PHOTO_SEAL, density: v }] },
    mild: v >= 0.6,
  })),
  {
    group: '随手拍',
    label: '随手拍（一般）',
    over: {
      noise: 6,
      blur: 1.2,
      shade: { kind: 'diag', min: 0.8 },
      jpeg: 0.6,
      warp: { degrees: 3, gx: 0.0002 },
      seals: [{ ...PHOTO_SEAL, density: 0.8 }],
    },
    mild: false,
  },
  {
    group: '随手拍',
    label: '随手拍（很差）',
    over: {
      noise: 14,
      blur: 3,
      shade: { kind: 'diag', min: 0.55 },
      jpeg: 0.25,
      warp: { degrees: 6, gx: 0.0003 },
      seals: [{ ...PHOTO_SEAL, density: 0.55 }],
    },
    mild: false,
  },
];

/** 一行数字的好坏：好（可以直接用）、一般（有缺口或有杂色）、差、没提出来。 */
function photoVerdict(row) {
  if (row.failed) return '没提出来';
  const clean = row.leftover <= 0.03 && row.textTrace <= 0.03 && row.otherTrace <= 0.03;
  if (row.kept >= 0.9 && clean) return '好';
  if (row.kept >= 0.7 && row.leftover <= 0.1) return '一般';
  return '差';
}

/**
 * 画一张条件场景、存成文件，走一遍“选文件 → 框章 → 预览 → 存入”，和真值比。
 * `strength` 是 0 或 100 时先把滑块拉到那里；`ink` 是“红”“蓝”“黑”时先选这个颜色。
 * 返回 `{ row, png }`（没提出来时 `png` 是 null）。
 */
async function photoCase(page, index, label, over, { strength = null, ink = null } = {}) {
  const key = `photo${index}`;
  const scene = await page.evaluate((o) => window.__ex.makeScene(o), {
    ...PHOTO_BASE,
    ...over,
    key,
    seed: 400 + index,
  });
  const path = join(work, 'files', `k-${index}.jpg`);
  writeFileSync(path, Buffer.from(scene.b64, 'base64'));
  delete scene.b64;
  const row = { label };
  try {
    await openExtract(page, {});
    await chooseFileSource(page);
    await pickFile(page, path);
    const frame = fileFrame(scene.sealBox, scene.width, scene.height, 0.2);
    await dragOnStage(page, frame.from, frame.to);
    if (strength !== null) {
      await slider(page).focus();
      await page.keyboard.press(strength === 100 ? 'End' : 'Home');
    }
    if (ink !== null) {
      const choices = page.locator(`${DIALOG} [role="radiogroup"][aria-label="颜色"] label`);
      await choices.filter({ hasText: ink }).click();
    }
    await settle(page, 60_000);
    const s = await readDialog(page);
    row.note = s.inkNote;
    if (s.result === null) {
      row.failed = s.errors[0]?.text ?? s.placeholders.find((p) => p.inPreview)?.text ?? '没有预览';
      return { row, png: null };
    }
    const region = fileRegion(scene, s.box);
    const saved = await saveAndRead(page);
    const m = await analyzeStamp(page, {
      bytes: saved.bytes,
      key,
      map: region.map,
      rw: region.rw,
      rh: region.rh,
      ink: RED_INK,
    });
    Object.assign(row, {
      kept: round3(m.kept),
      leftover: round3(m.leftover),
      textTrace: round3(m.textTrace),
      otherTrace: round3(m.otherTrace),
      iou: round3(m.iou),
      colorError: m.colorError,
      size: `${m.width}×${m.height}`,
    });
    return { row, png: saved.bytes.toString('base64') };
  } finally {
    await page.evaluate((k) => delete window.__ex.truth[k], key);
    if ((await readDialog(page)) !== null) await page.keyboard.press('Escape');
  }
}

async function sessionK() {
  const run = await start([]);
  const { page } = run;
  mkdirSync(join(work, 'files'), { recursive: true });
  const rows = [];
  const sheet = [];
  try {
    for (const [index, c] of PHOTO_CASES.entries()) {
      const label = `K${index + 1}`;
      await step(`${label} ${c.label}`, page, async () => {
        const { row, png } = await photoCase(page, index, c.label, c.over);
        row.group = c.group;
        row.verdict = photoVerdict(row);
        rows.push(row);
        if (png) {
          const part = ['基准', '噪点', '模糊', '阴影'].includes(c.group) ? 1 : 2;
          sheet.push({ part, label: `${c.label}：${row.verdict}`.slice(0, 26), png });
        }
        if (c.mild) {
          const ok =
            row.kept >= 0.85 &&
            row.leftover <= 0.08 &&
            row.textTrace <= 0.08 &&
            row.otherTrace <= 0.08;
          expectThat(
            label,
            ok,
            `${c.label}：轻度的照片问题也提得出（留住 ≥ 85%、多出 ≤ 8%、黑字痕迹 ≤ 8%）`,
            row,
          );
        }
      });
    }

    // 淡章没提好的，按手册说的办：先把强度往右拖；还不行，再指定颜色（认错了就指定）
    for (const row of rows.filter((r) => r.group === '淡章' && r.verdict !== '好')) {
      const index = PHOTO_CASES.findIndex((c) => c.label === row.label);
      const over = PHOTO_CASES[index].over;
      await step(`K 淡章按手册再试：${row.label}`, page, async () => {
        const full = await photoCase(page, 100 + index, row.label, over, { strength: 100 });
        full.row.verdict = photoVerdict(full.row);
        row.retry = full.row;
        if (full.png) {
          sheet.push({ part: 2, label: `${row.label} 强度100`.slice(0, 26), png: full.png });
        }
        if (full.row.verdict === '好') return;
        const red = await photoCase(page, 200 + index, row.label, over, {
          strength: 100,
          ink: '红',
        });
        red.row.verdict = photoVerdict(red.row);
        row.retryRed = red.row;
        if (red.png) {
          sheet.push({ part: 2, label: `${row.label} 强度100 选红`.slice(0, 26), png: red.png });
        }
      });
    }

    const groups = [...new Set(PHOTO_CASES.map((c) => c.group))];
    const byGroup = {};
    for (const g of groups) {
      const list = rows.filter((r) => r.group === g);
      const bad = list.find((r) => r.verdict !== '好');
      byGroup[g] = {
        各档: list.map((r) => `${r.label}：${r.verdict}`),
        开始变差: bad ? bad.label : '没有变差',
      };
    }
    observe('K-从哪里开始变差', byGroup);
    observe(
      'K-每一档的数字',
      rows.map((r) => ({
        档: r.label,
        评价: r.verdict,
        留住: r.kept,
        多出: r.leftover,
        黑字痕迹: r.textTrace,
        别色痕迹: r.otherTrace,
        交并比: r.iou,
        颜色差: r.colorError,
        没提出来: r.failed ?? null,
        强度拉满再试: r.retry
          ? `${r.retry.verdict}（留住 ${r.retry.kept}，多出 ${r.retry.leftover}）`
          : null,
        再指定红色: r.retryRed
          ? `${r.retryRed.verdict}（留住 ${r.retryRed.kept}，多出 ${r.retryRed.leftover}）`
          : null,
      })),
    );
    for (const part of [1, 2]) {
      const items = sheet.filter((item) => item.part === part);
      if (items.length === 0) continue;
      const cells = items.map(({ label, png }) => ({ label, png }));
      await saveSheet(page, `k-result-sheet-${part}`, cells, { cell: 190, columns: 6 });
    }
  } finally {
    await stop(run, 'K');
  }
}

// ---------- 跑起来 ----------

/** 盘空间不够了：后面的会话都不跑，最后照常打印已经有的结果。 */
let diskLow = false;

const runSession = async (name, body) => {
  if (only.length > 0 && !only.includes(name)) return;
  if (diskLow) return;
  const free = freeBytes();
  summary.observed[`会话 ${name} 开始时盘剩余（GB）`] = Number((free / 1024 ** 3).toFixed(2));
  if (free < MIN_FREE_BYTES) {
    diskLow = true;
    failures.push({
      step: `会话 ${name}`,
      error: `磁盘只剩 ${(free / 1024 ** 3).toFixed(2)} GB，低于 2 GB，停下没跑`,
    });
    console.log(`磁盘只剩 ${(free / 1024 ** 3).toFixed(2)} GB，低于 2 GB：停下，后面的会话不跑`);
    return;
  }
  const started = Date.now();
  try {
    await body();
  } catch (error) {
    failures.push({ step: `会话 ${name}`, error: describeError(error) });
    console.log(`会话失败 [${name}]：${describeError(error).split(' | ')[0]}`);
  }
  summary.steps[`会话 ${name}`] = Number(((Date.now() - started) / 1000).toFixed(1));
};

try {
  await runSession('S', () => sessionS());
  await runSession('A', () => sessionA());
  await runSession('B', () => sessionB());
  await runSession('C', () => sessionC());
  await runSession('D', () => sessionD());
  await runSession('E', () => sessionE());
  await runSession('F', async () => {
    await sessionF();
    await sessionF2();
  });
  await runSession('G', () => sessionG());
  await runSession('H', () => sessionH());
  await runSession('I', () => sessionI());
  await runSession('K', () => sessionK());
  console.log(JSON.stringify(summary));
  if (findings.length > 0 || failures.length > 0) {
    console.log(`发现的问题 ${findings.length} 条，步骤失败 ${failures.length} 个`);
    console.log(JSON.stringify({ findings, failures }, null, 1));
    process.exitCode = 1;
  } else {
    console.log(`提取印章：通过（${summary.checks} 项检查）`);
  }
} finally {
  // 出了意外没来得及停的程序，这里关掉（只关这个脚本自己起的）
  for (const run of liveRuns) {
    await run.browser?.close().catch(() => undefined);
    if (isRunning(run.app.pid)) run.app.kill();
  }
  // 生成的图片和 PDF 留在 target/xe-stamp-extract-work/ 里
}
process.exit(process.exitCode ?? 0);
