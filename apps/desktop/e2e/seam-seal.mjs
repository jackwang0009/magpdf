/**
 * 骑缝章（《组件参数定义》4.11、方案 11.6，《交互设计》6.10）：在真的桌面程序里，把组件面板的入口、「骑缝章」对话框、
 * 画布、图层和属性面板、删除时的确认框、历史记录，和引擎（`comp.placeSeamSeal`、`edit.delete` 的 `withSeamGroup`、
 * 存盘重开）连起来跑一遍。印章图片、多页 PDF 都由脚本自己造（印章左红右蓝、上有黑条、下有洋红条，每一条切下来的
 * 颜色和上下都认得出来，拼起来能和原图比）。
 *
 * 分几次起程序（每次一份新的数据目录）：
 *   A 入口：没有文档、单页、多页三种状态下按钮的样子和提示，搜索（名称、拼音），清空搜索恢复分组
 *   B 对话框的默认值和校验：默认值、页码写错、宽度越界、不勾居中出现“距页面顶部”、每条的三档宽度、图片太小、印章太高、
 *     页面面板里选了几页时的默认值、Esc 和「取消」
 *   C 右边、从文件选 PNG：成功提示、选中、每页的位置和宽度、渲染出来拼回完整的印章、画布上看第 1 页和最后一页的边
 *   D 左边、页码 2-4、距页面顶部 30 mm、JPEG
 *   E 从印章库选（库里没有、导入、只列印章不列签名）
 *   F 转过方向的页、可见区域不从原点开始的页、大小不一的页：条都贴着看到的边、各自居中、上下不颠倒
 *   G 图层和属性面板的“骑缝章 2/5”、调不透明度、移动、正片叠底
 *   H 撤销和重做（历史记录里是一步）
 *   I 删除：Delete 键、取消、只删这一条、全部删除、和别的对象混选、图层面板、右键菜单、编辑菜单、Esc、两枚叠在同一批页上
 *   J 保存重开：名字、组、渲染都在；重开后不翻页就“全部删除”；文件里的 /GID、/Part
 *   K 引擎不收的：图片读不出来、图片太小、印章太高、直接问引擎时的各种参数错误，和界面的说法比；
 *     100 页、宽 49.9 / 50 mm 时对话框和引擎的界线
 *   L 200 页一次盖：用时、“正在盖…”、盖的时候关不掉；201 页默认是页码范围 1-200；五百页的文档里盖 301–500 页，
 *     再“全部删除”要多久
 *   M 只能添加内容的页：能盖、本次会话里盖的能删，存盘重开后在这种页上的分片删不了时界面怎么说
 *   N 和别的功能一起：打印对话框预览、按网格拆分、批量生成
 *
 * 程序的行为和任务书、用户手册不一致时，那条断言照期望写：不过的记进“发现的问题”，脚本接着往下走，
 * 最后统一打印，并以非零退出码结束；脚本自己的步骤出了错（找不到元素、等不到状态）记进“步骤失败”，一样接着走。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/seam-seal.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_ONLY      只跑哪几次（字母，逗号隔开，如 A,C），调试脚本用；平常不设
 *
 * 结果打印成一行 JSON（各步实际看到的文字、数值、用时），截图存到 tests/out/e2e/seam-seal-*.png。生成的 PDF 和
 * 存盘重开用的文件放在 target/se-seam-seal-work/，跑完留着，方便看。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import {
  canvasIdle,
  cleanUp,
  connect,
  editSettled,
  engineDoc,
  engineRequest,
  engineTry,
  isRunning,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  viewPageAt,
  waitFor,
  watchStatusTones,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = join(repo, 'target/se-seam-seal-work');
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const only = (process.env.MAGPDF_E2E_ONLY ?? '').split(',').filter(Boolean);

const MM = 72 / 25.4;
/** 界面里的组件面板里骑缝章那一项、对话框、删除确认框 */
const ITEM = 'button.mg-comp-item[aria-haspopup="dialog"]';
const DIALOG = 'dialog.mg-seam-dialog[aria-label="骑缝章"]';
const CONFIRM = 'div.mg-dialog-backdrop[role="alertdialog"][aria-label="删除骑缝章"]';
/** 界面和引擎里的文字（任务书、界面子 agent 的报告里的原话） */
const TEXT = {
  enabledTitle: '骑缝章：把印章切成一条条，每页盖一条',
  noDocumentTitle: '打开 PDF 后可置入骑缝章',
  onePageTitle: '骑缝章至少要两页',
  noMatch: '没有对得上的组件',
  libraryEmpty: '印章库里还没有印章',
  needStamp: '请先选一枚印章',
  tooFew: '骑缝章至少要盖在两页上',
  rangeEmpty: '请填写要盖章的页码，如 1-5, 7',
  widthRange: '印章宽度要在 20–100 mm 之间',
  topNegative: '距页面顶部要是不小于 0 的数（mm）',
  tooNarrow: '页数太多，每一条不到 0.5 mm',
  deleteTitle: '删除骑缝章',
  deleteOne: '选中的是骑缝章的一条。要把这枚骑缝章在各页的分片全部删除吗？',
  deleteOthers: '选中的其他对象会一起删除。',
};

// ---------- 记录结果 ----------

const summary = { steps: {}, observed: {} };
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
      .screenshot({ path: join(shots, `seam-seal-failure-${name.split(' ')[0]}.png`) })
      .catch(() => undefined);
    // 把可能还开着的对话框、确认框、菜单关掉，免得拖累后面的步骤
    await page.keyboard.press('Escape').catch(() => undefined);
  }
  summary.steps[name] = Number(((Date.now() - started) / 1000).toFixed(1));
}

/** 截图：整个窗口，或者一块（窗口里的矩形，CSS 像素）。 */
async function shot(page, name, clip = null) {
  await page.screenshot({
    path: join(shots, `seam-seal-${name}.png`),
    ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height } } : {}),
  });
}

const near = (actual, expected, tolerance) =>
  typeof actual === 'number' && Math.abs(actual - expected) <= tolerance;
const round1 = (value) => (typeof value === 'number' ? Number(value.toFixed(1)) : value);
const round2 = (value) => (typeof value === 'number' ? Number(value.toFixed(2)) : value);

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
    const problems = [];
    page.on('pageerror', (error) =>
      problems.push(`页面里抛了异常（${currentStep}）：${error.message}`),
    );
    page.on('console', (message) => {
      if (message.type() === 'error') {
        problems.push(`控制台报错（${currentStep}）：${message.text().slice(0, 200)}`);
      }
    });
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    if (files.length > 0) {
      await tilesSettled(page, 1);
      await parkMouse(page);
    }
    await installTools(page);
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
 * 和骑缝章无关、普通图片上也有的老问题：单独记在 `known` 里，不算进“发现的问题”（最后会单独打印出来）。
 * 读颜色失败：选中着一个图片（路径也一样）时撤销它的置入，属性面板的“颜色”一节（ColorFields，key 里带文档版本）
 * 按新版本重新挂载，去向引擎读已经撤掉了的对象的颜色，引擎答 3002，界面往控制台写一行；界面上看不出什么。
 * 用普通图片（组件面板的“图片”）放下再撤销也一样（target/se-probe/probe2.mjs）。
 */
const KNOWN_UNRELATED = [/读颜色失败 \{code: 3002/];
const known = [];

/** `expectedProblems` 为真时（故意让引擎报错的会话）页面里的控制台报错只记下来，不算问题；异常照样算。 */
async function stop(run, name, { expectedProblems = false } = {}) {
  if (run.problems.length > 0) observe(`${name}-页面报错`, run.problems.slice(0, 5));
  const unrelated = run.problems.filter((text) =>
    KNOWN_UNRELATED.some((pattern) => pattern.test(text)),
  );
  known.push(...unrelated.map((text) => `${name}：${text}`));
  const rest = run.problems.filter((text) => !unrelated.includes(text));
  const bad = expectedProblems ? rest.filter((text) => text.startsWith('页面里抛了异常')) : rest;
  expectThat(
    `${name} 页面报错`,
    bad.length === 0,
    expectedProblems
      ? '整个会话里页面没有抛未处理的异常'
      : '整个会话里页面没有抛异常、控制台没有报错',
    rest.slice(0, 5),
  );
  await run.browser?.close().catch(() => undefined);
  if (isRunning(run.app.pid)) run.app.kill();
  liveRuns.delete(run);
  await sleep(500);
  await cleanUp(run.scratch);
}

// ---------- 造图片 ----------

function pngRgba(width, height, pixel) {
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
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      raw.set([r, g, b, a], y * stride + 1 + x * 4);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 色相（度，0–360）→ 饱和度、亮度都是满的 RGB。 */
function hueToRgb(hue) {
  const sector = hue / 60;
  const x = Math.round(255 * (1 - Math.abs((sector % 2) - 1)));
  const table = [
    [255, x, 0],
    [x, 255, 0],
    [0, 255, x],
    [0, x, 255],
    [x, 0, 255],
    [255, 0, x],
  ];
  return table[Math.min(5, Math.floor(sector))];
}

/**
 * 印章图片：从左到右色相 0°（红）到 240°（蓝）渐变，所以每一列的颜色就是它在图里的横坐标；
 * 上面 15%–25% 是一条黑横杠，下面 85%–92% 是一条洋红横杠（渐变里没有洋红），所以上下颠倒、左右镜像都一眼看得出。
 */
function sealPixel(width, height) {
  return (x, y) => {
    if (y >= Math.round(height * 0.15) && y < Math.round(height * 0.25)) return [0, 0, 0, 255];
    if (y >= Math.round(height * 0.85) && y < Math.round(height * 0.92)) return [255, 0, 255, 255];
    const [r, g, b] = hueToRgb((240 * x) / Math.max(1, width - 1));
    return [r, g, b, 255];
  };
}

const sealPng = (width, height) => pngRgba(width, height, sealPixel(width, height));
const solidPng = (width, height, [r, g, b]) => pngRgba(width, height, () => [r, g, b, 255]);

/** 文件头是好的（界面读得出尺寸）、图像数据是坏的：引擎解不开。 */
function brokenPng(width, height) {
  const good = sealPng(8, 8);
  // 签名 8 字节 + IHDR 块（长度 4、名字 4、数据 13、校验 4 共 25 字节）照原样，宽高换掉，后面接一段乱码
  const head = Buffer.from(good.subarray(0, 8 + 25));
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  head.writeUInt32BE(crc32(head.subarray(12, 29)), 29);
  return Buffer.concat([head, Buffer.from('这不是图像数据，只是凑数的字节')]);
}

const STAMP = { name: '骑缝章测试.png', mime: 'image/png', width: 300, height: 200 };
STAMP.buffer = sealPng(STAMP.width, STAMP.height);
/** 310 像素宽：分给 6 页时每条的列数不一样宽（51 或 52），用来验各条宽度的算法 */
const STAMP310 = { name: '骑缝章-310.png', mime: 'image/png', width: 310, height: 200 };
STAMP310.buffer = sealPng(STAMP310.width, STAMP310.height);
/** 400 像素宽：200 页每条正好 2 列，100 mm 宽时每条正好 0.5 mm */
const STAMP400 = { name: '骑缝章-400.png', mime: 'image/png', width: 400, height: 200 };
STAMP400.buffer = sealPng(STAMP400.width, STAMP400.height);
/** 3 像素宽：切不成 5 条 */
const TINY = { name: '太小.png', mime: 'image/png', width: 3, height: 2 };
TINY.buffer = sealPng(TINY.width, TINY.height);
/** 又高又窄：100 mm 宽时 1000 mm 高 */
const TALL = { name: '太高.png', mime: 'image/png', width: 40, height: 400 };
TALL.buffer = sealPng(TALL.width, TALL.height);
/** 文件头是好的，数据是坏的 */
const BROKEN = {
  name: '坏图.png',
  mime: 'image/png',
  width: 300,
  height: 200,
  buffer: brokenPng(300, 200),
};
/** 根本不是图片 */
const NOT_IMAGE = {
  name: '不是图片.png',
  mime: 'image/png',
  buffer: Buffer.from('这不是一张图片'),
};
/** 纯红：看正片叠底用 */
const RED = { name: '纯红.png', mime: 'image/png', width: 400, height: 200 };
RED.buffer = solidPng(RED.width, RED.height, [255, 0, 0]);
/** 另一张不同内容的图（JPEG 在页面里做），造好之后放在这里 */
const JPEG = { name: '骑缝章测试.jpg', mime: 'image/jpeg', width: 240, height: 120, buffer: null };

/** 在页面里用画布画出同样的图案，存成 JPEG（脚本里没有 JPEG 编码器）。 */
async function makeJpeg(page) {
  const base64 = await page.evaluate(
    async ({ width, height }) => {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d');
      for (let x = 0; x < width; x++) {
        context.fillStyle = `hsl(${(240 * x) / Math.max(1, width - 1)} 100% 50%)`;
        context.fillRect(x, 0, 1, height);
      }
      context.fillStyle = '#000';
      context.fillRect(
        0,
        Math.round(height * 0.15),
        width,
        Math.round(height * 0.25) - Math.round(height * 0.15),
      );
      context.fillStyle = '#f0f';
      context.fillRect(
        0,
        Math.round(height * 0.85),
        width,
        Math.round(height * 0.92) - Math.round(height * 0.85),
      );
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
      const url = await new Promise((done) => {
        const reader = new FileReader();
        reader.onload = () => done(reader.result);
        reader.readAsDataURL(blob);
      });
      return url.slice(url.indexOf(',') + 1);
    },
    { width: JPEG.width, height: JPEG.height },
  );
  JPEG.buffer = Buffer.from(base64, 'base64');
  return JPEG;
}

// ---------- 造 PDF ----------

/**
 * 一页：宽高（pt）、`/Rotate`、MediaBox 的原点、CropBox 向里缩多少、和第几页（从 0 数）共用内容流。两边留出 70 pt
 * 的空白，骑缝章盖在那里。
 */
function pageSpec(width, height, options = {}) {
  return { width, height, rotate: 0, origin: [0, 0], inset: null, ...options };
}

function visibleBox(spec) {
  const [ox, oy] = spec.origin;
  const box = [ox, oy, ox + spec.width, oy + spec.height];
  if (!spec.inset) return box;
  const { left, bottom, right, top } = spec.inset;
  return [box[0] + left, box[1] + bottom, box[2] - right, box[3] - top];
}

/** 页面内容：浅色的框、很大的页码、一行说明；除了骑缝章，页面上没有饱和的颜色。 */
function pageContent(spec, n, total) {
  const [l, b, r, t] = visibleBox(spec);
  const [x0, y0, x1, y1] = [l + 70, b + 60, r - 70, t - 60];
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const fill = '0.93 0.95 1 rg';
  const stroke = '0.55 0.6 0.7 RG';
  const ink = '0.25 0.3 0.4 rg';
  const caption = `${n}/${total} ${spec.width}x${spec.height} R${spec.rotate}`;
  return [
    fill,
    `${x0} ${y0} ${x1 - x0} ${y1 - y0} re f`,
    stroke,
    `2 w ${x0} ${y0} ${x1 - x0} ${y1 - y0} re S`,
    ink,
    `BT /F1 72 Tf ${cx - 36 * String(n).length} ${cy - 20} Td (${n}) Tj ET`,
    `BT /F1 12 Tf ${x0 + 10} ${y0 + 12} Td (${caption}) Tj ET`,
  ].join('\n');
}

/** 把 `specs` 写成 PDF 文件，交叉引用表按实际字节算；返回路径。 */
function writePdf(name, specs) {
  const objects = [];
  const kids = specs.map((_, i) => `${4 + 2 * i} 0 R`).join(' ');
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${specs.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  specs.forEach((spec, i) => {
    const [ox, oy] = spec.origin;
    const crop = spec.inset ? visibleBox(spec) : null;
    objects.push(
      `<< ${[
        '/Type /Page',
        '/Parent 2 0 R',
        `/MediaBox [${ox} ${oy} ${ox + spec.width} ${oy + spec.height}]`,
        crop ? `/CropBox [${crop.join(' ')}]` : '',
        spec.rotate ? `/Rotate ${spec.rotate}` : '',
        `/Contents ${5 + 2 * (spec.sameContentAs ?? i)} 0 R`,
        '/Resources << /Font << /F1 3 0 R >> >>',
      ]
        .filter(Boolean)
        .join(' ')} >>`,
    );
    const content = spec.content ?? pageContent(spec, i + 1, specs.length);
    objects.push(
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    );
  });
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => {
    const at = Buffer.byteLength(out, 'latin1');
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const path = join(work, name);
  writeFileSync(path, Buffer.from(out, 'latin1'));
  return path;
}

/** A5（420×595 pt）的 `count` 页。 */
const a5Pages = (count, options = {}) =>
  Array.from({ length: count }, () => pageSpec(420, 595, options));

const FILES = {
  five: writePdf('五页.pdf', a5Pages(5)),
  single: writePdf('单页.pdf', a5Pages(1)),
  p40: writePdf('四十页.pdf', a5Pages(40)),
  p100: writePdf('一百页.pdf', a5Pages(100)),
  p200: writePdf('二百页.pdf', a5Pages(200)),
  p201: writePdf('二百零一页.pdf', a5Pages(201)),
  p500: writePdf('五百页.pdf', a5Pages(500)),
  /**
   * 六页，各不相同：竖的 A5；/Rotate 90；横的 /Rotate 180；MediaBox 不从原点开始、CropBox 向里缩、/Rotate 270；
   * 300×300 的方页；Letter 大小。
   */
  mixed: writePdf('各种页.pdf', [
    pageSpec(420, 595),
    pageSpec(420, 595, { rotate: 90 }),
    pageSpec(595, 420, { rotate: 180 }),
    pageSpec(420, 600, {
      rotate: 270,
      origin: [100, 50],
      inset: { left: 20, bottom: 25, right: 20, top: 25 },
    }),
    pageSpec(300, 300),
    pageSpec(612, 792),
  ]),
  /** 四页：1、3 页共用一条内容流（改一页另一页跟着变，所以只能添加内容），2、4 页能改 */
  overlay: writePdf('只能添加内容.pdf', [
    pageSpec(420, 595),
    pageSpec(420, 595),
    pageSpec(420, 595, { sameContentAs: 0 }),
    pageSpec(420, 595),
  ]),
  /** 两页：第 1 页右边一条 120 pt 宽的中灰色块，第 2 页是白的 */
  blend: writePdf('正片叠底.pdf', [
    pageSpec(420, 595, {
      content: '0.5 0.5 0.5 rg\n300 0 120 595 re f',
    }),
    pageSpec(420, 595, { content: '1 1 1 rg\n0 0 1 1 re f' }),
  ]),
};
const baseName = (path) => path.split(/[\\/]/).pop();
const FILE_NAME = Object.fromEntries(
  Object.entries(FILES).map(([key, path]) => [key, baseName(path)]),
);

// ---------- 在页面里看图 ----------

/**
 * 在页面里装几个看图的函数（脚本里没有图像库，PNG 交给页面自己解码），之后用 `window.__seamTools` 调：
 *   compose      把各页上切下来的那一条（从引擎渲染的缩略图里按包围盒裁出来）和原图对应的那一段比：平均差多少（0–255），
 *                和左右镜像、上下颠倒、转 180°、左右邻居那一段比差多少；再把各条按印章里的先后拼起来，下面接原图，成一张图
 *   colorStats   一块区域里偏彩色的像素有几个、平均色相、黑色像素在区域里的纵向位置、不是白的像素有几个
 *   meanColor    一块区域的平均颜色
 */
async function installTools(page) {
  await page.evaluate(() => {
    if (window.__seamTools) return;
    const decode = async (base64, mime = 'image/png') => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0);
      return { bitmap, width: bitmap.width, height: bitmap.height, context };
    };
    const encode = async (canvas) => {
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      const url = await new Promise((done) => {
        const reader = new FileReader();
        reader.onload = () => done(reader.result);
        reader.readAsDataURL(blob);
      });
      return url.slice(url.indexOf(',') + 1);
    };
    const hueOf = (r, g, b) => {
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      if (d === 0) return 0;
      let h;
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };

    const compose = async ({ stamp, count, parts, cell = 160 }) => {
      const source = await decode(stamp.b64, stamp.mime);
      const W = source.width;
      const H = source.height;
      const columns = (j) => [Math.round((j * W) / count), Math.round(((j + 1) * W) / count)];
      const results = [];
      const cells = [];
      for (const part of parts) {
        const thumb = await decode(part.thumb);
        const sx = thumb.width / part.pageW;
        const sy = thumb.height / part.pageH;
        const x0 = Math.round(part.rect.x * sx);
        const y0 = Math.round(part.rect.y * sy);
        const w = Math.max(2, Math.round(part.rect.w * sx));
        const h = Math.max(2, Math.round(part.rect.h * sy));
        const crop = thumb.context.getImageData(x0, y0, w, h);
        const alpha = part.opacity ?? 0.95;
        const expected = (strip, flipX, flipY) => {
          const [c0, c1] = columns(strip);
          const canvas = new OffscreenCanvas(w, h);
          const context = canvas.getContext('2d', { willReadFrequently: true });
          context.fillStyle = '#fff';
          context.fillRect(0, 0, w, h);
          context.imageSmoothingQuality = 'high';
          context.save();
          context.translate(flipX ? w : 0, flipY ? h : 0);
          context.scale(flipX ? -1 : 1, flipY ? -1 : 1);
          context.drawImage(source.bitmap, c0, 0, c1 - c0, H, 0, 0, w, h);
          context.restore();
          return context.getImageData(0, 0, w, h);
        };
        // 正片叠底盖在白纸上：结果 = (1 − α)·255 + α·图
        const diff = (image) => {
          let sum = 0;
          let n = 0;
          for (let y = 1; y < h - 1; y++) {
            for (let x = 1; x < w - 1; x++) {
              const i = (y * w + x) * 4;
              for (let c = 0; c < 3; c++) {
                sum += Math.abs(crop.data[i + c] - ((1 - alpha) * 255 + alpha * image.data[i + c]));
                n++;
              }
            }
          }
          return sum / n;
        };
        const alt = {
          mirror: diff(expected(part.strip, true, false)),
          flip: diff(expected(part.strip, false, true)),
          rotate180: diff(expected(part.strip, true, true)),
        };
        if (part.strip > 0) alt.previous = diff(expected(part.strip - 1, false, false));
        if (part.strip < count - 1) alt.next = diff(expected(part.strip + 1, false, false));
        results.push({ strip: part.strip, diff: diff(expected(part.strip, false, false)), alt });
        const tmp = new OffscreenCanvas(w, h);
        tmp.getContext('2d').putImageData(crop, 0, 0);
        cells.push({ strip: part.strip, canvas: tmp, w, h });
      }
      cells.sort((a, b) => a.strip - b.strip);
      const widths = cells.map((c) => Math.max(1, Math.round((c.w * cell) / c.h)));
      const total = widths.reduce((a, b) => a + b, 0);
      const canvas = new OffscreenCanvas(Math.max(total, 1), cell * 2 + 6);
      const context = canvas.getContext('2d');
      context.fillStyle = '#888';
      context.fillRect(0, 0, canvas.width, canvas.height);
      let at = 0;
      cells.forEach((c, i) => {
        context.drawImage(c.canvas, 0, 0, c.w, c.h, at, 0, widths[i], cell);
        at += widths[i];
      });
      context.fillStyle = '#fff';
      context.fillRect(0, cell + 6, total, cell);
      context.drawImage(source.bitmap, 0, 0, W, H, 0, cell + 6, total, cell);
      return { parts: results, composite: await encode(canvas) };
    };

    const colorStats = async ({ b64, region }) => {
      const image = await decode(b64);
      const x0 = Math.max(0, Math.floor(region.x));
      const y0 = Math.max(0, Math.floor(region.y));
      const x1 = Math.min(image.width, Math.ceil(region.x + region.width));
      const y1 = Math.min(image.height, Math.ceil(region.y + region.height));
      const w = x1 - x0;
      const h = y1 - y0;
      if (w <= 0 || h <= 0) {
        return {
          width: 0,
          height: 0,
          colored: 0,
          hue: null,
          dark: 0,
          darkY: null,
          nonWhite: 0,
          box: null,
        };
      }
      const { data } = image.context.getImageData(x0, y0, w, h);
      let colored = 0;
      let sin = 0;
      let cos = 0;
      let dark = 0;
      let darkY = 0;
      let nonWhite = 0;
      let box = null;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const v = max / 255;
          const s = max === 0 ? 0 : (max - min) / max;
          if (min < 235) nonWhite++;
          if (s > 0.4 && v > 0.4) {
            colored++;
            const angle = (hueOf(r, g, b) * Math.PI) / 180;
            sin += Math.sin(angle);
            cos += Math.cos(angle);
            box = box
              ? {
                  minX: Math.min(box.minX, x0 + x),
                  maxX: Math.max(box.maxX, x0 + x + 1),
                  minY: Math.min(box.minY, y0 + y),
                  maxY: Math.max(box.maxY, y0 + y + 1),
                }
              : { minX: x0 + x, maxX: x0 + x + 1, minY: y0 + y, maxY: y0 + y + 1 };
          }
          if (v < 0.25) {
            dark++;
            darkY += (y + 0.5) / h;
          }
        }
      }
      return {
        width: w,
        height: h,
        colored,
        hue: colored ? ((Math.atan2(sin, cos) * 180) / Math.PI + 360) % 360 : null,
        dark,
        darkY: dark ? darkY / dark : null,
        nonWhite,
        box,
      };
    };

    const meanColor = async ({ b64, region }) => {
      const image = await decode(b64);
      const x0 = Math.max(0, Math.floor(region.x));
      const y0 = Math.max(0, Math.floor(region.y));
      const w = Math.min(image.width, Math.ceil(region.x + region.width)) - x0;
      const h = Math.min(image.height, Math.ceil(region.y + region.height)) - y0;
      if (w <= 0 || h <= 0) return null;
      const { data } = image.context.getImageData(x0, y0, w, h);
      const sum = [0, 0, 0];
      for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
      return sum.map((s) => s / (data.length / 4));
    };

    /** 两张同样大小的 PNG 逐像素比：平均差、最大差、差超过 8 的像素有几个。大小不一样时返回 sizeMismatch。 */
    const diff = async ({ a, b }) => {
      const x = await decode(a);
      const y = await decode(b);
      if (x.width !== y.width || x.height !== y.height) {
        return { sizeMismatch: [x.width, x.height, y.width, y.height] };
      }
      const A = x.context.getImageData(0, 0, x.width, x.height).data;
      const B = y.context.getImageData(0, 0, y.width, y.height).data;
      let sum = 0;
      let max = 0;
      let differing = 0;
      for (let i = 0; i < A.length; i += 4) {
        let d = 0;
        for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(A[i + c] - B[i + c]));
        sum += d;
        if (d > max) max = d;
        if (d > 8) differing++;
      }
      return { mean: sum / (A.length / 4), max, differing, width: x.width, height: x.height };
    };

    window.__seamTools = { decode, compose, colorStats, meanColor, diff };
  });
}

/** 一张 PNG（Buffer 或 Base64）里一块区域的颜色统计，见 `installTools`。 */
function colorStats(page, png, region) {
  const b64 = typeof png === 'string' ? png : png.toString('base64');
  return page.evaluate((arg) => window.__seamTools.colorStats(arg), { b64, region });
}

function meanColor(page, png, region) {
  const b64 = typeof png === 'string' ? png : png.toString('base64');
  return page.evaluate((arg) => window.__seamTools.meanColor(arg), { b64, region });
}

// ---------- 读引擎 ----------

/** 页面用户空间里的包围盒 `[l, b, r, t]` 换成显示出来的页面坐标（左上角为原点，pt）。公式按 /Rotate 的定义自己写的。 */
function displayRect(info, [l, b, r, t]) {
  const [cl, cb, cr, ct] = info.cropBox;
  const turn = ((((info.rotate ?? 0) / 90) % 4) + 4) % 4;
  const map = ([x, y]) =>
    turn === 0
      ? [x - cl, ct - y]
      : turn === 1
        ? [y - cb, x - cl]
        : turn === 2
          ? [cr - x, y - cb]
          : [ct - y, cr - x];
  const [ax, ay] = map([l, b]);
  const [bx, by] = map([r, t]);
  const x = Math.min(ax, bx);
  const y = Math.min(ay, by);
  const width = Math.abs(bx - ax);
  const height = Math.abs(by - ay);
  return { x, y, width, height, right: x + width, bottom: y + height };
}

/**
 * 引擎里活动文档现在的样子：每页的显示尺寸、旋转、可见区域、保真结论，页上全部对象（`obj.list`），
 * 以及其中骑缝章的分片（包围盒已经换成显示坐标）。`geometry` 为假时不取旋转和可见区域（页很多时省时间），分片没有 `box`。
 */
