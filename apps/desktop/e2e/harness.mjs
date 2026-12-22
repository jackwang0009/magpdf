/**
 * 端到端测试和性能测量共用的一套：起桌面程序、经 CDP 连进 WebView2、等画面到齐、挑对象、量修改的延迟。
 * 用的人：`smoke.mjs`（冒烟测试）、`perf.mjs`（V05 性能测量）。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * 向系统要一个空闲的端口。系统的套接字缓冲区一时用光（ENOBUFS，机器上别的程序占着大量端口时会碰到）
 * 就等一会儿再要，不让它算成测试失败。
 */
export async function freePort() {
  for (let attempt = 0; ; attempt++) {
    try {
      return await new Promise((done, fail) => {
        const server = createServer();
        server.once('error', fail);
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address();
          server.close(() => done(port));
        });
      });
    } catch (error) {
      if (error.code !== 'ENOBUFS' || attempt >= 5) throw error;
      await sleep(500);
    }
  }
}

export function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

/** 毫秒数（或别的正整数）；没有给时用 `fallback`，写错了直接报错。 */
export function parseDuration(text, fallback) {
  if (text === undefined || text === '') return fallback;
  assert.match(text, /^[1-9]\d*$/, `要写成正整数，现在是 ${text}`);
  return Number(text);
}

/** “宽x高” → `{ width, height }`；没有给时返回 null，写错了直接报错，不悄悄用默认值。 */
export function parseWindowSize(text, name = 'MAGPDF_E2E_WINDOW') {
  if (text === undefined || text === '') return null;
  const match = /^(\d+)x(\d+)$/.exec(text);
  assert.ok(match, `${name} 要写成 宽x高（比如 1920x1040），现在是 ${text}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

export function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitFor(what, check, timeoutMs, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等了 ${timeoutMs} ms：${what}`);
    await sleep(intervalMs);
  }
}

/** 主进程名下的引擎进程。 */
export function enginePid(appPid) {
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${appPid} AND Name='magpdf-engine.exe'").ProcessId`,
    ],
    { encoding: 'utf8' },
  ).trim();
  const pid = Number.parseInt(out, 10);
  return Number.isInteger(pid) ? pid : null;
}

/** 把主进程的窗口挪到屏幕左上角、改成指定的大小（屏幕像素）。不激活窗口，不改它和别的窗口的前后次序。 */
export function resizeWindow(appPid, { width, height }) {
  const SWP_NOZORDER_NOACTIVATE = 0x0014;
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `$api = Add-Type -PassThru -Namespace MagpdfE2e -Name Window -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);';` +
      ` $window = (Get-Process -Id ${appPid}).MainWindowHandle;` +
      ` if ($window -eq [IntPtr]::Zero) { exit 2 };` +
      ` if (-not $api::SetWindowPos($window, [IntPtr]::Zero, 0, 0, ${width}, ${height}, ${SWP_NOZORDER_NOACTIVATE})) { exit 3 }`,
  ]);
}

/**
 * 请主进程的窗口关掉：给它发 WM_CLOSE，和点右上角的关闭按钮一样。不激活窗口，不动真实的鼠标键盘。
 */
export function requestWindowClose(appPid) {
  const WM_CLOSE = 0x0010;
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `$api = Add-Type -PassThru -Namespace MagpdfE2eClose -Name Window -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);';` +
      ` $window = (Get-Process -Id ${appPid}).MainWindowHandle;` +
      ` if ($window -eq [IntPtr]::Zero) { exit 2 };` +
      ` if (-not $api::PostMessage($window, ${WM_CLOSE}, [IntPtr]::Zero, [IntPtr]::Zero)) { exit 3 }`,
  ]);
}

