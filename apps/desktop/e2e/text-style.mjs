/**
 * 字符面板、段落面板和字体（《用户手册》第 6 节）：在真的桌面程序里，把界面（字体下拉、字符/段落面板、选项栏）
 * 和引擎（`font.system`、`comp.update` 的字体参数、`edit.setTextFont`、缺字换字体）连起来跑一遍。
 *
 * 分四次起程序：
 *   A 空白的 A4：`font.system` 的内容 → 字体下拉（搜索、别名、键盘、打开用时、项数）→ 文本组件
 *     `ACME 上海 BL-0042` 依次改字体、粗体、斜体、字号、颜色、对齐、行距（每改一样一步撤销，全部撤销回原样，
 *     属性面板和字符面板一致）→ 直接给引擎一个不存在的字体 → 文字工具的“新建文字的样式”和编辑框联动
 *     → 菜单“文字”里的字符…、段落… → 另开一份空白文档做批量生成 30 张
 *   B color-devicergb.pdf 的副本：原有文字的字符面板（字体名对不对得上、改字号、改字体、中文换 Arial、颜色、
 *     段落面板灰着）；一轮字体的“引擎写出来的 PDF 字体名 → 界面显示什么”；再放一个带字体、粗体、颜色的
 *     文本组件，Ctrl+S 存回去
 *   C 重开 B 存好的文件：文本组件的参数、`substituted` 还在，改过字体的原有文字还是新字体、字读得出来
 *   D 几个测试 PDF（标准 14 字体、嵌入子集、不嵌入的宋体、提单、Type3 文字）：原有文字选中后面板怎么显示（字体名对应表），
 *     只能添加内容的页上面板灰着并说明原因
 *
 * 程序的行为和任务书、用户手册不一致时，那条断言照期望写：不过的记进“发现的问题”，脚本接着往下走，
 * 最后统一打印，并以非零退出码结束；脚本自己的步骤出了错（找不到元素、等不到状态）记进“步骤失败”，一样接着走。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/text-style.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_ONLY      只跑哪几次（字母，逗号隔开，如 A,B），调试脚本用；平常不设
 *
 * 结果打印成一行 JSON（各步实际看到的文字、数值、用时），截图存到 tests/out/e2e/text-style-*.png。
 * 测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  analyzeShot,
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
const work = mkdtempSync(join(tmpdir(), 'magpdf-text-style-e2e-'));
const only = (process.env.MAGPDF_E2E_ONLY ?? '').split(',').filter(Boolean);

/** 多行编辑框、单行输入框 */
const BOX = 'textarea.mg-canvas-text-edit.mg-canvas-text-box';
const LINE = 'input.mg-canvas-text-edit';
/** 面板的根 */
const CHAR = '.mg-character-panel';
const PARA = '.mg-paragraph-panel';
/** 缺字换字体的状态栏提示 */
const REPLACED = /字体已替换/;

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
      .screenshot({ path: join(shots, `text-style-failure-${name.split(' ')[0]}.png`) })
      .catch(() => undefined);
    // 把可能还开着的编辑框、下拉关掉，免得拖累后面的步骤
    await page.keyboard.press('Escape').catch(() => undefined);
  }
  summary.steps[name] = Number(((Date.now() - started) / 1000).toFixed(1));
}

// ---------- 读界面、引擎的状态 ----------

/** 现在的工具、新建文字的样式、活动文档的版本、选区。 */
function uiState(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return {
      tool: state.activeTool,
      newText: {
        font: state.textFont,
        bold: state.textBold,
        italic: state.textItalic,
        size: state.textSize,
        color: state.textColor,
        align: state.textAlign,
        lineHeight: state.textLineHeight,
      },
      version: doc?.snapshot.version ?? null,
      dirty: doc?.snapshot.dirty ?? null,
      selection: doc?.selection ?? [],
      pages: doc?.snapshot.pages.length ?? 0,
    };
  });
}

/** 活动文档里一个对象（任何一页）：编号、页序号、包围盒（页面坐标，pt）、组件（有的话）。 */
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
          values: o.component?.values ?? null,
          substituted: o.component?.substituted ?? null,
          added: o.added === true,
        };
      }
    }
    return null;
  }, id);
}

/** 某一页上的全部文本组件。 */
function textComponents(page, index = 0) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[index].objects
      .filter((o) => o.component?.kind === 'text')
      .map((o) => ({
        id: o.id,
        bbox: o.bbox,
        values: o.component.values,
        substituted: o.component.substituted ?? null,
      }));
  }, index);
}

/** 某一页上原有的文字对象（不是文本组件）：编号、包围盒、界面里的外观。 */
function originalTexts(page, index = 0) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[index].objects
      .filter((o) => o.type === 'text' && !o.component)
      .map((o) => ({ id: o.id, bbox: o.bbox, pickable: o.pickable !== false }));
  }, index);
}

/** 用编号选中对象（和点它一样，面板读的是选区）。 */
function selectObjects(page, ids) {
  return page.evaluate((ids) => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, ids);
  }, ids);
}

/** 引擎里的撤销记录：条数、现在在第几条、各条的名字。 */
async function history(page) {
  const { docId } = await engineDoc(page);
  const list = await engineRequest(page, 'history.list', { docId });
  return {
    count: list.entries.length,
    current: list.current,
    labels: list.entries.map((e) => e.label),
  };
}

/** 界面里的对象编号（`p0-7`）对应的引擎编号。 */
const engineIdOf = (uiId) => Number(String(uiId).split('-')[1]);

/** 引擎读出来的一段原有文字：`{ content, font, size, editable, reason? }`。 */
async function engineText(page, uiId) {
  const { docId } = await engineDoc(page);
  const [detail] = await engineRequest(page, 'obj.get', {
    docId,
    ids: [engineIdOf(uiId)],
    detail: 'text',
  });
  return detail.text;
}

/** 引擎读出来的填充色等：`{ fill, stroke }`（引擎的原样）。 */
async function engineStyle(page, uiId) {
  const { docId } = await engineDoc(page);
  const [detail] = await engineRequest(page, 'obj.get', {
    docId,
    ids: [engineIdOf(uiId)],
    detail: 'style',
  });
  return detail.style;
}

/** 整页放进画布。 */
async function fitView(page) {
  await page.evaluate(() => window.__magpdf.controller().fitPage());
  await canvasIdle(page);
}

/** 换工具：按 v / t（编辑框没开着时）。 */
async function useTool(page, tool) {
  if ((await uiState(page)).tool === tool) return;
  // 焦点在面板的输入框里时，v、t 是输入的字：先让焦点出来
  await blurFocus(page);
  await page.keyboard.press(tool === 'text' ? 't' : 'v');
  await waitFor(`工具换成 ${tool}`, async () => (await uiState(page)).tool === tool, 3_000);
}

/** 点页面第 `index` 页上的一点（页面坐标，pt）。 */
async function clickPage(page, x, y, index = 0) {
  let at = await pageToScreen(page, x, y, index);
  // 前面为了量字放大过视图：点要在画布里，不在就整页放回去
  const visible = await page.evaluate(
    ([px, py]) => {
      const rect = document.querySelector('.mg-canvas-gl').getBoundingClientRect();
      return px > rect.left + 4 && px < rect.right - 4 && py > rect.top + 4 && py < rect.bottom - 4;
    },
    [at.x, at.y],
  );
  if (!visible) {
    await fitView(page);
    at = await pageToScreen(page, x, y, index);
  }
  await page.mouse.click(at.x, at.y);
  return at;
}

/** 在已经开着的编辑框里输入：ASCII 一个个按键，别的整段插入（和输入法提交一段文字一样）。 */
async function typeText(page, text) {
  for (const part of text.split(/(\n)/)) {
    if (part === '\n') await page.keyboard.press('Enter');
    else if (/^[\x20-\x7e]*$/.test(part)) await page.keyboard.type(part);
    else await page.keyboard.insertText(part);
  }
}

/** 新建文字（用现在的“新建文字的样式”）：点一下、输入、Ctrl+Enter，等引擎做好、新组件被选中。 */
async function newText(page, x, y, text, index = 0) {
  const before = await uiState(page);
  await clickPage(page, x, y, index);
  await page.locator(BOX).waitFor({ timeout: 5_000 });
  await typeText(page, text);
  await page.keyboard.press('Control+Enter');
  await editSettled(page, before.version + 1, `新建文字“${text}”`);
  return waitFor(
    '新组件被选中',
    async () => {
      const state = await uiState(page);
      if (state.selection.length !== 1) return null;
      return objectById(page, state.selection[0]);
    },
    5_000,
  );
}

/** 取消选中（画面上不留选择框），工具不变。 */
async function clearSelection(page) {
  await selectObjects(page, []);
  await waitFor('取消选中', async () => (await uiState(page)).selection.length === 0, 3_000);
}

/** 让焦点离开输入框（Ctrl+Z 才会撤销文档，不是撤销输入框里的字）。 */
function blurFocus(page) {
  return page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
}

/** 撤销 `n` 次，每次等文档到下一版。 */
async function undo(page, n) {
  for (let i = 0; i < n; i++) {
    const version = (await uiState(page)).version;
    await blurFocus(page);
    await page.keyboard.press('Control+z');
    await editSettled(page, version + 1, `第 ${i + 1} 次撤销`);
  }
}

// ---------- 面板、字体下拉 ----------

/** 切到右上角的一个页签（属性、字符、段落）。 */
async function showPanel(page, name) {
  await page.locator('.dv-tab', { hasText: name }).first().click();
  const root = { 字符: CHAR, 段落: PARA }[name];
  if (root) await page.locator(root).waitFor({ state: 'visible', timeout: 5_000 });
}

const fontTrigger = (page) => page.locator(`${CHAR} button.mg-font-trigger`);
const optionsFontButton = (page) =>
  page.locator('.mg-options .mg-font-picker.mg-compact button[aria-label="字体"]');

