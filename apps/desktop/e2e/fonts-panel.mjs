/**
 * 字体面板（方案 8.5，《用户手册》“字体面板”一节）：在真的桌面程序里，把界面（FontsPanel、useDocumentFonts、窗口菜单和
 * 图标条两个入口、工作区布局）和引擎（`font.document`）连起来跑一遍。
 *
 * 分几次起程序（每次一份新的数据目录，布局是默认的）：
 *   A 不带文档：窗口 > 字体、图标条的按钮两个入口，货代单证、基础两个工作区里面板落在哪、空状态、再点不重复开、
 *     重置布局、旧布局（存过、没有字体面板）照样能用
 *   B 语料库的一批文件：每份等查完，面板上每一行的名字、状态、页码和引擎的 `font.document` 逐项对照；缺失的样子；
 *     只能添加内容的页；窄面板（窗口缩到 1024×700、右侧面板拖到最窄）
 *   C 300 页的报告：进度、用时、扫描的顺序（从当前页所在的那一批开始）、页码范围；改一处之后只重查改过的页、旧行不闪
 *   D 新建的 8 页空白文档：没有字体、用文字工具新建选了字体的文字、撤销重做、旧的行不闪掉、点一行翻页（鼠标、键盘）、
 *     标签页被盖住时不查、删页和插入空白页之后的页码
 *   E color-devicergb.pdf：选中原有文字换成宋体，字体面板跟着变，撤销重做
 *   F 来回切换几份文档（不串、回来很快、连着快速切）、新建的、模拟文档、全部关掉
 *   G 一份文档里很多款字体（40 款）：和引擎一致、排序、列表自己滚动
 *   H 识别过的页（要本机的 OCR 模型 `models/`）：识别面板盖住字体面板、写进文字层之后字体列表多出来的那一款
 *   I 引擎重启：查到一半面板被盖住；引擎被强制结束之后面板怎样；读不出来的样子（在传输层模拟引擎报错）和重试
 *   J 引擎在处理字体请求的当口被结束（点开面板、第一批发出去的同一刻）：在途的一批、面板的反应、要不要点“重试”
 *
 * 程序的行为和任务书、用户手册不一致时，那条断言照期望写：不过的记进“发现的问题”，脚本接着往下走，
 * 最后统一打印，并以非零退出码结束；脚本自己的步骤出了错（找不到元素、等不到状态）记进“步骤失败”，一样接着走。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/fonts-panel.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_ONLY      只跑哪几次（字母，逗号隔开，如 A,B），调试脚本用；平常不设
 *
 * 结果打印成一行 JSON（各步实际看到的文字、数值、用时），截图存到 tests/out/e2e/fonts-panel-*.png。
 * 测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  connect,
  editSettled,
  engineDoc,
  engineRequest,
  enginePid,
  engineTry,
  isRunning,
  launchApp,
  pageToScreen,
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
const work = mkdtempSync(join(tmpdir(), 'magpdf-fonts-panel-e2e-'));
const only = (process.env.MAGPDF_E2E_ONLY ?? '').split(',').filter(Boolean);

/** 字体面板的根 */
const FONTS = '.mg-fonts-panel';
/** 多行编辑框 */
const BOX = 'textarea.mg-canvas-text-edit.mg-canvas-text-box';
/** 字符面板的根 */
const CHAR = '.mg-character-panel';

/** 五种状态的标签、悬停说明（任务书“面板长什么样”里的原话） */
const STATE_LABEL = {
  embedded: '已嵌入',
  subset: '已嵌入（子集）',
  standard: '未嵌入 · 标准字体',
  system: '未嵌入 · 电脑上有',
  missing: '缺失',
};
const STATE_TITLE = {
  embedded: '字体在文档里，换一台电脑也是这个样子。',
  subset: '文档里只有用到的那些字；用这款字体改字、加字时，没有的字会换一款字体。',
  standard: '文档里没有带这款字体，阅读器都自带相近的字体，显示基本一致。',
  system: '文档里没有带这款字体，现在用的是这台电脑上的；别的电脑上没有的话显示会不一样。',
  missing:
    '文档里没有带这款字体，这台电脑上也没有，现在显示用的是替代字体，打印出来、别人打开时可能不一样。',
};
const NOTICE_ONE =
  '有 1 款字体缺失：显示用的是替代字体。要让别的电脑上看到的一样，需要在这台电脑上装上这款字体，或者让发文件的人把字体嵌进去。';
const UNNAMED = '没有名字的字体（Type3）';
const NO_FONTS = '这份文档里没有用到字体';
const NO_DOCUMENT = '没有打开的文档';
const UNAVAILABLE =
  '这份文档不是引擎打开的，看不到字体。打开 PDF 文件之后，这里会列出它用到的字体。';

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
function expectThat(step, ok, expected, observed) {
  if (ok) return true;
  findings.push({ step, expected, observed });
  console.log(
    `发现的问题 [${step}]：期望 ${expected}；实际 ${typeof observed === 'string' ? observed : JSON.stringify(observed)}`,
  );
  return false;
}

function describeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n').slice(0, 6).join(' | ');
}

/** 跑一个步骤：出错记进“步骤失败”，截一张图，接着往下走。 */
async function step(name, page, body) {
  const started = Date.now();
  try {
    await body();
  } catch (error) {
    failures.push({ step: name, error: describeError(error) });
    console.log(`步骤失败 [${name}]：${describeError(error).split(' | ')[0]}`);
    await page
      .screenshot({ path: join(shots, `fonts-panel-failure-${name.split(' ')[0]}.png`) })
      .catch(() => undefined);
    // 把可能还开着的编辑框、下拉、菜单关掉，免得拖累后面的步骤
    await page.keyboard.press('Escape').catch(() => undefined);
  }
  summary.steps[name] = Number(((Date.now() - started) / 1000).toFixed(1));
}

// ---------- 起程序、停程序 ----------

/**
 * 在页面里记下界面发给引擎的每一个 `font.document`（只记界面自己的：脚本直接问引擎走的是另一条路，不记）：
 * 什么时候发的、问了哪些页、用了多久、成没成。会话收到的是同一个传输对象，换掉它的 `request` 就能截到。
 */
async function logFontRequests(page) {
  await page.evaluate(() => {
    const transport = window.__magpdfTransport;
    if (!transport || transport.__fontsLogged) return;
    transport.__fontsLogged = true;
    const original = transport.request.bind(transport);
    const calls = (window.__fontCalls = []);
    transport.request = (method, params) => {
      if (method !== 'font.document') return original(method, params);
      const call = { at: performance.now(), docId: params.docId, ids: [...params.pageIds] };
      calls.push(call);
      return original(method, params).then(
        (result) => {
          call.ms = performance.now() - call.at;
          return result;
        },
        (error) => {
          call.ms = performance.now() - call.at;
          call.error = String(error?.message ?? JSON.stringify(error));
          throw error;
        },
      );
    };
  });
}

const fontCalls = (page) =>
  page.evaluate(() => (window.__fontCalls ?? []).map((call) => ({ ...call })));

/**
 * 在页面里记下字体面板每一次画面上的变化（MutationObserver，每次 DOM 变了就看一眼面板，和上一次不一样就记一条）：
 * 种类、汇总那一行的字、进度、列表里每一行的名字和状态。抓“旧的行不闪掉”“换文档不串”这类一闪而过的东西用。
 * 面板被盖住（标签页没显示）时没有面板，记成 `absent`。
 */
async function watchPanel(page) {
  await page.evaluate((root) => {
    window.__fontsWatch?.observer.disconnect();
    const log = [];
    const snap = () => {
      const panel = document.querySelector(root);
      if (!panel)
        return { kind: 'absent', text: null, now: null, max: null, labels: [], states: [] };
      const rows = [...panel.querySelectorAll('ul.mg-fonts-list > li.mg-fonts-item > button')];
      const scanning = panel.querySelector('div.mg-fonts-summary.is-scanning');
      const done = panel.querySelector('div.mg-fonts-summary.is-done');
      const empty = panel.querySelector('p.mg-empty');
      const bar = panel.querySelector('.mg-fonts-progress');
      const kind = panel.querySelector('div.mg-fonts-failed')
        ? 'failed'
        : scanning
          ? 'scanning'
          : done
            ? 'done'
            : empty?.classList.contains('mg-fonts-unavailable')
              ? 'unavailable'
              : empty?.classList.contains('mg-fonts-none')
                ? 'none'
                : empty
                  ? 'noDocument'
                  : 'unknown';
      return {
        kind,
        text:
          (scanning ?? done)?.querySelector('.mg-fonts-summary-text')?.textContent ??
          empty?.textContent ??
          null,
        now: bar ? Number(bar.getAttribute('aria-valuenow')) : null,
        max: bar ? Number(bar.getAttribute('aria-valuemax')) : null,
        labels: rows.map((row) => row.querySelector('.mg-fonts-name')?.textContent ?? ''),
        states: rows.map((row) => row.dataset.state ?? ''),
      };
    };
    let last = '';
    const record = () => {
      const entry = snap();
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
      attributeFilter: ['class', 'aria-valuenow', 'aria-valuemax', 'title'],
    });
    record();
    window.__fontsWatch = { log, observer, record };
  }, FONTS);
}

/** 到现在为止记下的面板变化（`from` 是开始的序号）。 */
function panelLog(page, from = 0) {
  return page.evaluate((from) => {
    window.__fontsWatch.record();
    return window.__fontsWatch.log.slice(from);
  }, from);
}

/** 现在记到第几条了（之后用 `panelLog(page, mark)` 取这之后的）。 */
function panelMark(page) {
  return page.evaluate(() => {
    window.__fontsWatch.record();
    return window.__fontsWatch.log.length;
  });
}

/** 页面里现在的时钟（毫秒），和 `panelLog`、`fontCalls` 里的时间同一个。 */
const pageNow = (page) => page.evaluate(() => performance.now());

/** 起一个程序，连上，返回 `{ app, browser, page, scratch, problems }`。 */
async function start(files, options = {}) {
  const launched = await launchApp(appBin, files, options);
  const { browser, page } = await connect(launched.port);
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`控制台报错：${message.text().slice(0, 200)}`);
  });
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await logFontRequests(page);
  await watchPanel(page);
  return { ...launched, browser, page, problems };
}

/** `expectedProblems` 为真时（故意杀引擎的会话）页面里的报错只记下来，不算问题。 */
async function stop(run, name, { expectedProblems = false } = {}) {
  if (run.problems.length > 0) observe(`${name}-页面报错`, run.problems.slice(0, 5));
  if (!expectedProblems) {
    expectThat(
      `${name} 页面报错`,
      run.problems.length === 0,
      '整个会话里页面没有抛异常、控制台没有报错',
      run.problems.slice(0, 5),
    );
  }
  await run.browser?.close().catch(() => undefined);
  if (isRunning(run.app.pid)) run.app.kill();
  await sleep(500);
  await cleanUp(run.scratch);
}

/** 复制一份测试用的 PDF 到临时目录（不动仓库里的）。`from` 是仓库根目录下的路径。 */
function copyFile(from) {
  const dest = join(work, basename(from));
  copyFileSync(join(repo, from), dest);
  return dest;
}
const corpus = (name) => copyFile(`tests/corpus/synthetic/${name}`);
const sample = (name) => copyFile(`tests/corpus/synthetic-text/samples/${name}`);

// ---------- 读界面、引擎的状态 ----------

/** 现在的工具、新建文字的样式、活动文档的版本、选区、当前页、页数。 */
function uiState(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return {
      tool: state.activeTool,
      newTextFont: state.textFont,
      version: doc?.snapshot.version ?? null,
      name: doc?.snapshot.name ?? null,
      selection: doc?.selection ?? [],
      currentPage: doc?.currentPage ?? null,
      pages: doc?.snapshot.pages.length ?? 0,
      documents: state.documentOrder.length,
    };
  });
}

/** 活动文档里一个对象（任何一页）：编号、页序号、包围盒、组件（有的话）。 */
function objectById(page, id) {
  return page.evaluate((id) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    for (let index = 0; index < doc.snapshot.pages.length; index++) {
      const o = doc.snapshot.pages[index].objects.find((x) => x.id === id);
      if (o) {
        return {
          id: o.id,
          page: index,
          type: o.type,
          bbox: o.bbox,
          kind: o.component?.kind ?? null,
          font: o.component?.values?.extra?.font ?? null,
        };
      }
    }
    return null;
  }, id);
}

/** 用编号选中对象（和点它一样，面板读的是选区）。 */
function selectObjects(page, ids) {
  return page.evaluate((ids) => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, ids);
  }, ids);
}

/** 某一页上原有的文字对象（不是文本组件）：编号、包围盒。 */
function originalTexts(page, index = 0) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[index].objects
      .filter((o) => o.type === 'text' && !o.component)
      .map((o) => ({ id: o.id, bbox: o.bbox, pickable: o.pickable !== false }));
  }, index);
}

/** 引擎读出来的一段原有文字：`{ content, font, size, editable, reason? }`。 */
async function engineText(page, uiId) {
  const { docId } = await engineDoc(page);
  const [detail] = await engineRequest(page, 'obj.get', {
    docId,
    ids: [Number(String(uiId).split('-')[1])],
    detail: 'text',
  });
  return detail.text;
}

/** 让焦点离开输入框（Ctrl+Z 才会撤销文档，不是撤销输入框里的字）。 */
function blurFocus(page) {
  return page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
}

/** 撤销 / 重做一次，等文档到下一版。 */
async function undoRedo(page, key, what) {
  const version = (await uiState(page)).version;
  await blurFocus(page);
  await page.keyboard.press(key);
  await editSettled(page, version + 1, what);
}

// ---------- 面板的样子 ----------