/**
 * 起桌面程序，命令行打开 `files`（最后一份是活动文档）。数据目录和 WebView2 的用户目录放在一个新建的临时目录里，
 * 用完由 `cleanUp` 删掉；给了 `options.scratch` 就接着用那一个（同一份数据目录再起一次，崩溃恢复要用）。
 * `options.env` 里的环境变量另外加给程序（引擎进程也继承）。
 * 返回子进程、调试端口、临时目录和启动的时刻（`Date.now()`）。
 */
export async function launchApp(appBin, files, options = {}) {
  const scratch = options.scratch ?? mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  const port = await freePort();
  const launched = Date.now();
  const app = spawn(appBin, files, {
    env: {
      ...process.env,
      MAGPDF_WEBVIEW_DEBUG_PORT: String(port),
      MAGPDF_DATA_DIR: join(scratch, 'data'),
      WEBVIEW2_USER_DATA_FOLDER: join(scratch, 'webview'),
      MAGPDF_LOG: 'warn',
      ...options.env,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return { app, port, scratch, launched };
}

/** WebView2 的子进程在主进程结束后还要过一会儿才退出，在那之前临时目录删不掉。删不掉不算失败。 */
export async function cleanUp(scratch) {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(scratch, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 40) {
        console.warn(`临时目录没删掉，留在 ${scratch}：${error.code ?? error}`);
        return;
      }
      await sleep(250);
    }
  }
}

export async function connect(port) {
  const browser = await waitFor(
    '连上 WebView2 的调试端口',
    () => chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null),
    30_000,
    250,
  );
  const page = await waitFor(
    '找到界面的页面',
    () =>
      browser
        .contexts()
        .flatMap((context) => context.pages())
        .find((candidate) => /^https?:\/\//.test(candidate.url())),
    10_000,
  );
  return { browser, page };
}

/** 等画布要的瓦片都到齐：完成数至少 `min`，没有在途和排队的，画面是最新的。返回完成数。 */
export async function tilesSettled(page, min) {
  const handle = await page.waitForFunction(
    (atLeast) => {
      const controller = window.__magpdf?.controller();
      if (!controller) return false;
      const { stats, inFlight, queued } = controller.scheduler;
      const settled = stats.completed >= atLeast && inFlight === 0 && queued === 0;
      return settled && controller.upToDate ? stats.completed : false;
    },
    min,
    { timeout: 20_000, polling: 10 },
  );
  return handle.jsonValue();
}

/** 活动文档现在的样子：版本号、选区、第 1 页的对象数。 */
export function documentState(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return {
      name: doc.snapshot.name,
      version: doc.snapshot.version,
      selection: doc.selection,
      objects: doc.snapshot.pages[0].objects.length,
    };
  });
}

/** 第 1 页在屏幕上的矩形（CSS 像素，裁到画布之内）。 */
export function pageRectOnScreen(page) {
  return page.evaluate(() => {
    const controller = window.__magpdf.controller();
    const view = controller.view;
    const rect = controller.pageLayout.pageRect(0);
    const scale = (view.zoom * 96) / 72;
    // 画页面的那块画布让开了标尺，它的左上角就是视口的原点
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    const left = Math.max(canvas.left, canvas.left + (rect.x - view.x) * scale);
    const top = Math.max(canvas.top, canvas.top + (rect.y - view.y) * scale);
    const right = Math.min(canvas.right, canvas.left + (rect.x + rect.width - view.x) * scale);
    const bottom = Math.min(canvas.bottom, canvas.top + (rect.y + rect.height - view.y) * scale);
    return { x: left, y: top, width: right - left, height: bottom - top, zoom: view.zoom };
  });
}

/**
 * 把鼠标挪到画布左上角的标尺交汇处：那里底下没有对象，不会留下悬停的高亮。
 * 等页面真的收到这一下移动再返回：`mouse.move` 返回时页面不一定处理过它，紧接着截图的话，上一个位置的
 * 悬停高亮还在图上（冒烟测试偶尔报“只能叠加内容的页画面变了”就是这样来的）。鼠标本来就停在那里时
 * 页面收不到移动事件，等一会儿就不等了。
 */