/** 字符面板现在显示的：标题、字体、粗体斜体的状态、字号、颜色、替换提示、说明。 */
function charState(page) {
  return page.evaluate((root) => {
    const el = document.querySelector(root);
    if (!el) return null;
    const toggle = (label) => {
      const b = el.querySelector(`button[aria-label="${label}"]`);
      return b
        ? {
            pressed: b.getAttribute('aria-pressed') === 'true',
            disabled: b.disabled,
            title: b.title,
          }
        : null;
    };
    const font = el.querySelector('button.mg-font-trigger');
    const size = el.querySelector('input[aria-label="字号"]');
    const color = el.querySelector('input[aria-label="颜色"]');
    return {
      caption: el.querySelector('.mg-panel-caption')?.textContent ?? null,
      font: font?.querySelector('.mg-font-name')?.textContent ?? null,
      fontUnknown: font?.classList.contains('mg-font-unknown') ?? false,
      fontTitle: font?.title || null,
      fontDisabled: font?.disabled ?? null,
      bold: toggle('粗体'),
      italic: toggle('斜体'),
      size: size?.value ?? null,
      sizeDisabled: size?.disabled ?? null,
      sizeInvalid: size?.getAttribute('aria-invalid') === 'true',
      color: color?.value ?? null,
      colorDisabled: color?.disabled ?? null,
      substituted: el.querySelector('.mg-font-substituted')?.textContent ?? null,
      note: el.querySelector('.mg-style-note')?.textContent ?? null,
      readonly: el.querySelector('.mg-props-readonly')?.textContent?.trim() ?? null,
      hints: [...el.querySelectorAll('.mg-props-hint')].map((p) => p.textContent),
    };
  }, CHAR);
}

/** 段落面板现在显示的。 */
function paraState(page) {
  return page.evaluate((root) => {
    const el = document.querySelector(root);
    if (!el) return null;
    const toggle = (label) => {
      const b = el.querySelector(`button[aria-label="${label}"]`);
      return b
        ? {
            pressed: b.getAttribute('aria-pressed') === 'true',
            disabled: b.disabled,
            title: b.title,
          }
        : null;
    };
    const line = el.querySelector('input[aria-label="行距"]');
    return {
      caption: el.querySelector('.mg-panel-caption')?.textContent ?? null,
      left: toggle('靠左'),
      center: toggle('居中'),
      right: toggle('靠右'),
      lineHeight: line?.value ?? null,
      lineHeightDisabled: line?.disabled ?? null,
      hints: [...el.querySelectorAll('.mg-props-hint')].map((p) => p.textContent),
    };
  }, PARA);
}

/** 打开字体下拉，搜 `query`，点名字正好是 `name` 的那一项（`name` 不给就是 `query`）。 */
async function pickFont(page, trigger, query, name = query) {
  await trigger.click();
  const popup = page.locator('.mg-font-popup');
  await popup.waitFor({ timeout: 5_000 });
  await popup.locator('input[role="combobox"][aria-label="搜索字体"]').fill(query);
  const exact = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const option = popup.locator('[role="option"]').filter({ hasText: exact });
  await option.first().waitFor({ timeout: 5_000 });
  await option.first().click();
  await popup.waitFor({ state: 'detached', timeout: 5_000 });
}

/** 下拉里现在列出来的项（名字、是否置灰）、`aria-setsize`、高亮的那一项。 */
function popupState(page) {
  return page.evaluate(() => {
    const popup = document.querySelector('.mg-font-popup');
    if (!popup) return null;
    const options = [...popup.querySelectorAll('[role="option"]')];
    return {
      labels: options.map((o) => o.textContent),
      disabled: options
        .filter((o) => o.getAttribute('aria-disabled') === 'true')
        .map((o) => o.textContent),
      setsize: options.length > 0 ? Number(options[0].getAttribute('aria-setsize')) : 0,
      active: popup.querySelector('.mg-font-option.mg-active')?.textContent ?? null,
      selected: popup.querySelector('.mg-font-option.mg-selected')?.textContent ?? null,
      hint: popup.querySelector('.mg-font-hint')?.textContent ?? null,
    };
  });
}

// ---------- 起程序、量字 ----------

/** 起一个程序，连上，返回 `{ app, browser, page, scratch }`。 */
async function start(files, options = {}) {
  fontsSettled.clear();
  const launched = await launchApp(appBin, files, options);
  const { browser, page } = await connect(launched.port);
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  return { ...launched, browser, page };
}

async function stop({ app, browser, scratch }) {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await sleep(500);
  await cleanUp(scratch);
}

/** Ctrl+N，直接新建默认的空白文档（A4），等它画好。 */
async function newBlankDocument(page) {
  const count = await page.evaluate(() => window.__magpdf.store.getState().documentOrder.length);
  await page.keyboard.press('Control+n');
  const dialog = page.locator('dialog.mg-new-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  await waitFor(
    '空白文档打开了',
    () => page.evaluate((n) => window.__magpdf.store.getState().documentOrder.length > n, count),
    15_000,
  );
  await tilesSettled(page, 1);
}

/** 复制一份测试用的 PDF 到临时目录（不动仓库里的）。 */
function copyCorpus(name) {
  const dest = join(work, name);
  copyFileSync(join(repo, 'tests/corpus/synthetic', name), dest);
  return dest;
}

const round1 = (value) => Math.round(value * 10) / 10;

/**
 * 量一个对象的字迹：取消选中、挪开鼠标、整窗口截图，量对象包围盒（页面坐标，pt）所在的那一块，量完再选回来。
 * 看得清的话先把视图放大到 `zoom`、对象放在画布中间。`file` 给了就把那一块存成图。
 */
async function inspectInk(page, id, { zoom = 3, file = null, index = 0 } = {}) {
  const found = await objectById(page, id);
  assert.ok(found, `找不到 ${id}`);
  const index2 = found.page ?? index;
  await viewPageAt(
    page,
    zoom,
    { x: found.bbox.x + found.bbox.width / 2, y: found.bbox.y + found.bbox.height / 2 },
    index2,
  );
  const selection = (await uiState(page)).selection;
  await clearSelection(page);
  await parkMouse(page);
  await canvasIdle(page);
  const a = await pageToScreen(page, found.bbox.x, found.bbox.y, index2);
  const b = await pageToScreen(
    page,
    found.bbox.x + found.bbox.width,
    found.bbox.y + found.bbox.height,
    index2,
  );
  const region = { x: a.x - 8, y: a.y - 8, width: b.x - a.x + 16, height: b.y - a.y + 16 };
  const png = await page.screenshot({ scale: 'css' });
  const measured = await analyzeShot(page, png, region);
  // 两行的内容：上半、下半各量一次（斜体、居中要分行看）
  const half = region.height / 2;
  const first = await analyzeShot(page, png, { ...region, height: half });
  const second = await analyzeShot(page, png, { ...region, y: region.y + half, height: half });
  if (file) await page.screenshot({ path: join(shots, file), clip: region });
  if (selection.length > 0) await selectObjects(page, selection);
  return { ...measured, region, first, second };
}

// ---------- A：空白的 A4 ----------