async function readDoc(page, { geometry = true } = {}) {
  const doc = await engineDoc(page);
  const snapshot = await engineRequest(page, 'doc.snapshot', {
    docId: doc.docId,
    ...(geometry ? { pageIds: doc.pageIds } : {}),
  });
  const pages = [];
  for (let index = 0; index < doc.pageIds.length; index++) {
    const info = snapshot.pages[index];
    const list = await engineRequest(page, 'obj.list', {
      docId: doc.docId,
      pageId: info.pageId,
      offset: 0,
    });
    const parts = list
      .filter((object) => object.image?.seam)
      .map((object) => ({
        id: object.id,
        name: object.image.name,
        kind: object.image.kind,
        opacity: object.image.opacity,
        seam: object.image.seam,
        added: object.added,
        locked: object.locked,
        pickable: object.pickable,
        z: object.z,
        bbox: object.bbox,
        box: geometry && object.bbox ? displayRect(info, object.bbox) : null,
      }));
    pages.push({ index, ...info, objects: list.length, list, parts });
  }
  return { ...doc, version: snapshot.version, pages };
}

/** 各页上分片的个数。 */
const partCounts = (state) => state.pages.map((entry) => entry.parts.length);
/** 全部分片，按页序。 */
const allParts = (state) =>
  state.pages.flatMap((entry) => entry.parts.map((part) => ({ ...part, page: entry.index })));

/** 引擎里这份文档的撤销记录：条数、现在生效几步、各条的名字。 */
async function engineHistory(page) {
  const { docId } = await engineDoc(page);
  const list = await engineRequest(page, 'history.list', { docId });
  return {
    count: list.entries.length,
    current: list.current,
    labels: list.entries.map((e) => e.label),
  };
}

/** 一页渲染成缩略图（框 1024×1024 以内的最大尺寸）。 */
async function renderPage(page, docId, pageId) {
  return engineRequest(page, 'render.thumbnail', { docId, pageId, width: 1024, height: 1024 });
}

/**
 * 按期望的切法算各页该拿的那一条：第 k 个页（从 0 数）拿第几条、占图片的哪几列、多宽（pt）。
 * 盖在右边第 k 页拿第 k 条，盖在左边拿倒数第 k 条；边界是 `round(i·W/n)`。
 */
function expectedStrips(count, edge, imageWidth, widthPt) {
  return Array.from({ length: count }, (_, k) => {
    const strip = edge === 'right' ? k : count - 1 - k;
    const from = Math.round((strip * imageWidth) / count);
    const to = Math.round(((strip + 1) * imageWidth) / count);
    return { k, strip, from, to, width: (widthPt * (to - from)) / imageWidth };
  });
}

/**
 * 核对一次盖章的结果（引擎里的）：被盖的页各有一片、别的页没有；`index` 按页的先后从 1 数、`count`、`group` 一致；
 * 都是印章（`kind` 是 `seal`）、不透明度 0.95；贴着显示出来的边；宽度按切法；上下居中或者离顶边 `topMm`；
 * 高度合乎图片比例。`pages` 是被盖的页序号（从 0 数，按页序）。
 */
function checkParts(
  label,
  state,
  {
    pages,
    edge,
    stamp,
    widthMm,
    topMm = null,
    name = null,
    tolerance = 0.5,
    added = true,
    opacity = 0.95,
  },
) {
  const widthPt = widthMm * MM;
  const strips = expectedStrips(pages.length, edge, stamp.width, widthPt);
  const stampHeight = (widthPt * stamp.height) / stamp.width;
  const counts = partCounts(state);
  expectThat(
    label,
    counts.every((n, index) => n === (pages.includes(index) ? 1 : 0)),
    `被盖的页（${pages.map((p) => p + 1).join('、')}）上各有一片，别的页没有`,
    counts,
  );
  const groups = new Set();
  let sumWidth = 0;
  pages.forEach((pageIndex, k) => {
    const entry = state.pages[pageIndex];
    const part = entry.parts[0];
    if (!part) return;
    const where = `${label} 第 ${pageIndex + 1} 页`;
    groups.add(part.seam.group);
    sumWidth += part.box?.width ?? 0;
    expectThat(
      where,
      part.seam.index === k + 1 && part.seam.count === pages.length,
      `seam.index 是 ${k + 1}（按页的先后）、count 是 ${pages.length}`,
      part.seam,
    );
    expectThat(where, part.kind === 'seal', 'image.kind 是 seal', part.kind);
    const wantOpacity = Array.isArray(opacity) ? opacity[k] : opacity;
    expectThat(
      where,
      near(part.opacity, wantOpacity, 0.001),
      `不透明度 ${wantOpacity}`,
      part.opacity,
    );
    expectThat(
      where,
      part.added === added,
      added ? '本次会话新加的对象（added）' : '文件里原有的对象（不是本次会话新加的）',
      part.added,
    );
    if (name !== null) expectThat(where, part.name === name, `图片名 ${name}`, part.name);
    const box = part.box;
    if (!box) return;
    expectThat(
      where,
      near(edge === 'right' ? box.right : box.x, edge === 'right' ? entry.width : 0, tolerance),
      edge === 'right' ? `包围盒右边 = 页宽 ${round2(entry.width)}` : '包围盒左边 = 0',
      edge === 'right' ? round2(box.right) : round2(box.x),
    );
    expectThat(
      where,
      near(box.width, strips[k].width, 0.1),
      `条宽 ${round2(strips[k].width)} pt（第 ${strips[k].strip + 1} 条，列 ${strips[k].from}–${strips[k].to}）`,
      round2(box.width),
    );
    expectThat(
      where,
      near(box.height, stampHeight, 0.1),
      `条高 ${round2(stampHeight)} pt`,
      round2(box.height),
    );
    if (topMm === null) {
      expectThat(
        where,
        near(box.y + box.height / 2, entry.height / 2, tolerance),
        `上下居中（中线在 ${round2(entry.height / 2)}）`,
        round2(box.y + box.height / 2),
      );
    } else {
      expectThat(
        where,
        near(box.y, topMm * MM, tolerance),
        `顶边离页面顶边 ${topMm} mm = ${round2(topMm * MM)} pt`,
        round2(box.y),
      );
    }
  });
  expectThat(label, groups.size === 1, '各条的 group 相同', [...groups]);
  expectThat(
    label,
    near(sumWidth, widthPt, 0.1 + pages.length * 0.001),
    `各条宽加起来 = ${widthMm} mm = ${round2(widthPt)} pt`,
    round2(sumWidth),
  );
  return groups.size === 1 ? [...groups][0] : null;
}

/**
 * 把被盖的页渲染出来，每页按引擎报的包围盒裁出那一条，和原图对应的那一段比，并拼成一张图存下来。
 * 平均差（0–255）要小、并且比镜像、颠倒、转 180°、左右邻居都小得多。返回每页的结果。
 */
async function checkRendering(
  page,
  label,
  state,
  { pages, edge, stamp, shotName, tolerance = 14 },
) {
  const parts = [];
  const strips = expectedStrips(pages.length, edge, stamp.width, 1);
  for (const [k, pageIndex] of pages.entries()) {
    const entry = state.pages[pageIndex];
    const part = entry.parts[0];
    if (!part?.box) return null;
    const thumb = await renderPage(page, state.docId, entry.pageId);
    parts.push({
      thumb: thumb.png,
      pageW: entry.width,
      pageH: entry.height,
      rect: { x: part.box.x, y: part.box.y, w: part.box.width, h: part.box.height },
      strip: strips[k].strip,
      opacity: part.opacity ?? 0.95,
    });
  }
  const result = await page.evaluate((arg) => window.__seamTools.compose(arg), {
    stamp: { b64: stamp.buffer.toString('base64'), mime: stamp.mime },
    count: pages.length,
    parts,
  });
  writeFileSync(join(shots, `seam-seal-${shotName}.png`), Buffer.from(result.composite, 'base64'));
  result.parts.forEach((entry, k) => {
    const alternatives = Object.entries(entry.alt);
    const best = Math.min(...alternatives.map(([, value]) => value));
    expectThat(
      `${label} 第 ${pages[k] + 1} 页的渲染`,
      entry.diff <= tolerance && entry.diff * 1.6 < best,
      `渲染出来的这一条和原图第 ${entry.strip + 1} 段一致（平均差 ≤ ${tolerance}），比镜像、颠倒、转 180°、邻居的段都明显更像`,
      {
        diff: round1(entry.diff),
        alt: Object.fromEntries(alternatives.map(([key, value]) => [key, round1(value)])),
      },
    );
  });
  return result.parts.map((entry) => ({ strip: entry.strip, diff: round1(entry.diff) }));
}

// ---------- 读界面 ----------

/** 活动文档在界面里的状态。 */
function uiState(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return {
      id: state.activeDocumentId,
      name: doc?.snapshot.name ?? null,
      version: doc?.snapshot.version ?? null,
      dirty: doc?.snapshot.dirty ?? null,
      pages: doc?.snapshot.pages.length ?? 0,
      selection: doc?.selection ?? [],
      pageSelection: doc?.pageSelection ?? null,
      currentPage: doc?.currentPage ?? null,
      history: doc?.history ?? [],
      historyAt: doc?.historyAt ?? null,
      documents: state.documentOrder.length,
      status: state.statusMessage?.text ?? null,
    };
  });
}

/** 界面上已经载入对象的页里的骑缝章分片：页序号、对象 id、名字、包围盒（页面坐标）、图片信息。没载入的页没有这一项。 */
function uiParts(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages.map((p) => ({
      index: p.index,
      objects: p.objects.length,
      parts: p.objects
        .filter((o) => o.image?.seam)
        .map((o) => ({
          id: o.id,
          name: o.name,
          bbox: o.bbox,
          image: o.image,
          added: o.added === true,
        })),
    }));
  });
}

/** 界面上某一页现在列出的所有对象（id、名字、种类、图片信息）。 */
function uiObjects(page, index) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[index].objects.map((o) => ({
      id: o.id,
      name: o.name,
      type: o.type,
      bbox: o.bbox,
      image: o.image ?? null,
      locked: o.locked === true,
    }));
  }, index);
}

function activateDocument(page, title) {
  return page
    .evaluate((title) => {
      const state = window.__magpdf.store.getState();
      const id = state.documentOrder.find((d) => state.documents[d].snapshot.name === title);
      if (!id) throw new Error(`没有这份文档：${title}`);
      state.activateDocument(id);
    }, title)
    .then(() =>
      waitFor(`${title} 成了当前文档`, async () => (await uiState(page)).name === title, 10_000),
    );
}

/** 选中对象（界面对象 id）。 */
function selectObjects(page, ids) {
  return page.evaluate((ids) => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, ids);
  }, ids);
}

/** 画布翻到第 `index` 页（从 0 数），等当前页变过来。 */
async function goToPage(page, index) {
  await page.evaluate((index) => window.__magpdf.controller().scrollToPage(index), index);
  // 文档最后几页比较小时，翻过去之后“当前页”可能是后面更大的那一页：只等一会儿，不强求
  await waitFor(
    `翻到第 ${index + 1} 页`,
    async () => (await uiState(page)).currentPage === index,
    1_500,
    25,
  ).catch(() => undefined);
  await canvasIdle(page);
}

/** 点一个面板标签（“图层”“页面”“历史记录”“属性”……）。 */
async function showTab(page, title) {
  await page
    .locator('.dv-tab', { hasText: new RegExp(`^${title}$`) })
    .first()
    .click();
  await waitFor(
    `“${title}”标签成了当前的`,
    () =>
      page.evaluate(
        (title) =>
          [...document.querySelectorAll('.dv-tab.dv-active-tab')].some(
            (t) => t.textContent.trim() === title,
          ),
        title,
      ),
    5_000,
  );
}

/** 打开菜单栏的一个菜单，点里面的一项。 */
async function menuItem(page, menu, label) {
  await page
    .locator('.mg-menubar .mg-menu')
    .filter({ hasText: new RegExp(`^${menu}$`) })
    .click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: new RegExp(`^${label}$`) }),
    })
    .click();
}

/** 让焦点离开输入框和按钮（Ctrl+Z 才会撤销文档）。 */
function blurFocus(page) {
  return page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
}

/** 撤销或重做一次，等文档到下一版；返回新的版本号。 */
async function undoRedo(page, key, what) {
  const version = (await uiState(page)).version;
  await blurFocus(page);
  await page.keyboard.press(key);
  await editSettled(page, version + 1, what);
  return version + 1;
}

// ---------- 组件面板里的入口 ----------

/** 骑缝章那一项现在的样子（没有这一项返回 null）。 */
function itemInfo(page) {
  return page.evaluate((selector) => {
    const items = [...document.querySelectorAll(selector)];
    if (items.length === 0) return null;
    const item = items[0];
    return {
      count: items.length,
      name: item.querySelector('.mg-comp-name')?.textContent ?? null,
      disabled: item.disabled,
      // 说明写在看不见的地方，按钮用 aria-describedby 指过去（悬停出大图，没有 title）
      title: document.getElementById(item.getAttribute('aria-describedby'))?.textContent ?? null,
      popup: item.getAttribute('aria-haspopup'),
      inGroup:
        item
          .closest('details.mg-comp-group')
          ?.querySelector('summary')
          ?.textContent?.replace(/\d+$/, '') ?? null,
      hasIcon: item.querySelector('svg, img, canvas') !== null,
    };
  }, ITEM);
}

// ---------- 对话框 ----------

const dialogOf = (page) => page.locator(DIALOG);

/** 点组件面板里的骑缝章，等对话框出来、印章库读完。 */
async function openDialog(page) {
  await page.locator(ITEM).first().click();
  await dialogOf(page).waitFor({ state: 'visible', timeout: 10_000 });
  await waitFor(
    '印章库读完',
    async () => !(await dialogOf(page).textContent()).includes('正在读取印章库'),
    10_000,
    25,
  );
}

/** 对话框现在的样子（没有开着的对话框返回 null）。 */
function dialogState(page) {
  return page.evaluate((selector) => {
    const dialog = document.querySelector(selector);
    if (!dialog) return null;
    const text = (element) => element?.textContent?.trim() ?? null;
    const radios = [...dialog.querySelectorAll('.mg-seam-choice input[type="radio"]')];
    const edges = [...dialog.querySelectorAll('label.mg-seam-option input[type="radio"]')];
    const numbers = [...dialog.querySelectorAll('input.mg-seam-number')];
    const widthInput = numbers.find((input) => !input.getAttribute('aria-label')) ?? null;
    const topInput = dialog.querySelector('input.mg-seam-number[aria-label="距页面顶部"]');
    const centered = dialog.querySelector('input[type="checkbox"]');
    const range = dialog.querySelector('input.mg-seam-range');
    const summary = dialog.querySelector('figcaption.mg-seam-summary');
    const submit = dialog.querySelector('footer button[type="submit"]');
    const cancel = dialog.querySelector('footer button[type="button"]');
    const strip = dialog.querySelector('.mg-seam-strip');
    const pagePreview = dialog.querySelector('.mg-seam-page');
    const stripBox = strip ? strip.getBoundingClientRect() : null;
    const pageBox = pagePreview ? pagePreview.getBoundingClientRect() : null;
    const box = (r) => (r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null);
    const active = document.activeElement;
    return {
      open: dialog.open,
      modal: dialog.matches(':modal'),
      focus: active
        ? `${active.tagName.toLowerCase()}${active.className ? `.${String(active.className).split(' ')[0]}` : ''}${
            active.getAttribute('aria-label') ? `[${active.getAttribute('aria-label')}]` : ''
          }`
        : null,
      overflow: [...dialog.querySelectorAll('p, span, label, button, figcaption, header, li')]
        .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
        .map(
          (el) =>
            `${el.tagName.toLowerCase()}.${el.className}:${(el.textContent ?? '').trim().slice(0, 30)}`,
        ),
      title: text(dialog.querySelector('.mg-dialog-title')),
      library: {
        notes: [...dialog.querySelectorAll('p.mg-seam-note')].map((p) => text(p)),
        entries: [...dialog.querySelectorAll('ul.mg-seam-library button.mg-seam-stamp')].map(
          (b) => ({
            name: b.getAttribute('title'),
            label: text(b.querySelector('.mg-seam-stamp-name')),
            pressed: b.getAttribute('aria-pressed'),
            thumb: b.querySelector('img')?.naturalWidth > 0,
          }),
        ),
      },
      file: {
        button: text(dialog.querySelector('button.mg-seam-file-button')),
        name: text(dialog.querySelector('.mg-seam-file-name')),
        thumb: dialog.querySelector('img.mg-seam-file-thumb')
          ? dialog.querySelector('img.mg-seam-file-thumb').naturalWidth > 0
          : null,
      },
      range: {
        all: radios[0]?.checked ?? null,
        custom: radios[1]?.checked ?? null,
        allLabel: text(radios[0]?.closest('label')),
        customLabel: text(radios[1]?.closest('label')),
        text: range?.value ?? null,
        invalid: range?.getAttribute('aria-invalid') ?? null,
        placeholder: range?.getAttribute('placeholder') ?? null,
      },
      edge: { right: edges[0]?.checked ?? null, left: edges[1]?.checked ?? null },
      width: widthInput
        ? { value: widthInput.value, invalid: widthInput.getAttribute('aria-invalid') }
        : null,
      centered: centered?.checked ?? null,
      top: topInput
        ? { value: topInput.value, invalid: topInput.getAttribute('aria-invalid') }
        : null,
      problems: [...dialog.querySelectorAll('p.mg-seam-problem')].map((p) => ({
        row: text(p.closest('.mg-seam-row')?.querySelector('.mg-seam-caption')),
        text: text(p),
        role: p.getAttribute('role'),
      })),
      summary: summary
        ? {
            text: text(summary),
            tone: summary.classList.contains('mg-seam-bad')
              ? 'bad'
              : summary.classList.contains('mg-seam-warn')
                ? 'warn'
                : 'normal',
            live: summary.getAttribute('aria-live'),
          }
        : null,
      preview: {
        page: box(pageBox),
        strip: strip
          ? {
              edge: strip.getAttribute('data-edge'),
              box: box(stripBox),
              hasImage: strip.querySelector('img') !== null,
            }
          : null,
      },
      colors: {
        range: range ? getComputedStyle(range).borderTopColor : null,
        width: widthInput ? getComputedStyle(widthInput).borderTopColor : null,
        problem: dialog.querySelector('p.mg-seam-problem')
          ? getComputedStyle(dialog.querySelector('p.mg-seam-problem')).color
          : null,
        summary: summary ? getComputedStyle(summary).color : null,
        error: dialog.querySelector('p.mg-template-error')
          ? getComputedStyle(dialog.querySelector('p.mg-template-error')).color
          : null,
      },
      error: text(dialog.querySelector('p.mg-template-error')),
      cancel: cancel ? { text: text(cancel), disabled: cancel.disabled } : null,
      confirm: submit
        ? { text: text(submit), disabled: submit.disabled, title: submit.title || null }
        : null,
      box: box(dialog.getBoundingClientRect()),
    };
  }, DIALOG);
}

/** 对话框里选一个印章文件（和用户选了文件一样的路：交给隐藏的文件输入框），等名字显示出来。 */
async function chooseFile(page, stamp) {
  const dialog = dialogOf(page);
  await dialog
    .locator('input[type="file"]')
    .setInputFiles({ name: stamp.name, mimeType: stamp.mime, buffer: stamp.buffer });
  await waitFor(
    `文件名显示出来：${stamp.name}`,
    async () => (await dialogState(page))?.file.name === stamp.name,
    5_000,
    25,
  );
}

/** 页码：`null` 是“全部页”，字符串是“页码范围”加输入的文字。 */
async function setRange(page, text) {
  const dialog = dialogOf(page);
  const radios = dialog.locator('.mg-seam-choice input[type="radio"]');
  if (text === null) {
    await radios.nth(0).check();
    return;
  }
  await radios.nth(1).check();
  await dialog.locator('input.mg-seam-range').fill(text);
}

async function setEdge(page, edge) {
  await dialogOf(page)
    .locator('label.mg-seam-option input[type="radio"]')
    .nth(edge === 'right' ? 0 : 1)
    .check();
}

async function setWidth(page, mm) {
  await dialogOf(page).locator('input.mg-seam-number:not([aria-label])').fill(String(mm));
}

/** 位置：`null` 是上下居中，数是距页面顶部多少 mm。 */
async function setTop(page, mm) {
  const dialog = dialogOf(page);
  const checkbox = dialog.locator('input[type="checkbox"]');
  if (mm === null) {
    await checkbox.check();
    return;
  }
  await checkbox.uncheck();
  await dialog.locator('input.mg-seam-number[aria-label="距页面顶部"]').fill(String(mm));
}

const clickConfirm = (page) => dialogOf(page).locator('footer button[type="submit"]').click();
const clickCancel = (page) => dialogOf(page).locator('footer button[type="button"]').click();
const dialogGone = (page, timeout = 15_000) =>
  dialogOf(page).waitFor({ state: 'detached', timeout });

/**
 * 点“确定”盖章，等对话框关掉；返回用了多久（毫秒）。盖不成（对话框没关、底部有报错）时抛错，说明报错的内容。
 */
async function stampNow(page) {
  const started = Date.now();
  await clickConfirm(page);
  try {
    await dialogGone(page, 60_000);
  } catch (error) {
    const state = await dialogState(page);
    throw new Error(`点了“确定”对话框没关：${JSON.stringify(state?.error)}`, { cause: error });
  }
  return Date.now() - started;
}