export async function parkMouse(page) {
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    const corner = { x: rect.left + 6, y: rect.top + 6 };
    window.__parked = false;
    const onMove = (event) => {
      if (Math.abs(event.clientX - corner.x) < 1 && Math.abs(event.clientY - corner.y) < 1) {
        window.__parked = true;
        window.removeEventListener('pointermove', onMove, true);
      }
    };
    window.addEventListener('pointermove', onMove, true);
    return corner;
  });
  await page.mouse.move(corner.x, corner.y);
  await page
    .waitForFunction(() => window.__parked === true, null, { timeout: 1000, polling: 5 })
    .catch(() => undefined);
}

/**
 * 在活动文档的第 1 页上挑一个对象来操作：从上往下找第一个够大、而且点它的中心点中的就是它自己的。
 * 返回对象的编号、包围盒（页面坐标，pt）、中心在屏幕上的位置、每 pt 多少 CSS 像素。
 */
export async function pickTarget(page) {
  const target = await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    const controller = window.__magpdf.controller();
    const scale = (controller.view.zoom * 96) / 72;
    const objects = doc.snapshot.pages[0].objects.filter((object) => object.pickable !== false);
    const contains = (box, x, y) =>
      x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
    for (let i = objects.length - 1; i >= 0; i--) {
      const { id, bbox } = objects[i];
      if (bbox.width * scale < 5 || bbox.height * scale < 5) continue;
      const [cx, cy] = [bbox.x + bbox.width / 2, bbox.y + bbox.height / 2];
      if (objects.slice(i + 1).some((above) => contains(above.bbox, cx, cy))) continue;
      const pageRect = controller.pageLayout.pageRect(0);
      const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
      return {
        id,
        bbox,
        scale,
        x: canvas.left + (pageRect.x + cx - controller.view.x) * scale,
        y: canvas.top + (pageRect.y + cy - controller.view.y) * scale,
      };
    }
    return null;
  });
  assert.ok(target, '第 1 页上没有找到可以拿来操作的对象');
  return target;
}

/** 等修改生效：文档到了这一版，受影响的瓦片重画完了。等不到时把当时的状态写进错误里。 */
export async function editSettled(page, version, what) {
  try {
    await page.waitForFunction(
      (expected) => {
        const state = window.__magpdf.store.getState();
        const doc = state.documents[state.activeDocumentId];
        const controller = window.__magpdf.controller();
        const { inFlight, queued } = controller.scheduler;
        return (
          doc.snapshot.version === expected && controller.upToDate && inFlight === 0 && queued === 0
        );
      },
      version,
      { timeout: 10_000, polling: 10 },
    );
  } catch (error) {
    const seen = await page.evaluate(() => {
      const controller = window.__magpdf.controller();
      const { inFlight, queued } = controller.scheduler;
      return {
        upToDate: controller.upToDate,
        inFlight,
        queued,
        notice: document.querySelector('.mg-notice-message')?.textContent ?? null,
      };
    });
    throw new Error(
      `${what}之后等不到文档的第 ${version} 版：${JSON.stringify({ ...(await documentState(page)), ...seen })}`,
      { cause: error },
    );
  }
}

/**
 * 在页面里装一个计时器：方向键（`keyPrefix` 默认 `Arrow`，整行改字的计时用 `Enter`）按下的那一刻开始，记下“文档版本号变了”（收到 doc.changed）和
 * “画面重画完了”各用了多久，以及这期间向引擎取了几块瓦片、画布收到了几块瓦片。
 * 画面在每一帧画完之后看一眼，所以重画完的时间含等下一帧的时间，和用户看到的一致。
 */