async function sessionA() {
  const run = await start([]);
  const { page } = run;
  try {
    const problems = [];
    page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
    const statuses = await watchStatusTones(page);
    const warnings = async () => (await statuses()).filter((s) => s.tone === 'warning');
    await newBlankDocument(page);
    await parkMouse(page);
    let fonts = [];
    const familyOf = (name) =>
      fonts.find((f) => f.family === name || f.aliases.includes(name)) ?? null;

    // 1. 直接问引擎 font.system
    await step('1 font.system', page, async () => {
      const started = Date.now();
      const result = await engineRequest(page, 'font.system', {});
      const ms = Date.now() - started;
      fonts = result.fonts;
      const named = (name) => {
        const font = familyOf(name);
        return font
          ? {
              family: font.family,
              aliases: font.aliases,
              embeddable: font.embeddable,
              bold: font.bold,
              italic: font.italic,
              cjk: font.cjk,
            }
          : null;
      };
      const unembeddable = fonts.filter((f) => !f.embeddable).map((f) => f.family);
      const families = new Set(fonts.map((f) => f.family));
      expectThat('1', fonts.length > 0, 'font.system 有字体', fonts.length);
      expectThat('1', families.size === fonts.length, '族名不重复', {
        total: fonts.length,
        distinct: families.size,
      });
      for (const name of ['宋体', '微软雅黑', '黑体', 'Arial']) {
        expectThat('1', named(name) !== null, `系统字体里有“${name}”`, null);
      }
      observe('1', {
        count: fonts.length,
        ms,
        first5: fonts.slice(0, 5).map((f) => f.family),
        宋体: named('宋体'),
        微软雅黑: named('微软雅黑'),
        黑体: named('黑体'),
        Arial: named('Arial'),
        TimesNewRoman: named('Times New Roman'),
        unembeddable,
        cjkCount: fonts.filter((f) => f.cjk).length,
        withoutBold: fonts.filter((f) => !f.bold).length,
        withoutItalic: fonts.filter((f) => !f.italic).length,
      });
    });

    // 2. 字体下拉：在“新建文字的样式”那份字符面板里测（文字工具开着、什么也没选，不动文档）
    await step('2 字体下拉', page, async () => {
      await fitView(page);
      await useTool(page, 'text');
      await showPanel(page, '字符');
      const panel = await charState(page);
      expectThat(
        '2',
        panel?.caption === '新建文字的样式',
        '文字工具开着、没选东西：标题是“新建文字的样式”',
        panel?.caption,
      );
      const trigger = fontTrigger(page);
      // 打开用时：从按下去到列表里有行（页面里量），再到下一帧画出来
      const opens = [];
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => {
          window.__open = { down: 0, rows: 0, frame: 0 };
          document.addEventListener('pointerdown', () => (window.__open.down = performance.now()), {
            capture: true,
            once: true,
          });
          const watcher = new MutationObserver(() => {
            if (document.querySelector('.mg-font-popup .mg-font-option')) {
              watcher.disconnect();
              window.__open.rows = performance.now();
              requestAnimationFrame(() => (window.__open.frame = performance.now()));
            }
          });
          watcher.observe(document.body, { childList: true, subtree: true });
        });
        await trigger.click();
        await page.locator('.mg-font-popup .mg-font-option').first().waitFor({ timeout: 5_000 });
        await waitFor('下一帧画出来', () => page.evaluate(() => window.__open.frame > 0), 3_000);
        opens.push(
          await page.evaluate(() => ({
            toRowsMs: Math.round((window.__open.rows - window.__open.down) * 10) / 10,
            toFrameMs: Math.round((window.__open.frame - window.__open.down) * 10) / 10,
          })),
        );
        await page.keyboard.press('Escape');
        await page.locator('.mg-font-popup').waitFor({ state: 'detached', timeout: 3_000 });
      }
      // 项数：自动 + 系统字体
      await trigger.click();
      const popup = page.locator('.mg-font-popup');
      await popup.waitFor({ timeout: 5_000 });
      const search = popup.locator('input[role="combobox"][aria-label="搜索字体"]');
      const full = await popupState(page);
      expectThat(
        '2',
        full.setsize === fonts.length + 1,
        `列表项数（aria-setsize）等于 font.system 的 ${fonts.length} 个加上“自动”`,
        { setsize: full.setsize, fonts: fonts.length },
      );
      expectThat('2', full.labels[0] === '自动', '第一项是“自动”', full.labels.slice(0, 3));
      await page.screenshot({ path: join(shots, 'text-style-font-popup.png') });
      // 滚到底：最后一项出现
      await popup.locator('.mg-font-list').evaluate((el) => (el.scrollTop = el.scrollHeight));
      await waitFor(
        '滚到底之后列表里有最后一个字体',
        async () => (await popupState(page)).labels.includes(fonts.at(-1).family),
        3_000,
      );
      // 搜索：sim（别名 SimSun 对宋体）、宋、大小写
      const search1 = async (text) => {
        await search.fill(text);
        await waitFor(
          `搜“${text}”`,
          async () =>
            (await popupState(page)).setsize > 0 || (await popupState(page)).hint !== null,
          3_000,
        );
        return popupState(page);
      };
      const bySim = await search1('sim');
      await page.screenshot({ path: join(shots, 'text-style-font-popup-sim.png') });
      const bySong = await search1('宋');
      const bySimUpper = await search1('SIM');
      const none = await search1('zzzzqx');
      expectThat(
        '2',
        bySim.labels.includes('宋体'),
        '搜 sim 能按别名（SimSun）找到宋体',
        bySim.labels,
      );
      expectThat('2', bySong.labels.includes('宋体'), '搜“宋”能找到宋体', bySong.labels);
      expectThat(
        '2',
        JSON.stringify(bySimUpper.labels) === JSON.stringify(bySim.labels),
        '搜索不分大小写',
        {
          lower: bySim.labels,
          upper: bySimUpper.labels,
        },
      );
      expectThat(
        '2',
        none.labels.length === 0 && none.hint === '没有对得上的字体',
        '搜不到时写“没有对得上的字体”',
        none,
      );
      // 键盘：上下键换一项，回车选中
      await search.fill('Arial');
      await waitFor(
        '搜 Arial',
        async () => (await popupState(page)).labels.includes('Arial'),
        3_000,
      );
      const arial0 = await popupState(page);
      await page.keyboard.press('ArrowDown');
      const arial1 = await popupState(page);
      await page.keyboard.press('ArrowDown');
      const arial2 = await popupState(page);
      await page.keyboard.press('ArrowUp');
      const arial3 = await popupState(page);
      expectThat(
        '2',
        arial0.active === arial0.labels[0] &&
          arial1.active === arial0.labels[1] &&
          arial2.active === arial0.labels[2] &&
          arial3.active === arial0.labels[1],
        '上下键一次移一项（下、下、上之后停在第 2 项）',
        {
          labels: arial0.labels,
          steps: [arial0.active, arial1.active, arial2.active, arial3.active],
        },
      );
      await page.keyboard.press('Enter');
      await popup.waitFor({ state: 'detached', timeout: 3_000 });
      const afterEnter = (await uiState(page)).newText.font;
      expectThat('2', afterEnter === arial0.labels[1], '回车选中高亮的那一项', {
        chose: afterEnter,
        wanted: arial0.labels[1],
      });
      // Esc：不选，下拉关掉
      await trigger.click();
      await popup.waitFor({ timeout: 5_000 });
      await search.fill('宋');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Escape');
      await popup.waitFor({ state: 'detached', timeout: 3_000 });
      const afterEsc = (await uiState(page)).newText.font;
      expectThat('2', afterEsc === afterEnter, 'Esc 关掉下拉、不改字体', {
        before: afterEnter,
        after: afterEsc,
      });
      // 点“自动”回到自动
      await pickFont(page, trigger, '自动');
      expectThat(
        '2',
        (await uiState(page)).newText.font === '',
        '点“自动”之后新建文字的字体是自动',
        (await uiState(page)).newText.font,
      );
      observe('2', {
        opens,
        listSize: full.setsize,
        firstLabels: full.labels.slice(0, 5),
        sim: bySim.labels,
        song: bySong.labels,
        enterChose: afterEnter,
        escKept: afterEsc,
      });
      await page.screenshot({ path: join(shots, 'text-style-new-text-panel.png') });
    });

    // 3. 文本组件的字体、粗体、斜体、字号、颜色、对齐、行距
    let comp = null;
    let initial = null;
    await step('3 文本组件的样式', page, async () => {
      await fitView(page);
      await useTool(page, 'text');
      comp = await newText(page, 60, 130, 'ACME 上海 BL-0042\nB');
      initial = JSON.parse(JSON.stringify(comp.values));
      const id = comp.id;
      await showPanel(page, '字符');
      const panel0 = await charState(page);
      expectThat('3', panel0.caption === '选中的文本组件', '标题“选中的文本组件”', panel0.caption);
      expectThat(
        '3',
        panel0.font === '自动' && !panel0.bold.pressed && !panel0.italic.pressed,
        '一开始：自动、没有粗体斜体',
        panel0,
      );
      const log = [];
      const trigger = fontTrigger(page);
      const inkAfter = [];
      /** 做一件事，等引擎做完、组件参数合乎 `predicate`，返回新组件和多了几步历史。 */
      const change = async (name, action, predicate) => {
        const before = await history(page);
        const v0 = (await uiState(page)).version;
        await action();
        const now = await waitFor(
          `${name}：组件参数变了`,
          async () => {
            const c = await objectById(page, id);
            return c?.values && predicate(c) ? c : null;
          },
          8_000,
        );
        await waitFor(
          `${name}：文档到了新版本`,
          async () => (await uiState(page)).version > v0,
          5_000,
        );
        await canvasIdle(page);
        const after = await history(page);
        const steps = after.count - before.count;
        expectThat(`3 ${name}`, steps === 1, '改一样是一步撤销', {
          steps,
          labels: after.labels.slice(-2),
        });
        const entry = {
          name,
          steps,
          label: after.labels.at(-1),
          font: now.values.extra.font,
          bold: now.values.extra.bold,
          italic: now.values.extra.italic,
          size: now.values.size,
          color: now.values.color,
          align: now.values.extra.align,
          lineHeight: now.values.extra.lineHeight,
          substituted: now.substituted,
        };
        log.push(entry);
        return now;
      };
      const warnCount = async () => (await warnings()).length;
      const w0 = await warnCount();

      // S1 Arial：缺“上海”，提示一次
      const s1 = await change(
        'S1 字体 Arial',
        () => pickFont(page, trigger, 'Arial'),
        (c) => c.values.extra.font === 'Arial',
      );
      const panel1 = await waitFor(
        '替换提示出现',
        async () => {
          const state = await charState(page);
          return state.substituted ? state : null;
        },
        5_000,
      );
      expectThat(
        '3 S1',
        /上/.test(panel1.substituted) && /海/.test(panel1.substituted),
        '提示里说缺的是“上海”',
        panel1.substituted,
      );
      const replacement = s1.substituted;
      const replacementFont = replacement ? familyOf(replacement.font) : null;
      expectThat(
        '3 S1',
        replacement !== null &&
          replacement.chars.includes('上') &&
          replacement.chars.includes('海'),
        'comp.substituted 里记着缺的字“上”“海”',
        replacement,
      );
      expectThat(
        '3 S1',
        replacementFont !== null && replacementFont.cjk === true,
        '换上去的字体是 font.system 里某个有汉字的族',
        { replacement, replacementFont },
      );
      expectThat(
        '3 S1',
        panel1.substituted.includes(replacement?.font ?? '\0'),
        '提示里写着换上去的字体名',
        { text: panel1.substituted, replacement },
      );
      const warned = await waitFor(
        '状态栏黄字提示',
        async () => ((await warnCount()) > w0 ? await warnings() : null),
        5_000,
      );
      await sleep(600);
      const warnedAfter = await warnings();
      expectThat(
        '3 S1',
        warnedAfter.length === w0 + 1 && REPLACED.test(warnedAfter.at(-1).text),
        '状态栏黄字提示了一次“字体已替换”',
        warnedAfter.map((w) => w.text),
      );
      await page.screenshot({ path: join(shots, 'text-style-char-panel.png') });
      inkAfter.push({
        name: 'S1',
        ...(await inspectInk(page, id, { file: 'text-style-mixed-arial.png' })),
      });
      observe('3-S1', {
        hint: panel1.substituted,
        status: warned.at(-1).text,
        substituted: replacement,
      });

      // S2 宋体：提示消失；宋体没有粗体，按钮灰着
      await change(
        'S2 字体 宋体',
        () => pickFont(page, trigger, '宋体'),
        (c) => c.values.extra.font === '宋体',
      );
      const panel2 = await charState(page);
      expectThat(
        '3 S2',
        panel2.substituted === null,
        '换成宋体之后替换提示消失',
        panel2.substituted,
      );
      expectThat(
        '3 S2',
        panel2.bold.disabled === true && panel2.bold.title === '这款字体没有粗体',
        '宋体没有粗体：粗体按钮灰着、悬停说“这款字体没有粗体”',
        panel2.bold,
      );
      expectThat(
        '3 S2',
        (await warnings()).length === w0 + 1,
        '没有新的黄字提示',
        (await warnings()).map((w) => w.text),
      );

      // S3 微软雅黑：粗体能点
      await change(
        'S3 字体 微软雅黑',
        () => pickFont(page, trigger, '微软雅黑'),
        (c) => c.values.extra.font === '微软雅黑',
      );
      const panel3 = await charState(page);
      expectThat('3 S3', panel3.bold.disabled === false, '微软雅黑有粗体：按钮能点', panel3.bold);
      inkAfter.push({ name: 'S3', ...(await inspectInk(page, id)) });

      // S4 粗体：渲染变粗
      await change(
        'S4 粗体',
        () => page.locator(`${CHAR} button[aria-label="粗体"]`).click(),
        (c) => c.values.extra.bold === true,
      );
      const bold = await inspectInk(page, id, { file: 'text-style-bold.png' });
      inkAfter.push({ name: 'S4', ...bold });
      const massRatio = bold.mass / inkAfter.find((e) => e.name === 'S3').mass;
      expectThat('3 S4', massRatio > 1.12, '粗体之后字迹明显变粗（墨量至少多 12%）', {
        ratio: round1(massRatio * 100) / 100,
      });
      expectThat(
        '3 S4',
        (await charState(page)).bold.pressed === true,
        '粗体按钮亮着',
        await charState(page),
      );

      // S5 开着粗体换成没有粗体的字体：粗体一并关掉，同一步
      await change(
        'S5 粗体开着换宋体',
        () => pickFont(page, trigger, '宋体'),
        (c) => c.values.extra.font === '宋体' && c.values.extra.bold === false,
      );
      const panel5 = await charState(page);
      expectThat(
        '3 S5',
        panel5.bold.pressed === false && panel5.bold.disabled === true,
        '粗体关了、按钮灰着',
        panel5.bold,
      );

      // S6 Arial，S7 斜体：变斜
      await change(
        'S6 字体 Arial',
        () => pickFont(page, trigger, 'Arial'),
        (c) => c.values.extra.font === 'Arial',
      );
      const upright = await inspectInk(page, id);
      await change(
        'S7 斜体',
        () => page.locator(`${CHAR} button[aria-label="斜体"]`).click(),
        (c) => c.values.extra.italic === true,
      );
      const slanted = await inspectInk(page, id, { file: 'text-style-italic.png' });
      expectThat(
        '3 S7',
        slanted.first.slant - upright.first.slant > 3,
        'Arial 点斜体之后第一行变斜（上下重心的横向差多出 3 px 以上）',
        { upright: round1(upright.first.slant), italic: round1(slanted.first.slant) },
      );
      observe('3-S7', {
        uprightSlant: round1(upright.first.slant),
        italicSlant: round1(slanted.first.slant),
      });

      // S8 斜体开着换成没有斜体的微软雅黑：斜体一并关掉，同一步；按钮状态
      await change(
        'S8 斜体开着换微软雅黑',
        () => pickFont(page, trigger, '微软雅黑'),
        (c) => c.values.extra.font === '微软雅黑' && c.values.extra.italic === false,
      );
      const panel8 = await charState(page);
      const yahei = familyOf('微软雅黑');
      expectThat(
        '3 S8',
        panel8.italic.pressed === false && panel8.italic.disabled === !yahei.italic,
        '微软雅黑的斜体按钮：按 font.system 的 italic 字段灰着或能点',
        { panel: panel8.italic, italic: yahei.italic },
      );
      observe('3-S8', { italicButton: panel8.italic, boldButton: panel8.bold });

      // S9 字号 18，S10 颜色，S11 居中，S12 行距 1.5
      await change(
        'S9 字号 18',
        async () => {
          const size = page.locator(`${CHAR} input[aria-label="字号"]`);
          await size.fill('18');
          await size.press('Enter');
        },
        (c) => c.values.size === 18,
      );
      const heightBefore = (await objectById(page, id)).bbox.height;
      await change(
        'S10 颜色 #CC0000',
        async () => {
          const color = page.locator(`${CHAR} input[aria-label="颜色"]`);
          await color.fill('#CC0000');
          await color.press('Enter');
        },
        (c) => String(c.values.color).toLowerCase() === '#cc0000',
      );
      const red = await inspectInk(page, id, { file: 'text-style-red.png' });
      expectThat('3 S10', red.red > 50, '截图里字是红的（偏红的像素 50 个以上）', { red: red.red });
      await showPanel(page, '段落');
      await change(
        'S11 居中',
        () => page.locator(`${PARA} button[aria-label="居中"]`).click(),
        (c) => c.values.extra.align === 'center',
      );
      const centered = await inspectInk(page, id);
      // 第二行很短（B）：居中时它的横向中点和第一行的一样
      const midOf = (m) => (m.ink.left + m.ink.right) / 2;
      const centerDiff = midOf(centered.second) - midOf(centered.first);
      // 300% 缩放下 1 pt = 4 px；“B”两边的留白不一样，1.5 pt 以内算居中
      expectThat(
        '3 S11',
        Math.abs(centerDiff) <= 6,
        '居中：第二行（B）的横向中点和第一行的相差不超过 1.5 pt（6 px）',
        { first: midOf(centered.first), second: midOf(centered.second), diff: round1(centerDiff) },
      );
      observe('3-S11', { centerDiffPx: round1(centerDiff) });
      await change(
        'S12 行距 1.5',
        async () => {
          const line = page.locator(`${PARA} input[aria-label="行距"]`);
          await line.fill('1.5');
          await line.press('Enter');
        },
        (c) => c.values.extra.lineHeight === 1.5,
      );
      const heightAfter = (await objectById(page, id)).bbox.height;
      expectThat(
        '3 S12',
        Math.abs(heightAfter - heightBefore - 0.3 * 18) < 0.8,
        '两行、18 pt：行距 1.2→1.5，组件框多高 0.3×18=5.4 pt',
        { before: round1(heightBefore), after: round1(heightAfter) },
      );
      await selectObjects(page, [id]);
      const finalShot = await inspectInk(page, id, { file: 'text-style-final.png' });
      observe('3-final', {
        values: (await objectById(page, id)).values,
        mass: round1(finalShot.mass),
        heightPt: [round1(heightBefore), round1(heightAfter)],
      });

      // 属性面板里文本组件的“字体”一项也是字体下拉，和字符面板一致
      const charFinal = await (async () => {
        await showPanel(page, '字符');
        return charState(page);
      })();
      await showPanel(page, '属性');
      await page.locator('#mg-comp-extra-font').waitFor({ state: 'visible', timeout: 5_000 });
      const props = await page.evaluate(() => ({
        font: document.querySelector('#mg-comp-extra-font .mg-font-name')?.textContent ?? null,
        isPicker:
          document.querySelector('#mg-comp-extra-font')?.classList.contains('mg-font-trigger') ??
          false,
        size: document.querySelector('#mg-comp-size')?.value ?? null,
        color: document.querySelector('#mg-comp-color')?.value ?? null,
        bold: document.querySelector('#mg-comp-extra-bold')?.checked ?? null,
        italic: document.querySelector('#mg-comp-extra-italic')?.checked ?? null,
        align: document.querySelector('#mg-comp-extra-align')?.value ?? null,
        lineHeight: document.querySelector('#mg-comp-extra-line-height')?.value ?? null,
      }));
      await page.screenshot({ path: join(shots, 'text-style-props-panel.png') });
      expectThat(
        '3 属性面板',
        props.isPicker && props.font === charFinal.font,
        '属性面板里的“字体”是字体下拉，显示和字符面板一致',
        { props, char: charFinal.font },
      );
      expectThat(
        '3 属性面板',
        props.size === charFinal.size &&
          String(props.color).toLowerCase() === String(charFinal.color).toLowerCase(),
        '字号、颜色和字符面板一致',
        { props, char: { size: charFinal.size, color: charFinal.color } },
      );
      observe('3-props', {
        props,
        char: { font: charFinal.font, size: charFinal.size, color: charFinal.color },
      });

      // 4. 直接问引擎：一个不存在的字体 → 5001、“系统里没有…这款字体”
      const { docId, version } = await engineDoc(page);
      const bad = await engineTry(page, 'comp.update', {
        docId,
        baseVersion: version,
        compId: engineIdOf(id),
        params: { extra: { font: '不存在的字体 XYZ' } },
      });
      const err = bad.err ?? null;
      const message = err?.message ?? '';
      expectThat('4', err !== null && err.code === 5001, '不存在的字体：错误码 5001', err);
      expectThat(
        '4',
        /系统里没有/.test(message) && /这款字体/.test(message),
        'message 是“系统里没有…这款字体”那一句',
        message,
      );
      expectThat('4', (await uiState(page)).version === version, '被拒绝的修改没有让文档变版本', {
        before: version,
        after: (await uiState(page)).version,
      });
      observe('4', { error: err });

      // 全部撤销（12 步）：回到最初的样子
      const total = log.length;
      expectThat('3 步数', total === 12, '一共 12 步样式修改', total);
      await selectObjects(page, [id]);
      await undo(page, total);
      const restored = await objectById(page, id);
      expectThat(
        '3 撤销',
        JSON.stringify(restored.values) === JSON.stringify(initial),
        '全部撤销之后回到最初的样子',
        { initial, restored: restored.values },
      );
      expectThat(
        '3 撤销',
        restored.substituted === null,
        '撤销之后没有替换说明',
        restored.substituted,
      );
      summary.styleLog = log;
      summary.inkLog = inkAfter.map((e) => ({
        name: e.name,
        mass: round1(e.mass),
        slant: round1(e.slant),
        red: e.red,
      }));
    });

    // 6. 文字工具开着、什么也没选：新建文字的样式
    await step('6 新建文字的样式', page, async () => {
      await fitView(page);
      await useTool(page, 'text');
      await clearSelection(page);
      await showPanel(page, '字符');
      const cap = await charState(page);
      expectThat(
        '6',
        cap?.caption === '新建文字的样式',
        '文字工具开着、没选东西：字符面板标题“新建文字的样式”',
        cap?.caption,
      );
      const size = page.locator(`${CHAR} input[aria-label="字号"]`);
      // 定样式：微软雅黑、粗体、字号 20、颜色、居中、行距 1.5
      await pickFont(page, fontTrigger(page), '微软雅黑');
      await page.locator(`${CHAR} button[aria-label="粗体"]`).click();
      await size.fill('20');
      await size.press('Enter');
      const color = page.locator(`${CHAR} input[aria-label="颜色"]`);
      await color.fill('#0055AA');
      await color.press('Enter');
      await showPanel(page, '段落');
      const paraCaption = (await paraState(page))?.caption;
      expectThat(
        '6',
        paraCaption === '新建文字的样式',
        '段落面板标题也是“新建文字的样式”',
        paraCaption,
      );
      await page.locator(`${PARA} button[aria-label="居中"]`).click();
      const line = page.locator(`${PARA} input[aria-label="行距"]`);
      await line.fill('1.5');
      await line.press('Enter');
      const style = (await uiState(page)).newText;
      expectThat(
        '6',
        style.font === '微软雅黑' &&
          style.bold === true &&
          style.size === 20 &&
          String(style.color).toLowerCase() === '#0055aa' &&
          style.align === 'center' &&
          style.lineHeight === 1.5,
        '面板里定的样式都记进了新建文字的样式',
        style,
      );
      // 选项栏的字体、字号和面板同步
      const bar = {
        font: await optionsFontButton(page).locator('.mg-font-name').textContent(),
        size: await page.locator('.mg-options input[aria-label="字号"]').inputValue(),
      };
      expectThat(
        '6',
        bar.font === '微软雅黑' && bar.size === '20',
        '选项栏的字体、字号和面板同步',
        bar,
      );
      // 新建两行：参数都带上了
      const made = await newText(page, 60, 280, 'Line one\nSecond');
      expectThat(
        '6',
        made.values.size === 20 &&
          String(made.values.color).toLowerCase() === '#0055aa' &&
          made.values.extra.font === '微软雅黑' &&
          made.values.extra.bold === true &&
          made.values.extra.italic === false &&
          made.values.extra.align === 'center' &&
          made.values.extra.lineHeight === 1.5,
        '新建的两行文字带着面板里定的样式',
        made.values,
      );
      observe('6-new', { style, bar, made: made.values });
      await inspectInk(page, made.id, { file: 'text-style-new-text-styled.png' });

      // 新建文字的编辑框开着：点面板的粗体、换字体、改字号、点斜体：框不关，框里的字跟着变
      await clearSelection(page);
      await showPanel(page, '字符');
      const box = page.locator(BOX);
      await fitView(page);
      const scale = (await pageToScreen(page, 0, 0)).scale;
      const css = () =>
        box.evaluate((el) => {
          const s = getComputedStyle(el);
          return {
            weight: s.fontWeight,
            style: s.fontStyle,
            family: s.fontFamily,
            size: parseFloat(s.fontSize),
            active: document.activeElement === el,
          };
        });
      await clickPage(page, 60, 400);
      await box.waitFor({ timeout: 5_000 });
      await typeText(page, 'Open');
      const c0 = await css();
      const v0 = (await uiState(page)).version;
      await page.locator(`${CHAR} button[aria-label="粗体"]`).click();
      const c1 = await css();
      expectThat(
        '6 开着框',
        (await box.count()) === 1 && (await box.inputValue()) === 'Open',
        '点粗体：框不关，字还在',
        { boxes: await box.count(), value: await box.inputValue() },
      );
      expectThat('6 开着框', c0.weight !== c1.weight, '点粗体：框里的字粗细跟着变（fontWeight）', {
        before: c0.weight,
        after: c1.weight,
      });
      await pickFont(page, fontTrigger(page), 'Arial');
      const c2 = await css();
      expectThat(
        '6 开着框',
        (await box.count()) === 1 &&
          /Arial/.test(c2.family) &&
          !/微软雅黑/.test(c2.family.split(',')[0]),
        '换字体：框不关，框里的字体变成 Arial（fontFamily）',
        { boxes: await box.count(), family: c2.family },
      );
      expectThat('6 开着框', c2.active, '选完字体焦点回到编辑框', c2);
      await size.fill('30');
      const c3 = await waitFor(
        '框里的字号变成 30 pt',
        async () => {
          const c = await css();
          return Math.abs(c.size - 30 * scale) < 0.01 ? c : null;
        },
        3_000,
      );
      await size.press('Enter');
      const c3b = await css();
      expectThat('6 开着框', c3b.active, '字号框里回车之后焦点回到编辑框', c3b);
      await page.locator(`${CHAR} button[aria-label="斜体"]`).click();
      const c4 = await css();
      expectThat('6 开着框', c4.style === 'italic', '点斜体：框里的字变斜（fontStyle）', c4.style);
      expectThat(
        '6 开着框',
        (await uiState(page)).version === v0,
        '改样式期间没有提交（文档版本不变）',
        { before: v0, after: (await uiState(page)).version },
      );
      await page.keyboard.press('Control+Enter');
      await editSettled(page, v0 + 1, '提交带样式的新建文字');
      const styled = await waitFor(
        '新组件被选中',
        async () => {
          const state = await uiState(page);
          return state.selection.length === 1 ? objectById(page, state.selection[0]) : null;
        },
        5_000,
      );
      expectThat(
        '6 开着框',
        styled.values.content === 'Open' &&
          styled.values.extra.font === 'Arial' &&
          styled.values.extra.bold === false &&
          styled.values.extra.italic === true &&
          styled.values.size === 30,
        'Ctrl+Enter 之后组件是改过之后的样式（Arial、不粗、斜、30 pt）',
        styled.values,
      );
      observe('6-box', {
        before: c0,
        afterBold: c1,
        afterFont: c2,
        afterSize: c3,
        afterItalic: c4,
        component: styled.values,
      });

      // 改组件的编辑框开着时点面板的粗体：先提交内容再改样式，两步历史，没有丢字
      const center = await pageToScreen(
        page,
        styled.bbox.x + styled.bbox.width / 2,
        styled.bbox.y + styled.bbox.height / 2,
      );
      await clearSelection(page);
      await page.mouse.click(center.x, center.y);
      await box.waitFor({ timeout: 5_000 });
      const editLabel = await box.getAttribute('aria-label');
      expectThat(
        '6 组件框',
        editLabel === '编辑文本组件的文字',
        '文字工具单击组件：改组件的框',
        editLabel,
      );
      await page.keyboard.press('Control+End');
      await page.keyboard.type('+X');
      const h0 = await history(page);
      const v1 = (await uiState(page)).version;
      await showPanel(page, '字符');
      await page.locator(`${CHAR} button[aria-label="粗体"]`).click();
      await waitFor(
        '内容和粗体都生效了',
        async () => {
          const c = await objectById(page, styled.id);
          return c?.values.content === 'Open+X' && c.values.extra.bold === true ? c : null;
        },
        8_000,
      );
      await canvasIdle(page);
      const h1 = await history(page);
      expectThat(
        '6 组件框',
        (await box.count()) === 0,
        '点面板的粗体之后编辑框关了（内容交掉了）',
        await box.count(),
      );
      expectThat('6 组件框', h1.count - h0.count === 2, '先提交内容再改样式：两步历史', {
        before: h0.labels.slice(-1),
        added: h1.labels.slice(h0.count),
        version: [v1, (await uiState(page)).version],
      });
      observe('6-component-box', {
        labels: h1.labels.slice(h0.count),
        content: (await objectById(page, styled.id)).values.content,
      });

      // 编辑框开着时点右边的页签（字符 ↔ 段落）：看会怎么样
      const tabs = {};
      {
        await clearSelection(page);
        await clickPage(page, 60, 460);
        await box.waitFor({ timeout: 5_000 });
        await typeText(page, 'TabNew');
        const ver = (await uiState(page)).version;
        await showPanel(page, '段落');
        await waitFor('页签切过去了', async () => (await paraState(page)) !== null, 3_000);
        await waitFor(
          '编辑框的去向定了',
          async () => (await box.count()) === 0 || (await uiState(page)).version > ver,
          1_500,
        ).catch(() => null);
        const comps = (await textComponents(page)).map((c) => c.values.content);
        tabs.newTextBox = {
          boxesAfter: await box.count(),
          versionDelta: (await uiState(page)).version - ver,
          committedAsComponent: comps.includes('TabNew'),
          selection: (await uiState(page)).selection,
          paragraphCaption: (await paraState(page))?.caption,
        };
        await page.keyboard.press('Escape');
      }
      {
        const target =
          (await textComponents(page)).find((c) => c.values.content === 'TabNew') ?? styled;
        await showPanel(page, '字符');
        await clearSelection(page);
        const at = await pageToScreen(
          page,
          target.bbox.x + target.bbox.width / 2,
          target.bbox.y + target.bbox.height / 2,
        );
        await page.mouse.click(at.x, at.y);
        await box.waitFor({ timeout: 5_000 });
        await page.keyboard.press('Control+End');
        await page.keyboard.type('Z');
        const ver = (await uiState(page)).version;
        await showPanel(page, '段落');
        await waitFor('页签切过去了', async () => (await paraState(page)) !== null, 3_000);
        await waitFor(
          '编辑框的去向定了',
          async () => (await box.count()) === 0 || (await uiState(page)).version > ver,
          1_500,
        ).catch(() => null);
        const now = await objectById(page, target.id);
        tabs.componentBox = {
          boxesAfter: await box.count(),
          versionDelta: (await uiState(page)).version - ver,
          contentAfter: now?.values.content ?? null,
          selection: (await uiState(page)).selection,
          paragraphCaption: (await paraState(page))?.caption,
        };
        await page.keyboard.press('Escape');
      }
      await showPanel(page, '字符');
      observe('6-tabs', tabs);
      console.log(`编辑框开着时切字符/段落页签：${JSON.stringify(tabs)}`);
    });

    // 7. 菜单“文字 → 字符… / 段落…”
    await step('7 菜单：文字 → 字符…、段落…', page, async () => {
      await clearSelection(page);
      const menu = page.locator('.mg-menubar .mg-menu').filter({ hasText: /^文字$/ });
      const choose = async (label) => {
        await menu.click();
        await page
          .locator('.mg-menubar .mg-menu-item', {
            has: page.locator('.mg-menu-label', { hasText: label }),
          })
          .click();
      };
      const shown = {};
      await showPanel(page, '属性');
      await choose('字符…');
      await page.locator(CHAR).waitFor({ state: 'visible', timeout: 5_000 });
      shown.afterCharacter = {
        character: await page.locator(CHAR).isVisible(),
        paragraph: await page.locator(PARA).isVisible(),
      };
      expectThat(
        '7',
        shown.afterCharacter.character && !shown.afterCharacter.paragraph,
        '菜单“字符…”切到字符面板，段落面板不显示',
        shown.afterCharacter,
      );
      await showPanel(page, '属性');
      await choose('段落…');
      await page.locator(PARA).waitFor({ state: 'visible', timeout: 5_000 });
      shown.afterParagraph = {
        character: await page.locator(CHAR).isVisible(),
        paragraph: await page.locator(PARA).isVisible(),
      };
      expectThat(
        '7',
        shown.afterParagraph.paragraph && !shown.afterParagraph.character,
        '菜单“段落…”切到段落面板，字符面板不显示',
        shown.afterParagraph,
      );
      observe('7', shown);
      await page.screenshot({ path: join(shots, 'text-style-paragraph-panel.png') });
    });

    // 8. 批量生成：选了 Arial、内容 BOX-{n} 的文本组件加一个序号组件，生成 30 张
    await step('8 批量生成 30 张', page, async () => {
      await newBlankDocument(page);
      await fitView(page);
      await useTool(page, 'select');
      const palette = (label) =>
        page.locator('.mg-comp-item:not([disabled])', { hasText: label }).first();
      // 文本组件：从组件面板放，内容写 BOX-{n}，字体选 Arial
      await palette('文本').click();
      const v0 = (await uiState(page)).version;
      await clickPage(page, 60, 100);
      await editSettled(page, v0 + 1, '置入文本');
      const textId = await waitFor(
        '新文本被选中',
        async () => (await uiState(page)).selection[0] ?? null,
        5_000,
      );
      await showPanel(page, '属性');
      const content = page.locator('#mg-comp-content');
      await content.waitFor({ state: 'visible', timeout: 5_000 });
      await content.fill('BOX-{n}');
      await content.press('Control+Enter');
      await editSettled(page, v0 + 2, '内容改成 BOX-{n}');
      await showPanel(page, '字符');
      await pickFont(page, fontTrigger(page), 'Arial');
      await waitFor(
        '字体是 Arial',
        async () => (await objectById(page, textId))?.values.extra.font === 'Arial',
        8_000,
      );
      await canvasIdle(page);
      // 序号组件，总数 30
      await palette('序号').click();
      const v1 = (await uiState(page)).version;
      await clickPage(page, 60, 180);
      await editSettled(page, v1 + 1, '置入序号');
      await showPanel(page, '属性');
      const total = page.locator('#mg-comp-extra-total');
      await total.waitFor({ state: 'visible', timeout: 5_000 });
      await total.fill('30');
      await total.press('Enter');
      await editSettled(page, v1 + 2, '序号总数改成 30');
      // 批量生成
      await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
      await page
        .locator('.mg-menubar .mg-menu-item', {
          has: page.locator('.mg-menu-label', { hasText: '批量生成…' }),
        })
        .click();
      const dialog = page.locator('.mg-batch-dialog');
      await dialog.locator('tbody tr').first().waitFor({ timeout: 10_000 });
      const count = await dialog.locator('input').nth(0).inputValue();
      const preview = await dialog
        .locator('tbody tr')
        .evaluateAll((rows) =>
          rows.map((row) => [...row.children].map((cell) => cell.textContent).join(' | ')),
        );
      expectThat('8', count === '30', '对话框里的总数取序号组件的 30', count);
      const documentsBefore = await page.evaluate(
        () => window.__magpdf.store.getState().documentOrder.length,
      );
      const button = dialog.locator('button[type="submit"]');
      await waitFor('“生成”能点了', () => button.isEnabled(), 10_000);
      const started = Date.now();
      await button.click();
      await dialog.waitFor({ state: 'detached', timeout: 10_000 });
      await waitFor(
        '生成的 30 页新文档打开了',
        () =>
          page.evaluate((n) => {
            const state = window.__magpdf.store.getState();
            const doc = state.documents[state.activeDocumentId];
            return state.documentOrder.length > n && doc.snapshot.pages.length === 30;
          }, documentsBefore),
        60_000,
        100,
      );
      const ms = Date.now() - started;
      await tilesSettled(page, 1);
      // 抽第 1、15、30 张：引擎里读组件参数
      const { docId, pageIds } = await engineDoc(page);
      const sampled = [];
      for (const n of [1, 15, 30]) {
        const objects = await engineRequest(page, 'obj.list', { docId, pageId: pageIds[n - 1] });
        const text = objects.find((o) => o.comp?.type === 'text');
        sampled.push({
          page: n,
          content: text?.comp.params.content ?? null,
          font: text?.comp.params.extra.font ?? null,
          bold: text?.comp.params.extra.bold ?? null,
        });
        expectThat(
          `8 第 ${n} 张`,
          text !== undefined &&
            text.comp.params.content === `BOX-${n}` &&
            text.comp.params.extra.font === 'Arial',
          `文本组件内容 BOX-${n}、字体还是 Arial`,
          sampled.at(-1),
        );
      }
      await page.screenshot({ path: join(shots, 'text-style-batch-result.png') });
      observe('8', { totalInDialog: count, preview, ms, sampled });
    });

    summary.problems = problems;
    summary.statuses = await statuses();
  } finally {
    await stop(run);
  }
}