/** 在页面里记下对话框的变化（按钮的字、禁用、对话框在不在、是不是 open），抓“正在盖…”这类一闪而过的东西用。 */
async function watchDialog(page) {
  await page.evaluate((selector) => {
    window.__dialogWatch?.observer.disconnect();
    const log = [];
    let last = '';
    const record = () => {
      const dialog = document.querySelector(selector);
      const submit = dialog?.querySelector('footer button[type="submit"]');
      const entry = {
        present: dialog !== null,
        open: dialog?.open ?? null,
        text: submit?.textContent ?? null,
        disabled: submit?.disabled ?? null,
        cancelDisabled: dialog?.querySelector('footer button[type="button"]')?.disabled ?? null,
        error: dialog?.querySelector('p.mg-template-error')?.textContent ?? null,
      };
      const key = JSON.stringify(entry);
      if (key === last) return;
      last = key;
      log.push({ ...entry, t: performance.now() });
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    window.__dialogWatch = { log, observer, record };
  }, DIALOG);
}

const dialogLog = (page) =>
  page.evaluate(() => {
    window.__dialogWatch.record();
    return window.__dialogWatch.log.slice();
  });

/** `rgb(r, g, b)` / `rgba(...)` 里的三个分量。 */
function rgbOf(text) {
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(text ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}
/** 偏红：红分量比绿、蓝都高出一截。 */
const isReddish = (text) => {
  const rgb = rgbOf(text);
  return rgb !== null && rgb[0] > 150 && rgb[0] - Math.max(rgb[1], rgb[2]) > 60;
};
/** 偏黄（橙）：红、绿都比蓝高出一截。 */
const isAmber = (text) => {
  const rgb = rgbOf(text);
  return rgb !== null && rgb[0] > 150 && rgb[1] > 100 && Math.min(rgb[0], rgb[1]) - rgb[2] > 50;
};

// ---------- 会话 A：入口 ----------

async function sessionA() {
  const empty = await start([]);
  try {
    await step('A1 没有文档', empty.page, async () => {
      const page = empty.page;
      const info = await waitFor('组件面板里有骑缝章', () => itemInfo(page), 10_000);
      observe('A1', info);
      expectThat('A1', info.inGroup === '印章', '骑缝章在组件面板的“印章”组里', info.inGroup);
      expectThat('A1', info.name === '骑缝章', '名字是“骑缝章”', info.name);
      expectThat('A1', info.disabled === true, '没有文档时置灰', info.disabled);
      expectThat(
        'A1',
        info.title === TEXT.noDocumentTitle,
        `提示是“${TEXT.noDocumentTitle}”`,
        info.title,
      );
      expectThat(
        'A1',
        info.popup === 'dialog',
        '带 aria-haspopup="dialog"（点它开对话框）',
        info.popup,
      );
      expectThat('A1', info.hasIcon, '有图标', info.hasIcon);
      await page.locator(ITEM).first().scrollIntoViewIfNeeded();
      const box = await page.locator(ITEM).first().boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await sleep(300);
      expectThat(
        'A1',
        (await dialogState(page)) === null,
        '置灰的按钮点了不开对话框',
        await dialogState(page),
      );
      await page
        .locator('.mg-components-panel')
        .screenshot({ path: join(shots, 'seam-seal-a-no-document.png') });
    });
  } finally {
    await stop(empty, 'A1');
  }

  // 单页和五页两份文档：最后一份（单页）是当前的
  const run = await start([FILES.five, FILES.single]);
  const { page } = run;
  try {
    await step('A2 单页', page, async () => {
      expectThat(
        'A2',
        (await uiState(page)).name === FILE_NAME.single,
        '最后一份（单页）是当前文档',
        (await uiState(page)).name,
      );
      const info = await itemInfo(page);
      observe('A2', info);
      expectThat('A2', info.disabled === true, '单页文档时置灰', info.disabled);
      expectThat(
        'A2',
        info.title === TEXT.onePageTitle,
        `提示是“${TEXT.onePageTitle}”`,
        info.title,
      );
      await page.locator(ITEM).first().scrollIntoViewIfNeeded();
      const box = await page.locator(ITEM).first().boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await sleep(300);
      expectThat(
        'A2',
        (await dialogState(page)) === null,
        '单页时点它不开对话框',
        await dialogState(page),
      );
      await page
        .locator('.mg-components-panel')
        .screenshot({ path: join(shots, 'seam-seal-a-one-page.png') });
    });

    await step('A3 多页', page, async () => {
      await activateDocument(page, FILE_NAME.five);
      const info = await waitFor(
        '按钮变成可点',
        async () => {
          const now = await itemInfo(page);
          return now && !now.disabled ? now : null;
        },
        5_000,
        25,
      );
      observe('A3', info);
      expectThat(
        'A3',
        info.title === TEXT.enabledTitle,
        `提示是“${TEXT.enabledTitle}”`,
        info.title,
      );
      expectThat('A3', info.disabled === false, '五页的文档里可点', info.disabled);
      await page.locator(ITEM).first().scrollIntoViewIfNeeded();
      await page
        .locator('.mg-components-panel')
        .screenshot({ path: join(shots, 'seam-seal-a-enabled.png') });
    });

    await step('A4 搜索', page, async () => {
      const search = page.locator('.mg-components-panel .mg-panel-search-input');
      const groupsBefore = await page.locator('.mg-components-panel details.mg-comp-group').count();
      observe('A4-分组数', groupsBefore);
      const found = async () =>
        page.evaluate(() => ({
          results: [
            ...document.querySelectorAll('.mg-components-panel ul.mg-comp-results .mg-comp-name'),
          ].map((n) => n.textContent),
          groups: document.querySelectorAll('.mg-components-panel details.mg-comp-group').length,
          empty: document.querySelector('.mg-components-panel p.mg-empty')?.textContent ?? null,
        }));
      for (const word of ['骑缝章', 'qfz', 'QFZ', '骑缝']) {
        await search.fill(word);
        const now = await found();
        expectThat(
          `A4 搜“${word}”`,
          now.results.length === 1 && now.results[0] === '骑缝章' && now.groups === 0,
          '平铺的结果里只有“骑缝章”，不分组',
          now,
        );
      }
      await search.fill('qfz');
      // 搜到的那一项也能点开对话框
      await page.locator(`.mg-components-panel ul.mg-comp-results ${ITEM}`).click();
      await dialogOf(page).waitFor({ state: 'visible', timeout: 10_000 });
      expectThat(
        'A4',
        (await dialogState(page)).title === '骑缝章',
        '从搜索结果里点它能开对话框',
        (await dialogState(page)).title,
      );
      await page.keyboard.press('Escape');
      await dialogGone(page);
      await page
        .locator('.mg-components-panel')
        .screenshot({ path: join(shots, 'seam-seal-a-search.png') });
      await search.fill('zzzxx不存在');
      const none = await found();
      expectThat(
        'A4 搜不存在的词',
        none.empty === TEXT.noMatch && none.results.length === 0,
        `出现“${TEXT.noMatch}”`,
        none,
      );
      await search.fill('');
      const back = await found();
      expectThat(
        'A4 清空搜索',
        back.groups === groupsBefore && back.results.length === 0 && back.empty === null,
        `恢复成 ${groupsBefore} 个分组`,
        back,
      );
      const info = await itemInfo(page);
      expectThat(
        'A4 清空搜索',
        info?.inGroup === '印章' && info.disabled === false,
        '骑缝章回到“印章”组里、可点',
        info,
      );
    });
  } finally {
    await stop(run, 'A2');
  }
}

// ---------- 会话 B：对话框的默认值和校验 ----------

/** 某一行（“页码”“印章宽度”“位置”）下面的红字。 */
const rowProblems = (state, caption) =>
  state.problems.filter((p) => p.row === caption).map((p) => p.text);

async function sessionB() {
  const run = await start([FILES.five, FILES.p40, FILES.p100]);
  const { page } = run;
  const dialog = dialogOf(page);
  try {
    await activateDocument(page, FILE_NAME.five);
    await step('B1 默认值', page, async () => {
      await openDialog(page);
      const state = await dialogState(page);
      observe('B1', {
        title: state.title,
        range: state.range,
        edge: state.edge,
        width: state.width,
        centered: state.centered,
        top: state.top,
        summary: state.summary,
        library: state.library,
        confirm: state.confirm,
        cancel: state.cancel,
        focus: state.focus,
        box: state.box,
      });
      expectThat('B1', state.open && state.modal, '对话框是模态打开的', {
        open: state.open,
        modal: state.modal,
      });
      expectThat('B1', state.title === '骑缝章', '标题是“骑缝章”', state.title);
      expectThat(
        'B1',
        state.range.all === true && state.range.custom === false,
        '页码默认选“全部页”',
        state.range,
      );
      expectThat(
        'B1',
        state.range.allLabel === '全部页（共 5 页）',
        '全部页的字是“全部页（共 5 页）”',
        state.range.allLabel,
      );
      expectThat(
        'B1',
        state.range.customLabel === '页码范围',
        '另一个选项是“页码范围”',
        state.range.customLabel,
      );
      expectThat(
        'B1',
        state.range.placeholder === '如 1-5, 7',
        '页码范围输入框的提示是“如 1-5, 7”',
        state.range.placeholder,
      );
      expectThat(
        'B1',
        state.edge.right === true && state.edge.left === false,
        '默认盖在右边',
        state.edge,
      );
      expectThat('B1', state.width?.value === '40', '印章宽度默认 40', state.width);
      expectThat(
        'B1',
        state.centered === true && state.top === null,
        '默认上下居中、不显示“距页面顶部”',
        { centered: state.centered, top: state.top },
      );
      expectThat(
        'B1',
        state.summary?.text === '共 5 页，每页一条，宽约 8.0 mm' && state.summary.tone === 'normal',
        '预览下面写“共 5 页，每页一条，宽约 8.0 mm”',
        state.summary,
      );
      expectThat(
        'B1',
        state.library.notes.includes(TEXT.libraryEmpty),
        `印章库是空的时写“${TEXT.libraryEmpty}”`,
        state.library,
      );
      expectThat(
        'B1',
        state.confirm?.disabled === true &&
          state.confirm.title === TEXT.needStamp &&
          state.confirm.text === '确定',
        `没选印章时“确定”是灰的，提示“${TEXT.needStamp}”`,
        state.confirm,
      );
      expectThat(
        'B1',
        state.cancel?.disabled === false && state.cancel.text === '取消',
        '“取消”可点',
        state.cancel,
      );
      expectThat(
        'B1',
        state.preview.strip?.edge === 'right' && state.preview.strip.hasImage === false,
        '预览里画了一条贴右边的灰色占位条',
        state.preview,
      );
      expectThat('B1', state.problems.length === 0, '默认状态没有红字', state.problems);
      expectThat('B1', state.overflow.length === 0, '对话框里没有被截断的文字', state.overflow);
      const box = state.box;
      expectThat(
        'B1',
        box.x >= 0 && box.y >= 0 && box.x + box.width <= 1440 && box.y + box.height <= 900,
        '对话框完整落在 1440×900 的窗口里',
        box,
      );
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-defaults.png') });
      await clickCancel(page);
      await dialogGone(page);
    });

    await step('B2 页码校验', page, async () => {
      await openDialog(page);
      await chooseFile(page, STAMP);
      const picked = await dialogState(page);
      expectThat(
        'B2',
        picked.confirm.disabled === false && picked.file.thumb === true,
        '选了印章之后“确定”可点，文件旁边有缩略图',
        { confirm: picked.confirm, thumb: picked.file.thumb },
      );
      expectThat(
        'B2',
        picked.confirm.title === null,
        '“确定”上不再有“请先选一枚印章”的提示',
        picked.confirm.title,
      );
      const cases = [
        { text: '', problem: [TEXT.rangeEmpty] },
        { text: '3', problem: [TEXT.tooFew] },
        { text: '3, 3', problem: [TEXT.tooFew] },
        { text: '1-9', problem: ['9', '5'] },
        { text: '0-2', problem: ['0', '5'] },
        { text: 'abc', problem: ['abc'] },
        { text: '2,x', problem: ['x'] },
        { text: '1-3', summary: '共 3 页，每页一条，宽约 13.3 mm' },
        { text: '5, 1-2', summary: '共 3 页，每页一条，宽约 13.3 mm' },
        { text: '3-1', summary: '共 3 页，每页一条，宽约 13.3 mm' },
        { text: '１－３', summary: '共 3 页，每页一条，宽约 13.3 mm' },
        { text: '1,2,3,4,5', summary: '共 5 页，每页一条，宽约 8.0 mm' },
        { text: '2-3, 3-4', summary: '共 3 页，每页一条，宽约 13.3 mm' },
      ];
      const seen = {};
      for (const entry of cases) {
        await setRange(page, entry.text);
        const state = await dialogState(page);
        const label = `B2 页码“${entry.text}”`;
        const texts = rowProblems(state, '页码');
        seen[entry.text] = entry.problem ? texts : state.summary?.text;
        if (entry.problem) {
          expectThat(
            label,
            texts.length === 1 && entry.problem.every((part) => texts[0].includes(part)),
            `一条红字，说清原因（含 ${entry.problem.join('、')}）`,
            texts,
          );
          expectThat(label, state.confirm.disabled === true, '“确定”是灰的', state.confirm);
          expectThat(
            label,
            state.range.invalid === 'true',
            '页码输入框标成无效（aria-invalid）',
            state.range.invalid,
          );
          expectThat(
            label,
            state.problems[0]?.role === 'alert',
            '红字是 role=alert',
            state.problems[0]?.role,
          );
          expectThat(
            label,
            isReddish(state.colors.problem),
            '红字确实是红色',
            state.colors.problem,
          );
          expectThat(
            label,
            isReddish(state.colors.range),
            '页码输入框的边框是红色',
            state.colors.range,
          );
        } else {
          expectThat(
            label,
            texts.length === 0 && state.confirm.disabled === false,
            '没有红字，“确定”可点',
            { texts, confirm: state.confirm },
          );
          expectThat(
            label,
            state.summary?.text === entry.summary,
            `预览下面写“${entry.summary}”`,
            state.summary?.text,
          );
          expectThat(
            label,
            state.range.invalid === 'false',
            '页码输入框不标无效',
            state.range.invalid,
          );
        }
      }
      observe('B2-页码各情况', seen);
      // 页码范围填着不对的内容时，红字和输入框红框都在，截图
      await setRange(page, '1-9');
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-range-problem.png') });
      // 改回“全部页”，红字消失
      await setRange(page, null);
      const back = await dialogState(page);
      expectThat(
        'B2 改回全部页',
        back.problems.length === 0 &&
          back.confirm.disabled === false &&
          back.summary?.text === '共 5 页，每页一条，宽约 8.0 mm',
        '红字消失，“确定”可点',
        { problems: back.problems, confirm: back.confirm, summary: back.summary?.text },
      );
      // 点进页码输入框时自动切到“页码范围”
      await dialog.locator('input.mg-seam-range').click();
      const clicked = await dialogState(page);
      expectThat(
        'B2 点输入框',
        clicked.range.custom === true,
        '点页码输入框就切到“页码范围”',
        clicked.range,
      );
      await setRange(page, null);
      await clickCancel(page);
      await dialogGone(page);
    });

    await step('B3 宽度校验', page, async () => {
      await openDialog(page);
      await chooseFile(page, STAMP);
      const cases = [
        { value: '19', bad: true },
        { value: '19.99', bad: true },
        { value: '100.01', bad: true },
        { value: '101', bad: true },
        { value: '0', bad: true },
        { value: '', bad: true },
        { value: '20', summary: '共 5 页，每页一条，宽约 4.0 mm' },
        { value: '100', summary: '共 5 页，每页一条，宽约 20.0 mm' },
        { value: '40.5', summary: '共 5 页，每页一条，宽约 8.1 mm' },
        { value: '40', summary: '共 5 页，每页一条，宽约 8.0 mm' },
      ];
      const seen = {};
      for (const entry of cases) {
        await setWidth(page, entry.value);
        const state = await dialogState(page);
        const label = `B3 宽度“${entry.value}”`;
        const texts = rowProblems(state, '印章宽度');
        seen[entry.value] = entry.bad ? texts : state.summary?.text;
        if (entry.bad) {
          expectThat(
            label,
            texts.length === 1 && texts[0] === TEXT.widthRange,
            `红字“${TEXT.widthRange}”`,
            texts,
          );
          expectThat(
            label,
            state.confirm.disabled === true && state.width.invalid === 'true',
            '“确定”是灰的、宽度框标成无效',
            { confirm: state.confirm.disabled, invalid: state.width.invalid },
          );
          expectThat(
            label,
            isReddish(state.colors.width),
            '宽度框的边框是红色',
            state.colors.width,
          );
          expectThat(
            label,
            state.summary?.text === '',
            '宽度不对时预览下面不写每条多宽',
            state.summary?.text,
          );
        } else {
          expectThat(
            label,
            texts.length === 0 && state.confirm.disabled === false,
            '没有红字，“确定”可点',
            { texts, confirm: state.confirm.disabled },
          );
          expectThat(
            label,
            state.summary?.text === entry.summary,
            `预览下面写“${entry.summary}”`,
            state.summary?.text,
          );
        }
      }
      observe('B3-宽度各情况', seen);
      await setWidth(page, '19');
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-width-problem.png') });
      await setWidth(page, '40');
      await clickCancel(page);
      await dialogGone(page);
    });

    await step('B4 位置校验', page, async () => {
      await openDialog(page);
      await chooseFile(page, STAMP);
      await setTop(page, null);
      await dialog.locator('input[type="checkbox"]').uncheck();
      const open = await dialogState(page);
      expectThat(
        'B4',
        open.centered === false && open.top?.value === '20',
        '不勾“上下居中”后出现“距页面顶部”，默认 20',
        { centered: open.centered, top: open.top },
      );
      const cases = [
        { value: '-1', problem: TEXT.topNegative },
        { value: '', problem: TEXT.topNegative },
        { value: '0', ok: true },
        { value: '100', ok: true },
        { value: '183', ok: true },
        // 印章 300×200 的图，宽 40 mm → 高 26.7 mm；A5 页高 209.9 mm；离顶 190 mm 就伸出去了
        { value: '190', fit: '超出了第 1 页' },
      ];
      const seen = {};
      for (const entry of cases) {
        await setTop(page, entry.value);
        const state = await dialogState(page);
        const label = `B4 距页面顶部“${entry.value}”`;
        const texts = rowProblems(state, '位置');
        seen[entry.value] = texts.length
          ? texts
          : state.confirm.disabled === false
            ? '可盖'
            : '不可盖';
        if (entry.problem) {
          expectThat(
            label,
            texts.length === 1 && texts[0] === entry.problem,
            `红字“${entry.problem}”`,
            texts,
          );
          expectThat(
            label,
            state.confirm.disabled === true && state.top.invalid === 'true',
            '“确定”是灰的、输入框标成无效',
            { confirm: state.confirm.disabled, invalid: state.top.invalid },
          );
        } else if (entry.fit) {
          expectThat(
            label,
            texts.length === 1 &&
              texts[0].includes(entry.fit) &&
              texts[0].includes('26.7') &&
              texts[0].includes('209.9'),
            `一条红字，说印章高 26.7 mm、页高 209.9 mm、${entry.fit}`,
            texts,
          );
          expectThat(
            label,
            state.confirm.disabled === true,
            '“确定”是灰的',
            state.confirm.disabled,
          );
        } else {
          expectThat(
            label,
            texts.length === 0 && state.confirm.disabled === false,
            '没有红字，“确定”可点',
            { texts, confirm: state.confirm.disabled },
          );
        }
      }
      observe('B4-位置各情况', seen);
      await setTop(page, '190');
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-top-problem.png') });
      // 勾回“上下居中”：距页面顶部不见了，红字也没了
      await setTop(page, null);
      const centered = await dialogState(page);
      expectThat(
        'B4 勾回居中',
        centered.top === null &&
          centered.problems.length === 0 &&
          centered.confirm.disabled === false,
        '距页面顶部不见了、红字没了、“确定”可点',
        { top: centered.top, problems: centered.problems, confirm: centered.confirm.disabled },
      );
      // 再不勾，上一次写的值还在
      await setTop(page, '33');
      await setTop(page, null);
      await dialog.locator('input[type="checkbox"]').uncheck();
      const again = await dialogState(page);
      expectThat(
        'B4 再取消居中',
        again.top?.value === '33',
        '再取消“上下居中”，上次写的 33 还在',
        again.top,
      );
      await setTop(page, null);
      await clickCancel(page);
      await dialogGone(page);
    });

    await step('B5 印章太小、太高', page, async () => {
      await openDialog(page);
      // 3 像素宽的图切 5 条：切不开
      await chooseFile(page, TINY);
      const tiny = await dialogState(page);
      expectThat(
        'B5 图太小',
        tiny.summary?.tone === 'bad' && tiny.summary.text === '印章图片太小，切不成 5 条',
        '预览下面红字“印章图片太小，切不成 5 条”',
        tiny.summary,
      );
      expectThat('B5 图太小', tiny.confirm.disabled === true, '“确定”是灰的', tiny.confirm);
      expectThat('B5 图太小', isReddish(tiny.colors.summary), '这行字是红色', tiny.colors.summary);
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-image-too-small.png') });
      // 改成 3 页就切得开了（每条正好 1 列）
      await setRange(page, '1-3');
      const three = await dialogState(page);
      expectThat(
        'B5 图太小',
        three.confirm.disabled === false &&
          three.summary?.text === '共 3 页，每页一条，宽约 13.3 mm',
        '改成 3 页就能盖了',
        { confirm: three.confirm.disabled, summary: three.summary?.text },
      );
      await setRange(page, '1-4');
      const four = await dialogState(page);
      expectThat(
        'B5 图太小',
        four.confirm.disabled === true && four.summary?.tone === 'bad',
        '改成 4 页又不行了',
        { confirm: four.confirm.disabled, summary: four.summary },
      );
      await setRange(page, null);
      // 又高又窄的图：宽 40 mm 时高 400 mm，比 A5 页（209.9 mm）还高
      await chooseFile(page, TALL);
      const tall = await dialogState(page);
      const tallText = rowProblems(tall, '位置');
      observe('B5-太高', tallText);
      expectThat(
        'B5 太高',
        tallText.length === 1 &&
          tallText[0].includes('400.0') &&
          tallText[0].includes('209.9') &&
          tallText[0].includes('第 1 页'),
        '位置那一行红字：印章高 400.0 mm、比第 1 页（高 209.9 mm）还高',
        tallText,
      );
      expectThat('B5 太高', tall.confirm.disabled === true, '“确定”是灰的', tall.confirm);
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-too-tall.png') });
      await setWidth(page, '20');
      const narrowed = await dialogState(page);
      expectThat(
        'B5 太高',
        rowProblems(narrowed, '位置').length === 0 && narrowed.confirm.disabled === false,
        '宽度调到 20 mm（高 200 mm）就放得下了',
        { problems: narrowed.problems, confirm: narrowed.confirm.disabled },
      );
      await setTop(page, '20');
      const lowered = await dialogState(page);
      expectThat(
        'B5 太高',
        rowProblems(lowered, '位置').some((text) => text.includes('超出了第 1 页')) &&
          lowered.confirm.disabled === true,
        '再设成距顶 20 mm：20 + 200 > 209.9，要红字',
        rowProblems(lowered, '位置'),
      );
      await clickCancel(page);
      await dialogGone(page);
    });

    await step('B6 取消和 Esc', page, async () => {
      const before = { ui: await uiState(page), engine: await engineHistory(page) };
      await openDialog(page);
      await chooseFile(page, STAMP);
      await setRange(page, '1-3');
      await setEdge(page, 'left');
      await setWidth(page, '55');
      await clickCancel(page);
      await dialogGone(page);
      const afterCancel = { ui: await uiState(page), engine: await engineHistory(page) };
      expectThat(
        'B6',
        afterCancel.ui.version === before.ui.version &&
          afterCancel.engine.count === before.engine.count,
        '点“取消”后文档没变',
        { before: before.ui.version, after: afterCancel.ui.version, history: afterCancel.engine },
      );
      // 再打开：回到默认，不记着上次填的
      await openDialog(page);
      const reopened = await dialogState(page);
      expectThat(
        'B6',
        reopened.range.all === true &&
          reopened.edge.right === true &&
          reopened.width.value === '40' &&
          reopened.file.name === null,
        '再打开是默认值，不记着上次的页码、边、宽度和印章',
        { range: reopened.range, edge: reopened.edge, width: reopened.width, file: reopened.file },
      );
      // Esc 关掉（焦点在输入框里也一样）
      await dialog.locator('input.mg-seam-number:not([aria-label])').focus();
      await page.keyboard.press('Escape');
      await dialogGone(page, 5_000);
      expectThat(
        'B6',
        (await dialogState(page)) === null,
        '按 Esc 关掉对话框',
        await dialogState(page),
      );
      // 对话框里按键不会漏到画布：Delete 键不会删页面里的东西（这里没有选中任何对象，只看没有弹出别的东西）
      expectThat(
        'B6',
        (await uiState(page)).version === before.ui.version,
        'Esc 关掉之后文档没变',
        (await uiState(page)).version,
      );
      // 关掉之后焦点回到哪里
      observe(
        'B6-关掉后焦点',
        await page.evaluate(
          () =>
            document.activeElement?.tagName.toLowerCase() + '.' + document.activeElement?.className,
        ),
      );
    });

    await step('B7 页面面板里选了几页', page, async () => {
      await showTab(page, '页面');
      const options = page.locator('.mg-pages [role="option"]');
      await options.nth(1).click();
      await options.nth(2).click({ modifiers: ['Control'] });
      await options.nth(4).click({ modifiers: ['Control'] });
      const selected = (await uiState(page)).pageSelection;
      observe('B7-页面选择', selected);
      await openDialog(page);
      const state = await dialogState(page);
      observe('B7', { range: state.range, summary: state.summary });
      expectThat(
        'B7',
        state.range.custom === true && state.range.text === '2-3, 5',
        '页面面板里选了第 2、3、5 页，默认就是“页码范围”，里面是“2-3, 5”',
        state.range,
      );
      expectThat(
        'B7',
        state.summary?.text === '共 3 页，每页一条，宽约 13.3 mm',
        '预览下面写“共 3 页…”',
        state.summary?.text,
      );
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-from-selection.png') });
      await clickCancel(page);
      await dialogGone(page);
      // 只选了一页：不当成范围，默认是全部页
      await options.nth(1).click();
      await openDialog(page);
      const single = await dialogState(page);
      expectThat(
        'B7 只选一页',
        single.range.all === true && single.range.text === '',
        '页面面板里只选一页时默认还是“全部页”',
        single.range,
      );
      await clickCancel(page);
      await dialogGone(page);
      await options.nth(0).click();
    });

    await step('B8 四十页：窄了提醒', page, async () => {
      await activateDocument(page, FILE_NAME.p40);
      await openDialog(page);
      const state = await dialogState(page);
      // 还没选印章：按每条平均宽
      expectThat(
        'B8 没选印章',
        state.summary?.tone === 'warn' &&
          state.summary.text === '页数太多，每条只有约 1.0 mm，骑缝章难以辨认',
        '没选印章时就提醒：每条约 1.0 mm',
        state.summary,
      );
      expectThat(
        'B8 没选印章',
        isAmber(state.colors.summary),
        '提醒的字是黄色（不是红色）',
        state.colors.summary,
      );
      await chooseFile(page, STAMP);
      const picked = await dialogState(page);
      observe('B8', picked.summary);
      expectThat(
        'B8',
        picked.summary?.tone === 'warn' && picked.confirm.disabled === false,
        '选了印章也只是提醒，“确定”照样可点',
        { summary: picked.summary, confirm: picked.confirm.disabled },
      );
      expectThat(
        'B8',
        picked.range.allLabel === '全部页（共 40 页）',
        '全部页写“共 40 页”',
        picked.range.allLabel,
      );
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-narrow-warning.png') });
      // 1.5 mm 的界线：40 页，宽 60 mm 时每条正好 1.5 mm，不提醒；59.9 mm 提醒
      await setWidth(page, '60');
      const edge = await dialogState(page);
      expectThat(
        'B8 界线',
        edge.summary?.tone === 'normal' && edge.summary.text === '共 40 页，每页一条，宽约 1.5 mm',
        '宽 60 mm、40 页，每条 1.5 mm：不提醒',
        edge.summary,
      );
      await setWidth(page, '59.9');
      const under = await dialogState(page);
      expectThat(
        'B8 界线',
        under.summary?.tone === 'warn',
        '宽 59.9 mm、40 页，每条不到 1.5 mm：提醒',
        under.summary,
      );
      await clickCancel(page);
      await dialogGone(page);
    });

    await step('B9 一百页：窄到不收', page, async () => {
      await activateDocument(page, FILE_NAME.p100);
      await openDialog(page);
      const state = await dialogState(page);
      expectThat(
        'B9 没选印章',
        state.summary?.tone === 'bad' && state.summary.text === TEXT.tooNarrow,
        `没选印章：100 页宽 40 mm 每条 0.4 mm，红字“${TEXT.tooNarrow}”`,
        state.summary,
      );
      expectThat(
        'B9 没选印章',
        isReddish(state.colors.summary),
        '这行字是红色',
        state.colors.summary,
      );
      await chooseFile(page, STAMP);
      const picked = await dialogState(page);
      observe('B9', picked.summary);
      expectThat(
        'B9',
        picked.summary?.tone === 'bad' &&
          picked.summary.text === TEXT.tooNarrow &&
          picked.confirm.disabled === true,
        '选了印章也不能盖（图片 300 像素宽，每条 3 列，0.4 mm）',
        { summary: picked.summary, confirm: picked.confirm.disabled },
      );
      await dialog.screenshot({ path: join(shots, 'seam-seal-b-too-narrow.png') });
      // 界线：每条正好 3 列、宽 50 mm 时 0.5 mm，能盖（只是提醒）
      await setWidth(page, '50');
      const half = await dialogState(page);
      expectThat(
        'B9 界线',
        half.summary?.tone === 'warn' && half.confirm.disabled === false,
        '宽 50 mm：每条 3 列 = 0.5 mm，只提醒、能盖',
        { summary: half.summary, confirm: half.confirm.disabled },
      );
      await setWidth(page, '49.9');
      const under = await dialogState(page);
      expectThat(
        'B9 界线',
        under.summary?.tone === 'bad' && under.confirm.disabled === true,
        '宽 49.9 mm：每条不到 0.5 mm，不能盖',
        { summary: under.summary, confirm: under.confirm.disabled },
      );
      // 按图片像素算：310 像素宽的图分 100 条，有的 3 列有的 4 列，最窄的 3 列；宽 100 mm 时 0.97 mm
      await setWidth(page, '100');
      await chooseFile(page, STAMP310);
      const wide = await dialogState(page);
      expectThat(
        'B9 按像素算',
        wide.summary?.tone === 'warn' && wide.confirm.disabled === false,
        '310 像素宽的图、宽 100 mm、100 页：提醒但能盖',
        { summary: wide.summary, confirm: wide.confirm.disabled },
      );
      // 页数少一些就好了
      await setRange(page, '1-10');
      const ten = await dialogState(page);
      expectThat(
        'B9 改页码',
        ten.summary?.tone === 'normal' && ten.confirm.disabled === false,
        '改成 1-10 页就不提醒了',
        ten.summary,
      );
      await clickCancel(page);
      await dialogGone(page);
    });
  } finally {
    await stop(run, 'B');
  }
}

// ---------- 在画布上看一条 ----------

/** 第 `strip` 条（从 0 数，共 `count` 条）里渐变的平均色相（度）：每一列的色相是 240·x/(W−1)。 */
function stripHue(strip, count, imageWidth) {
  const from = Math.round((strip * imageWidth) / count);
  const to = Math.round(((strip + 1) * imageWidth) / count);
  return (240 * ((from + to - 1) / 2)) / (imageWidth - 1);
}

/**
 * 把视图放大到 `zoom`、让第 `index` 页上的 `box`（显示坐标，pt）落在画布中央，整窗口截图，量：
 *   band     条中间一段（避开黑杠、洋红杠）的平均色相
 *   bars     整条里黑色像素的平均纵向位置（印章里黑杠在 20% 处；上下颠倒就在 80% 处）
 *   inside   页面边里面 3 个像素宽的一道里有颜色的像素占多少（贴着边就是接近黑杠之外的全部）
 *   outside  页面边外面 3.5 个像素宽的一道里有颜色的像素有几个（应该是 0：条没有伸出页面）
 * `edge` 是条贴的边，`pageWidth` 是这一页显示出来的宽（pt）。
 */
async function canvasLook(page, index, box, { edge, pageWidth, zoom = 3, shotName = null }) {
  await viewPageAt(page, zoom, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, index);
  await parkMouse(page);
  const topLeft = await pageToScreen(page, box.x, box.y, index);
  const bottomRight = await pageToScreen(page, box.x + box.width, box.y + box.height, index);
  const png = await page.screenshot({ scale: 'css' });
  if (shotName) writeFileSync(join(shots, `seam-seal-${shotName}.png`), png);
  const region = {
    x: topLeft.x,
    y: topLeft.y,
    width: bottomRight.x - topLeft.x,
    height: bottomRight.y - topLeft.y,
  };
  const pad = 2;
  const rows = { y: region.y + pad, height: region.height - 2 * pad };
  const bars = await colorStats(page, png, {
    x: region.x + pad,
    width: region.width - 2 * pad,
    ...rows,
  });
  const band = await colorStats(page, png, {
    x: region.x + pad,
    width: region.width - 2 * pad,
    y: region.y + region.height * 0.32,
    height: region.height * 0.46,
  });
  const edgeX = (await pageToScreen(page, edge === 'right' ? pageWidth : 0, 0, index)).x;
  const inside = await colorStats(page, png, {
    x: edge === 'right' ? edgeX - 3.5 : edgeX + 0.5,
    width: 3,
    ...rows,
  });
  const outside = await colorStats(page, png, {
    x: edge === 'right' ? edgeX + 1 : edgeX - 4.5,
    width: 3.5,
    ...rows,
  });
  return {
    region,
    edgeX,
    hue: band.hue,
    darkY: bars.darkY,
    insideFill:
      inside.width * inside.height > 0 ? inside.colored / (inside.width * inside.height) : 0,
    outsideColored: outside.colored,
    png,
  };
}

/** 画布现在的视图（缩放和左上角）：翻到别处看完之后用 `restoreView` 放回来。 */
const currentView = (page) => page.evaluate(() => ({ ...window.__magpdf.controller().view }));

async function restoreView(page, view) {
  await page.evaluate((view) => window.__magpdf.controller().setView(view), view);
  await canvasIdle(page);
}

/** 核对 `canvasLook` 的结果：色相对应印章里的那一条、黑杠在上面、贴着边没有伸出去。 */
function expectLook(label, look, { hue, hueTolerance = 9 }) {
  const diff = look.hue === null ? Infinity : Math.abs(((look.hue - hue + 540) % 360) - 180);
  expectThat(
    label,
    diff <= hueTolerance,
    `画布上这一条的平均色相约 ${round1(hue)}°（±${hueTolerance}°）：左红右蓝的渐变里它该在的那一段`,
    look.hue === null ? '没有颜色' : round1(look.hue),
  );
  expectThat(
    label,
    look.darkY !== null && look.darkY > 0.13 && look.darkY < 0.27,
    '黑杠在条的上部（纵向 20% 处左右）：没有上下颠倒',
    look.darkY === null ? '没有黑色' : round2(look.darkY),
  );
  expectThat(
    label,
    look.insideFill >= 0.75,
    '页面边里面一小道几乎都是印章的颜色（条贴着边）',
    round2(look.insideFill),
  );
  expectThat(
    label,
    look.outsideColored <= 3,
    '页面边外面没有印章的颜色（条没有伸出页面）',
    look.outsideColored,
  );
}

// ---------- 会话 C：右边、PNG、五页 ----------

async function sessionC() {
  const run = await start([FILES.five]);
  const { page } = run;
  const dialog = dialogOf(page);
  try {
    const statuses = await watchStatusTones(page);
    const historyBefore = await engineHistory(page);
    const versionBefore = (await uiState(page)).version;
    const original = await readDoc(page, { geometry: false });
    observe(
      'C-盖之前各页对象数',
      original.pages.map((entry) => entry.objects),
    );

    await step('C1 盖章', page, async () => {
      await openDialog(page);
      await chooseFile(page, STAMP);
      const state = await dialogState(page);
      expectThat(
        'C1 对话框',
        state.preview.strip?.hasImage === true && state.file.thumb === true,
        '选了印章之后预览里的条是印章的那一段，文件旁有缩略图',
        { preview: state.preview, thumb: state.file.thumb },
      );
      expectThat('C1 对话框', state.file.name === STAMP.name, '文件旁边是文件名', state.file.name);
      await dialog.screenshot({ path: join(shots, 'seam-seal-c-dialog.png') });
      await watchDialog(page);
      const took = await stampNow(page);
      observe('C1-盖章用时ms', took);
      const log = await dialogLog(page);
      observe(
        'C1-按钮变化',
        log.map((entry) => [entry.present, entry.text, entry.disabled]),
      );
      const at = await waitFor(
        '界面上列出新盖的条',
        async () => {
          const ui = await uiState(page);
          return ui.selection.length > 0 ? ui : null;
        },
        10_000,
        25,
      );
      observe('C1-选中', {
        selection: at.selection,
        currentPage: at.currentPage,
        status: at.status,
      });
    });

    await step('C2 提示、选中、撤销栈', page, async () => {
      const ui = await uiState(page);
      const log = await statuses();
      observe(
        'C2-状态栏',
        log.map((entry) => [entry.text, entry.tone]),
      );
      expectThat(
        'C2',
        log.some((entry) => entry.text === '已在 5 页盖上骑缝章'),
        '状态栏提示“已在 5 页盖上骑缝章”',
        log.map((entry) => entry.text),
      );
      expectThat('C2', ui.currentPage === 0, '画布在第 1 页', ui.currentPage);
      expectThat(
        'C2',
        ui.selection.length === 1,
        '选中了一个对象（第 1 页上的那一条）',
        ui.selection,
      );
      const parts = await uiParts(page);
      const first = parts[0]?.parts[0];
      expectThat(
        'C2',
        first !== undefined && ui.selection[0] === first.id,
        '选中的就是第 1 页上的那一条',
        { selection: ui.selection, first: first?.id },
      );
      expectThat('C2', ui.version === versionBefore + 1, '文档只多了一版（一条命令）', {
        before: versionBefore,
        after: ui.version,
      });
      expectThat('C2', ui.dirty === true, '文档变成“有改动”', ui.dirty);
      const history = await engineHistory(page);
      observe('C2-撤销栈', history);
      expectThat(
        'C2',
        history.count === historyBefore.count + 1 &&
          history.labels.at(-1) === '盖骑缝章' &&
          history.current === history.count,
        '撤销栈多了一步“盖骑缝章”',
        history,
      );
    });

    let doc;
    await step('C3 引擎里的每一条', page, async () => {
      doc = await readDoc(page);
      observe('C3-各页分片数', partCounts(doc));
      const group = checkParts('C3', doc, {
        pages: [0, 1, 2, 3, 4],
        edge: 'right',
        stamp: STAMP,
        widthMm: 40,
        name: STAMP.name,
      });
      observe('C3-组', group);
      expectThat(
        'C3',
        typeof group === 'string' && /^[0-9a-f]{16}$/.test(group),
        'group 是 16 位十六进制',
        group,
      );
      const sample = doc.pages[0].parts[0];
      observe('C3-第1页那条', {
        bbox: sample?.bbox,
        box: sample?.box,
        seam: sample?.seam,
        name: sample?.name,
      });
      // 页面上原来的对象没动：每页只多了一个
      expectThat(
        'C3',
        doc.pages.every((entry, index) => entry.objects === original.pages[index].objects + 1),
        '每页的对象数比盖之前多 1，原来的对象都在',
        {
          before: original.pages.map((entry) => entry.objects),
          after: doc.pages.map((entry) => entry.objects),
        },
      );
    });

    await step('C4 渲染拼回印章', page, async () => {
      if (!doc) throw new Error('没有 C3 读出的文档状态');
      const result = await checkRendering(page, 'C4', doc, {
        pages: [0, 1, 2, 3, 4],
        edge: 'right',
        stamp: STAMP,
        shotName: 'c-composite',
      });
      observe('C4-各页差', result);
    });

    await step('C5 界面里的对象', page, async () => {
      if (!doc) throw new Error('没有 C3 读出的文档状态');
      // 每一页翻过去看，界面上列出来的分片和引擎里的一致
      for (let index = 0; index < 5; index++) {
        await goToPage(page, index);
        const entry = (await uiParts(page))[index];
        const part = entry.parts[0];
        const label = `C5 第 ${index + 1} 页`;
        expectThat(
          label,
          entry.parts.length === 1,
          '界面上这一页有一个骑缝章分片',
          entry.parts.length,
        );
        if (!part) continue;
        expectThat(
          label,
          part.image?.seam?.index === index + 1 && part.image.seam.count === 5,
          `界面里的 seam 是 ${index + 1}/5`,
          part.image?.seam,
        );
        const engine = doc.pages[index].parts[0].box;
        const ui = part.bbox;
        expectThat(
          label,
          near(ui.x, engine.x, 0.05) &&
            near(ui.y, engine.y, 0.05) &&
            near(ui.width, engine.width, 0.05) &&
            near(ui.height, engine.height, 0.05),
          '界面里的包围盒和引擎的一致（显示坐标）',
          {
            ui: [round2(ui.x), round2(ui.y), round2(ui.width), round2(ui.height)],
            engine: [
              round2(engine.x),
              round2(engine.y),
              round2(engine.width),
              round2(engine.height),
            ],
          },
        );
        expectThat(label, part.added === true, '界面里标成本次新加的', part.added);
      }
      await goToPage(page, 0);
    });

    await step('C6 画布：第 1 页和最后一页的边', page, async () => {
      if (!doc) throw new Error('没有 C3 读出的文档状态');
      // 选中时画布上有蓝色的控制点，有的压在页面边上，会混进“边外面有没有颜色”里：先取消选择
      await selectObjects(page, []);
      for (const [index, shotName] of [
        [0, 'c-canvas-first'],
        [4, 'c-canvas-last'],
        [2, 'c-canvas-middle'],
      ]) {
        const entry = doc.pages[index];
        const look = await canvasLook(page, index, entry.parts[0].box, {
          edge: 'right',
          pageWidth: entry.width,
          shotName,
        });
        observe(`C6-第${index + 1}页`, {
          hue: round1(look.hue),
          darkY: round2(look.darkY),
          inside: round2(look.insideFill),
          outside: look.outsideColored,
        });
        expectLook(`C6 第 ${index + 1} 页`, look, { hue: stripHue(index, 5, STAMP.width) });
      }
    });

    await step('C7 点一下选中', page, async () => {
      if (!doc) throw new Error('没有 C3 读出的文档状态');
      // 用真的鼠标点第 2 页上那一条的中心，选中的应该是它，名字是“骑缝章 2/5”
      await goToPage(page, 1);
      const part = doc.pages[1].parts[0];
      await viewPageAt(
        page,
        2,
        { x: part.box.x + part.box.width / 2, y: part.box.y + part.box.height / 2 },
        1,
      );
      const at = await pageToScreen(
        page,
        part.box.x + part.box.width / 2,
        part.box.y + part.box.height / 2,
        1,
      );
      await page.mouse.click(at.x, at.y);
      await parkMouse(page);
      const ui = await waitFor(
        '选中了点的那一条',
        async () => {
          const now = await uiState(page);
          return now.selection.length === 1 ? now : null;
        },
        5_000,
        25,
      );
      const parts = await uiParts(page);
      expectThat('C7', ui.selection[0] === parts[1].parts[0].id, '选中的是第 2 页上的那一条', {
        selection: ui.selection,
        expected: parts[1].parts[0].id,
      });
      await shot(page, 'c-window');
    });
  } finally {
    await stop(run, 'C');
  }
}

// ---------- 会话 D：左边、页码 2-4、距页面顶部 30 mm、JPEG、回车确定 ----------

async function sessionD() {
  const run = await start([FILES.five]);
  const { page } = run;
  const dialog = dialogOf(page);
  try {
    const statuses = await watchStatusTones(page);
    await makeJpeg(page);
    observe('D-JPEG', {
      bytes: JPEG.buffer.length,
      head: JPEG.buffer.subarray(0, 3).toString('hex'),
    });
    const original = await readDoc(page, { geometry: false });

    await step('D1 填好、回车盖章', page, async () => {
      await openDialog(page);
      await chooseFile(page, JPEG);
      await setRange(page, '2-4');
      await setEdge(page, 'left');
      await setWidth(page, '30');
      await setTop(page, '30');
      const state = await dialogState(page);
      observe('D1-对话框', {
        range: state.range,
        edge: state.edge,
        width: state.width,
        top: state.top,
        summary: state.summary,
        preview: state.preview,
        file: state.file,
      });
      expectThat(
        'D1',
        state.summary?.text === '共 3 页，每页一条，宽约 10.0 mm',
        '预览下面写“共 3 页，每页一条，宽约 10.0 mm”',
        state.summary,
      );
      expectThat(
        'D1',
        state.preview.strip?.edge === 'left' && state.preview.strip.hasImage,
        '预览里的条贴左边，是印章的那一段',
        state.preview.strip,
      );
      expectThat('D1', state.confirm.disabled === false, '“确定”可点', state.confirm);
      const previewBox = state.preview;
      const stripBox = previewBox.strip.box;
      const pageBox = previewBox.page;
      expectThat('D1', near(stripBox.x, pageBox.x, 1.5), '预览里条的左边贴着小页面的左边', {
        strip: stripBox.x,
        page: pageBox.x,
      });
      await dialog.screenshot({ path: join(shots, 'seam-seal-d-dialog.png') });
      // 在宽度框里按回车：和点“确定”一样
      await dialog.locator('input.mg-seam-number:not([aria-label])').press('Enter');
      try {
        await dialogGone(page, 30_000);
      } catch (error) {
        throw new Error(
          `宽度框里按回车，对话框没有关：${JSON.stringify((await dialogState(page))?.error)}`,
          { cause: error },
        );
      }
      await waitFor(
        '界面上列出新盖的条',
        async () => ((await uiState(page)).selection.length > 0 ? true : null),
        10_000,
        25,
      );
    });

    await step('D2 提示、选中', page, async () => {
      const ui = await uiState(page);
      const log = await statuses();
      expectThat(
        'D2',
        log.some((entry) => entry.text === '已在 3 页盖上骑缝章'),
        '状态栏提示“已在 3 页盖上骑缝章”',
        log.map((entry) => entry.text),
      );
      expectThat('D2', ui.currentPage === 1, '画布翻到第一个盖的页（第 2 页）', ui.currentPage);
      const parts = await uiParts(page);
      observe('D2-选中', { selection: ui.selection, current: ui.currentPage });
      expectThat(
        'D2',
        ui.selection.length === 1 && parts[1].parts[0]?.id === ui.selection[0],
        '选中的是第 2 页上的那一条',
        { selection: ui.selection, page2: parts[1].parts.map((p) => p.id) },
      );
    });

    let doc;
    await step('D3 引擎里的每一条', page, async () => {
      doc = await readDoc(page);
      observe('D3-各页分片数', partCounts(doc));
      checkParts('D3', doc, {
        pages: [1, 2, 3],
        edge: 'left',
        stamp: JPEG,
        widthMm: 30,
        topMm: 30,
        name: JPEG.name,
      });
      expectThat(
        'D3',
        doc.pages.every(
          (entry, index) =>
            entry.objects === original.pages[index].objects + partCounts(doc)[index],
        ),
        '没盖的页（第 1、5 页）对象数不变',
        doc.pages.map((entry) => entry.objects),
      );
      const parts = allParts(doc);
      // 左边：第 2 页（分片 1）拿印章最右边的一条，第 4 页（分片 3）拿最左边的一条
      expectThat(
        'D3',
        parts.map((p) => p.seam.index).join() === '1,2,3',
        'seam.index 按页的先后是 1、2、3（和盖在哪边无关）',
        parts.map((p) => p.seam.index),
      );
      const tops = parts.map((p) => round2(p.box.y));
      expectThat('D3', new Set(tops).size === 1, '三页上的条离页面顶边一样远', tops);
    });

    await step('D4 渲染拼回印章', page, async () => {
      if (!doc) throw new Error('没有 D3 读出的文档状态');
      const result = await checkRendering(page, 'D4', doc, {
        pages: [1, 2, 3],
        edge: 'left',
        stamp: JPEG,
        shotName: 'd-composite',
        tolerance: 16,
      });
      observe('D4-各页差', result);
    });

    await step('D5 画布：左边的条', page, async () => {
      if (!doc) throw new Error('没有 D3 读出的文档状态');
      await selectObjects(page, []);
      // 第 2 页拿最右边一条（印章的第 3 条）、第 4 页拿最左边一条（第 1 条）
      for (const [index, strip, shotName] of [
        [1, 2, 'd-canvas-first'],
        [3, 0, 'd-canvas-last'],
      ]) {
        const entry = doc.pages[index];
        const look = await canvasLook(page, index, entry.parts[0].box, {
          edge: 'left',
          pageWidth: entry.width,
          shotName,
        });
        observe(`D5-第${index + 1}页`, {
          hue: round1(look.hue),
          darkY: round2(look.darkY),
          inside: round2(look.insideFill),
          outside: look.outsideColored,
        });
        expectLook(`D5 第 ${index + 1} 页`, look, {
          hue: stripHue(strip, 3, JPEG.width),
          hueTolerance: 12,
        });
      }
      await shot(page, 'd-window');
    });
  } finally {
    await stop(run, 'D');
  }
}

// ---------- 会话 E：从印章库选 ----------

const libraryButton = (page) => page.getByRole('button', { name: '印章库', exact: true });

async function importIntoLibrary(page, libraryDialog, file) {
  const chooser = page.waitForEvent('filechooser');
  await libraryDialog.getByRole('button', { name: '导入图片…', exact: true }).click();
  await (await chooser).setFiles({ name: file.name, mimeType: file.mime, buffer: file.buffer });
}

async function sessionE() {
  const run = await start([FILES.five]);
  const { page } = run;
  const dialog = dialogOf(page);
  try {
    await step('E1 印章库是空的', page, async () => {
      await openDialog(page);
      const state = await dialogState(page);
      expectThat(
        'E1',
        state.library.entries.length === 0 && state.library.notes.includes(TEXT.libraryEmpty),
        `印章库里没有印章时写“${TEXT.libraryEmpty}”`,
        state.library,
      );
      expectThat(
        'E1',
        state.file.button === '从文件选…',
        '“从文件选…”按钮还在，能从文件选',
        state.file.button,
      );
      await clickCancel(page);
      await dialogGone(page);
    });

    await step('E2 往库里导入', page, async () => {
      await libraryButton(page).click();
      const library = page.getByRole('dialog', { name: '印章库', exact: true });
      await library.getByText('正在读取印章库…').waitFor({ state: 'hidden' });
      await importIntoLibrary(page, library, STAMP);
      await library.getByRole('button', { name: STAMP.name, exact: true }).waitFor();
      // 签名页签里也导一张：骑缝章对话框里只列印章，不该出现签名
      await library.getByRole('button', { name: '签名', exact: true }).click();
      await importIntoLibrary(page, library, { ...RED, name: '库里的签名.png' });
      await library.getByRole('button', { name: '库里的签名.png', exact: true }).waitFor();
      await library.getByRole('button', { name: '印章', exact: true }).click();
      await shot(page, 'e-library', null);
      await library.getByRole('button', { name: '关闭', exact: true }).click();
      await library.waitFor({ state: 'hidden' });
    });

    await step('E3 对话框里选库里的印章', page, async () => {
      await openDialog(page);
      const state = await dialogState(page);
      observe('E3-库', state.library);
      expectThat(
        'E3',
        state.library.entries.length === 1 && state.library.entries[0].name === STAMP.name,
        '库里列出一枚印章（不列签名）',
        state.library.entries,
      );
      expectThat(
        'E3',
        state.library.entries[0]?.thumb === true && state.library.entries[0].pressed === 'false',
        '它有缩略图、没被按下',
        state.library.entries[0],
      );
      expectThat(
        'E3',
        !state.library.notes.includes(TEXT.libraryEmpty),
        '不再写“印章库里还没有印章”',
        state.library.notes,
      );
      expectThat(
        'E3',
        state.confirm.disabled === true && state.confirm.title === TEXT.needStamp,
        '没选之前“确定”是灰的',
        state.confirm,
      );
      await dialog.locator('ul.mg-seam-library button.mg-seam-stamp').first().click();
      // 读的时候这一枚就已经是“按下”的了：等读完，预览里画出印章
      await waitFor(
        '库里的印章读完',
        async () => {
          const now = await dialogState(page);
          return now.library.entries[0].pressed === 'true' && now.preview.strip?.hasImage
            ? now
            : null;
        },
        5_000,
        25,
      );
      const picked = await dialogState(page);
      expectThat(
        'E3',
        picked.confirm.disabled === false && picked.preview.strip?.hasImage === true,
        '选上之后“确定”可点，预览里画出印章',
        { confirm: picked.confirm, preview: picked.preview.strip },
      );
      expectThat('E3', picked.file.name === null, '从库里选的，文件名那一栏是空的', picked.file);
      await dialog.screenshot({ path: join(shots, 'seam-seal-e-dialog.png') });
      // 再从文件选一张：库里的那一枚不再是选中的
      await chooseFile(page, TINY);
      const switched = await dialogState(page);
      expectThat(
        'E3',
        switched.library.entries[0].pressed === 'false' && switched.file.name === TINY.name,
        '再从文件选一张，库里那枚就没被选中了，文件名显示出来',
        { library: switched.library.entries[0], file: switched.file.name },
      );
      // 回到库里的
      await dialog.locator('ul.mg-seam-library button.mg-seam-stamp').first().click();
      await waitFor(
        '库里的印章又读完',
        async () => {
          const now = await dialogState(page);
          return now.library.entries[0].pressed === 'true' && now.file.name === null ? now : null;
        },
        5_000,
        25,
      );
      const back = await dialogState(page);
      expectThat('E3', back.file.name === null, '选回库里的，文件名那一栏又空了', back.file);
    });

    await step('E4 用库里的印章盖章', page, async () => {
      await stampNow(page);
      await waitFor(
        '界面上列出新盖的条',
        async () => ((await uiState(page)).selection.length > 0 ? true : null),
        10_000,
        25,
      );
      const doc = await readDoc(page);
      checkParts('E4', doc, {
        pages: [0, 1, 2, 3, 4],
        edge: 'right',
        stamp: STAMP,
        widthMm: 40,
        name: STAMP.name,
      });
      const result = await checkRendering(page, 'E4', doc, {
        pages: [0, 1, 2, 3, 4],
        edge: 'right',
        stamp: STAMP,
        shotName: 'e-composite',
      });
      observe('E4-各页差', result);
    });
  } finally {
    await stop(run, 'E');
  }
}

// ---------- 会话 F：转过方向的页、可见区域不从原点开始的页、大小不一的页 ----------

/** 界面里把第 `index` 页（从 0 数）顺时针转 `times` 个 90°：页面面板里点一下选中它，再点菜单“页面 > 顺时针旋转 90°”。 */
async function rotateInUi(page, index, times) {
  await showTab(page, '页面');
  const rows = page.locator('.mg-pages [role="option"]');
  for (let turn = 0; turn < times; turn++) {
    await rows.nth(index).click();
    const version = (await uiState(page)).version;
    await menuItem(page, '页面', '顺时针旋转 90°');
    await editSettled(page, version + 1, `旋转第 ${index + 1} 页`);
  }
}

/** 界面（已经载入对象的页）里分片的包围盒和引擎的（换成显示坐标）逐页比对。 */
async function expectUiMatchesEngine(page, label, doc, pages) {
  for (const index of pages) {
    await goToPage(page, index);
    // 这一页的对象是翻到才载入的：等分片列出来
    await waitFor(
      `界面里第 ${index + 1} 页的分片列出来`,
      async () => ((await uiParts(page))[index].parts.length > 0 ? true : null),
      5_000,
      25,
    ).catch(() => undefined);
    const entry = (await uiParts(page))[index];
    const part = entry.parts[0];
    const engine = doc.pages[index].parts[0]?.box;
    if (!part || !engine) {
      expectThat(
        `${label} 第 ${index + 1} 页`,
        Boolean(part && engine),
        '界面和引擎里这一页都有分片',
        { ui: part?.id ?? null, engine: engine ?? null },
      );
      continue;
    }
    const ui = part.bbox;
    expectThat(
      `${label} 第 ${index + 1} 页`,
      near(ui.x, engine.x, 0.1) &&
        near(ui.y, engine.y, 0.1) &&
        near(ui.width, engine.width, 0.1) &&
        near(ui.height, engine.height, 0.1),
      '界面里的包围盒和照 /Rotate 与可见区域算出来的一致',
      {
        ui: [round2(ui.x), round2(ui.y), round2(ui.width), round2(ui.height)],
        engine: [round2(engine.x), round2(engine.y), round2(engine.width), round2(engine.height)],
      },
    );
  }
}

async function sessionF() {
  const run = await start([FILES.mixed, FILES.five]);
  const { page } = run;
  const dialog = dialogOf(page);
  try {
    let mixed;
    await step('F1 各种页：对话框按显示出来的尺寸算', page, async () => {
      await activateDocument(page, FILE_NAME.mixed);
      await openDialog(page);
      await chooseFile(page, TALL);
      await setRange(page, '1-4');
      await setWidth(page, '20');
      const state = await dialogState(page);
      const text = rowProblems(state, '位置');
      observe('F1-太高', text);
      // 1–4 页显示出来的高：595、420（/Rotate 90 的 420×595）、420、380（裁剪后又转了 270°）：最矮的是第 4 页，134.1 mm
      expectThat(
        'F1',
        text.length === 1 &&
          text[0].includes('第 4 页') &&
          text[0].includes('134.1') &&
          text[0].includes('200.0'),
        '印章高 200.0 mm 比最矮的第 4 页（显示高 134.1 mm）还高：看的是转过之后、裁剪之后的显示尺寸',
        text,
      );
      await clickCancel(page);
      await dialogGone(page);
    });

    await step('F2 各种页：盖章', page, async () => {
      await openDialog(page);
      await chooseFile(page, STAMP310);
      const state = await dialogState(page);
      expectThat(
        'F2',
        state.range.allLabel === '全部页（共 6 页）',
        '全部页写“共 6 页”',
        state.range.allLabel,
      );
      await dialog.screenshot({ path: join(shots, 'seam-seal-f-dialog.png') });
      await stampNow(page);
      await waitFor(
        '界面上列出新盖的条',
        async () => ((await uiState(page)).selection.length > 0 ? true : null),
        10_000,
        25,
      );
      mixed = await readDoc(page);
      observe(
        'F2-各页',
        mixed.pages.map((entry) => ({
          显示: [round2(entry.width), round2(entry.height)],
          rotate: entry.rotate,
          cropBox: entry.cropBox,
          条: entry.parts[0] && {
            box: [
              entry.parts[0].box.x,
              entry.parts[0].box.y,
              entry.parts[0].box.width,
              entry.parts[0].box.height,
            ].map(round2),
            bbox: entry.parts[0].bbox.map(round2),
          },
        })),
      );
      expectThat(
        'F2',
        mixed.pages.map((entry) => `${entry.rotate}`).join() === '0,90,180,270,0,0',
        '各页的 /Rotate 是 0、90、180、270、0、0（脚本造的文件）',
        mixed.pages.map((entry) => entry.rotate),
      );
      expectThat(
        'F2',
        mixed.pages.map((entry) => `${round2(entry.width)}x${round2(entry.height)}`).join() ===
          '420x595,595x420,595x420,550x380,300x300,612x792',
        '各页显示出来的大小是 420×595、595×420、595×420、550×380、300×300、612×792',
        mixed.pages.map((entry) => `${round2(entry.width)}x${round2(entry.height)}`),
      );
      checkParts('F2', mixed, {
        pages: [0, 1, 2, 3, 4, 5],
        edge: 'right',
        stamp: STAMP310,
        widthMm: 40,
        name: STAMP310.name,
        tolerance: 0.6,
      });
    });

    await step('F3 各种页：渲染拼回印章', page, async () => {
      if (!mixed) throw new Error('没有 F2 读出的文档状态');
      const result = await checkRendering(page, 'F3', mixed, {
        pages: [0, 1, 2, 3, 4, 5],
        edge: 'right',
        stamp: STAMP310,
        shotName: 'f-composite',
      });
      observe('F3-各页差', result);
    });

    await step('F4 各种页：界面里的位置', page, async () => {
      if (!mixed) throw new Error('没有 F2 读出的文档状态');
      await expectUiMatchesEngine(page, 'F4', mixed, [0, 1, 2, 3, 4, 5]);
    });

    await step('F5 各种页：画布上看边', page, async () => {
      if (!mixed) throw new Error('没有 F2 读出的文档状态');
      await selectObjects(page, []);
      for (const index of [1, 2, 3]) {
        const entry = mixed.pages[index];
        const look = await canvasLook(page, index, entry.parts[0].box, {
          edge: 'right',
          pageWidth: entry.width,
          zoom: 1.5,
          shotName: `f-canvas-${index + 1}`,
        });
        observe(`F5-第${index + 1}页`, {
          hue: round1(look.hue),
          darkY: round2(look.darkY),
          inside: round2(look.insideFill),
          outside: look.outsideColored,
        });
        expectLook(`F5 第 ${index + 1} 页（/Rotate ${entry.rotate}）`, look, {
          hue: stripHue(index, 6, STAMP310.width),
        });
      }
    });

    await step('F6 界面里转的页：转了再盖', page, async () => {
      await activateDocument(page, FILE_NAME.five);
      await rotateInUi(page, 1, 1);
      await rotateInUi(page, 2, 2);
      await rotateInUi(page, 3, 3);
      const rotated = await readDoc(page);
      observe(
        'F6-转之后',
        rotated.pages.map((entry) => [entry.rotate, round2(entry.width), round2(entry.height)]),
      );
      expectThat(
        'F6',
        rotated.pages.map((entry) => entry.rotate).join() === '0,90,180,270,0',
        '界面里转完，各页 /Rotate 是 0、90、180、270、0',
        rotated.pages.map((entry) => entry.rotate),
      );
      await openDialog(page);
      await chooseFile(page, STAMP);
      await setEdge(page, 'left');
      await setTop(page, '30');
      await stampNow(page);
      await waitFor(
        '界面上列出新盖的条',
        async () => ((await uiState(page)).selection.length > 0 ? true : null),
        10_000,
        25,
      );
      const doc = await readDoc(page);
      checkParts('F6', doc, {
        pages: [0, 1, 2, 3, 4],
        edge: 'left',
        stamp: STAMP,
        widthMm: 40,
        topMm: 30,
        name: STAMP.name,
        tolerance: 0.6,
      });
      const result = await checkRendering(page, 'F6', doc, {
        pages: [0, 1, 2, 3, 4],
        edge: 'left',
        stamp: STAMP,
        shotName: 'f-composite-ui-rotated',
      });
      observe('F6-各页差', result);
      await expectUiMatchesEngine(page, 'F6', doc, [0, 1, 2, 3, 4]);
      await selectObjects(page, []);
      await goToPage(page, 1);
      await shot(page, 'f-ui-rotated');
    });
  } finally {
    await stop(run, 'F');
  }
}

// ---------- 盖章、读面板的小工具 ----------

/** 打开对话框、选印章文件、按需填、盖章，等界面上列出新盖的条（选中的那一条）。返回用时（毫秒）。 */
async function stampViaDialog(
  page,
  stamp,
  { range = null, edge = 'right', width = 40, top = null } = {},
) {
  // 先清空选区：盖完之后选中第一个盖的页上的那一条，“选区不空了”就是盖完的信号
  await selectObjects(page, []);
  await openDialog(page);
  await chooseFile(page, stamp);
  if (range !== null) await setRange(page, range);
  if (edge !== 'right') await setEdge(page, edge);
  if (width !== 40) await setWidth(page, width);
  if (top !== null) await setTop(page, top);
  const took = await stampNow(page);
  await waitFor(
    '界面上列出新盖的条',
    async () => ((await uiState(page)).selection.length > 0 ? true : null),
    30_000,
    25,
  );
  return took;
}

/** 图层面板里现在列出的行：名字、是不是选中的（从上到下）。 */
function layerRows(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.mg-layers-panel li.mg-layer-row')].map((row) => ({
      name: row.querySelector('.mg-layer-name')?.textContent ?? null,
      selected: row.querySelector('button.mg-layer')?.getAttribute('aria-pressed') === 'true',
      className: row.className,
      toggles: [...row.querySelectorAll('.mg-layer-toggle')].map((button) =>
        button.getAttribute('aria-label'),
      ),
    })),
  );
}