export function installEditTimer(page, keyPrefix = 'Arrow') {
  return page.evaluate((keyPrefix) => {
    const { store } = window.__magpdf;
    const timer = { samples: [], current: null };
    const version = () => {
      const state = store.getState();
      return state.documents[state.activeDocumentId]?.snapshot.version ?? -1;
    };
    const tiles = () => {
      const controller = window.__magpdf.controller();
      return {
        engine: controller.tileProvider.stats?.engineTiles ?? 0,
        canvas: controller.scheduler.stats.completed,
      };
    };
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key.startsWith(keyPrefix)) {
          timer.current = { started: performance.now(), version: version(), tiles: tiles() };
        }
      },
      true,
    );
    store.subscribe(() => {
      const current = timer.current;
      if (current && current.changed === undefined && version() > current.version) {
        current.changed = performance.now() - current.started;
      }
    });
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const current = timer.current;
      if (current?.changed !== undefined && window.__magpdf.controller()?.upToDate) {
        const now = tiles();
        timer.samples.push({
          started: current.started,
          changed: current.changed,
          repainted: performance.now() - current.started,
          engineTiles: now.engine - current.tiles.engine,
          canvasTiles: now.canvas - current.tiles.canvas,
        });
        timer.current = null;
      }
    };
    // 每一帧的回调都跑完之后再看，这时画布控制器已经画完这一帧
    const tick = () => {
      channel.port2.postMessage(0);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    window.__editTimer = timer;
  }, keyPrefix);
}

/**
 * 在页面里记下状态栏上出现过的每一条消息。状态栏的消息几秒后自己消失（界面里是 4 秒），隔一会儿看一眼的话，
 * 一闪而过的中间状态和结论都可能错过；订阅 store 就一条也不会漏。每次调用在页面里装一个新的记录。
 * 返回读记录的函数：按出现的先后，每条是 `{ text, at }`（`at` 是页面的 `performance.now()`，毫秒）；
 * 同一句话说了两次记两条。
 */
export async function watchStatus(page) {
  await page.evaluate(() => {
    const log = (window.__statusLog = []);
    let last = null;
    window.__magpdf.store.subscribe((state) => {
      const message = state.statusMessage;
      if (message && message !== last) log.push({ text: message.text, at: performance.now() });
      last = message;
    });
  });
  return () => page.evaluate(() => window.__statusLog.slice());
}

/** 一组数的中位数、P95（最近秩）和最大值，保留一位小数。 */
export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length))) - 1];
  const round = (value) => Math.round(value * 10) / 10;
  return { median: round(at(0.5)), p95: round(at(0.95)), max: round(sorted[sorted.length - 1]) };
}

// ---- 文字工具、字符面板的端到端测试（text-tool.mjs、text-style.mjs）共用的几个函数 ----

/** 问主进程一个命令（和界面发的是同一个 `invoke`）：成功时 `{ ok }`，出错时 `{ err }`，不抛异常。 */
export function invokeTry(page, command, args) {
  return page.evaluate(
    async ([command, args]) => {
      try {
        return { ok: await window.__TAURI_INTERNALS__.invoke(command, args) };
      } catch (err) {
        return { err: typeof err === 'object' ? err : { message: String(err) } };
      }
    },
    [command, args],
  );
}

/** 问引擎一个方法（经 `engine_request`，和界面发的是同一条路）：出错时抛错，错误对象放在 `error.rpc` 里。 */
export async function engineRequest(page, method, params) {
  const result = await invokeTry(page, 'engine_request', { method, params });
  if (result.err) {
    throw Object.assign(new Error(`${method}：${JSON.stringify(result.err)}`), { rpc: result.err });
  }
  return result.ok;
}

/** 同 {@link engineRequest}，出错时不抛，返回 `{ err }`（要看错误码和 `message` 的场合）。 */
export function engineTry(page, method, params) {
  return invokeTry(page, 'engine_request', { method, params });
}

