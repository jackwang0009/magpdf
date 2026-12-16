/**
 * 把 PDF 拖进窗口、和窗口里的拖放（《用户手册》第 4 节、《交互设计》第 1 节、《测试计划》2.2）。
 *
 * 起真实的桌面程序（主进程 + 引擎进程 + WebView2），Playwright 经 CDP 连进 WebView2，再用 CDP 的
 * `Input.dispatchDragEvent`（带真实的文件路径）把文件“拖”进窗口：事件直接交给页面，不经过 Windows 的拖放，
 * 所以这里测不到“Windows 有没有把真实鼠标的拖放交给页面”。那一半靠两件事：
 *   - 主进程在调试日志里记了 WebView2 的“允许外部拖放”开关（`tauri.conf.json` 的 `dragDropEnabled: false` 才让它开着），
 *     第一步读出来，必须是 true；
 *   - 发版前用真实鼠标过一遍《测试计划》2.2 的清单。
 *
 * 每一步都从同一个起点开始（`baseline()`：只剩基础文档、没有提示框和对话框、提示层已经收掉），互不依赖；一步没过，
 * 记下原因和截图，接着做下一步，最后统一打印，并以非零退出码结束。基础文档带着一处没保存的修改：每次放文件之后
 * 都核对页面地址没变、页面没有被换掉（页面里的标记还在）、这处修改还在。
 *
 * 步骤：
 *   外部拖放开着；一个 PDF（提示层的样子、事件、新开的标签）；三个 PDF；已经开着的；中文加空格的文件名；大写扩展名；
 *   损坏的 PDF；图片（不能放）；文件夹；混着拖（一条提示列全）；两批同时拖；落在画布、组件面板、菜单栏、标签栏、
 *   状态栏上；开着对话框（偏好设置、提示框）；提取印章对话框里拖图片（原来的功能）；拖进来又拖走（换元素不闪、
 *   收得掉）；拖进来的 PDF 改一处、Ctrl+S 存回原文件；窗口里的拖放（组件拖到画布、图层换序、页面换序）照旧；
 *   主进程这一头的两个对照（不带文件的消息、页面自己造的 File）；从外面拖一个链接进来（不能放）；窗口要跳到
 *   别的页面时主进程拦下；页面里没有异常。
 *
 * CDP 的限制：dragCancel 不会让页面收到 dragleave（Blink 里的拖放目标也不清），所以“鼠标移出窗口”这一半分两处验：
 * 页面自己发一个 dragleave，和什么事件也不来时提示层自己收掉；真实鼠标移出窗口留给 2.2 的手工检查。
 * 页面发给主进程的拖放消息是字符串，Tauri 的 IPC 认不出它，每次往页面控制台写一行
 * “JSON error: missing field `cmd`”；只有这一种控制台报错算预料之中，别的都算问题。
 *
 * 先构建发布版（界面打进可执行文件里；引擎沿用 target/release 里现成的 magpdf-engine.exe）：
 *   pnpm --filter @magpdf/desktop build
 *   cargo build --release -p magpdf-desktop --features tauri/custom-protocol
 * 再运行：
 *   node apps/desktop/e2e/drag-drop.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON（各步的结果和看到的数），截图存到 tests/out/e2e/drag-drop-*.png。样本文件放在临时目录里，
 * 跑完删掉。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  freePort,
  invokeTry,
  pageToScreen,
  parkMouse,
  pickTarget,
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
const corpus = join(repo, 'tests/corpus/synthetic');

// ---------- 样本 ----------

const work = mkdtempSync(join(tmpdir(), 'magpdf-dd-e2e-work-'));

/** 一张 RGB 的 PNG：`pixel(x, y)` 给颜色。 */
function png(width, height, pixel) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * stride + 1 + x * 3);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const editable = join(corpus, 'color-devicergb.pdf');
const files = {
  base: join(work, 'base.pdf'),
  one: join(work, 'one.pdf'),
  two: join(work, 'two.pdf'),
  three: join(work, 'three.pdf'),
  chinese: join(work, '提 单 01.pdf'),
  upper: join(work, 'UPPER.PDF'),
  broken: join(work, 'broken.pdf'),
  photo: join(work, 'photo.png'),
  seal: join(work, 'seal.png'),
  notes: join(work, 'notes.txt'),
  folder: join(work, '资料夹'),
  editMe: join(work, 'edit-me.pdf'),
  pages3: join(work, 'pages3.pdf'),
  layers: join(work, 'layers.pdf'),
};
for (const name of ['base', 'one', 'two', 'three', 'chinese', 'upper', 'editMe', 'layers']) {
  copyFileSync(editable, files[name]);
}
copyFileSync(join(corpus, 'struct-page-rotate.pdf'), files.pages3);
writeFileSync(files.broken, 'this is not a pdf at all\n'.repeat(40));
writeFileSync(files.notes, '备忘\n');
writeFileSync(
  files.photo,
  png(8, 8, () => [30, 120, 200]),
);
writeFileSync(
  files.seal,
  png(64, 64, (x, y) => {
    const distance = Math.hypot(x - 31.5, y - 31.5);
    return distance > 18 && distance < 28 ? [200, 30, 30] : [255, 255, 255];
  }),
);
mkdirSync(files.folder);

