/**
 * 拆开内容组（Form XObject，引擎方法 `edit.explodeForm`，《用户手册》5.6，《交互设计》第 37 行）：在真的桌面程序里，
 * 把界面的四个入口（选择工具双击、「对象」菜单、图层面板右键菜单、属性面板按钮）、状态栏、历史记录和引擎
 * （保真校验、试拆、撤销重做、存盘重开）连起来跑一遍。样本 PDF 都由脚本自己手拼（对象、交叉引用表自己算偏移），
 * 写法照 `engine/magpdf-engine/src/edit/form_explode/tests*`：页面内容流里 `Do` 之前明写 `0 0 0 rg 0 0 0 RG`，
 * 内容组里只用 DeviceRGB，才过得了页面的保真校验和拆开前的试拆。
 *
 * 分几次起程序（每次一份新的数据目录；`MAGPDF_E2E_ONLY` 可以只跑其中几次）：
 *   A 四个入口：选择工具双击、对象菜单、图层右键菜单、属性面板按钮各拆一份新样本；状态栏、对象表、选中、图层行、历史
 *   B 外观不变：十一种样本（/Matrix、页面上的 cm、越出 BBox、子对象的剪切、图片、文字、叠色、上下压着别的对象）
 *     拆之前拆之后各截一张画布、各取一张引擎的缩略图，逐像素比
 *   C 拆完能改、撤销重做、历史面板：拖一个子对象、改填充色、删除，别的不动；一路撤销到头、重做到头；历史面板点早的一步再点回来
 *   D 保存重开：增量保存（Ctrl+S）、完整重写（doc.save 的 full）各一份；拆完存、拆完改了一个子对象再存，重开
 *   E 同一个 XObject 用了两次（同页两个 Do、第二页一个 Do）、嵌套的内容组
 *   F 拒绝：外面套着剪切、透明组、可选内容图层、空的、组件、不是内容组的对象，状态栏、对象表、历史、画面、“已修改”都不动；
 *     灰度、CMYK、专色、渐变、文字字距、叠印（原版 PDFium 写不好、默认链接的修补版写得对）拆得开、画面不变
 *   G 只能添加内容的页：两页共用一条内容流的文档、校验还没做完时点
 *   H 界面状态：没选、选了多个、选的不是内容组；锁定、隐藏；别的工具下双击；双击文字、组件、空白处；连点
 *   I 大的内容组：2000 个对象拆开用了多久、“正在拆开内容组…”、界面卡不卡、图层面板、撤销重做；5001 个被拒绝；
 *     引擎答完到界面换上新对象表之间再点一下按钮
 *   J 和别的功能一起：打印对话框预览、字体面板、放一个组件再一步步撤销重做
 *   K 真实来源的 PDF（只借引擎，不碰界面）：本脚本自己拼的两份作对照，再是语料库、PDFium 测试资源、浏览器打印出来的、
 *     内置标签模板，把里面的内容组逐个拆一遍，数拆得开的、记拒绝的原因
 *   L 内置标签模板里引擎当作内容组的组件：界面当组件看，四个入口都不能拆，引擎直接拆答 4004
 *
 * 程序的行为和任务书、用户手册不一致时，那条断言照期望写：不过的记进“发现的问题”，脚本接着往下走，
 * 最后统一打印，并以非零退出码结束；脚本自己的步骤出了错（找不到元素、等不到状态）记进“步骤失败”，一样接着走。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/form-explode.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_ONLY      只跑哪几次（字母，逗号隔开，如 A,C），调试脚本用；平常不设
 *   MAGPDF_E2E_PDFIUM    PDFium 测试资源的目录（K 用），默认 D:\pdfium-src\pdfium\testing\resources；没有就跳过那一部分
 *
 * 结果打印成一行 JSON（各步实际看到的文字、数值、用时），截图存到 tests/out/e2e/form-explode-*.png。生成的 PDF 和存盘
 * 重开用的文件放在 target/fe-form-explode-work/，跑完留着，方便看。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  canvasIdle,
  cleanUp,
  connect,
  editSettled,
  engineDoc,
  engineRequest,
  engineTry,
  invokeTry,
  isRunning,
  launchApp,
  menuItem,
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
const work = join(repo, 'target/fe-form-explode-work');
rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
mkdirSync(work, { recursive: true });
const only = (process.env.MAGPDF_E2E_ONLY ?? '').split(',').filter(Boolean);
const pdfiumResources =
  process.env.MAGPDF_E2E_PDFIUM ?? 'D:\\pdfium-src\\pdfium\\testing\\resources';

/** 界面和引擎里的文字（任务书、用户手册里的原话） */
const TEXT = {
  exploding: '正在拆开内容组…',
  exploded: (n) => `已拆开内容组：${n} 个对象可以单独修改（Ctrl+Z 撤销）`,
  overlayOnly: '这一页只能添加内容，无法拆开原有的内容组',
  lossy: '拆开后外观会变，不能拆开这个内容组',
  unsure: '没法确认拆开后外观不变，不能拆开这个内容组',
  component: '这是一个组件，请在属性面板里改它的参数',
  ocr: '识别出来的文字层不能拆开',
  empty: '这个内容组是空的',
  tooMany: (n) => `这个内容组里有 ${n} 个对象，太多了，不能拆开`,
  notForm: '这个对象不是内容组',
  menuLabel: '拆开内容组',
  hint: '拆开后，里面的对象可以单独选中和修改。拆开后不再合回去，可以撤销。',
  historyLabel: '拆开内容组',
};
/** 协议里的错误码 */
const CODE = { notFound: 3002, overlayOnly: 3004, notForm: 3005, notExplodable: 4004 };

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
      .screenshot({ path: join(shots, `form-explode-failure-${name.split(' ')[0]}.png`) })
      .catch(() => undefined);
    // 把可能还开着的菜单、编辑框关掉，免得拖累后面的步骤
    await page.keyboard.press('Escape').catch(() => undefined);
  }
  summary.steps[name] = Number(((Date.now() - started) / 1000).toFixed(1));
}

/** 截图：整个窗口，或者一块（窗口里的矩形，CSS 像素）。 */
async function shot(page, name, clip = null) {
  await page.screenshot({
    path: join(shots, `form-explode-${name}.png`),
    ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height } } : {}),
  });
}

const near = (actual, expected, tolerance) =>
  typeof actual === 'number' && Math.abs(actual - expected) <= tolerance;
const round1 = (value) => (typeof value === 'number' ? Number(value.toFixed(1)) : value);
const round2 = (value) => (typeof value === 'number' ? Number(value.toFixed(2)) : value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- 起程序、停程序 ----------

/** 这个脚本起的、还没停的程序：脚本出了意外时在最后统一关掉（只关自己起的）。 */
const liveRuns = new Set();

/**
 * 起一个程序，连上，返回 `{ app, browser, page, scratch, problems }`。
 * 页面里的异常、控制台报错记在 `problems` 里，`stop` 时统一查。
 */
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
        problems.push(`控制台报错（${currentStep}）：${message.text().slice(0, 240)}`);
      }
    });
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    if (files.length > 0 && options.settle !== false) {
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
 * 读颜色失败：选中着一个对象时它从页面上没了（撤销它的出现，或者这里拆开选中的内容组），属性面板的“颜色”一节按
 * 新版本重新挂载，去向引擎读已经没了的对象的颜色，引擎答 3002，界面往控制台写一行；界面上看不出什么。
 * 收到 `doc.changed` 就去掉没了的对象之后不该再有：单独收集，最后核对一次都没有（和别的控制台报错分开算）。
 */
const COLOR_READ_ERROR = /读颜色失败 \{code: 3002/;
const colorReadErrors = [];

/**
 * 停程序。`expectedProblems` 为真时（故意让引擎报错的会话）页面里的控制台报错只记下来，不算问题；异常照样算。
 */
async function stop(run, name, { expectedProblems = false } = {}) {
  if (run.problems.length > 0) observe(`${name}-页面报错`, run.problems.slice(0, 6));
  const unrelated = run.problems.filter((text) => COLOR_READ_ERROR.test(text));
  colorReadErrors.push(...unrelated.map((text) => `${name}：${text}`));
  const rest = run.problems.filter((text) => !unrelated.includes(text));
  const bad = expectedProblems ? rest.filter((text) => text.startsWith('页面里抛了异常')) : rest;
  expectThat(
    `${name} 页面报错`,
    bad.length === 0,
    expectedProblems
      ? '整个会话里页面没有抛未处理的异常'
      : '整个会话里页面没有抛异常、控制台没有报错',
    rest.slice(0, 6),
  );
  await run.browser?.close().catch(() => undefined);
  if (isRunning(run.app.pid)) run.app.kill();
  liveRuns.delete(run);
  await sleep(500);
  await cleanUp(run.scratch);
}

// ---------- 拼 PDF ----------

const latin1 = (text) => Buffer.from(text, 'latin1');

/** 一个流对象的整体（字典加流）。 */
function streamObject(dict, data) {
  const body = Buffer.isBuffer(data) ? data : latin1(data);
  return Buffer.concat([
    latin1(`<< ${dict} /Length ${body.length} >>\nstream\n`),
    body,
    latin1('\nendstream'),
  ]);
}

/**
 * 一份 PDF：1 号是目录、2 号是页面树，别的对象按 `add` 的先后编号；交叉引用表按实际字节算。
 * 写法照 `form_explode/tests.rs` 里的 `build_pdf`。
 */
class Pdf {
  constructor() {
    this.objs = [null, null];
    this.kids = [];
  }

  /** 加一个对象，返回它的编号。 */
  add(body) {
    this.objs.push(body);
    return this.objs.length;
  }

  stream(dict, data) {
    return this.add(streamObject(dict, data));
  }

  /** 加一页（`dict` 是页字典里 /Type、/Parent 以外的内容），返回页对象的编号。 */
  page(dict) {
    const number = this.add(`<< /Type /Page /Parent 2 0 R ${dict} >>`);
    this.kids.push(number);
    return number;
  }

  bytes() {
    this.objs[0] = '<< /Type /Catalog /Pages 2 0 R >>';
    this.objs[1] = `<< /Type /Pages /Kids [${this.kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${this.kids.length} >>`;
    const parts = [latin1('%PDF-1.7\n')];
    let size = parts[0].length;
    const offsets = [];
    this.objs.forEach((body, index) => {
      offsets.push(size);
      const chunk = Buffer.concat([
        latin1(`${index + 1} 0 obj\n`),
        Buffer.isBuffer(body) ? body : latin1(body),
        latin1('\nendobj\n'),
      ]);
      parts.push(chunk);
      size += chunk.length;
    });
    let tail = `xref\n0 ${this.objs.length + 1}\n0000000000 65535 f \n`;
    for (const at of offsets) tail += `${String(at).padStart(10, '0')} 00000 n \n`;
    tail += `trailer\n<< /Size ${this.objs.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`;
    parts.push(latin1(tail));
    return Buffer.concat(parts);
  }
}

/**
 * 页面内容开头把填充色、描边色都明着设成 RGB：原版 PDFium 会把默认灰度写成 RGB，页面保真校验认为颜色空间“变了”，整页不让改。
 * 默认链接的修补版没有这个问题，明着设是让样本在两种 PDFium 上都能改。
 */
const RGB = '0 0 0 rg 0 0 0 RG';
/** 三个纯色块：红、蓝、绿，在 BBox [0 0 120 70] 里。 */
const BLOCKS = '1 0 0 rg 0 0 40 20 re f 0 0 1 rg 50 10 40 30 re f 0 0.6 0 rg 10 40 30 20 re f';
/** 标准字体 Helvetica 的字体资源。 */
const HELVETICA = '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>';
/** 下面一块灰、中间是内容组（平移到 (20,10)）、上面一块黑，压在内容组的红块、蓝块边上。 */
const LAYERED = `${RGB} 0.5 0.5 0.5 rg 15 5 60 40 re f q 1 0 0 1 20 10 cm /Fm1 Do Q 0 0 0 rg 40 20 30 30 re f`;
/** `LAYERED` 里拆开之后三个子对象在页面上的包围盒（PDF 用户空间，`[left, bottom, right, top]`）：红、蓝、绿。 */
const LAYERED_CHILDREN = [
  [20, 10, 60, 30],
  [70, 20, 110, 50],
  [30, 50, 60, 70],
];

/** 加一个内容组（外部对象流），返回编号。 */
function makeForm(pdf, { data = BLOCKS, bbox = [0, 0, 120, 70], dict = '', resources = '' } = {}) {
  return pdf.stream(
    `/Type /XObject /Subtype /Form /BBox [${bbox.join(' ')}] ${dict} /Resources << ${resources} >>`,
    data,
  );
}

/** 加一页：`xobjects` 是页面资源里的外部对象（名字 → 编号），`content` 是页面内容流。 */
function addPage(
  pdf,
  { media = [0, 0, 300, 200], extra = '', resources = '', xobjects = {}, content },
) {
  const contents = pdf.stream('', content);
  const names = Object.entries(xobjects)
    .map(([name, number]) => `/${name} ${number} 0 R`)
    .join(' ');
  return pdf.page(
    `/MediaBox [${media.join(' ')}] ${extra} /Contents ${contents} 0 R /Resources << /XObject << ${names} >> ${resources} >>`,
  );
}

/**
 * 一页上放一个内容组（`/Fm1`）：`form`（内容流）、`bbox`、`formDict`、`formResources` 是内容组的，
 * `content` 是页面内容流（默认把内容组平移到 (20,10) 画一次）。`formRef` 给了就用现成的内容组（几页共用）。
 */
function formPage(pdf, o = {}) {
  const form =
    o.formRef ??
    makeForm(pdf, {
      data: o.form ?? BLOCKS,
      bbox: o.bbox,
      dict: o.formDict,
      resources: o.formResources,
    });
  addPage(pdf, {
    media: o.media,
    extra: o.pageExtra,
    resources: o.pageResources,
    xobjects: { Fm1: form, ...(o.xobjects ?? {}) },
    content: o.content ?? `${RGB} q 1 0 0 1 20 10 cm /Fm1 Do Q`,
  });
  return form;
}

/** 把 PDF 写到工作目录，返回路径。 */
function writePdf(name, pdf) {
  const path = join(work, name);
  writeFileSync(path, pdf.bytes());
  return path;
}

/** `pages` 页，每页都是“灰、内容组、黑”的 `LAYERED`。 */
function layeredPdf(pages) {
  const pdf = new Pdf();
  for (let i = 0; i < pages; i++) formPage(pdf, { content: LAYERED });
  return pdf;
}

/** 二乘二的 RGB 图（红绿蓝黄）和带软蒙版的另一张。 */
function addImages(pdf) {
  const rgb = pdf.stream(
    '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8',
    Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]),
  );
  const mask = pdf.stream(
    '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8',
    Buffer.from([255, 128, 128, 255]),
  );
  const masked = pdf.stream(
    `/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${mask} 0 R`,
    Buffer.from([255, 0, 255, 0, 255, 255, 0, 0, 0, 128, 128, 128]),
  );
  return { rgb, masked };
}

/**
 * 外观不变的十一种样本，每种一页（300×200 pt）。`children` 是拆开后应当有几个对象。
 * 内容组的位置都在页面左下一带，页面上的 cm 各来一点平移、缩放、旋转。
 */
const LOOKS = [
  {
    name: '平移',
    children: 3,
    // 这一页上只有内容组：选择工具双击它的蓝块；`matrix` 是内容组坐标到页面的总矩阵，拿它算子对象该在的位置
    how: 'dblclick',
    at: { x: 100, y: 165 },
    matrix: [1, 0, 0, 1, 20, 10],
    build: (pdf) => formPage(pdf, {}),
  },
  {
    name: 'Matrix',
    children: 3,
    matrix: chain([0.8, 0.2, -0.2, 0.8, 30, 5], [1, 0, 0, 1, 20, 10]),
    build: (pdf) => formPage(pdf, { formDict: '/Matrix [0.8 0.2 -0.2 0.8 30 5]' }),
  },
  {
    name: '页面缩放',
    children: 3,
    matrix: [1.6, 0, 0, 1.6, 20, 10],
    build: (pdf) => formPage(pdf, { content: `${RGB} q 1.6 0 0 1.6 20 10 cm /Fm1 Do Q` }),
  },
  {
    name: '页面旋转',
    children: 3,
    // 外面套着旋转：内容组原来的包围盒是外框，偏大
    exactBox: false,
    matrix: [0.9, 0.4, -0.4, 0.9, 80, 5],
    build: (pdf) => formPage(pdf, { content: `${RGB} q 0.9 0.4 -0.4 0.9 80 5 cm /Fm1 Do Q` }),
  },
  {
    name: 'Matrix 加旋转缩放',
    children: 3,
    exactBox: false,
    matrix: chain(chain([0.8, 0, 0, 0.8, 5, 5], [1, 0, 0, 1, 3, 4]), [1, 0.8, -0.8, 1, 110, 10]),
    build: (pdf) =>
      formPage(pdf, {
        formDict: '/Matrix [0.8 0 0 0.8 5 5]',
        content: `${RGB} q 1 0.8 -0.8 1 110 10 cm 1 0 0 1 3 4 cm /Fm1 Do Q`,
      }),
  },
  {
    name: '越出 BBox',
    children: 4,
    // 橙色条伸出 BBox 的左边和下边：BBox 之外的部分被裁掉，剪切路径跟着子对象走。拆开后露出来的正好是 BBox
    visible: [20, 10, 125, 85],
    build: (pdf) =>
      formPage(pdf, {
        form: `${BLOCKS} 1 0.5 0 rg -20 -10 200 20 re f`,
        bbox: [0, 0, 70, 50],
        content: `${RGB} q 1.5 0 0 1.5 20 10 cm /Fm1 Do Q`,
      }),
  },
  {
    name: '子对象自带剪切',
    children: 4,
    // 紫色块被剪到三个色块里面去了，剩下的是三个色块的范围
    visible: [20, 10, 146, 94],
    build: (pdf) =>
      formPage(pdf, {
        form: `${BLOCKS} q 5 5 50 30 re W n 0.5 0 0.5 rg 0 0 100 60 re f Q`,
        content: `${RGB} q 1.4 0 0 1.4 20 10 cm /Fm1 Do Q`,
      }),
  },
  {
    name: '图片',
    children: 2,
    build: (pdf) => {
      const { rgb, masked } = addImages(pdf);
      return formPage(pdf, {
        form: 'q 80 0 0 50 5 5 cm /Im1 Do Q q 80 0 0 50 100 40 cm /Im2 Do Q',
        bbox: [0, 0, 200, 100],
        formResources: `/XObject << /Im1 ${rgb} 0 R /Im2 ${masked} 0 R >>`,
        content: `${RGB} q 1 0 0 1 20 20 cm /Fm1 Do Q`,
      });
    },
  },
  {
    name: '文字',
    children: 2,
    // 第一行比 BBox（宽 120）长，右边剪到 20 + 1.3 × 120
    visible: [33.64, 59.27, 176, 114.34],
    build: (pdf) =>
      formPage(pdf, {
        form: 'BT /F1 24 Tf 10 40 Td (Hello Form) Tj ET 0.8 0 0 rg BT /F1 16 Tf 10 15 Td (second line) Tj ET',
        formResources: HELVETICA,
        content: `${RGB} q 1.3 0 0 1.3 20 40 cm /Fm1 Do Q`,
      }),
  },
  {
    name: '叠色路径',
    children: 5,
    // 五个互相压着的路径：红、蓝、绿、黄，最上面一个描边的框，先后一错颜色就变
    build: (pdf) =>
      formPage(pdf, {
        form: '1 0 0 rg 0 0 70 50 re f 0 0 1 rg 20 15 70 50 re f 0 0.6 0 rg 40 30 70 40 re f 1 0.8 0 rg 60 5 50 60 re f 0.2 0.2 0.2 RG 3 w 10 10 100 55 re S',
        content: `${RGB} q 1.5 0 0 1.5 30 15 cm /Fm1 Do Q`,
      }),
  },
  {
    name: '上下压着别的对象',
    children: 3,
    how: 'dblclick',
    at: { x: 100, y: 165 },
    boxes: LAYERED_CHILDREN,
    build: (pdf) => formPage(pdf, { content: LAYERED }),
  },
  // 页面本身的属性：转过方向、可见区域不从原点开始。子对象的位置是用户空间里的，界面按页面的方向和可见区域换成显示坐标
  // 选择工具双击：位置是显示坐标（左上角为原点），对着内容组里的蓝块——用户空间的 (100, 35) 按页面的方向换过去
  {
    name: '页面转 90 度',
    children: 3,
    how: 'dblclick',
    at: { x: 35, y: 100 },
    show: { zoom: 1.2 },
    build: (pdf) => formPage(pdf, { pageExtra: '/Rotate 90' }),
  },
  {
    name: '页面转 270 度',
    children: 3,
    how: 'dblclick',
    at: { x: 165, y: 200 },
    show: { zoom: 1.2 },
    build: (pdf) => formPage(pdf, { pageExtra: '/Rotate 270' }),
  },
  {
    name: '可见区域不从原点开始',
    children: 3,
    how: 'dblclick',
    at: { x: 70, y: 145 },
    build: (pdf) => formPage(pdf, { pageExtra: '/CropBox [30 20 250 180]' }),
  },
];

function looksPdf() {
  const pdf = new Pdf();
  for (const look of LOOKS) look.build(pdf);
  return pdf;
}

/** 改、撤销重做用的：第 1 页“灰、内容组、黑”，第 2 页是内容组里放了两行文字（BBox 放宽，文字不被裁）。 */
function editPdf() {
  const pdf = new Pdf();
  formPage(pdf, { content: LAYERED });
  formPage(pdf, {
    form: 'BT /F1 24 Tf 10 40 Td (Hello Form) Tj ET 0.8 0 0 rg BT /F1 16 Tf 10 15 Td (second line) Tj ET',
    bbox: [0, 0, 200, 70],
    formResources: HELVETICA,
    content: `${RGB} q 1.3 0 0 1.3 20 40 cm /Fm1 Do Q`,
  });
  return pdf;
}

/** 同一个内容组被用了三次：第 1 页画两次（(20,10) 和 (150,80)），第 2 页画一次（(40,40)）。 */
function sharedPdf() {
  const pdf = new Pdf();
  const form = makeForm(pdf);
  addPage(pdf, {
    xobjects: { Fm1: form },
    content: `${RGB} q 1 0 0 1 20 10 cm /Fm1 Do Q q 1 0 0 1 150 80 cm /Fm1 Do Q`,
  });
  addPage(pdf, { xobjects: { Fm1: form }, content: `${RGB} q 1 0 0 1 40 40 cm /Fm1 Do Q` });
  return pdf;
}