/** 活动文档在引擎里的编号和各页的页编号（按标题找，标题要唯一）。 */
export async function engineDoc(page) {
  const title = await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.name;
  });
  const opened = await invokeTry(page, 'open_documents');
  assert.ok(opened.ok, `open_documents：${JSON.stringify(opened.err)}`);
  const info = opened.ok.find((doc) => doc.title === title);
  assert.ok(info, `引擎里没有“${title}”`);
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
  return {
    docId: info.docId,
    title,
    version: snapshot.version,
    pageIds: snapshot.pages.map((entry) => entry.pageId),
  };
}

/**
 * 等引擎给出一份文档第 1 页保真校验的结论（方案 2.3）：页面显示之后引擎空闲时自己会做。按标题找文档，不给标题就是
 * 打开的第一份。返回 `{ status: 'ok' | 'overlayOnly', reason }`。直接问引擎，因为界面上只有“只能叠加内容”才有表现。
 *
 * 在 Node 这边轮询：`waitForFunction` 的判断函数是 async 时，返回的 Promise 本身就算“成立”，只问一次就回来了，
 * 结论还没出来也不等。
 */
export function fidelityOfFirstPage(page, title) {
  return waitFor(
    `${title ?? '第一份文档'}第 1 页的保真校验有结论`,
    async () => {
      const opened = await invokeTry(page, 'open_documents');
      assert.ok(opened.ok, `open_documents：${JSON.stringify(opened.err)}`);
      const doc = opened.ok.find((info) => title === undefined || info.title === title);
      if (!doc) return null;
      const snapshot = await engineRequest(page, 'doc.snapshot', { docId: doc.docId });
      const { fidelity, fidelityReason } = snapshot.pages[0];
      return fidelity === 'pending' ? null : { status: fidelity, reason: fidelityReason ?? null };
    },
    20_000,
  );
}

/** 第 `index` 页上一点（页面坐标，pt，左上角为原点）在窗口里的位置（CSS 像素），和每 pt 多少 CSS 像素。 */
export function pageToScreen(page, x, y, index = 0) {
  return page.evaluate(
    ([x, y, index]) => {
      const controller = window.__magpdf.controller();
      const view = controller.view;
      const rect = controller.pageLayout.pageRect(index);
      const scale = (view.zoom * 96) / 72;
      const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
      return {
        x: canvas.left + (rect.x + x - view.x) * scale,
        y: canvas.top + (rect.y + y - view.y) * scale,
        scale,
        zoom: view.zoom,
      };
    },
    [x, y, index],
  );
}

/** 窗口里一点（CSS 像素）对应第 `index` 页上的哪里（页面坐标，pt）。 */
export function screenToPage(page, x, y, index = 0) {
  return page.evaluate(
    ([x, y, index]) => {
      const controller = window.__magpdf.controller();
      const view = controller.view;
      const rect = controller.pageLayout.pageRect(index);
      const scale = (view.zoom * 96) / 72;
      const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
      return {
        x: (x - canvas.left) / scale + view.x - rect.x,
        y: (y - canvas.top) / scale + view.y - rect.y,
      };
    },
    [x, y, index],
  );
}

/** 等画布空闲：没有要画的帧，视口里的瓦片都是最新的，没有在途和排队的。 */
export async function canvasIdle(page, timeout = 15_000) {
  await page.waitForFunction(
    () => {
      const controller = window.__magpdf?.controller();
      if (!controller) return false;
      const { inFlight, queued } = controller.scheduler;
      return controller.upToDate && inFlight === 0 && queued === 0;
    },
    null,
    { timeout, polling: 10 },
  );
}

/**
 * 把视图定到缩放 `zoom`（1 是 100%），让第 `index` 页上的 `point`（页面坐标，pt）落在画布的正中。等画布画完。
 * 页面比画布大时，用它让要测的地方露在画布里。
 */