// ---------- B：color-devicergb.pdf 的副本 ----------

/** 选中一个原有的文字对象（用编号选，不依赖点得准），切到字符面板，等它读完字体、字号。 */
async function selectText(page, id) {
  await selectObjects(page, [id]);
  await showPanel(page, '字符');
  await waitFor(
    '字符面板读到原有文字',
    async () => {
      const state = await charState(page);
      return state?.caption === '选中的原有文字' && state.size !== null ? state : null;
    },
    8_000,
  );
  return settledChar(page);
}

/**
 * 每份文档的系统字体列表是面板第一次挂上之后才去问引擎的：读到之前，字体按钮显示 PDF 里的原名，
 * “对不上系统字体”的标记也还没有。所以每份文档第一次读要等读数停下来（600 ms 不变），之后 150 ms 就够。
 */
const fontsSettled = new Set();

async function settledChar(page) {
  const docId = await page.evaluate(() => window.__magpdf.store.getState().activeDocumentId);
  const quiet = fontsSettled.has(docId) ? 150 : 600;
  let last = '';
  let since = 0;
  const state = await waitFor(
    '字符面板的读数不再变',
    async () => {
      const now = await charState(page);
      const key = JSON.stringify(now);
      const at = Date.now();
      if (key !== last) {
        last = key;
        since = at;
        return null;
      }
      return at - since >= quiet ? now : null;
    },
    10_000,
    40,
  );
  fontsSettled.add(docId);
  return state;
}