/** 嵌套的内容组：外层里有红块、里层（绿黄两块，平移到 (50,10)）、蓝块。 */
function nestedPdf() {
  const pdf = new Pdf();
  const inner = makeForm(pdf, {
    data: '0 0.6 0 rg 0 0 30 30 re f 1 0.8 0 rg 30 0 30 30 re f',
    bbox: [0, 0, 60, 30],
  });
  const outer = makeForm(pdf, {
    data: '1 0 0 rg 0 0 40 20 re f q 1 0 0 1 50 10 cm /Fi Do Q 0 0 1 rg 100 50 40 30 re f',
    bbox: [0, 0, 150, 100],
    resources: `/XObject << /Fi ${inner} 0 R >>`,
  });
  addPage(pdf, { xobjects: { Fm1: outer }, content: `${RGB} q 1 0 0 1 20 10 cm /Fm1 Do Q` });
  return pdf;
}

/** 渐变（轴向，红到蓝）的资源。 */
const GRADIENT =
  '/Shading << /Sh1 << /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 100 0] ' +
  '/Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> /Extend [true true] >> >>';

/**
 * 十一种内容组，每种一页（300×200 pt，页面内容照例先把颜色设成 RGB 再 `Do`），再加最后一页放“灰、内容组、黑”。
 * `reason` 是引擎拒绝时给的原因；`explodes` 的那几种拆得开、画面不变（原版 PDFium 写不好它们，会拒绝；默认链接的
 * 修补版写得对）；`either` 的那种拆得开拆不开都算对（拆不开时原因要对）。
 * 样本的做法照 `form_explode/tests/refusals.rs` 的 `lossy_cases`、`faithful_cases`。
 */
const REFUSALS = [
  {
    name: '灰度颜色',
    explodes: true,
    build: (pdf) => formPage(pdf, { form: '0.5 g 10 10 50 30 re f 1 0 0 rg 70 10 40 30 re f' }),
  },
  {
    name: 'CMYK 颜色',
    explodes: true,
    build: (pdf) => formPage(pdf, { form: '0 1 1 0 k 0 0 100 60 re f' }),
  },
  {
    name: '渐变',
    explodes: true,
    allowEdge: true,
    build: (pdf) => formPage(pdf, { form: '0 0 100 60 re W n /Sh1 sh', formResources: GRADIENT }),
  },
  {
    name: '外面套着剪切',
    reason: '外面套着剪切',
    build: (pdf) =>
      formPage(pdf, { content: `${RGB} q 10 5 100 60 re W n 1 0 0 1 20 10 cm /Fm1 Do Q` }),
  },
  {
    name: '文字字距',
    explodes: true,
    build: (pdf) =>
      formPage(pdf, {
        form: 'BT /F1 12 Tf 4 Tc 10 40 Td (Hello World) Tj ET',
        formResources: HELVETICA,
      }),
  },
  {
    name: '透明组',
    reason: '用了透明组',
    build: (pdf) =>
      formPage(pdf, {
        formDict: '/Group << /S /Transparency >>',
        pageResources: '/ExtGState << /GSa << /ca 0.5 /CA 0.5 >> >>',
        content: `${RGB} /GSa gs q 1 0 0 1 20 10 cm /Fm1 Do Q`,
      }),
  },
  {
    name: '可选内容图层',
    reason: '属于可选内容图层',
    build: (pdf) => {
      const ocg = pdf.add('<< /Type /OCG /Name (Layer) >>');
      return formPage(pdf, { formDict: `/OC ${ocg} 0 R` });
    },
  },
  {
    name: '叠印',
    explodes: true,
    build: (pdf) =>
      formPage(pdf, {
        form: '/GS1 gs 1 0 0 rg 0 0 70 40 re f',
        formResources: '/ExtGState << /GS1 << /OP true /op true /OPM 1 >> >>',
      }),
  },
  {
    name: '专色',
    explodes: true,
    build: (pdf) =>
      formPage(pdf, {
        form: '/CS1 cs 1 scn 0 0 100 60 re f',
        formResources:
          '/ColorSpace << /CS1 [/Separation /Spot /DeviceRGB << /FunctionType 2 /Domain [0 1] /C0 [1 1 1] /C1 [1 0 0] /N 1 >>] >>',
      }),
  },
  {
    name: '空的',
    reason: null,
    message: TEXT.empty,
    // 空的内容组没有可点的面积：从图层面板里选
    noCanvas: true,
    build: (pdf) => formPage(pdf, { form: '' }),
  },
  {
    name: '页面内容分成几段',
    // 内容组在后一条流里、下面还有同一条流里的对象：拆出来的先后对就拆开，不对就拒绝（原因要写对）
    either: true,
    reason: '页面内容分成了几段',
    build: (pdf) => {
      const form = makeForm(pdf);
      const first = pdf.stream('', `${RGB} 0.5 0.5 0.5 rg 15 5 60 40 re f`);
      const second = pdf.stream('', '0 0 0 rg 40 20 30 30 re f q 1 0 0 1 20 10 cm /Fm1 Do Q');
      pdf.page(
        `/MediaBox [0 0 300 200] /Contents [${first} 0 R ${second} 0 R] /Resources << /XObject << /Fm1 ${form} 0 R >> >>`,
      );
    },
  },
];

function refusalsPdf() {
  const pdf = new Pdf();
  for (const refusal of REFUSALS) refusal.build(pdf);
  // 最后一页：灰块（路径）、内容组、黑块，找“不是内容组”的路径用
  formPage(pdf, { content: LAYERED });
  return pdf;
}

/** 加两页，共用同一条内容流：改了一页另一页跟着变，所以这样的页只能添加内容（和用哪种 PDFium 无关）。 */
function twinPages(pdf, resources, content) {
  const shared = pdf.stream('', content);
  for (let i = 0; i < 2; i++) {
    pdf.page(`/MediaBox [0 0 300 200] /Contents ${shared} 0 R /Resources << ${resources} >>`);
  }
}

/** 只能添加内容的页：前 5 页正常，最后两页共用同一条内容流，页面保真校验过不了。 */
function readonlyPdf() {
  const pdf = new Pdf();
  for (let i = 0; i < 5; i++) formPage(pdf, { content: LAYERED });
  const form = makeForm(pdf);
  twinPages(pdf, `/XObject << /Fm1 ${form} 0 R >>`, `${RGB} q 1 0 0 1 20 10 cm /Fm1 Do Q`);
  return pdf;
}

/** 第一页就只能添加内容：同一个内容组用三个矩阵画了三次，两页共用一条内容流。 */
function reusedPdf() {
  const pdf = new Pdf();
  const form = makeForm(pdf);
  twinPages(
    pdf,
    `/XObject << /St ${form} 0 R >>`,
    `${RGB} q 1 0 0 1 20 100 cm /St Do Q q 0.866 0.5 -0.5 0.866 170 60 cm /St Do Q q 0.6 0 0 0.6 20 20 cm /St Do Q`,
  );
  return pdf;
}

/**
 * 大的内容组：第 1 页 `n` 个小方块（每个换一次颜色）、第 2 页比上限多一个。方块 4×4 pt，间隔 5 pt，
 * 一行 100 个，BBox 刚好框住。
 */
function manyRects(n) {
  const parts = [];
  const colors = ['1 0 0', '0 0 1', '0 0.6 0', '1 0.8 0', '0.5 0 0.5', '0 0.6 0.6'];
  for (let i = 0; i < n; i++) {
    parts.push(
      `${colors[i % colors.length]} rg ${(i % 100) * 5} ${Math.floor(i / 100) * 5} 4 4 re f`,
    );
  }
  return parts.join('\n');
}

function bigPdf() {
  const pdf = new Pdf();
  const rows = (n) => Math.ceil(n / 100) * 5;
  formPage(pdf, {
    form: manyRects(2000),
    bbox: [0, 0, 500, rows(2000)],
    media: [0, 0, 600, 800],
    content: `${RGB} q 1 0 0 1 40 600 cm /Fm1 Do Q`,
  });
  formPage(pdf, {
    form: manyRects(5001),
    bbox: [0, 0, 500, rows(5001)],
    media: [0, 0, 600, 800],
    content: `${RGB} q 1 0 0 1 40 600 cm /Fm1 Do Q`,
  });
  return pdf;
}

/** 界面状态用的：第 1 页“灰、内容组、黑”；第 2 页一行文字、一个内容组（互不相压）。 */
function statesPdf() {
  const pdf = new Pdf();
  formPage(pdf, { content: LAYERED });
  formPage(pdf, {
    media: [0, 0, 300, 200],
    pageResources: HELVETICA,
    content: `${RGB} BT /F1 24 Tf 20 160 Td (Plain text) Tj ET q 1 0 0 1 20 10 cm /Fm1 Do Q`,
  });
  return pdf;
}

const FILES = {
  entries: writePdf('入口.pdf', layeredPdf(6)),
  rapid: writePdf('连点.pdf', layeredPdf(12)),
  looks: writePdf('外观.pdf', looksPdf()),
  edit: writePdf('改.pdf', editPdf()),
  layered: writePdf('存盘样本.pdf', layeredPdf(1)),
  shared: writePdf('共用.pdf', sharedPdf()),
  nested: writePdf('嵌套.pdf', nestedPdf()),
  refusals: writePdf('拒绝.pdf', refusalsPdf()),
  readonly: writePdf('只能添加内容.pdf', readonlyPdf()),
  reused: writePdf('共用内容流.pdf', reusedPdf()),
  big: writePdf('大.pdf', bigPdf()),
  states: writePdf('界面状态.pdf', statesPdf()),
};

// ---------- 读引擎 ----------

/** 一页的全部对象（按层级从下到上），对象多的页分几次取。 */
async function listAll(page, docId, pageId) {
  const all = [];
  for (;;) {
    const batch = await engineRequest(page, 'obj.list', {
      docId,
      pageId,
      offset: all.length,
      limit: 2000,
    });
    all.push(...batch);
    if (batch.length < 2000) return all;
  }
}

/** 引擎里这份文档的撤销记录：条数、现在生效几步、各条的名字。 */
async function engineHistory(page, doc) {
  const list = await engineRequest(page, 'history.list', { docId: doc.docId });
  return {
    count: list.entries.length,
    current: list.current,
    labels: list.entries.map((entry) => entry.label),
  };
}

/** 引擎里这份文档现在的版本号。 */
async function engineVersion(page, doc) {
  return (await engineRequest(page, 'doc.snapshot', { docId: doc.docId })).version;
}

/** 一页的对象表缩成可以比的样子：编号、种类、层级、包围盒（取到 0.01）。 */
const brief = (list) =>
  list.map((object) => ({
    id: object.id,
    kind: object.kind,
    z: object.z,
    bbox: (object.bbox ?? []).map((v) => Number(v.toFixed(2))),
  }));

/** 一组对象的包围盒的并 `[left, bottom, right, top]`。 */
function unionBox(list) {
  const boxes = list.map((object) => object.bbox).filter(Boolean);
  if (boxes.length === 0) return null;
  return [
    Math.min(...boxes.map((b) => b[0])),
    Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])),
    Math.max(...boxes.map((b) => b[3])),
  ];
}

const boxNear = (a, b, tolerance = 0.6) =>
  Array.isArray(a) && Array.isArray(b) && a.every((v, i) => near(v, b[i], tolerance));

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
      currentPage: doc?.currentPage ?? null,
      history: doc?.history ?? [],
      historyAt: doc?.historyAt ?? null,
      hidden: doc?.hidden ?? [],
      locked: doc?.locked ?? [],
      tool: state.activeTool,
      status: state.statusMessage
        ? { text: state.statusMessage.text, tone: state.statusMessage.tone ?? null }
        : null,
      view: doc ? { zoom: doc.view.zoom, x: doc.view.x, y: doc.view.y } : null,
    };
  });
}

/** 界面上某一页现在列出的所有对象。 */
function uiObjects(page, index) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[index].objects.map((o) => ({
      id: o.id,
      name: o.name,
      type: o.type,
      bbox: o.bbox,
      locked: o.locked === true,
      added: o.added === true,
      pickable: o.pickable !== false,
      component: o.component?.kind ?? null,
    }));
  }, index);
}

/** 界面上这一页有没有标成“只能添加内容”：标了是 `{ reason }`（原因可能是空串），没标是 null。 */
function uiOverlayOnly(page, index) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    const frozen = doc.snapshot.pages[index].overlayOnly;
    return frozen === undefined ? null : { reason: frozen.reason ?? '' };
  }, index);
}

/** 设置界面的选中（界面对象 id）。 */
function selectObjects(page, ids) {
  return page.evaluate((ids) => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, ids);
  }, ids);
}

/** 状态栏上现在的样子（DOM）：文字、是不是警告色、有没有被截断。 */
function statusDom(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.mg-status-message');
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      text: el.textContent,
      warning: el.classList.contains('is-warning'),
      title: el.getAttribute('title'),
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
      clipped: el.scrollWidth > el.clientWidth,
      color: getComputedStyle(el).color,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  });
}

/** 把一个面板标签页切到前面（“图层”“历史记录”“属性”……）。 */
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

/** 图层面板里现在的行：名字、是不是选中的、显示和锁定开关的状态。 */
function layerRows(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.mg-layers li.mg-layer-row')].map((row) => {
      const toggles = [...row.querySelectorAll('.mg-layer-toggle')];
      return {
        name: row.querySelector('.mg-layer-name')?.textContent ?? '',
        selected: row.classList.contains('mg-on'),
        visible: toggles[0]?.getAttribute('aria-pressed') === 'true',
        locked: toggles[1]?.getAttribute('aria-pressed') === 'true',
      };
    }),
  );
}

/** 历史记录面板里现在的各项（从上到下，也就是从新到旧）。 */
function historySteps(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.mg-history-step')].map((step) => ({
      label: step.querySelector('.mg-history-label')?.textContent ?? '',
      current: step.classList.contains('mg-on'),
      undone: step.classList.contains('mg-undone'),
    })),
  );
}

/** 属性面板里“内容组”那一节：没有时是 null。 */
function propsSection(page) {
  return page.evaluate(() => {
    const section = [...document.querySelectorAll('.mg-property-section')].find(
      (s) => s.querySelector('h3')?.textContent === '内容组',
    );
    if (!section) return null;
    const button = section.querySelector('button.mg-props-action');
    const hint = section.querySelector('p.mg-props-hint');
    const rect = section.getBoundingClientRect();
    return {
      button: button?.textContent ?? null,
      disabled: button?.disabled ?? null,
      hint: hint?.textContent ?? null,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  });
}

/** 对象菜单里“拆开内容组”这一项：开着菜单读它灰不灰，读完把菜单关上。 */
async function menuItemState(page, label = TEXT.menuLabel) {
  const menu = page.locator('.mg-menubar .mg-menu', { hasText: '对象' });
  await menu.click();
  const item = page.locator('.mg-menubar .mg-menu-popup button.mg-menu-item[role=menuitem]', {
    has: page.locator('.mg-menu-label', { hasText: label }),
  });
  await item.waitFor({ timeout: 5_000 });
  const state = { count: await item.count(), disabled: await item.first().isDisabled() };
  await menu.click();
  await item.waitFor({ state: 'detached', timeout: 5_000 });
  return state;
}

/** 点对象菜单里的一项（不灰时才点得动）。 */
async function clickMenuItem(page, label = TEXT.menuLabel) {
  await page.locator('.mg-menubar .mg-menu', { hasText: '对象' }).click();
  const item = page.locator('.mg-menubar .mg-menu-popup button.mg-menu-item[role=menuitem]', {
    has: page.locator('.mg-menu-label', { hasText: label }),
  });
  await item.click({ timeout: 5_000 });
}

/** 图层面板里名字是 `name` 的那一行（当前页）。 */
const layerRow = (page, name) =>
  page
    .locator('.mg-layers li.mg-layer-row')
    .filter({ has: page.locator('.mg-layer-name', { hasText: new RegExp(`^${name}$`) }) });

/** 在图层面板里右键一行，等菜单出来，返回菜单里各项（名字、灰不灰）。 */
async function openLayerMenu(page, name) {
  await showTab(page, '图层');
  const row = layerRow(page, name).first().locator('.mg-layer');
  // 先滚到看得见，等滚动事件过去再点：菜单开着时别处一滚就关
  await row.scrollIntoViewIfNeeded();
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await row.click({ button: 'right' });
  const popup = page.locator('.mg-menu-popup.mg-layer-context-menu');
  await popup.waitFor({ timeout: 5_000 });
  // 剪切路径的两项收在下一级里：点开它一起读，读完收起来（焦点在它上面，Esc 只收下一级）
  await menuItem(popup, '剪切路径').click();
  const flyout = popup.locator('.mg-submenu-flyout');
  await flyout.waitFor({ timeout: 5_000 });
  const items = await popup.locator('button.mg-menu-item[role=menuitem]').evaluateAll((buttons) =>
    buttons.map((b) => ({
      label: b.querySelector('.mg-menu-label')?.textContent ?? '',
      disabled: b.disabled,
    })),
  );
  await page.keyboard.press('Escape');
  await flyout.waitFor({ state: 'detached', timeout: 5_000 });
  return { popup, items };
}

// ---------- 在页面里记请求 ----------

/**
 * 记下界面发给引擎的修改类请求（`edit.*`、`history.*`、`doc.save`）：什么时候发的、参数、用了多久、成没成。
 * 会话收到的是同一个传输对象，换掉它的 `request` 就能截到。
 */
async function logRequests(page) {
  await page.evaluate(() => {
    const transport = window.__magpdfTransport;
    if (!transport || transport.__fxLogged) return;
    transport.__fxLogged = true;
    const original = transport.request.bind(transport);
    const calls = (window.__fxCalls = []);
    // 引擎推来的 doc.changed、fidelity.result 也记下来（拆开应当只推一个 doc.changed；拒绝一个也不推）
    const events = (window.__fxEvents = []);
    transport.onEvent((event) => {
      if (event.method === 'doc.changed' || event.method === 'fidelity.result') {
        events.push({ method: event.method, params: event.params, at: performance.now() });
      }
    });
    transport.request = (method, params) => {
      const keep = /^(edit|history|doc\.save|comp|page|fidelity)\./.test(method);
      const call = { method, params, at: performance.now() };
      if (keep) calls.push(call);
      return original(method, params).then(
        (result) => {
          call.ms = performance.now() - call.at;
          return result;
        },
        (error) => {
          call.ms = performance.now() - call.at;
          call.error = String(error?.message ?? JSON.stringify(error));
          call.code = error?.code ?? null;
          throw error;
        },
      );
    };
  });
}

/** 到现在为止记下的请求（可以只要某个方法的）。 */
function requestLog(page, method = null) {
  return page.evaluate(
    (method) =>
      (window.__fxCalls ?? []).filter((c) => !method || c.method === method).map((c) => ({ ...c })),
    method,
  );
}

/** 到现在为止记下的引擎事件（`doc.changed`、`fidelity.result`），可以只要一种；每条 `{ method, params, at }`。 */
function eventLog(page, method = null) {
  return page.evaluate(
    (method) => (window.__fxEvents ?? []).filter((e) => !method || e.method === method),
    method,
  );
}

// ---------- 在页面里看图 ----------

/** 页面里装几个看图的函数（脚本里没有图像库，PNG 交给页面自己解码）。 */
async function installTools(page) {
  await page.evaluate(() => {
    if (window.__fxTools) return;
    const decode = async (base64) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0);
      return { width: bitmap.width, height: bitmap.height, context };
    };
    /** 两张 PNG 逐像素比：大小、平均差、最大差、差超过 8 和 32 的像素有几个、差得最多的那一块的位置。 */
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
      let over8 = 0;
      let over32 = 0;
      let inkA = 0;
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -1;
      let y1 = -1;
      for (let i = 0; i < A.length; i += 4) {
        let d = 0;
        for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(A[i + c] - B[i + c]));
        sum += d;
        if (d > max) max = d;
        if (Math.min(A[i], A[i + 1], A[i + 2]) < 245) inkA++;
        if (d > 8) {
          over8++;
          const px = (i / 4) % x.width;
          const py = Math.floor(i / 4 / x.width);
          if (px < x0) x0 = px;
          if (px > x1) x1 = px;
          if (py < y0) y0 = py;
          if (py > y1) y1 = py;
        }
        if (d > 32) over32++;
      }
      const total = A.length / 4;
      return {
        width: x.width,
        height: x.height,
        total,
        mean: sum / total,
        max,
        over8,
        over32,
        ink: inkA,
        box: over8 > 0 ? [x0, y0, x1 + 1, y1 + 1] : null,
      };
    };
    /** 一张 PNG 里某种颜色（每个通道差不超过 `tolerance`）的像素个数。 */
    const countColor = async ({ b64, color, tolerance }) => {
      const image = await decode(b64);
      const { data } = image.context.getImageData(0, 0, image.width, image.height);
      let n = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (
          Math.abs(data[i] - color[0]) <= tolerance &&
          Math.abs(data[i + 1] - color[1]) <= tolerance &&
          Math.abs(data[i + 2] - color[2]) <= tolerance
        ) {
          n++;
        }
      }
      return { n, total: data.length / 4 };
    };
    /** 一张 PNG 的平均颜色（0–255）。 */
    const meanColor = async ({ b64 }) => {
      const image = await decode(b64);
      const { data } = image.context.getImageData(0, 0, image.width, image.height);
      const sum = [0, 0, 0];
      for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
      const n = data.length / 4;
      return sum.map((s) => Math.round(s / n));
    };
    /** 把一排排“名字、拆之前、拆之后”的图拼成一张图（一行三组），看图用。 */
    const sheet = async ({ items, cell }) => {
      const per = 3;
      const rows = Math.ceil(items.length / per);
      const [cw, ch] = cell;
      const pad = 6;
      const label = 16;
      const groupW = cw * 2 + pad * 3;
      const rowH = ch + label + pad * 2;
      const canvas = new OffscreenCanvas(groupW * per, rowH * rows);
      const context = canvas.getContext('2d');
      context.fillStyle = '#444';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.font = '13px sans-serif';
      for (const [i, item] of items.entries()) {
        const gx = (i % per) * groupW;
        const gy = Math.floor(i / per) * rowH;
        context.fillStyle = '#fff';
        context.fillText(item.label, gx + pad, gy + 13 + pad / 2);
        for (const [j, key] of ['a', 'b'].entries()) {
          if (!item[key]) continue;
          const bytes = Uint8Array.from(atob(item[key]), (c) => c.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          context.drawImage(bitmap, gx + pad + j * (cw + pad), gy + label + pad, cw, ch);
        }
      }
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      const url = await new Promise((done) => {
        const reader = new FileReader();
        reader.onload = () => done(reader.result);
        reader.readAsDataURL(blob);
      });
      return url.slice(url.indexOf(',') + 1);
    };
    /**
     * 把两张图里 `box`（`[x0, y0, x1, y1]`，像素）四周的一块放大并排：左拆之前，中拆之后，右两张图的逐像素差（放大 4 倍显示）。
     * 放大用最近邻，一个像素就是一个方块。
     */
    const zoom = async ({ a, b, box, scale, pad }) => {
      const x = await decode(a);
      const y = await decode(b);
      const left = Math.max(0, box[0] - pad);
      const top = Math.max(0, box[1] - pad);
      const right = Math.min(x.width, box[2] + pad);
      const bottom = Math.min(x.height, box[3] + pad);
      const w = right - left;
      const h = bottom - top;
      const A = x.context.getImageData(left, top, w, h);
      const B = y.context.getImageData(left, top, w, h);
      const D = new ImageData(w, h);
      for (let i = 0; i < A.data.length; i += 4) {
        for (let c = 0; c < 3; c++) {
          D.data[i + c] = Math.min(255, Math.abs(A.data[i + c] - B.data[i + c]) * 4);
        }
        D.data[i + 3] = 255;
      }
      const gap = 8;
      const canvas = new OffscreenCanvas((w * scale + gap) * 3, h * scale);
      const context = canvas.getContext('2d');
      context.imageSmoothingEnabled = false;
      context.fillStyle = '#f0f';
      context.fillRect(0, 0, canvas.width, canvas.height);
      for (const [i, data] of [A, B, D].entries()) {
        const piece = new OffscreenCanvas(w, h);
        piece.getContext('2d').putImageData(data, 0, 0);
        context.drawImage(piece, i * (w * scale + gap), 0, w * scale, h * scale);
      }
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      const url = await new Promise((done) => {
        const reader = new FileReader();
        reader.onload = () => done(reader.result);
        reader.readAsDataURL(blob);
      });
      return url.slice(url.indexOf(',') + 1);
    };
    window.__fxTools = { diff, countColor, meanColor, sheet, zoom };
  });
}