export async function viewPageAt(page, zoom, point, index = 0) {
  await page.evaluate(
    ([zoom, point, index]) => {
      const controller = window.__magpdf.controller();
      const viewport = controller.viewport;
      const scale = (zoom * 96) / 72;
      const rect = controller.pageLayout.pageRect(index);
      controller.setView({
        zoom,
        x: rect.x + point.x - viewport.width / (2 * scale),
        y: rect.y + point.y - viewport.height / (2 * scale),
      });
    },
    [zoom, point, index],
  );
  await page.waitForFunction(
    (expected) => Math.abs(window.__magpdf.controller().view.zoom - expected) < 1e-6,
    zoom,
    { timeout: 5_000, polling: 10 },
  );
  await canvasIdle(page);
}

/**
 * 在页面里解码一张整窗口的截图（`page.screenshot({ scale: 'css' })`，一个像素对应一个 CSS 像素），量 `region`
 * （窗口里的矩形，CSS 像素）里的字迹。“有墨”是离纸白（255）至少一半的像素：取三个通道里最小的那个算覆盖度，
 * 所以黑字、红字、蓝字都一样量。PNG 交给页面自己解码，不另装图像库。
 * 页面上本来就有别的字时，把加字之前的整窗口截图交给 `options.base`：量的是两张图的差（新加出来的那部分字迹）。
 * 返回（坐标都是窗口里的，`right`、`bottom` 是最后一个有墨的像素之后的那条线）：
 *   ink        有墨像素的包围盒 `{ left, top, right, bottom, count }`，一个也没有是 null
 *   stemBottom 最左边三列里最低的墨点之后的那条线：第一个字是 H 一类有竖笔的字母时就是基线
 *   centroid   按覆盖度加权的重心 `{ x, y }`：比包围盒的边准到亚像素，两张图里同一段字比位置用它
 *   mass       覆盖度的总和：字变粗、变大它就变大
 *   red        偏红（红 > 150、绿蓝 < 100）的像素个数
 *   slant      字迹上三分之一和下三分之一的重心横坐标之差：斜体是正的，正体接近 0
 */
export function analyzeShot(page, png, region, options = {}) {
  return page.evaluate(
    async ({ base64, baseBase64, region, options }) => {
      const decode = async (text) => {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return { bitmap, context };
      };
      const { bitmap, context } = await decode(base64);
      const left = Math.max(0, Math.floor(region.x));
      const top = Math.max(0, Math.floor(region.y));
      const right = Math.min(bitmap.width, Math.ceil(region.x + region.width));
      const bottom = Math.min(bitmap.height, Math.ceil(region.y + region.height));
      const width = right - left;
      const height = bottom - top;
      if (width <= 0 || height <= 0) {
        return { ink: null, stemBottom: null, centroid: null, mass: 0, red: 0, slant: 0 };
      }
      const { data } = context.getImageData(left, top, width, height);
      const base = baseBase64
        ? (await decode(baseBase64)).context.getImageData(left, top, width, height).data
        : null;
      const inkAt = options.inkAt ?? 0.5;
      const coverage = new Float32Array(width * height);
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -1;
      let y1 = -1;
      let count = 0;
      let mass = 0;
      let sumX = 0;
      let sumY = 0;
      let red = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          let cover = 1 - Math.min(data[i], data[i + 1], data[i + 2]) / 255;
          if (base) {
            cover = Math.abs(cover - (1 - Math.min(base[i], base[i + 1], base[i + 2]) / 255));
          }
          coverage[y * width + x] = cover;
          if (data[i] > 150 && data[i + 1] < 100 && data[i + 2] < 100) red++;
          mass += cover;
          sumX += cover * (x + 0.5);
          sumY += cover * (y + 0.5);
          if (cover >= inkAt) {
            count++;
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            if (y > y1) y1 = y;
          }
        }
      }
      if (count === 0) {
        return { ink: null, stemBottom: null, centroid: null, mass, red, slant: 0 };
      }
      let stemBottom = y0;
      for (let x = x0; x < Math.min(width, x0 + 3); x++) {
        for (let y = height - 1; y >= 0; y--) {
          if (coverage[y * width + x] >= inkAt) {
            if (y + 1 > stemBottom) stemBottom = y + 1;
            break;
          }
        }
      }
      const third = (y1 + 1 - y0) / 3;
      const part = (from, to) => {
        let weight = 0;
        let sum = 0;
        for (let y = Math.max(0, Math.floor(from)); y < Math.min(height, Math.ceil(to)); y++) {
          for (let x = 0; x < width; x++) {
            const cover = coverage[y * width + x];
            weight += cover;
            sum += cover * (x + 0.5);
          }
        }
        return weight > 0 ? sum / weight : 0;
      };
      return {
        ink: { left: left + x0, top: top + y0, right: left + x1 + 1, bottom: top + y1 + 1, count },
        stemBottom: top + stemBottom,
        centroid: { x: left + sumX / mass, y: top + sumY / mass },
        mass,
        red,
        slant: part(y0, y0 + third) - part(y1 + 1 - third, y1 + 1),
      };
    },
    {
      base64: png.toString('base64'),
      baseBase64: options.base ? options.base.toString('base64') : null,
      region,
      options: { inkAt: options.inkAt },
    },
  );
}