async function sessionB(saved) {
  saved.path = copyCorpus('color-devicergb.pdf');
  const run = await start([saved.path]);
  const { page } = run;
  try {
    const statuses = await watchStatusTones(page);
    await tilesSettled(page, 1);
    await parkMouse(page);
    await fitView(page);
    const [first] = await originalTexts(page);
    assert.ok(first, '第 1 页上有原有的文字');
    const id = first.id;
    const trigger = fontTrigger(page);
    /** 等引擎读出来的字体名、字号合乎 `predicate`，返回读到的。 */
    const waitText = (what, predicate) =>
      waitFor(
        what,
        async () => {
          const text = await engineText(page, id);
          return predicate(text) ? text : null;
        },
        8_000,
      );

    // 5. 原有文字：字体按钮显示什么、改字号、改字体、中文换 Arial、颜色、段落面板
    await step('5 原有文字的字符面板', page, async () => {
      const original = await engineText(page, id);
      const panel0 = await selectText(page, id);
      expectThat('5', panel0.caption === '选中的原有文字', '标题“选中的原有文字”', panel0.caption);
      observe('5-first', { engine: original, panel: panel0 });
      await page.screenshot({ path: join(shots, 'text-style-original-helvetica.png') });
      // 改字号：10 → 14，基线起点不动
      const regionOf = async () => {
        const o = await originalTexts(page);
        const box = o.find((x) => x.id === id).bbox;
        const a = await pageToScreen(page, box.x - 3, box.y - 3);
        const b = await pageToScreen(page, box.x + 22, box.y + box.height + 8);
        return { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y };
      };
      const region = await regionOf();
      const measure = async () => {
        await selectObjects(page, []);
        await parkMouse(page);
        await canvasIdle(page);
        const m = await analyzeShot(page, await page.screenshot({ scale: 'css' }), region);
        await selectObjects(page, [id]);
        return m;
      };
      const before = await measure();
      const h0 = await history(page);
      const size = page.locator(`${CHAR} input[aria-label="字号"]`);
      await size.fill('14');
      await size.press('Enter');
      const afterSize = await waitText('读回的字号是 14', (t) => t.size === 14);
      await canvasIdle(page);
      const after = await measure();
      const h1 = await history(page);
      expectThat('5 字号', afterSize.size === 14, '改字号：引擎读回等于设的值 14', afterSize);
      expectThat(
        '5 字号',
        Math.abs(after.ink.left - before.ink.left) <= 1 &&
          Math.abs(after.stemBottom - before.stemBottom) <= 1,
        '字变大、基线起点（左边、基线）不动（相差不超过 1 px）',
        {
          before: { left: before.ink.left, baseline: before.stemBottom },
          after: { left: after.ink.left, baseline: after.stemBottom },
        },
      );
      expectThat(
        '5 字号',
        after.ink.bottom - after.ink.top > before.ink.bottom - before.ink.top,
        '画布上字变大了',
        { before: before.ink, after: after.ink },
      );
      expectThat('5 字号', h1.count === h0.count + 1, '一步撤销', {
        before: h0.labels,
        after: h1.labels,
      });
      observe('5-size', {
        label: h1.labels.at(-1),
        before: {
          left: before.ink.left,
          baseline: before.stemBottom,
          height: before.ink.bottom - before.ink.top,
        },
        after: {
          left: after.ink.left,
          baseline: after.stemBottom,
          height: after.ink.bottom - after.ink.top,
        },
      });

      // 改字体：Times New Roman；历史里叫“改字体”；撤销回到原样
      const shotBefore = await page.screenshot({ scale: 'css', clip: region });
      await pickFont(page, trigger, 'Times New Roman');
      const afterFont = await waitText('字体换成 Times New Roman', (t) => t.font !== original.font);
      await canvasIdle(page);
      const h2 = await history(page);
      const panelTimes = await waitFor(
        '面板显示 Times New Roman',
        async () => {
          const s = await charState(page);
          return s?.font === 'Times New Roman' ? s : null;
        },
        5_000,
      ).catch(async () => charState(page));
      const shotAfter = await page.screenshot({ scale: 'css', clip: region });
      expectThat('5 字体', !shotBefore.equals(shotAfter), '画布上字变了', 'same');
      expectThat(
        '5 字体',
        h2.labels.at(-1) === '改字体',
        '历史里那一步叫“改字体”',
        h2.labels.at(-1),
      );
      expectThat(
        '5 字体',
        panelTimes?.font === 'Times New Roman',
        '换完之后字体按钮显示 Times New Roman',
        panelTimes?.font,
      );
      observe('5-font', {
        pdfFont: afterFont.font,
        panelFont: panelTimes?.font,
        label: h2.labels.at(-1),
      });
      await undo(page, 1);
      const undone = await engineText(page, id);
      expectThat(
        '5 字体',
        undone.font === original.font && undone.size === 14,
        '撤销之后字体回到原来的名字（字号还是 14）',
        { original: original.font, now: undone },
      );
      await undo(page, 1);
      const undone2 = await engineText(page, id);
      expectThat('5 字号', undone2.size === original.size, '再撤销一步字号回到原来的', {
        original: original.size,
        now: undone2.size,
      });

      // 引擎写出来的 PDF 字体名 → 界面显示什么：一轮字体（英文文字）
      const table = [];
      const families = [
        ['Arial', false, false],
        ['Arial', true, false],
        ['Arial', false, true],
        ['Times New Roman', false, false],
        ['Times New Roman', true, true],
        ['Courier New', false, false],
        ['Verdana', false, false],
        ['Calibri', true, false],
        ['Segoe UI', false, false],
        ['Consolas', false, false],
      ];
      await selectText(page, id);
      for (const [family, bold, italic] of families) {
        const { docId, version } = await engineDoc(page);
        const attempt = await engineTry(page, 'edit.setTextFont', {
          docId,
          baseVersion: version,
          id: engineIdOf(id),
          font: { family, bold, italic },
        });
        if (attempt.err) {
          table.push({ family, bold, italic, error: attempt.err.message ?? attempt.err });
          continue;
        }
        await waitFor(
          '文档到了新版本',
          async () => (await uiState(page)).version >= attempt.ok.version,
          5_000,
        );
        await canvasIdle(page);
        // 重选一次，让面板重新读
        await selectObjects(page, []);
        const read = await selectText(page, id);
        table.push({
          chosen: `${family}${bold ? ' 粗' : ''}${italic ? ' 斜' : ''}`,
          pdfFont: attempt.ok.font,
          panelFont: read.font,
          panelBold: read.bold.pressed,
          panelItalic: read.italic.pressed,
          unknown: read.fontUnknown,
          note: read.note,
        });
      }
      observe('5-name-table', table);
      for (const row of table) {
        if (row.error) continue;
        const wantBold = row.chosen.includes('粗');
        const wantItalic = row.chosen.includes('斜');
        const family = row.chosen.replace(/ 粗| 斜/g, '');
        expectThat(
          `5 字体名 ${row.chosen}`,
          row.panelFont === family &&
            row.panelBold === wantBold &&
            row.panelItalic === wantItalic &&
            !row.unknown,
          '引擎写出来的 PDF 字体名，界面对回原来选的族和粗体斜体',
          row,
        );
      }
      // 回到最初：撤销这一轮字体试验（每个字体一步）
      const tried = table.filter((row) => !row.error).length;
      await blurFocus(page);
      await undo(page, tried);
      const back = await engineText(page, id);
      expectThat(
        '5 撤销',
        back.font === original.font &&
          back.size === original.size &&
          back.content === original.content,
        '撤销这一轮之后字体、字号、内容回到原来的',
        { original, back },
      );

      // 中文文字换 Arial：先在原位把文字改成中文（引擎自己挑一款有汉字的系统字体）
      await useTool(page, 'select');
      const textNow = (await originalTexts(page)).find((x) => x.id === id);
      const at = await pageToScreen(
        page,
        textNow.bbox.x + 3,
        textNow.bbox.y + textNow.bbox.height / 2,
      );
      const vChinese = (await uiState(page)).version;
      await page.mouse.dblclick(at.x, at.y);
      const input = page.locator(LINE);
      await input.waitFor({ timeout: 5_000 });
      await input.fill('提单号 0042');
      await input.press('Enter');
      await editSettled(page, vChinese + 1, '原位改成中文');
      // 整行改字：汉字缺字形，换成黑体另成一个对象，原来的编号留给它；数字原字体（Helvetica）写得出，是这一行里的另一个对象
      const chinese = await waitText('汉字那一段成了中文', (t) => t.content === '提单号');
      const lineNow = await engineRequest(page, 'text.line', {
        docId: (await engineDoc(page)).docId,
        id: engineIdOf(id),
      });
      expectThat(
        '5 中文',
        lineNow.text === '提单号 0042' &&
          lineNow.ids.length === 2 &&
          lineNow.ids[0] === engineIdOf(id),
        '整行读出来是“提单号 0042”：汉字（原编号）和数字是这一行里的两个对象',
        lineNow,
      );
      const panelCn = await selectText(page, id);
      const replacedStatus = (await statuses()).filter((s) => REPLACED.test(s.text)).at(-1) ?? null;
      observe('5-chinese', { engine: chinese, panel: panelCn, status: replacedStatus });
      expectThat(
        '5 中文',
        panelCn.font !== null && panelCn.font !== '',
        '中文文字：字体按钮有显示',
        panelCn.font,
      );
      expectThat(
        '5 中文',
        !panelCn.fontUnknown,
        '引擎给中文文字挑的系统字体：界面对得上一款系统字体',
        { pdfFont: chinese.font, panel: panelCn.font },
      );
      // 在字体下拉里选 Arial：Arial 没有汉字
      const vBefore = (await uiState(page)).version;
      const hBefore = await history(page);
      const warnBefore = (await statuses()).filter((s) => s.tone === 'warning').length;
      await pickFont(page, trigger, 'Arial');
      const warned = await waitFor(
        '状态栏黄字提示',
        async () => {
          const list = (await statuses()).filter((s) => s.tone === 'warning');
          return list.length > warnBefore ? list.at(-1) : null;
        },
        8_000,
      );
      const panelAfter = await waitFor(
        '控件退回原值',
        async () => {
          const s = await charState(page);
          return s?.font === panelCn.font ? s : null;
        },
        5_000,
      ).catch(async () => charState(page));
      const hAfter = await history(page);
      const unchanged = await engineText(page, id);
      expectThat(
        '5 中文换 Arial',
        /[提单号]/.test(warned.text),
        '状态栏黄字写了缺哪些字',
        warned.text,
      );
      expectThat('5 中文换 Arial', panelAfter.font === panelCn.font, '控件退回原来的字体', {
        before: panelCn.font,
        after: panelAfter.font,
      });
      expectThat(
        '5 中文换 Arial',
        (await uiState(page)).version === vBefore &&
          hAfter.count === hBefore.count &&
          unchanged.font === chinese.font,
        '文档没变（版本、历史、字体名都不变）',
        {
          version: [vBefore, (await uiState(page)).version],
          history: [hBefore.count, hAfter.count],
          font: [chinese.font, unchanged.font],
        },
      );
      // 直接问引擎：错误码
      const { docId, version } = await engineDoc(page);
      const direct = await engineTry(page, 'edit.setTextFont', {
        docId,
        baseVersion: version,
        id: engineIdOf(id),
        font: { family: 'Arial', bold: false, italic: false },
      });
      expectThat(
        '5 中文换 Arial',
        direct.err?.code === 4003,
        '直接调 edit.setTextFont：错误码 4003（E_FONT_UNUSABLE）',
        direct.err ?? direct.ok,
      );
      observe('5-chinese-arial', {
        status: warned,
        tone: warned.tone,
        direct: direct.err ?? direct.ok,
        panelBefore: panelCn.font,
        panelAfter: panelAfter.font,
      });
      await page.screenshot({ path: join(shots, 'text-style-chinese-to-arial.png') });

      // 颜色能改
      await selectText(page, id);
      const color = page.locator(`${CHAR} input[aria-label="颜色"]`);
      await color.fill('#0000FF');
      await color.press('Enter');
      const styleDone = await waitFor(
        '填充色变成蓝色',
        async () => {
          const read = await selectText(page, id);
          return String(read.color).toLowerCase() === '#0000ff' ? read : null;
        },
        8_000,
      ).catch(async () => charState(page));
      const fill = await engineStyle(page, id);
      expectThat(
        '5 颜色',
        String(styleDone.color).toLowerCase() === '#0000ff',
        '颜色能改：面板读回 #0000FF',
        styleDone.color,
      );
      observe('5-color', { panel: styleDone.color, engineFill: fill });

      // 段落面板：控件灰着并有那句说明
      await showPanel(page, '段落');
      const para = await paraState(page);
      expectThat(
        '5 段落',
        para.left?.disabled &&
          para.center?.disabled &&
          para.right?.disabled &&
          para.lineHeightDisabled === true,
        '原有文字：对齐、行距灰着',
        para,
      );
      expectThat(
        '5 段落',
        para.hints.some((h) => h.includes('原有文字的对齐和行距暂时不能改')),
        '有“原有文字的对齐和行距暂时不能改”那句说明',
        para.hints,
      );
      observe('5-paragraph', para);
      await page.screenshot({ path: join(shots, 'text-style-original-text.png') });
    });

    // 9a. 改过字体的原有文字、带字体粗体颜色的文本组件，存盘
    await step('9a 放字体、粗体、颜色的文本组件并保存', page, async () => {
      // 原有文字改成宋体（字还是中文），留在文档里
      const chineseBefore = await engineText(page, id);
      await selectText(page, id);
      await pickFont(page, trigger, '宋体');
      const song = await waitText(
        '字体换成宋体',
        (t) => t.content === '提单号' && t.font !== chineseBefore.font,
      );
      await canvasIdle(page);
      const songPanel = await waitFor(
        '面板显示宋体',
        async () => {
          const s = await selectText(page, id);
          return s.font === '宋体' ? s : null;
        },
        5_000,
      ).catch(async () => charState(page));
      expectThat('9a', songPanel.font === '宋体', '引擎写出来的名字（宋体）界面对得回“宋体”', {
        pdfFont: song.font,
        panel: songPanel.font,
      });
      // 文本组件：ACME 上海 BL-0042，Arial，粗体，#CC0000
      await useTool(page, 'text');
      await clearSelection(page);
      const made = await newText(page, 30, 100, 'ACME 上海 BL-0042');
      await showPanel(page, '字符');
      await pickFont(page, trigger, 'Arial');
      await waitFor(
        '字体是 Arial',
        async () => (await objectById(page, made.id))?.values.extra.font === 'Arial',
        8_000,
      );
      await page.locator(`${CHAR} button[aria-label="粗体"]`).click();
      await waitFor(
        '粗体生效',
        async () => (await objectById(page, made.id))?.values.extra.bold === true,
        8_000,
      );
      const red = page.locator(`${CHAR} input[aria-label="颜色"]`);
      await red.fill('#CC0000');
      await red.press('Enter');
      const final = await waitFor(
        '颜色生效',
        async () => {
          const c = await objectById(page, made.id);
          return String(c?.values.color).toLowerCase() === '#cc0000' ? c : null;
        },
        8_000,
      );
      expectThat(
        '9a',
        final.substituted?.chars?.includes('上') === true,
        '保存前：substituted 里记着缺的“上海”',
        final.substituted,
      );
      // 保存
      await useTool(page, 'select');
      const before = statSync(saved.path);
      await blurFocus(page);
      await page.keyboard.press('Control+s');
      await waitFor(
        '保存后文档是干净的',
        async () => (await uiState(page)).dirty === false,
        15_000,
      );
      const after = statSync(saved.path);
      expectThat('9a', after.mtimeMs > before.mtimeMs, '保存后文件的修改时间变了', {
        before: before.mtimeMs,
        after: after.mtimeMs,
      });
      saved.expected = {
        component: { values: final.values, substituted: final.substituted },
        original: { content: song.content, font: song.font, size: song.size },
      };
      observe('9a', { saved: saved.expected, bytes: [before.size, after.size] });
    });

    summary.statusesB = await statuses();
  } finally {
    await stop(run);
  }
}