/** 两张画面不一样时，把差别那一块放大存下来（`name` 是文件名里的一段），好看清是什么差别。 */
async function saveDiffEvidence(page, name, a, b, stats) {
  if (!stats.box) return;
  const text = (png) => (typeof png === 'string' ? png : png.toString('base64'));
  const size = Math.max(stats.box[2] - stats.box[0], stats.box[3] - stats.box[1]) + 24;
  const scale = Math.max(2, Math.min(12, Math.floor(700 / size)));
  const b64 = await page.evaluate((arg) => window.__fxTools.zoom(arg), {
    a: text(a),
    b: text(b),
    box: stats.box,
    scale,
    pad: 12,
  });
  const file = `form-explode-diff-${name.replace(/[^\p{L}\p{N}]+/gu, '-')}.png`;
  writeFileSync(join(shots, file), Buffer.from(b64, 'base64'));
  observe(`${name}-差别放大图`, `${file}（左拆之前、中拆之后、右差 ×4，放大 ${scale} 倍）`);
}

/** 把几组“名字、拆之前、拆之后”的图拼成一张存下来（`items` 里每项 `{ label, a, b }`，图是 PNG 的 Buffer 或 Base64）。 */
async function saveSheet(page, name, items, cell = [240, 160]) {
  const text = (png) => (png ? (typeof png === 'string' ? png : png.toString('base64')) : null);
  const b64 = await page.evaluate((arg) => window.__fxTools.sheet(arg), {
    items: items.map((item) => ({ label: item.label, a: text(item.a), b: text(item.b) })),
    cell,
  });
  writeFileSync(join(shots, `form-explode-${name}.png`), Buffer.from(b64, 'base64'));
}

/**
 * 两张画面（PNG，Buffer 或 Base64）逐像素比。判“一样”的口径（见 `samePicture`）：差超过 8 的像素不超过总数的
 * 万分之五，并且没有一个像素差超过 32。
 */
async function diffPictures(page, a, b, evidence = null) {
  const text = (png) => (typeof png === 'string' ? png : png.toString('base64'));
  const stats = await page.evaluate((arg) => window.__fxTools.diff(arg), {
    a: text(a),
    b: text(b),
  });
  // 该一样的两张图不一样时，把差别放大存下来（`evidence` 是名字）
  if (evidence && !stats.sizeMismatch && !samePicture(stats)) {
    await saveDiffEvidence(page, evidence, a, b, stats);
  }
  return stats;
}

/** 允许的差别：抗锯齿的零星像素（差超过 8 的不超过总数的万分之五），没有明显的色差（差超过 32 的一个也没有）。 */
function samePicture(stats) {
  return (
    !stats.sizeMismatch &&
    stats.over32 === 0 &&
    stats.over8 <= Math.max(2, Math.ceil(stats.total * 0.0005))
  );
}

/**
 * 差别只是一条宽（或高）不超过 1 像素的边：嵌套的内容组少了一层，里层剪切边界的坐标换了一次矩阵乘法，正好落在像素
 * 边界上时取整差一列。渐变（`sh`）也一样：它填满剪切区域，边上没有抗锯齿，剪切换了坐标就可能差一列。
 * 只给 E2 拆外层、F 里的渐变用。
 */
function oneEdgeOnly(stats) {
  if (stats.sizeMismatch || !stats.box) return false;
  const [left, top, right, bottom] = stats.box;
  return Math.min(right - left, bottom - top) <= 1;
}

/** 一次比较结果缩成一行（写进摘要用）。 */
const statsLine = (stats) =>
  stats.sizeMismatch
    ? { sizeMismatch: stats.sizeMismatch }
    : {
        px: stats.total,
        ink: stats.ink,
        over8: stats.over8,
        over32: stats.over32,
        max: stats.max,
        mean: round2(stats.mean),
        ...(stats.box ? { box: stats.box } : {}),
      };

/** 第 `index` 页在窗口里的矩形（CSS 像素，取整，裁到画布之内）。 */
function pageClip(page, index) {
  return page.evaluate((index) => {
    const controller = window.__magpdf.controller();
    const view = controller.view;
    const rect = controller.pageLayout.pageRect(index);
    const scale = (view.zoom * 96) / 72;
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    const left = Math.max(canvas.left, canvas.left + (rect.x - view.x) * scale);
    const top = Math.max(canvas.top, canvas.top + (rect.y - view.y) * scale);
    const right = Math.min(canvas.right, canvas.left + (rect.x + rect.width - view.x) * scale);
    const bottom = Math.min(canvas.bottom, canvas.top + (rect.y + rect.height - view.y) * scale);
    const x = Math.ceil(left);
    const y = Math.ceil(top);
    return { x, y, width: Math.floor(right) - x, height: Math.floor(bottom) - y };
  }, index);
}

/**
 * 画布上第 `index` 页现在的样子：先取消选中、把鼠标挪开（选框、悬停的高亮不能进图）、等画布画完，再截页面那一块。
 */
async function pagePicture(page, index) {
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, []);
  });
  await parkMouse(page);
  await canvasIdle(page);
  await sleep(30);
  return page.screenshot({ clip: await pageClip(page, index) });
}

/** 引擎把第 `index` 页渲染成的缩略图（框在 1024×1024 以内），PNG 的 Base64。 */
async function engineThumb(page, doc, index) {
  const thumb = await engineRequest(page, 'render.thumbnail', {
    docId: doc.docId,
    pageId: doc.pageIds[index],
    width: 1024,
    height: 1024,
  });
  return thumb.png;
}

/**
 * 画布翻到第 `index` 页：缩放 `zoom`，页面中心（`point` 给了就是页面上的那一点，pt，左上角为原点）放在画布中心；
 * 等那一页成了当前页、对象列到界面上（`count` 给了就等到这么多个）。
 */
async function showPage(page, index, { zoom = 2, count = null, point = null } = {}) {
  const size = await page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const p = state.documents[state.activeDocumentId].snapshot.pages[index];
    return { width: p.width, height: p.height };
  }, index);
  await viewPageAt(page, zoom, point ?? { x: size.width / 2, y: size.height / 2 }, index);
  await waitFor(
    `第 ${index + 1} 页成了当前页`,
    async () => (await uiState(page)).currentPage === index,
    5_000,
    25,
  );
  await waitFor(
    `第 ${index + 1} 页的对象列到了界面上`,
    async () => {
      const objects = await uiObjects(page, index);
      return count === null ? objects.length > 0 : objects.length === count;
    },
    10_000,
    25,
  );
  await canvasIdle(page);
}

// ---------- 拆开 ----------

/** 状态栏消息的记录里，从第 `from` 条起，第一条“拆开有了结果”的：成功说的，或者警告色的。 */
async function waitResult(statuses, from, timeout = 60_000) {
  return waitFor(
    '状态栏出现拆开的结果',
    async () =>
      (await statuses())
        .slice(from)
        .find((e) => e.text.startsWith('已拆开内容组') || e.tone === 'warning') ?? null,
    timeout,
    25,
  );
}

/** 等界面把拆出来的对象列出来、选中它们：对象表里有 `total` 个，选中的正好是 `count` 个。 */
async function waitExploded(page, index, total, count, timeout = 15_000) {
  return waitFor(
    `界面上这一页有 ${total} 个对象、选中了 ${count} 个`,
    async () => {
      const [objects, state] = [await uiObjects(page, index), await uiState(page)];
      return objects.length === total && state.selection.length === count
        ? { objects, state }
        : null;
    },
    timeout,
    25,
  );
}

/**
 * 取一页现在的样子：引擎的对象表、界面的对象、界面的状态，以及（`picture` 为真时）画布上这一页的截图和引擎的缩略图。
 * 截图之前会取消选中。
 */
async function snap(page, doc, index, { picture = true } = {}) {
  const list = await listAll(page, doc.docId, doc.pageIds[index]);
  const ui = await uiObjects(page, index);
  const state = await uiState(page);
  const png = picture ? await pagePicture(page, index) : null;
  const thumb = picture ? await engineThumb(page, doc, index) : null;
  return { list, ui, state, png, thumb, version: await engineVersion(page, doc) };
}

/**
 * 核对拆开之后引擎的对象表：内容组 `formId` 没了，原来的层级位置上是 `count` 个新对象（编号和原来的都不一样），
 * 上面、下面的对象编号和先后不变；层级序号连续；新对象的包围盒的并等于原来内容组的包围盒；都不是内容组（`allowForms` 除外）。
 * 内容组的包围盒不管剪切，拆出来的对象的只算露出来的部分：有东西被剪掉的，`visible` 给出露出来的范围，和它比。
 * `exactBox` 为假（内容组外面套着旋转、斜切）时内容组原来的包围盒是子对象包围盒的并再过一遍矩阵取的外框，偏大，
 * 这时只要求并落在它里面。返回拆出来的编号（从下到上）。
 */
function checkChildren(
  label,
  before,
  after,
  formId,
  count,
  { allowForms = false, boxTolerance = 0.6, exactBox = true, visible = null } = {},
) {
  const at = before.list.findIndex((object) => object.id === formId);
  expectThat(label, at >= 0, `拆之前对象表里有内容组 ${formId}`, brief(before.list));
  if (at < 0) return [];
  const form = before.list[at];
  const ids = after.list.map((object) => object.id);
  const beforeIds = before.list.map((object) => object.id);
  expectThat(label, !ids.includes(formId), `对象表里内容组 ${formId} 没了`, ids);
  const created = after.list.slice(at, at + count);
  expectThat(
    `${label} 个数`,
    after.list.length === before.list.length - 1 + count,
    `对象表从 ${before.list.length} 个变成 ${before.list.length - 1 + count} 个`,
    after.list.length,
  );
  expectThat(
    `${label} 层级`,
    same(ids.slice(0, at), beforeIds.slice(0, at)) &&
      same(ids.slice(at + count), beforeIds.slice(at + 1)),
    `内容组上面、下面的对象编号和先后不变（下面 ${JSON.stringify(beforeIds.slice(0, at))}，上面 ${JSON.stringify(beforeIds.slice(at + 1))}）`,
    ids,
  );
  expectThat(
    `${label} 新编号`,
    created.every((object) => !beforeIds.includes(object.id)) &&
      new Set(created.map((o) => o.id)).size === created.length,
    '拆出来的对象的编号是新的、各不相同',
    created.map((o) => o.id),
  );
  expectThat(
    `${label} 层级序号`,
    after.list.every((object, i) => object.z === i),
    '层级序号 z 从 0 起连续',
    after.list.map((o) => o.z),
  );
  if (!allowForms) {
    expectThat(
      `${label} 种类`,
      created.every((object) => object.kind !== 'form'),
      '拆出来的都不是内容组',
      created.map((o) => o.kind),
    );
  }
  const union = unionBox(created);
  if (visible) {
    expectThat(
      `${label} 位置`,
      boxNear(union, visible, boxTolerance),
      `拆出来的对象的包围盒的并是露出来的范围 ${JSON.stringify(visible)}（内容组原来的 ${JSON.stringify(form.bbox)}）`,
      union,
    );
  } else if (exactBox) {
    expectThat(
      `${label} 位置`,
      boxNear(union, form.bbox, boxTolerance),
      `拆出来的对象的包围盒的并和内容组原来的一样 ${JSON.stringify(form.bbox)}`,
      union,
    );
  } else {
    const [l, b, r, t] = form.bbox;
    const inside =
      union !== null &&
      union[0] >= l - boxTolerance &&
      union[1] >= b - boxTolerance &&
      union[2] <= r + boxTolerance &&
      union[3] <= t + boxTolerance;
    expectThat(
      `${label} 位置`,
      inside,
      `拆出来的对象的包围盒的并落在内容组原来的包围盒 ${JSON.stringify(form.bbox)} 之内（外面套着旋转，原来的包围盒是偏大的外框）`,
      union,
    );
  }
  return created.map((object) => object.id);
}

/** PDF 的矩阵 `[a b c d e f]`：先过 `m` 再过 `n`（x' = a x + c y + e，y' = b x + d y + f）。 */
function chain(m, n) {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

/** 矩形 `[l, b, r, t]` 过矩阵 `m` 之后的包围盒。 */
function mapBox([l, b, r, t], m) {
  const points = [
    [l, b],
    [r, b],
    [l, t],
    [r, t],
  ].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** `BLOCKS` 里三个色块在内容组自己的坐标系里的矩形：红、蓝、绿。 */
const BLOCK_RECTS = [
  [0, 0, 40, 20],
  [50, 10, 90, 40],
  [10, 40, 40, 60],
];

/**
 * 核对拆开之后界面的状态：选中的正好是拆出来的对象（引擎编号 `ids`，第 `index` 页），图层面板里它们那几行是选中的、
 * 内容组那一行没了。要先把图层面板切到前面。
 */
async function checkSelectionAndLayers(label, page, index, ids, removedName) {
  const state = await uiState(page);
  const wanted = ids.map((id) => `p${index}-${id}`);
  expectThat(
    `${label} 选中`,
    same([...state.selection].sort(), [...wanted].sort()),
    `选中的正好是拆出来的 ${ids.length} 个对象 ${JSON.stringify(wanted)}`,
    state.selection,
  );
  expectThat(
    `${label} 选中的先后`,
    same(state.selection, wanted),
    '选中的先后是从下到上（和引擎给的 ids 一样）',
    state.selection,
  );
  await showTab(page, '图层');
  const rows = await layerRows(page);
  expectThat(
    `${label} 图层行数`,
    rows.length === (await uiObjects(page, index)).length,
    `图层面板里的行数和对象数一样（${(await uiObjects(page, index)).length}）`,
    rows.length,
  );
  // 文字对象这一行写它的内容（引擎的 text.names，稍等一下才到），别的写原来的名字
  const doc = await engineDoc(page);
  const { names } = await engineRequest(page, 'text.names', {
    docId: doc.docId,
    pageId: doc.pageIds[index],
  });
  const objects = await uiObjects(page, index);
  const expected = ids
    .map(
      (id) =>
        names.find((entry) => entry.id === id)?.text ??
        objects.find((object) => object.id === `p${index}-${id}`)?.name,
    )
    .sort();
  const selectedRows = async () =>
    (await layerRows(page))
      .filter((row) => row.selected)
      .map((row) => row.name)
      .sort();
  await waitFor('图层里的名字到了', async () => same(await selectedRows(), expected), 5_000).catch(
    () => {},
  );
  const picked = await selectedRows();
  expectThat(
    `${label} 图层选中行`,
    same(picked, expected),
    `图层面板里选中的行正好是拆出来的 ${ids.length} 个 ${JSON.stringify(expected)}`,
    picked,
  );
  if (removedName) {
    expectThat(
      `${label} 内容组的行`,
      !rows.some((row) => row.name === removedName),
      `图层面板里没有“${removedName}”这一行了`,
      rows.map((r) => r.name),
    );
  }
}

/** 核对历史记录面板：最上面一项是“拆开内容组”、是当前的一步，一共 `count` 项。 */
async function checkHistoryPanel(label, page, count) {
  await showTab(page, '历史记录');
  const steps = await historySteps(page);
  expectThat(
    `${label} 历史面板`,
    steps.length === count && steps[0]?.label === TEXT.historyLabel && steps[0]?.current === true,
    `历史面板共 ${count} 项，最上面一项是当前的“${TEXT.historyLabel}”`,
    steps,
  );
  return steps;
}

/**
 * 用 `how` 这个入口去拆界面上的内容组 `formUi`（`uiObjects` 里的一项）：只做动作，不等结果。
 * `how`：`dblclick`（选择工具双击，要给 `at`）、`menu`（对象菜单）、`layerMenu`（图层右键菜单）、`props`（属性面板按钮）。
 * menu、props 要先选中：给了 `at`（页面坐标，pt，左上角为原点）就点画布，否则点图层面板里那一行。
 * `o.onLayerMenu(items)`、`o.onSection(section)` 在菜单、属性面板的那一节出来之后、点它之前调用。
 */
async function trigger(ctx, index, how, formUi, at, o = {}) {
  const { page } = ctx;
  const pointAt = at ? await pageToScreen(page, at.x, at.y, index) : null;
  const select = async () => {
    if (pointAt) {
      await page.mouse.click(pointAt.x, pointAt.y);
    } else {
      await showTab(page, '图层');
      await layerRow(page, formUi.name).first().locator('.mg-layer').click();
    }
    await waitFor(
      '内容组被选中',
      async () => (await uiState(page)).selection.join() === formUi.id,
      3_000,
    );
  };
  if (how === 'dblclick') {
    if (!pointAt) throw new Error('双击要给点');
    await page.mouse.dblclick(pointAt.x, pointAt.y);
  } else if (how === 'menu') {
    await select();
    await clickMenuItem(page);
  } else if (how === 'layerMenu') {
    const { popup, items } = await openLayerMenu(page, formUi.name);
    await o.onLayerMenu?.(items);
    await popup.locator('button.mg-menu-item', { hasText: TEXT.menuLabel }).click();
  } else if (how === 'props') {
    await select();
    await showTab(page, '属性');
    const section = await waitFor('属性面板出现“内容组”一节', () => propsSection(page), 5_000);
    await o.onSection?.(section);
    await page
      .locator('.mg-property-section', { has: page.locator('h3', { hasText: '内容组' }) })
      .locator('button.mg-props-action')
      .click();
  } else {
    throw new Error(`不认识的入口 ${how}`);
  }
}

/**
 * 在第 `index` 页上拆开一个内容组，并核对拆开之后的一切：状态栏、对象表、选中、图层面板、历史、画面。
 * `how` 是入口：`dblclick`（选择工具双击，要给 `at`）、`menu`（对象菜单）、`layerMenu`（图层右键菜单）、`props`
 * （属性面板按钮）。menu、props 要先选中：给了 `at`（页面坐标，pt，左上角为原点）就点画布，否则点图层面板里那一行。
 * 选项：`count` 拆出几个对象；`formIndex` 页上第几个内容组（从 0 数）；`boxes` 给了就逐个核对子对象的包围盒；
 * `onLayerMenu(items)`、`onSection(section)` 在图层右键菜单、属性面板的“内容组”一节出来之后、点它之前调用；
 * `onExploded()` 在拆开、对象列到界面上、图层面板核对完之后调用（图层标签在最前面）。
 * 返回 `{ before, after, ids, form, picture }`（`picture` 是拆之后取消选中的那一份）。
 */
async function explodeAndCheck(ctx, index, how, label, o = {}) {
  const { page, doc, statuses } = ctx;
  const { count, at = null, formIndex = 0, boxes = null } = o;
  const list = await listAll(page, doc.docId, doc.pageIds[index]);
  await showPage(page, index, { count: list.length, ...(o.show ?? {}) });
  const before = await snap(page, doc, index);
  const forms = before.list.filter((object) => object.kind === 'form');
  const form = forms[formIndex];
  const formUi = before.ui.find((object) => object.id === `p${index}-${form?.id}`);
  if (!form || !formUi) {
    throw new Error(
      `第 ${index + 1} 页上没有第 ${formIndex + 1} 个内容组：${JSON.stringify(brief(before.list))}`,
    );
  }
  const said = (await statuses()).length;
  const calls = (await requestLog(page, 'edit.explodeForm')).length;
  const changedBefore = (await eventLog(page, 'doc.changed')).length;

  const started = await page.evaluate(() => performance.now());
  await trigger(ctx, index, how, formUi, at, o);

  const result = await waitResult(statuses, said);
  const elapsed = result.at - started;
  observe(`${label}-用时 ms`, Math.round(elapsed));
  expectThat(
    label,
    result.text === TEXT.exploded(count),
    `状态栏：${TEXT.exploded(count)}`,
    result.text,
  );
  expectThat(label, result.tone === null, '成功的提示不是警告色', result.tone);
  const log = (await statuses()).slice(said).map((e) => e.text);
  observe(`${label}-状态栏`, log);
  expectThat(label, log[0] === TEXT.exploding, `状态栏先说“${TEXT.exploding}”再说结果`, log);
  const dom = await statusDom(page);
  expectThat(
    label,
    dom?.warning === false && dom.text === TEXT.exploded(count),
    '状态栏（DOM）是平常的结果色、文字对',
    dom,
  );
  const requests = (await requestLog(page, 'edit.explodeForm')).slice(calls);
  expectThat(label, requests.length === 1, '只发了一个 edit.explodeForm', requests);
  observe(`${label}-引擎用时 ms`, Math.round(requests[0]?.ms ?? -1));
  await waitExploded(page, index, before.list.length - 1 + count, count);

  const after = await snap(page, doc, index, { picture: false });
  const ids = checkChildren(label, before, after, form.id, count, o);
  // 协议：doc.changed 只推一个，这一页一项：内容组的编号在 removed，拆出来的在 added（《接口协议》6.5）
  const changed = (await eventLog(page, 'doc.changed')).slice(changedBefore);
  const change = changed[0]?.params?.changes?.[0];
  expectThat(
    `${label} doc.changed`,
    changed.length === 1 &&
      changed[0].params.version === before.version + 1 &&
      changed[0].params.changes.length === 1 &&
      change.pageId === doc.pageIds[index] &&
      same(change.removed, [form.id]) &&
      same(
        [...change.added].sort((a, b) => a - b),
        [...ids].sort((a, b) => a - b),
      ),
    `引擎只推一个 doc.changed：版本 ${before.version + 1}，这一页一项，removed 是 [${form.id}]，added 是拆出来的 ${JSON.stringify(ids)}`,
    changed.map((e) => e.params),
  );
  if (boxes) {
    for (const [i, id] of ids.entries()) {
      const child = after.list.find((object) => object.id === id);
      expectThat(
        `${label} 子对象 ${i + 1}`,
        boxNear(child?.bbox, boxes[i]),
        `第 ${i + 1} 个子对象的包围盒 ${JSON.stringify(boxes[i])}`,
        child,
      );
    }
  }
  await checkSelectionAndLayers(label, page, index, ids, formUi.name);
  await o.onExploded?.();
  const hist = await engineHistory(page, doc);
  await checkHistoryPanel(label, page, hist.count + 1);
  expectThat(label, after.state.dirty === true, '文档标成已修改', after.state.dirty);
  const version = await engineVersion(page, doc);
  expectThat(
    label,
    version === before.version + 1,
    `引擎的文档版本加 1（${before.version} → ${before.version + 1}）`,
    version,
  );
  expectThat(
    label,
    hist.labels.at(-1) === TEXT.historyLabel,
    `引擎的历史记录最后一步是“${TEXT.historyLabel}”`,
    hist,
  );
  // 画面：取消选中之后和拆之前逐像素比
  const picture = await snap(page, doc, index);
  const canvasDiff = await diffPictures(page, before.png, picture.png, `${label}-画布`);
  const thumbDiff = await diffPictures(page, before.thumb, picture.thumb, `${label}-缩略图`);
  observe(`${label}-画布比较`, statsLine(canvasDiff));
  observe(`${label}-缩略图比较`, statsLine(thumbDiff));
  expectThat(label, canvasDiff.ink > 300, '拆之前的画布上有东西可比', statsLine(canvasDiff));
  expectThat(
    label,
    samePicture(canvasDiff) || (o.allowEdge === true && oneEdgeOnly(canvasDiff)),
    '拆之前、拆之后的画布一样',
    statsLine(canvasDiff),
  );
  expectThat(
    label,
    samePicture(thumbDiff),
    '拆之前、拆之后引擎渲染的缩略图一样',
    statsLine(thumbDiff),
  );
  return { before, after, ids, form, picture };
}

/** 两张对象表（`obj.list` 的结果）是不是同一回事：编号、种类、层级一样，包围盒差不超过 `tolerance` pt。 */
function listsMatch(a, b, tolerance = 0.05) {
  return (
    a.length === b.length &&
    a.every(
      (x, i) =>
        x.id === b[i].id &&
        x.kind === b[i].kind &&
        x.z === b[i].z &&
        (x.bbox ?? []).length === (b[i].bbox ?? []).length &&
        (x.bbox ?? []).every((v, j) => near(v, b[i].bbox[j], tolerance)),
    )
  );
}

/**
 * 核对第 `index` 页现在的样子和之前记下的 `want`（`{ list, png, thumb }`）一样：对象表、画布、引擎缩略图。
 * 返回现在的样子。
 */
async function expectState(label, ctx, index, want, what) {
  const { page, doc } = ctx;
  const now = await snap(page, doc, index);
  expectThat(label, listsMatch(now.list, want.list), `对象表和“${what}”时一样`, {
    现在: brief(now.list),
    想要: brief(want.list),
  });
  const canvasDiff = await diffPictures(page, want.png, now.png, `${label}-画布`);
  const thumbDiff = await diffPictures(page, want.thumb, now.thumb, `${label}-缩略图`);
  expectThat(label, samePicture(canvasDiff), `画布和“${what}”时一样`, statsLine(canvasDiff));
  expectThat(label, samePicture(thumbDiff), `引擎缩略图和“${what}”时一样`, statsLine(thumbDiff));
  return now;
}

/** 点一下画布的标尺交汇处（那里底下没有对象），让输入框之类交出焦点；之后按键才到画布上。 */
async function focusCanvas(page) {
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
}

/** 第 `index` 页上一点（页面坐标，pt）在画布上现在是什么颜色（取一小块的平均，0–255）。先取消选中、挪开鼠标。 */
async function colorAt(page, index, x, y) {
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, []);
  });
  await parkMouse(page);
  await canvasIdle(page);
  const at = await pageToScreen(page, x, y, index);
  const png = await page.screenshot({
    clip: { x: Math.round(at.x) - 3, y: Math.round(at.y) - 3, width: 6, height: 6 },
  });
  return page.evaluate((b64) => window.__fxTools.meanColor({ b64 }), png.toString('base64'));
}