/** 读字体面板现在的样子（没有面板返回 null）。 */
function panelState(page) {
  return page.evaluate((rootSelector) => {
    const panels = document.querySelectorAll(rootSelector);
    const root = panels[0];
    if (!root) return null;
    const rect = (element) => {
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
        right: Math.round(r.right),
        bottom: Math.round(r.bottom),
      };
    };
    const text = (element) => element?.textContent?.trim() ?? null;
    const empty = root.querySelector('p.mg-empty');
    const scanning = root.querySelector('div.mg-fonts-summary.is-scanning');
    const done = root.querySelector('div.mg-fonts-summary.is-done');
    const failed = root.querySelector('div.mg-fonts-failed');
    const kind = failed
      ? 'failed'
      : scanning
        ? 'scanning'
        : done
          ? 'done'
          : empty?.classList.contains('mg-fonts-unavailable')
            ? 'unavailable'
            : empty?.classList.contains('mg-fonts-none')
              ? 'none'
              : empty
                ? 'noDocument'
                : 'unknown';
    const summary = scanning ?? done;
    const summaryText = summary?.querySelector('.mg-fonts-summary-text') ?? null;
    const missing = root.querySelector('.mg-fonts-summary-missing');
    const bar = root.querySelector('.mg-fonts-progress');
    const list = root.querySelector('ul.mg-fonts-list');
    const notice = root.querySelector('div.mg-fonts-notice');
    const retry = root.querySelector('button.mg-fonts-retry');
    const rows = [
      ...root.querySelectorAll('ul.mg-fonts-list > li.mg-fonts-item > button.mg-fonts-row'),
    ].map((row) => {
      const name = row.querySelector('.mg-fonts-name');
      const state = row.querySelector('.mg-fonts-state');
      const usage = row.querySelector('.mg-fonts-usage');
      const rowRect = row.getBoundingClientRect();
      const stateRect = state.getBoundingClientRect();
      return {
        state: row.dataset.state,
        selected: row.classList.contains('is-selected'),
        current: row.getAttribute('aria-current'),
        name: name.textContent,
        nameTitle: name.getAttribute('title'),
        nameClipped: name.scrollWidth > name.clientWidth,
        nameWidth: Math.round(name.getBoundingClientRect().width),
        stateText: state.textContent,
        stateTitle: state.getAttribute('title'),
        stateIcon: state.querySelector('svg') !== null,
        stateColor: getComputedStyle(state).color,
        stateInside:
          stateRect.width > 0 &&
          stateRect.left >= rowRect.left - 0.5 &&
          stateRect.right <= rowRect.right + 0.5,
        usage: usage.textContent,
        usageClipped: usage.scrollWidth > usage.clientWidth,
        height: Math.round(rowRect.height),
        tag: row.tagName,
        tabIndex: row.tabIndex,
      };
    });
    return {
      panels: panels.length,
      kind,
      text: text(summaryText) ?? text(empty),
      missingText: text(missing),
      missingColor: missing ? getComputedStyle(missing).color : null,
      summaryColor: summaryText ? getComputedStyle(summaryText).color : null,
      missingSameLine:
        missing && summaryText ? Math.abs(rect(missing).y - rect(summaryText).y) < 4 : null,
      summaryRect: rect(summary),
      summaryRole: summary?.getAttribute('role') ?? null,
      progress: bar
        ? {
            now: Number(bar.getAttribute('aria-valuenow')),
            max: Number(bar.getAttribute('aria-valuemax')),
            label: bar.getAttribute('aria-label'),
          }
        : null,
      failed: failed
        ? {
            text: text(failed.querySelector('.mg-fonts-failed-text')),
            title: failed.querySelector('.mg-fonts-failed-text')?.getAttribute('title') ?? null,
            role: failed.getAttribute('role'),
            retry: retry ? text(retry) : null,
          }
        : null,
      list: list
        ? {
            rect: rect(list),
            clientHeight: list.clientHeight,
            scrollHeight: list.scrollHeight,
            clientWidth: list.clientWidth,
            scrollWidth: list.scrollWidth,
            label: list.getAttribute('aria-label'),
          }
        : null,
      notice: notice
        ? {
            text: text(notice),
            role: notice.getAttribute('role'),
            rect: rect(notice),
            icon: notice.querySelector('svg') !== null,
          }
        : null,
      body: rect(root.querySelector('.mg-panel-body')),
      rows,
    };
  }, FONTS);
}

/** 等面板进入某种样子，返回那一刻的样子。 */
function waitPanel(page, what, predicate, timeout = 20_000) {
  return waitFor(
    what,
    async () => {
      const state = await panelState(page);
      return state && predicate(state) ? state : null;
    },
    timeout,
    25,
  );
}

const FINISHED = new Set(['done', 'none', 'failed', 'unavailable']);

/** 等面板查完（或者出了结论：没有字体、读不出来、模拟文档）。 */
function waitDone(page, timeout = 30_000) {
  return waitPanel(page, '字体面板查完', (s) => FINISHED.has(s.kind), timeout);
}

/** 一行的（状态、名字、状态标签、页码），拿来逐行比。 */
const rowTuple = (row) => [row.state, row.name, row.stateText, row.usage];

/** 面板里每一行的简写，写进“实际”里。 */
const brief = (state) =>
  state && {
    kind: state.kind,
    text: state.text,
    missing: state.missingText,
    rows: state.rows.map((row) => rowTuple(row).join(' | ')),
  };

/** 图标条里现在有哪些按钮。 */
const stripButtons = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.mg-strip-btn')].map((b) => b.getAttribute('aria-label')),
  );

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

/** 窗口菜单里各项的字。 */
async function windowMenuLabels(page) {
  await page
    .locator('.mg-menubar .mg-menu')
    .filter({ hasText: /^窗口$/ })
    .click();
  const labels = await page
    .locator('.mg-menu-popup .mg-menu-item .mg-menu-label')
    .allTextContents();
  await page.keyboard.press('Escape');
  return labels;
}

/**
 * 刚打开面板时用：字体标签滚到看得见要等一两帧（程序等“还有几个标签”的下拉按钮出现、标签栏窄了之后再滚一次），
 * 所以等到它整个露出来再量；1.5 秒还没露全就照当时的样子量，由后面的断言去报。
 */
async function dockSettled(page) {
  const deadline = Date.now() + 1_500;
  for (;;) {
    const dock = await dockInfo(page);
    const fonts = dock?.tabs.find((t) => t.text === '字体');
    if ((fonts && fonts.visible >= 0.99) || Date.now() > deadline) return dock;
    await sleep(50);
  }
}

/**
 * 字体标签在哪个停靠组里：组里各个标签（名字、是不是当前的）、组的位置和大小、字体标签露出来多少
 * （标签挤不下时 dockview 把它们放进一个横向滚动的容器，露不全的会被切掉）、溢出菜单里写的数。
 */
function dockInfo(page, title = '字体') {
  return page.evaluate((title) => {
    const tab = [...document.querySelectorAll('.dv-tab')].find(
      (t) => t.textContent.trim() === title,
    );
    if (!tab) return null;
    const group = tab.closest('.dv-groupview');
    const box = (element) => {
      const r = element.getBoundingClientRect();
      return {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
        right: Math.round(r.right),
        bottom: Math.round(r.bottom),
      };
    };
    const scrollable = group.querySelector('.dv-scrollable');
    const clip = box(scrollable);
    const visibleOf = (t) => {
      const r = t.getBoundingClientRect();
      const left = Math.max(r.left, clip.x);
      const right = Math.min(r.right, clip.right);
      return Math.max(0, right - left) / r.width;
    };
    return {
      group: box(group),
      tabs: [...group.querySelectorAll('.dv-tab')].map((t) => ({
        text: t.textContent.trim(),
        active: t.classList.contains('dv-active-tab'),
        visible: Number(visibleOf(t).toFixed(2)),
      })),
      overflow: group.querySelector('.dv-tabs-overflow-dropdown-root span')?.textContent ?? null,
      tabsClip: clip,
    };
  }, title);
}

/** 切到一个标签页（点它）。同一个组里的别的标签就被盖住了。 */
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

/** 截图：整个窗口，或者一块（窗口里的矩形，CSS 像素）。 */
async function shot(page, name, clip = null) {
  await page.screenshot({
    path: join(shots, `fonts-panel-${name}.png`),
    ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height } } : {}),
  });
}

/** 字体面板所在的停靠组的矩形（拿来截图）。 */
async function dockClip(page) {
  return (await dockInfo(page))?.group ?? null;
}

// ---------- 和引擎对照 ----------

/** 面板上写的名字：族名在前、PDF 里的名字在括号里；没有名字的写专门的一句。 */
function labelOf(font) {
  if (font.name === '') return UNNAMED;
  if (font.family && font.family !== font.name) return `${font.family}（${font.name}）`;
  return font.name;
}

/** 页码的写法（页序号从 0 起）：连续的页并成一段，超过 6 段写前 6 段加“等 n 页”。 */
function usageText(indexes) {
  const sorted = [...new Set(indexes)].sort((a, b) => a - b);
  const segments = [];
  for (let at = 0; at < sorted.length;) {
    let end = at;
    while (sorted[end + 1] === sorted[end] + 1) end++;
    const first = sorted[at] + 1;
    const last = sorted[end] + 1;
    segments.push(end > at ? `${first}–${last}` : String(first));
    at = end + 1;
  }
  if (segments.length > 6) return `第 ${segments.slice(0, 6).join('、')} 等 ${sorted.length} 页`;
  return `第 ${segments.join('、')} 页`;
}

/** 直接问引擎活动文档每一页的字体（一次最多 100 页，按页序分批问）：`pages[i]` 是第 i 页（页序号）的字体。 */
async function engineFonts(page) {
  const info = await engineDoc(page);
  const pages = [];
  for (let at = 0; at < info.pageIds.length; at += 100) {
    const ids = info.pageIds.slice(at, at + 100);
    const result = await engineRequest(page, 'font.document', { docId: info.docId, pageIds: ids });
    assert.equal(result.pages.length, ids.length, '返回的页数和问的页数一样');
    result.pages.forEach((entry, i) => {
      assert.equal(entry.pageId, ids[i], '返回的页和问的页一一对应、顺序相同');
      pages[at + i] = entry.fonts;
    });
  }
  return { info, pages };
}

/** 各页的结果按（状态，名字）合并成一款一行：页码、个数合起来。还没排序。 */
function mergeEngine(pages) {
  const rows = new Map();
  pages.forEach((fonts, index) => {
    for (const font of fonts) {
      const key = `${font.state}:${font.name}`;
      let row = rows.get(key);
      if (!row) {
        row = { key, name: font.name, family: font.family, state: font.state, pages: [], uses: 0 };
        rows.set(key, row);
      }
      row.family ??= font.family;
      if (!row.pages.includes(index)) row.pages.push(index);
      row.uses += font.uses;
    }
  });
  return [...rows.values()].map((row) => ({
    ...row,
    label: labelOf(row),
    usage: usageText(row.pages),
    stateText: STATE_LABEL[row.state],
  }));
}

/**
 * 排序：缺失、电脑上有、标准字体、子集、已嵌入；同一组按显示的名字排（简体中文的排序规则）。
 * 比较放在页面里做，和界面用的是同一套排序规则。
 */
function sortRows(page, rows) {
  return page.evaluate((rows) => {
    const ORDER = { missing: 0, system: 1, standard: 2, subset: 3, embedded: 4 };
    return rows
      .slice()
      .sort(
        (a, b) =>
          ORDER[a.state] - ORDER[b.state] ||
          a.label.localeCompare(b.label, 'zh-CN') ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      );
  }, rows);
}

/** 引擎那边活动文档现在应当列出的行（已排好序）。 */
async function expectedRows(page) {
  const { info, pages } = await engineFonts(page);
  return { info, pages, rows: await sortRows(page, mergeEngine(pages)) };
}

/**
 * 核对面板的内容（汇总一行、每一行、缺失的说明），`state` 是面板现在的样子，`expected` 是引擎那边应当有的行。
 * 只核对内容，不核对时间。
 */
function checkContent(label, state, expected) {
  const missing = expected.filter((row) => row.state === 'missing').length;
  if (expected.length === 0) {
    expectThat(label, state.kind === 'none', `没有字体：面板写“${NO_FONTS}”`, brief(state));
    expectThat(label, state.text === NO_FONTS, `面板上的字是“${NO_FONTS}”`, state.text);
    return;
  }
  expectThat(label, state.kind === 'done', '查完之后是“共 n 款字体”那一行', brief(state));
  expectThat(
    label,
    state.text === `共 ${expected.length} 款字体`,
    `汇总写“共 ${expected.length} 款字体”`,
    state.text,
  );
  expectThat(
    label,
    state.summaryRole === 'status',
    '汇总那一行是 role=status（读屏会念）',
    state.summaryRole,
  );
  expectThat(
    label,
    state.missingText === (missing > 0 ? `，${missing} 款缺失` : null),
    missing > 0 ? `汇总行里有“，${missing} 款缺失”` : '没有缺失的字体：汇总行里没有“款缺失”',
    state.missingText,
  );
  if (missing > 0) {
    // 同一个版式问题每次有缺失的文档都会碰到：只记第一次，后面的次数记在 observed 里
    if (state.missingSameLine === true || !summary.sameLineReported) {
      expectThat(label, state.missingSameLine === true, '“，n 款缺失”和“共 n 款字体”在同一行', {
        text: state.text,
        missing: state.missingText,
        sameLine: state.missingSameLine,
      });
      if (state.missingSameLine !== true) summary.sameLineReported = true;
    }
    if (state.missingSameLine !== true) {
      summary.observed.sameLineBroken = (summary.observed.sameLineBroken ?? 0) + 1;
    }
    expectThat(
      label,
      state.missingColor !== state.summaryColor,
      '“款缺失”用警告色（和汇总行别的字颜色不同）',
      { missing: state.missingColor, summary: state.summaryColor },
    );
  }
  expectThat(
    label,
    state.list?.label === '文档里用到的字体',
    '列表有名字“文档里用到的字体”（读屏用）',
    state.list?.label,
  );
  for (const [index, row] of state.rows.entries()) {
    const wanted = expected[index];
    expectThat(
      `${label} ${row.name}`,
      row.nameTitle === (wanted?.label ?? row.name) && row.tag === 'BUTTON' && row.tabIndex === 0,
      '名字的 title 是全名；一行是一个能用 Tab 到的按钮',
      { title: row.nameTitle, tag: row.tag, tabIndex: row.tabIndex },
    );
    expectThat(
      `${label} ${row.name}`,
      row.stateTitle === STATE_TITLE[row.state],
      `状态标签的 title 是“${STATE_TITLE[row.state]}”`,
      row.stateTitle,
    );
    expectThat(
      `${label} ${row.name}`,
      row.stateIcon === (row.state === 'missing'),
      row.state === 'missing' ? '缺失的标签带警告图标' : '只有缺失的标签带警告图标',
      { state: row.state, icon: row.stateIcon },
    );
  }
  const warn = state.rows.find((row) => row.state === 'missing');
  const calm = state.rows.find((row) => row.state !== 'missing');
  if (warn && calm) {
    expectThat(
      label,
      warn.stateColor !== calm.stateColor,
      '缺失的标签用警告色（和别的标签颜色不同）',
      { missing: warn.stateColor, other: calm.stateColor },
    );
  }
  if (missing > 0) {
    expectThat(
      label,
      state.rows[0]?.state === 'missing',
      '缺失的排在最前',
      state.rows.map((row) => row.state),
    );
    const wantedNotice =
      missing === 1
        ? NOTICE_ONE
        : `有 ${missing} 款字体缺失：显示用的是替代字体。要让别的电脑上看到的一样，需要在这台电脑上装上这几款字体，或者让发文件的人把字体嵌进去。`;
    expectThat(
      label,
      state.notice?.text === wantedNotice && state.notice.role === 'note' && state.notice.icon,
      '列表下面有缺失的说明（role=note、带警告图标）',
      state.notice,
    );
    expectThat(
      label,
      state.notice !== null &&
        state.list !== null &&
        state.notice.rect.y >= state.list.rect.bottom - 1,
      '缺失的说明在列表下面',
      { notice: state.notice?.rect, list: state.list?.rect },
    );
  } else {
    expectThat(label, state.notice === null, '没有缺失的字体：没有说明那一段', state.notice);
  }
}