/**
 * 同 `watchStatus`，每条多记一个 `tone`（平常的结果是 null，要注意的是 `'warning'`，界面上是黄字）。
 * 每次调用在页面里装一个新的记录，返回读记录的函数：按出现的先后，每条 `{ text, tone, at }`。
 */
export async function watchStatusTones(page) {
  await page.evaluate(() => {
    const log = (window.__statusToneLog = []);
    let last = null;
    window.__magpdf.store.subscribe((state) => {
      const message = state.statusMessage;
      if (message && message !== last) {
        log.push({ text: message.text, tone: message.tone ?? null, at: performance.now() });
      }
      last = message;
    });
  });
  return () => page.evaluate(() => window.__statusToneLog.slice());
}

/** 一份矢量 PDF：每页一样大（`size`，mm），`contents` 是各页的内容流（不用资源）。返回按 latin1 写出去的字符串。 */
export function vectorPdf(size, contents) {
  const points = (mm) => ((mm * 72) / 25.4).toFixed(3);
  const box = `[0 0 ${points(size.width)} ${points(size.height)}]`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${contents.map((_, i) => `${3 + 2 * i} 0 R`).join(' ')}] /Count ${contents.length} >>`,
  ];
  contents.forEach((content, i) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Contents ${4 + 2 * i} 0 R /Resources << >> >>`,
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    );
  });
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => {
    const at = Buffer.byteLength(out);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

/** 一张 PNG 里红、绿、蓝、深色的像素各占多少。 */
export function colorShares(page, png) {
  return page.evaluate(async (png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const found = { red: 0, green: 0, blue: 0, dark: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      // 只要偏向一种颜色就算：抗锯齿的淡红边也不能漏
      if (r - Math.max(g, b) > 24) found.red += 1;
      else if (g - Math.max(r, b) > 24) found.green += 1;
      else if (b - Math.max(r, g) > 24) found.blue += 1;
      else if (r + g + b < 3 * 100) found.dark += 1;
    }
    const total = data.length / 4;
    return Object.fromEntries(Object.entries(found).map(([key, n]) => [key, n / total]));
  }, png);
}

/** 活动文档第 1 页在引擎里渲染的缩略图里各种颜色占多少。 */
export async function pageColors(page) {
  const doc = await engineDoc(page);
  const thumb = await engineRequest(page, 'render.thumbnail', {
    docId: doc.docId,
    pageId: doc.pageIds[0],
    width: 800,
    height: 800,
  });
  return colorShares(page, thumb.png);
}

/** 点菜单栏里 `menu` 这一栏的 `label` 这一项。 */
export async function clickMenu(page, menu, label) {
  await page.locator('.mg-menubar .mg-menu', { hasText: menu }).click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: label }),
    })
    .click();
}