/** 动了文档之后等：引擎的版本号比 `previous` 大，界面的版本号跟上，画布画完。返回新的版本号。 */
async function settled(page, doc, previous, what) {
  const version = await waitFor(
    `${what}之后引擎的版本号变了`,
    async () => {
      const now = await engineVersion(page, doc);
      return now > previous ? now : null;
    },
    15_000,
    25,
  );
  await editSettled(page, version, what);
  return version;
}

/** 拖：从 (x, y) 按下，挪 (dx, dy) 个 CSS 像素，松开。 */
async function dragBy(page, from, dx, dy) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 8 });
  await page.mouse.up();
}

// ---------- 会话 ----------

/** 四个入口：各拆一页“灰、内容组、黑”。 */
const ENTRIES = [
  { name: '选择工具双击', how: 'dblclick' },
  { name: '对象菜单', how: 'menu' },
  { name: '图层右键菜单', how: 'layerMenu' },
  { name: '属性面板按钮', how: 'props' },
];

async function sessionA() {
  const run = await start([FILES.entries]);
  const { page } = run;
  try {
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    observe('A-文档', { docId: doc.docId, pages: doc.pageIds.length });

    for (const [k, entry] of ENTRIES.entries()) {
      await step(`A${k + 1} ${entry.name}`, page, async () => {
        const label = `A${k + 1} ${entry.name}`;
        await explodeAndCheck(ctx, k, entry.how, label, {
          count: 3,
          // 点内容组的蓝块（只有内容组的包围盒盖着它）；菜单、属性面板的入口先点它选中
          at: { x: 90, y: 165 },
          boxes: LAYERED_CHILDREN,
          onLayerMenu: async (items) => {
            observe('A3-图层右键菜单各项', items);
            const grey = (name) => items.find((item) => item.label === name)?.disabled;
            expectThat(
              label,
              ['剪切', '复制', '粘贴', '删除', TEXT.menuLabel, '导出为图片…'].every(
                (name) => grey(name) === false,
              ) && ['用最上面的形状剪切', '去掉剪切'].every((name) => grey(name) === true),
              '图层右键菜单里“拆开内容组”和剪切、复制、粘贴、删除、导出可点，两项剪切路径是灰的',
              items,
            );
            await shot(page, 'layer-menu-form');
          },
          onSection: async (section) => {
            observe('A4-属性面板内容组一节', section);
            expectThat(
              label,
              section.button === TEXT.menuLabel &&
                section.disabled === false &&
                section.hint === TEXT.hint,
              `属性面板“内容组”一节：按钮“${TEXT.menuLabel}”（可点）和说明“${TEXT.hint}”`,
              section,
            );
            await shot(page, 'props-form-section');
          },
          onExploded: () => shot(page, `entry-${k + 1}-layers`),
        });
        await shot(page, `entry-${k + 1}-after`);
      });
    }
  } finally {
    await stop(run, 'A');
  }
}

/** 外观不变：十一种样本各拆一个内容组，拆之前拆之后的画布、引擎缩略图逐像素比。 */
async function sessionB() {
  const run = await start([FILES.looks]);
  const { page } = run;
  try {
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    const sheet = [];
    for (const [k, look] of LOOKS.entries()) {
      await step(`B${k + 1} ${look.name}`, page, async () => {
        const label = `B${k + 1} ${look.name}`;
        const result = await explodeAndCheck(ctx, k, look.how ?? 'menu', label, {
          count: look.children,
          at: look.at ?? null,
          // 能用矩阵算出来的，子对象的位置也和独立算出来的比（包围盒容差 0.6 pt）
          boxes:
            look.boxes ?? (look.matrix ? BLOCK_RECTS.map((r) => mapBox(r, look.matrix)) : null),
          exactBox: look.exactBox ?? true,
          visible: look.visible ?? null,
          ...(look.show ? { show: look.show } : {}),
        });
        sheet.push({ label: `${k + 1} ${look.name}`, a: result.before.png, b: result.picture.png });
        observe(`${label}-子对象`, brief(result.after.list));
      });
    }
    if (sheet.length > 0) await saveSheet(page, 'looks-sheet', sheet);
  } finally {
    await stop(run, 'B');
  }
}

/** 拆完能改（拖动、改填充色、删除）、撤销重做一路到头、历史面板里点早的一步再点回来。 */
async function sessionC() {
  const run = await start([FILES.edit]);
  const { page } = run;
  try {
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    /** 各个状态（S0 原样，S1 拆开，S2 拖了蓝块，S3 红块改了色，S4 删了绿块）的对象表和画面 */
    const S = [];
    let kids = [];
    let formId = 0;

    await step('C1 拆开', page, async () => {
      const result = await explodeAndCheck(ctx, 0, 'menu', 'C1 拆开', {
        count: 3,
        boxes: LAYERED_CHILDREN,
      });
      S[0] = result.before;
      S[1] = result.picture;
      kids = result.ids;
      formId = result.form.id;
    });
    if (kids.length !== 3) {
      failures.push({ step: 'C 后面的步骤', error: '拆开没成，后面的步骤没法做' });
      return;
    }
    const [red, blue, green] = kids;

    await step('C2 拖动一个子对象', page, async () => {
      const label = 'C2 拖动蓝块';
      const blueAt = await pageToScreen(page, 100, 165, 0);
      await page.mouse.click(blueAt.x, blueAt.y);
      await waitFor(
        '点中蓝色子对象',
        async () => (await uiState(page)).selection.join() === `p0-${blue}`,
        3_000,
      );
      const v = await engineVersion(page, doc);
      const [dx, dy] = [60, -40];
      await dragBy(page, blueAt, dx, dy);
      await settled(page, doc, v, '拖动蓝块');
      S[2] = await snap(page, doc, 0);
      const was = S[1].list.find((object) => object.id === blue);
      const now = S[2].list.find((object) => object.id === blue);
      const want = [
        was.bbox[0] + dx / blueAt.scale,
        was.bbox[1] - dy / blueAt.scale,
        was.bbox[2] + dx / blueAt.scale,
        was.bbox[3] - dy / blueAt.scale,
      ];
      expectThat(
        label,
        boxNear(now.bbox, want, 1.2),
        `蓝块挪了 (${round1(dx / blueAt.scale)}, ${round1(-dy / blueAt.scale)}) pt`,
        {
          was: was.bbox,
          now: now.bbox,
          want,
        },
      );
      expectThat(
        label,
        listsMatch(
          S[2].list.filter((object) => object.id !== blue),
          S[1].list.filter((object) => object.id !== blue),
        ),
        '别的对象（灰块、红块、绿块、黑块）一个没动',
        { 现在: brief(S[2].list), 之前: brief(S[1].list) },
      );
      const diffs = await diffPictures(page, S[1].png, S[2].png);
      expectThat(label, !samePicture(diffs), '画面变了（蓝块挪走了）', statsLine(diffs));
      const hist = await engineHistory(page, doc);
      observe('C2-历史', hist.labels);
      expectThat(label, hist.count === 2, '引擎的历史记录里有两步（拆开、拖动）', hist);
      await shot(page, 'edit-dragged');
    });

    await step('C3 改一个子对象的填充色', page, async () => {
      const label = 'C3 改红块的填充色';
      const redAt = await pageToScreen(page, 28, 184, 0);
      await page.mouse.click(redAt.x, redAt.y);
      await waitFor(
        '点中红色子对象',
        async () => (await uiState(page)).selection.join() === `p0-${red}`,
        3_000,
      );
      const fill = page.locator('#mg-fill');
      await fill.waitFor({ timeout: 5_000 });
      await waitFor(
        '读出填充色',
        async () => /^#[0-9a-f]{6}$/.test(await fill.inputValue()),
        5_000,
      );
      const originalFill = await fill.inputValue();
      expectThat(label, originalFill === '#ff0000', '红块的填充色是 #ff0000', originalFill);
      const v = await engineVersion(page, doc);
      await fill.fill('#1a6fd0');
      await fill.press('Enter');
      await settled(page, doc, v, '改填充色');
      S[3] = await snap(page, doc, 0);
      const color = await colorAt(page, 0, 28, 184);
      expectThat(
        label,
        near(color[0], 0x1a, 14) && near(color[1], 0x6f, 14) && near(color[2], 0xd0, 14),
        '红块变成了 #1a6fd0',
        color,
      );
      expectThat(label, listsMatch(S[3].list, S[2].list), '对象表没变（只改了颜色）', {
        现在: brief(S[3].list),
        之前: brief(S[2].list),
      });
      const diffs = await diffPictures(page, S[2].png, S[3].png);
      expectThat(label, !samePicture(diffs), '画面变了（红块换了颜色）', statsLine(diffs));
    });

    await step('C4 删除一个子对象', page, async () => {
      const label = 'C4 删除绿块';
      const greenAt = await pageToScreen(page, 45, 140, 0);
      await page.mouse.click(greenAt.x, greenAt.y);
      await waitFor(
        '点中绿色子对象',
        async () => (await uiState(page)).selection.join() === `p0-${green}`,
        3_000,
      );
      const v = await engineVersion(page, doc);
      await page.keyboard.press('Delete');
      await settled(page, doc, v, '删除');
      S[4] = await snap(page, doc, 0);
      expectThat(
        label,
        listsMatch(
          S[4].list.map((o) => ({ ...o, z: 0 })),
          S[3].list.filter((object) => object.id !== green).map((o) => ({ ...o, z: 0 })),
        ),
        '对象表里只少了绿块，别的原样',
        { 现在: brief(S[4].list), 之前: brief(S[3].list) },
      );
      const diffs = await diffPictures(page, S[3].png, S[4].png);
      expectThat(label, !samePicture(diffs), '画面变了（绿块没了）', statsLine(diffs));
      const hist = await engineHistory(page, doc);
      observe('C4-历史', hist.labels);
      expectThat(label, hist.count === 4, '引擎的历史记录里有四步', hist);
    });

    await step('C5 连续撤销到头', page, async () => {
      const names = ['删除绿块之前', '拖动蓝块之前（红块改色之前）', '拆开之后', '拆开之前'];
      const wants = [S[3], S[2], S[1], S[0]];
      for (const [i, want] of wants.entries()) {
        const label = `C5 第 ${i + 1} 次撤销`;
        await focusCanvas(page);
        const v = await engineVersion(page, doc);
        await page.keyboard.press('Control+z');
        await settled(page, doc, v, label);
        await expectState(label, ctx, 0, want, `S${3 - i}（${names[i]}）`);
      }
      const now = await listAll(page, doc.docId, doc.pageIds[0]);
      const forms = now.filter((object) => object.kind === 'form');
      expectThat(
        'C5 回到内容组',
        forms.length === 1 && forms[0].id === formId && now.length === 3,
        `撤销到头之后又是一个内容组，编号还是原来的 ${formId}（共 3 个对象）`,
        brief(now),
      );
      const state = await uiState(page);
      expectThat(
        'C5 回到内容组',
        state.historyAt === 0,
        '界面的历史记录停在第一条（打开文档）',
        state.historyAt,
      );
      await focusCanvas(page);
      await page.keyboard.press('Control+z');
      await sleep(400);
      expectThat(
        'C5 撤销到头',
        (await engineVersion(page, doc)) === (await uiState(page)).version,
        '到头了再撤销什么也不做（版本号不变）',
        await uiState(page),
      );
    });

    await step('C6 连续重做到头', page, async () => {
      const names = ['拆开之后', '拖动蓝块之后', '红块改色之后', '删除绿块之后'];
      const wants = [S[1], S[2], S[3], S[4]];
      for (const [i, want] of wants.entries()) {
        const label = `C6 第 ${i + 1} 次重做`;
        await focusCanvas(page);
        const v = await engineVersion(page, doc);
        await page.keyboard.press('Control+Shift+z');
        await settled(page, doc, v, label);
        await expectState(label, ctx, 0, want, `S${i + 1}（${names[i]}）`);
      }
      const now = await listAll(page, doc.docId, doc.pageIds[0]);
      const ids = now.map((object) => object.id);
      expectThat(
        'C6 重做',
        kids.every((id) => id === green || ids.includes(id)) && !ids.includes(formId),
        `重做之后还是第一次拆出来的那几个编号（${JSON.stringify(kids)}，绿块已经删了）`,
        ids,
      );
    });

    await step('C7 历史面板点早的一步再点回来', page, async () => {
      await showTab(page, '历史记录');
      const steps = await historySteps(page);
      observe(
        'C7-历史面板',
        steps.map((s) => s.label),
      );
      expectThat(
        'C7',
        steps.length === 5 && steps.at(-1).label === '打开文档' && steps[0].current,
        '历史面板五项（新到旧），最上面一项是当前的，最下面是“打开文档”',
        steps,
      );
      const jumps = [
        { index: 4, want: S[0], what: '打开文档' },
        { index: 0, want: S[4], what: '最新的一步' },
        { index: 3, want: S[1], what: '“拆开内容组”' },
        { index: 2, want: S[2], what: '拖动之后' },
        { index: 0, want: S[4], what: '最新的一步（再回来）' },
      ];
      for (const jump of jumps) {
        const label = `C7 点历史面板的${jump.what}`;
        const v = await engineVersion(page, doc);
        await page.locator('button.mg-history-step').nth(jump.index).click();
        await settled(page, doc, v, label);
        await expectState(label, ctx, 0, jump.want, jump.what);
        const now = await historySteps(page);
        expectThat(
          label,
          now.findIndex((s) => s.current) === jump.index,
          `历史面板里当前的是第 ${jump.index + 1} 项`,
          now,
        );
      }
      await shot(page, 'history-after-jumps');
    });

    await step('C8 框选、调层级', page, async () => {
      const label = 'C8 框选、调层级';
      // 现在是最新的一步（红块改了色、蓝块挪了、绿块删了）：灰、红、蓝、黑四个对象
      await showPage(page, 0, { count: 4 });
      const was = await snap(page, doc, 0);
      const ids = was.list.map((object) => `p0-${object.id}`);
      // 框选：从页面左上角的空白处拖到右下，四个对象都在框里
      const from = await pageToScreen(page, 5, 5, 0);
      await dragBy(page, from, (290 - 5) * from.scale, (198 - 5) * from.scale);
      const picked = (await uiState(page)).selection;
      expectThat(
        label,
        same([...picked].sort(), [...ids].sort()),
        `框选选中了拆出来的子对象和别的对象，共 ${ids.length} 个`,
        picked,
      );
      // 点红块（在灰块上面、黑块下面），置于顶层：画面上红块盖住黑块的一角
      // 先取消框选（点在已选中的多个对象之一上不会变成只选它）
      await selectObjects(page, []);
      const redAt = await pageToScreen(page, 28, 184, 0);
      await page.mouse.click(redAt.x, redAt.y);
      await waitFor(
        '点中红色子对象',
        async () => (await uiState(page)).selection.join() === `p0-${red}`,
        3_000,
      );
      const v = await engineVersion(page, doc);
      await page.keyboard.press('Control+Shift+]');
      await settled(page, doc, v, '置于顶层');
      const now = await snap(page, doc, 0);
      expectThat(label, now.list.at(-1)?.id === red, '红块成了最上面的对象', brief(now.list));
      const color = await colorAt(page, 0, 50, 175);
      expectThat(
        label,
        near(color[0], 0x1a, 14) && near(color[1], 0x6f, 14) && near(color[2], 0xd0, 14),
        '红块和黑块重叠的地方现在是红块的颜色（#1a6fd0）',
        color,
      );
      await focusCanvas(page);
      const v2 = await engineVersion(page, doc);
      await page.keyboard.press('Control+z');
      await settled(page, doc, v2, '撤销置于顶层');
      await expectState(label, ctx, 0, was, '置于顶层之前');
    });

    await step('C9 拆开之后改文字', page, async () => {
      const label = 'C9 文字';
      await showPage(page, 1);
      const result = await explodeAndCheck(ctx, 1, 'menu', label, { count: 2 });
      const [first, second] = result.ids;
      const read = (ids) =>
        engineRequest(page, 'obj.get', { docId: doc.docId, ids, detail: 'text' });
      const details = await read([first, second]);
      observe('C9-文字详情', details);
      expectThat(
        label,
        details[0]?.text?.content === 'Hello Form' &&
          details[1]?.text?.content === 'second line' &&
          details.every((d) => d.text?.editable === true && d.text?.font === 'Helvetica'),
        '拆出来的两个文字对象：原文 Hello Form、second line，字体 Helvetica，能改',
        details,
      );
      const was = await snap(page, doc, 1);
      const target = was.list.find((object) => object.id === first);
      const centre = {
        x: (target.bbox[0] + target.bbox[2]) / 2,
        y: 200 - (target.bbox[1] + target.bbox[3]) / 2,
      };
      const at = await pageToScreen(page, centre.x, centre.y, 1);
      await page.mouse.click(at.x, at.y);
      await waitFor(
        '点中第一行文字',
        async () => (await uiState(page)).selection.join() === `p1-${first}`,
        3_000,
      );
      const input = page.locator('#mg-text-content');
      await input.waitFor({ timeout: 5_000 });
      await waitFor('读出原文', async () => (await input.inputValue()) === 'Hello Form', 5_000);
      const v = await engineVersion(page, doc);
      await input.fill('Hello Two');
      await input.press('Enter');
      await settled(page, doc, v, '改字');
      const after = await read([first, second]);
      expectThat(
        label,
        after[0]?.text?.content === 'Hello Two' && after[1]?.text?.content === 'second line',
        '第一行改成了 Hello Two，第二行没动',
        after,
      );
      const now = await snap(page, doc, 1);
      expectThat(
        label,
        same(
          now.list.map((o) => o.id),
          was.list.map((o) => o.id),
        ),
        '改字不换对象的编号',
        brief(now.list),
      );
      const diffs = await diffPictures(page, was.png, now.png);
      expectThat(label, !samePicture(diffs), '画面变了（第一行文字换了）', statsLine(diffs));
      await shot(page, 'edit-text');
      await focusCanvas(page);
      const v2 = await engineVersion(page, doc);
      await page.keyboard.press('Control+z');
      await settled(page, doc, v2, '撤销改字');
      await expectState(label, ctx, 1, was, '改字之前');
    });
  } finally {
    await stop(run, 'C');
  }
}