/** 属性面板现在的样子：名字、副标题、不透明度框、变换里的数。 */
function propertiesState(page) {
  return page.evaluate(() => {
    const text = (selector) => document.querySelector(selector)?.textContent?.trim() ?? null;
    const opacity = document.querySelector('#mg-image-opacity');
    return {
      name: text('h2.mg-props-name'),
      meta: text('.mg-props-meta'),
      opacity: opacity
        ? {
            value: opacity.value,
            disabled: opacity.disabled,
            bad: opacity.classList.contains('mg-bad'),
          }
        : null,
      empty: text('.mg-props-empty') ?? text('.mg-empty'),
    };
  });
}

/** 一页渲染出来，量 `box`（显示坐标）里的平均颜色。 */
async function meanInBox(page, doc, index, box, inset = 2) {
  const entry = doc.pages[index];
  const thumb = await renderPage(page, doc.docId, entry.pageId);
  const sx = thumb.width / entry.width;
  const sy = thumb.height / entry.height;
  return meanColor(page, thumb.png, {
    x: box.x * sx + inset,
    y: box.y * sy + inset,
    width: box.width * sx - 2 * inset,
    height: box.height * sy - 2 * inset,
  });
}

/** 历史记录面板里列出的步骤，从上（最新）到下：名字、是不是现在这一步、是不是撤销了的。 */
function historyRows(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('ol.mg-history > li > .mg-history-step')].map((step) => ({
      label: step.querySelector('.mg-history-label')?.textContent ?? null,
      current: step.classList.contains('mg-on'),
      undone: step.classList.contains('mg-undone'),
    })),
  );
}