// ---------- C：重开 B 存好的文件 ----------

async function sessionC(saved) {
  if (!saved.path || !saved.expected) {
    failures.push({ step: '会话 C', error: '前面的保存没做完，没有可重开的文件' });
    return;
  }
  const run = await start([saved.path]);
  const { page } = run;
  try {
    await tilesSettled(page, 1);
    await parkMouse(page);
    await fitView(page);
    await step('9b 重开：参数、替换说明、改过字体的文字', page, async () => {
      const comps = await textComponents(page);
      const comp = comps.find((c) => c.values.content === 'ACME 上海 BL-0042');
      expectThat(
        '9b',
        comp !== undefined,
        '重开后文本组件还在',
        comps.map((c) => c.values.content),
      );
      assert.ok(comp, '找得到文本组件');
      expectThat(
        '9b',
        comp.values.extra.font === 'Arial' &&
          comp.values.extra.bold === true &&
          String(comp.values.color).toLowerCase() === '#cc0000',
        '字体、粗体、颜色还是存盘前的（Arial、粗体、#CC0000）',
        comp.values,
      );
      expectThat(
        '9b',
        comp.substituted?.chars?.includes('上') === true &&
          comp.substituted?.chars?.includes('海') === true,
        '重开后 substituted 还在（上海）',
        comp.substituted,
      );
      expectThat(
        '9b',
        JSON.stringify(comp.values) === JSON.stringify(saved.expected.component.values),
        '参数和存盘前的一模一样',
        { saved: saved.expected.component.values, now: comp.values },
      );
      // 面板也显示它
      await selectObjects(page, [comp.id]);
      await showPanel(page, '字符');
      const panel = await waitFor(
        '字符面板读到组件',
        async () => {
          const s = await charState(page);
          return s?.caption === '选中的文本组件' ? s : null;
        },
        5_000,
      );
      expectThat(
        '9b',
        panel.font === 'Arial' && panel.bold.pressed && panel.substituted !== null,
        '字符面板：Arial、粗体亮着、有替换提示',
        panel,
      );
      // 改过字体的原有文字
      const [original] = await originalTexts(page);
      const text = await engineText(page, original.id);
      expectThat(
        '9b',
        text.content === saved.expected.original.content,
        '改过字的原有文字重开后文字还在、读得出来（obj.get）',
        { saved: saved.expected.original, now: text },
      );
      expectThat(
        '9b',
        text.font === saved.expected.original.font,
        '重开后 PDF 字体名和存盘前一样（还是改后的字体）',
        { saved: saved.expected.original.font, now: text.font },
      );
      const panelText = await selectText(page, original.id);
      expectThat('9b', panelText.font === '宋体', '字符面板显示改后的字体“宋体”', {
        pdfFont: text.font,
        panel: panelText.font,
      });
      observe('9b', {
        component: comp.values,
        substituted: comp.substituted,
        panel: panel.font,
        original: text,
        originalPanel: panelText.font,
      });
      await page.screenshot({ path: join(shots, 'text-style-reopened.png') });
    });
  } finally {
    await stop(run);
  }
}