/** 两张对象表只比种类、层级和位置（存盘重开之后对象编号会重新排，不比编号）。 */
function shapesMatch(a, b, tolerance = 0.05) {
  return (
    a.length === b.length &&
    a.every(
      (x, i) =>
        x.kind === b[i].kind &&
        x.z === b[i].z &&
        (x.bbox ?? []).length === (b[i].bbox ?? []).length &&
        (x.bbox ?? []).every((v, j) => near(v, b[i].bbox[j], tolerance)),
    )
  );
}

/**
 * 存盘重开的一种做法：拷一份样本，在程序里做 `act`（拆开之类），用 `mode`（`incremental` 按 Ctrl+S，`full` 用 doc.save 的 full）
 * 存回去，关掉程序；再起一个程序打开存出来的文件，核对 `pages` 里每一页的对象（种类、位置）、画面和引擎缩略图都和存盘前一样。
 * `verify(ctx)` 在重开之后再做一点别的核对。
 */
async function saveCase(label, source, name, mode, act, pages, verify = null) {
  const file = join(work, name);
  copyFileSync(source, file);
  const original = readFileSync(file);
  const want = new Map();
  const first = await start([file]);
  try {
    const { page } = first;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    await step(`${label} 拆开并存盘`, page, async () => {
      await act(ctx);
      const version = await engineVersion(page, doc);
      if (mode === 'incremental') {
        await focusCanvas(page);
        await page.keyboard.press('Control+s');
        const message = await waitFor(
          '状态栏写“已保存”',
          () =>
            page.evaluate(() => {
              const text = window.__magpdf.store.getState().statusMessage?.text ?? null;
              return text?.startsWith('已保存') ? text : null;
            }),
          10_000,
        );
        expectThat(label, message === `已保存“${name}”`, `状态栏写“已保存“${name}””`, message);
        expectThat(
          label,
          (await uiState(page)).dirty === false,
          '存完去掉已修改标记',
          await uiState(page),
        );
      } else {
        const saved = await engineRequest(page, 'doc.save', { docId: doc.docId, mode: 'full' });
        observe(`${label}-doc.save 返回`, saved);
      }
      expectThat(
        label,
        (await engineVersion(page, doc)) === version,
        `保存不改文档版本（${version}）`,
        await engineVersion(page, doc),
      );
      for (const index of pages) {
        const count = (await listAll(page, doc.docId, doc.pageIds[index])).length;
        await showPage(page, index, { count });
        want.set(index, await snap(page, doc, index));
      }
    });
  } finally {
    await stop(first, label);
  }
  if (want.size === 0) return;
  const saved = readFileSync(file);
  observe(`${label}-文件大小`, { 存之前: original.length, 存之后: saved.length });
  expectThat(
    label,
    saved.subarray(0, 5).toString('latin1') === '%PDF-',
    '存出来的还是 PDF',
    saved.subarray(0, 8),
  );
  if (mode === 'incremental') {
    expectThat(
      label,
      saved.length > original.length && saved.subarray(0, original.length).equals(original),
      '增量保存：原文件的字节一个不动，后面追加',
      { 存之前: original.length, 存之后: saved.length },
    );
  } else {
    expectThat(label, !saved.equals(original), '完整重写：文件变了', {
      存之前: original.length,
      存之后: saved.length,
    });
  }

  const second = await start([file]);
  try {
    const { page } = second;
    await step(`${label} 重开`, page, async () => {
      const doc = await engineDoc(page);
      const ctx = { page, doc };
      for (const index of pages) {
        const was = want.get(index);
        await showPage(page, index, { count: was.list.length });
        const now = await snap(page, doc, index);
        expectThat(
          `${label} 重开 第 ${index + 1} 页`,
          shapesMatch(now.list, was.list),
          '重开之后这一页的对象（种类、层级、位置）和存盘之前一样',
          { 现在: brief(now.list), 存盘前: brief(was.list) },
        );
        const canvasDiff = await diffPictures(page, was.png, now.png, `${label}-画布`);
        const thumbDiff = await diffPictures(page, was.thumb, now.thumb, `${label}-缩略图`);
        observe(`${label}-重开第 ${index + 1} 页画布比较`, statsLine(canvasDiff));
        expectThat(
          `${label} 重开 第 ${index + 1} 页`,
          samePicture(canvasDiff),
          '画布和存盘之前一样',
          statsLine(canvasDiff),
        );
        expectThat(
          `${label} 重开 第 ${index + 1} 页`,
          samePicture(thumbDiff),
          '引擎缩略图和存盘之前一样',
          statsLine(thumbDiff),
        );
      }
      await verify?.(ctx);
    });
  } finally {
    await stop(second, `${label} 重开`);
  }
}

/** 拆开第 `index` 页第 `formIndex` 个内容组，位置按 `matrix` 算。 */
const explodeAt = (ctx, index, label, o) =>
  explodeAndCheck(ctx, index, o.how ?? 'menu', label, {
    count: 3,
    boxes: o.matrix ? BLOCK_RECTS.map((r) => mapBox(r, o.matrix)) : null,
    ...o,
  });

/** 存盘重开：增量保存、完整重写，拆完又改了一个子对象再存；共用的内容组拆一处再存。 */
async function sessionD() {
  const recolorRed = async (ctx) => {
    const { page, doc } = ctx;
    const at = await pageToScreen(page, 28, 184, 0);
    await page.mouse.click(at.x, at.y);
    const fill = page.locator('#mg-fill');
    await fill.waitFor({ timeout: 5_000 });
    await waitFor('读出填充色', async () => /^#[0-9a-f]{6}$/.test(await fill.inputValue()), 5_000);
    const v = await engineVersion(page, doc);
    await fill.fill('#1a6fd0');
    await fill.press('Enter');
    await settled(page, doc, v, '改填充色');
  };
  const cases = [
    {
      label: 'D1 增量保存',
      name: '存盘-增量.pdf',
      mode: 'incremental',
      act: (ctx) =>
        explodeAt(ctx, 0, 'D1 拆开', { matrix: [1, 0, 0, 1, 20, 10], boxes: LAYERED_CHILDREN }),
    },
    {
      label: 'D2 完整重写',
      name: '存盘-完整.pdf',
      mode: 'full',
      act: (ctx) => explodeAt(ctx, 0, 'D2 拆开', { boxes: LAYERED_CHILDREN }),
    },
    {
      label: 'D3 拆开后改了一个子对象',
      name: '存盘-改动.pdf',
      mode: 'incremental',
      act: async (ctx) => {
        await explodeAt(ctx, 0, 'D3 拆开', { boxes: LAYERED_CHILDREN });
        await recolorRed(ctx);
      },
      verify: async ({ page }) => {
        const color = await colorAt(page, 0, 28, 184);
        expectThat(
          'D3 重开',
          near(color[0], 0x1a, 14) && near(color[1], 0x6f, 14) && near(color[2], 0xd0, 14),
          '重开之后红块还是改过的颜色 #1a6fd0',
          color,
        );
      },
    },
  ];
  for (const c of cases) {
    try {
      await saveCase(c.label, FILES.layered, c.name, c.mode, c.act, [0], c.verify);
    } catch (error) {
      failures.push({ step: c.label, error: describeError(error) });
      console.log(`步骤失败 [${c.label}]：${describeError(error).split(' | ')[0]}`);
    }
  }
  // 共用的内容组：拆第 1 页的第一处，存盘重开，第 1 页的第二处、第 2 页的还是内容组
  try {
    await saveCase(
      'D4 共用的内容组拆一处再存',
      FILES.shared,
      '存盘-共用.pdf',
      'incremental',
      (ctx) =>
        explodeAt(ctx, 0, 'D4 拆开', {
          how: 'dblclick',
          at: { x: 90, y: 165 },
          matrix: [1, 0, 0, 1, 20, 10],
        }),
      [0, 1],
      async ({ page, doc }) => {
        const p0 = await listAll(page, doc.docId, doc.pageIds[0]);
        const p1 = await listAll(page, doc.docId, doc.pageIds[1]);
        expectThat(
          'D4 重开',
          p0.filter((o) => o.kind === 'form').length === 1 &&
            p1.length === 1 &&
            p1[0].kind === 'form',
          '重开之后第 1 页只剩第二处还是内容组，第 2 页的内容组还在',
          { 第一页: brief(p0), 第二页: brief(p1) },
        );
      },
    );
  } catch (error) {
    failures.push({ step: 'D4 共用', error: describeError(error) });
    console.log(`步骤失败 [D4 共用]：${describeError(error).split(' | ')[0]}`);
  }
}

/** 同一个 XObject 用了几次：拆一处，别处不动；嵌套的内容组一次拆一层。 */
async function sessionE() {
  const run = await start([FILES.shared]);
  try {
    const { page } = run;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    const orig = [];
    await step('E1 共用的内容组一处一处拆', page, async () => {
      for (const index of [1, 0]) {
        const count = (await listAll(page, doc.docId, doc.pageIds[index])).length;
        await showPage(page, index, { count });
        orig[index] = await snap(page, doc, index);
      }
      expectThat(
        'E1',
        orig[0].list.filter((o) => o.kind === 'form').length === 2 && orig[1].list.length === 1,
        '第 1 页两个内容组、第 2 页一个，都是同一个 XObject',
        [brief(orig[0].list), brief(orig[1].list)],
      );
      // 拆第 1 页的第一处
      await explodeAt(ctx, 0, 'E1 拆第 1 页的第一处', {
        how: 'dblclick',
        at: { x: 90, y: 165 },
        matrix: [1, 0, 0, 1, 20, 10],
      });
      const after0 = await listAll(page, doc.docId, doc.pageIds[0]);
      const second = orig[0].list.filter((o) => o.kind === 'form')[1];
      const still = after0.find((o) => o.id === second.id);
      expectThat(
        'E1',
        still?.kind === 'form' &&
          boxNear(still.bbox, second.bbox, 0.05) &&
          after0.at(-1).id === second.id,
        '第 1 页的第二处还是内容组（编号、位置不变），在最上面',
        brief(after0),
      );
      await showPage(page, 1, { count: 1 });
      await expectState('E1 第 2 页', ctx, 1, orig[1], '拆之前');
      // 再拆第二处
      await explodeAt(ctx, 0, 'E1 拆第 1 页的第二处', {
        how: 'dblclick',
        at: { x: 220, y: 95 },
        matrix: [1, 0, 0, 1, 150, 80],
      });
      await showPage(page, 1, { count: 1 });
      await expectState('E1 第 2 页（两处都拆了）', ctx, 1, orig[1], '拆之前');
      // 第 2 页那处也拆
      await explodeAt(ctx, 1, 'E1 拆第 2 页的', { matrix: [1, 0, 0, 1, 40, 40] });
      const hist = await engineHistory(page, doc);
      expectThat(
        'E1',
        same(hist.labels, [TEXT.historyLabel, TEXT.historyLabel, TEXT.historyLabel]),
        '历史记录三步“拆开内容组”',
        hist,
      );
      // 全撤销：三个内容组都回来，编号、画面和最初一样
      for (let i = 0; i < 3; i++) {
        await focusCanvas(page);
        const v = await engineVersion(page, doc);
        await page.keyboard.press('Control+z');
        await settled(page, doc, v, `撤销第 ${i + 1} 次`);
      }
      for (const index of [0, 1]) {
        await showPage(page, index, { count: orig[index].list.length });
        await expectState(`E1 全撤销 第 ${index + 1} 页`, ctx, index, orig[index], '一开始');
      }
    });
  } finally {
    await stop(run, 'E1');
  }

  const nested = await start([FILES.nested]);
  try {
    const { page } = nested;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    await step('E2 嵌套的内容组一次拆一层', page, async () => {
      await showPage(page, 0, { count: 1 });
      const orig = await snap(page, doc, 0);
      expectThat(
        'E2',
        orig.list.length === 1 && orig.list[0].kind === 'form',
        '页面上先是一个内容组（外层）',
        brief(orig.list),
      );
      const outer = await explodeAndCheck(ctx, 0, 'menu', 'E2 拆外层', {
        count: 3,
        allowForms: true,
        allowEdge: true,
      });
      const kinds = outer.after.list.map((o) => o.kind);
      expectThat(
        'E2',
        same(kinds, ['path', 'form', 'path']),
        '拆外层之后：红块、里层（还是内容组）、蓝块',
        kinds,
      );
      const names = (await uiObjects(page, 0)).map((o) => o.type);
      expectThat(
        'E2',
        same(names, ['path', 'form', 'path']),
        '界面上同样：路径、内容组、路径',
        names,
      );
      await shot(page, 'nested-after-outer');
      const inner = await explodeAndCheck(ctx, 0, 'menu', 'E2 拆里层', { count: 2 });
      const kinds2 = inner.after.list.map((o) => o.kind);
      expectThat(
        'E2',
        same(kinds2, ['path', 'path', 'path', 'path']),
        '再拆里层：四个路径',
        kinds2,
      );
      const hist = await engineHistory(page, doc);
      expectThat(
        'E2',
        same(hist.labels, [TEXT.historyLabel, TEXT.historyLabel]),
        '历史记录两步“拆开内容组”',
        hist,
      );
      for (let i = 0; i < 2; i++) {
        await focusCanvas(page);
        const v = await engineVersion(page, doc);
        await page.keyboard.press('Control+z');
        await settled(page, doc, v, `撤销第 ${i + 1} 次`);
      }
      await showPage(page, 0, { count: 1 });
      await expectState('E2 全撤销', ctx, 0, orig, '一开始');
    });
  } finally {
    await stop(nested, 'E2');
  }
}

/** 第 `index` 页上 `object`（`obj.list` 的一项）的中心，页面坐标（pt，左上角为原点）。 */
const centreOf = (object, height = 200) => ({
  x: (object.bbox[0] + object.bbox[2]) / 2,
  y: height - (object.bbox[1] + object.bbox[3]) / 2,
});

/** 状态栏那一条（窗口底部）截下来。 */
const statusBarShot = (page, name) =>
  page.screenshot({
    path: join(shots, `form-explode-${name}.png`),
    clip: { x: 0, y: 872, width: 1440, height: 28 },
  });

/**
 * 在第 `index` 页上拆一个会被拒绝的内容组，核对拒绝之后一切都和没做过一样：状态栏（警告色、原话）、引擎的版本号、
 * 历史记录、对象表、界面的已修改标记、画面、没有推 doc.changed；请求恰好一个，错误码对。
 * `o.message` 是状态栏上应当有的整句；`o.either` 为真时拆开了也算对（只核对画面）。
 */
async function explodeRefused(ctx, index, how, label, o = {}) {
  const { page, doc, statuses } = ctx;
  const { message, at = null, formIndex = 0, code = CODE.notExplodable } = o;
  const count = (await listAll(page, doc.docId, doc.pageIds[index])).length;
  await showPage(page, index, { count, ...(o.show ?? {}) });
  const before = await snap(page, doc, index);
  const form = before.list.filter((object) => object.kind === 'form')[formIndex];
  const formUi = before.ui.find((object) => object.id === `p${index}-${form?.id}`);
  if (!form || !formUi)
    throw new Error(
      `第 ${index + 1} 页上没有第 ${formIndex + 1} 个内容组：${JSON.stringify(brief(before.list))}`,
    );
  const hist = await engineHistory(page, doc);
  const said = (await statuses()).length;
  const calls = (await requestLog(page, 'edit.explodeForm')).length;
  const changedBefore = (await eventLog(page, 'doc.changed')).length;
  await trigger(ctx, index, how, formUi, at, o);
  const result = await waitResult(statuses, said);
  const selectionNow = (await uiState(page)).selection;
  if (o.either && result.text.startsWith('已拆开内容组')) {
    observe(`${label}-结果`, `拆开了：${result.text}`);
    await waitExploded(
      page,
      index,
      count - 1 + Number(/(\d+) 个对象/.exec(result.text)?.[1] ?? 1),
      Number(/(\d+) 个对象/.exec(result.text)?.[1] ?? 1),
    );
    const picture = await snap(page, doc, index);
    const canvasDiff = await diffPictures(page, before.png, picture.png);
    expectThat(
      label,
      samePicture(canvasDiff) || (o.allowEdge === true && oneEdgeOnly(canvasDiff)),
      '拆开了的话画面和拆之前一样',
      statsLine(canvasDiff),
    );
    return { exploded: true };
  }
  const log = (await statuses()).slice(said).map((e) => ({ text: e.text, tone: e.tone }));
  observe(`${label}-状态栏`, log);
  const dom = await statusDom(page);
  observe(
    `${label}-状态栏DOM`,
    dom
      ? {
          text: dom.text,
          warning: dom.warning,
          clipped: dom.clipped,
          宽: [dom.clientWidth, dom.scrollWidth],
          title: dom.title === dom.text,
        }
      : null,
  );
  await statusBarShot(page, `refuse-${index + 1}`);
  const textOk = o.either
    ? result.text.includes(o.reason) &&
      /^(拆开后外观会变|没法确认拆开后外观不变)，不能拆开这个内容组/.test(result.text)
    : result.text === message;
  expectThat(
    label,
    result.tone === 'warning' && textOk,
    `状态栏是警告色，原话“${message ?? o.reason}”`,
    result,
  );
  expectThat(
    label,
    log[0]?.text === TEXT.exploding,
    `状态栏先说“${TEXT.exploding}”再说拒绝的原因`,
    log,
  );
  expectThat(
    label,
    dom?.warning === true && dom.text === result.text,
    '状态栏（DOM）是警告色、文字就是原因',
    dom,
  );
  expectThat(
    label,
    dom?.clipped === false,
    '整句原因在状态栏里完整放得下（没有被省略号截断）',
    dom && { 宽: [dom.clientWidth, dom.scrollWidth], 文字: dom.text },
  );
  const requests = (await requestLog(page, 'edit.explodeForm')).slice(calls);
  expectThat(
    label,
    requests.length === 1 && requests[0].code === code,
    `只发了一个 edit.explodeForm，引擎答 ${code}`,
    requests.map((r) => ({ code: r.code, error: r.error })),
  );
  await sleep(400);
  const after = await snap(page, doc, index);
  const histAfter = await engineHistory(page, doc);
  expectThat(
    label,
    listsMatch(after.list, before.list, 0.001),
    '对象表（编号、种类、层级、位置）一个字不变',
    { 现在: brief(after.list), 之前: brief(before.list) },
  );
  expectThat(
    label,
    after.version === before.version,
    `引擎的文档版本不变（${before.version}）`,
    after.version,
  );
  expectThat(label, same(histAfter, hist), '历史记录不变', { 现在: histAfter, 之前: hist });
  expectThat(
    label,
    after.state.dirty === before.state.dirty,
    `“已修改”标记不变（${before.state.dirty}）`,
    after.state.dirty,
  );
  expectThat(
    label,
    after.state.version === before.state.version,
    '界面里的文档版本不变',
    after.state.version,
  );
  expectThat(
    label,
    (await eventLog(page, 'doc.changed')).length === changedBefore,
    '引擎没有推 doc.changed',
    (await eventLog(page, 'doc.changed')).slice(changedBefore),
  );
  expectThat(label, same(selectionNow, [formUi.id]), '内容组还选着', selectionNow);
  const canvasDiff = await diffPictures(page, before.png, after.png, `${label}-画布`);
  const thumbDiff = await diffPictures(page, before.thumb, after.thumb, `${label}-缩略图`);
  expectThat(label, samePicture(canvasDiff), '画布和拒绝之前一样', statsLine(canvasDiff));
  expectThat(label, samePicture(thumbDiff), '引擎缩略图和拒绝之前一样', statsLine(thumbDiff));
  return { exploded: false, result, dom };
}

/** 拒绝（和原版 PDFium 会拒绝、现在拆得开的）：每种内容组一页；组件、不是内容组的对象走引擎。 */
async function sessionF() {
  const run = await start([FILES.refusals]);
  const { page } = run;
  try {
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    const hows = ['dblclick', 'menu', 'layerMenu', 'props'];
    for (const [k, refusal] of REFUSALS.entries()) {
      await step(`F${k + 1} ${refusal.name}`, page, async () => {
        const label = `F${k + 1} ${refusal.name}`;
        const list = await listAll(page, doc.docId, doc.pageIds[k]);
        const form = list.find((object) => object.kind === 'form');
        const how = refusal.noCanvas ? 'layerMenu' : hows[k % hows.length];
        const outcome = await explodeRefused(ctx, k, how, label, {
          message:
            refusal.message ?? (refusal.reason ? `${TEXT.lossy}（${refusal.reason}）` : undefined),
          reason: refusal.reason ?? '',
          either: refusal.either ?? refusal.explodes ?? false,
          allowEdge: refusal.allowEdge ?? false,
          at: refusal.noCanvas || !form ? null : centreOf(form),
        });
        if (refusal.explodes) {
          expectThat(label, outcome.exploded, '拆得开（修补版写得对）', outcome.result);
        }
      });
    }

    await step('F12 不是内容组的对象', page, async () => {
      const label = 'F12 不是内容组';
      const index = REFUSALS.length;
      const count = (await listAll(page, doc.docId, doc.pageIds[index])).length;
      await showPage(page, index, { count });
      const before = await snap(page, doc, index);
      const path = before.list.find((object) => object.kind === 'path');
      const form = before.list.find((object) => object.kind === 'form');
      // 界面：选中路径，“拆开内容组”灰着，属性面板没有“内容组”一节
      await selectObjects(page, [`p${index}-${path.id}`]);
      await showTab(page, '属性');
      const item = await menuItemState(page);
      expectThat(
        label,
        item.count === 1 && item.disabled === true,
        '选中的是路径：对象菜单里“拆开内容组”灰着',
        item,
      );
      expectThat(
        label,
        (await propsSection(page)) === null,
        '选中的是路径：属性面板没有“内容组”一节',
        await propsSection(page),
      );
      // 引擎：直接问
      const version = await engineVersion(page, doc);
      const asked = await engineTry(page, 'edit.explodeForm', {
        docId: doc.docId,
        baseVersion: version,
        id: path.id,
      });
      observe(`${label}-引擎答`, asked);
      expectThat(
        label,
        asked.err?.code === CODE.notForm && asked.err.message === TEXT.notForm,
        `路径：引擎答 ${CODE.notForm}（“${TEXT.notForm}”）`,
        asked,
      );
      const missing = await engineTry(page, 'edit.explodeForm', {
        docId: doc.docId,
        baseVersion: version,
        id: 999_999,
      });
      observe(`${label}-不存在的编号`, missing);
      expectThat(
        label,
        missing.err?.code === CODE.notFound,
        `不存在的编号：引擎答 ${CODE.notFound}`,
        missing,
      );
      expectThat(
        label,
        (await engineVersion(page, doc)) === version,
        '两次直接问都不改文档',
        await engineVersion(page, doc),
      );
      const after = await snap(page, doc, index, { picture: false });
      expectThat(
        label,
        listsMatch(after.list, before.list, 0.001),
        '对象表不变',
        brief(after.list),
      );
      // 内容组本身是能拆的（对照）：菜单可点
      await selectObjects(page, [`p${index}-${form.id}`]);
      const formItem = await menuItemState(page);
      expectThat(
        label,
        formItem.count === 1 && formItem.disabled === false,
        '对照：选中内容组时菜单项可点',
        formItem,
      );
    });

    await step('F13 组件', page, async () => {
      const label = 'F13 组件';
      const index = 0;
      await showPage(page, index);
      const v0 = await engineVersion(page, doc);
      const at = await pageToScreen(page, 150, 60, index);
      await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
      await page.mouse.click(at.x, at.y);
      await settled(page, doc, v0, '置入条码');
      const now = await listAll(page, doc.docId, doc.pageIds[index]);
      const barcode = now.find((o) => o.comp);
      expectThat(label, Boolean(barcode), '页面上多了一个组件对象（带 comp）', brief(now));
      const ui = (await uiObjects(page, index)).find((o) => o.component);
      await selectObjects(page, [ui.id]);
      await showTab(page, '属性');
      const item = await menuItemState(page);
      expectThat(
        label,
        item.count === 1 && item.disabled === true,
        '选中组件：“拆开内容组”灰着',
        item,
      );
      expectThat(
        label,
        (await propsSection(page)) === null,
        '选中组件：属性面板没有“内容组”一节',
        await propsSection(page),
      );
      const v = await engineVersion(page, doc);
      const asked = await engineTry(page, 'edit.explodeForm', {
        docId: doc.docId,
        baseVersion: v,
        id: barcode.id,
      });
      observe(`${label}-引擎答`, asked);
      expectThat(
        label,
        asked.err?.code === CODE.notExplodable && asked.err.message === TEXT.component,
        `组件：引擎答 ${CODE.notExplodable}（“${TEXT.component}”）`,
        asked,
      );
      expectThat(
        label,
        (await engineVersion(page, doc)) === v,
        '文档不变',
        await engineVersion(page, doc),
      );
    });
  } finally {
    // 这个会话里引擎故意被问了会出错的请求（拒绝、不存在的编号），控制台会有报错，异常照算
    await stop(run, 'F', { expectedProblems: true });
  }
}

/** 第 `index` 页的大小（pt）。 */
function pageSize(page, index) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const p = state.documents[state.activeDocumentId].snapshot.pages[index];
    return { width: p.width, height: p.height };
  }, index);
}