// ---------- 起程序 ----------

/** 和 `harness.mjs` 的 `launchApp` 一样，只是把标准输出接过来：调试日志里有 WebView2 的“允许外部拖放”开关。 */
async function launch(bin, openFiles) {
  const scratch = mkdtempSync(join(tmpdir(), 'magpdf-dd-e2e-'));
  const port = await freePort();
  const app = spawn(bin, openFiles, {
    env: {
      ...process.env,
      MAGPDF_WEBVIEW_DEBUG_PORT: String(port),
      MAGPDF_DATA_DIR: join(scratch, 'data'),
      WEBVIEW2_USER_DATA_FOLDER: join(scratch, 'webview'),
      MAGPDF_LOG: 'warn,magpdf_desktop::dropped_files=debug',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  app.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  // 日志里有终端的颜色码
  // eslint-disable-next-line no-control-regex
  const plain = () => output.replace(/\u001b\[[0-9;]*m/g, '');
  return { app, port, scratch, log: plain };
}

// ---------- 记录结果 ----------

const results = [];
const problems = [];
/** 页面里的异常和预料之外的控制台报错。 */
const pageProblems = [];
/** 预料之中的控制台报错（见 `page.on('console')` 处）。 */
const ipcNoise = [];

async function step(name, run) {
  const started = Date.now();
  try {
    const seen = await run();
    results.push({ step: name, ok: true, ms: Date.now() - started, ...(seen ? { seen } : {}) });
  } catch (error) {
    const reason = String(error?.message ?? error).slice(0, 700);
    problems.push({ step: name, reason });
    results.push({ step: name, ok: false, ms: Date.now() - started });
    console.log(`没过 [${name}]：${reason}`);
    console.log(`  主进程的日志（最后几行）：${log().trim().split('\n').slice(-6).join(' | ')}`);
    await shot(`failed-${results.length}`).catch(() => undefined);
  }
}

async function shot(name) {
  await page.screenshot({ path: join(shots, `drag-drop-${name}.png`) });
}

// ---------- 页面里的东西 ----------

/** 颜色字符串 `rgb(r, g, b)` → 相对亮度。 */
function luminance(color) {
  const [r, g, b] = color
    .match(/\d+(\.\d+)?/g)
    .slice(0, 3)
    .map((c) => {
      const channel = Number(c) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};

let page;
let cdp;
let baseId;
let baseUrl;
let canary;

const { app, scratch, port, log } = await launch(appBin, [files.base]);
let browser;

/** 窗口里现在开着的文档，和活动的那一份。 */
const state = () =>
  page.evaluate(() => {
    const s = window.__magpdf.store.getState();
    return {
      order: s.documentOrder.map((id) => ({
        id,
        name: s.documents[id].snapshot.name,
        version: s.documents[id].snapshot.version,
        dirty: s.documents[id].snapshot.dirty,
      })),
      active: s.activeDocumentId,
    };
  });

const names = async () => (await state()).order.map((doc) => doc.name);

/** 提示层现在的样子；没有时是 null。 */
const overlayState = () =>
  page.evaluate(() => {
    const overlay = document.querySelector('.mg-file-drop');
    if (!overlay) return null;
    const card = overlay.querySelector('.mg-file-drop-card');
    const style = getComputedStyle(overlay);
    const cardStyle = getComputedStyle(card);
    const rect = overlay.getBoundingClientRect();
    const under = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    return {
      text: card.textContent,
      role: overlay.getAttribute('role'),
      position: style.position,
      pointerEvents: style.pointerEvents,
      zIndex: style.zIndex,
      rect: [rect.x, rect.y, rect.width, rect.height],
      viewport: [innerWidth, innerHeight],
      color: cardStyle.color,
      background: cardStyle.backgroundColor,
      mouseReachesPageBelow: under !== null && !overlay.contains(under),
    };
  });

/** 提示框（`NoticeDialog`）的文字；没有时是 null。 */
const noticeText = () =>
  page.evaluate(
    () => document.querySelector('.mg-notice[data-kind] .mg-notice-message')?.textContent ?? null,
  );
const noticeCount = () => page.locator('.mg-notice').count();

/** 页面里记下的拖放事件（装在 window 上，比外壳的监听晚，所以看得到它处理之后的样子）。 */
const takeEvents = () => page.evaluate(() => window.__dd.events.splice(0));

/** 一点（页面里的元素的中心）的位置；`index` 是第几个匹配的。 */
async function centerOf(selector, index = 0) {
  const box = await page.locator(selector).nth(index).boundingBox();
  assert.ok(box, `找不到 ${selector}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

function drag(type, paths, at) {
  return cdp.send('Input.dispatchDragEvent', {
    type,
    x: at.x,
    y: at.y,
    data: { items: [], files: paths, dragOperationsMask: 1 },
  });
}

/** 把文件拖进窗口，停在 `at` 上（dragEnter、dragOver）。 */
async function dragInto(paths, at) {
  await drag('dragEnter', paths, at);
  await drag('dragOver', paths, at);
}

async function cancelDrag() {
  await drag('dragCancel', [], { x: 5, y: 5 }).catch(() => undefined);
}

/** 关掉提示框和对话框，只留基础文档，等提示层收掉：每一步的起点。 */
async function baseline() {
  await cancelDrag();
  for (let attempt = 0; attempt < 6; attempt++) {
    if ((await noticeCount()) > 0) await page.locator('.mg-notice button').first().click();
    else if ((await page.locator('dialog[open]').count()) > 0) await page.keyboard.press('Escape');
    else break;
    await sleep(120);
  }
  await page.evaluate((keep) => {
    const s = window.__magpdf.store.getState();
    for (const id of [...s.documentOrder]) if (id !== keep) s.closeDocument(id);
    s.activateDocument(keep);
  }, baseId);
  await waitFor('只剩基础文档', async () => (await state()).order.length === 1, 10_000);
  // 引擎里的文档关干净了，再拖同一个文件进来才不会碰上还没关完的
  await waitFor(
    '主进程里也只剩基础文档',
    async () => (await invokeTry(page, 'open_documents')).ok?.length === 1,
    10_000,
  );
  await waitFor('提示层收掉', async () => (await overlayState()) === null, 5_000);
  await takeEvents();
}

/** 页面没有被换掉，基础文档里没保存的修改还在。 */
async function assertIntact(what) {
  assert.equal(page.url(), baseUrl, `${what}：页面地址变了`);
  assert.equal(await page.evaluate(() => window.__ddCanary), canary, `${what}：页面被换掉了`);
  const doc = (await state()).order.find((item) => item.id === baseId);
  assert.ok(doc, `${what}：基础文档不见了`);
  assert.deepEqual(
    { version: doc.version, dirty: doc.dirty },
    { version: 1, dirty: true },
    `${what}：没保存的修改没了`,
  );
}

function assertOverlay(overlay) {
  assert.ok(overlay, '提示层出现了');
  assert.equal(overlay.text, '松开鼠标，打开 PDF');
  assert.equal(overlay.role, 'status');
  assert.equal(overlay.position, 'fixed');
  assert.equal(overlay.pointerEvents, 'none', '提示层不接鼠标');
  assert.ok(Number(overlay.zIndex) > 2000, `盖在对话框上面：z-index ${overlay.zIndex}`);
  const [x, y, width, height] = overlay.rect;
  assert.ok(Math.abs(x) < 1 && Math.abs(y) < 1, `盖满窗口：${overlay.rect}`);
  assert.ok(
    Math.abs(width - overlay.viewport[0]) < 1 && Math.abs(height - overlay.viewport[1]) < 1,
    `盖满窗口：${overlay.rect} / ${overlay.viewport}`,
  );
  assert.ok(overlay.mouseReachesPageBelow, '鼠标穿得过提示层');
  const ratio = contrast(overlay.color, overlay.background);
  assert.ok(ratio >= 4.5, `提示层上字的对比度 ${ratio.toFixed(2)}`);
  return Number(ratio.toFixed(2));
}

/** 拖到 `at`、松手，等新开的标签；返回新开的文档名（按先后）。 */
async function dropOpening(paths, at, expectNew) {
  await dragInto(paths, at);
  await waitFor('提示层出现', overlayState, 3_000);
  await drag('drop', paths, at);
  const before = 1;
  await waitFor(
    `新开了 ${expectNew} 份`,
    async () => (await state()).order.length === before + expectNew,
    20_000,
  );
  return (await names()).slice(before);
}

// ---------- 开始 ----------

try {
  ({ browser, page } = await connect(port));
  page.on('pageerror', (error) => pageProblems.push(`页面里抛了异常：${error.message}`));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // 页面发给主进程的拖放消息是个字符串：wry 先挂的处理器收下它，转给 Tauri 的 IPC，IPC 认不出是命令，就往
    // 页面的控制台写这一行。只有这一种报错是预料之中的，别的都算问题。
    if (/^JSON error: missing field `cmd`/.test(text)) ipcNoise.push(text);
    else pageProblems.push(`控制台报错：${text.slice(0, 240)}`);
  });
  await tilesSettled(page, 1);
  await parkMouse(page);
  cdp = await page.context().newCDPSession(page);

  // 基础文档带一处没保存的修改：选中一个对象，向右微移
  const target = await pickTarget(page);
  await page.mouse.click(target.x, target.y);
  await waitFor(
    '对象被选中',
    async () => (await documentState(page)).selection.length === 1,
    3_000,
  );
  await page.keyboard.press('ArrowRight');
  await editSettled(page, 1, '微移');
  await parkMouse(page);
  baseId = (await state()).active;
  baseUrl = page.url();
  canary = `canary-${Math.random()}`;
  await page.evaluate((mark) => {
    window.__ddCanary = mark;
    window.__dd = { events: [] };
    for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
      window.addEventListener(type, (event) => {
        const transfer = event.dataTransfer;
        window.__dd.events.push({
          type,
          prevented: event.defaultPrevented,
          dropEffect: transfer?.dropEffect ?? null,
          types: transfer ? [...transfer.types] : [],
          items: transfer ? [...transfer.items].map((i) => ({ kind: i.kind, type: i.type })) : [],
          files: transfer ? [...transfer.files].map((f) => f.name) : [],
          target:
            event.target instanceof Element
              ? `${event.target.tagName.toLowerCase()}.${event.target.getAttribute('class') ?? ''}`
              : '',
        });
      });
    }
  }, canary);

  // 1. 原因：WebView2 的外部拖放开着
  await step('WebView2 的外部拖放开着', async () => {
    const value = await waitFor(
      '主进程的调试日志里有外部拖放的开关',
      () => /allow_external_drop=(true|false)/.exec(log())?.[1] ?? null,
      15_000,
    );
    assert.equal(value, 'true', `外部拖放没开：${log().slice(-300)}`);
    assert.ok(!/太旧/.test(log()), `日志里有 WebView2 太旧的警告：${log().slice(-300)}`);
    return { allowExternalDrop: value };
  });

  // 2. 一个 PDF
  await step('拖一个 PDF 进来', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    await dragInto([files.one], at);
    const overlay = await waitFor('提示层出现', overlayState, 3_000);
    const ratio = assertOverlay(overlay);
    await shot('overlay');
    const entered = await takeEvents();
    const enter = entered.find((event) => event.type === 'dragenter');
    const over = entered.find((event) => event.type === 'dragover');
    assert.ok(enter && over, `收到了 dragenter 和 dragover：${JSON.stringify(entered)}`);
    for (const event of [enter, over]) {
      assert.equal(event.prevented, true, `${event.type} 被拦下`);
      assert.equal(event.dropEffect, 'copy', `${event.type} 的光标是“复制”`);
      assert.ok(event.types.includes('Files'));
    }
    assert.equal(enter.items[0]?.type, 'application/pdf', '浏览器按扩展名认出是 PDF');
    await drag('drop', [files.one], at);
    await waitFor('新开了 1 份', async () => (await state()).order.length === 2, 20_000);
    const now = await state();
    assert.deepEqual(
      now.order.map((doc) => doc.name),
      ['base.pdf', 'one.pdf'],
    );
    assert.equal(now.active, now.order[1].id, '新开的显示在前面');
    await waitFor('提示层收掉', async () => (await overlayState()) === null, 2_000);
    const dropped = (await takeEvents()).find((event) => event.type === 'drop');
    assert.equal(dropped?.prevented, true, 'drop 被拦下，页面不会被文件换掉');
    assert.deepEqual(dropped?.files, ['one.pdf']);
    // 引擎里开的是这个路径的文件：主进程认得，引擎认得
    const opened = (await invokeTry(page, 'open_documents')).ok.find(
      (doc) => doc.title === 'one.pdf',
    );
    assert.equal(opened?.path.toLowerCase(), files.one.toLowerCase(), '开的是拖进来的那个路径');
    assert.equal(await noticeCount(), 0, '没有提示框');
    await assertIntact('一个 PDF');
    return { contrast: ratio, dropEffect: enter.dropEffect, path: opened.path };
  });

  // 3. 三个 PDF
  await step('一次拖三个 PDF：按先后各开一个标签，最后一份在前面', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    const opened = await dropOpening([files.one, files.two, files.three], at, 3);
    assert.deepEqual(opened, ['one.pdf', 'two.pdf', 'three.pdf']);
    const now = await state();
    assert.equal(now.active, now.order[3].id);
    assert.equal(await noticeCount(), 0);
    await assertIntact('三个 PDF');
  });

  // 4. 已经开着的
  await step('已经开着的：不开第二份，切过去', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    // 先开一份，再切到别的，然后把基础文档（命令行打开的那份）拖进来
    await dropOpening([files.one], at, 1);
    assert.notEqual((await state()).active, baseId);
    await dragInto([files.base], at);
    await drag('drop', [files.base], at);
    await waitFor('切到了基础文档', async () => (await state()).active === baseId, 10_000);
    await sleep(500);
    assert.deepEqual(await names(), ['base.pdf', 'one.pdf'], '没有多开一份');
    // 一批里既有新的又有已经开着的：最后一个是已经开着的，它显示在前面
    await baseline();
    const opened = await dropOpening([files.two, files.base], at, 1);
    assert.deepEqual(opened, ['two.pdf']);
    await waitFor(
      '最后拖的那份（已经开着的）显示在前面',
      async () => (await state()).active === baseId,
      10_000,
    );
    await assertIntact('已经开着的');
  });

  // 5. 中文加空格
  await step('中文加空格的文件名', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    const opened = await dropOpening([files.chinese], at, 1);
    assert.deepEqual(opened, ['提 单 01.pdf']);
    const info = (await invokeTry(page, 'open_documents')).ok.find(
      (doc) => doc.title === '提 单 01.pdf',
    );
    assert.equal(info?.path.toLowerCase(), files.chinese.toLowerCase());
    await assertIntact('中文加空格');
  });

  // 6. 大写扩展名
  await step('大写的扩展名 .PDF', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    const opened = await dropOpening([files.upper], at, 1);
    assert.deepEqual(opened, ['UPPER.PDF']);
    await assertIntact('大写扩展名');
  });

  // 7. 损坏的 PDF；提示框开着再拖不让放
  await step('损坏的 PDF：一条提示，别的不动；提示框开着时拖不进来', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    await dragInto([files.broken], at);
    await drag('drop', [files.broken], at);
    const message = await waitFor('出提示框', noticeText, 20_000);
    assert.match(message, /^这个文件打不开：/, message);
    assert.equal((await state()).order.length, 1, '没有新开文档');
    await shot('broken');
    // 提示框开着：再拖一个好的进来，不让放，也不打开
    await takeEvents();
    await dragInto([files.one], at);
    assert.equal(await overlayState(), null, '提示框开着时没有提示层');
    const events = await takeEvents();
    const over = events.find((event) => event.type === 'dragover');
    assert.equal(over?.prevented, true);
    assert.equal(over?.dropEffect, 'none', '光标显示“不能放”');
    await drag('drop', [files.one], at);
    await sleep(600);
    assert.equal((await state()).order.length, 1, '提示框开着时不打开');
    await assertIntact('损坏的 PDF');
    return { message };
  });

  // 8. 图片
  await step('图片：光标“不能放”，没有提示层，松手也不打开', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    await dragInto([files.photo], at);
    await sleep(300);
    assert.equal(await overlayState(), null, '图片没有提示层');
    const events = await takeEvents();
    for (const type of ['dragenter', 'dragover']) {
      const event = events.find((item) => item.type === type);
      assert.equal(event?.prevented, true, `${type} 被拦下`);
      assert.equal(event?.dropEffect, 'none', `${type} 的光标是“不能放”`);
    }
    assert.equal(events[0].items[0]?.type, 'image/png');
    await drag('drop', [files.photo], at);
    await sleep(600);
    assert.equal((await state()).order.length, 1);
    assert.equal(await noticeCount(), 0, '不弹提示');
    const dropped = (await takeEvents()).find((event) => event.type === 'drop');
    if (dropped) assert.equal(dropped.prevented, true, 'drop 来了也被拦下');
    await assertIntact('图片');
    return { dropReachedPage: Boolean(dropped) };
  });

  // 9. 文件夹
  await step('文件夹：提示“这是文件夹”', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    await dragInto([files.folder], at);
    const events = await takeEvents();
    const enter = events.find((event) => event.type === 'dragenter');
    assert.equal(enter?.dropEffect, 'copy', `文件夹没有文件类型，让它试：${JSON.stringify(enter)}`);
    await drag('drop', [files.folder], at);
    const message = await waitFor('出提示框', noticeText, 20_000);
    assert.equal(message, '这个文件打不开：这是文件夹');
    assert.equal((await state()).order.length, 1);
    await assertIntact('文件夹');
  });

  // 10. 混着拖
  await step('混着拖：能开的开，没开的合成一条提示', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    const batch = [files.one, files.photo, files.folder, files.notes, files.broken];
    await dragInto(batch, at);
    assertOverlay(await waitFor('提示层出现', overlayState, 3_000));
    await drag('drop', batch, at);
    const message = await waitFor('出提示框', noticeText, 20_000);
    assert.equal(await noticeCount(), 1, '只有一条提示');
    const lines = message.split('\n');
    assert.equal(lines[0], '有 4 个文件没能打开：', message);
    assert.equal(lines.length, 5, message);
    assert.equal(lines[1], '“photo.png”：不是 PDF 文件');
    assert.equal(lines[2], '“资料夹”：这是文件夹');
    assert.equal(lines[3], '“notes.txt”：不是 PDF 文件');
    assert.match(lines[4], /^“broken\.pdf”：.+/);
    assert.deepEqual(await names(), ['base.pdf', 'one.pdf'], '能开的开了');
    await shot('mixed');
    await assertIntact('混着拖');
    return { message };
  });

  // 11. 两批同时拖
  await step('两批同时拖：各自打开，不混', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    const first = [files.one, files.two];
    const second = [files.three];
    await dragInto(first, at);
    await drag('drop', first, at);
    await dragInto(second, at);
    await drag('drop', second, at);
    await waitFor('三份都开了', async () => (await state()).order.length === 4, 30_000);
    const opened = (await names()).slice(1);
    assert.deepEqual([...opened].sort(), ['one.pdf', 'three.pdf', 'two.pdf']);
    assert.equal(new Set(opened).size, 3, '没有重复');
    assert.equal(await noticeCount(), 0);
    await assertIntact('两批同时拖');
    return { order: opened };
  });

  // 12. 落在窗口的各处
  for (const [label, selector, index] of [
    ['画布', '.mg-canvas-overlay', 0],
    ['左边的组件面板', '.mg-comp-item:not([disabled])', 0],
    ['菜单栏', '.mg-menubar', 0],
    ['右边的标签栏', '.dv-tab:has-text("图层")', 0],
    ['状态栏', '.mg-status', 0],
  ]) {
    await step(`落在${label}上`, async () => {
      await baseline();
      const at = await centerOf(selector, index);
      const opened = await dropOpening([files.one], at, 1);
      assert.deepEqual(opened, ['one.pdf']);
      const events = await takeEvents();
      const dropped = events.find((event) => event.type === 'drop');
      assert.equal(dropped?.prevented, true);
      assert.equal(await noticeCount(), 0);
      await assertIntact(`落在${label}上`);
      return { target: dropped?.target };
    });
  }

  // 13. 开着对话框
  await step('开着偏好设置对话框：拖不进来', async () => {
    await baseline();
    await page.keyboard.press('Control+k');
    await page.locator('dialog[open]').waitFor({ timeout: 5_000 });
    const at = await centerOf('dialog[open]');
    await takeEvents();
    await dragInto([files.one], at);
    assert.equal(await overlayState(), null, '对话框开着时没有提示层');
    const events = await takeEvents();
    for (const type of ['dragenter', 'dragover']) {
      const event = events.find((item) => item.type === type);
      assert.equal(event?.prevented, true, `${type} 被拦下`);
      assert.equal(event?.dropEffect, 'none', `${type} 的光标是“不能放”`);
    }
    await drag('drop', [files.one], at);
    await sleep(600);
    assert.equal((await state()).order.length, 1, '没有打开');
    assert.equal(await noticeCount(), 0);
    await assertIntact('偏好设置开着');
    await page.keyboard.press('Escape');
    await waitFor(
      '对话框关了',
      async () => (await page.locator('dialog[open]').count()) === 0,
      3_000,
    );
  });

  // 14. 提取印章对话框里拖图片（原来的功能）
  await step('提取印章对话框里拖图片：照旧收下，这里不插手', async () => {
    await baseline();
    await page.getByRole('button', { name: '印章库', exact: true }).click();
    const library = page.locator('dialog.mg-stamp-library');
    await library.waitFor();
    await library.getByText('正在读取印章库…').waitFor({ state: 'hidden' });
    await library.locator('button.mg-stamp-library-extract').click();
    const dialog = page.locator('dialog.mg-extract-dialog');
    await dialog.waitFor();
    const at = await centerOf('dialog.mg-extract-dialog');
    await takeEvents();
    await dragInto([files.seal], at);
    assert.equal(await overlayState(), null, '这里没有提示层');
    const events = await takeEvents();
    const over = events.find((event) => event.type === 'dragover');
    assert.equal(over?.prevented, true);
    assert.equal(over?.dropEffect, 'copy', '对话框说“可以放”，外壳没改它');
    await drag('drop', [files.seal], at);
    await waitFor(
      '图片载入',
      async () =>
        (await dialog
          .locator('.mg-extract-file-name')
          .textContent()
          .catch(() => null)) === 'seal.png',
      10_000,
    );
    assert.equal((await state()).order.length, 1, '图片没有被当成文档打开');
    assert.equal(await noticeCount(), 0);
    await assertIntact('提取印章');
    await shot('stamp-extract');
  });

  // 15. 拖进来又拖走
  //     CDP 的 dragCancel 不会让页面收到 dragleave（探针里看过：取消之后页面一个事件也没有，Blink 里的拖放目标也不清），
  //     所以“鼠标移出窗口”这一半分两处验：页面自己发一个 dragleave（核对打进可执行文件的那份代码接得住它），
  //     和什么事件也不来（和拖到别的程序的窗口里去了一样）时提示层自己收掉；真实鼠标移出窗口留给 2.2 的手工检查。
  await step('拖进来又拖走：提示层不闪、收得掉，什么也没打开', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    const menu = await centerOf('.mg-menubar');
    // 在窗口里换几个元素：每换一次，浏览器先发新元素的 dragenter、再发旧元素的 dragleave，提示层不能闪掉
    await dragInto([files.one], at);
    await waitFor('提示层出现', overlayState, 3_000);
    await takeEvents();
    await drag('dragOver', [files.one], menu);
    await drag('dragOver', [files.one], at);
    await drag('dragOver', [files.one], menu);
    const moved = await takeEvents();
    assert.ok(
      moved.some((event) => event.type === 'dragleave') &&
        moved.some((event) => event.type === 'dragenter'),
      `换元素时浏览器发了 dragenter 和 dragleave：${JSON.stringify(moved.map((event) => event.type))}`,
    );
    await sleep(300);
    assert.ok(await overlayState(), '换了几个元素，提示层还在');
    // 页面收到 dragleave：收掉
    await page.evaluate(() =>
      window.dispatchEvent(
        new DragEvent('dragleave', {
          bubbles: true,
          cancelable: true,
          dataTransfer: new DataTransfer(),
        }),
      ),
    );
    await waitFor('dragleave 之后提示层收掉', async () => (await overlayState()) === null, 1_000);
    assert.equal((await state()).order.length, 1, '什么也没打开');
    // 拖进来，然后什么事件也不再来：2 秒多一点之后自己收掉，不会一直挡在那里
    await dragInto([files.one], at);
    await waitFor('提示层出现', overlayState, 3_000);
    await cancelDrag();
    const started = Date.now();
    await waitFor('不动之后提示层自己收掉', async () => (await overlayState()) === null, 6_000);
    const lingered = Date.now() - started;
    assert.ok(lingered > 1_000 && lingered < 4_000, `该在 2 秒多一点时收：${lingered} ms`);
    assert.equal((await state()).order.length, 1, '什么也没打开');
    // 收掉之后接着拖，提示层又出来，松手照样打开
    const opened = await dropOpening([files.one], at, 1);
    assert.deepEqual(opened, ['one.pdf']);
    assert.equal(await noticeCount(), 0);
    await assertIntact('拖进来又拖走');
    return { lingeredMs: lingered };
  });

  // 16. 拖进来的 PDF 改一处、Ctrl+S 存回原文件
  await step('拖进来的 PDF 改一处、Ctrl+S：改在原文件里', async () => {
    await baseline();
    const original = readFileSync(files.editMe);
    const at = await centerOf('.mg-canvas-overlay');
    const opened = await dropOpening([files.editMe], at, 1);
    assert.deepEqual(opened, ['edit-me.pdf']);
    await tilesSettled(page, 1);
    await parkMouse(page);
    const object = await pickTarget(page);
    await page.mouse.click(object.x, object.y);
    await waitFor(
      '对象被选中',
      async () => (await documentState(page)).selection.length === 1,
      3_000,
    );
    await page.keyboard.press('ArrowRight');
    await editSettled(page, 1, '微移');
    // Ctrl+S：先点一下画布的标尺交汇处，让焦点离开输入框
    const corner = await page.evaluate(() => {
      const rect = window.__magpdf.controller().container.getBoundingClientRect();
      return { x: rect.left + 6, y: rect.top + 6 };
    });
    await page.mouse.click(corner.x, corner.y);
    await page.keyboard.press('Control+s');
    await waitFor(
      '状态栏写“已保存”',
      () => page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null),
      10_000,
    ).then((text) => assert.equal(text, '已保存“edit-me.pdf”'));
    const saved = readFileSync(files.editMe);
    assert.ok(saved.length > original.length, '文件变大了：追加了修改');
    assert.ok(saved.subarray(0, original.length).equals(original), '增量保存：原来的字节不动');
    await assertIntact('存回原文件');
    return { before: original.length, after: saved.length };
  });

  // 17. 窗口里的拖放照旧。这几步各开一份新的文档来做，不动基础文档
  await step('窗口里的拖放照旧：组件面板拖到页面上', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    assert.deepEqual(await dropOpening([files.layers], at, 1), ['layers.pdf']);
    await tilesSettled(page, 1);
    await parkMouse(page);
    const before = (await documentState(page)).objects;
    const spot = await pageToScreen(page, 60, 100);
    const overlay = page.locator('.mg-canvas-overlay');
    const box = await overlay.boundingBox();
    await page
      .locator('.mg-comp-item:not([disabled])', { hasText: '文本' })
      .first()
      .dragTo(overlay, { targetPosition: { x: spot.x - box.x, y: spot.y - box.y } });
    await editSettled(page, 1, '拖进文本');
    assert.equal(await overlayState(), null, '组件的拖动不出提示层');
    assert.equal(await noticeCount(), 0);
    assert.equal((await names()).length, 2, '组件的拖动没有当成文件打开');
    assert.equal((await documentState(page)).objects, before + 1, '页面上多了一个对象');
    return { objectsBefore: before };
  });

  await step('窗口里的拖放照旧：图层面板里图层换序', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    assert.deepEqual(await dropOpening([files.layers], at, 1), ['layers.pdf']);
    await tilesSettled(page, 1);
    await parkMouse(page);
    // 第 1 页从下到上的对象编号
    const order = () =>
      page.evaluate(() => {
        const s = window.__magpdf.store.getState();
        return s.documents[s.activeDocumentId].snapshot.pages[0].objects.map((o) => o.id);
      });
    await page.locator('.dv-tab', { hasText: '图层' }).click();
    const rows = page.locator('.mg-layers li');
    await waitFor('图层面板有行', async () => (await rows.count()) >= 3, 5_000);
    const before = await order();
    // 最下面一行拖到最上面一行的上沿
    await rows
      .last()
      .locator('button.mg-layer')
      .dragTo(rows.first(), { targetPosition: { x: 20, y: 3 } });
    await editSettled(page, 1, '图层面板里拖动');
    const after = await order();
    assert.deepEqual([...after].sort(), [...before].sort(), '还是原来那些对象');
    assert.notDeepEqual(after, before, '图层的顺序变了');
    assert.equal(after.at(-1), before[0], '最下面的一层到了最上面');
    assert.equal(await overlayState(), null, '图层的拖动不出提示层');
    assert.equal(await noticeCount(), 0);
    return { objects: after.length };
  });

  await step('窗口里的拖放照旧：页面面板里页面换序', async () => {
    await baseline();
    const at = await centerOf('.mg-canvas-overlay');
    const opened = await dropOpening([files.pages3], at, 1);
    assert.deepEqual(opened, ['pages3.pdf']);
    await tilesSettled(page, 1);
    await parkMouse(page);
    await page.locator('.dv-tab', { hasText: '页面' }).click();
    const rows = page.locator('.mg-pages [role="option"]');
    await waitFor('三页的缩略图行', async () => (await rows.count()) === 3, 10_000);
    const sizes = () =>
      page.evaluate(() => {
        const s = window.__magpdf.store.getState();
        return s.documents[s.activeDocumentId].snapshot.pages.map((p) => [p.width, p.height]);
      });
    const before = await sizes();
    // 第 2 页拖到第 1 页的上半边（页面面板只露出一页半：先把两行都放在看得到的地方，再用 Playwright 的鼠标事件拖）
    await page.locator('.mg-pages').evaluate((list) => {
      list.scrollTop = 0;
    });
    const first = await rows.nth(0).boundingBox();
    const second = await rows.nth(1).boundingBox();
    const x = first.x + first.width / 2;
    await page.mouse.move(x, second.y + 20);
    await page.mouse.down();
    await page.mouse.move(x, first.y + 40, { steps: 8 });
    await page.mouse.move(x, first.y + 20, { steps: 2 });
    await page.mouse.up();
    await editSettled(page, 1, '移动第 2 页');
    const after = await sizes();
    assert.deepEqual(after, [before[1], before[0], before[2]], '第 2 页挪到了最前');
    assert.equal(await overlayState(), null);
    assert.equal(await noticeCount(), 0);
  });

  // 18. 主进程这一头的两个对照：页面能发给主进程的东西，主进程怎么对待。编号取个页面自己的计数碰不到的大数，
  //     页面这一头收到回话也认不出来，只看主进程的日志
  await step('不带文件的消息：主进程不报警，什么也不打开', async () => {
    await baseline();
    const from = log().length;
    await page.evaluate(() =>
      window.chrome.webview.postMessageWithAdditionalObjects('{"magpdfDroppedFiles":900001}', []),
    );
    await waitFor(
      '主进程收到这条消息',
      () => (/token=900001 files=0/.test(log().slice(from)) ? true : null),
      5_000,
    );
    await sleep(300);
    const lines = log().slice(from);
    assert.ok(/token=900001 opened=0 failed=0/.test(lines), `没有打开也没有失败：${lines}`);
    assert.ok(!/WARN|ERROR/.test(lines), `不该报警：${lines}`);
    assert.equal((await state()).order.length, 1);
    await assertIntact('不带文件的消息');
  });

  // 页面自己造的 File 不在磁盘上：WebView2 在页面这一头就拒绝发（抛 TypeError），消息到不了主进程，页面编不出路径
  await step('页面自己造的 File 发不出去，主进程也不会打开它', async () => {
    await baseline();
    const from = log().length;
    const outcome = await page.evaluate(() => {
      const fake = new File(['%PDF-1.7\n'], 'fake.pdf', { type: 'application/pdf' });
      try {
        window.chrome.webview.postMessageWithAdditionalObjects('{"magpdfDroppedFiles":900002}', [
          fake,
        ]);
        return 'sent';
      } catch (error) {
        return String(error);
      }
    });
    if (outcome === 'sent') {
      // 别的版本的 WebView2 也许肯发：到了主进程也只会记成“没有取到文件的路径”，不会打开
      await waitFor(
        '主进程收到这条消息',
        () => /token=900002 opened=0 failed=1/.test(log().slice(from)) || null,
        5_000,
      );
    } else {
      assert.match(outcome, /not a file on the disk/, outcome);
      await sleep(300);
      assert.ok(!/token=900002/.test(log().slice(from)), '消息没有到主进程');
    }
    assert.equal((await state()).order.length, 1, '没有打开任何东西');
    await assertIntact('页面自己造的 File');
    return { outcome: outcome.slice(0, 140) };
  });

  // 19. 链接：浏览器的老办法是跳过去。页面上拦一道，主进程只让窗口停在应用自己的页面上，再挡一道
  await step('从外面拖一个链接进来：不能放，页面没有被换掉', async () => {
    await baseline();
    const link = (type, at) =>
      cdp.send('Input.dispatchDragEvent', {
        type,
        ...at,
        data: {
          items: [{ mimeType: 'text/uri-list', data: 'http://127.0.0.1:9/link', title: '链接' }],
          files: [],
          dragOperationsMask: 1 | 2,
        },
      });
    const places = ['.mg-status', '.mg-menubar', '.mg-canvas-overlay'];
    const seen = [];
    for (const selector of places) {
      const at = await centerOf(selector);
      for (const type of ['dragEnter', 'dragOver', 'drop']) await link(type, at);
      const events = await takeEvents();
      const over = events.filter((event) => event.type === 'dragover');
      assert.ok(over.length > 0, `${selector}：页面收到了 dragover`);
      for (const event of over) {
        assert.ok(event.types.includes('text/uri-list'), `${selector}：${event.types}`);
        assert.ok(event.prevented, `${selector}：拦下了`);
        assert.equal(event.dropEffect, 'none', `${selector}：光标“不能放”`);
      }
      assert.equal(await overlayState(), null, `${selector}：没有提示层`);
      await sleep(200);
      await assertIntact(`链接拖到 ${selector}`);
      seen.push(selector);
    }
    return { places: seen };
  });

  await step('窗口要跳到别的页面时，主进程拦下', async () => {
    await baseline();
    const from = log().length;
    await page.evaluate(() => {
      setTimeout(() => location.assign('http://127.0.0.1:9/elsewhere'), 0);
    });
    await waitFor(
      '主进程拦下了',
      () => /拦下了一次跳到别的页面的导航/.test(log().slice(from)) || null,
      5_000,
    );
    await sleep(300);
    await assertIntact('跳到别的页面');
  });

  await step('页面里没有异常，也没有预料之外的控制台报错', async () => {
    await sleep(300);
    assert.deepEqual(pageProblems, []);
    return { expectedConsoleErrors: ipcNoise.length };
  });

  await shot('end');
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(300);
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}

console.log(
  JSON.stringify({
    steps: results.map(({ step: name, ok, ms, seen }) => ({ step: name, ok, ms, ...(seen ?? {}) })),
    passed: results.filter((r) => r.ok).length,
    failed: problems.length,
    ...(problems.length > 0 ? { problems } : {}),
  }),
);
if (problems.length > 0) process.exitCode = 1;