// ---------- 会话 G：图层、属性、不透明度、移动、正片叠底 ----------

async function sessionG() {
  const run = await start([FILES.five, FILES.blend]);
  const { page } = run;
  try {
    await activateDocument(page, FILE_NAME.five);
    await step('G0 盖章', page, async () => {
      await stampViaDialog(page, STAMP);
    });

    await step('G1 图层面板', page, async () => {
      await selectObjects(page, []);
      await goToPage(page, 1);
      await showTab(page, '图层');
      const rows = await layerRows(page);
      observe(
        'G1-图层',
        rows.map((row) => row.name),
      );
      expectThat(
        'G1',
        rows.length === 5 && rows[0].name === '骑缝章 2/5',
        '第 2 页的图层列表有 5 行，最上面一行叫“骑缝章 2/5”',
        rows.map((row) => row.name),
      );
      expectThat(
        'G1',
        rows.slice(1).every((row) => !row.name?.includes('骑缝章')),
        '其余的行是页面原来的对象',
        rows.map((row) => row.name),
      );
      expectThat(
        'G1',
        rows[0].toggles.some((label) => label?.includes('骑缝章 2/5')),
        '眼睛、锁的按钮名字里用的也是“骑缝章 2/5”',
        rows[0].toggles,
      );
      const search = page.locator('.mg-layers-panel .mg-panel-search-input');
      await search.fill('骑缝章');
      const byName = await layerRows(page);
      expectThat(
        'G1 筛选',
        byName.length === 1 && byName[0].name === '骑缝章 2/5',
        '图层筛选框里写“骑缝章”，只剩这一条',
        byName.map((row) => row.name),
      );
      await search.fill('2/5');
      const byNumber = await layerRows(page);
      // 页面上原来写着“2/5”的那行字按内容也筛得到
      expectThat(
        'G1 筛选',
        byNumber[0]?.name === '骑缝章 2/5' && byNumber.every((row) => row.name?.includes('2/5')),
        '写“2/5”也能筛到',
        byNumber.map((row) => row.name),
      );
      await search.fill('3/5');
      const other = await layerRows(page);
      expectThat(
        'G1 筛选',
        other.length === 0,
        '写“3/5”：这一页没有，一行也没有',
        other.map((row) => row.name),
      );
      await search.fill('');
      await page
        .locator('.mg-layers-panel')
        .screenshot({ path: join(shots, 'seam-seal-g-layers.png') });
    });

    await step('G2 点图层行选中、属性面板', page, async () => {
      await page
        .locator('.mg-layers-panel li.mg-layer-row', { hasText: '骑缝章 2/5' })
        .locator('button.mg-layer')
        .click();
      const ui = await waitFor(
        '选中了这一条',
        async () => {
          const now = await uiState(page);
          return now.selection.length === 1 ? now : null;
        },
        5_000,
        25,
      );
      const parts = await uiParts(page);
      expectThat('G2', ui.selection[0] === parts[1].parts[0].id, '点图层行选中的是第 2 页的分片', {
        selection: ui.selection,
        expected: parts[1].parts[0].id,
      });
      await showTab(page, '属性');
      const props = await propertiesState(page);
      observe('G2-属性', props);
      expectThat('G2', props.name === '骑缝章 2/5', '属性面板的名字是“骑缝章 2/5”', props.name);
      expectThat(
        'G2',
        props.meta?.includes('图像') && props.meta.includes('第 2 页'),
        '副标题写“图像 · 第 2 页”',
        props.meta,
      );
      expectThat(
        'G2',
        props.opacity?.value === '95' && props.opacity.disabled === false,
        '不透明度框是 95、可以改',
        props.opacity,
      );
      await page
        .locator('.dv-groupview', { has: page.locator('#mg-image-opacity') })
        .first()
        .screenshot({ path: join(shots, 'seam-seal-g-properties.png') })
        .catch(() => shot(page, 'g-properties'));
    });

    await step('G3 改不透明度', page, async () => {
      const before = await readDoc(page);
      const groupBefore = before.pages[1].parts[0].seam;
      // 改之前先渲染量一次颜色
      const darker = await meanInBox(page, before, 1, before.pages[1].parts[0].box);
      const version = (await uiState(page)).version;
      const input = page.locator('#mg-image-opacity');
      await input.fill('60');
      await input.press('Enter');
      await editSettled(page, version + 1, '改不透明度');
      const after = await readDoc(page);
      const opacities = after.pages.map((entry) => entry.parts[0]?.opacity);
      observe('G3-各页不透明度', opacities);
      expectThat(
        'G3',
        near(opacities[1], 0.6, 0.001),
        '第 2 页这一条的不透明度改成 0.6',
        opacities[1],
      );
      expectThat(
        'G3',
        [0, 2, 3, 4].every((index) => near(opacities[index], 0.95, 0.001)),
        '别的页的分片不变，还是 0.95',
        opacities,
      );
      expectThat(
        'G3',
        JSON.stringify(after.pages[1].parts[0].seam) === JSON.stringify(groupBefore) &&
          after.pages[1].parts[0].kind === 'seal',
        '改完 seam（组、第几条、共几条）和 kind 都还在',
        {
          before: groupBefore,
          after: after.pages[1].parts[0].seam,
          kind: after.pages[1].parts[0].kind,
        },
      );
      expectThat(
        'G3',
        after.pages[1].parts[0].id === before.pages[1].parts[0].id,
        '还是同一个对象（id 没变）',
        { before: before.pages[1].parts[0].id, after: after.pages[1].parts[0].id },
      );
      const props = await propertiesState(page);
      expectThat(
        'G3',
        props.name === '骑缝章 2/5' && props.opacity?.value === '60',
        '属性面板还是“骑缝章 2/5”，不透明度显示 60',
        props,
      );
      // 渲染变浅：白纸上盖，结果 = (1-α)·255 + α·图；α 从 0.95 到 0.6，“离白色的距离”缩到 0.6/0.95
      const lighter = await meanInBox(page, after, 1, after.pages[1].parts[0].box);
      observe('G3-平均色', { 前: darker.map(round1), 后: lighter.map(round1) });
      const ratios = [0, 1, 2].map((c) => (255 - lighter[c]) / Math.max(1, 255 - darker[c]));
      expectThat(
        'G3',
        ratios.every((ratio, c) =>
          255 - darker[c] < 20 ? true : Math.abs(ratio - 0.6 / 0.95) < 0.1,
        ),
        `渲染出来离白色的距离缩到 ${round2(0.6 / 0.95)} 倍`,
        ratios.map(round2),
      );
      // 超出范围的写法不生效：20 低于 30
      const versionNow = (await uiState(page)).version;
      await input.fill('20');
      await input.press('Enter');
      await sleep(300);
      const bad = await propertiesState(page);
      expectThat(
        'G3 越界',
        (await uiState(page)).version === versionNow && bad.opacity?.bad === true,
        '写 20（低于 30）不生效，框标成无效',
        { version: (await uiState(page)).version, expected: versionNow, bad: bad.opacity },
      );
      await input.press('Escape');
      await sleep(100);
    });

    await step('G4 移动', page, async () => {
      const before = await readDoc(page);
      const partBefore = before.pages[1].parts[0];
      await blurFocus(page);
      const version = (await uiState(page)).version;
      await page.keyboard.press('Shift+ArrowLeft');
      await editSettled(page, version + 1, '按键移动');
      const after = await readDoc(page);
      const partAfter = after.pages[1].parts[0];
      observe('G4-移动', { 前: partBefore.box, 后: partAfter.box });
      expectThat(
        'G4',
        partAfter && partAfter.box.x < partBefore.box.x - 0.5,
        '按 Shift+← 后这一条往左挪了',
        { before: round2(partBefore.box.x), after: partAfter && round2(partAfter.box.x) },
      );
      expectThat(
        'G4',
        partAfter &&
          partAfter.id === partBefore.id &&
          JSON.stringify(partAfter.seam) === JSON.stringify(partBefore.seam),
        '挪完 seam 和对象 id 都还在',
        { before: partBefore.seam, after: partAfter?.seam },
      );
      expectThat(
        'G4',
        partAfter &&
          near(partAfter.box.width, partBefore.box.width, 0.05) &&
          near(partAfter.box.y, partBefore.box.y, 0.05),
        '大小和纵向位置不变',
        {
          before: [round2(partBefore.box.width), round2(partBefore.box.y)],
          after: partAfter && [round2(partAfter.box.width), round2(partAfter.box.y)],
        },
      );
      const rows = await layerRows(page);
      expectThat(
        'G4',
        rows[0]?.name === '骑缝章 2/5',
        '图层里还叫“骑缝章 2/5”',
        rows.map((row) => row.name),
      );
      const props = await propertiesState(page);
      expectThat('G4', props.name === '骑缝章 2/5', '属性面板里还叫“骑缝章 2/5”', props.name);
      // 删之前的“每个分片是同一个组”也还成立
      const groups = new Set(allParts(after).map((part) => part.seam.group));
      expectThat('G4', groups.size === 1, '各页的分片仍是同一个组', [...groups]);
    });

    await step('G5 正片叠底', page, async () => {
      await activateDocument(page, FILE_NAME.blend);
      await stampViaDialog(page, RED);
      const blend = await readDoc(page);
      checkParts('G5', blend, {
        pages: [0, 1],
        edge: 'right',
        stamp: RED,
        widthMm: 40,
        name: RED.name,
      });
      const onGray = await meanInBox(page, blend, 0, blend.pages[0].parts[0].box);
      const onWhite = await meanInBox(page, blend, 1, blend.pages[1].parts[0].box);
      observe('G5-平均色', { 灰底上: onGray.map(round1), 白底上: onWhite.map(round1) });
      // 灰 128 的底上正片叠底红色（255,0,0）：R 还是 128 上下，G、B 接近 0；要是普通叠放，R 会接近 249
      expectThat(
        'G5',
        Math.abs(onGray[0] - 128) < 12 && onGray[1] < 20 && onGray[2] < 20,
        '盖在灰底（128）上是正片叠底：R 约 128、G、B 接近 0',
        onGray.map(round1),
      );
      expectThat(
        'G5',
        Math.abs(onWhite[0] - 255) < 8 && onWhite[1] < 25 && onWhite[2] < 25,
        '盖在白纸上是纯红（95% 的不透明度：约 255、13、13）',
        onWhite.map(round1),
      );
      await selectObjects(page, []);
      await goToPage(page, 0);
      await shot(page, 'g-blend');
    });
  } finally {
    await stop(run, 'G');
  }
}

// ---------- 会话 H：撤销和重做 ----------

async function sessionH() {
  const run = await start([FILES.five]);
  const { page } = run;
  try {
    let stamped;
    await step('H1 盖章，历史记录里一步', page, async () => {
      await stampViaDialog(page, STAMP);
      stamped = await readDoc(page);
      await showTab(page, '历史记录');
      const rows = await historyRows(page);
      observe('H1-历史记录', rows);
      expectThat(
        'H1',
        rows.length === 2 &&
          rows[0].label === '盖骑缝章' &&
          rows[0].current &&
          rows[1].label === '打开文档',
        '历史记录面板里是“盖骑缝章”（现在这一步）和“打开文档”两行',
        rows,
      );
      await page
        .locator('.mg-history')
        .screenshot({ path: join(shots, 'seam-seal-h-history.png') });
    });

    await step('H2 撤销', page, async () => {
      const version = await undoRedo(page, 'Control+z', '撤销盖章');
      const doc = await readDoc(page);
      observe('H2-撤销后各页分片数', partCounts(doc));
      expectThat(
        'H2',
        partCounts(doc).every((n) => n === 0),
        '撤销一次，5 页上的分片全没了',
        partCounts(doc),
      );
      const ui = await uiState(page);
      expectThat('H2', ui.selection.length === 0, '选中的那一条没了之后，选区清空', ui.selection);
      const history = await engineHistory(page);
      expectThat(
        'H2',
        history.count === 1 && history.current === 0,
        '撤销栈：一步，现在在第 0 步（可以重做）',
        history,
      );
      // 界面里每一页都不再有分片
      for (let index = 0; index < 5; index++) {
        await goToPage(page, index);
        const entry = (await uiParts(page))[index];
        expectThat(
          `H2 第 ${index + 1} 页`,
          entry.parts.length === 0,
          '界面里这一页没有分片',
          entry.parts.length,
        );
      }
      const rows = await historyRows(page);
      expectThat(
        'H2',
        rows[0]?.label === '盖骑缝章' && rows[0].undone === true,
        '历史记录面板里“盖骑缝章”变成已撤销',
        rows,
      );
      observe('H2-版本', version);
    });

    await step('H3 重做', page, async () => {
      await undoRedo(page, 'Control+Shift+z', '重做盖章');
      const doc = await readDoc(page);
      observe('H3-重做后各页分片数', partCounts(doc));
      expectThat(
        'H3',
        partCounts(doc).every((n) => n === 1),
        '重做一次，5 页上的分片都回来了',
        partCounts(doc),
      );
      const group = checkParts('H3', doc, {
        pages: [0, 1, 2, 3, 4],
        edge: 'right',
        stamp: STAMP,
        widthMm: 40,
        name: STAMP.name,
      });
      expectThat('H3', group === stamped.pages[0].parts[0].seam.group, '回来的还是原来那一组', {
        before: stamped.pages[0].parts[0].seam.group,
        after: group,
      });
      const result = await checkRendering(page, 'H3', doc, {
        pages: [0, 1, 2, 3, 4],
        edge: 'right',
        stamp: STAMP,
        shotName: 'h-composite',
      });
      observe('H3-各页差', result);
      for (let index = 0; index < 5; index++) {
        await goToPage(page, index);
        await waitFor(
          `界面里第 ${index + 1} 页的分片回来`,
          async () => ((await uiParts(page))[index].parts.length === 1 ? true : null),
          5_000,
          25,
        ).catch(() => undefined);
        const entry = (await uiParts(page))[index];
        expectThat(
          `H3 第 ${index + 1} 页`,
          entry.parts.length === 1,
          '界面里这一页的分片回来了',
          entry.parts.length,
        );
      }
    });

    await step('H4 在历史记录面板里点', page, async () => {
      await showTab(page, '历史记录');
      const rows = await historyRows(page);
      const opened = page.locator('ol.mg-history > li > .mg-history-step', { hasText: '打开' });
      const version = (await uiState(page)).version;
      await opened.click();
      await editSettled(page, version + 1, '跳到“打开”');
      const none = await readDoc(page);
      expectThat(
        'H4',
        partCounts(none).every((n) => n === 0),
        '点“打开”这一步，分片全没了',
        partCounts(none),
      );
      await page.locator('ol.mg-history > li > .mg-history-step', { hasText: '盖骑缝章' }).click();
      await editSettled(page, version + 2, '跳回“盖骑缝章”');
      const back = await readDoc(page);
      expectThat(
        'H4',
        partCounts(back).every((n) => n === 1),
        '点“盖骑缝章”，分片又全回来了',
        partCounts(back),
      );
      observe('H4-面板', rows);
    });
  } finally {
    await stop(run, 'H');
  }
}

// ---------- 会话 I：删除 ----------

/** 删除确认框现在的样子（没有开着的返回 null）。 */
function confirmState(page) {
  return page.evaluate((selector) => {
    const backdrop = document.querySelector(selector);
    if (!backdrop) return null;
    const box = backdrop.querySelector('.mg-dialog');
    const rect = box.getBoundingClientRect();
    const message = backdrop.querySelector('.mg-notice-message');
    const active = document.activeElement;
    return {
      count: document.querySelectorAll(selector).length,
      title: backdrop.querySelector('.mg-dialog-title')?.textContent ?? null,
      message: message?.textContent ?? null,
      buttons: [...backdrop.querySelectorAll('.mg-dialog-actions button')].map((button) => ({
        text: button.textContent,
        className: button.className,
        focused: button === active,
      })),
      modal: backdrop.getAttribute('aria-modal'),
      box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      messageClipped: message
        ? message.scrollWidth > message.clientWidth + 1 ||
          message.scrollHeight > message.clientHeight + 1
        : null,
      focus: active
        ? `${active.tagName.toLowerCase()}.${String(active.className).split(' ')[0]}`
        : null,
    };
  }, CONFIRM);
}

const waitConfirm = (page) => page.locator(CONFIRM).waitFor({ state: 'visible', timeout: 5_000 });
const confirmGone = (page) => page.locator(CONFIRM).waitFor({ state: 'detached', timeout: 5_000 });

/** Delete 键（先让焦点离开输入框）。 */
async function pressDelete(page) {
  await blurFocus(page);
  await page.keyboard.press('Delete');
}

/** 每页上分片的个数（界面里已经载入对象的页）。 */
async function uiPartCounts(page) {
  return (await uiParts(page)).map((entry) => entry.parts.length);
}

/** 翻遍各页，让界面把每一页的对象都载入。 */
async function visitAllPages(page, count) {
  for (let index = 0; index < count; index++) await goToPage(page, index);
  await goToPage(page, 0);
}

/**
 * 在页面里装一个观察器：从点“全部删除”（点击事件冒泡到页面）那一刻起，记下各页的分片是什么时候在界面里消失的
 * （毫秒）。只看装的时候有分片的页。
 */
async function installVanishWatch(page) {
  await page.evaluate(() => {
    window.__vanish?.unsubscribe?.();
    const store = window.__magpdf.store;
    const counts = () => {
      const state = store.getState();
      const doc = state.documents[state.activeDocumentId];
      return doc
        ? doc.snapshot.pages.map((p) => p.objects.filter((o) => o.image?.seam).length)
        : [];
    };
    const watch = { t0: null, before: counts(), gone: {}, selectionClearedAt: null };
    document.addEventListener(
      'click',
      () => {
        if (watch.t0 === null) watch.t0 = performance.now();
      },
      { capture: true },
    );
    watch.unsubscribe = store.subscribe((state) => {
      if (watch.t0 === null) return;
      const now = counts();
      now.forEach((n, index) => {
        if (n === 0 && watch.before[index] > 0 && watch.gone[index] === undefined) {
          watch.gone[index] = Math.round(performance.now() - watch.t0);
        }
      });
      const doc = state.documents[state.activeDocumentId];
      if (watch.selectionClearedAt === null && doc && doc.selection.length === 0) {
        watch.selectionClearedAt = Math.round(performance.now() - watch.t0);
      }
    });
    window.__vanish = watch;
  });
}

const vanishResult = (page) =>
  page.evaluate(() => ({
    before: window.__vanish.before,
    gone: window.__vanish.gone,
    selectionClearedAt: window.__vanish.selectionClearedAt,
  }));