/**
 * 只能添加内容的页：界面不让拆（菜单、属性面板、图层右键菜单灰着），双击说原因，引擎也拒绝（3004）；
 * 校验还没做完（界面还不知道）时去拆，引擎自己拦下，界面说同一句话，并马上请引擎校验、标出这一页。
 */
async function sessionG() {
  const run = await start([FILES.reused]);
  try {
    const { page } = run;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    await step('G1 两页共用内容流、内容组画了三次：只能添加内容的页', page, async () => {
      const frozen = await waitFor(
        '界面标出这一页只能添加内容',
        () => uiOverlayOnly(page, 0),
        30_000,
      );
      observe('G1-原因', frozen);
      const banner = await page.locator('.mg-doc-banner').allTextContents();
      observe('G1-提示条', banner);
      expectThat('G1', banner.length === 1, '文档上方有“只能添加内容”的提示条', banner);
      const list = await listAll(page, doc.docId, doc.pageIds[0]);
      const forms = list.filter((o) => o.kind === 'form');
      expectThat(
        'G1',
        forms.length === 3,
        '页面上是三个内容组（同一个 XObject 画了三次）',
        brief(list),
      );
      await showPage(page, 0, { count: list.length });
      const before = await snap(page, doc, 0);
      const hist = await engineHistory(page, doc);
      const top = forms.at(-1);
      const topUi = before.ui.find((o) => o.id === `p0-${top.id}`);
      const centre = centreOf(top, (await pageSize(page, 0)).height);
      // 1. 双击：状态栏（警告色）说原因，不发请求
      const said = (await statuses()).length;
      const at = await pageToScreen(page, centre.x, centre.y, 0);
      await page.mouse.dblclick(at.x, at.y);
      const result = await waitFor(
        '状态栏出现提示',
        async () => (await statuses()).slice(said).find((e) => e.tone === 'warning') ?? null,
        5_000,
        25,
      );
      const dom = await statusDom(page);
      observe('G1-双击的状态栏', { text: result.text, clipped: dom?.clipped });
      await shot(page, 'overlay-only-dblclick');
      expectThat(
        'G1 双击',
        result.text === TEXT.overlayOnly,
        `状态栏（警告色）：${TEXT.overlayOnly}`,
        result,
      );
      expectThat('G1 双击', dom?.clipped === false, '整句放得下', dom);
      const requests = await requestLog(page, 'edit.explodeForm');
      expectThat(
        'G1 双击',
        requests.length === 0,
        '界面已经知道这一页只能添加内容：没有发 edit.explodeForm',
        requests,
      );
      // 2. 选中内容组（用选择的接口选，不经过画布上的点选）：菜单灰着、属性面板按钮灰着
      await selectObjects(page, [topUi.id]);
      await showTab(page, '属性');
      const item = await menuItemState(page);
      expectThat(
        'G1 菜单',
        item.count === 1 && item.disabled === true,
        '对象菜单里“拆开内容组”灰着',
        item,
      );
      const section = await propsSection(page);
      observe('G1-属性面板', section);
      expectThat(
        'G1 属性面板',
        section === null || section.disabled === true,
        '属性面板里没有“内容组”一节，或者按钮灰着',
        section,
      );
      // 3. 图层右键菜单：拆开内容组灰着
      await showTab(page, '图层');
      await layerRow(page, topUi.name)
        .first()
        .locator('.mg-layer, .mg-layer-name')
        .first()
        .click({ button: 'right' });
      const popup = page.locator('.mg-menu-popup.mg-layer-context-menu');
      const shown = await popup.waitFor({ timeout: 3_000 }).then(
        () => true,
        () => false,
      );
      const items = shown
        ? await popup.locator('button.mg-menu-item[role=menuitem]').evaluateAll((buttons) =>
            buttons.map((b) => ({
              label: b.querySelector('.mg-menu-label')?.textContent,
              disabled: b.disabled,
            })),
          )
        : [];
      observe('G1-图层右键菜单', items);
      expectThat(
        'G1 图层右键菜单',
        items.find((i) => i.label === TEXT.menuLabel)?.disabled !== false,
        '图层右键菜单里“拆开内容组”灰着或没有',
        items,
      );
      if (shown) await page.keyboard.press('Escape');
      // 4. 引擎：直接拆，3004
      const version = await engineVersion(page, doc);
      const asked = await engineTry(page, 'edit.explodeForm', {
        docId: doc.docId,
        baseVersion: version,
        id: top.id,
      });
      observe('G1-引擎答', asked);
      expectThat(
        'G1 引擎',
        asked.err?.code === CODE.overlayOnly,
        `引擎答 ${CODE.overlayOnly}（这一页只能添加内容）`,
        asked,
      );
      const after = await snap(page, doc, 0);
      expectThat(
        'G1',
        listsMatch(after.list, before.list, 0.001) && after.version === before.version,
        '对象表、版本号不变',
        {
          版本: [before.version, after.version],
        },
      );
      expectThat(
        'G1',
        same(await engineHistory(page, doc), hist),
        '历史记录不变',
        await engineHistory(page, doc),
      );
      const canvasDiff = await diffPictures(page, before.png, after.png, 'G1-画布');
      expectThat('G1', samePicture(canvasDiff), '画布不变', statsLine(canvasDiff));
    });
  } finally {
    await stop(run, 'G1', { expectedProblems: true });
  }

  const hold = await start([FILES.readonly]);
  try {
    const { page } = hold;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    await step('G2 校验还没做完就去拆', page, async () => {
      // 让界面不知道最后一页只能添加内容，就像引擎还没校验完那样：校验有结论之前，引擎对这一页的快照说
      // `pending`（《接口协议》5.3：查快照不会触发校验）；有了结论推来的 fidelity.result 扣下来，等一会儿再放。
      await page.evaluate(
        (pageId) => {
          const transport = window.__magpdfTransport;
          const request = transport.request.bind(transport);
          window.__fxPending = true;
          transport.request = (method, params) =>
            request(method, params).then((result) =>
              method === 'doc.snapshot' && window.__fxPending && Array.isArray(result?.pages)
                ? {
                    ...result,
                    pages: result.pages.map((p) =>
                      p.pageId === pageId ? { ...p, fidelity: 'pending', fidelityReason: null } : p,
                    ),
                  }
                : result,
            );
          const held = (window.__fxHeld = []);
          window.__fxHold = true;
          const originals = [...transport.listeners];
          transport.listeners.clear();
          for (const listener of originals) {
            transport.listeners.add((event) => {
              if (window.__fxHold && event.method === 'fidelity.result')
                held.push({ listener, event });
              else listener(event);
            });
          }
        },
        doc.pageIds[doc.pageIds.length - 1],
      );
      const last = doc.pageIds.length - 1;
      await showPage(page, last, { count: 1 });
      // 引擎对最后一页的校验做完了（结果被扣下），界面还不知道
      const result = await waitFor(
        '引擎推来了最后一页的校验结果（被扣下）',
        () =>
          page.evaluate(
            (pageId) =>
              window.__fxHeld.map((h) => h.event.params).find((p) => p.pageId === pageId) ?? null,
            doc.pageIds[last],
          ),
        30_000,
        50,
      );
      observe('G2-被扣下的校验结果', result);
      expectThat(
        'G2',
        (await uiOverlayOnly(page, last)) === null,
        '界面里这一页还没有标成只能添加内容',
        await uiOverlayOnly(page, last),
      );
      const list = await listAll(page, doc.docId, doc.pageIds[last]);
      const form = list.find((o) => o.kind === 'form');
      const before = await snap(page, doc, last);
      const hist = await engineHistory(page, doc);
      const said = (await statuses()).length;
      const calls = (await requestLog(page, 'edit.explodeForm')).length;
      const fidelityCalls = (await requestLog(page)).filter((c) =>
        c.method.startsWith('fidelity.'),
      ).length;
      const at = await pageToScreen(page, centreOf(form).x, centreOf(form).y, last);
      await page.mouse.dblclick(at.x, at.y);
      const warning = await waitFor(
        '状态栏出现提示',
        async () => (await statuses()).slice(said).find((e) => e.tone === 'warning') ?? null,
        10_000,
        25,
      );
      observe('G2-状态栏', warning);
      expectThat(
        'G2',
        warning.text === TEXT.overlayOnly,
        `状态栏（警告色）：${TEXT.overlayOnly}`,
        warning,
      );
      const requests = (await requestLog(page, 'edit.explodeForm')).slice(calls);
      expectThat(
        'G2',
        requests.length === 1 && requests[0].code === CODE.overlayOnly,
        `界面还不知道，所以发了一个 edit.explodeForm，引擎答 ${CODE.overlayOnly}`,
        requests.map((r) => ({ code: r.code, error: r.error })),
      );
      await sleep(500);
      const fidelity = (await requestLog(page))
        .filter((c) => c.method.startsWith('fidelity.'))
        .slice(fidelityCalls);
      observe(
        'G2-之后发的校验请求',
        fidelity.map((c) => c.method),
      );
      expectThat('G2', fidelity.length >= 1, '界面马上请引擎校验这一页', fidelity);
      const after = await snap(page, doc, last);
      expectThat(
        'G2',
        after.version === before.version && same(await engineHistory(page, doc), hist),
        '版本号、历史记录不变',
        {
          版本: [before.version, after.version],
        },
      );
      expectThat('G2', listsMatch(after.list, before.list, 0.001), '对象表不变', brief(after.list));
      // 放行被扣下的校验结果：界面标出这一页，出提示条
      await page.evaluate(() => {
        window.__fxPending = false;
        window.__fxHold = false;
        for (const { listener, event } of window.__fxHeld) listener(event);
      });
      const frozen = await waitFor(
        '界面标出这一页只能添加内容',
        () => uiOverlayOnly(page, last),
        10_000,
      );
      observe('G2-放行之后', frozen);
      const banner = await page.locator('.mg-doc-banner').allTextContents();
      expectThat('G2', banner.length === 1, '放行之后出了提示条', banner);
      await shot(page, 'overlay-only-banner');
    });
  } finally {
    await stop(hold, 'G2', { expectedProblems: true });
  }
}

/** 点工具栏里的工具（`label` 是工具的中文名：选择、抓手、缩放、文字）。 */
async function pickTool(page, label) {
  await page.locator(`.mg-tool[aria-label^="${label}"]`).click();
  await waitFor(
    `当前工具是${label}`,
    async () =>
      ({ 选择: 'select', 抓手: 'hand', 缩放: 'zoom', 文字: 'text' })[label] ===
      (await uiState(page)).tool,
    3_000,
  );
}

/**
 * 界面状态：选中什么时能拆、锁定和隐藏、别的工具下双击、双击文字和组件和空白处；连点（同一个入口连着触发，
 * 引擎答完到界面更新之间的空档里再触发）。
 */
async function sessionH() {
  const run = await start([FILES.states]);
  try {
    const { page } = run;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    const explodeCalls = async () => (await requestLog(page, 'edit.explodeForm')).length;

    await step('H1 选中什么的时候能拆', page, async () => {
      await showPage(page, 0, { count: 3 });
      const list = await listAll(page, doc.docId, doc.pageIds[0]);
      const id = (o) => `p0-${o.id}`;
      const rows = [
        ['没选', [], false],
        ['选了一个路径', [id(list[0])], false],
        ['选了一个内容组', [id(list[1])], true],
        ['选了内容组和路径', [id(list[1]), id(list[0])], false],
        ['全选', list.map(id), false],
      ];
      for (const [what, selection, enabled] of rows) {
        await selectObjects(page, selection);
        await showTab(page, '属性');
        const item = await menuItemState(page);
        const section = await propsSection(page);
        observe(`H1-${what}`, { 菜单项灰着: item.disabled, 属性面板内容组一节: section !== null });
        expectThat(
          `H1 ${what}`,
          item.count === 1 && item.disabled === !enabled,
          `“拆开内容组”菜单项${enabled ? '可点' : '灰着'}`,
          item,
        );
        expectThat(
          `H1 ${what}`,
          enabled ? section?.disabled === false : section === null,
          enabled ? '属性面板有“内容组”一节，按钮可点' : '属性面板没有“内容组”一节',
          section,
        );
      }
      expectThat(
        'H1',
        (await explodeCalls()) === 0,
        '这一步里没有发过 edit.explodeForm',
        await explodeCalls(),
      );
    });

    await step('H2 锁定、隐藏的内容组', page, async () => {
      await showPage(page, 0, { count: 3 });
      const list = await listAll(page, doc.docId, doc.pageIds[0]);
      const form = list[1];
      const formUi = (await uiObjects(page, 0)).find((o) => o.id === `p0-${form.id}`);
      const centre = centreOf(form);
      const before = await snap(page, doc, 0, { picture: false });
      for (const [what, which] of [
        ['锁定', 1],
        ['隐藏', 0],
      ]) {
        const label = `H2 ${what}`;
        await showTab(page, '图层');
        const toggle = layerRow(page, formUi.name).first().locator('.mg-layer-toggle').nth(which);
        // 锁定存进文件，要等引擎回来；隐藏只记在界面上
        const isOn = async () =>
          which === 1
            ? (await uiObjects(page, 0)).find((o) => o.id === formUi.id)?.locked === true
            : (await uiState(page)).hidden.includes(formUi.id);
        const turned = async (on, version) => {
          await editSettled(page, version, `${label}开关`);
          return (await isOn()) === on;
        };
        await toggle.click();
        const on = await turned(true, before.version + (which === 1 ? 1 : 2));
        const state = await uiState(page);
        observe(`${label}之后`, { 开关: on, 隐藏: state.hidden, 选中: state.selection });
        expectThat(label, on, `${what}开关生效`, state);
        // 菜单、属性面板
        await selectObjects(page, [formUi.id]);
        await showTab(page, '属性');
        const item = await menuItemState(page);
        const section = await propsSection(page);
        expectThat(label, item.disabled === true, `${what}之后“拆开内容组”菜单项灰着`, item);
        expectThat(
          label,
          section === null || section.disabled === true,
          '属性面板没有“内容组”一节，或者按钮灰着',
          section,
        );
        // 双击内容组所在的地方：不拆
        const calls = await explodeCalls();
        const at = await pageToScreen(page, centre.x, centre.y, 0);
        await page.mouse.dblclick(at.x, at.y);
        await sleep(600);
        expectThat(
          label,
          (await explodeCalls()) === calls,
          `${what}的内容组：双击不拆（没有发 edit.explodeForm）`,
          (await explodeCalls()) - calls,
        );
        // 图层右键菜单
        await showTab(page, '图层');
        await layerRow(page, formUi.name)
          .first()
          .locator('.mg-layer-name')
          .click({ button: 'right' });
        const popup = page.locator('.mg-menu-popup.mg-layer-context-menu');
        const shown = await popup.waitFor({ timeout: 3_000 }).then(
          () => true,
          () => false,
        );
        const items = shown
          ? await popup.locator('button.mg-menu-item[role=menuitem]').evaluateAll((bs) =>
              bs.map((b) => ({
                label: b.querySelector('.mg-menu-label')?.textContent,
                disabled: b.disabled,
              })),
            )
          : [];
        observe(`${label}-图层右键菜单`, items);
        expectThat(
          label,
          items.find((i) => i.label === TEXT.menuLabel)?.disabled !== false,
          '图层右键菜单里“拆开内容组”灰着或没有',
          items,
        );
        if (shown) await page.keyboard.press('Escape');
        await toggle.click();
        expectThat(
          label,
          await turned(false, before.version + 2),
          `${what}开关还原`,
          await uiState(page),
        );
      }
      const after = await snap(page, doc, 0, { picture: false });
      expectThat(
        'H2',
        listsMatch(after.list, before.list, 0.001) && after.version === before.version + 2,
        '对象表没变，版本号多了锁定、解锁两步（隐藏不算）',
        { 版本: [before.version, after.version] },
      );
    });

    await step('H3 别的工具下双击', page, async () => {
      await showPage(page, 0, { count: 3 });
      const list = await listAll(page, doc.docId, doc.pageIds[0]);
      const centre = centreOf(list[1]);
      const before = await snap(page, doc, 0, { picture: false });
      for (const tool of ['抓手', '缩放', '文字']) {
        const label = `H3 ${tool}工具`;
        await pickTool(page, tool);
        const calls = await explodeCalls();
        const said = (await statuses()).length;
        const at = await pageToScreen(page, centre.x, centre.y, 0);
        await page.mouse.dblclick(at.x, at.y);
        await sleep(700);
        await page.keyboard.press('Escape');
        const log = (await statuses()).slice(said).map((e) => e.text);
        observe(`${label}-状态栏`, log);
        expectThat(
          label,
          (await explodeCalls()) === calls,
          '双击内容组不拆（没有发 edit.explodeForm）',
          (await explodeCalls()) - calls,
        );
        expectThat(label, !log.some((t) => t.includes('内容组')), '状态栏没说内容组的事', log);
        await pickTool(page, '选择');
        await showPage(page, 0, { count: 3 });
      }
      const after = await snap(page, doc, 0, { picture: false });
      observe('H3-版本', [before.version, after.version]);
      expectThat('H3', listsMatch(after.list, before.list, 0.001), '对象表不变', brief(after.list));
    });

    await step('H4 双击文字、组件、空白处', page, async () => {
      await showPage(page, 1, { count: 2 });
      const list = await listAll(page, doc.docId, doc.pageIds[1]);
      const text = list.find((o) => o.kind === 'text');
      const calls = await explodeCalls();
      // 双击文字：行内编辑
      const ct = centreOf(text);
      const at = await pageToScreen(page, ct.x, ct.y, 1);
      await page.mouse.dblclick(at.x, at.y);
      const inline = page.locator('.mg-canvas-text-edit');
      const opened = await inline.waitFor({ timeout: 3_000 }).then(
        () => true,
        () => false,
      );
      observe('H4-双击文字', {
        行内编辑框: opened,
        内容: opened ? await inline.inputValue() : null,
      });
      expectThat(
        'H4 文字',
        opened && (await inline.inputValue()) === 'Plain text',
        '双击文字：进入行内编辑，里面是原文 Plain text',
        opened,
      );
      await shot(page, 'dblclick-text');
      if (opened) await inline.press('Escape');
      // 双击空白处
      const said = (await statuses()).length;
      const blank = await pageToScreen(page, 250, 30, 1);
      await page.mouse.dblclick(blank.x, blank.y);
      await sleep(600);
      expectThat(
        'H4 空白',
        (await page.locator('.mg-canvas-text-edit').count()) === 0,
        '双击空白处：没有行内编辑框',
        await page.locator('.mg-canvas-text-edit').count(),
      );
      expectThat(
        'H4 空白',
        (await statuses()).length === said,
        '双击空白处：状态栏没有新消息',
        (await statuses()).slice(said),
      );
      expectThat(
        'H4',
        (await explodeCalls()) === calls,
        '双击文字、空白处都没有发 edit.explodeForm',
        (await explodeCalls()) - calls,
      );
      // 双击组件
      const v = await engineVersion(page, doc);
      await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
      const place = await pageToScreen(page, 150, 100, 1);
      await page.mouse.click(place.x, place.y);
      await settled(page, doc, v, '置入条码');
      const barcode = (await listAll(page, doc.docId, doc.pageIds[1])).find((o) => o.comp);
      const cb = centreOf(barcode);
      const onBarcode = await pageToScreen(page, cb.x, cb.y, 1);
      await selectObjects(page, []);
      const saidBarcode = (await statuses()).length;
      await page.mouse.dblclick(onBarcode.x, onBarcode.y);
      await sleep(600);
      const log = (await statuses()).slice(saidBarcode).map((e) => `${e.tone ?? '-'}:${e.text}`);
      observe('H4-双击组件', {
        状态栏: log,
        参数框: await page.locator('#mg-comp-content').count(),
      });
      expectThat(
        'H4 组件',
        (await explodeCalls()) === calls && !log.some((t) => t.includes('内容组')),
        '双击组件：不拆（没有发 edit.explodeForm）',
        log,
      );
      await shot(page, 'dblclick-component');
      await page.keyboard.press('Escape');
      // 对照：双击内容组，拆开
      const rest = await listAll(page, doc.docId, doc.pageIds[1]);
      const formNow = rest.find((o) => o.kind === 'form');
      const cf = centreOf(formNow);
      await explodeAndCheck(ctx, 1, 'dblclick', 'H4 对照', { count: 3, at: cf, formIndex: 0 });
    });
  } finally {
    await stop(run, 'H');
  }

  const rapid = await start([FILES.rapid]);
  try {
    const { page } = rapid;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const explodeCalls = async () => (await requestLog(page, 'edit.explodeForm')).length;
    /** 连点之后等一等，核对：只发了一个请求、没有警告、页面上是 5 个路径、历史里这一页只多一步。 */
    const check = async (label, k, calls0, said) => {
      await sleep(1_500);
      const requests = (await requestLog(page, 'edit.explodeForm')).slice(calls0);
      const log = (await statuses()).slice(said).map((e) => `${e.tone ?? '-'}:${e.text}`);
      observe(
        `${label}-请求`,
        requests.map((r) => ({ 错误码: r.code ?? 0, 用时ms: Math.round(r.ms) })),
      );
      observe(`${label}-状态栏`, log);
      const list = await listAll(page, doc.docId, doc.pageIds[k]);
      const hist = await engineHistory(page, doc);
      expectThat(
        label,
        requests.length === 1,
        '只发了一个 edit.explodeForm',
        requests.map((r) => ({ code: r.code, error: r.error })),
      );
      expectThat(label, !log.some((l) => l.startsWith('warning:')), '状态栏没有出现警告', log);
      expectThat(
        label,
        list.length === 5 && list.every((o) => o.kind === 'path'),
        '页面上是 5 个路径（灰、红蓝绿、黑）',
        brief(list),
      );
      expectThat(
        label,
        hist.count === k + 1 && hist.labels.every((l) => l === TEXT.historyLabel),
        `历史记录里一共 ${k + 1} 步“拆开内容组”，没有多出来的`,
        hist,
      );
    };
    const doubles = [0, 30, 80];
    for (const [k, gap] of doubles.entries()) {
      await step(`H5a 连着双击两次（间隔 ${gap} ms）`, page, async () => {
        const label = `H5a 间隔 ${gap} ms`;
        await showPage(page, k, { count: 3 });
        const calls0 = await explodeCalls();
        const said = (await statuses()).length;
        const at = await pageToScreen(page, 90, 165, k);
        await page.mouse.dblclick(at.x, at.y);
        if (gap > 0) await sleep(gap);
        await page.mouse.dblclick(at.x, at.y);
        await check(label, k, calls0, said);
      });
    }
    // 引擎答得很快（6–10 ms），界面更新对象表还要一会儿：间隔取得细一点，去碰“答完了、界面还没更新”的空档
    for (const [i, delay] of [0, 6, 12, 18, 25, 40, 60].entries()) {
      const k = doubles.length + i;
      await step(`H5b 属性面板按钮连点两次（间隔 ${delay} ms）`, page, async () => {
        const label = `H5b 间隔 ${delay} ms`;
        await showPage(page, k, { count: 3 });
        const at = await pageToScreen(page, 90, 165, k);
        await page.mouse.click(at.x, at.y);
        await showTab(page, '属性');
        const button = page.locator('.mg-property-section button.mg-props-action');
        await button.waitFor({ timeout: 5_000 });
        const calls0 = await explodeCalls();
        const said = (await statuses()).length;
        if (delay === 0) {
          await button.dblclick();
        } else {
          await button.click();
          await sleep(delay);
          await button.click({ timeout: 400 }).catch(() => 'gone');
        }
        await check(label, k, calls0, said);
      });
    }
    await step('H5c 答完的那一刻再点', page, async () => {
      const label = 'H5c 答完的那一刻再点';
      const k = doubles.length + 7;
      await showPage(page, k, { count: 3 });
      const at = await pageToScreen(page, 90, 165, k);
      await page.mouse.click(at.x, at.y);
      await showTab(page, '属性');
      const button = page.locator('.mg-property-section button.mg-props-action');
      await button.waitFor({ timeout: 5_000 });
      // 状态栏一出现“已拆开”（引擎答完、界面还没来得及更新对象表的那一刻），在同一个事件里马上再点一次按钮
      await page.evaluate(() => {
        window.__fxSecond = { 点了: false, 按钮还在: false };
        // 上一步拆开的提示可能还留在状态栏上：那一条不算，不然 store 一有别的变化就提前点了
        const stale = window.__magpdf.store.getState().statusMessage;
        const unsubscribe = window.__magpdf.store.subscribe((state) => {
          if (state.statusMessage === stale) return;
          if (!state.statusMessage?.text?.startsWith('已拆开内容组') || window.__fxSecond.点了)
            return;
          window.__fxSecond.点了 = true;
          const target = document.querySelector('.mg-property-section button.mg-props-action');
          window.__fxSecond.按钮还在 = Boolean(target && !target.disabled);
          target?.click();
          unsubscribe();
        });
      });
      const calls0 = await explodeCalls();
      const said = (await statuses()).length;
      await button.click();
      await check(label, k, calls0, said);
      observe(`${label}-状态栏一出现“已拆开”时`, await page.evaluate(() => window.__fxSecond));
    });
    await step('H5d 对象菜单点完马上再点一次', page, async () => {
      const label = 'H5d 菜单连点';
      const k = doubles.length + 8;
      await showPage(page, k, { count: 3 });
      const at = await pageToScreen(page, 90, 165, k);
      await page.mouse.click(at.x, at.y);
      const calls0 = await explodeCalls();
      const said = (await statuses()).length;
      const menu = page.locator('.mg-menubar .mg-menu', { hasText: '对象' });
      const item = page.locator('.mg-menubar .mg-menu-popup button.mg-menu-item[role=menuitem]', {
        has: page.locator('.mg-menu-label', { hasText: TEXT.menuLabel }),
      });
      await menu.click();
      await item.click();
      // 什么也不等，马上再来一遍（菜单已经选中了别的东西、这一项灰了的话点不动，不算错）
      await menu.click({ timeout: 1_000 }).catch(() => 'gone');
      await item.click({ timeout: 400 }).catch(() => 'gone');
      await page.keyboard.press('Escape');
      await check(label, k, calls0, said);
    });
  } finally {
    await stop(rapid, 'H5');
  }
}