/**
 * 等面板和引擎说的对上（每一行的状态、名字、状态标签、页码，顺序也要对），再核对内容。
 * 返回 `{ state, expected, ms }`，`ms` 是从调用到对上用了多久。
 */
async function checkPanel(label, page, { timeout = 20_000 } = {}) {
  const { info, pages, rows } = await expectedRows(page);
  const want = rows.map((row) => [row.state, row.label, row.stateText, row.usage]);
  const matches = (s) =>
    (s.kind === 'done' || s.kind === 'none') &&
    JSON.stringify(s.rows.map(rowTuple)) === JSON.stringify(want);
  const started = Date.now();
  let state;
  try {
    state = await waitPanel(page, `${label}：面板和引擎的结果对上`, matches, timeout);
  } catch {
    state = await panelState(page);
  }
  const ms = Date.now() - started;
  const same = Boolean(state) && matches(state);
  expectThat(
    label,
    same,
    '面板每一行（名字、状态标签、页码）和 font.document 的结果逐项相同，顺序是缺失、电脑上有、标准字体、子集、已嵌入',
    { panel: brief(state), engine: want.map((tuple) => tuple.join(' | ')) },
  );
  if (state) checkContent(label, state, rows);
  return { info, pages, expected: rows, state, ms };
}

/** 面板只有一个（别的入口再点不会多开一个）。 */
const panelCount = (page) => page.locator(FONTS).count();

// ---------- 文档、文字 ----------

/** 把这份文档设成活动文档（用编号，不依赖标签页露不露得出来），等它成了当前文档。 */
async function activateDocument(page, title) {
  await page.evaluate((title) => {
    const state = window.__magpdf.store.getState();
    const id = state.documentOrder.find((docId) => state.documents[docId].snapshot.name === title);
    if (!id) throw new Error(`没有这份文档：${title}`);
    state.activateDocument(id);
  }, title);
  await waitFor(`${title} 成了当前文档`, async () => (await uiState(page)).name === title, 10_000);
}