async function sessionI() {
  const run = await start([FILES.five]);
  const { page } = run;
  try {
    /** 各页分片的现状，核对和预期一致：`counts` 是每页的个数；`group` 给了就要都是这一组 */
    const expectEngineParts = async (label, counts, group = null) => {
      const doc = await readDoc(page, { geometry: false });
      expectThat(
        label,
        JSON.stringify(partCounts(doc)) === JSON.stringify(counts),
        `各页分片个数是 ${counts.join('、')}`,
        partCounts(doc),
      );
      if (group !== null) {
        const groups = new Set(allParts(doc).map((part) => part.seam.group));
        expectThat(label, groups.size === 1 && groups.has(group), '分片都是同一组', [...groups]);
      }
      return doc;
    };

    let doc;
    let group;
    await step('I0 盖章、翻遍各页', page, async () => {
      await stampViaDialog(page, STAMP);
      await visitAllPages(page, 5);
      doc = await readDoc(page, { geometry: false });
      group = doc.pages[0].parts[0].seam.group;
      observe('I0', { 引擎: partCounts(doc), 界面: await uiPartCounts(page), 组: group });
      await selectObjects(page, [(await uiParts(page))[0].parts[0].id]);
    });

    await step('I1 Delete 键：确认框', page, async () => {
      const version = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      const state = await confirmState(page);
      observe('I1-确认框', state);
      expectThat('I1', state.title === '删除骑缝章', '标题“删除骑缝章”', state.title);
      expectThat('I1', state.message === TEXT.deleteOne, `文字：${TEXT.deleteOne}`, state.message);
      expectThat(
        'I1',
        JSON.stringify(state.buttons.map((b) => b.text)) ===
          JSON.stringify(['全部删除', '只删这一条', '取消']),
        '三个按钮：全部删除、只删这一条、取消',
        state.buttons.map((b) => b.text),
      );
      expectThat('I1', state.buttons[0]?.focused === true, '默认焦点在“全部删除”上', {
        focus: state.focus,
      });
      expectThat(
        'I1',
        state.modal === 'true' && state.count === 1,
        '是模态的（aria-modal），只有一个框',
        { modal: state.modal, count: state.count },
      );
      expectThat('I1', state.messageClipped === false, '文字没有被截断', state.messageClipped);
      const sizes = state.box;
      expectThat(
        'I1',
        sizes.x > 0 && sizes.x + sizes.width < 1440 && sizes.y > 0 && sizes.y + sizes.height < 900,
        '框完整落在窗口里',
        sizes,
      );
      // 框在窗口中间
      expectThat(
        'I1',
        Math.abs(sizes.x + sizes.width / 2 - 720) < 20,
        '框水平居中',
        round1(sizes.x + sizes.width / 2),
      );
      // 问的时候什么都没删
      const now = await uiState(page);
      expectThat('I1', now.version === version, '回答之前文档没变（没有删）', {
        before: version,
        now: now.version,
      });
      expectThat(
        'I1',
        JSON.stringify(
          (await readDoc(page, { geometry: false })).pages.map((p) => p.parts.length),
        ) === '[1,1,1,1,1]',
        '回答之前引擎里 5 页的分片都在',
        await uiPartCounts(page),
      );
      await shot(page, 'i-confirm');
      await page
        .locator(`${CONFIRM} .mg-dialog`)
        .screenshot({ path: join(shots, 'seam-seal-i-confirm-box.png') });
    });

    await step('I2 取消、Esc、点框外、再按 Delete', page, async () => {
      const version = (await uiState(page)).version;
      // 框开着时再按一次 Delete：不会再叠一个框，也不会删
      await page.keyboard.press('Delete');
      await sleep(200);
      const again = await confirmState(page);
      expectThat('I2', again?.count === 1, '框开着时再按 Delete，还是一个框', again?.count);
      // 点框外：框不关（模态），也不会选中别的东西
      await page.mouse.click(300, 450);
      await sleep(200);
      expectThat(
        'I2',
        (await confirmState(page)) !== null,
        '点框外的地方，框还在',
        await confirmState(page),
      );
      // 取消
      await page.locator(`${CONFIRM} button.mg-seam-delete-cancel`).click();
      await confirmGone(page);
      expectThat(
        'I2',
        (await uiState(page)).version === version,
        '点“取消”之后文档没变',
        (await uiState(page)).version,
      );
      expectThat(
        'I2',
        JSON.stringify(await uiPartCounts(page)) === '[1,1,1,1,1]',
        '点“取消”之后各页的分片都在',
        await uiPartCounts(page),
      );
      const selected = (await uiState(page)).selection;
      expectThat('I2', selected.length === 1, '取消之后选中的那一条还选着', selected);
      // 再按 Delete：又问
      await pressDelete(page);
      await waitConfirm(page);
      expectThat(
        'I2',
        (await confirmState(page)) !== null,
        '取消之后再按 Delete，又问一次',
        await confirmState(page),
      );
      // Esc 等于取消
      await page.keyboard.press('Escape');
      await confirmGone(page);
      expectThat(
        'I2',
        (await uiState(page)).version === version &&
          JSON.stringify(await uiPartCounts(page)) === '[1,1,1,1,1]',
        'Esc 关掉框，什么也没删',
        { version: (await uiState(page)).version, counts: await uiPartCounts(page) },
      );
      // 三个按钮里 Tab 的顺序：全部删除 → 只删这一条 → 取消
      await pressDelete(page);
      await waitConfirm(page);
      await page.keyboard.press('Tab');
      const second = await confirmState(page);
      await page.keyboard.press('Tab');
      const third = await confirmState(page);
      observe('I2-Tab', [
        second.buttons.findIndex((b) => b.focused),
        third.buttons.findIndex((b) => b.focused),
      ]);
      expectThat(
        'I2',
        second.buttons[1]?.focused === true && third.buttons[2]?.focused === true,
        'Tab 依次落到“只删这一条”“取消”',
        {
          第一次: second.buttons.map((b) => b.focused),
          第二次: third.buttons.map((b) => b.focused),
        },
      );
      await page.keyboard.press('Escape');
      await confirmGone(page);
    });

    await step('I3 只删这一条', page, async () => {
      const before = (await uiState(page)).version;
      const historyBefore = await engineHistory(page);
      await pressDelete(page);
      await waitConfirm(page);
      await page.locator(`${CONFIRM} button.mg-seam-delete-only`).click();
      await confirmGone(page);
      await editSettled(page, before + 1, '只删一条');
      const after = await expectEngineParts('I3', [0, 1, 1, 1, 1]);
      const remaining = allParts(after);
      expectThat(
        'I3',
        remaining.map((part) => part.seam.index).join() === '2,3,4,5' &&
          remaining.every((part) => part.seam.count === 5 && part.seam.group === group),
        '剩下 4 片：seam 还是 2/5 … 5/5，组没变',
        remaining.map((part) => part.seam),
      );
      const history = await engineHistory(page);
      observe('I3-历史', history.labels.slice(historyBefore.count));
      expectThat('I3', history.count === historyBefore.count + 1, '撤销栈多了一步', {
        before: historyBefore.count,
        after: history.count,
      });
      // 撤销：第 1 页的那一片回来
      await undoRedo(page, 'Control+z', '撤销只删一条');
      const restored = await expectEngineParts('I3 撤销', [1, 1, 1, 1, 1], group);
      expectThat(
        'I3 撤销',
        restored.pages[0].parts[0].seam.index === 1,
        '回来的是第 1 片',
        restored.pages[0].parts[0].seam,
      );
      await waitFor(
        '界面里第 1 页的分片回来',
        async () => ((await uiParts(page))[0].parts.length === 1 ? true : null),
        5_000,
        25,
      ).catch(() => undefined);
    });

    await step('I4 全部删除：用时、一步、撤销、重做', page, async () => {
      await visitAllPages(page, 5);
      const parts = await uiParts(page);
      await selectObjects(page, [parts[2].parts[0].id]);
      await goToPage(page, 2);
      const version = (await uiState(page)).version;
      const historyBefore = await engineHistory(page);
      // 删之前各页上那一条的位置（显示坐标），删完之后翻过去看画布时要用
      const beforeDoc = await readDoc(page);
      await installVanishWatch(page);
      await pressDelete(page);
      await waitConfirm(page);
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await editSettled(page, version + 1, '全部删除');
      // 等其余页的分片也从界面里消失
      await waitFor(
        '各页的分片都从界面里消失',
        async () => ((await uiPartCounts(page)).every((n) => n === 0) ? true : null),
        10_000,
        10,
      ).catch(() => undefined);
      const vanish = await vanishResult(page);
      observe('I4-消失用时ms', vanish);
      const gone = Object.entries(vanish.gone).map(
        ([index, ms]) => `第 ${Number(index) + 1} 页 ${ms} ms`,
      );
      expectThat('I4', Object.keys(vanish.gone).length === 5, '5 页的分片都在界面里消失了', vanish);
      expectThat(
        'I4',
        Object.values(vanish.gone).every((ms) => ms < 2000),
        '各页的分片在 2 秒内从界面里消失',
        vanish.gone,
      );
      observe('I4-各页消失', gone);
      await expectEngineParts('I4', [0, 0, 0, 0, 0]);
      const history = await engineHistory(page);
      observe('I4-历史', history);
      // 前一步（I3）撤销过，重做栈里那条“删除 1 个对象”被这一步顶掉：看现在生效到第几步，不看总条数
      expectThat(
        'I4',
        history.current === historyBefore.current + 1 &&
          history.labels.at(-1) === '删除骑缝章（5 片）' &&
          history.labels.length === history.current,
        '撤销栈在原来的基础上多一步，叫“删除骑缝章（5 片）”，是最后一步',
        { before: historyBefore, after: history },
      );
      expectThat(
        'I4',
        (await uiState(page)).selection.length === 0,
        '删完之后选区是空的',
        (await uiState(page)).selection,
      );
      const rows = await layerRows(page);
      expectThat(
        'I4',
        rows.length === 4 && rows.every((row) => !row.name?.includes('骑缝章')),
        '图层面板里这一页只剩原来的 4 个对象',
        rows.map((row) => row.name),
      );
      await shot(page, 'i-after-delete-all');
      // 翻过去看：别的页的画布上也没有章了（不光是界面里的对象列表）
      const viewAfterDelete = await currentView(page);
      const canvasGone = {};
      for (const index of [0, 2, 4]) {
        const entry = beforeDoc.pages[index];
        const look = await canvasLook(page, index, entry.parts[0].box, {
          edge: 'right',
          pageWidth: entry.width,
        });
        canvasGone[index + 1] = {
          hue: look.hue === null ? null : round1(look.hue),
          inside: round2(look.insideFill),
          outside: look.outsideColored,
        };
        expectThat(
          `I4 第 ${index + 1} 页的画布`,
          look.hue === null && look.insideFill < 0.05 && look.outsideColored <= 3,
          '删完之后翻到这一页，画布上页面右边没有骑缝章的颜色',
          canvasGone[index + 1],
        );
      }
      observe('I4-删完之后各页的画布', canvasGone);
      await restoreView(page, viewAfterDelete);
      // 撤销一次：5 片都回来，还是原来那一组
      await undoRedo(page, 'Control+z', '撤销全部删除');
      await expectEngineParts('I4 撤销', [1, 1, 1, 1, 1], group);
      await waitFor(
        '各页的分片都回到界面里',
        async () => ((await uiPartCounts(page)).every((n) => n === 1) ? true : null),
        10_000,
        25,
      ).catch(() => undefined);
      expectThat(
        'I4 撤销',
        JSON.stringify(await uiPartCounts(page)) === '[1,1,1,1,1]',
        '界面里各页的分片都回来了',
        await uiPartCounts(page),
      );
      const back = await readDoc(page);
      checkParts('I4 撤销', back, {
        pages: [0, 1, 2, 3, 4],
        edge: 'right',
        stamp: STAMP,
        widthMm: 40,
        name: STAMP.name,
      });
      // 翻过去看：别的页的画布上章又回来了，各页还是自己那一条
      const viewAfterUndo = await currentView(page);
      await selectObjects(page, []);
      for (const index of [0, 2, 4]) {
        const entry = back.pages[index];
        const look = await canvasLook(page, index, entry.parts[0].box, {
          edge: 'right',
          pageWidth: entry.width,
        });
        expectLook(`I4 撤销后第 ${index + 1} 页的画布`, look, {
          hue: stripHue(index, 5, STAMP.width),
        });
      }
      await restoreView(page, viewAfterUndo);
      // 重做：又都删掉
      await undoRedo(page, 'Control+Shift+z', '重做全部删除');
      await expectEngineParts('I4 重做', [0, 0, 0, 0, 0]);
      await undoRedo(page, 'Control+z', '再撤销');
      await expectEngineParts('I4 再撤销', [1, 1, 1, 1, 1], group);
    });

    await step('I5 回车 = 全部删除（默认按钮）', page, async () => {
      await visitAllPages(page, 5);
      const parts = await uiParts(page);
      await selectObjects(page, [parts[4].parts[0].id]);
      await goToPage(page, 4);
      const version = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      await page.keyboard.press('Enter');
      await confirmGone(page);
      await editSettled(page, version + 1, '回车删除');
      await expectEngineParts('I5', [0, 0, 0, 0, 0]);
      await undoRedo(page, 'Control+z', '撤销');
      await expectEngineParts('I5 撤销', [1, 1, 1, 1, 1], group);
    });

    await step('I6 和别的对象混选', page, async () => {
      await visitAllPages(page, 5);
      await goToPage(page, 2);
      const objects = await uiObjects(page, 2);
      const part = objects.find((o) => o.image?.seam);
      const other = objects.find((o) => o.type === 'text');
      observe('I6-选中', { part: part?.id, other: other?.id });
      await selectObjects(page, [part.id, other.id]);
      const version = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      const state = await confirmState(page);
      observe('I6-确认框', state);
      expectThat(
        'I6',
        state.message === `${TEXT.deleteOne}${TEXT.deleteOthers}`,
        `文字是“${TEXT.deleteOne}${TEXT.deleteOthers}”`,
        state.message,
      );
      expectThat(
        'I6',
        JSON.stringify(state.buttons.map((b) => b.text)) ===
          JSON.stringify(['全部删除', '只删选中的', '取消']),
        '按钮变成：全部删除、只删选中的、取消',
        state.buttons.map((b) => b.text),
      );
      await page
        .locator(`${CONFIRM} .mg-dialog`)
        .screenshot({ path: join(shots, 'seam-seal-i-confirm-mixed.png') });
      // 只删选中的：这一页的分片和那个文字对象没了，别的页的分片还在
      await page.locator(`${CONFIRM} button.mg-seam-delete-only`).click();
      await confirmGone(page);
      await editSettled(page, version + 1, '只删选中的');
      const after = await expectEngineParts('I6 只删选中的', [1, 1, 0, 1, 1]);
      expectThat(
        'I6 只删选中的',
        after.pages[2].objects === 3,
        '第 3 页剩 3 个对象（4 个原来的 + 1 个分片 − 2 个）',
        after.pages[2].objects,
      );
      await undoRedo(page, 'Control+z', '撤销只删选中的');
      const restored = await expectEngineParts('I6 撤销', [1, 1, 1, 1, 1], group);
      expectThat(
        'I6 撤销',
        restored.pages[2].objects === 5,
        '撤销之后第 3 页又是 5 个对象',
        restored.pages[2].objects,
      );
      // 全部删除：所有分片和那个文字对象都删
      await goToPage(page, 2);
      const again = await uiObjects(page, 2);
      await selectObjects(page, [
        again.find((o) => o.image?.seam).id,
        again.find((o) => o.type === 'text').id,
      ]);
      const version2 = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await editSettled(page, version2 + 1, '混选全部删除');
      const all = await expectEngineParts('I6 全部删除', [0, 0, 0, 0, 0]);
      expectThat(
        'I6 全部删除',
        all.pages[2].objects === 3,
        '第 3 页剩 3 个对象：选中的文字对象也一起删了',
        all.pages[2].objects,
      );
      const history = await engineHistory(page);
      expectThat('I6 全部删除', history.labels.length > 0, '有撤销记录', history.labels.slice(-2));
      observe('I6-历史', history.labels.slice(-3));
      await undoRedo(page, 'Control+z', '撤销混选全部删除');
      const finalState = await expectEngineParts('I6 再撤销', [1, 1, 1, 1, 1], group);
      expectThat(
        'I6 再撤销',
        finalState.pages[2].objects === 5,
        '一步撤销连文字对象一起回来',
        finalState.pages[2].objects,
      );
    });

    await step('I7 图层面板的删除钮、右键菜单、编辑菜单', page, async () => {
      await visitAllPages(page, 5);
      await goToPage(page, 1);
      await showTab(page, '图层');
      const row = () => page.locator('.mg-layers-panel li.mg-layer-row', { hasText: '骑缝章 2/5' });
      // 点图层行选中，再点图层面板的垃圾桶：问；取消
      await row().locator('button.mg-layer').click();
      await waitFor(
        '选中了',
        async () => ((await uiState(page)).selection.length === 1 ? true : null),
        5_000,
        25,
      );
      const trash = page.locator('.mg-layers-panel button[aria-label="删除列表中选中的图层"]');
      const version = (await uiState(page)).version;
      await trash.click();
      await waitConfirm(page);
      const viaTrash = await confirmState(page);
      expectThat(
        'I7 垃圾桶',
        viaTrash.message === TEXT.deleteOne && viaTrash.buttons.length === 3,
        '图层面板的删除钮：也弹同一个确认框',
        viaTrash,
      );
      await page.locator(`${CONFIRM} button.mg-seam-delete-cancel`).click();
      await confirmGone(page);
      expectThat(
        'I7 垃圾桶',
        (await uiState(page)).version === version &&
          JSON.stringify(await uiPartCounts(page)) === '[1,1,1,1,1]',
        '取消之后什么也没删',
        { version: (await uiState(page)).version, counts: await uiPartCounts(page) },
      );
      // 右键 → 删除：问；只删这一条
      await row().locator('button.mg-layer').click({ button: 'right' });
      const menu = page.locator('.mg-layer-context-menu');
      await menu.waitFor({ state: 'visible', timeout: 5_000 });
      observe('I7-右键菜单', await menu.locator('button, [role="menuitem"]').allTextContents());
      await menu.getByText('删除', { exact: true }).click();
      await waitConfirm(page);
      const viaMenu = await confirmState(page);
      expectThat(
        'I7 右键',
        viaMenu.message === TEXT.deleteOne,
        '图层上右键“删除”：也弹同一个确认框',
        viaMenu.message,
      );
      await page.locator(`${CONFIRM} button.mg-seam-delete-only`).click();
      await confirmGone(page);
      await editSettled(page, version + 1, '右键只删一条');
      await expectEngineParts('I7 右键', [1, 0, 1, 1, 1]);
      await undoRedo(page, 'Control+z', '撤销');
      await expectEngineParts('I7 右键撤销', [1, 1, 1, 1, 1], group);
      // 编辑菜单 → 删除（画布上选中的）：问；全部删除
      await goToPage(page, 1);
      const parts = await uiParts(page);
      await selectObjects(page, [parts[1].parts[0].id]);
      const version2 = (await uiState(page)).version;
      await menuItem(page, '编辑', '删除');
      await waitConfirm(page);
      const viaEdit = await confirmState(page);
      expectThat(
        'I7 编辑菜单',
        viaEdit.message === TEXT.deleteOne,
        '菜单“编辑 > 删除”：也弹同一个确认框',
        viaEdit.message,
      );
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await editSettled(page, version2 + 1, '菜单全部删除');
      await expectEngineParts('I7 编辑菜单', [0, 0, 0, 0, 0]);
      await undoRedo(page, 'Control+z', '撤销');
      await expectEngineParts('I7 编辑菜单撤销', [1, 1, 1, 1, 1], group);
    });

    await step('I8 两枚盖在同一批页上', page, async () => {
      // 第二枚：左边、宽 30 mm、距页面顶部 30 mm
      await stampViaDialog(page, STAMP, { edge: 'left', width: 30, top: 30 });
      await visitAllPages(page, 5);
      const both = await readDoc(page, { geometry: false });
      expectThat(
        'I8',
        partCounts(both).every((n) => n === 2),
        '每页有两个分片（两枚）',
        partCounts(both),
      );
      const groups = [...new Set(allParts(both).map((part) => part.seam.group))];
      expectThat(
        'I8',
        groups.length === 2 && groups.includes(group),
        '两个组：原来那一枚和新的',
        groups,
      );
      const second = groups.find((g) => g !== group);
      const objects = await uiObjects(page, 2);
      const strips = objects.filter((o) => o.image?.seam);
      const stripA = strips.find((o) => o.image.seam.group === group);
      const stripB = strips.find((o) => o.image.seam.group === second);
      // a. 两条都选：问“选中的有 2 条…”，按钮“只删选中的”；只删选中的
      await selectObjects(page, [stripA.id, stripB.id]);
      const version = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      const two = await confirmState(page);
      observe('I8-两条', two);
      expectThat(
        'I8',
        two.message === '选中的有 2 条骑缝章的分片。要把它们所在的骑缝章在各页的分片全部删除吗？',
        '问的是“选中的有 2 条骑缝章的分片……”',
        two.message,
      );
      expectThat(
        'I8',
        JSON.stringify(two.buttons.map((b) => b.text)) ===
          JSON.stringify(['全部删除', '只删选中的', '取消']),
        '按钮：全部删除、只删选中的、取消',
        two.buttons.map((b) => b.text),
      );
      await page
        .locator(`${CONFIRM} .mg-dialog`)
        .screenshot({ path: join(shots, 'seam-seal-i-confirm-two.png') });
      await page.locator(`${CONFIRM} button.mg-seam-delete-only`).click();
      await confirmGone(page);
      await editSettled(page, version + 1, '只删选中的两条');
      const only = await readDoc(page, { geometry: false });
      expectThat(
        'I8 只删选中的',
        JSON.stringify(partCounts(only)) === '[2,2,0,2,2]',
        '只有第 3 页的两条没了，别的页每页还是两条',
        partCounts(only),
      );
      await undoRedo(page, 'Control+z', '撤销');
      // b. 只选第二枚的那一条，全部删除：第二枚各页都没了，第一枚不动
      await goToPage(page, 2);
      const objects2 = await uiObjects(page, 2);
      const stripB2 = objects2.find((o) => o.image?.seam?.group === second);
      await selectObjects(page, [stripB2.id]);
      const version2 = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await editSettled(page, version2 + 1, '全部删除第二枚');
      const afterB = await readDoc(page, { geometry: false });
      expectThat(
        'I8 删第二枚',
        partCounts(afterB).every((n) => n === 1) &&
          allParts(afterB).every((part) => part.seam.group === group),
        '第二枚各页都没了，第一枚每页还有一条，组没变',
        {
          counts: partCounts(afterB),
          groups: [...new Set(allParts(afterB).map((p) => p.seam.group))],
        },
      );
      const historyB = await engineHistory(page);
      observe('I8-历史', historyB.labels.slice(-3));
      await undoRedo(page, 'Control+z', '撤销');
      // c. 两条都选，全部删除：两枚各页都没了
      await goToPage(page, 2);
      const objects3 = await uiObjects(page, 2);
      await selectObjects(
        page,
        objects3.filter((o) => o.image?.seam).map((o) => o.id),
      );
      const version3 = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await editSettled(page, version3 + 1, '全部删除两枚');
      const none = await readDoc(page, { geometry: false });
      expectThat(
        'I8 全删',
        partCounts(none).every((n) => n === 0),
        '两枚各页的分片都没了',
        partCounts(none),
      );
      const historyC = await engineHistory(page);
      observe('I8-全删历史', historyC.labels.slice(-3));
      await undoRedo(page, 'Control+z', '撤销');
      const restored = await readDoc(page, { geometry: false });
      expectThat(
        'I8 全删撤销',
        partCounts(restored).every((n) => n === 2),
        '一步撤销，两枚的分片都回来',
        partCounts(restored),
      );
    });
  } finally {
    await stop(run, 'I');
  }
}

// ---------- 会话 J：保存、重开 ----------

/** PDF 文件的文字：原样，加上能解开的 Flate 流里的文字（骑缝章的标记可能在压缩过的内容流里）。 */
function pdfTextWithStreams(path) {
  const buffer = readFileSync(path);
  const raw = buffer.toString('latin1');
  const parts = [raw];
  let at = 0;
  for (;;) {
    const start = raw.indexOf('stream', at);
    if (start < 0) break;
    at = start + 6;
    if (raw.slice(start - 3, start) === 'end') continue;
    const dataStart = raw[start + 6] === '\r' ? start + 8 : start + 7;
    const end = raw.indexOf('endstream', dataStart);
    if (end < 0) break;
    at = end + 9;
    try {
      parts.push(inflateSync(buffer.subarray(dataStart, end)).toString('latin1'));
    } catch {
      // 不是 Flate 流（图像数据、字体……）：跳过
    }
  }
  return parts.join('\n');
}

/** 文件里的骑缝章标记：各条的 `/GID`、`/Part`。 */
function seamMarks(path) {
  const text = pdfTextWithStreams(path);
  const gids = [...text.matchAll(/\/GID\s*[(<]([0-9A-Fa-f]{16})[)>]/g)].map((match) => match[1]);
  const parts = [...text.matchAll(/\/Part\s*\((\d+)\/(\d+)\)/g)].map(
    (match) => `${match[1]}/${match[2]}`,
  );
  return { gids, parts, hasMagImage: text.includes('/MagImage') };
}

/** 存盘：Ctrl+S，等文档不再是“有改动”。 */
async function saveDoc(page) {
  await blurFocus(page);
  await page.keyboard.press('Control+s');
  await waitFor(
    '保存完',
    async () => ((await uiState(page)).dirty === false ? true : null),
    30_000,
    50,
  );
}

/** 两张 PNG（Base64）逐像素比。 */
const imageDiff = (page, a, b) => page.evaluate((arg) => window.__seamTools.diff(arg), { a, b });

async function sessionJ() {
  const saved = join(work, 'j-save.pdf');
  copyFileSync(FILES.five, saved);
  let before;

  const first = await start([saved]);
  try {
    await step('J1 盖章、改一条的不透明度、保存', first.page, async () => {
      const page = first.page;
      await stampViaDialog(page, STAMP);
      // 第 3 页那一条改成 70%
      await visitAllPages(page, 5);
      const parts = await uiParts(page);
      await selectObjects(page, [parts[2].parts[0].id]);
      await showTab(page, '属性');
      const version = (await uiState(page)).version;
      const input = page.locator('#mg-image-opacity');
      await input.fill('70');
      await input.press('Enter');
      await editSettled(page, version + 1, '改不透明度');
      const doc = await readDoc(page);
      const thumbs = [];
      for (const entry of doc.pages)
        thumbs.push((await renderPage(page, doc.docId, entry.pageId)).png);
      before = { doc, thumbs, group: doc.pages[0].parts[0].seam.group };
      observe('J1-保存前', {
        组: before.group,
        不透明度: doc.pages.map((entry) => entry.parts[0]?.opacity),
      });
      await saveDoc(page);
      const marks = seamMarks(saved);
      observe('J1-文件里的标记', marks);
      expectThat(
        'J1 文件',
        marks.gids.length === 5 && new Set(marks.gids).size === 1 && marks.gids[0] === before.group,
        '文件里有 5 个 /GID，都是同一个，和界面里的组一致',
        { marks, group: before.group },
      );
      expectThat(
        'J1 文件',
        ['1/5', '2/5', '3/5', '4/5', '5/5'].every((part) => marks.parts.includes(part)) &&
          marks.parts.length === 5,
        '文件里有 /Part (1/5) … (5/5) 各一个',
        marks.parts,
      );
      expectThat('J1 文件', marks.hasMagImage, '文件里有 /MagImage 标记', marks.hasMagImage);
    });
  } finally {
    await stop(first, 'J1');
  }

  const second = await start([saved]);
  try {
    await step('J2 重开：分片、名字、组、渲染', second.page, async () => {
      const page = second.page;
      if (!before) throw new Error('没有 J1 的数据');
      // 先看界面一开始载入了哪几页
      observe('J2-刚打开时界面各页分片数', await uiPartCounts(page));
      const after = await readDoc(page);
      observe('J2-引擎各页分片数', partCounts(after));
      expectThat(
        'J2',
        partCounts(after).every((n) => n === 1),
        '重开之后 5 页上各有一个分片',
        partCounts(after),
      );
      after.pages.forEach((entry, index) => {
        const was = before.doc.pages[index].parts[0];
        const now = entry.parts[0];
        if (!was || !now) return;
        const label = `J2 第 ${index + 1} 页`;
        expectThat(
          label,
          JSON.stringify(now.seam) === JSON.stringify(was.seam),
          'seam（组、第几条、共几条）和保存前一样',
          { was: was.seam, now: now.seam },
        );
        expectThat(
          label,
          now.kind === 'seal' && now.name === STAMP.name,
          'kind 是 seal、名字还是印章文件名',
          { kind: now.kind, name: now.name },
        );
        expectThat(
          label,
          near(now.opacity, was.opacity, 0.001),
          `不透明度还是 ${round2(was.opacity)}`,
          now.opacity,
        );
        expectThat(label, now.added === false, '重开之后不再是“本次新加的”', now.added);
        const a = was.box;
        const b = now.box;
        expectThat(
          label,
          near(b.x, a.x, 0.05) &&
            near(b.y, a.y, 0.05) &&
            near(b.width, a.width, 0.05) &&
            near(b.height, a.height, 0.05),
          '位置和大小和保存前一样',
          {
            was: [a.x, a.y, a.width, a.height].map(round2),
            now: [b.x, b.y, b.width, b.height].map(round2),
          },
        );
      });
      // 渲染：每页重开前后比
      const diffs = [];
      for (const [index, entry] of after.pages.entries()) {
        const thumb = (await renderPage(page, after.docId, entry.pageId)).png;
        const result = await imageDiff(page, before.thumbs[index], thumb);
        diffs.push(
          result.sizeMismatch
            ? result
            : { mean: round2(result.mean), max: result.max, differing: result.differing },
        );
        expectThat(
          `J2 第 ${index + 1} 页渲染`,
          !result.sizeMismatch && result.mean < 0.3 && result.differing < 20,
          '重开之后的渲染和保存前几乎一样（平均差 < 0.3）',
          diffs[index],
        );
      }
      observe('J2-渲染差', diffs);
      // 界面：图层面板里的名字、属性面板里的不透明度
      await showTab(page, '图层');
      for (const index of [0, 2, 4]) {
        await goToPage(page, index);
        await waitFor(
          `界面里第 ${index + 1} 页的分片`,
          async () => ((await uiParts(page))[index].parts.length === 1 ? true : null),
          5_000,
          25,
        ).catch(() => undefined);
        const rows = await layerRows(page);
        expectThat(
          `J2 第 ${index + 1} 页图层`,
          rows.some((row) => row.name === `骑缝章 ${index + 1}/5`),
          `图层列表里有“骑缝章 ${index + 1}/5”`,
          rows.map((row) => row.name),
        );
      }
      const parts = await uiParts(page);
      await selectObjects(page, [parts[2].parts[0].id]);
      await showTab(page, '属性');
      const props = await propertiesState(page);
      expectThat(
        'J2 属性',
        props.name === '骑缝章 3/5' && props.opacity?.value === '70',
        '属性面板：骑缝章 3/5，不透明度 70',
        props,
      );
      await selectObjects(page, []);
    });
  } finally {
    await stop(second, 'J2');
  }

  // 再开一次：这一次一页也不翻，直接在第 1 页上删，别的页的分片从来没有载入过界面
  const third = await start([saved]);
  try {
    await step('J3 重开后没翻过页就“全部删除”，存盘，撤销', third.page, async () => {
      const page = third.page;
      if (!before) throw new Error('没有 J1 的数据');
      const loaded = await uiPartCounts(page);
      observe('J3-刚打开时界面各页分片数', loaded);
      expectThat(
        'J3',
        loaded[0] === 1 && loaded.slice(2).every((n) => n === 0),
        '刚打开时界面只载入了第 1 页（和邻页），后面几页还没有分片',
        loaded,
      );
      const parts = await uiParts(page);
      await selectObjects(page, [parts[0].parts[0].id]);
      const version = (await uiState(page)).version;
      await installVanishWatch(page);
      await pressDelete(page);
      await waitConfirm(page);
      expectThat(
        'J3',
        (await confirmState(page)).message === TEXT.deleteOne,
        '重开之后删骑缝章：也问“选中的是骑缝章的一条……”',
        (await confirmState(page)).message,
      );
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await editSettled(page, version + 1, '重开后全部删除');
      const none = await readDoc(page, { geometry: false });
      expectThat(
        'J3',
        partCounts(none).every((n) => n === 0),
        '5 页上的分片都删了（包括没载入过的页）',
        partCounts(none),
      );
      const vanish = await vanishResult(page);
      observe('J3-消失用时ms', vanish);
      const history = await engineHistory(page);
      expectThat(
        'J3',
        history.labels.at(-1) === '删除骑缝章（5 片）',
        '撤销栈最后一步是“删除骑缝章（5 片）”',
        history,
      );
      // 翻到界面从来没载入过的最后一页：画布上也没有章
      const viewAfterDelete = await currentView(page);
      const lastEntry = before.doc.pages[4];
      const lastLook = await canvasLook(page, 4, lastEntry.parts[0].box, {
        edge: 'right',
        pageWidth: lastEntry.width,
      });
      observe('J3-删完之后最后一页的画布', {
        hue: lastLook.hue === null ? null : round1(lastLook.hue),
        inside: round2(lastLook.insideFill),
        outside: lastLook.outsideColored,
      });
      expectThat(
        'J3 画布',
        lastLook.hue === null && lastLook.insideFill < 0.05 && lastLook.outsideColored <= 3,
        '翻到最后一页（重开后没载入过），画布上页面右边没有骑缝章的颜色',
        { hue: lastLook.hue, inside: lastLook.insideFill, outside: lastLook.outsideColored },
      );
      await restoreView(page, viewAfterDelete);
      // 撤销：回来（重开的文件里原有的对象，不是本次会话新加的）
      await undoRedo(page, 'Control+z', '撤销全部删除');
      const back = await readDoc(page);
      checkParts('J3 撤销', back, {
        pages: [0, 1, 2, 3, 4],
        edge: 'right',
        stamp: STAMP,
        widthMm: 40,
        name: STAMP.name,
        added: false,
        opacity: [0.95, 0.95, 0.7, 0.95, 0.95],
      });
      expectThat(
        'J3 撤销',
        back.pages[0].parts[0].seam.group === before.group,
        '撤销回来的还是原来那一组',
        back.pages[0].parts[0].seam.group,
      );
      // 翻到最后一页：界面这时才载入，应该有分片（撤销回来的）
      await goToPage(page, 4);
      await waitFor(
        '界面里最后一页的分片回来',
        async () => ((await uiParts(page))[4].parts.length === 1 ? true : null),
        5_000,
        25,
      ).catch(() => undefined);
      expectThat(
        'J3 撤销',
        (await uiParts(page))[4].parts.length === 1,
        '翻到第 5 页，界面里有分片（撤销回来的）',
        (await uiParts(page))[4].parts.length,
      );
      // 重做，再存盘
      await undoRedo(page, 'Control+Shift+z', '重做全部删除');
      await expectPartsNone(page, 'J3 重做');
      await saveDoc(page);
    });
  } finally {
    await stop(third, 'J3');
  }

  // 第四次：打开删完存了盘的文件，里面不该再有骑缝章
  const fourth = await start([saved]);
  try {
    await step('J4 删完存盘再开：没有骑缝章了', fourth.page, async () => {
      const page = fourth.page;
      const doc = await readDoc(page, { geometry: false });
      expectThat(
        'J4',
        partCounts(doc).every((n) => n === 0),
        '删完存盘再打开，各页都没有骑缝章的分片',
        partCounts(doc),
      );
      expectThat(
        'J4',
        doc.pages.every((entry) => entry.objects === 4),
        '各页只剩原来的 4 个对象',
        doc.pages.map((entry) => entry.objects),
      );
      // 文件里的字节：被替换掉的旧内容流可能还留在文件里（不算问题），只记下来
      observe('J4-文件里的标记', seamMarks(saved));
    });
  } finally {
    await stop(fourth, 'J4');
  }
}

/** 引擎里各页都没有骑缝章的分片。 */
async function expectPartsNone(page, label) {
  const doc = await readDoc(page, { geometry: false });
  expectThat(
    label,
    partCounts(doc).every((n) => n === 0),
    '各页都没有分片',
    partCounts(doc),
  );
}

// ---------- 会话 K：引擎不收的 ----------

/** 把一次 `engineTry` 的结果缩成 `{ code, message, key, checkMessage }`，成功时 `{ ok: true }`。 */
function shortError(result) {
  if (result.ok !== undefined) return { ok: true };
  const err = result.err ?? {};
  const check = err.data?.checks?.[0];
  return {
    code: err.code ?? null,
    message: err.message ?? null,
    key: check?.key ?? null,
    checkMessage: check?.message ?? null,
    detail: err.data?.detail ?? null,
  };
}