/** 大的内容组：两千个对象的拆开用了多久、界面卡不卡、撤销重做；超过 5000 个的被拒绝。 */
async function sessionI() {
  const run = await start([FILES.big]);
  try {
    const { page } = run;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };
    // 页面是 600×800 pt，内容组在上部：缩小一点、让它在画布里
    const show = { zoom: 1, point: { x: 300, y: 200 } };

    await step('I1 两千个对象的内容组', page, async () => {
      const label = 'I1 两千个对象';
      await showPage(page, 0, { count: 1, ...show });
      const before = await snap(page, doc, 0);
      const form = before.list[0];
      const centre = centreOf(form, 800);
      const at = await pageToScreen(page, centre.x, centre.y, 0);
      await page.mouse.click(at.x, at.y);
      await waitFor(
        '内容组被选中',
        async () => (await uiState(page)).selection.join() === `p0-${form.id}`,
        3_000,
      );
      // 记每一帧的间隔，看界面卡不卡
      await page.evaluate(() => {
        window.__gaps = [];
        window.__tick = true;
        let last = performance.now();
        const frame = (now) => {
          window.__gaps.push({ at: Math.round(now), gap: Math.round(now - last) });
          last = now;
          if (window.__tick) requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      const said = (await statuses()).length;
      const calls = (await requestLog(page, 'edit.explodeForm')).length;
      const changedBefore = (await eventLog(page, 'doc.changed')).length;
      const started = await page.evaluate(() => performance.now());
      await clickMenuItem(page);
      // “正在拆开内容组…”在状态栏上的时候截一张
      const busy = await waitFor(
        '状态栏说正在拆开',
        async () => ((await statusDom(page))?.text === TEXT.exploding ? true : null),
        10_000,
        5,
      ).catch(() => null);
      if (busy) await shot(page, 'big-exploding');
      const result = await waitResult(statuses, said, 120_000);
      const listed = await waitExploded(page, 0, 2000, 2000, 60_000);
      const listedAt = await page.evaluate(() => performance.now());
      const gaps = await page.evaluate(() => {
        window.__tick = false;
        return window.__gaps;
      });
      const requests = (await requestLog(page, 'edit.explodeForm')).slice(calls);
      const frames = gaps.map((g) => g.gap);
      observe(`${label}-用时`, {
        按下菜单到状态栏说结果ms: Math.round(result.at - started),
        引擎请求ms: Math.round(requests[0]?.ms ?? -1),
        到界面列出2000个并选中ms: Math.round(listedAt - started),
        看到了正在拆开: Boolean(busy),
      });
      observe(`${label}-帧间隔`, {
        帧数: frames.length,
        最长ms: Math.max(...frames),
        超过100ms的帧: frames.filter((g) => g > 100).length,
        超过500ms的帧: frames.filter((g) => g > 500).length,
      });
      expectThat(
        label,
        result.text === TEXT.exploded(2000) && result.tone === null,
        `状态栏：${TEXT.exploded(2000)}`,
        result,
      );
      expectThat(label, requests.length === 1, '只发了一个 edit.explodeForm', requests);
      expectThat(
        label,
        Math.max(...frames) < 2_000,
        '拆的过程中界面没有卡死（每一帧的间隔都小于 2 秒）',
        Math.max(...frames),
      );
      const after = await snap(page, doc, 0, { picture: false });
      const ids = checkChildren(label, before, after, form.id, 2000);
      expectThat(
        label,
        same(
          listed.state.selection,
          ids.map((id) => `p0-${id}`),
        ),
        '选中的是拆出来的 2000 个对象（从下到上）',
        listed.state.selection.length,
      );
      const changed = (await eventLog(page, 'doc.changed')).slice(changedBefore);
      expectThat(
        label,
        changed.length === 1 &&
          changed[0].params.changes[0].added.length === 2000 &&
          same(changed[0].params.changes[0].removed, [form.id]),
        '引擎只推了一个 doc.changed：removed 是内容组、added 是 2000 个',
        changed.map((e) => ({
          added: e.params.changes?.[0]?.added?.length,
          removed: e.params.changes?.[0]?.removed,
        })),
      );
      await showTab(page, '图层');
      const layers = await page.evaluate(() => {
        const list = document.querySelector('ul.mg-layers');
        const rows = [...document.querySelectorAll('.mg-layers li.mg-layer-row')];
        return {
          行数: rows.length,
          选中的行: rows.filter((r) => r.classList.contains('mg-on')).length,
          滚动区高度: list ? [list.clientHeight, list.scrollHeight] : null,
          页标题: document.querySelector('.mg-layer-page')?.textContent ?? null,
        };
      });
      observe(`${label}-图层面板`, layers);
      await shot(page, 'big-after');
      await showTab(page, '属性');
      const props = await page.locator('.mg-properties-panel').first().textContent();
      expectThat(
        label,
        props.includes('已选 2000 个对象'),
        '属性面板写“已选 2000 个对象”',
        props.slice(0, 80),
      );
      const picture = await snap(page, doc, 0);
      const canvasDiff = await diffPictures(page, before.png, picture.png, `${label}-画布`);
      observe(`${label}-画布比较`, statsLine(canvasDiff));
      expectThat(label, samePicture(canvasDiff), '拆之前、拆之后的画布一样', statsLine(canvasDiff));
      // 图层面板：滚到底、滚回顶，点最后一行（最下面的那个对象）选中它
      await showTab(page, '图层');
      const scroll = await page.evaluate(async () => {
        const frames = () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        let scroller = null;
        for (
          let el = document.querySelector('ul.mg-layers')?.parentElement;
          el && !scroller;
          el = el.parentElement
        ) {
          const overflow = getComputedStyle(el).overflowY;
          if ((overflow === 'auto' || overflow === 'scroll') && el.scrollHeight > el.clientHeight) {
            scroller = el;
          }
        }
        if (!scroller) return null;
        const rows = () => [...document.querySelectorAll('.mg-layers li.mg-layer-row')];
        const nameOf = (row) => row?.querySelector('.mg-layer-name')?.textContent ?? null;
        const inside = (row) => {
          if (!row) return false;
          const box = scroller.getBoundingClientRect();
          const rect = row.getBoundingClientRect();
          return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
        };
        const result = { 滚动区: [scroller.clientHeight, scroller.scrollHeight] };
        scroller.scrollTop = scroller.scrollHeight;
        await frames();
        result.到底之后 = { 最后一行: nameOf(rows().at(-1)), 看得见: inside(rows().at(-1)) };
        scroller.scrollTop = 0;
        await frames();
        result.回到顶部之后 = { 第一行: nameOf(rows()[0]), 看得见: inside(rows()[0]) };
        return result;
      });
      observe(`${label}-图层面板滚动`, scroll);
      expectThat(
        label,
        scroll !== null && scroll.到底之后.看得见 && scroll.回到顶部之后.看得见,
        '图层面板能滚到最后一行、滚回第一行，两头的行都完整看得见',
        scroll,
      );
      const clickStart = await page.evaluate(() => performance.now());
      await page.locator('.mg-layers li.mg-layer-row').last().locator('.mg-layer-name').click();
      await waitFor(
        '点最后一行之后只选中那一个对象',
        async () => (await uiState(page)).selection.join() === `p0-${ids[0]}`,
        10_000,
        10,
      );
      observe(
        `${label}-点最后一行用时ms`,
        Math.round((await page.evaluate(() => performance.now())) - clickStart),
      );
      // 撤销、重做
      await focusCanvas(page);
      const v1 = await engineVersion(page, doc);
      const undoStart = await page.evaluate(() => performance.now());
      await page.keyboard.press('Control+z');
      await settled(page, doc, v1, '撤销');
      const undoMs = Math.round((await page.evaluate(() => performance.now())) - undoStart);
      await waitFor(
        '界面上又是一个内容组',
        async () => (await uiObjects(page, 0)).length === 1,
        30_000,
        25,
      );
      const undone = await snap(page, doc, 0);
      expectThat(
        label,
        listsMatch(undone.list, before.list, 0.001),
        '撤销之后对象表和拆之前一样（内容组回来，编号不变）',
        brief(undone.list).slice(0, 3),
      );
      const redoStart = await page.evaluate(() => performance.now());
      const v2 = await engineVersion(page, doc);
      await page.keyboard.press('Control+Shift+z');
      await settled(page, doc, v2, '重做');
      await waitFor(
        '界面上又是 2000 个对象',
        async () => (await uiObjects(page, 0)).length === 2000,
        60_000,
        25,
      );
      const redoMs = Math.round((await page.evaluate(() => performance.now())) - redoStart);
      const redone = await listAll(page, doc.docId, doc.pageIds[0]);
      observe(`${label}-撤销重做用时ms`, { 撤销: undoMs, 重做: redoMs });
      expectThat(
        label,
        same(
          redone.map((o) => o.id),
          ids,
        ),
        '重做之后还是第一次拆出来的那 2000 个编号',
        redone.length,
      );
    });

    await step('I2 超过上限的内容组', page, async () => {
      const list = await listAll(page, doc.docId, doc.pageIds[1]);
      await explodeRefused(ctx, 1, 'menu', 'I2 5001 个对象', {
        message: TEXT.tooMany(5001),
        at: centreOf(list[0], 800),
        show,
      });
    });

    // 两千个对象的内容组：引擎答完（约 90 ms）到界面把对象表换成新的（约 500 ms）之间有一段空档，界面还显示着原来的内容组。
    // 人在这段时间里再点一下“拆开内容组”按钮（双击按钮的第二下、连点）会怎样
    for (const gap of [40, 100, 150, 300]) {
      await step(`I3 大内容组上连点按钮（间隔 ${gap} ms）`, page, async () => {
        const label = `I3 间隔 ${gap} ms`;
        await showPage(page, 0, { count: null, ...show });
        // 回到没拆的样子（上一步、I1 结束在拆开之后）
        const back = await listAll(page, doc.docId, doc.pageIds[0]);
        if (back.length !== 1) {
          await focusCanvas(page);
          const v = await engineVersion(page, doc);
          await page.keyboard.press('Control+z');
          await settled(page, doc, v, '撤销拆开');
          await waitFor(
            '界面上又是一个内容组',
            async () => (await uiObjects(page, 0)).length === 1,
            30_000,
            25,
          );
        }
        const form = (await listAll(page, doc.docId, doc.pageIds[0])).find(
          (o) => o.kind === 'form',
        );
        const centre = centreOf(form, 800);
        const at = await pageToScreen(page, centre.x, centre.y, 0);
        await page.mouse.click(at.x, at.y);
        await waitFor(
          '内容组被选中',
          async () => (await uiState(page)).selection.join() === `p0-${form.id}`,
          3_000,
        );
        await showTab(page, '属性');
        const button = page.locator('.mg-property-section button.mg-props-action');
        await button.waitFor({ timeout: 5_000 });
        const calls0 = (await requestLog(page, 'edit.explodeForm')).length;
        const said = (await statuses()).length;
        // 点按钮、隔 gap 毫秒再点一次，都在页面里做（不带 Playwright 来回的延迟），同时每 4 ms 看一眼按钮和状态栏，
        // 记下它们每次变化的时刻（从第一下点击算起）
        const timeline = await page.evaluate(
          (gap) =>
            new Promise((resolve) => {
              const find = () =>
                document.querySelector('.mg-property-section button.mg-props-action');
              const state = () => {
                const b = find();
                return `${b ? (b.disabled ? '灰着' : '可点') : '没有'}｜${window.__magpdf.store.getState().statusMessage?.text ?? ''}`;
              };
              const events = [];
              const t0 = performance.now();
              let last = '';
              const timer = setInterval(() => {
                const now = state();
                if (now !== last) {
                  last = now;
                  events.push({ t: Math.round(performance.now() - t0), 现在: now });
                }
              }, 4);
              find().click();
              setTimeout(() => {
                const b = find();
                const second = !b
                  ? '第二下时按钮已经没了'
                  : b.disabled
                    ? '第二下时按钮灰着'
                    : '第二下点到了按钮';
                if (b && !b.disabled) b.click();
                events.push({ t: Math.round(performance.now() - t0), 现在: second });
              }, gap);
              setTimeout(() => {
                clearInterval(timer);
                resolve(events);
              }, 1_800);
            }),
          gap,
        );
        await waitExploded(page, 0, 2000, 2000, 60_000);
        await sleep(500);
        const requests = (await requestLog(page, 'edit.explodeForm')).slice(calls0);
        const log = (await statuses()).slice(said).map((e) => `${e.tone ?? '-'}:${e.text}`);
        const second = timeline.find((e) => e.现在.startsWith('第二下'))?.现在 ?? '没有记到';
        observe(`${label}-时间线`, timeline);
        observe(`${label}-第二下`, second);
        observe(
          `${label}-请求`,
          requests.map((r) => ({ 错误码: r.code ?? 0, 用时ms: Math.round(r.ms) })),
        );
        observe(`${label}-状态栏`, log);
        if (log.some((l) => l.startsWith('warning:'))) await shot(page, `big-second-click-${gap}`);
        expectThat(
          label,
          requests.length === 1,
          '只发了一个 edit.explodeForm',
          requests.map((r) => ({ code: r.code, error: r.error })),
        );
        expectThat(label, !log.some((l) => l.startsWith('warning:')), '状态栏没有出现警告', log);
        const hist = await engineHistory(page, doc);
        expectThat(
          label,
          hist.count === 1 && hist.labels[0] === TEXT.historyLabel,
          '历史记录里只有一步“拆开内容组”',
          hist,
        );
      });
    }
  } finally {
    await stop(run, 'I', { expectedProblems: true });
  }
}

/** 打印机的名字：预览要选一台，用 Windows 自带的“存成文件”的那台（不真打印）。 */
const PRINTER = 'Microsoft Print to PDF';

/** 一份文档里“字体”面板现在列的东西：摘要、各行的名字和状态。 */
function readFonts(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.mg-fonts-panel');
    if (!root) return null;
    return {
      摘要: root.querySelector('.mg-fonts-summary-text')?.textContent ?? null,
      完成: Boolean(root.querySelector('div.mg-fonts-summary.is-done')),
      失败: root.querySelector('.mg-fonts-failed-text')?.textContent ?? null,
      行: [
        ...root.querySelectorAll('ul.mg-fonts-list > li.mg-fonts-item > button.mg-fonts-row'),
      ].map((row) => ({
        名字: row.querySelector('.mg-fonts-name')?.textContent ?? '',
        状态: row.dataset.state ?? '',
      })),
    };
  });
}