// ---------- D：几个测试 PDF 里的原有文字 ----------

async function sessionD() {
  const names = [
    'text-standard14.pdf',
    'text-cid-cjk-nonembedded.pdf',
    'text-truetype-embedded.pdf',
    'freight-bl-composite.pdf',
    // 有 Type3 文字，重写会丢掉它，所以只能添加内容
    'text-type3.pdf',
  ];
  const files = names.map((name) => copyCorpus(name));
  const run = await start(files);
  const { page } = run;
  try {
    await waitFor(
      '文档都打开',
      () =>
        page.evaluate(
          (n) => window.__magpdf.store.getState().documentOrder.length === n,
          names.length,
        ),
      30_000,
    );
    const table = [];
    const frozenPanels = [];
    for (const name of names) {
      await step(`D ${name}`, page, async () => {
        await page.locator('.mg-doc-tab-title', { hasText: name }).click();
        await waitFor(
          `${name} 成了当前文档`,
          () =>
            page.evaluate((title) => {
              const state = window.__magpdf.store.getState();
              return state.documents[state.activeDocumentId]?.snapshot.name === title;
            }, name),
          10_000,
        );
        await tilesSettled(page, 1);
        await parkMouse(page);
        const texts = await originalTexts(page);
        const seen = new Set();
        for (const entry of texts) {
          const detail = await engineText(page, entry.id);
          const key = `${detail.font}|${detail.size}`;
          if (seen.has(detail.font)) continue;
          seen.add(detail.font);
          const panel = await selectText(page, entry.id);
          const para = null;
          table.push({
            file: name,
            id: entry.id,
            pdfFont: detail.font,
            size: detail.size,
            editable: detail.editable,
            panelFont: panel.font,
            unknown: panel.fontUnknown,
            fontTitle: panel.fontTitle,
            bold: panel.bold,
            italic: panel.italic,
            note: panel.note,
            readonly: panel.readonly,
            disabled: panel.fontDisabled,
            key,
            para,
          });
          if (panel.readonly) {
            frozenPanels.push({
              file: name,
              readonly: panel.readonly,
              fontDisabled: panel.fontDisabled,
              sizeDisabled: panel.sizeDisabled,
              boldDisabled: panel.bold?.disabled,
              colorDisabled: panel.colorDisabled,
            });
          }
        }
        await page.screenshot({
          path: join(shots, `text-style-font-${name.replace('.pdf', '')}.png`),
        });
      });
    }
    observe('D-font-table', table);
    observe('D-frozen', frozenPanels.slice(0, 4));
    const frozenOnes = table.filter((row) => row.readonly);
    expectThat(
      'D',
      frozenOnes.length > 0 && frozenOnes.every((row) => row.disabled === true),
      '只能添加内容的页上原有文字：面板灰着、有原因（锁形提示）',
      frozenPanels.slice(0, 3),
    );
    for (const row of table) {
      console.log(
        `字体名 ${row.file}：${row.pdfFont}（${row.size} pt）→ 面板显示“${row.panelFont}”${row.unknown ? '（对不上系统字体）' : ''}`,
      );
    }
  } finally {
    await stop(run);
  }
}

const saved = { path: null, expected: null };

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
  await runSession('B', () => sessionB(saved));
  await runSession('C', () => sessionC(saved));
  await runSession('D', () => sessionD());
  console.log(JSON.stringify(summary));
  if (findings.length > 0 || failures.length > 0) {
    console.log(`发现的问题 ${findings.length} 条，步骤失败 ${failures.length} 个`);
    console.log(JSON.stringify({ findings, failures }, null, 1));
    process.exitCode = 1;
  } else {
    console.log('字符面板和字体：通过');
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