async function sessionK() {
  const run = await start([FILES.five, FILES.p100]);
  const { page } = run;
  const dialog = dialogOf(page);
  try {
    await activateDocument(page, FILE_NAME.five);
    /** UI 读得出尺寸、但引擎解不开的图：对话框盖不成，写出原因，留着让人改 */
    const uiError = {};
    for (const [label, file] of [
      ['K1 坏图', BROKEN],
      ['K2 不是图片', NOT_IMAGE],
    ]) {
      await step(`${label}：对话框里盖不成`, page, async () => {
        const before = { ui: await uiState(page), history: await engineHistory(page) };
        await openDialog(page);
        await chooseFile(page, file);
        const picked = await dialogState(page);
        expectThat(
          label,
          picked.confirm.disabled === false,
          '界面从文件头读得出尺寸（或读不出但不拦），“确定”可点：交给引擎判断',
          picked.confirm,
        );
        await watchDialog(page);
        await clickConfirm(page);
        const state = await waitFor(
          '底部出现报错',
          async () => {
            const now = await dialogState(page);
            return now?.error ? now : null;
          },
          15_000,
          25,
        );
        uiError[label] = state.error;
        observe(`${label}-界面的报错`, {
          error: state.error,
          confirm: state.confirm,
          cancel: state.cancel,
          colors: state.colors.error,
        });
        expectThat(label, state.open === true, '对话框还开着', state.open);
        expectThat(
          label,
          typeof state.error === 'string' &&
            /[一-龥]/.test(state.error) &&
            !/[{}]|\b5001\b|\bcode\b/.test(state.error),
          '报错是一句能读的中文，不是原始的错误码、JSON',
          state.error,
        );
        expectThat(
          label,
          state.confirm.disabled === false &&
            state.confirm.text === '确定' &&
            state.cancel.disabled === false,
          '“确定”“取消”又都能点了（不是一直“正在盖…”）',
          { confirm: state.confirm, cancel: state.cancel },
        );
        expectThat(label, isReddish(state.colors.error), '报错是红色', state.colors.error);
        const log = await dialogLog(page);
        observe(
          `${label}-按钮变化`,
          log.map((entry) => [entry.present, entry.text, entry.disabled, entry.error]),
        );
        const after = { ui: await uiState(page), history: await engineHistory(page) };
        expectThat(
          label,
          after.ui.version === before.ui.version && after.history.count === before.history.count,
          '没盖成：文档版本、撤销栈都没变',
          { before: before.ui.version, after: after.ui.version, history: after.history },
        );
        expectThat(label, state.overflow.length === 0, '报错文字没有被截断', state.overflow);
        await dialog.screenshot({
          path: join(shots, `seam-seal-k-${label.startsWith('K1') ? 'broken' : 'not-image'}.png`),
        });
        // 换一枚好的，不关对话框：报错消失，能盖成
        await chooseFile(page, STAMP);
        const cleared = await dialogState(page);
        expectThat(label, cleared.error === null, '换了印章，底部的报错跟着消失', cleared.error);
        await stampNow(page);
        await waitFor(
          '界面上列出新盖的条',
          async () => ((await uiState(page)).selection.length > 0 ? true : null),
          10_000,
          25,
        );
        const doc = await readDoc(page, { geometry: false });
        expectThat(
          label,
          partCounts(doc).every((n) => n === 1),
          '换好的印章再点“确定”，盖成了：5 页各一片',
          partCounts(doc),
        );
        // 把盖上的撤掉，给下一个情形让路
        await undoRedo(page, 'Control+z', '撤销盖章');
      });
    }

    await step('K3 两种不收的写法，界面里的说法', page, async () => {
      observe('K3-界面报错对比', uiError);
      expectThat(
        'K3',
        Object.values(uiError).every((text) => typeof text === 'string' && text.length > 0),
        '两种情形界面里都写出了原因',
        uiError,
      );
    });

    await step('K4 直接问引擎：参数错误', page, async () => {
      const five = await engineDoc(page);
      const base = () => ({
        docId: five.docId,
        baseVersion: five.version,
        pageIds: five.pageIds,
        name: STAMP.name,
        data: STAMP.buffer.toString('base64'),
        edge: 'right',
        width: 40 * MM,
      });
      const call = async (patch) =>
        shortError(await engineTry(page, 'comp.placeSeamSeal', { ...base(), ...patch }));
      const results = {};
      const cases = [
        ['pageIds 只有 1 个', { pageIds: [five.pageIds[0]] }, { code: 3005 }],
        [
          'pageIds 重复',
          { pageIds: [five.pageIds[0], five.pageIds[0], five.pageIds[1]] },
          { code: 3005 },
        ],
        ['pageIds 是空的', { pageIds: [] }, { code: 3005 }],
        ['width 19 mm', { width: 19 * MM }, { code: 5001, key: 'width' }],
        ['width 101 mm', { width: 101 * MM }, { code: 5001, key: 'width' }],
        ['width 不是数', { width: null }, null],
        ['top 为负', { top: -1 }, { code: 5001, key: 'top' }],
        ['top 太低，伸出页面', { top: 200 * MM }, { code: 5001, key: 'top' }],
        [
          '印章比页面还高（不给 top）',
          { data: TALL.buffer.toString('base64'), width: 40 * MM },
          { code: 5001, key: 'width' },
        ],
        [
          '印章比页面还高（给了 top）',
          { data: TALL.buffer.toString('base64'), width: 40 * MM, top: 20 * MM },
          { code: 5001, key: 'top' },
        ],
        // 图片读不出来：同 comp.placeImage（5001，key 是 image）；key 是 src 的只有“像素宽度小于页数”
        [
          'data 不是图片',
          { data: NOT_IMAGE.buffer.toString('base64') },
          { code: 5001, key: 'image' },
        ],
        ['data 是坏图', { data: BROKEN.buffer.toString('base64') }, { code: 5001, key: 'image' }],
        ['data 不是 Base64', { data: '这不是Base64!!' }, { code: 5001, key: 'image' }],
        [
          '图片只有 3 像素宽，切 5 条',
          { data: TINY.buffer.toString('base64') },
          { code: 5001, key: 'src', text: '印章图片太小，切不成 5 条' },
        ],
        ['edge 写错', { edge: 'middle' }, null],
        ['页不存在', { pageIds: [five.pageIds[0], 99999] }, null],
        ['文档不存在', { docId: 987654 }, null],
        ['版本过期', { baseVersion: five.version + 7 }, null],
      ];
      for (const [name, patch, expected] of cases) {
        const result = await call(patch);
        results[name] = result;
        if (expected) {
          expectThat(
            `K4 ${name}`,
            result.code === expected.code && (!expected.key || result.key === expected.key),
            `错误码 ${expected.code}${expected.key ? `，key 是 ${expected.key}` : ''}`,
            result,
          );
          if (expected.text)
            expectThat(
              `K4 ${name}`,
              result.checkMessage === expected.text,
              `原因写“${expected.text}”`,
              result.checkMessage,
            );
        } else {
          expectThat(`K4 ${name}`, result.ok !== true, '被拒绝（不改文档）', result);
        }
        if (result.code !== undefined && result.code !== null) {
          expectThat(
            `K4 ${name}`,
            typeof result.message === 'string' && result.message.length > 0,
            '错误里有说明',
            result,
          );
        }
      }
      observe('K4-引擎各种错误', results);
      // 5001 的原因都是一句中文
      const checks = Object.entries(results).filter(([, r]) => r.code === 5001);
      expectThat(
        'K4',
        checks.every(([, r]) => /[一-龥]/.test(r.checkMessage ?? '')),
        '5001 的 checks[0].message 是中文的一句话',
        checks.map(([name, r]) => [name, r.checkMessage]),
      );
      // 被拒绝的都不改文档
      const after = await engineDoc(page);
      expectThat('K4', after.version === five.version, '一连串被拒绝的请求没有改文档（版本不变）', {
        before: five.version,
        after: after.version,
      });
    });

    await step('K5 直接问引擎：每条太窄', page, async () => {
      await activateDocument(page, FILE_NAME.p100);
      const doc = await engineDoc(page);
      /** 每次按文档现在的版本发请求（收了的那一次会让版本加 1） */
      const ask = async (width) => {
        const now = await engineDoc(page);
        return shortError(
          await engineTry(page, 'comp.placeSeamSeal', {
            docId: now.docId,
            baseVersion: now.version,
            pageIds: now.pageIds,
            name: STAMP.name,
            data: STAMP.buffer.toString('base64'),
            edge: 'right',
            width: width * MM,
          }),
        );
      };
      const narrow = await ask(40);
      observe('K5-100页40mm', narrow);
      expectThat(
        'K5',
        narrow.code === 5001 && narrow.key === 'pages' && narrow.checkMessage === TEXT.tooNarrow,
        `每条 0.4 mm：5001，key 是 pages，原因“${TEXT.tooNarrow}”`,
        narrow,
      );
      // 界线：300 像素宽的图切 100 条每条 3 列，宽 50 mm 时每条正好 0.5 mm：该收；49 mm（0.49 mm）不收
      const under = await ask(49);
      expectThat(
        'K5 界线',
        under.code === 5001 && under.key === 'pages',
        '宽 49 mm：每条 0.49 mm，不收',
        under,
      );
      // 49.9 mm（每条 0.499 mm，比 0.5 mm 少 0.0027 pt）：对话框不收，引擎在 0.01 pt 的容差里收了；只记下来
      const nearEdge = await ask(49.9);
      observe('K5-100页49.9mm（引擎）', nearEdge);
      if (nearEdge.ok === true) {
        // 直接问引擎改的文档，界面靠 doc.changed 追上版本
        const engineVersion = (await engineDoc(page)).version;
        await waitFor(
          '界面的版本追上引擎',
          async () => ((await uiState(page)).version === engineVersion ? true : null),
          10_000,
          25,
        );
        await undoRedo(page, 'Control+z', '撤销 49.9 mm 那次');
      }
      const half = await ask(50);
      observe('K5-100页50mm', half);
      expectThat(
        'K5 界线',
        half.ok === true,
        '宽 50 mm：每条正好 0.5 mm，引擎收（和对话框一样）',
        half,
      );
      const after = await engineDoc(page);
      expectThat('K5 界线', after.version >= doc.version + 1, '收的那一次文档多了一版', {
        before: doc.version,
        after: after.version,
      });
    });

    await step('K6 对话框里 100 页、宽 49.9 / 50 mm 的界线（和上一步的引擎比）', page, async () => {
      await activateDocument(page, FILE_NAME.p100);
      await selectObjects(page, []);
      await openDialog(page);
      await chooseFile(page, STAMP);
      await setWidth(page, 49.9);
      const under = await dialogState(page);
      observe('K6-宽 49.9 mm', { summary: under.summary, confirm: under.confirm });
      expectThat(
        'K6',
        under.summary?.tone === 'bad' &&
          under.summary.text === TEXT.tooNarrow &&
          under.confirm?.disabled === true,
        `宽 49.9 mm（每条 0.499 mm）：对话框报错“${TEXT.tooNarrow}”，“确定”不能点`,
        { summary: under.summary, confirm: under.confirm },
      );
      await setWidth(page, 50);
      const at = await dialogState(page);
      observe('K6-宽 50 mm', { summary: at.summary, confirm: at.confirm });
      expectThat(
        'K6',
        at.summary?.tone === 'warn' && at.confirm?.disabled === false,
        '宽 50 mm（每条正好 0.5 mm）：只是提醒（难以辨认），“确定”能点',
        { summary: at.summary, confirm: at.confirm },
      );
      await clickCancel(page);
      await dialogGone(page);
    });
  } finally {
    await stop(run, 'K', { expectedProblems: true });
  }
}

// ---------- 会话 L：二百页、二百零一页 ----------

/** 从 `from` 起 `count` 个页序号（从 0 数）。 */
const pageRun = (from, count) => Array.from({ length: count }, (_, i) => from + i);

async function sessionL() {
  const run = await start([FILES.p200, FILES.p201, FILES.p500]);
  const { page } = run;
  const dialog = dialogOf(page);
  try {
    const statuses = await watchStatusTones(page);
    const ALL = pageRun(0, 200);
    /** L1 盖出来的那一组，L2、L3 接着用 */
    let state = null;
    let group = null;

    await step('L1 二百页：对话框、盖章用时、盖的时候按 Esc', page, async () => {
      await activateDocument(page, FILE_NAME.p200);
      const original = await readDoc(page, { geometry: false });
      const historyBefore = await engineHistory(page);
      const versionBefore = (await uiState(page)).version;
      await openDialog(page);
      await chooseFile(page, STAMP400);
      await setWidth(page, 100);
      const ready = await dialogState(page);
      observe('L1-盖之前的对话框', {
        range: ready.range.allLabel,
        summary: ready.summary,
        problems: ready.problems,
        confirm: ready.confirm,
        overflow: ready.overflow,
      });
      expectThat(
        'L1 对话框',
        ready.range.all === true && ready.range.allLabel === '全部页（共 200 页）',
        '默认“全部页（共 200 页）”',
        ready.range,
      );
      expectThat(
        'L1 对话框',
        ready.problems.length === 0 && ready.error === null,
        '填的都对，没有报错',
        { problems: ready.problems, error: ready.error },
      );
      expectThat(
        'L1 对话框',
        ready.summary?.tone === 'warn' &&
          /^页数太多，每条只有约 0\.5 mm，骑缝章难以辨认$/.test(ready.summary.text),
        '每条正好 0.5 mm：只是提醒（黄色）“页数太多，每条只有约 0.5 mm，骑缝章难以辨认”',
        ready.summary,
      );
      expectThat(
        'L1 对话框',
        ready.confirm?.disabled === false,
        '“确定”能点（每条 0.5 mm 引擎收）',
        ready.confirm,
      );
      await dialog.screenshot({ path: join(shots, 'seam-seal-l-dialog.png') });

      await watchDialog(page);
      const started = Date.now();
      await clickConfirm(page);
      // 盖的时候连按 Esc：对话框该留着，等盖完（浏览器对连按的第二下 Esc 不认 preventDefault 时会把它关掉）
      let escapes = 0;
      const presses = [];
      while (escapes < 8) {
        const now = await dialogState(page);
        if (!now || now.confirm?.text !== '正在盖…') break;
        await page.keyboard.press('Escape');
        escapes++;
        const after = await dialogState(page);
        presses.push({
          afterMs: Date.now() - started,
          present: after !== null,
          open: after?.open ?? null,
          text: after?.confirm?.text ?? null,
        });
        await sleep(40);
      }
      try {
        await dialogGone(page, 120_000);
      } catch (error) {
        const now = await dialogState(page);
        throw new Error(`点了“确定”对话框没关：${JSON.stringify(now?.error)}`, { cause: error });
      }
      const took = Date.now() - started;
      observe('L1-盖章用时ms', took);
      observe('L1-盖的时候按的 Esc', presses);
      const log = await dialogLog(page);
      observe(
        'L1-按钮变化',
        log.map((entry) => [
          entry.present,
          entry.open,
          entry.text,
          entry.disabled,
          entry.cancelDisabled,
        ]),
      );
      const busy = log.filter((entry) => entry.present && entry.text === '正在盖…');
      const forced = log.filter((entry) => entry.present && entry.open === false);
      expectThat(
        'L1 盖章',
        busy.length > 0,
        '盖的时候“确定”变成“正在盖…”',
        log.map((entry) => entry.text),
      );
      expectThat(
        'L1 盖章',
        busy.every((entry) => entry.disabled === true && entry.cancelDisabled === true),
        '盖的时候“确定”“取消”都不能点',
        busy,
      );
      expectThat('L1 盖章', forced.length === 0, '盖的时候按 Esc，对话框没有被关掉（盖完才关）', {
        escapes,
        forced,
      });
      if (escapes === 0)
        observe('L1-没按成 Esc', `盖完只用了 ${took} ms，没来得及在盖的时候按 Esc`);
      expectThat('L1 盖章', took < 30_000, '二百页 30 秒内盖完', took);

      const ui = await waitFor(
        '界面上列出新盖的条',
        async () => {
          const now = await uiState(page);
          return now.selection.length > 0 ? now : null;
        },
        20_000,
        25,
      );
      observe('L1-盖完界面', {
        selection: ui.selection,
        currentPage: ui.currentPage,
        status: ui.status,
        version: ui.version,
        escapes,
      });
      const log2 = await statuses();
      expectThat(
        'L1 提示',
        log2.some((entry) => entry.text === '已在 200 页盖上骑缝章'),
        '状态栏提示“已在 200 页盖上骑缝章”',
        log2.map((entry) => entry.text),
      );
      expectThat(
        'L1 界面',
        ui.currentPage === 0 && ui.selection.length === 1,
        '画布在第 1 页，选中了一个对象（第 1 页上那一条）',
        { currentPage: ui.currentPage, selection: ui.selection },
      );
      expectThat('L1 界面', ui.version === versionBefore + 1, '文档只多了一版（一条命令）', {
        before: versionBefore,
        after: ui.version,
      });
      const history = await engineHistory(page);
      expectThat(
        'L1 历史',
        history.count === historyBefore.count + 1 &&
          history.labels.at(-1) === '盖骑缝章' &&
          history.current === history.count,
        '撤销栈多了一步“盖骑缝章”',
        history,
      );

      state = await readDoc(page);
      group = checkParts('L1', state, {
        pages: ALL,
        edge: 'right',
        stamp: STAMP400,
        widthMm: 100,
        name: STAMP400.name,
      });
      observe('L1-组', group);
      expectThat(
        'L1',
        state.pages.every((entry, index) => entry.objects === original.pages[index].objects + 1),
        '每页的对象数比盖之前多 1',
        {
          before: original.pages.slice(0, 3).map((entry) => entry.objects),
          after: state.pages.slice(0, 3).map((entry) => entry.objects),
        },
      );
      observe(
        'L1-第1页和第200页的条',
        [state.pages[0].parts[0].box, state.pages[199].parts[0].box].map((box) => ({
          x: round2(box.x),
          width: round2(box.width),
          right: round2(box.right),
        })),
      );
    });

    await step('L2 渲染：抽几页看每条拿到印章里自己的那一段', page, async () => {
      if (!state) throw new Error('没有 L1 读出的文档状态');
      const sample = [0, 1, 2, 99, 100, 197, 198, 199];
      const looks = [];
      for (const k of sample) {
        const entry = state.pages[k];
        const part = entry.parts[0];
        const thumb = await renderPage(page, state.docId, entry.pageId);
        const scale = thumb.width / entry.width;
        const pad = 0.5;
        const region = {
          x: (part.box.x - pad) * scale,
          y: part.box.y * scale,
          width: (part.box.width + 2 * pad) * scale,
          height: part.box.height * scale,
        };
        const stats = await colorStats(page, thumb.png, region);
        const want = stripHue(k, 200, STAMP400.width);
        const diff =
          stats.hue === null ? Infinity : Math.abs(((stats.hue - want + 540) % 360) - 180);
        looks.push({
          page: k + 1,
          hue: stats.hue === null ? null : round1(stats.hue),
          want: round1(want),
          darkY: stats.darkY === null ? null : round2(stats.darkY),
          colored: stats.colored,
        });
        expectThat(
          `L2 第 ${k + 1} 页`,
          diff <= 9,
          `渲染出来这一条的色相约 ${round1(want)}°（第 ${k + 1} 条，±9°）`,
          { hue: stats.hue, colored: stats.colored },
        );
        expectThat(
          `L2 第 ${k + 1} 页`,
          stats.darkY !== null && stats.darkY > 0.13 && stats.darkY < 0.27,
          '黑杠在条的上部：没有上下颠倒',
          stats.darkY,
        );
        // 条的左边（页面里面）不该有印章的颜色：条只占最右边那一点
        const leftOf = await colorStats(page, thumb.png, {
          x: (part.box.x - 6) * scale,
          y: part.box.y * scale,
          width: 4 * scale,
          height: part.box.height * scale,
        });
        expectThat(
          `L2 第 ${k + 1} 页`,
          leftOf.colored === 0,
          '条的左边没有印章的颜色（每页只有自己那一条）',
          leftOf.colored,
        );
      }
      observe('L2-抽样', looks);
    });

    await step('L3 二百页“全部删除”：界面清完要多久、一步、撤销、重做', page, async () => {
      if (!group) throw new Error('没有 L1 的组');
      // 翻几页，让界面载入这几页的对象
      for (const index of [0, 1, 2, 60, 120, 180, 197, 198, 199]) await goToPage(page, index);
      await goToPage(page, 0);
      const before = await uiPartCounts(page);
      const loaded = before.flatMap((n, index) => (n > 0 ? [index + 1] : []));
      observe('L3-界面里已载入分片的页', loaded);
      const parts = await uiParts(page);
      await selectObjects(page, [parts[0].parts[0].id]);
      const version = (await uiState(page)).version;
      const historyBefore = await engineHistory(page);
      await installVanishWatch(page);
      await pressDelete(page);
      await waitConfirm(page);
      const confirm = await confirmState(page);
      observe('L3-确认框', { title: confirm.title, message: confirm.message });
      const started = Date.now();
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await editSettled(page, version + 1, '全部删除 200 片');
      const settledMs = Date.now() - started;
      await waitFor(
        '界面里各页的分片都没了',
        async () => ((await uiPartCounts(page)).every((n) => n === 0) ? true : null),
        20_000,
        10,
      ).catch(() => undefined);
      const vanish = await vanishResult(page);
      const times = Object.values(vanish.gone);
      observe('L3-用时', {
        点下去到文档新一版ms: settledMs,
        界面里消失的页数: times.length,
        最慢ms: Math.max(0, ...times),
        选区清空ms: vanish.selectionClearedAt,
        各页: vanish.gone,
      });
      expectThat(
        'L3',
        times.length === loaded.length,
        `界面里载入过分片的 ${loaded.length} 页，分片都消失了`,
        { loaded, gone: Object.keys(vanish.gone) },
      );
      expectThat('L3', Math.max(0, ...times) < 3000, '各页的分片在 3 秒内从界面里消失', times);
      expectThat('L3', settledMs < 10_000, '二百片 10 秒内删完', settledMs);
      const now = await readDoc(page, { geometry: false });
      expectThat(
        'L3',
        partCounts(now).every((n) => n === 0),
        '引擎里 200 页都没有分片了',
        partCounts(now).filter((n) => n > 0).length,
      );
      const history = await engineHistory(page);
      expectThat(
        'L3',
        history.current === historyBefore.current + 1 &&
          history.labels.at(-1) === '删除骑缝章（200 片）',
        '撤销栈多一步“删除骑缝章（200 片）”',
        { before: historyBefore.current, history },
      );
      // 翻到一页界面没载入过的：不该冒出分片
      await goToPage(page, 150);
      expectThat(
        'L3',
        (await uiPartCounts(page))[150] === 0,
        '翻到第 151 页，界面里没有分片',
        (await uiPartCounts(page))[150],
      );

      // 撤销：200 片回来，还是原来那一组
      const undoStarted = Date.now();
      await undoRedo(page, 'Control+z', '撤销全部删除');
      const back = await readDoc(page);
      observe('L3-撤销用时ms', Date.now() - undoStarted);
      expectThat(
        'L3 撤销',
        back.pages.every((entry) => entry.parts.length === 1) &&
          new Set(back.pages.map((entry) => entry.parts[0]?.seam.group)).size === 1 &&
          back.pages[0].parts[0].seam.group === group,
        '撤销一步，200 页各回来一片，还是原来那一组',
        partCounts(back).filter((n) => n !== 1).length,
      );
      await waitFor(
        '界面里载入过的页的分片回来',
        async () => {
          const counts = await uiPartCounts(page);
          return loaded.every((n) => counts[n - 1] === 1) ? true : null;
        },
        20_000,
        25,
      ).catch(() => undefined);
      const counts = await uiPartCounts(page);
      expectThat(
        'L3 撤销',
        loaded.every((n) => counts[n - 1] === 1),
        '界面里原来载入过分片的页，分片都回来了',
        counts.flatMap((n, i) => (n > 0 ? [i + 1] : [])),
      );
      // 重做：又都删掉
      await undoRedo(page, 'Control+Shift+z', '重做全部删除');
      const again = await readDoc(page, { geometry: false });
      expectThat(
        'L3 重做',
        partCounts(again).every((n) => n === 0),
        '重做一步，200 页的分片又都没了',
        partCounts(again).filter((n) => n > 0).length,
      );
      // 撤销回来，给后面留一份盖着章的
      await undoRedo(page, 'Control+z', '再撤销');
    });

    await step('L4 二百零一页：默认 1-200，全部页不行，2-201 可以', page, async () => {
      await activateDocument(page, FILE_NAME.p201);
      await openDialog(page);
      await chooseFile(page, STAMP400);
      await setWidth(page, 100);
      const first = await dialogState(page);
      observe('L4-默认', {
        range: first.range,
        problems: first.problems,
        summary: first.summary,
        confirm: first.confirm,
      });
      expectThat(
        'L4',
        first.range.custom === true &&
          first.range.text === '1-200' &&
          first.range.allLabel === '全部页（共 201 页）',
        '超过 200 页的文档默认是“页码范围”，填着 1-200（“全部页”那一项写着共 201 页）',
        first.range,
      );
      expectThat(
        'L4',
        first.problems.length === 0 && first.confirm?.disabled === false,
        '默认的 1-200 没有报错，“确定”能点',
        { problems: first.problems, confirm: first.confirm },
      );
      await dialog.screenshot({ path: join(shots, 'seam-seal-l-201-default.png') });
      await setRange(page, null);
      const all = await dialogState(page);
      observe('L4-全部页', {
        range: all.range,
        problems: all.problems,
        summary: all.summary,
        confirm: all.confirm,
      });
      expectThat('L4', all.range.all === true, '点“全部页”选上了', all.range);
      expectThat(
        'L4',
        all.problems.some((p) => p.text === '一次最多盖 200 页，现在选了 201 页'),
        '页码那一行报“一次最多盖 200 页，现在选了 201 页”',
        all.problems,
      );
      expectThat('L4', all.confirm?.disabled === true, '“确定”不能点', all.confirm);
      await dialog.screenshot({ path: join(shots, 'seam-seal-l-201.png') });
      await setRange(page, '1-201');
      const custom = await dialogState(page);
      expectThat(
        'L4',
        custom.problems.some((p) => p.text === '一次最多盖 200 页，现在选了 201 页') &&
          custom.confirm?.disabled === true,
        '写 1-201 也一样报错、不能点',
        custom.problems,
      );
      await setRange(page, '2-201');
      const ok = await dialogState(page);
      expectThat(
        'L4',
        ok.problems.length === 0 && ok.confirm?.disabled === false,
        '写 2-201（200 页）可以：没有报错，“确定”能点',
        { problems: ok.problems, confirm: ok.confirm },
      );
      const took = await stampNow(page);
      observe('L4-2-201 盖章用时ms', took);
      await waitFor(
        '界面上列出新盖的条',
        async () => ((await uiState(page)).selection.length > 0 ? true : null),
        20_000,
        25,
      );
      const ui = await uiState(page);
      expectThat('L4', ui.currentPage === 1, '盖完画布翻到第一个盖的页（第 2 页）', ui.currentPage);
      const doc = await readDoc(page);
      const counts = partCounts(doc);
      expectThat(
        'L4',
        counts[0] === 0 && counts.slice(1).every((n) => n === 1) && counts.length === 201,
        '第 1 页没有，第 2–201 页各一片',
        counts.filter((n) => n !== 1).length,
      );
      const head = doc.pages[1].parts[0];
      const last = doc.pages[200].parts[0];
      expectThat(
        'L4',
        head?.seam.index === 1 &&
          head.seam.count === 200 &&
          last?.seam.index === 200 &&
          last.seam.count === 200,
        '第 2 页是 1/200，第 201 页是 200/200',
        { head: head?.seam, last: last?.seam },
      );
      checkParts('L4', doc, {
        pages: pageRun(1, 200),
        edge: 'right',
        stamp: STAMP400,
        widthMm: 100,
        name: STAMP400.name,
      });
      // 再盖一次 1-201 的不行：引擎也一样不收（界面没拦住的话）
      const direct = shortError(
        await engineTry(page, 'comp.placeSeamSeal', {
          docId: doc.docId,
          baseVersion: doc.version,
          pageIds: doc.pageIds,
          name: STAMP400.name,
          data: STAMP400.buffer.toString('base64'),
          edge: 'right',
          width: 100 * MM,
        }),
      );
      observe('L4-引擎收 201 页', direct);
      expectThat('L4', direct.code === 3005, '直接问引擎：201 页，3005', direct);
    });

    await step('L5 五百页的文档里盖 301–500 页，再“全部删除”：要多久', page, async () => {
      await activateDocument(page, FILE_NAME.p500);
      const took = await stampViaDialog(page, STAMP400, { range: '301-500', width: 100 });
      observe('L5-盖章用时ms', took);
      const ui = await uiState(page);
      expectThat(
        'L5',
        ui.currentPage === 300 && ui.selection.length === 1,
        '画布翻到第 301 页（第一个盖的页），选中了那一条',
        { currentPage: ui.currentPage, selection: ui.selection },
      );
      const doc = await readDoc(page, { geometry: false });
      const counts = partCounts(doc);
      expectThat(
        'L5',
        counts.length === 500 &&
          counts.slice(0, 300).every((n) => n === 0) &&
          counts.slice(300).every((n) => n === 1),
        '只有第 301–500 页各有一片',
        counts.flatMap((n, index) => (n === 1 ? [] : [index + 1])).length,
      );
      const group500 = doc.pages[300].parts[0].seam.group;
      // 选中的是第 301 页（组里最靠前的一页）上的那一条：引擎要把后面 199 页上的同一组找出来
      await installVanishWatch(page);
      await pressDelete(page);
      await waitConfirm(page);
      const started = Date.now();
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await waitFor(
        '全部删除做完',
        async () => ((await uiState(page)).version === ui.version + 1 ? true : null),
        120_000,
        10,
      );
      const settledMs = Date.now() - started;
      const vanish = await vanishResult(page);
      const times = Object.values(vanish.gone);
      observe('L5-全部删除用时', {
        点下去到文档新一版ms: settledMs,
        界面里载入过分片的页数: Object.keys(vanish.gone).length,
        最慢ms: Math.max(0, ...times),
      });
      expectThat('L5', settledMs < 10_000, '五百页的文档里 200 片 10 秒内删完', settledMs);
      const after = await readDoc(page, { geometry: false });
      expectThat(
        'L5',
        partCounts(after).every((n) => n === 0),
        '引擎里 500 页都没有分片了',
        partCounts(after).filter((n) => n > 0).length,
      );
      const history = await engineHistory(page);
      expectThat(
        'L5',
        history.labels.at(-1) === '删除骑缝章（200 片）',
        '撤销栈最后一步是“删除骑缝章（200 片）”',
        history.labels.at(-1),
      );
      // 撤销：200 片回来，还是原来那一组
      await undoRedo(page, 'Control+z', '撤销全部删除');
      const back = await readDoc(page, { geometry: false });
      const backCounts = partCounts(back);
      expectThat(
        'L5 撤销',
        backCounts.slice(0, 300).every((n) => n === 0) &&
          backCounts.slice(300).every((n) => n === 1) &&
          back.pages[300].parts[0].seam.group === group500,
        '撤销一步，第 301–500 页各回来一片，还是原来那一组',
        backCounts.flatMap((n, index) => (n === 1 ? [] : [index + 1])).length,
      );
    });
  } finally {
    await stop(run, 'L');
  }
}