/** 和别的功能一起：打印预览、字体面板、拆开之后放组件再撤销重做。 */
async function sessionJ() {
  const file = join(work, '其他功能.pdf');
  copyFileSync(FILES.edit, file);
  const run = await start([file]);
  try {
    const { page } = run;
    const statuses = await watchStatusTones(page);
    await logRequests(page);
    const doc = await engineDoc(page);
    const ctx = { page, doc, statuses };

    const openPrint = async () => {
      await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
      await page
        .locator('.mg-menubar .mg-menu-item', {
          has: page.locator('.mg-menu-label', { hasText: '打印…' }),
        })
        .click();
      const dialog = page.locator('.mg-print-dialog');
      await dialog.waitFor({ timeout: 10_000 });
      const select = dialog.locator('select').first();
      await waitFor(
        '打印机列表有了',
        async () => (await select.locator('option').count()) > 0,
        10_000,
      );
      const names = await select.locator('option').allTextContents();
      if (!names.some((name) => name.includes(PRINTER))) return { dialog, names, png: null };
      await select.selectOption(PRINTER);
      await waitFor(
        '打印机的设置读出来了',
        async () =>
          (await dialog.locator('.mg-print-note').allTextContents()).join('').includes('存成文件'),
        10_000,
      );
      const preview = dialog.locator('.mg-print-sheet img');
      const png = await waitFor(
        '预览出来了',
        async () => {
          if ((await dialog.locator('.mg-print-stale').count()) > 0) return null;
          const src = (await preview.count()) > 0 ? await preview.getAttribute('src') : null;
          return src?.startsWith('data:image/png;base64,')
            ? src.slice('data:image/png;base64,'.length)
            : null;
        },
        20_000,
        100,
      );
      return { dialog, names, png };
    };
    const closePrint = async (dialog) => {
      await dialog.locator('button', { hasText: /^取消$/ }).click();
      await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    };

    await step('J1 打印预览', page, async () => {
      const first = await openPrint();
      if (!first.png) {
        observe('J1', `没有 ${PRINTER}，跳过（有的是：${first.names.join('、')}）`);
        await closePrint(first.dialog);
        return;
      }
      await shot(page, 'print-before-explode');
      await closePrint(first.dialog);
      await explodeAndCheck(ctx, 0, 'menu', 'J1 拆开', { count: 3, boxes: LAYERED_CHILDREN });
      const second = await openPrint();
      await shot(page, 'print-after-explode');
      const stats = await diffPictures(page, first.png, second.png, 'J1-打印预览');
      observe('J1-打印预览比较', statsLine(stats));
      expectThat('J1', samePicture(stats), '拆开前后，打印预览的图一样', statsLine(stats));
      await closePrint(second.dialog);
    });

    await step('J2 字体面板', page, async () => {
      await showPage(page, 1);
      const openFonts = async () => {
        await page
          .locator('.mg-menubar .mg-menu')
          .filter({ hasText: /^窗口$/ })
          .click();
        await page
          .locator('.mg-menu-popup .mg-menu-item')
          .filter({ has: page.locator('.mg-menu-label', { hasText: /^字体$/ }) })
          .click();
        await waitFor(
          '字体面板扫完',
          async () => (await readFonts(page))?.完成 || (await readFonts(page))?.失败,
          20_000,
          100,
        );
      };
      await openFonts();
      const before = await readFonts(page);
      observe('J2-拆之前', before);
      // 想改字、双击了内容组里的文字（第一行 Hello Form，大约在页面 (80, 92)）：结果是拆开了
      await explodeAndCheck(ctx, 1, 'dblclick', 'J2 双击内容组里的文字', {
        count: 2,
        at: { x: 80, y: 92 },
        onExploded: () => shot(page, 'dblclick-text-in-form'),
      });
      // 文档变了，字体面板重新读（拆开时图层、历史记录的标签盖在它上面，从窗口菜单再打开一次）
      await openFonts();
      await sleep(800);
      await waitFor(
        '字体面板重新扫完',
        async () => (await readFonts(page))?.完成 || (await readFonts(page))?.失败,
        20_000,
        100,
      );
      const after = await readFonts(page);
      observe('J2-拆之后', after);
      await shot(page, 'fonts-after-explode');
      expectThat('J2', before.失败 === null && after.失败 === null, '字体面板没有读取失败', {
        before: before.失败,
        after: after.失败,
      });
      expectThat('J2', same(after.行, before.行), '拆开前后，字体面板列的字体和状态一样', {
        before: before.行,
        after: after.行,
      });
    });

    await step('J3 拆开之后放组件，撤销重做的顺序', page, async () => {
      await showPage(page, 0, { count: 5 });
      const label = 'J3';
      const base = await listAll(page, doc.docId, doc.pageIds[0]);
      const v0 = await engineVersion(page, doc);
      const at = await pageToScreen(page, 200, 60, 0);
      await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
      await page.mouse.click(at.x, at.y);
      await settled(page, doc, v0, '置入条码');
      const placed = await listAll(page, doc.docId, doc.pageIds[0]);
      expectThat(
        label,
        placed.length === base.length + 1 && Boolean(placed.at(-1).comp),
        '页面最上面多了一个组件',
        brief(placed),
      );
      const history = await engineHistory(page, doc);
      expectThat(
        label,
        history.labels.at(-1) !== TEXT.historyLabel && history.labels.includes(TEXT.historyLabel),
        '历史记录里有“拆开内容组”，最后一步是放组件',
        history.labels,
      );
      const undo = async (what) => {
        await focusCanvas(page);
        const v = await engineVersion(page, doc);
        await page.keyboard.press('Control+z');
        await settled(page, doc, v, what);
        return listAll(page, doc.docId, doc.pageIds[0]);
      };
      const redo = async (what) => {
        await focusCanvas(page);
        const v = await engineVersion(page, doc);
        await page.keyboard.press('Control+Shift+z');
        await settled(page, doc, v, what);
        return listAll(page, doc.docId, doc.pageIds[0]);
      };
      // 历史记录是整份文档的一条线：J1 拆了第 1 页的内容组，J2 拆了第 2 页的，现在放了组件。一步一步撤销、重做
      const u1 = await undo('撤销放组件');
      expectThat(
        label,
        listsMatch(u1, base, 0.001),
        '撤销一次：组件没了，第 1 页拆出来的对象还在',
        brief(u1),
      );
      const u2 = await undo('撤销拆第 2 页');
      const page1 = await listAll(page, doc.docId, doc.pageIds[1]);
      expectThat(
        label,
        listsMatch(u2, base, 0.001) && page1.length === 1 && page1[0].kind === 'form',
        '再撤销一次：第 2 页的内容组回来，第 1 页不动',
        { 第1页: brief(u2), 第2页: brief(page1) },
      );
      const u3 = await undo('撤销拆第 1 页');
      expectThat(
        label,
        u3.length === 3 && u3.some((o) => o.kind === 'form'),
        '再撤销一次：第 1 页的内容组回来',
        brief(u3),
      );
      const r1 = await redo('重做拆第 1 页');
      expectThat(
        label,
        listsMatch(r1, base, 0.001),
        '重做一次：第 1 页又是拆开之后的样子（编号一样）',
        brief(r1),
      );
      await redo('重做拆第 2 页');
      const r3 = await redo('重做放组件');
      expectThat(
        label,
        r3.length === placed.length && Boolean(r3.at(-1).comp),
        '再重做两次：组件回来',
        brief(r3),
      );
    });
  } finally {
    await stop(run, 'J');
  }
}

/** 文件里有没有内容组（扫文件的原始字节，压缩进对象流里的看不到，只是个粗筛）。 */
const hasFormMarker = (file) => /\/Subtype\s*\/Form\b/.test(readFileSync(file).toString('latin1'));

/** 一次调查的统计表。 */
const newTally = (files) => ({
  文件: files,
  没打开: 0,
  打开了: 0,
  内容组: 0,
  拆开了: 0,
  缩略图一样: 0,
  缩略图不一样: 0,
  撤销后对象表一样: 0,
  撤销后对象表不一样: 0,
  拒绝的原因: {},
});

/**
 * 一份已经在引擎里打开的文档：前 8 页里的内容组（每份最多 6 个）逐个拆一下，比拆前拆后的缩略图，再撤销、比对象表，
 * 结果记进 `tally`，不对劲的记进 `odd`。不碰界面，只借程序里的引擎。
 */
async function surveyDoc(page, info, tally, odd) {
  let perDocument = 0;
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
  for (const entry of snapshot.pages.slice(0, 8)) {
    const list = await listAll(page, info.docId, entry.pageId).catch(() => []);
    for (const form of list.filter((o) => o.kind === 'form')) {
      if (perDocument >= 6) break;
      perDocument++;
      tally.内容组++;
      const thumb = async () =>
        (
          await engineTry(page, 'render.thumbnail', {
            docId: info.docId,
            pageId: entry.pageId,
            width: 800,
            height: 800,
          })
        ).ok?.png ?? null;
      const version = (await engineRequest(page, 'doc.snapshot', { docId: info.docId })).version;
      const was = await thumb();
      const asked = await engineTry(page, 'edit.explodeForm', {
        docId: info.docId,
        baseVersion: version,
        id: form.id,
      });
      if (asked.err) {
        const key = `${asked.err.code}：${asked.err.message}`;
        tally.拒绝的原因[key] = (tally.拒绝的原因[key] ?? 0) + 1;
        continue;
      }
      tally.拆开了++;
      const now = await thumb();
      if (was && now) {
        const stats = await diffPictures(page, was, now);
        if (samePicture(stats)) {
          tally.缩略图一样++;
        } else {
          tally.缩略图不一样++;
          odd.push({
            文件: info.title,
            页: entry.pageId,
            内容组: form.id,
            缩略图差别: statsLine(stats),
          });
        }
      }
      await engineRequest(page, 'history.undo', { docId: info.docId });
      const back = await listAll(page, info.docId, entry.pageId).catch(() => []);
      if (listsMatch(back, list, 0.001)) tally.撤销后对象表一样++;
      else {
        tally.撤销后对象表不一样++;
        odd.push({
          文件: info.title,
          页: entry.pageId,
          内容组: form.id,
          问题: '撤销之后对象表和拆之前不一样',
        });
      }
    }
  }
}

/** 一批文件：命令行一起打开（每次起程序最多 `perLaunch` 份），打开了的都调查一遍。 */
async function surveyFiles(name, files, perLaunch = 8) {
  const tally = newTally(files.length);
  const odd = [];
  for (let from = 0; from < files.length; from += perLaunch) {
    const batch = files.slice(from, from + perLaunch);
    let run;
    try {
      // 有的文件打不开（损坏、要密码）：不等画面，只等“打开了几份”稳定下来
      run = await start(batch, { settle: false });
    } catch (error) {
      odd.push({
        文件: batch.map((f) => f.split(/[\\/]/).at(-1)),
        问题: `起不来：${describeError(error).slice(0, 120)}`,
      });
      continue;
    }
    try {
      const { page } = run;
      let opened = [];
      let last = -1;
      let stable = 0;
      for (const deadline = Date.now() + 40_000; Date.now() < deadline && stable < 3;) {
        opened = (await invokeTry(page, 'open_documents')).ok ?? [];
        if (opened.length === last) stable++;
        else {
          stable = 0;
          last = opened.length;
        }
        await sleep(1_000);
      }
      for (const info of opened) {
        tally.打开了++;
        // 一份文档查到一半出了错（引擎被怪文件弄崩了之类）：记下来，接着查下一份
        await surveyDoc(page, info, tally, odd).catch((error) => {
          odd.push({ 文件: info.title, 问题: `调查时出错：${describeError(error).slice(0, 160)}` });
        });
      }
    } finally {
      await stop(run, name, { expectedProblems: true });
    }
  }
  tally.没打开 = tally.文件 - tally.打开了;
  return { tally, odd };
}

/** 内置标签模板（新建 → 内置模板）：用主进程的新建命令做出来，对象里有没有内容组、能不能拆。 */
async function surveyTemplates(name) {
  const ids = ['carton-mark', 'warehouse-receipt', 'air-cargo', 'sorting'];
  const tally = newTally(ids.length);
  const odd = [];
  const kinds = {};
  const run = await start([], { settle: false });
  try {
    const { page } = run;
    for (const id of ids) {
      const created = await invokeTry(page, 'create_document', { templateId: `builtin:${id}` });
      if (created.err) {
        odd.push({ 模板: id, 问题: `没做出来：${JSON.stringify(created.err).slice(0, 160)}` });
        continue;
      }
      tally.打开了++;
      const snapshot = await engineRequest(page, 'doc.snapshot', { docId: created.ok.docId });
      for (const entry of snapshot.pages) {
        for (const object of await listAll(page, created.ok.docId, entry.pageId)) {
          kinds[object.kind] = (kinds[object.kind] ?? 0) + 1;
        }
      }
      await surveyDoc(page, created.ok, tally, odd);
    }
  } finally {
    await stop(run, name, { expectedProblems: true });
  }
  tally.没打开 = tally.文件 - tally.打开了;
  return { tally, odd, 各种对象的个数: kinds };
}

/** 真实来源的 PDF：语料库、PDFium 的测试资源、Edge 打印出来的页面。 */
async function sessionK() {
  const results = {};
  // 0. 对照：本脚本自己拼的两份能拆的文档，用同一套办法（不显示页面、直接问引擎）调查，下面“一个也拆不开”才不是办法的毛病
  {
    const started = Date.now();
    try {
      const control = await surveyFiles('K0', [FILES.edit, FILES.layered]);
      results['对照（本脚本拼的两份，页面上是普通的内容组）'] = control;
      expectThat(
        'K0 对照',
        control.tally.内容组 > 0 &&
          control.tally.拆开了 === control.tally.内容组 &&
          control.odd.length === 0,
        '对照的文档里每个内容组都拆得开，缩略图一样，撤销回得来',
        control,
      );
    } catch (error) {
      failures.push({ step: 'K0 对照', error: describeError(error) });
    }
    summary.steps['K0 对照'] = Number(((Date.now() - started) / 1000).toFixed(1));
  }
  // 1. 仓库里的语料（自己生成的，但是用了别的写法）
  const corpusDir = join(repo, 'tests/corpus/synthetic');
  const corpus = readdirSync(corpusDir)
    .filter((f) => f.endsWith('.pdf'))
    .map((f) => join(corpusDir, f))
    .filter(hasFormMarker);
  // 拆开不会改原文件（不存盘）；放到工作目录里开，保险
  const corpusCopies = corpus.map((f) => {
    const to = join(work, `语料-${f.split(/[\\/]/).at(-1)}`);
    copyFileSync(f, to);
    return to;
  });
  await (async () => {
    const started = Date.now();
    try {
      results['语料（tests/corpus/synthetic，带内容组的）'] = await surveyFiles('K1', corpusCopies);
    } catch (error) {
      failures.push({ step: 'K1 语料', error: describeError(error) });
    }
    summary.steps['K1 语料'] = Number(((Date.now() - started) / 1000).toFixed(1));
  })();

  // 2. PDFium 的测试资源
  if (existsSync(pdfiumResources)) {
    const started = Date.now();
    const candidates = readdirSync(pdfiumResources)
      .filter((f) => f.endsWith('.pdf'))
      .map((f) => join(pdfiumResources, f))
      .filter((f) => {
        try {
          return readFileSync(f).length < 600_000 && hasFormMarker(f);
        } catch {
          return false;
        }
      })
      .slice(0, 40);
    const copies = candidates.map((f) => {
      const to = join(work, `pdfium-${f.split(/[\\/]/).at(-1)}`);
      copyFileSync(f, to);
      return to;
    });
    try {
      results[
        `PDFium 测试资源（${pdfiumResources}，字节里有 /Subtype /Form 的前 ${copies.length} 份）`
      ] = await surveyFiles('K2', copies, 10);
    } catch (error) {
      failures.push({ step: 'K2 PDFium', error: describeError(error) });
    }
    summary.steps['K2 PDFium'] = Number(((Date.now() - started) / 1000).toFixed(1));
  } else {
    results['PDFium 测试资源'] = `没有这个目录：${pdfiumResources}`;
  }

  // 3. 浏览器打印成 PDF 的页面（有渐变、透明度、阴影、矢量图）：有 Chrome 用 Chrome，没有用 Edge（同一个内核）
  const browsers = [
    ['Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
    ['Chrome', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
    ['Edge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
    ['Edge', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
  ].find(([, path]) => existsSync(path));
  const edge = browsers?.[1];
  if (edge) {
    const started = Date.now();
    const html = join(work, 'edge-page.html');
    const pdf = join(work, 'Edge 打印.pdf');
    writeFileSync(
      html,
      `<!doctype html><meta charset="utf-8"><body style="font-family:Arial;margin:30px">
<h1 style="opacity:.6">Invoice 2026-12-15</h1>
<div style="width:300px;height:120px;background:linear-gradient(90deg,#f00,#00f);border-radius:12px;box-shadow:4px 4px 8px rgba(0,0,0,.4)"></div>
<div style="position:relative;width:300px;height:100px;margin-top:20px"><div style="position:absolute;left:0;top:0;width:200px;height:80px;background:#0a0;opacity:.5"></div><div style="position:absolute;left:100px;top:20px;width:200px;height:80px;background:#f80;opacity:.5"></div></div>
<svg width="300" height="100"><g opacity=".7"><circle cx="50" cy="50" r="40" fill="red"/><rect x="60" y="20" width="120" height="60" fill="blue"/></g></svg>
<table border="1" cellpadding="6" style="border-collapse:collapse"><tr><td>Item</td><td>Qty</td></tr><tr><td>Box</td><td>12</td></tr></table>`,
    );
    // 浏览器的用户目录放在系统临时目录里：它的后台进程退出得慢，放在 work 里下次开跑删不掉
    const profile = mkdtempSync(join(tmpdir(), 'magpdf-fe-browser-'));
    try {
      execFileSync(
        edge,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-pdf-header-footer',
          `--user-data-dir=${profile}`,
          `--print-to-pdf=${pdf}`,
          pathToFileURL(html).href,
        ],
        { timeout: 60_000, stdio: 'ignore' },
      );
    } catch (error) {
      results[`${browsers[0]} 打印的页面`] = `打印失败：${describeError(error).slice(0, 120)}`;
    }
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      // 删不掉不算失败，留给系统清理临时目录
    }
    if (existsSync(pdf)) {
      try {
        results[`${browsers[0]} 打印成 PDF 的页面（渐变、透明度、阴影、矢量图）`] =
          await surveyFiles('K3', [pdf]);
      } catch (error) {
        failures.push({ step: 'K3 浏览器打印', error: describeError(error) });
      }
    }
    summary.steps['K3 浏览器打印'] = Number(((Date.now() - started) / 1000).toFixed(1));
  } else {
    results['浏览器打印的页面'] = '这台机器上没有 Chrome，也没有 Edge';
  }

  // 4. 本程序自己的内置标签模板（新建 → 内置模板）
  {
    const started = Date.now();
    try {
      results['内置标签模板（箱唛、进仓标签、空运货物标签、分拣标签）'] =
        await surveyTemplates('K4');
    } catch (error) {
      failures.push({ step: 'K4 内置模板', error: describeError(error) });
    }
    summary.steps['K4 内置模板'] = Number(((Date.now() - started) / 1000).toFixed(1));
  }
  observe('K-真实来源的 PDF', results);
  console.log(`K 汇总：${JSON.stringify(results)}`);
}

/**
 * 内置模板里的组件：引擎把有的组件当作内容组（`kind: form`，带 `comp`），界面应当把它们当组件看，四个入口都不能拆。
 * 先用主进程的新建命令把模板做成文件，再当普通文件打开，选中其中引擎当作内容组的组件，看双击、对象菜单、属性面板、
 * 图层右键菜单，最后让引擎直接拆一下（应当答 4004，说这是组件）。
 */
async function sessionL() {
  const ids = ['carton-mark', 'warehouse-receipt'];
  const made = [];
  const maker = await start([], { settle: false });
  try {
    for (const id of ids) {
      const created = await invokeTry(maker.page, 'create_document', {
        templateId: `builtin:${id}`,
      });
      if (created.err) {
        observe(`L-${id}`, `没做出来：${JSON.stringify(created.err).slice(0, 160)}`);
        continue;
      }
      const file = join(work, `模板-${id}.pdf`);
      copyFileSync(created.ok.path, file);
      made.push({ id, file });
    }
  } finally {
    await stop(maker, 'L0', { expectedProblems: true });
  }
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const { id, file } of made) {
    const run = await start([file]);
    try {
      const { page } = run;
      const statuses = await watchStatusTones(page);
      await logRequests(page);
      const doc = await engineDoc(page);
      await step(`L ${id}：引擎当作内容组的组件`, page, async () => {
        const label = `L ${id}`;
        const size = await pageSize(page, 0);
        const list = await listAll(page, doc.docId, doc.pageIds[0]);
        const kinds = {};
        for (const o of list.filter((o) => o.comp)) {
          const key = `${o.comp.type}（引擎里是 ${o.kind}）`;
          kinds[key] = (kinds[key] ?? 0) + 1;
        }
        observe(`${label}-组件的种类`, kinds);
        const target = list.find((o) => o.comp && o.kind === 'form');
        if (!target) {
          observe(label, '第 1 页上没有引擎当作内容组的组件');
          return;
        }
        const centre = centreOf(target, size.height);
        await showPage(page, 0, { zoom: 1.5, point: centre, count: list.length });
        const ui = (await uiObjects(page, 0)).find((o) => o.id === `p0-${target.id}`);
        observe(`${label}-界面里这个对象`, ui);
        expectThat(
          label,
          ui?.type === 'component' && ui?.component !== null,
          '界面把它当组件（type 是 component）',
          ui,
        );
        const version = await engineVersion(page, doc);
        // 1. 双击：不拆
        const calls = (await requestLog(page, 'edit.explodeForm')).length;
        const said = (await statuses()).length;
        const at = await pageToScreen(page, centre.x, centre.y, 0);
        await selectObjects(page, []);
        await page.mouse.dblclick(at.x, at.y);
        await sleep(600);
        const log = (await statuses()).slice(said).map((e) => `${e.tone ?? '-'}:${e.text}`);
        observe(`${label}-双击`, {
          状态栏: log,
          参数框: await page.locator('#mg-comp-content').count(),
        });
        expectThat(
          label,
          (await requestLog(page, 'edit.explodeForm')).length === calls &&
            !log.some((l) => l.includes('内容组')),
          '双击：不拆（没有发 edit.explodeForm，状态栏没提内容组）',
          log,
        );
        await shot(page, `template-${id}-dblclick`);
        await page.keyboard.press('Escape');
        // 2. 选中后：对象菜单、属性面板、图层右键菜单
        await selectObjects(page, [`p0-${target.id}`]);
        await showTab(page, '属性');
        const item = await menuItemState(page);
        expectThat(
          label,
          item.count === 1 && item.disabled === true,
          '对象菜单里“拆开内容组”灰着',
          item,
        );
        const section = await propsSection(page);
        expectThat(label, section === null, '属性面板里没有“内容组”一节', section);
        const { items } = await openLayerMenu(page, escape(ui.name));
        observe(`${label}-图层右键菜单`, items);
        expectThat(
          label,
          items.find((i) => i.label === TEXT.menuLabel)?.disabled !== false,
          '图层右键菜单里“拆开内容组”灰着或没有',
          items,
        );
        await page.keyboard.press('Escape');
        // 3. 引擎直接拆：4004
        const asked = await engineTry(page, 'edit.explodeForm', {
          docId: doc.docId,
          baseVersion: version,
          id: target.id,
        });
        observe(`${label}-引擎答`, asked);
        expectThat(
          label,
          asked.err?.code === CODE.notExplodable && asked.err?.message === TEXT.component,
          `引擎答 ${CODE.notExplodable}：${TEXT.component}`,
          asked,
        );
        expectThat(label, (await engineVersion(page, doc)) === version, '文档版本号不变', version);
      });
    } finally {
      await stop(run, `L-${id}`);
    }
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
  expectThat(
    '控制台“读颜色失败”',
    colorReadErrors.length === 0,
    '拆开选中的内容组之后，属性面板不去读已经没了的内容组的颜色（控制台没有“读颜色失败”）',
    { 次数: colorReadErrors.length, 例子: colorReadErrors.slice(0, 3) },
  );
  summary.colorReadErrors = colorReadErrors.length;
  console.log(JSON.stringify(summary));
  console.log(`一共核对了 ${summary.checks} 条，其中 ${findings.length} 条和期望不一致`);
  if (findings.length > 0 || failures.length > 0) {
    console.log(`发现的问题 ${findings.length} 条，步骤失败 ${failures.length} 个`);
    console.log(JSON.stringify({ findings, failures }, null, 1));
    process.exitCode = 1;
  } else {
    console.log('拆开内容组：通过');
  }
} finally {
  // 出了意外没来得及停的程序，这里关掉（只关这个脚本自己起的）
  for (const run of liveRuns) {
    await run.browser?.close().catch(() => undefined);
    if (isRunning(run.app.pid)) run.app.kill();
  }
  // 生成的 PDF 和存盘重开用的文件留在 target/fe-form-explode-work/ 里
}
process.exit(process.exitCode ?? 0);