/** Ctrl+N，新建空白文档（A4，`pages` 页），等它画好。返回新文档的标题。 */
async function newBlankDocument(page, pages = 1) {
  const before = (await uiState(page)).documents;
  await page.keyboard.press('Control+n');
  const dialog = page.locator('dialog.mg-new-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  if (pages !== 1) await dialog.getByLabel('页数', { exact: true }).fill(String(pages));
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  await waitFor('空白文档打开了', async () => (await uiState(page)).documents > before, 15_000);
  await tilesSettled(page, 1);
  return (await uiState(page)).name;
}

/** 整页放进画布。 */
async function fitView(page) {
  await page.evaluate(() => window.__magpdf.controller().fitPage());
  await canvasIdle(page);
}

/** 翻到某一页（和点页面面板一样）：画布滚过去，当前页跟着变。 */
async function goToPage(page, index) {
  await page.evaluate((index) => window.__magpdf.controller().scrollToPage(index), index);
  await waitFor(
    `当前页是第 ${index + 1} 页`,
    async () => (await uiState(page)).currentPage === index,
    5_000,
  );
  await canvasIdle(page);
}

/** 视图现在的位置和缩放，加当前页。 */
function viewState(page) {
  return page.evaluate(() => {
    const controller = window.__magpdf.controller();
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    const { x, y, zoom } = controller.view;
    return { x: Number(x.toFixed(3)), y: Number(y.toFixed(3)), zoom, currentPage: doc.currentPage };
  });
}

/** 换工具：按 v / t（编辑框没开着时）。 */
async function useTool(page, tool) {
  if ((await uiState(page)).tool === tool) return;
  await blurFocus(page);
  await page.keyboard.press(tool === 'text' ? 't' : 'v');
  await waitFor(`工具换成 ${tool}`, async () => (await uiState(page)).tool === tool, 3_000);
}

/** 在已经开着的编辑框里输入：ASCII 一个个按键，别的整段插入。 */
async function typeText(page, text) {
  for (const part of text.split(/(\n)/)) {
    if (part === '\n') await page.keyboard.press('Enter');
    else if (/^[\x20-\x7e]*$/.test(part)) await page.keyboard.type(part);
    else await page.keyboard.insertText(part);
  }
}

/** 取消选中（画面上不留选择框），工具不变。 */
async function clearSelection(page) {
  await selectObjects(page, []);
  await waitFor('取消选中', async () => (await uiState(page)).selection.length === 0, 3_000);
}

/** 切到右上角的字符页签，等面板出来。 */
async function showCharacter(page) {
  await page
    .locator('.dv-tab', { hasText: /^字符$/ })
    .first()
    .click();
  await page.locator(CHAR).waitFor({ state: 'visible', timeout: 5_000 });
}

const fontTrigger = (page) => page.locator(`${CHAR} button.mg-font-trigger`);

/** 打开字体下拉，搜 `query`，点名字正好是 `query` 的那一项。 */
async function pickFont(page, query) {
  await fontTrigger(page).click();
  const popup = page.locator('.mg-font-popup');
  await popup.waitFor({ timeout: 5_000 });
  await popup.locator('input[role="combobox"][aria-label="搜索字体"]').fill(query);
  const exact = new RegExp(`^${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const option = popup.locator('[role="option"]').filter({ hasText: exact });
  await option.first().waitFor({ timeout: 5_000 });
  await option.first().click();
  await popup.waitFor({ state: 'detached', timeout: 5_000 });
}

/**
 * 用文字工具在第 `index` 页上新建一段文字：先取消选中，把“新建文字的样式”里的字体选成 `font`（不给就不动），
 * 把这一页的这一块摆在画布中间，点一下、输入、Ctrl+Enter，等引擎做好。返回新建的组件。
 */
async function placeText(page, { index = 0, x = 60, y = 100, text, font }) {
  await useTool(page, 'text');
  await clearSelection(page);
  if (font !== undefined) {
    await showCharacter(page);
    await pickFont(page, font);
    const chosen = (await uiState(page)).newTextFont;
    assert.equal(chosen, font, `新建文字的字体选成了 ${font}`);
  }
  await viewPageAt(page, 0.8, { x: x + 60, y: y + 20 }, index);
  const before = await uiState(page);
  const at = await pageToScreen(page, x, y, index);
  await page.mouse.click(at.x, at.y);
  await page.locator(BOX).waitFor({ timeout: 5_000 });
  await typeText(page, text);
  await page.keyboard.press('Control+Enter');
  await editSettled(page, before.version + 1, `新建文字“${text}”`);
  return waitFor(
    '新组件被选中',
    async () => {
      const state = await uiState(page);
      return state.selection.length === 1 ? objectById(page, state.selection[0]) : null;
    },
    5_000,
  );
}

/** 菜单栏“页面”里的一项，作用在这一页（先把页面选择和当前页摆好）。 */
async function pageMenu(page, index, label) {
  await page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    state.setPageSelection(state.activeDocumentId, [index]);
    state.setCurrentPage(state.activeDocumentId, index);
  }, index);
  await menuItem(page, '页面', label);
}

// ---------- A：不带文档 ----------

async function sessionA() {
  const run = await start([]);
  const { page } = run;
  try {
    let freightTabs = null;
    // 1. 默认（货代单证）：还没有字体面板，图标条和窗口菜单里有入口
    await step('A1 默认布局里的入口', page, async () => {
      const strip = await stripButtons(page);
      const items = await windowMenuLabels(page);
      expectThat(
        'A1',
        (await panelCount(page)) === 0,
        '默认布局里一开始没有字体面板',
        await panelCount(page),
      );
      expectThat(
        'A1',
        strip.filter((label) => label === '打开字体面板').length === 1,
        '图标条里有一个“打开字体面板”按钮',
        strip,
      );
      expectThat('A1', items.includes('字体'), '窗口菜单里有“字体”', items);
      observe('A1', { strip, windowMenu: items });
      await shot(page, 'a-0-default');
    });

    // 2. 菜单打开：落在右下组、空状态
    await step('A2 窗口 > 字体', page, async () => {
      await menuItem(page, '窗口', '字体');
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      const state = await panelState(page);
      const dock = await dockSettled(page);
      freightTabs = dock.tabs.map((t) => t.text);
      expectThat('A2', state.panels === 1, '面板只有一个', state.panels);
      expectThat(
        'A2',
        state.kind === 'noDocument' && state.text === NO_DOCUMENT && state.rows.length === 0,
        `没有文档：空状态，写“${NO_DOCUMENT}”`,
        brief(state),
      );
      expectThat(
        'A2',
        ['图层', '页面', '历史记录', '导航器', '字体'].every((name) =>
          freightTabs.includes(name),
        ) &&
          freightTabs.at(-1) === '字体' &&
          dock.group.x > 1000,
        '货代单证：字体标签在右下组（图层、页面、历史记录、导航器那一组），排在最后',
        { tabs: freightTabs, group: dock.group },
      );
      const fonts = dock.tabs.find((t) => t.text === '字体');
      expectThat(
        'A2',
        fonts.active && fonts.visible >= 0.99,
        '字体标签是当前标签，而且整个露在外面（没有被切掉）',
        { tabs: dock.tabs, overflow: dock.overflow },
      );
      const stripAfter = await stripButtons(page);
      observe('A2', { dock, stripAfter });
      await shot(page, 'a-1-freight-empty', dock.group);
      await shot(page, 'a-1-freight-window');
    });

    // 3. 菜单里是开关：在最前面时再点关掉，又点打开，不会多开
    await step('A3 再点菜单：关掉、又打开', page, async () => {
      await menuItem(page, '窗口', '字体');
      await waitFor('面板关掉了', async () => (await panelCount(page)) === 0, 5_000);
      await menuItem(page, '窗口', '字体');
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      const dock = await dockSettled(page);
      expectThat('A3', (await panelCount(page)) === 1, '面板还是一个', await panelCount(page));
      expectThat(
        'A3',
        JSON.stringify(dock.tabs.map((t) => t.text)) === JSON.stringify(freightTabs),
        '标签页里只有一个“字体”，还在原来的位置',
        dock.tabs,
      );
    });

    // 4. 重置布局之后从图标条打开
    await step('A4 图标条的按钮', page, async () => {
      await menuItem(page, '窗口', '重置工作区布局');
      await waitFor('重置之后没有字体面板', async () => (await panelCount(page)) === 0, 5_000);
      const strip = await stripButtons(page);
      expectThat(
        'A4',
        strip.filter((label) => label === '打开字体面板').length === 1,
        '重置布局之后图标条里又有“打开字体面板”',
        strip,
      );
      await page.locator('.mg-strip-btn[aria-label="打开字体面板"]').click();
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      const state = await panelState(page);
      const dock = await dockInfo(page);
      const stripAfter = await stripButtons(page);
      expectThat('A4', state.panels === 1, '图标条打开之后面板也只有一个', state.panels);
      expectThat(
        'A4',
        state.kind === 'noDocument' && state.text === NO_DOCUMENT,
        '图标条打开的也是空状态',
        brief(state),
      );
      expectThat(
        'A4',
        JSON.stringify(dock.tabs.map((t) => t.text)) === JSON.stringify(freightTabs),
        '图标条打开的和菜单打开的落在同一个组、同一个位置',
        { menu: freightTabs, strip: dock.tabs.map((t) => t.text) },
      );
      expectThat(
        'A4',
        !stripAfter.includes('打开字体面板'),
        '打开之后图标条里不再列字体',
        stripAfter,
      );
      // 开着但不在最前面时点菜单：切过去，不多开
      await page.locator('.dv-tab', { hasText: /^图层$/ }).click();
      await waitFor('字体让到后面', async () => (await panelCount(page)) === 0, 5_000);
      await menuItem(page, '窗口', '字体');
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      expectThat(
        'A4',
        (await panelCount(page)) === 1,
        '面板开着再点菜单，面板还是一个',
        await panelCount(page),
      );
      await shot(page, 'a-2-strip-opened', dock.group);
    });

    // 5. 基础工作区
    await step('A5 基础工作区', page, async () => {
      await menuItem(page, '窗口', '基础');
      await waitFor(
        '换成基础工作区：右侧只剩一个组',
        async () => {
          const dock = await dockInfo(page, '属性');
          return dock && !dock.tabs.some((t) => t.text === '字符') ? dock : null;
        },
        8_000,
      );
      const strip = await stripButtons(page);
      const hadPanel = await panelCount(page);
      expectThat(
        'A5',
        strip.includes('打开字体面板'),
        '基础工作区的图标条里有“打开字体面板”',
        strip,
      );
      await page.locator('.mg-strip-btn[aria-label="打开字体面板"]').click();
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      const state = await panelState(page);
      const dock = await dockSettled(page);
      const tabs = dock.tabs.map((t) => t.text);
      expectThat('A5', state.panels === 1, '基础工作区里面板只有一个', state.panels);
      expectThat(
        'A5',
        ['属性', '图层', '页面', '历史记录', '字体'].every((name) => tabs.includes(name)) &&
          tabs.at(-1) === '字体',
        '基础：字体标签在右侧那一组（属性、图层、页面、历史记录）里，排在最后',
        { tabs, group: dock.group },
      );
      const fonts = dock.tabs.find((t) => t.text === '字体');
      expectThat(
        'A5',
        fonts.active && fonts.visible >= 0.99,
        '基础：字体标签是当前标签，而且整个露在外面',
        { tabs: dock.tabs, overflow: dock.overflow },
      );
      observe('A5', { hadPanel, strip, dock });
      await shot(page, 'a-3-basic', dock.group);
      await shot(page, 'a-3-basic-window');
    });

    // 6. 回到货代单证：字体面板还在（存下来的布局里有它）
    await step('A6 回到货代单证', page, async () => {
      await menuItem(page, '窗口', '货代单证');
      await waitFor(
        '换回货代单证：右边又是上下两组',
        async () => {
          const dock = await dockInfo(page, '属性');
          return dock && dock.tabs.some((t) => t.text === '字符') ? dock : null;
        },
        8_000,
      );
      const dock = await dockInfo(page);
      expectThat(
        'A6',
        (await panelCount(page)) === 1 && dock !== null,
        '开过字体面板的货代单证，切走再切回来，字体面板还在',
        { panels: await panelCount(page), dock },
      );
    });

    // 7. 旧布局：存下来的货代单证布局里没有字体面板（升级之前存的）：照样能载入，别的都不变，菜单里还能打开
    await step('A7 旧布局（没有字体面板）', page, async () => {
      await menuItem(page, '窗口', '基础');
      await waitFor(
        '换成基础',
        async () => {
          const dock = await dockInfo(page, '属性');
          return dock && !dock.tabs.some((t) => t.text === '字符') ? dock : null;
        },
        8_000,
      );
      // 把存着的货代单证布局改成升级之前的样子：没有字体面板，右下组停在“历史记录”
      const rewritten = await page.evaluate(() => {
        const key = 'magpdf.workspace.freight';
        const layout = JSON.parse(localStorage.getItem(key));
        delete layout.dockview.panels.fonts;
        layout.collapsedPanels = layout.collapsedPanels.filter((id) => id !== 'fonts');
        const visit = (node) => {
          if (node.type === 'branch') {
            node.data.forEach(visit);
            return;
          }
          node.data.views = node.data.views.filter((view) => view !== 'fonts');
          if (node.data.id === 'right-bottom') node.data.activeView = 'history';
        };
        visit(layout.dockview.grid.root);
        localStorage.setItem(key, JSON.stringify(layout));
        return { collapsed: layout.collapsedPanels };
      });
      await menuItem(page, '窗口', '货代单证');
      await waitFor(
        '换回货代单证：右边又是上下两组',
        async () => {
          const dock = await dockInfo(page, '属性');
          return dock && dock.tabs.some((t) => t.text === '字符') ? dock : null;
        },
        8_000,
      );
      const bottom = await dockInfo(page, '历史记录');
      const strip = await stripButtons(page);
      expectThat(
        'A7',
        (await panelCount(page)) === 0 &&
          bottom.tabs.map((t) => t.text).join() === '图层,页面,历史记录,导航器' &&
          bottom.tabs.find((t) => t.active)?.text === '历史记录',
        '旧布局照样载入：没有字体面板，右下组的标签和停在“历史记录”都没被重置',
        { panels: await panelCount(page), bottom },
      );
      await menuItem(page, '窗口', '字体');
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      const dock = await dockInfo(page);
      expectThat(
        'A7',
        (await panelCount(page)) === 1 &&
          dock.tabs.at(-1).text === '字体' &&
          dock.tabs.length === 5,
        '旧布局里从“窗口 > 字体”照样能打开字体面板，落在右下组最后',
        { panels: await panelCount(page), tabs: dock.tabs },
      );
      observe('A7', { rewritten, stripOfOldLayout: strip });
    });
  } finally {
    await stop(run, 'A');
  }
}

// ---------- B：语料库的一批文件 ----------

/** 每款字体在这份文件里的样子（不靠引擎，照文件的写法定的）：[状态, 面板上的名字, 页码]。机器上字体有没有说不准的不写。 */
const CORPUS_ROWS = {
  'text-standard14.pdf': [
    ['standard', 'Courier', '第 1 页'],
    ['standard', 'Helvetica', '第 1 页'],
    ['standard', 'Helvetica-Bold', '第 1 页'],
    ['standard', 'Symbol', '第 1 页'],
    ['standard', 'Times-BoldItalic', '第 1 页'],
    ['standard', 'Times-Roman', '第 1 页'],
    ['standard', 'ZapfDingbats', '第 1 页'],
  ],
  'text-truetype-embedded.pdf': [
    ['standard', 'Helvetica', '第 1 页'],
    ['subset', 'MagSynthGeo', '第 1 页'],
  ],
  'text-type3.pdf': [
    ['standard', 'Helvetica', '第 1 页'],
    ['embedded', UNNAMED, '第 1 页'],
  ],
  'struct-page-rotate.pdf': [['standard', 'Helvetica', '第 1–3 页']],
  'zh-sun-tier2-system.pdf': [['subset', '宋体（SimSun）', '第 1 页']],
  'zh-hei-tier2-embed.pdf': [['subset', '黑体（SimHei）', '第 1 页']],
  'zh-yahei_bd-tier2-embed.pdf': [['subset', '微软雅黑（MicrosoftYaHei-Bold）', '第 1 页']],
  'en-georgia-tier2-embed.pdf': [['embedded', 'Georgia', '第 1 页']],
  'en-arialbd-tier2-embed.pdf': [['embedded', 'Arial（Arial-Bold）', '第 1 页']],
};

/** 活动文档各页的保真校验结论（`ok` 或 `overlayOnly`）：先让引擎马上校验，再等结论出来。 */
async function fidelityOfPages(page) {
  const info = await engineDoc(page);
  const ids = info.pageIds.slice(0, 100);
  await engineTry(page, 'fidelity.check', { docId: info.docId, pageIds: ids });
  return waitFor(
    '保真校验有了结论',
    async () => {
      const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
      const pages = snapshot.pages.slice(0, 100);
      return pages.every((p) => p.fidelity !== 'pending') ? pages.map((p) => p.fidelity) : null;
    },
    20_000,
    100,
  );
}

/** 在页面里找一块最窄时的右侧停靠组的分隔条（右侧组左边那条竖线）。 */
function findSash(page) {
  return page.evaluate(() => {
    const tab = [...document.querySelectorAll('.dv-tab')].find(
      (t) => t.textContent.trim() === '字体',
    );
    const group = tab.closest('.dv-groupview').getBoundingClientRect();
    let best = null;
    for (const sash of document.querySelectorAll('.dv-sash')) {
      const r = sash.getBoundingClientRect();
      if (r.height < 100 || r.width > 40) continue;
      const distance = Math.abs(r.x + r.width / 2 - group.x);
      if (distance <= 8 && (!best || distance < best.distance)) {
        best = { x: r.x + r.width / 2, y: group.y + 200, distance };
      }
    }
    return best;
  });
}

async function sessionB() {
  const names = [
    ['text-standard14.pdf', corpus],
    ['text-truetype-embedded.pdf', corpus],
    ['text-cid-cjk-nonembedded.pdf', corpus],
    ['text-type3.pdf', corpus],
    ['text-render-modes.pdf', corpus],
    ['freight-bl-composite.pdf', corpus],
    ['struct-page-rotate.pdf', corpus],
    ['struct-form-xobject-nested.pdf', corpus],
    ['zh-sun-tier2-system.pdf', sample],
    ['zh-hei-tier2-embed.pdf', sample],
    ['zh-kai-tier2-system.pdf', sample],
    ['en-georgia-tier2-embed.pdf', sample],
    ['zh-yahei_bd-tier2-embed.pdf', sample],
    ['en-arialbd-tier2-embed.pdf', sample],
  ];
  const files = names.map(([name, make]) => make(name));
  const run = await start(files);
  const { page } = run;
  try {
    await waitFor(
      '文档都打开',
      async () => (await uiState(page)).documents === names.length,
      60_000,
    );
    await tilesSettled(page, 1);
    await menuItem(page, '窗口', '字体');
    await page.locator(FONTS).waitFor({ timeout: 5_000 });
    const table = {};
    const overlay = {};
    const ms = {};
    for (const [name] of names) {
      await step(`B ${name}`, page, async () => {
        await activateDocument(page, name);
        const result = await checkPanel(`B ${name}`, page);
        const state = result.state;
        table[name] = state.rows.map((row) => [row.state, row.name, row.usage].join(' | '));
        overlay[name] = (await fidelityOfPages(page)).some(
          (fidelity) => fidelity === 'overlayOnly',
        );
        const literal = CORPUS_ROWS[name];
        if (literal) {
          expectThat(
            `B ${name}`,
            JSON.stringify(state.rows.map((row) => [row.state, row.name, row.usage])) ===
              JSON.stringify(literal),
            `按文件里的写法，面板上就是这几行：${literal.map((row) => row.join(' ')).join('；')}`,
            table[name],
          );
        }
        if (name === 'zh-kai-tier2-system.pdf') {
          // KaiTi 没嵌入：这台电脑上有就是“电脑上有”，写“楷体（KaiTi）”；没有就是“缺失”，写 KaiTi
          const row = state.rows[0];
          observe('B-KaiTi', { state: row?.state, name: row?.name });
          expectThat(
            `B ${name}`,
            (row?.state === 'system' && row.name === '楷体（KaiTi）') ||
              (row?.state === 'missing' && row.name === 'KaiTi'),
            '没嵌入的 KaiTi：电脑上有写“楷体（KaiTi）”、标“电脑上有”；没有写 KaiTi、标“缺失”',
            row,
          );
        }
        if (name === 'text-cid-cjk-nonembedded.pdf') {
          const stsong = state.rows.find((row) => row.name === 'STSong-Light');
          observe('B-STSong-Light', {
            state: stsong?.state,
            engine: result.expected.map((r) => [r.name, r.state]),
          });
          expectThat(
            `B ${name}`,
            stsong !== undefined &&
              stsong.state === result.expected.find((r) => r.name === 'STSong-Light')?.state,
            'STSong-Light 的状态和引擎说的一样（这台机器上没装这款：缺失；装了：电脑上有）',
            stsong,
          );
        }
        await shot(page, `b-${name.replace(/\.pdf$/, '')}`, await dockClip(page));
        ms[name] = result.ms;
      });
    }
    observe('B-ms', ms);
    observe('B-rows', table);
    observe('B-overlayOnly', overlay);
    expectThat(
      'B 只能添加内容的页',
      Object.entries(overlay).some(([name, flag]) => flag && (table[name]?.length ?? 0) > 0),
      '只能添加内容的页上字体照常能列出来',
      overlay,
    );

    // 窄面板：名字长的行截成省略号、状态标签不被挤没、列表没有横向滚动条
    await step('B 窄面板', page, async () => {
      const narrowFiles = [
        'zh-yahei_bd-tier2-embed.pdf',
        'text-standard14.pdf',
        'text-cid-cjk-nonembedded.pdf',
      ];
      const measure = async (tag) => {
        const out = {};
        for (const name of narrowFiles) {
          await activateDocument(page, name);
          const state = await waitPanel(page, `${name} 查完`, (s) => s.kind === 'done');
          out[name] = {
            list: state.list && { w: state.list.clientWidth, sw: state.list.scrollWidth },
            rows: state.rows.map((row) => ({
              label: row.name,
              clipped: row.nameClipped,
              nameWidth: row.nameWidth,
              tagInside: row.stateInside,
              usageClipped: row.usageClipped,
            })),
          };
          await shot(page, `b-narrow-${tag}-${name.replace(/\.pdf$/, '')}`, await dockClip(page));
        }
        return out;
      };
      const wide = await measure('0-280');
      // 1) 窗口缩到最小的常见尺寸 1024×700
      resizeWindow(run.app.pid, { width: 1024, height: 700 });
      await waitFor(
        '窗口缩到了 1024 宽',
        async () => (await page.evaluate(() => window.innerWidth)) <= 1030,
        8_000,
      );
      await sleep(600);
      const small = await measure('1-window1024');
      await activateDocument(page, 'zh-yahei_bd-tier2-embed.pdf');
      await waitPanel(page, '雅黑那份查完', (s) => s.kind === 'done');
      await shot(page, 'b-narrow-1-window1024-whole');
      // 2) 右侧面板拖到最窄（200 px）
      const sash = await findSash(page);
      assert.ok(sash, '找得到右侧组左边的分隔条');
      await page.mouse.move(sash.x, sash.y);
      await page.mouse.down();
      await page.mouse.move(sash.x + 200, sash.y, { steps: 15 });
      await page.mouse.up();
      await sleep(500);
      const dock = await dockInfo(page);
      observe('B-narrow-dock', dock.group);
      expectThat(
        'B 窄面板',
        dock.group.width <= 205,
        '右侧组能拖到最窄（200 px）',
        dock.group.width,
      );
      const narrow = await measure('2-min');
      await activateDocument(page, 'zh-yahei_bd-tier2-embed.pdf');
      await waitPanel(page, '雅黑那份查完', (s) => s.kind === 'done');
      await shot(page, 'b-narrow-2-min-whole');
      for (const [tag, group] of [
        ['280', wide],
        ['1024', small],
        ['200', narrow],
      ]) {
        for (const [name, entry] of Object.entries(group)) {
          for (const row of entry.rows) {
            expectThat(
              `B 窄面板 ${tag} px ${name}`,
              row.tagInside && !row.usageClipped,
              '状态标签整个在这一行里（没有被挤出去），页码那一行没被切掉',
              { tag, name, row },
            );
          }
          expectThat(
            `B 窄面板 ${tag} px ${name}`,
            entry.list.sw <= entry.list.w + 1,
            '列表没有横向滚动条',
            { tag, name, list: entry.list },
          );
        }
      }
      const longName = narrow['zh-yahei_bd-tier2-embed.pdf'].rows[0];
      expectThat(
        'B 窄面板',
        longName.clipped,
        '最窄时很长的名字（微软雅黑（MicrosoftYaHei-Bold））截成省略号',
        longName,
      );
      observe('B-narrow', { wide, small, narrow });
    });
  } finally {
    await stop(run, 'B');
  }
}

// ---------- 共用：直接给引擎放文字、读文档里的文本组件、记录里的种类 ----------

/** 活动文档里所有文本组件：页序号、字体名（`extra.font`，空的是自动字体）、内容。 */
function textComponents(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages.flatMap((p, index) =>
      p.objects
        .filter((o) => o.component?.kind === 'text')
        .map((o) => ({
          page: index,
          font: o.component.values?.extra?.font ?? '',
          content: o.component.values?.content ?? '',
        })),
    );
  });
}

/** 面板里某个字体族那一行：名字正好是族名，或者“族名（PDF 里的名字）”。 */
const rowFor = (state, family) =>
  state?.rows.find((row) => row.name === family || row.name.startsWith(`${family}（`)) ?? null;

/**
 * 不经过界面，直接叫引擎在第 `index` 页放一个文本组件（字体 `font`，不给是自动），等界面的文档到了新版本。
 * 用在“不想让界面的操作带进别的变化”的场合（比如标签页被盖住时改文档）。
 */
async function placeDirect(page, { index = 0, text = 'Text', font, x = 60, y = 700 }) {
  const info = await engineDoc(page);
  const done = await engineRequest(page, 'comp.place', {
    docId: info.docId,
    baseVersion: info.version,
    pageId: info.pageIds[index],
    type: 'text',
    params: { content: text, ...(font ? { extra: { font } } : {}) },
    at: [x, y],
  });
  await waitFor(
    '界面的文档到了新版本',
    async () => (await uiState(page)).version >= done.version,
    8_000,
  );
  await canvasIdle(page);
  return done;
}

/**
 * 引擎那边活动文档每一页上的文本组件（`obj.list`，既不看 `font.document` 也不看界面的快照）：页序号、字体名。
 * 页按引擎现在的页序排（`engineDoc` 给的 `pageIds` 顺序）。
 */
async function engineTextComponents(page) {
  const info = await engineDoc(page);
  const out = [];
  for (const [index, pageId] of info.pageIds.entries()) {
    const objects = await engineRequest(page, 'obj.list', {
      docId: info.docId,
      pageId,
      offset: 0,
      limit: 500,
    });
    for (const object of objects) {
      if (object.comp?.type === 'text') {
        out.push({ page: index, font: object.comp.params?.extra?.font ?? '' });
      }
    }
  }
  return out;
}

/** 一段面板记录里出现过哪几种样子。 */
const kindsOf = (log) => [...new Set(log.map((entry) => entry.kind))];

/** 面板记录里的一条在画面上现在算不算“有字体行”。 */
const hasRows = (entry) => entry.labels.length > 0;

/** 一段毫秒数取整。 */
const round = (ms) => Math.round(ms);

/** 面板现在是不是真的露在画面上（挂着，而且没被 display:none 藏起来）。 */
function panelShown(page) {
  return page.evaluate((root) => {
    const el = document.querySelector(root);
    return Boolean(el) && el.getBoundingClientRect().width > 0 && el.offsetParent !== null;
  }, FONTS);
}

// ---------- C：300 页的报告 ----------

/** 界面发给引擎的 font.document（只取 `calls` 里的）：每一批的第一页（页序号）、页数、用时。 */
const batchesOf = (calls, pageIds) =>
  calls.map((call) => ({
    first: pageIds.indexOf(call.ids[0]),
    size: call.ids.length,
    consecutive: call.ids.every(
      (id, i) => pageIds.indexOf(id) === pageIds.indexOf(call.ids[0]) + i,
    ),
    ms: call.ms === undefined ? null : round(call.ms),
    error: call.error ?? null,
  }));

async function sessionC() {
  const file = copyFile('tests/out/perf/report-300-pages.pdf');
  const run = await start([file]);
  const { page } = run;
  const scan = {};
  try {
    await waitFor('文档打开了', async () => (await uiState(page)).pages === 300, 60_000);
    await tilesSettled(page, 1);

    await step('C1 从当前页所在的一批开始查：顺序、进度、用时', page, async () => {
      await goToPage(page, 150);
      const info = await engineDoc(page);
      assert.equal(info.pageIds.length, 300, '报告一共 300 页');
      const mark = await panelMark(page);
      const callsBefore = (await fontCalls(page)).length;
      expectThat('C1', callsBefore === 0, '字体面板没开着的时候一次也不去查字体', callsBefore);
      const clicked = await pageNow(page);
      await menuItem(page, '窗口', '字体');
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      await waitDone(page, 180_000);
      const log = await panelLog(page, mark);
      const calls = (await fontCalls(page)).slice(callsBefore);
      const appeared = log.find((entry) => entry.kind !== 'absent');
      const finished = log.find((entry) => ['done', 'none', 'failed'].includes(entry.kind));
      const scanning = log.filter((entry) => entry.kind === 'scanning');
      const nows = scanning.map((entry) => entry.now);
      const distinct = [...new Set(nows)];
      scan.ms = finished.t - appeared.t;
      scan.sinceClick = finished.t - clicked;
      const firstBatch = scanning.find((entry) => entry.now >= 20);
      observe('C1', {
        appearedAfterClickMs: round(appeared.t - clicked),
        scanMs: round(scan.ms),
        clickToDoneMs: round(scan.sinceClick),
        firstRowsAfterMs: firstBatch ? round(firstBatch.t - appeared.t) : null,
        progress: distinct,
        snapshots: log.length,
        calls: batchesOf(calls, info.pageIds),
      });

      expectThat(
        'C1',
        distinct.length >= 2,
        '查的过程中“已查 n / 300 页…”至少出现两个不同的 n',
        distinct,
      );
      expectThat(
        'C1',
        scanning.every(
          (entry) => entry.max === 300 && entry.text === `已查 ${entry.now} / 300 页…`,
        ),
        '每一次的字都是“已查 n / 300 页…”，进度条的最大值是 300',
        scanning.slice(0, 3),
      );
      expectThat(
        'C1',
        nows.every((n, i) => i === 0 || n >= nows[i - 1]) && nows.every((n) => n % 20 === 0),
        '进度只增不减，而且是 20 的倍数（一批 20 页）',
        nows,
      );
      const afterFirst = scanning.filter((entry) => entry.now >= 20);
      expectThat(
        'C1',
        afterFirst.length > 0 && afterFirst.every(hasRows),
        '查了一批之后列表里就有字体行了，不用等整份查完',
        afterFirst.slice(0, 3).map((entry) => ({ now: entry.now, labels: entry.labels })),
      );
      const expectedStarts = [
        ...Array.from({ length: 8 }, (_, i) => 140 + i * 20),
        ...Array.from({ length: 7 }, (_, i) => i * 20),
      ];
      const batches = batchesOf(calls, info.pageIds);
      expectThat(
        'C1',
        JSON.stringify(batches.map((b) => b.first)) === JSON.stringify(expectedStarts) &&
          batches.every((b) => b.size === 20 && b.consecutive && b.error === null),
        '问引擎的顺序：先问当前页（第 151 页）所在的一批（141–160 页），往后一批一批问到最后，再回头问 1–140 页；一批 20 页、连续、都成功',
        batches,
      );
      const result = await checkPanel('C1', page);
      const rows = result.state?.rows ?? [];
      expectThat(
        'C1',
        rows.length === 2 && rows.every((row) => row.usage === '第 1–300 页'),
        '300 页的报告用了两款字体（宋体、黑体），每一款都在每一页上，页码写“第 1–300 页”',
        brief(result.state),
      );
      observe('C1-rows', brief(result.state));
      await shot(page, 'c-1-300-pages', await dockClip(page));
    });

    await step('C2 改一处之后重查：旧行不闪、只重查改过的页', page, async () => {
      const mark = await panelMark(page);
      const callsBefore = (await fontCalls(page)).length;
      const edited = await pageNow(page);
      await placeDirect(page, { index: 0, text: 'Arial edit', font: 'Arial' });
      const state = await waitPanel(
        page,
        '面板多出 Arial 那一行',
        (s) => s.kind === 'done' && rowFor(s, 'Arial') !== null,
        120_000,
      );
      const log = await panelLog(page, mark);
      const calls = (await fontCalls(page)).slice(callsBefore);
      const firstScan = log.find((entry) => entry.kind === 'scanning');
      const finished = [...log].reverse().find((entry) => entry.kind === 'done');
      const rescanMs = finished.t - firstScan.t;
      observe('C2', {
        startedAfterEditMs: round(firstScan.t - edited),
        rescanMs: round(rescanMs),
        firstScanMs: round(scan.ms),
        rounds: calls.length,
        kinds: kindsOf(log),
        arial: rowFor(state, 'Arial') && rowTuple(rowFor(state, 'Arial')),
      });
      expectThat(
        'C2',
        log.every((entry) => ['scanning', 'done'].includes(entry.kind) && entry.labels.length >= 2),
        '重查的整个过程里，原来的两行一直在，列表不闪成空的、不出现别的样子',
        log.filter((entry) => !(entry.labels.length >= 2)).slice(0, 3),
      );
      expectThat(
        'C2',
        firstScan.t - edited >= 400,
        '文档变了之后要等一会儿（约 0.5 秒）才开始重查',
        round(firstScan.t - edited),
      );
      expectThat(
        'C2',
        calls.length === 15,
        '一轮重查问 15 批（300 页，一批 20 页），没有多问',
        calls.length,
      );
      if (scan.ms >= 1000) {
        expectThat(
          'C2',
          rescanMs < scan.ms * 0.8,
          '只改了一页，重查比第一次从头查快（别的页引擎有缓存）',
          { rescanMs: round(rescanMs), firstScanMs: round(scan.ms) },
        );
      }
      const result = await checkPanel('C2', page);
      expectThat(
        'C2',
        rowFor(result.state, 'Arial')?.usage === '第 1 页' && result.state.rows.length === 3,
        '多出一行 Arial，用在第 1 页，别的两行不变',
        brief(result.state),
      );
      await shot(page, 'c-2-after-edit', await dockClip(page));
    });

    await step('C3 页码的写法：连续的并成一段，段太多写“等 n 页”', page, async () => {
      // Arial 已经在第 1 页（C2）；再放到第 3、5、7、9、11、13 页：一共 7 段，超过 6 段
      for (const index of [2, 4, 6, 8, 10, 12]) {
        await placeDirect(page, { index, text: 'Arial odd', font: 'Arial' });
      }
      // Courier New 用在第 1–5 页（连续）；Verdana 用在第 1–3、7、10–12 页
      for (const index of [0, 1, 2, 3, 4]) {
        await placeDirect(page, { index, text: 'Courier run', font: 'Courier New' });
      }
      for (const index of [0, 1, 2, 6, 9, 10, 11]) {
        await placeDirect(page, { index, text: 'Verdana mix', font: 'Verdana' });
      }
      const result = await checkPanel('C3', page, { timeout: 60_000 });
      const usage = (family) => rowFor(result.state, family)?.usage ?? null;
      expectThat(
        'C3',
        usage('Arial') === '第 1、3、5、7、9、11 等 7 页',
        '7 段（超过 6 段）：写前 6 段，加“等 7 页”',
        usage('Arial'),
      );
      expectThat(
        'C3',
        usage('Courier New') === '第 1–5 页',
        '连续的页并成一段：第 1–5 页',
        usage('Courier New'),
      );
      expectThat(
        'C3',
        usage('Verdana') === '第 1–3、7、10–12 页',
        '连续的并成一段，不连续的用顿号隔开：第 1–3、7、10–12 页',
        usage('Verdana'),
      );
      observe('C3', brief(result.state));
      await shot(page, 'c-3-page-ranges', await dockClip(page));
    });
  } finally {
    await stop(run, 'C');
  }
}

// ---------- D：新建的 8 页空白文档 ----------

async function sessionD() {
  const run = await start([]);
  const { page } = run;
  try {
    await step('D1 新建的 8 页空白文档：没有字体', page, async () => {
      const name = await newBlankDocument(page, 8);
      await menuItem(page, '窗口', '字体');
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      const result = await checkPanel('D1', page);
      const calls = await fontCalls(page);
      expectThat(
        'D1',
        result.state.kind === 'none' &&
          result.state.text === NO_FONTS &&
          result.state.rows.length === 0,
        `空白文档：面板写“${NO_FONTS}”，没有列表`,
        brief(result.state),
      );
      expectThat(
        'D1',
        calls.length === 1 && calls[0].ids.length === 8,
        '8 页一批问完（只问了一次、带 8 页）',
        batchesOf(calls, (await engineDoc(page)).pageIds),
      );
      observe('D1', { name, ms: result.ms });
      await shot(page, 'd-1-none', await dockClip(page));
    });

    await step('D2 文字工具新建一段 Arial 的文字', page, async () => {
      const mark = await panelMark(page);
      const made = await placeText(page, { index: 0, text: 'Arial one', font: 'Arial' });
      const result = await checkPanel('D2', page);
      const log = await panelLog(page, mark);
      expectThat(
        'D2',
        kindsOf(log).every((kind) => ['none', 'scanning', 'done'].includes(kind)),
        '过程中面板只在“没有字体”“在查”“列表”之间变，没有别的样子（没了、读不出来……）',
        kindsOf(log),
      );
      const arial = rowFor(result.state, 'Arial');
      expectThat(
        'D2',
        result.state.rows.length === 1 && arial?.usage === '第 1 页',
        '多出一行 Arial，用在第 1 页',
        brief(result.state),
      );
      expectThat(
        'D2',
        arial !== null && ['embedded', 'subset'].includes(arial.state),
        '程序自己嵌进文档的 Arial 标“已嵌入”（不能是“电脑上有”“缺失”）',
        arial,
      );
      observe('D2', { made, arial });
      await shot(page, 'd-2-first-arial', await dockClip(page));
    });

    await step(
      'D3 再放 Arial（第 3 页）和 Times New Roman（第 5 页）：旧行不闪',
      page,
      async () => {
        const mark = await panelMark(page);
        await placeText(page, { index: 2, text: 'Arial three', font: 'Arial' });
        await placeText(page, { index: 4, text: 'Times five', font: 'Times New Roman' });
        const result = await checkPanel('D3', page);
        const log = await panelLog(page, mark);
        const gaps = log.filter(
          (entry) => !entry.labels.some((label) => label.startsWith('Arial')),
        );
        expectThat(
          'D3',
          gaps.length === 0 && kindsOf(log).every((kind) => ['scanning', 'done'].includes(kind)),
          '重查的整个过程里 Arial 那一行一直在（不闪成空的），面板只在“在查”和“列表”之间变',
          { kinds: kindsOf(log), withoutArial: gaps.slice(0, 3) },
        );
        const arial = rowFor(result.state, 'Arial');
        const times = rowFor(result.state, 'Times New Roman');
        const fromUi = {
          Arial: usageText(
            (await textComponents(page)).filter((c) => c.font === 'Arial').map((c) => c.page),
          ),
          'Times New Roman': usageText(
            (await textComponents(page))
              .filter((c) => c.font === 'Times New Roman')
              .map((c) => c.page),
          ),
        };
        expectThat(
          'D3',
          arial?.usage === fromUi.Arial && times?.usage === fromUi['Times New Roman'],
          '页码和文档里文本组件实际所在的页一致（Arial 第 1、3 页，Times New Roman 第 5 页）',
          { panel: brief(result.state), fromUi },
        );
        observe('D3', { snapshots: log.length, fromUi, rows: brief(result.state) });
        await shot(page, 'd-3-two-fonts', await dockClip(page));
        await shot(page, 'd-3-two-fonts-window');
      },
    );

    await step('D4 撤销、重做', page, async () => {
      let undone = 0;
      for (; undone < 6 && (await textComponents(page)).length > 0; undone++) {
        await undoRedo(page, 'Control+z', `第 ${undone + 1} 次撤销`);
      }
      const none = await checkPanel('D4 撤销到头', page);
      expectThat(
        'D4',
        none.state.kind === 'none' && none.state.text === NO_FONTS && undone === 3,
        `三次撤销之后文档里没有文本组件，面板回到“${NO_FONTS}”`,
        { undone, panel: brief(none.state) },
      );
      for (let i = 0; i < undone; i++)
        await undoRedo(page, 'Control+Shift+z', `第 ${i + 1} 次重做`);
      const back = await checkPanel('D4 重做回来', page);
      expectThat(
        'D4',
        back.state.rows.length === 2 &&
          rowFor(back.state, 'Arial')?.usage === '第 1、3 页' &&
          rowFor(back.state, 'Times New Roman')?.usage === '第 5 页',
        '重做回来：Arial（第 1、3 页）、Times New Roman（第 5 页）',
        brief(back.state),
      );
      observe('D4', { undone });
    });

    await step('D5 点一行翻到最近的一页', page, async () => {
      await fitView(page);
      const callsAtStart = (await fontCalls(page)).length;
      const clickRow = async (family) => {
        await page
          .locator(`${FONTS} button.mg-fonts-row`)
          .filter({ has: page.locator('.mg-fonts-name', { hasText: new RegExp(`^${family}`) }) })
          .first()
          .click();
        await sleep(250);
        await canvasIdle(page);
      };
      const selectedRow = async () => {
        const state = await panelState(page);
        return state.rows
          .filter((row) => row.selected)
          .map((row) => ({ name: row.name, current: row.current }));
      };
      // 第 2 页（页序号 1）：Arial 在第 1、3 页，一样近，取后面的第 3 页
      await goToPage(page, 1);
      await clickRow('Arial');
      let now = await viewState(page);
      expectThat(
        'D5',
        now.currentPage === 2,
        '在第 2 页点 Arial：第 1、3 页一样近，翻到后面的第 3 页',
        now,
      );
      let chosen = await selectedRow();
      expectThat(
        'D5',
        chosen.length === 1 && chosen[0].name.startsWith('Arial') && chosen[0].current === 'true',
        '点过的那一行高亮（is-selected），带 aria-current="true"，只有这一行',
        chosen,
      );
      // 第 3 页就有 Arial：再点一下不动
      const still = await viewState(page);
      await clickRow('Arial');
      now = await viewState(page);
      expectThat(
        'D5',
        JSON.stringify(now) === JSON.stringify(still),
        '当前页（第 3 页）就用到这款字体：再点一下，视图和当前页都不动',
        { before: still, after: now },
      );
      // Times New Roman 只在第 5 页
      await clickRow('Times New Roman');
      now = await viewState(page);
      expectThat('D5', now.currentPage === 4, 'Times New Roman 只在第 5 页：翻到第 5 页', now);
      chosen = await selectedRow();
      expectThat(
        'D5',
        chosen.length === 1 &&
          chosen[0].name.startsWith('Times New Roman') &&
          chosen[0].current === 'true',
        '高亮换到刚点的这一行，前一行的高亮没了',
        chosen,
      );
      // 第 4 页（页序号 3）：Arial 的第 3 页更近
      await goToPage(page, 3);
      await clickRow('Arial');
      now = await viewState(page);
      expectThat('D5', now.currentPage === 2, '在第 4 页点 Arial：最近的是第 3 页', now);
      // 在最后一页：Arial 最近的是第 3 页
      await goToPage(page, 7);
      await clickRow('Arial');
      now = await viewState(page);
      expectThat('D5', now.currentPage === 2, '在第 8 页点 Arial：最近的是第 3 页', now);
      const callsAtEnd = (await fontCalls(page)).length;
      expectThat(
        'D5',
        callsAtEnd === callsAtStart,
        '翻页、点行、换当前页都不会引起重查（文档没变）',
        { callsAtStart, callsAtEnd },
      );
      observe('D5', { final: now });
    });

    await step('D6 键盘：Tab 到一行、Enter 和空格翻页', page, async () => {
      const row = (family) =>
        page
          .locator(`${FONTS} button.mg-fonts-row`)
          .filter({ has: page.locator('.mg-fonts-name', { hasText: new RegExp(`^${family}`) }) })
          .first();
      const focused = () =>
        page.evaluate(() => {
          const el = document.activeElement;
          return {
            name: el?.querySelector?.('.mg-fonts-name')?.textContent ?? null,
            tag: el?.tagName ?? null,
            outline: el ? getComputedStyle(el).outlineStyle : null,
            outlineWidth: el ? getComputedStyle(el).outlineWidth : null,
            panelsHidden: window.__magpdf.store.getState().panelsHidden,
          };
        });
      // 1) Tab：从第一行（Arial）走到下一行（Times New Roman）
      await row('Arial').focus();
      const first = await focused();
      await page.keyboard.press('Tab');
      const second = await focused();
      expectThat(
        'D6',
        first.name?.startsWith('Arial') && second.name?.startsWith('Times New Roman'),
        '键盘 Tab 从第一行（Arial）走到下一行（Times New Roman），一行一个停靠点',
        { first, afterTab: second },
      );
      observe('D6-tab', { first, afterTab: second });
      if (second.panelsHidden !== first.panelsHidden) {
        // 全局的 Tab 快捷键（window.togglePanels）把这一下按键吃掉了，状态位翻了一下；翻回来，免得影响后面的步骤
        await page.keyboard.press('Tab');
      }
      // 2) 键盘走到的那一行有看得见的焦点框
      await row('Times New Roman').focus();
      const ring = await focused();
      expectThat(
        'D6',
        ring.outline !== 'none' && ring.outlineWidth !== '0px',
        '键盘走到的那一行有看得见的焦点框',
        ring,
      );
      // 3) Enter：翻页
      await goToPage(page, 7);
      await row('Times New Roman').focus();
      await page.keyboard.press('Enter');
      await sleep(300);
      await canvasIdle(page);
      let now = await viewState(page);
      expectThat(
        'D6',
        now.currentPage === 4,
        '焦点在 Times New Roman 那一行，按 Enter：翻到第 5 页',
        now,
      );
      // 4) 空格：翻页
      await goToPage(page, 7);
      await row('Arial').focus();
      await page.keyboard.press(' ');
      await sleep(300);
      await canvasIdle(page);
      now = await viewState(page);
      expectThat(
        'D6',
        now.currentPage === 2,
        '焦点在 Arial 那一行，按空格：翻到最近的第 3 页',
        now,
      );
      // 5) Shift+Tab：往回走
      await row('Times New Roman').focus();
      await page.keyboard.press('Shift+Tab');
      const back = await focused();
      expectThat('D6', back.name?.startsWith('Arial'), '键盘 Shift+Tab 从第二行回到第一行', back);
      observe('D6-shiftTab', back);
      await blurFocus(page);
    });

    await step('D7 标签页被盖住时不查，露出来再查', page, async () => {
      expectThat('D7', await panelShown(page), '开始时字体面板露在画面上', await panelShown(page));
      await showTab(page, '历史记录');
      await sleep(300);
      const hiddenState = {
        present: (await page.locator(FONTS).count()) > 0,
        shown: await panelShown(page),
      };
      observe('D7-hidden', hiddenState);
      expectThat('D7', !hiddenState.shown, '换到“历史记录”之后字体面板不在画面上', hiddenState);
      // 没改过文档：盖住再露出来不重查
      const c0 = (await fontCalls(page)).length;
      await showTab(page, '字体');
      await sleep(900);
      const c1 = (await fontCalls(page)).length;
      expectThat('D7', c1 === c0, '文档没变、上一轮也查完了：盖住再露出来不重新查', {
        before: c0,
        after: c1,
      });
      // 盖住的时候改文档：不查，露出来才查
      await showTab(page, '历史记录');
      await sleep(300);
      const before = (await fontCalls(page)).length;
      await placeDirect(page, { index: 6, text: 'Courier seven', font: 'Courier New' });
      await sleep(1800);
      const during = (await fontCalls(page)).length;
      expectThat('D7', during === before, '面板被盖住时文档改了，1.8 秒里也没有去查字体', {
        before,
        during,
      });
      await showTab(page, '字体');
      const result = await checkPanel('D7 露出来之后', page);
      const after = (await fontCalls(page)).length;
      expectThat('D7', after > during, '露出来之后重新查了', { during, after });
      expectThat(
        'D7',
        rowFor(result.state, 'Courier New')?.usage === '第 7 页',
        '盖住时加的 Courier New（第 7 页）露出来之后列出来了',
        brief(result.state),
      );
      // 同一件事换成任务书里的做法：“字体”标签被同组的“图层”标签盖住，在界面里用文字工具新建一段文字
      await showTab(page, '图层');
      await sleep(300);
      const c2 = (await fontCalls(page)).length;
      await placeText(page, { index: 3, text: 'Verdana four', font: 'Verdana' });
      await sleep(1500);
      const c3 = (await fontCalls(page)).length;
      expectThat(
        'D7',
        c3 === c2,
        '“图层”标签盖住字体面板时，用文字工具新建一段文字，1.5 秒里也没有去查字体',
        { c2, c3 },
      );
      await showTab(page, '字体');
      const second = await checkPanel('D7 露出来之后（文字工具新建）', page);
      expectThat(
        'D7',
        rowFor(second.state, 'Verdana')?.usage === '第 4 页',
        '盖住时用文字工具新建的 Verdana（第 4 页）露出来之后列出来了',
        brief(second.state),
      );
      observe('D7', { before, during, after, covered: { c2, c3 } });
    });

    await step('D8 插入页、删页之后页码跟着当前的页序', page, async () => {
      const pagesOf = (comps) => {
        const of = (font) => comps.filter((c) => c.font === font).map((c) => c.page);
        return {
          Arial: of('Arial'),
          'Times New Roman': of('Times New Roman'),
          'Courier New': of('Courier New'),
        };
      };
      // 页码对的是引擎那边 obj.list 里文本组件实际在哪一页（页序按引擎现在的页序）；界面快照里的也记下来，不一致写进 uiDiffers
      const verify = async (label) => {
        const result = await checkPanel(label, page);
        const ui = pagesOf(await engineTextComponents(page));
        const inSnapshot = pagesOf(await textComponents(page));
        for (const family of Object.keys(ui)) {
          const row = rowFor(result.state, family);
          const want = ui[family].length > 0 ? usageText(ui[family]) : null;
          expectThat(
            label,
            (row?.usage ?? null) === want,
            `${family} 的页码和引擎里它实际所在的页一致`,
            { family, panel: row?.usage ?? null, engine: ui[family] },
          );
        }
        return {
          rows: brief(result.state),
          engine: ui,
          uiDiffers: JSON.stringify(inSnapshot) === JSON.stringify(ui) ? null : inSnapshot,
        };
      };
      const trace = {};
      await goToPage(page, 0);
      // 在第 2 页后面插入一页：第 3 页起的页往后挪一位
      await pageMenu(page, 1, '插入空白页');
      await waitFor('插入之后 9 页', async () => (await uiState(page)).pages === 9, 8_000);
      trace.inserted = await verify('D8 插入空白页之后');
      // 删掉第 1 页（上面有 Arial）
      await pageMenu(page, 0, '删除页面');
      await waitFor('删了一页剩 8 页', async () => (await uiState(page)).pages === 8, 8_000);
      trace.deletedFirst = await verify('D8 删掉第 1 页之后');
      // 删掉用 Times New Roman 的那一页：这一行没了
      const comps = await engineTextComponents(page);
      const timesPage = comps.find((c) => c.font === 'Times New Roman').page;
      await pageMenu(page, timesPage, '删除页面');
      await waitFor('又删了一页剩 7 页', async () => (await uiState(page)).pages === 7, 8_000);
      trace.deletedTimes = await verify('D8 删掉 Times New Roman 那一页之后');
      expectThat(
        'D8',
        rowFor(await panelState(page), 'Times New Roman') === null,
        '唯一用 Times New Roman 的那一页删了，这一行也没了',
        trace.deletedTimes.rows,
      );
      // 三次撤销回到原样
      for (let i = 0; i < 3; i++) await undoRedo(page, 'Control+z', `撤销第 ${i + 1} 步`);
      await waitFor('撤销之后 8 页', async () => (await uiState(page)).pages === 8, 8_000);
      trace.undone = await verify('D8 撤销回去之后');
      // 这条不是字体面板的事，顺带看一眼：撤销删页之后，界面里各页的对象列表和引擎一致吗（翻到第 1 页看看再比）
      await goToPage(page, 0);
      await sleep(800);
      const engineNow = pagesOf(await engineTextComponents(page));
      const uiNow = pagesOf(await textComponents(page));
      trace.snapshotAfterUndo = { engine: engineNow, ui: uiNow };
      expectThat(
        'D8 撤销之后界面快照',
        JSON.stringify(engineNow) === JSON.stringify(uiNow),
        '撤销删页回到原样之后，界面快照里各页的文本组件和引擎的 obj.list 一致（翻到该页看过之后）',
        { engine: engineNow, ui: uiNow },
      );
      observe('D8', trace);
      await shot(page, 'd-8-after-undo', await dockClip(page));
    });
  } finally {
    await stop(run, 'D');
  }
}

// ---------- E：color-devicergb.pdf，原有文字换成宋体 ----------

async function sessionE() {
  const run = await start([corpus('color-devicergb.pdf')]);
  const { page } = run;
  try {
    await tilesSettled(page, 1);
    let baseline = [];
    await step('E1 原有的字体', page, async () => {
      await menuItem(page, '窗口', '字体');
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      const result = await checkPanel('E1', page);
      baseline = result.state.rows.map(rowTuple);
      observe('E1', brief(result.state));
      await shot(page, 'e-1-baseline', await dockClip(page));
    });

    let song = null;
    await step('E2 用字符面板把原有文字换成宋体', page, async () => {
      await fitView(page);
      const [first] = await originalTexts(page);
      assert.ok(first, '第 1 页上有原有的文字');
      const before = await engineText(page, first.id);
      await selectObjects(page, [first.id]);
      await showCharacter(page);
      await fontTrigger(page).waitFor({ timeout: 5_000 });
      const mark = await panelMark(page);
      await pickFont(page, '宋体');
      const after = await waitFor(
        '原有文字的字体换了',
        async () => {
          const text = await engineText(page, first.id);
          return text.font !== before.font ? text : null;
        },
        10_000,
      );
      await canvasIdle(page);
      const result = await checkPanel('E2', page);
      const pdfName = after.font.replace(/^[A-Z]{6}\+/, '');
      song = { before: before.font, after: after.font, pdfName };
      expectThat(
        'E2',
        result.state.rows.some((row) => row.name.includes(pdfName)),
        `换成宋体之后，列表里多出这款字体（引擎写进文档的名字 ${pdfName}）那一行`,
        { pdfName, panel: brief(result.state) },
      );
      expectThat(
        'E2',
        result.state.rows.some((row) => row.name.includes('宋体')),
        '这一行的名字里有“宋体”（族名在前、PDF 里的名字在括号里）',
        brief(result.state),
      );
      const log = await panelLog(page, mark);
      expectThat(
        'E2',
        log.every(
          (entry) =>
            ['scanning', 'done'].includes(entry.kind) && entry.labels.includes('Helvetica'),
        ),
        '换字体之后重查的整个过程里，原来的 Helvetica 那一行一直在（不闪成空的）',
        log.filter((entry) => !entry.labels.includes('Helvetica')).slice(0, 3),
      );
      observe('E2', { song, rows: brief(result.state), snapshots: log.length });
      await shot(page, 'e-2-song', await dockClip(page));
      await shot(page, 'e-2-song-window');
    });

    await step('E3 撤销、重做', page, async () => {
      await undoRedo(page, 'Control+z', '撤销换字体');
      const back = await checkPanel('E3 撤销之后', page);
      expectThat(
        'E3',
        JSON.stringify(back.state.rows.map(rowTuple)) === JSON.stringify(baseline),
        '撤销之后字体列表回到原来的样子',
        { baseline, panel: brief(back.state) },
      );
      await undoRedo(page, 'Control+Shift+z', '重做换字体');
      const again = await checkPanel('E3 重做之后', page);
      expectThat(
        'E3',
        again.state.rows.some((row) => row.name.includes('宋体')),
        '重做之后“宋体”那一行又回来了',
        brief(again.state),
      );
    });
  } finally {
    await stop(run, 'E');
  }
}

// ---------- F：来回切换几份文档 ----------

/** 关掉所有文档（改过的选“不保存”）。 */
async function closeAllDocuments(page) {
  for (let guard = 0; guard < 12; guard++) {
    const count = (await uiState(page)).documents;
    if (count === 0) return;
    await page.locator('.mg-doc-tab-close').first().click();
    const ask = page.getByRole('alertdialog', { name: /要保存对/ });
    const asked = await ask.waitFor({ timeout: 700 }).then(
      () => true,
      () => false,
    );
    if (asked) await ask.getByRole('button', { name: '不保存' }).click();
    await waitFor('文档少了一份', async () => (await uiState(page)).documents < count, 8_000);
  }
}

async function sessionF() {
  const files = [
    corpus('text-standard14.pdf'),
    corpus('text-cid-cjk-nonembedded.pdf'),
    sample('zh-yahei_bd-tier2-embed.pdf'),
  ];
  const titles = files.map((file) => basename(file));
  const run = await start(files);
  const { page } = run;
  const wanted = {};
  try {
    await waitFor('三份文档都打开了', async () => (await uiState(page)).documents === 3, 30_000);
    await tilesSettled(page, 1);
    await menuItem(page, '窗口', '字体');
    await page.locator(FONTS).waitFor({ timeout: 5_000 });
    const clickTab = async (title) => {
      await page.locator('.mg-doc-tab-title', { hasText: title }).click();
      await waitFor(
        `${title} 成了当前文档`,
        async () => (await uiState(page)).name === title,
        5_000,
      );
    };

    await step('F1 各份文档应有的字体', page, async () => {
      for (const title of titles) {
        await activateDocument(page, title);
        const result = await checkPanel(`F1 ${title}`, page);
        wanted[title] = result.expected.map((row) => row.label);
      }
      observe('F1', wanted);
    });

    await step('F2 点标签页来回切：不串、回来很快', page, async () => {
      const visits = [titles[0], titles[1], titles[2], titles[0], titles[1], titles[0], titles[2]];
      const timings = [];
      for (const title of visits) {
        const mark = await panelMark(page);
        const clicked = await pageNow(page);
        await clickTab(title);
        await checkPanel(`F2 ${title}`, page);
        const log = await panelLog(page, mark);
        const finished = log.find((entry) => entry.kind === 'done' || entry.kind === 'none');
        const foreign = log.filter((entry) =>
          entry.labels.some((label) => !wanted[title].includes(label)),
        );
        expectThat(
          `F2 ${title}`,
          foreign.length === 0,
          '切过来之后，面板上没有出现过别的文档的字体行',
          foreign.slice(0, 2),
        );
        const took = finished ? round(finished.t - clicked) : null;
        expectThat(
          `F2 ${title}`,
          took !== null && took <= 2000,
          '切过来 2 秒内就显示出这份文档的字体',
          took,
        );
        timings.push({ title, ms: took, kinds: kindsOf(log), snapshots: log.length });
      }
      observe('F2', timings);
    });

    await step('F3 连着快速切换', page, async () => {
      const ids = await page.evaluate(() => window.__magpdf.store.getState().documentOrder);
      // 同一个事件里连着切（界面只看到最后一份）
      let mark = await panelMark(page);
      await page.evaluate((ids) => {
        const state = window.__magpdf.store.getState();
        for (const id of [ids[0], ids[1], ids[2], ids[0], ids[1], ids[2], ids[1]])
          state.activateDocument(id);
      }, ids);
      await waitFor('切到了最后那份', async () => (await uiState(page)).name === titles[1], 5_000);
      await checkPanel('F3 同一事件里连切', page);
      let log = await panelLog(page, mark);
      const foreign = log.filter((entry) =>
        entry.labels.some((label) => !wanted[titles[1]].includes(label)),
      );
      expectThat(
        'F3',
        foreign.length === 0,
        '连切之后面板上没有别的文档的字体行',
        foreign.slice(0, 2),
      );
      // 间隔 20 毫秒连着切，最后一份是第一份文档；最后一次切换之后面板上不能再有别的文档的行
      mark = await panelMark(page);
      const lastSwitch = await page.evaluate(async (ids) => {
        const state = window.__magpdf.store.getState();
        let at = 0;
        for (const id of [ids[1], ids[2], ids[0], ids[1], ids[2], ids[0], ids[2], ids[0]]) {
          state.activateDocument(id);
          at = performance.now();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return at;
      }, ids);
      await waitFor('切到了最后那份', async () => (await uiState(page)).name === titles[0], 5_000);
      await checkPanel('F3 间隔 20 ms 连切', page);
      log = await panelLog(page, mark);
      const late = log.filter((entry) => entry.t >= lastSwitch);
      const foreignLate = late.filter((entry) =>
        entry.labels.some((label) => !wanted[titles[0]].includes(label)),
      );
      expectThat(
        'F3',
        foreignLate.length === 0,
        '最后一次切换之后，面板上没有别的文档的字体行（切走的几份在途的结果不会串进来）',
        foreignLate.slice(0, 2),
      );
      observe('F3', { snapshots: log.length });
    });

    await step('F4 新建的空白文档', page, async () => {
      await newBlankDocument(page, 1);
      const result = await checkPanel('F4', page);
      expectThat(
        'F4',
        result.state.kind === 'none' && result.state.text === NO_FONTS,
        `新建的空白文档：面板写“${NO_FONTS}”，没有拿上一份的列表来充数`,
        brief(result.state),
      );
    });

    await step('F5 模拟文档（不是引擎打开的）', page, async () => {
      const before = (await fontCalls(page)).length;
      await page.evaluate(() => window.__magpdf.open('blank'));
      await waitFor(
        '模拟文档成了当前文档',
        async () =>
          page.evaluate(() =>
            window.__magpdf.store.getState().activeDocumentId.startsWith('blank-'),
          ),
        5_000,
      );
      const state = await waitPanel(page, '面板说查不了', (s) => s.kind === 'unavailable', 8_000);
      await sleep(500);
      const after = (await fontCalls(page)).length;
      expectThat(
        'F5',
        state.text === UNAVAILABLE && state.rows.length === 0,
        `模拟文档：面板写“${UNAVAILABLE}”`,
        brief(state),
      );
      expectThat('F5', after === before, '模拟文档不去问引擎', { before, after });
      await shot(page, 'f-5-mock', await dockClip(page));
    });

    await step('F6 全部关掉', page, async () => {
      await closeAllDocuments(page);
      const state = await waitPanel(page, '面板回到空状态', (s) => s.kind === 'noDocument', 8_000);
      expectThat(
        'F6',
        state.text === NO_DOCUMENT,
        `文档全关了：面板写“${NO_DOCUMENT}”`,
        brief(state),
      );
      await shot(page, 'f-6-closed', await dockClip(page));
    });
  } finally {
    await stop(run, 'F');
  }
}

// ---------- G：一份文档里很多款字体 ----------

async function sessionG() {
  const run = await start([]);
  const { page } = run;
  try {
    await newBlankDocument(page, 1);
    await menuItem(page, '窗口', '字体');
    await page.locator(FONTS).waitFor({ timeout: 5_000 });
    const placed = [];
    await step('G1 放一批不同字体的文字', page, async () => {
      const system = await engineRequest(page, 'font.system', {});
      const usable = system.fonts.filter((font) => font.embeddable);
      const picks = [
        ...usable.filter((font) => font.cjk).slice(0, 14),
        ...usable.filter((font) => !font.cjk).slice(0, 26),
      ];
      let y = 800;
      let version = 0;
      const skipped = [];
      for (const font of picks) {
        const info = await engineDoc(page);
        const attempt = await engineTry(page, 'comp.place', {
          docId: info.docId,
          baseVersion: info.version,
          pageId: info.pageIds[0],
          type: 'text',
          params: { content: 'Aa 12', size: 10, extra: { font: font.family } },
          at: [40, y],
        });
        y -= 18;
        if (attempt.err) {
          skipped.push({ family: font.family, error: attempt.err.message ?? attempt.err });
          continue;
        }
        placed.push(font.family);
        version = attempt.ok.version;
      }
      await waitFor(
        '界面的文档到了新版本',
        async () => (await uiState(page)).version >= version,
        10_000,
      );
      await canvasIdle(page);
      expectThat('G1', placed.length >= 20, '至少放成了 20 款不同的字体', {
        placed: placed.length,
        skipped,
      });
      observe('G1', { placed: placed.length, skipped, first: placed.slice(0, 5) });
    });

    await step('G2 列表和引擎一致、排序、滚动', page, async () => {
      const started = Date.now();
      const result = await checkPanel('G2', page, { timeout: 30_000 });
      observe('G2', { rows: result.state.rows.length, ms: Date.now() - started });
      expectThat(
        'G2',
        result.state.rows.length === placed.length,
        '每一款放过的字体在列表里一行（一共这么多行）',
        { rows: result.state.rows.length, placed: placed.length },
      );
      const states = result.state.rows.map((row) => row.state);
      observe('G2-states', [...new Set(states)]);
      const metrics = await page.evaluate((root) => {
        const panel = document.querySelector(root);
        const list = panel.querySelector('ul.mg-fonts-list');
        const summary = panel.querySelector('.mg-fonts-summary');
        const body = panel.querySelector('.mg-panel-body');
        const top = () => Math.round(summary.getBoundingClientRect().top);
        const before = { summaryTop: top(), scrollTop: list.scrollTop };
        list.scrollTop = list.scrollHeight;
        const lastRow = list.querySelector('li:last-child button').getBoundingClientRect();
        const box = list.getBoundingClientRect();
        const after = {
          summaryTop: top(),
          scrollTop: Math.round(list.scrollTop),
          lastRowInside: lastRow.top >= box.top - 1 && lastRow.bottom <= box.bottom + 1,
        };
        list.scrollTop = 0;
        return {
          before,
          after,
          listClient: list.clientHeight,
          listScroll: list.scrollHeight,
          listMinHeight: getComputedStyle(list).minHeight,
          bodyOverflows: body.scrollHeight > body.clientHeight + 1,
          bodyClient: body.clientHeight,
        };
      }, FONTS);
      observe('G2-scroll', metrics);
      expectThat(
        'G2',
        metrics.listScroll > metrics.listClient && metrics.after.scrollTop > 0,
        '行多了列表自己滚动',
        metrics,
      );
      expectThat(
        'G2',
        metrics.after.lastRowInside && metrics.after.summaryTop === metrics.before.summaryTop,
        '滚到底：最后一行露得全，顶上的“共 n 款字体”不跟着滚走',
        metrics,
      );
      expectThat('G2', !metrics.bodyOverflows, '面板整体不出滚动条（只有列表滚）', metrics);
      await shot(page, 'g-2-many-top', await dockClip(page));
      await page.evaluate((root) => {
        const list = document.querySelector(`${root} ul.mg-fonts-list`);
        list.scrollTop = list.scrollHeight;
      }, FONTS);
      await shot(page, 'g-2-many-bottom', await dockClip(page));
    });
  } finally {
    await stop(run, 'G');
  }
}

// ---------- H：识别过的扫描件 ----------

/** 活动文档第 `index` 页的识别状态。 */
function ocrPage(page, index) {
  return page.evaluate((at) => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId]?.ocr?.[at] ?? null;
  }, index);
}

async function sessionH() {
  const modelsDir = join(repo, 'models', 'ocr');
  if (!existsSync(modelsDir)) {
    observe('H', `没有本机的 OCR 模型（${modelsDir}），这一次没跑`);
    return;
  }
  const run = await start([corpus('freight-bl-composite.pdf')]);
  const { page } = run;
  try {
    await tilesSettled(page, 1);
    let baseline = [];
    await step('H1 识别之前', page, async () => {
      await menuItem(page, '窗口', '字体');
      await page.locator(FONTS).waitFor({ timeout: 5_000 });
      const result = await checkPanel('H1', page);
      baseline = result.state.rows.map(rowTuple);
      observe('H1', brief(result.state));
    });

    await step('H2 识别当前页', page, async () => {
      await page.getByRole('button', { name: '文字', exact: true }).click();
      await page.getByRole('menuitem', { name: '识别当前页文字' }).click();
      await page.locator('.mg-ocr-panel').waitFor({ timeout: 10_000 });
      const result = await waitFor(
        '第 1 页识别完',
        async () => {
          const state = await ocrPage(page, 0);
          return state && state.status !== 'running' ? state : null;
        },
        90_000,
        100,
      );
      const dock = await dockInfo(page, '识别');
      const shown = await panelShown(page);
      const before = (await fontCalls(page)).length;
      await sleep(800);
      const after = (await fontCalls(page)).length;
      observe('H2', {
        status: result.status,
        lines: result.lines?.length ?? null,
        recognitionTabs: dock?.tabs.map((t) => `${t.text}${t.active ? '*' : ''}`) ?? null,
        fontsPanelShown: shown,
      });
      // 识别结果只是界面里的数据，没有改文档：字体列表还是原来的；面板被盖住时不查
      if (!shown) {
        expectThat('H2', after === before, '识别面板盖住字体面板时，字体面板没有去查', {
          before,
          after,
        });
      }
      await shot(page, 'h-2-recognized-window');
    });

    await step('H3 写入文字层之后', page, async () => {
      await page
        .locator('.mg-ocr-panel')
        .getByRole('button', { name: '写入文字层', exact: true })
        .click();
      await waitFor(
        '状态栏说写好了',
        () =>
          page.evaluate(
            () =>
              window.__magpdf.store.getState().statusMessage?.text ===
              '第 1 页已写入文字层，保存后生效',
          ),
        15_000,
      );
      await showTab(page, '字体');
      const result = await checkPanel('H3', page, { timeout: 30_000 });
      const now = result.state.rows.map(rowTuple);
      const added = now.filter((row) => !baseline.some((b) => b[0] === row[0] && b[1] === row[1]));
      const removed = baseline.filter(
        (b) => !now.some((row) => row[0] === b[0] && row[1] === b[1]),
      );
      observe('H3', { before: baseline, after: now, added, removed, rows: brief(result.state) });
      expectThat(
        'H3',
        result.state.kind === 'done' && result.state.rows.length >= baseline.length,
        '写入文字层之后字体列表照常列出来，原来的字体一款不少',
        { removed, panel: brief(result.state) },
      );
      await shot(page, 'h-3-after-text-layer', await dockClip(page));
      await shot(page, 'h-3-after-text-layer-window');
    });
  } finally {
    await stop(run, 'H');
  }
}

// ---------- I：引擎重启 ----------

/**
 * 在界面的传输层上改界面发出去的 font.document（别的请求不动）：`delay` 毫秒之后才发（拉长“一批一批地查”，好在
 * 中途动手），`fail` 是一句话的话就不发、直接报这个错（模拟引擎答不上来）。都不给就恢复原样。
 * 只用在测试页面里，不碰程序代码；被它拦下的请求不会出现在 `fontCalls` 里。
 */
function shapeFontCalls(page, { delay = 0, fail = null } = {}) {
  return page.evaluate(
    ({ delay, fail }) => {
      const transport = window.__magpdfTransport;
      if (!transport.__fontsShape) {
        transport.__fontsShape = { delay: 0, fail: null, inner: transport.request };
        transport.request = (method, params) => {
          const shape = transport.__fontsShape;
          if (method !== 'font.document') return shape.inner(method, params);
          const run = () =>
            shape.fail !== null
              ? Promise.reject(new Error(shape.fail))
              : shape.inner(method, params);
          return shape.delay > 0
            ? new Promise((resolve) => setTimeout(resolve, shape.delay)).then(run)
            : run();
        };
      }
      transport.__fontsShape.delay = delay;
      transport.__fontsShape.fail = fail;
    },
    { delay, fail },
  );
}

/** 强制结束引擎进程，等界面说引擎重启了、画布重新画好，把提示条关掉。返回用了多久（毫秒）和提示条上的话。 */
async function killEngineAndWait(run) {
  const { page } = run;
  const pid = enginePid(run.app.pid);
  assert.ok(pid, '找到引擎进程');
  const killed = Date.now();
  process.kill(pid);
  await page.waitForSelector('.mg-notice', { timeout: 15_000 });
  await tilesSettled(page, 1);
  const ms = Date.now() - killed;
  const notice = await page.locator('.mg-notice .mg-notice-message').first().textContent();
  await page
    .locator('.mg-notice button')
    .first()
    .click()
    .catch(() => undefined);
  return { ms, pid, notice };
}

async function sessionI() {
  const file = copyFile('tests/out/perf/report-300-pages.pdf');
  const run = await start([file]);
  const { page } = run;
  try {
    await waitFor('文档打开了', async () => (await uiState(page)).pages === 300, 60_000);
    await tilesSettled(page, 1);
    await menuItem(page, '窗口', '字体');
    await page.locator(FONTS).waitFor({ timeout: 5_000 });
    await waitDone(page, 60_000);

    await step('I1 查到一半面板被盖住：停下，露出来从头再查', page, async () => {
      await shapeFontCalls(page, { delay: 250 });
      // 改一下文档触发重查（慢速：一批 250 ms，一轮约 4 秒）
      await placeDirect(page, { index: 0, text: 'slow scan', font: 'Arial' });
      await waitPanel(
        page,
        '查到 40 页以上',
        (s) => s.kind === 'scanning' && s.progress !== null && s.progress.now >= 40,
        15_000,
      );
      await showTab(page, '历史记录');
      await sleep(400);
      const c0 = (await fontCalls(page)).length;
      await sleep(1500);
      const c1 = (await fontCalls(page)).length;
      expectThat('I1', c1 === c0, '面板盖住之后，在途的一批回来就停，不再问下一批', {
        frozenAt: c0,
        later: c1,
      });
      const mark = (await fontCalls(page)).length;
      await showTab(page, '字体');
      const result = await checkPanel('I1 露出来之后', page, { timeout: 30_000 });
      const calls = (await fontCalls(page)).slice(mark);
      expectThat('I1', calls.length === 15, '上一轮没查完：露出来之后从头查一轮（300 页，15 批）', {
        batches: calls.length,
      });
      expectThat(
        'I1',
        rowFor(result.state, 'Arial') !== null,
        '最后列表里有新加的 Arial',
        brief(result.state),
      );
      observe('I1', { frozenAt: c0, later: c1, newRound: calls.length });
      await shapeFontCalls(page, {});
    });

    await step('I2 面板空闲时引擎被结束', page, async () => {
      const before = await panelState(page);
      const mark = await panelMark(page);
      const killed = await killEngineAndWait(run);
      await sleep(3000);
      const log = await panelLog(page, mark);
      const after = await waitPanel(
        page,
        '面板查完',
        (s) => ['done', 'none', 'failed'].includes(s.kind),
        15_000,
      );
      // 重启之后文档是重新载入的（没保存的修改从备份里恢复，来不及备份的就没了），字体列表要对得上重新载入的那一份
      const result = await checkPanel('I2 重启之后', page);
      const ui = await textComponents(page);
      const engine = await engineTextComponents(page);
      observe('I2', {
        restoreMs: killed.ms,
        notice: killed.notice,
        kinds: kindsOf(log),
        snapshots: log.length,
        before: brief(before),
        after: brief(after),
        textComponents: { ui, engine },
      });
      expectThat(
        'I2',
        kindsOf(log).every((kind) => ['scanning', 'done'].includes(kind)),
        '面板空闲时引擎重启：面板只在“在查”“列表”之间变，不出“读不出来”、不消失',
        kindsOf(log),
      );
      expectThat(
        'I2',
        JSON.stringify(ui) === JSON.stringify(engine),
        '重启之后界面里的文本组件和引擎里的一致',
        { ui, engine },
      );
      expectThat(
        'I2',
        result.state.kind === 'done',
        '重启之后面板是查完的列表',
        brief(result.state),
      );
      // 重启之后的引擎照样能查：改一下文档，面板跟着变
      await placeDirect(page, { index: 1, text: 'after restart', font: 'Courier New' });
      const state = await waitPanel(
        page,
        '面板多出 Courier New',
        (s) => s.kind === 'done' && rowFor(s, 'Courier New') !== null,
        30_000,
      );
      await checkPanel('I2 重启后改文档', page);
      observe('I2-after-edit', brief(state));
    });

    await step('I3 读不出来（模拟引擎报错）：重试、改文档自动重查', page, async () => {
      // 真的引擎重启只要 0.2 秒，面板自己就好了，读失败的样子碰不到；这里在传输层让 font.document 直接报错来看
      await shapeFontCalls(page, { fail: '引擎正在重启，请稍后再试' });
      await placeDirect(page, { index: 2, text: 'inject one', font: 'Verdana' });
      const state = await waitPanel(page, '面板读不出来', (s) => s.kind === 'failed', 15_000);
      observe('I3', { failed: state.failed, rows: state.rows.length, panel: brief(state) });
      await shot(page, 'i-3-failed', await dockClip(page));
      expectThat(
        'I3',
        state.failed.text === '字体列表读不出来' &&
          state.failed.role === 'alert' &&
          state.failed.retry === '重试',
        '读不出来：面板写“字体列表读不出来”（role=alert），带“重试”按钮',
        state.failed,
      );
      expectThat(
        'I3',
        state.failed.title === '引擎正在重启，请稍后再试',
        '悬停说明里是读失败的原因',
        state.failed.title,
      );
      // 去掉注入，点“重试”
      await shapeFontCalls(page, {});
      await page.locator(`${FONTS} button.mg-fonts-retry`).click();
      // 点下去的那一刻界面上还是旧的“读不出来”，要等它换成“在查”再看结果：直接等“查完”
      const done = await waitPanel(page, '重试之后查完', (s) => s.kind === 'done', 15_000).catch(
        () => null,
      );
      expectThat('I3', done !== null, '点“重试”之后重新查完', brief(await panelState(page)));
      await checkPanel('I3 重试之后', page);
      // 再读失败一次，这回不点重试，改一下文档：版本变了会自己重查
      await shapeFontCalls(page, { fail: '引擎正在重启，请稍后再试' });
      await placeDirect(page, { index: 3, text: 'inject two', font: 'Calibri' });
      await waitPanel(page, '又读不出来', (s) => s.kind === 'failed', 15_000);
      await shapeFontCalls(page, {});
      await placeDirect(page, { index: 4, text: 'recover', font: 'Consolas' });
      const recovered = await waitPanel(
        page,
        '改了文档之后自己好了',
        (s) => s.kind === 'done',
        15_000,
      ).catch(() => null);
      expectThat(
        'I3',
        recovered !== null,
        '读不出来的时候改了文档，面板自己重新查（不用点“重试”）',
        brief(await panelState(page)),
      );
      await checkPanel('I3 自己好了之后', page);
    });

    await step('I4 查到一半真的结束引擎', page, async () => {
      await shapeFontCalls(page, { delay: 250 });
      await placeDirect(page, { index: 5, text: 'kill me', font: 'Segoe UI' });
      await waitPanel(
        page,
        '查到 40 页以上',
        (s) => s.kind === 'scanning' && s.progress !== null && s.progress.now >= 40,
        15_000,
      );
      const mark = await panelMark(page);
      const killed = await killEngineAndWait(run);
      await shapeFontCalls(page, {});
      await sleep(3000);
      const log = await panelLog(page, mark);
      let state = await panelState(page);
      const sawFailed = kindsOf(log).includes('failed') || state?.kind === 'failed';
      if (state?.kind === 'failed') {
        await page.locator(`${FONTS} button.mg-fonts-retry`).click();
        state = await waitPanel(page, '重试之后查完', (s) => s.kind === 'done', 15_000).catch(() =>
          panelState(page),
        );
      }
      observe('I4', {
        restoreMs: killed.ms,
        notice: killed.notice,
        kinds: kindsOf(log),
        sawFailed,
        final: brief(state),
      });
      expectThat(
        'I4',
        state?.kind === 'done',
        '查到一半引擎没了：面板自己重新查完（或者显示“读不出来”点“重试”之后查完），最后是正常的列表',
        brief(state),
      );
      await checkPanel('I4 最后', page);
    });
  } finally {
    await stop(run, 'I', { expectedProblems: true });
  }
}

// ---------- J：请求还在引擎里的时候引擎被结束 ----------

/**
 * 点开面板、界面发出第一批 `font.document` 的同一刻结束引擎进程：新起的引擎第一次查字体要先建系统字体库
 * （实测第一批要 120 ms 以上），所以结束的时候这一批一定还在引擎里、没有答复。结束引擎的动作在脚本这边：
 * 测试页面里的传输层发出第一批之后马上调用脚本暴露进去的函数（只改测试页面里的对象，程序代码不动）。
 * 查的是：在途的这一批不会一直挂着，面板不会卡在“在查”、不会错写成“没有用到字体”，点“重试”之后能查完。
 * 面板自己好了还是要点“重试”照实记下来（《交互设计》：引擎重启、文档版本没变时不会自动重查，要点“重试”）。
 */
async function sessionJ() {
  const file = copyFile('tests/out/perf/report-300-pages.pdf');
  const run = await start([file]);
  const { page } = run;
  try {
    await waitFor('文档打开了', async () => (await uiState(page)).pages === 300, 60_000);
    await tilesSettled(page, 1);
    const pid = enginePid(run.app.pid);
    assert.ok(pid, '找到引擎进程');
    let killedAt = null;
    await page.exposeFunction('__killEngine', () => {
      killedAt = Date.now();
      process.kill(pid);
    });
    await page.evaluate(() => {
      const transport = window.__magpdfTransport;
      const inner = transport.request;
      window.__killOnNextFontCall = true;
      transport.request = (method, params) => {
        const pending = inner(method, params);
        if (method === 'font.document' && window.__killOnNextFontCall) {
          window.__killOnNextFontCall = false;
          window.__killedAt = performance.now();
          void window.__killEngine();
        }
        return pending;
      };
    });

    await step('J1 第一批发出的同一刻结束引擎', page, async () => {
      const before = await uiState(page);
      const mark = await panelMark(page);
      await menuItem(page, '窗口', '字体');
      await waitFor('引擎被结束了', () => killedAt !== null, 10_000, 5);
      await page.waitForSelector('.mg-notice', { timeout: 15_000 });
      await tilesSettled(page, 1);
      const restoreMs = Date.now() - killedAt;
      const notice = await page.locator('.mg-notice .mg-notice-message').first().textContent();
      await page
        .locator('.mg-notice button')
        .first()
        .click()
        .catch(() => undefined);
      await sleep(3000);
      const log = await panelLog(page, mark);
      const calls = await fontCalls(page);
      const killedPageAt = await page.evaluate(() => window.__killedAt);
      const after = await uiState(page);
      let state = await panelState(page);
      const kinds = kindsOf(log);
      const callBrief = calls.map((call) => ({
        afterKillMs: round(call.at - killedPageAt),
        size: call.ids.length,
        ms: call.ms === undefined ? null : round(call.ms),
        error: call.error ?? null,
      }));
      const hung = calls.filter((call) => call.ms === undefined);
      expectThat(
        'J1',
        hung.length === 0,
        '引擎被结束时在途的那一批不会一直挂着：不是收到答复就是收到错误',
        { calls: callBrief },
      );
      expectThat(
        'J1',
        !kinds.includes('none'),
        '面板没有错写成“这份文档里没有用到字体”（这份文档有字体）',
        { kinds },
      );
      expectThat(
        'J1',
        state !== null && state.kind !== 'scanning',
        '引擎重启完 3 秒之后面板不卡在“在查”：要么查完，要么写“读不出来”',
        brief(state),
      );
      const selfRecovered = state?.kind === 'done';
      const failedState = state?.kind === 'failed' ? state.failed : null;
      if (state?.kind === 'failed') {
        expectThat(
          'J1',
          state.failed?.retry === '重试' && state.list === null,
          '读不出来时有“重试”按钮，列表不显示',
          state.failed,
        );
        await shot(page, 'j-1-failed', await dockClip(page));
        await page.locator(`${FONTS} button.mg-fonts-retry`).click();
        state = await waitPanel(page, '重试之后查完', (s) => s.kind === 'done', 15_000).catch(() =>
          panelState(page),
        );
      }
      expectThat(
        'J1',
        state?.kind === 'done',
        '最多点一次“重试”，面板就是查完的列表',
        brief(state),
      );
      await checkPanel('J1 最后', page);
      observe('J1', {
        versionBefore: before.version,
        versionAfter: after.version,
        restoreMs,
        notice,
        kinds,
        calls: callBrief,
        selfRecovered,
        failedState,
        final: brief(state),
      });
      await shot(page, 'j-1-final', await dockClip(page));
    });
  } finally {
    await stop(run, 'J', { expectedProblems: true });
  }
}

// ---- 后面的会话 ----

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
  console.log(JSON.stringify(summary));
  if (findings.length > 0 || failures.length > 0) {
    console.log(`发现的问题 ${findings.length} 条，步骤失败 ${failures.length} 个`);
    console.log(JSON.stringify({ findings, failures }, null, 1));
    process.exitCode = 1;
  } else {
    console.log('字体面板：通过');
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