// ---------- 会话 M：只能添加内容的页 ----------

/** 活动文档各页的保真结论（引擎的）：先让引擎马上校验，再等出结论。 */
async function fidelityOfPages(page) {
  const info = await engineDoc(page);
  await engineTry(page, 'fidelity.check', { docId: info.docId, pageIds: info.pageIds });
  return waitFor(
    '保真校验有了结论',
    async () => {
      const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
      return snapshot.pages.every((p) => p.fidelity !== 'pending')
        ? snapshot.pages.map((p) => p.fidelity)
        : null;
    },
    20_000,
    100,
  );
}

/** 界面里各页是不是“只能添加内容”（界面收到保真结论之后才有）。 */
const uiFrozen = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages.map((p) => p.overlayOnly !== undefined && p.overlayOnly !== null);
  });

/**
 * 在页面里记下从现在起界面上发生的事：各页分片个数的变化、弹出的提示框（不算删除确认框）的文字。
 * 状态栏的话另用 `watchStatusTones`。
 */
async function installFailureWatch(page) {
  await page.evaluate(() => {
    window.__failWatch?.unsubscribe?.();
    window.__failWatch?.observer?.disconnect();
    const store = window.__magpdf.store;
    const counts = () => {
      const state = store.getState();
      const doc = state.documents[state.activeDocumentId];
      return doc
        ? doc.snapshot.pages.map((p) => p.objects.filter((o) => o.image?.seam).length)
        : [];
    };
    const watch = {
      t0: performance.now(),
      log: [],
      last: JSON.stringify(counts()),
      noticeKey: '[]',
    };
    const record = (what) =>
      watch.log.push({ t: Math.round(performance.now() - watch.t0), ...what });
    record({ counts: counts() });
    watch.unsubscribe = store.subscribe(() => {
      const now = JSON.stringify(counts());
      if (now !== watch.last) {
        watch.last = now;
        record({ counts: JSON.parse(now) });
      }
    });
    const notices = () =>
      [...document.querySelectorAll('.mg-notice-message')]
        .filter((node) => !node.closest('[aria-label="删除骑缝章"]'))
        .map((node) => node.textContent);
    watch.notices = notices;
    watch.observer = new MutationObserver(() => {
      const now = notices();
      const key = JSON.stringify(now);
      if (key !== watch.noticeKey) {
        watch.noticeKey = key;
        record({ notices: now });
      }
    });
    watch.observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    window.__failWatch = watch;
  });
}

const failureLog = (page) =>
  page.evaluate(() => ({
    log: window.__failWatch.log.slice(),
    notices: window.__failWatch.notices(),
  }));

async function sessionM() {
  const saved = join(work, 'm-save.pdf');
  copyFileSync(FILES.overlay, saved);
  let group = null;
  const FOUR = [0, 1, 2, 3];

  const first = await start([saved]);
  try {
    const { page } = first;
    const statuses = await watchStatusTones(page);

    await step('M1 保真结论：1、3 页只能添加内容', page, async () => {
      const fidelity = await fidelityOfPages(page);
      observe('M1-引擎的保真结论', fidelity);
      expectThat(
        'M1',
        JSON.stringify(fidelity) === JSON.stringify(['overlayOnly', 'ok', 'overlayOnly', 'ok']),
        '1、3 页只能添加内容，2、4 页能改',
        fidelity,
      );
      const frozen = await waitFor(
        '界面知道哪些页只能添加内容',
        async () => {
          const flags = await uiFrozen(page);
          return flags.some(Boolean) ? flags : null;
        },
        10_000,
        50,
      );
      expectThat(
        'M1',
        JSON.stringify(frozen) === JSON.stringify([true, false, true, false]),
        '界面里也是 1、3 页只能添加内容',
        frozen,
      );
      observe(
        'M1-提示条',
        await page.evaluate(() => document.querySelector('.mg-doc-banner')?.textContent ?? null),
      );
      await shot(page, 'm-banner');
    });

    await step('M2 四页都盖：只能添加内容的页也能盖', page, async () => {
      const took = await stampViaDialog(page, STAMP);
      observe('M2-盖章用时ms', took);
      const log = await statuses();
      expectThat(
        'M2',
        log.some((entry) => entry.text === '已在 4 页盖上骑缝章'),
        '状态栏提示“已在 4 页盖上骑缝章”',
        log.map((entry) => entry.text),
      );
      const doc = await readDoc(page);
      group = checkParts('M2', doc, {
        pages: FOUR,
        edge: 'right',
        stamp: STAMP,
        widthMm: 40,
        name: STAMP.name,
      });
      observe(
        'M2-各条',
        doc.pages.map((entry) =>
          entry.parts.map((part) => ({
            added: part.added,
            locked: part.locked,
            pickable: part.pickable,
          })),
        ),
      );
      await checkRendering(page, 'M2', doc, {
        pages: FOUR,
        edge: 'right',
        stamp: STAMP,
        shotName: 'm-composite',
      });
      const ui = await uiState(page);
      expectThat(
        'M2',
        ui.selection.length === 1 && ui.currentPage === 0,
        '画布在第 1 页（只能添加内容的页），选中了那一条',
        { currentPage: ui.currentPage, selection: ui.selection },
      );
      await showTab(page, '属性');
      const props = await propertiesState(page);
      observe('M2-属性面板（第 1 页上的那一条）', props);
      expectThat(
        'M2',
        props.name === '骑缝章 1/4' && props.opacity?.disabled === false,
        '属性面板：骑缝章 1/4，不透明度能改（本次会话里加的，在只能添加内容的页上也能改）',
        props,
      );
      await shot(page, 'm-stamped');
    });

    await step('M3 本次会话里盖的：能删（只能添加内容的页上的也能）', page, async () => {
      await visitAllPages(page, 4);
      let parts = await uiParts(page);
      // 从第 1 页（只能添加内容）上那一条选起，全部删除
      await selectObjects(page, [parts[0].parts[0].id]);
      let version = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await editSettled(page, version + 1, '全部删除');
      let now = await readDoc(page, { geometry: false });
      expectThat(
        'M3 全部删除',
        partCounts(now).every((n) => n === 0),
        '4 页的分片都删了（包括只能添加内容的页上的）',
        partCounts(now),
      );
      let history = await engineHistory(page);
      expectThat(
        'M3 全部删除',
        history.labels.at(-1) === '删除骑缝章（4 片）',
        '撤销栈最后一步是“删除骑缝章（4 片）”',
        history.labels.at(-1),
      );
      await undoRedo(page, 'Control+z', '撤销全部删除');
      now = await readDoc(page, { geometry: false });
      expectThat(
        'M3 撤销',
        JSON.stringify(partCounts(now)) === '[1,1,1,1]' &&
          now.pages[0].parts[0].seam.group === group,
        '撤销一步，4 片都回来，还是原来那一组',
        { counts: partCounts(now), group: now.pages[0].parts[0].seam.group },
      );
      // 只删第 3 页（只能添加内容）上那一条
      await visitAllPages(page, 4);
      parts = await uiParts(page);
      await selectObjects(page, [parts[2].parts[0].id]);
      version = (await uiState(page)).version;
      await pressDelete(page);
      await waitConfirm(page);
      await page.locator(`${CONFIRM} button.mg-seam-delete-only`).click();
      await confirmGone(page);
      await editSettled(page, version + 1, '只删这一条');
      now = await readDoc(page, { geometry: false });
      expectThat(
        'M3 只删这一条',
        JSON.stringify(partCounts(now)) === '[1,1,0,1]',
        '只少了第 3 页那一条',
        partCounts(now),
      );
      await undoRedo(page, 'Control+z', '撤销只删这一条');
      now = await readDoc(page, { geometry: false });
      expectThat(
        'M3 撤销',
        JSON.stringify(partCounts(now)) === '[1,1,1,1]',
        '撤销之后 4 页各一片',
        partCounts(now),
      );
    });

    await step('M4 存盘', page, async () => {
      await saveDoc(page);
      const marks = seamMarks(saved);
      observe('M4-文件里的标记', marks);
      expectThat(
        'M4 文件',
        marks.gids.length >= 4 && marks.gids.includes(group),
        '文件里有这一组的 /GID',
        { marks, group },
      );
    });
  } finally {
    await stop(first, 'M 第一次');
  }

  // 重开：分片不再是本次会话新加的；1、3 页的删不了
  const second = await start([saved]);
  try {
    const { page } = second;
    const statuses = await watchStatusTones(page);

    await step('M5 重开：分片还在，1、3 页还是只能添加内容', page, async () => {
      const fidelity = await fidelityOfPages(page);
      expectThat(
        'M5',
        JSON.stringify(fidelity) === JSON.stringify(['overlayOnly', 'ok', 'overlayOnly', 'ok']),
        '1、3 页还是只能添加内容',
        fidelity,
      );
      await waitFor(
        '界面知道哪些页只能添加内容',
        async () => ((await uiFrozen(page)).some(Boolean) ? true : null),
        10_000,
        50,
      );
      const doc = await readDoc(page);
      const reopened = checkParts('M5', doc, {
        pages: FOUR,
        edge: 'right',
        stamp: STAMP,
        widthMm: 40,
        name: STAMP.name,
        added: false,
      });
      expectThat('M5', reopened === group, '还是盖的那一组', { reopened, group });
      observe(
        'M5-各条',
        doc.pages.map((entry) =>
          entry.parts.map((part) => ({
            added: part.added,
            locked: part.locked,
            pickable: part.pickable,
          })),
        ),
      );
      await checkRendering(page, 'M5', doc, {
        pages: FOUR,
        edge: 'right',
        stamp: STAMP,
        shotName: 'm-reopened-composite',
      });
      // 第 1 页（只能添加内容）上那一条：能不能选、属性面板怎么说
      await goToPage(page, 0);
      const parts = await uiParts(page);
      await selectObjects(page, [parts[0].parts[0].id]);
      await showTab(page, '属性');
      const props = await propertiesState(page);
      observe('M5-属性面板（第 1 页上的那一条）', props);
      expectThat(
        'M5',
        props.name === '骑缝章 1/4' && props.opacity?.disabled === true,
        '属性面板：骑缝章 1/4，不透明度框是灰的（重开后在只能添加内容的页上，属性只能看）',
        props,
      );
      observe(
        'M5-提示条',
        await page.evaluate(() => document.querySelector('.mg-doc-banner')?.textContent ?? null),
      );
      await shot(page, 'm-reopened-props');
      await selectObjects(page, []);
    });

    await step('M6 直接问引擎：删只能添加内容的页上的分片', page, async () => {
      const doc = await readDoc(page, { geometry: false });
      const ids = doc.pages.map((entry) => entry.parts[0].id);
      const ask = async (params) => {
        const now = await engineDoc(page);
        return shortError(
          await engineTry(page, 'edit.delete', {
            docId: now.docId,
            baseVersion: now.version,
            ...params,
          }),
        );
      };
      const frozenOnly = await ask({ ids: [ids[0]] });
      observe('M6-只删第1页那一条', frozenOnly);
      expectThat(
        'M6',
        frozenOnly.code === 3004,
        '只能添加内容的页上重开前就有的分片：删不了，3004',
        frozenOnly,
      );
      const withGroup = await ask({ ids: [ids[1]], withSeamGroup: true });
      observe('M6-选第2页那一条、整组删', withGroup);
      expectThat(
        'M6',
        withGroup.code === 3004,
        '整组删而组里有只能添加内容页上的分片：整条命令被拒绝，3004',
        withGroup,
      );
      expectThat(
        'M6',
        typeof withGroup.message === 'string' && /[一-龥]/.test(withGroup.message),
        '3004 的说明是中文的',
        withGroup,
      );
      const after = await readDoc(page, { geometry: false });
      expectThat(
        'M6',
        JSON.stringify(partCounts(after)) === '[1,1,1,1]' && after.version === doc.version,
        '被拒绝的命令没有改文档（4 片都在，版本不变）',
        { counts: partCounts(after), before: doc.version, after: after.version },
      );
      const single = await ask({ ids: [ids[1]] });
      observe('M6-只删第2页那一条', single);
      expectThat('M6', single.ok === true, '能改的页上的那一条，单独删可以', single);
      const version = (await engineDoc(page)).version;
      await waitFor(
        '界面的版本追上引擎',
        async () => ((await uiState(page)).version === version ? true : null),
        10_000,
        25,
      );
      await undoRedo(page, 'Control+z', '撤销单独删');
      const back = await readDoc(page, { geometry: false });
      expectThat(
        'M6',
        JSON.stringify(partCounts(back)) === '[1,1,1,1]',
        '撤销之后 4 片都在',
        partCounts(back),
      );
    });

    await step('M7 界面里在能改的页上“全部删除”：组里有删不了的，界面怎么说', page, async () => {
      await visitAllPages(page, 4);
      await goToPage(page, 1);
      const parts = await uiParts(page);
      await selectObjects(page, [parts[1].parts[0].id]);
      const before = { ui: await uiState(page), doc: await readDoc(page, { geometry: false }) };
      const said0 = (await statuses()).length;
      await pressDelete(page);
      await waitConfirm(page);
      const ask = await confirmState(page);
      observe('M7-确认框', {
        message: ask.message,
        buttons: ask.buttons.map((button) => button.text),
      });
      await installFailureWatch(page);
      await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
      await confirmGone(page);
      await sleep(3000);
      await shot(page, 'm7-after-delete-all');
      const seen = await failureLog(page);
      const said = (await statuses())
        .slice(said0)
        .map((entry) => `${entry.tone ?? ''}:${entry.text}`);
      const after = { ui: await uiState(page), doc: await readDoc(page, { geometry: false }) };
      observe('M7-现象', {
        分片个数的变化: seen.log
          .filter((entry) => entry.counts)
          .map((entry) => [entry.t, entry.counts.join('')]),
        提示框: seen.notices,
        状态栏: said,
        选区: after.ui.selection.length,
        版本: [before.ui.version, after.ui.version],
        引擎里的分片: partCounts(after.doc),
      });
      expectThat(
        'M7',
        JSON.stringify(partCounts(after.doc)) === '[1,1,1,1]' &&
          after.doc.version === before.doc.version,
        '什么也没删：引擎里 4 片都在，版本没变',
        { counts: partCounts(after.doc), before: before.doc.version, after: after.doc.version },
      );
      const stripUi = (await uiPartCounts(page))[1];
      expectThat(
        'M7',
        stripUi === 1,
        '界面里第 2 页那一条还在（没删成就别留着“已经删了”的样子）',
        stripUi,
      );
      const explained = seen.notices.length > 0 || said.length > 0;
      expectThat('M7', explained, '删不成时界面上有一句说明（状态栏或提示框）：没删掉，为什么', {
        提示框: seen.notices,
        状态栏: said,
      });
    });

    await step('M8 界面里在只能添加内容的页上“全部删除”', page, async () => {
      await goToPage(page, 0);
      const parts = await uiParts(page);
      await selectObjects(page, [parts[0].parts[0].id]);
      const before = await readDoc(page, { geometry: false });
      const said0 = (await statuses()).length;
      await pressDelete(page);
      const asked = await page
        .locator(CONFIRM)
        .waitFor({ state: 'visible', timeout: 3_000 })
        .then(
          () => true,
          () => false,
        );
      observe('M8-出了确认框吗', asked);
      await installFailureWatch(page);
      if (asked) {
        await page.locator(`${CONFIRM} button.mg-seam-delete-all`).click();
        await confirmGone(page);
      }
      await sleep(2500);
      await shot(page, 'm8-after-delete-all');
      const seen = await failureLog(page);
      const said = (await statuses())
        .slice(said0)
        .map((entry) => `${entry.tone ?? ''}:${entry.text}`);
      const after = await readDoc(page, { geometry: false });
      observe('M8-现象', {
        分片个数的变化: seen.log
          .filter((entry) => entry.counts)
          .map((entry) => [entry.t, entry.counts.join('')]),
        提示框: seen.notices,
        状态栏: said,
        引擎里的分片: partCounts(after),
      });
      expectThat(
        'M8',
        JSON.stringify(partCounts(after)) === '[1,1,1,1]' && after.version === before.version,
        '什么也没删：4 片都在，版本没变',
        { counts: partCounts(after), before: before.version, after: after.version },
      );
      // 这一页上重开前就有的对象，Delete 本来就是不处理的（和别的原有对象一样，不问、不动），说明靠页面顶上那条提示条
      const banner = await page.evaluate(
        () => document.querySelector('.mg-doc-banner')?.textContent ?? null,
      );
      observe('M8-提示条', banner);
      expectThat(
        'M8',
        banner !== null && banner.includes('第 1、3 页无法安全修改原有内容'),
        '这一页没法改，页面顶上的提示条一直在说',
        banner,
      );
      // 编辑菜单里的“删除”灰着，悬停写着为什么
      await selectObjects(page, [parts[0].parts[0].id]);
      await page.locator('.mg-menubar .mg-menu', { hasText: '编辑' }).click();
      const entry = page.locator('.mg-menubar .mg-menu-item', {
        has: page.locator('.mg-menu-label', { hasText: /^删除$/ }),
      });
      const menu = { disabled: await entry.isDisabled(), title: await entry.getAttribute('title') };
      await page.keyboard.press('Escape');
      expectThat(
        'M8',
        menu.disabled && menu.title === '这一页只能添加内容，原有的对象不能删除',
        '编辑菜单里的“删除”灰着，写着为什么',
        menu,
      );
    });
  } finally {
    await stop(second, 'M 重开', { expectedProblems: true });
  }
}

// ---------- 会话 N：和打印、拆分、批量生成一起 ----------

async function sessionN() {
  const run = await start([FILES.five]);
  const { page } = run;
  try {
    const statuses = await watchStatusTones(page);
    const stripAt = (thumb, entryWidth, k) => {
      // 条贴着右边：量页面右边 `reach` pt 里的颜色
      const scale = thumb.width / entryWidth;
      return { x: thumb.width - 12 * scale, y: 0, width: 12 * scale, height: thumb.height, k };
    };

    await step('N1 盖章', page, async () => {
      await stampViaDialog(page, STAMP);
      const doc = await readDoc(page, { geometry: false });
      expectThat(
        'N1',
        partCounts(doc).every((n) => n === 1),
        '5 页各一片',
        partCounts(doc),
      );
    });

    await step('N2 打印对话框：预览里有骑缝章，不报错', page, async () => {
      await selectObjects(page, []);
      await menuItem(page, '文件', '打印…');
      const dialog = page.locator('.mg-print-dialog');
      await dialog.waitFor({ timeout: 10_000 });
      const select = dialog.locator('select').first();
      await waitFor(
        '打印机列表有了',
        async () => (await select.locator('option').count()) > 0,
        10_000,
      );
      const printers = await select.locator('option').allTextContents();
      observe('N2-打印机', printers);
      if (printers.some((name) => name.includes('Microsoft Print to PDF')))
        await select.selectOption('Microsoft Print to PDF');
      const preview = dialog.locator('.mg-print-sheet img');
      const src = await waitFor(
        '预览出来了',
        async () => {
          if ((await dialog.locator('.mg-print-stale').count()) > 0) return null;
          const value = (await preview.count()) > 0 ? await preview.getAttribute('src') : null;
          return value?.startsWith('data:image/png;base64,') ? value : null;
        },
        20_000,
        100,
      );
      const stats = await colorStats(page, src.slice('data:image/png;base64,'.length), {
        x: 0,
        y: 0,
        width: 100_000,
        height: 100_000,
      });
      observe('N2-预览里的彩色', {
        colored: stats.colored,
        hue: stats.hue === null ? null : round1(stats.hue),
        width: stats.width,
        height: stats.height,
      });
      expectThat(
        'N2',
        stats.colored > 30,
        '预览（第 1 页）里有骑缝章的颜色（只有那一条是有颜色的）',
        stats,
      );
      const want = stripHue(0, 5, STAMP.width);
      const diff = stats.hue === null ? Infinity : Math.abs(((stats.hue - want + 540) % 360) - 180);
      expectThat(
        'N2',
        diff <= 15,
        `预览里骑缝章的色相约 ${round1(want)}°（第 1 条）`,
        stats.hue === null ? null : round1(stats.hue),
      );
      // 页面是 A5、纸是 A4：对话框照例提示“页面为 …，纸张为 …”，这是测试页面的大小引起的，和骑缝章无关；别的提示、报错都不该有
      const warnings = await dialog.locator('.mg-print-warning').allTextContents();
      const errors = await dialog
        .locator('.mg-template-error, .mg-print-error, .mg-print-clipped-note')
        .allTextContents();
      observe('N2-对话框里的提示', { warnings, errors });
      expectThat('N2', errors.length === 0, '打印对话框里没有报错、没有“超出纸张”的说明', errors);
      expectThat(
        'N2',
        warnings.every((text) => /^页面为 [\d.]+×[\d.]+ mm，纸张为 [\d.]+×[\d.]+ mm。/.test(text)),
        '提示条只有页面和纸张大小不一样的那一句（A5 页打在 A4 纸上）',
        warnings,
      );
      await shot(page, 'n-print-dialog');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    });

    await step('N3 按网格拆分（1×2）', page, async () => {
      const source = await uiState(page);
      await page.evaluate(
        (id) => window.__magpdf.store.getState().setPageSelection(id, [0]),
        source.id,
      );
      await menuItem(page, '页面', '按网格拆分…');
      const dialog = page.locator('.mg-split-dialog');
      await dialog.waitFor({ timeout: 10_000 });
      await dialog.locator('.mg-split-presets button', { hasText: '1×2' }).click();
      const summaryText = await dialog
        .locator('.mg-split-settings .mg-dialog-meta')
        .first()
        .textContent();
      observe('N3-拆分对话框', summaryText);
      expectThat('N3', /拆成 2 页/.test(summaryText ?? ''), '拆成 2 页', summaryText);
      await shot(page, 'n-split-dialog');
      const said0 = (await statuses()).length;
      await dialog.locator('button[type="submit"]').click();
      try {
        await dialog.waitFor({ state: 'detached', timeout: 10_000 });
      } catch (error) {
        const text = await dialog.locator('.mg-template-error').allTextContents();
        throw new Error(`点了“拆分”对话框没关：${JSON.stringify(text)}`, { cause: error });
      }
      await waitFor(
        '拆出来的 2 页新文档打开了',
        async () => {
          const now = await uiState(page);
          return now.id !== source.id && now.pages === 2 ? now : null;
        },
        30_000,
        50,
      );
      const verdict = await waitFor(
        '拆分的结论',
        async () =>
          (await statuses())
            .slice(said0)
            .map((entry) => entry.text)
            .find((text) => text.startsWith('拆分完成') && !text.includes('正在检查条码')),
        60_000,
        100,
      );
      observe(
        'N3-状态栏',
        (await statuses()).slice(said0).map((entry) => entry.text),
      );
      expectThat(
        'N3',
        verdict === '拆分完成，共 2 页，没有找到条码',
        '状态栏：拆分完成，共 2 页，没有找到条码',
        verdict,
      );
      expectThat(
        'N3',
        (await page.locator('.mg-barcode-dialog').count()) === 0,
        '没有弹条码检查的结果对话框',
        await page.locator('.mg-barcode-dialog').count(),
      );
      const doc = await engineDoc(page);
      for (const [k, pageId] of doc.pageIds.entries()) {
        const entry = (await engineRequest(page, 'doc.snapshot', { docId: doc.docId })).pages[k];
        const thumb = await renderPage(page, doc.docId, pageId);
        const stats = await colorStats(page, thumb.png, stripAt(thumb, entry.width, k));
        observe(`N3-拆出的第 ${k + 1} 页右边`, {
          colored: stats.colored,
          hue: stats.hue === null ? null : round1(stats.hue),
        });
        expectThat(
          `N3 第 ${k + 1} 页`,
          stats.colored > 10,
          '右边缘有骑缝章的颜色（原来第 1 页上的那一条被带过来了）',
          stats.colored,
        );
      }
      await shot(page, 'n-split-result');
    });

    await step('N4 批量生成（2 张）', page, async () => {
      await activateDocument(page, FILE_NAME.five);
      const before = await page.evaluate(
        () => window.__magpdf.store.getState().documentOrder.length,
      );
      const said0 = (await statuses()).length;
      await menuItem(page, '文件', '批量生成…');
      const dialog = page.locator('.mg-batch-dialog');
      await dialog.waitFor({ timeout: 10_000 });
      await dialog.locator('input').nth(0).fill('2');
      const button = dialog.locator('button[type="submit"]');
      await waitFor('“生成”能点了', () => button.isEnabled(), 15_000);
      observe(
        'N4-批量生成对话框',
        (await dialog.locator('.mg-dialog-meta, .mg-batch-pages').allTextContents()).slice(0, 4),
      );
      await shot(page, 'n-batch-dialog');
      await button.click();
      try {
        await dialog.waitFor({ state: 'detached', timeout: 10_000 });
      } catch (error) {
        const text = await dialog.locator('.mg-template-error').allTextContents();
        throw new Error(`点了“生成”对话框没关：${JSON.stringify(text)}`, { cause: error });
      }
      await waitFor(
        '生成的 10 页新文档打开了',
        async () => {
          const now = await uiState(page);
          return now.pages === 10 ? now : null;
        },
        30_000,
        50,
      );
      observe(
        'N4-状态栏',
        (await statuses()).slice(said0).map((entry) => entry.text),
      );
      const documents = await page.evaluate(
        () => window.__magpdf.store.getState().documentOrder.length,
      );
      expectThat('N4', documents === before + 1, '多了一份新文档', { before, documents });
      const doc = await engineDoc(page);
      const snapshot = await engineRequest(page, 'doc.snapshot', { docId: doc.docId });
      for (const k of [0, 5, 9]) {
        const thumb = await renderPage(page, doc.docId, doc.pageIds[k]);
        const stats = await colorStats(page, thumb.png, stripAt(thumb, snapshot.pages[k].width, k));
        observe(`N4-生成的第 ${k + 1} 页右边`, {
          colored: stats.colored,
          hue: stats.hue === null ? null : round1(stats.hue),
        });
        expectThat(
          `N4 第 ${k + 1} 页`,
          stats.colored > 10,
          '右边缘有骑缝章的颜色（模板上的条被带过来了）',
          stats.colored,
        );
      }
      await shot(page, 'n-batch-result');
    });
  } finally {
    await stop(run, 'N');
  }
}

// ---------- 跑起来 ----------

const runSession = async (name, body) => {
  if (only.length > 0 && !only.includes(name)) return;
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
  await runSession('A', () => sessionA());
  await runSession('B', () => sessionB());
  await runSession('C', () => sessionC());
  await runSession('D', () => sessionD());
  await runSession('E', () => sessionE());
  await runSession('F', () => sessionF());
  await runSession('G', () => sessionG());
  await runSession('H', () => sessionH());
  await runSession('I', () => sessionI());
  await runSession('J', () => sessionJ());
  await runSession('K', () => sessionK());
  await runSession('L', () => sessionL());
  await runSession('M', () => sessionM());
  await runSession('N', () => sessionN());
  summary.known = known;
  console.log(JSON.stringify(summary));
  if (known.length > 0) {
    console.log(`已知的、和骑缝章无关的问题（不算在发现的问题里）：${known.length} 条`);
    for (const line of known) console.log(`  ${line}`);
  }
  if (findings.length > 0 || failures.length > 0) {
    console.log(`发现的问题 ${findings.length} 条，步骤失败 ${failures.length} 个`);
    console.log(JSON.stringify({ findings, failures }, null, 1));
    process.exitCode = 1;
  } else {
    console.log('骑缝章：通过');
  }
} finally {
  // 出了意外没来得及停的程序，这里关掉（只关这个脚本自己起的）
  for (const run of liveRuns) {
    await run.browser?.close().catch(() => undefined);
    if (isRunning(run.app.pid)) run.app.kill();
  }
  // 生成的 PDF 和存盘重开用的文件留在 target/se-seam-seal-work/ 里
}
process.exit(process.exitCode ?? 0);
