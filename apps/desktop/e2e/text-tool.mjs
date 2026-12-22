/**
 * 文字工具和多行原位编辑（《用户手册》第 6 节）：在真的桌面程序里，把界面（文字工具、多行编辑框、选项栏）和引擎
 * （文本组件的生成、撤销记录、保存）连起来跑一遍，重点是找连起来之后不对的地方。
 *
 * 分五次起程序：
 *   A 空白的 A4（Ctrl+N）：按 T → 点空白处建文字（Hello / 第二行）→ 撤销、重做
 *     → 落点：新建一行英文、一行中文，各在 100%、200% 缩放下量一次，选了字体（Arial、宋体、微软雅黑、Times New Roman）
 *       的也量：提交前量编辑框里字迹的位置，提交后量画布上字迹的位置，两者差多少像素
 *     → 空提交、Esc、提交用的那一下点击不新建下一个 → 选项栏字号 24，输入 3、201 标红不生效
 *     → 选择工具双击文本组件改字（没改、清空、Esc、文字工具单击也能进）
 *     → 输入到一半点工具栏“选择”、按 Ctrl+P、输入 501 个字 → 编辑框开着时按 v、t、Delete、方向键、Ctrl+A
 *     → 输入法选字期间 Enter、Ctrl+Enter、Esc 不提交也不放弃（用 CDP 发真的输入法事件）
 *   B color-devicergb.pdf 的副本：文字工具单击原有的单行文字改字（Enter、Ctrl+Enter、点外面提交，Esc 放弃）
 *     → 在图形上单击也能新建 → 写到一半关文档标签 → 新建文字后 Ctrl+S 存回去
 *   C 重开 B 存好的文件：新建的文字还在，还是文本组件，能双击接着改；改过的原有文字还是改后的
 *   D struct-page-rotate.pdf（/Rotate 90、180、270 的三页）：每页上新建文字，截图，量文字的方向和位置
 *     → 选择工具双击它：编辑框里的字迹对得上页面上的，改一个字提交，字还是正的、左上角不动
 *     → 组件面板点 Code 128 再点页面：条码是横的、左上角在点的地方 → 撤销两次、重做两次，对象数对得上
 *   E text-type3.pdf（有 Type3 文字，只能添加内容的页）：原有的文字改不了并有提示，新建的能建、能改
 *   F 两份文档：新建文字的编辑框开着时，用别的办法离开（切到另一个文档、点图层面板、点菜单、Ctrl+Z、Ctrl+S、
 *     关窗口），写了一半的字会不会丢；关窗口之后重开，交掉的字都在
 *
 * 程序的行为和任务书、用户手册不一致时，那条断言照期望写：不过的记进“发现的问题”，脚本接着往下走，
 * 最后统一打印，并以非零退出码结束；脚本自己的步骤出了错（找不到元素、等不到状态）记进“步骤失败”，一样接着走。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/text-tool.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_ONLY      只跑哪几次（字母，逗号隔开，如 A,D），调试脚本用；平常不设
 *
 * 结果打印成一行 JSON（各步实际看到的文字、数值、用时），截图存到 tests/out/e2e/text-tool-*.png。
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
  isRunning,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  requestWindowClose,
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
const work = mkdtempSync(join(tmpdir(), 'magpdf-text-tool-e2e-'));
const only = (process.env.MAGPDF_E2E_ONLY ?? '').split(',').filter(Boolean);

/** 多行编辑框、单行输入框 */
const BOX = 'textarea.mg-canvas-text-edit.mg-canvas-text-box';
const LINE = 'input.mg-canvas-text-edit';
const HINT = '点文字修改，点空白处新建，拖动画出文本框。Ctrl+Enter 完成，Esc 放弃。';

const summary = { steps: {}, observed: {}, placement: [] };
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
      .screenshot({ path: join(shots, `text-tool-failure-${name.split(' ')[0]}.png`) })
      .catch(() => undefined);
    // 把可能还开着的编辑框关掉，免得拖累后面的步骤
    await page.keyboard.press('Escape').catch(() => undefined);
  }
  summary.steps[name] = Number(((Date.now() - started) / 1000).toFixed(1));
}

// ---------- 读界面、引擎的状态 ----------

/** 现在的工具、新建文字的字号和字体、活动文档的版本、选区和各页上的对象数。 */
function uiState(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return {
      tool: state.activeTool,
      textSize: state.textSize,
      textFont: state.textFont,
      version: doc?.snapshot.version ?? null,
      dirty: doc?.snapshot.dirty ?? null,
      selection: doc?.selection ?? [],
      objects: doc?.snapshot.pages.map((p) => p.objects.length) ?? [],
    };
  });
}

/** 某一页上的全部文本组件（界面里的快照）：编号、包围盒（页面坐标，pt）、参数、替换说明。 */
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
        added: o.added === true,
      }));
  }, index);
}

/** 某一页上原有的文字对象（不是文本组件）：编号、包围盒（页面坐标，pt）。 */
function originalTexts(page, index = 0) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[index].objects
      .filter((o) => o.type === 'text' && !o.component && o.pickable !== false)
      .map((o) => ({ id: o.id, bbox: o.bbox }));
  }, index);
}

/** 某一页上的图形对象（路径）：编号、包围盒（页面坐标，pt）。 */
function pathObjects(page, index = 0) {
  return page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[index].objects
      .filter((o) => o.type === 'path')
      .map((o) => ({ id: o.id, bbox: o.bbox }));
  }, index);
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

/** 引擎里这一页上的对象（`obj.list`）。 */
async function engineObjects(page, index = 0) {
  const { docId, pageIds } = await engineDoc(page);
  return engineRequest(page, 'obj.list', { docId, pageId: pageIds[index] });
}

/** 界面里的对象编号（`p0-7`）对应的引擎编号。 */
const engineIdOf = (uiId) => Number(String(uiId).split('-')[1]);

/** 引擎读出来的一段原有文字：`{ content, font, size, editable }`。 */
async function engineText(page, uiId) {
  const { docId } = await engineDoc(page);
  const [detail] = await engineRequest(page, 'obj.get', {
    docId,
    ids: [engineIdOf(uiId)],
    detail: 'text',
  });
  return detail.text;
}

const statusNow = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);

/** 整页放进画布（页面上的点都看得见，点得到）。 */
async function fitView(page) {
  await page.evaluate(() => window.__magpdf.controller().fitPage());
  await canvasIdle(page);
}

/** 换工具：按 v / t（编辑框没开着时）。 */
async function useTool(page, tool) {
  if ((await uiState(page)).tool === tool) return;
  await page.keyboard.press(tool === 'text' ? 't' : 'v');
  await waitFor(`工具换成 ${tool}`, async () => (await uiState(page)).tool === tool, 3_000);
}

/** 取消选中，回到文字工具（文字工具下按 Esc 不取消选中，所以绕一下选择工具）。 */
async function deselect(page) {
  const tool = (await uiState(page)).tool;
  await useTool(page, 'select');
  await page.keyboard.press('Escape');
  await waitFor('取消选中', async () => (await uiState(page)).selection.length === 0, 3_000);
  await useTool(page, tool);
}

/** 点页面第 `index` 页上的一点（页面坐标，pt）。返回点的屏幕位置。 */
async function clickPage(page, x, y, index = 0) {
  const at = await pageToScreen(page, x, y, index);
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

/** 新建文字：点页面上的一点，等编辑框出来，输入，Ctrl+Enter，等引擎做好、新组件被选中。返回新组件。 */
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
      return (await textComponents(page, index)).find((c) => c.id === state.selection[0]) ?? null;
    },
    5_000,
  );
}

/** 选项栏（文字工具）里的字号框和字体按钮。 */
const sizeField = (page) => page.locator('.mg-options input[aria-label="字号"]');
const fontButton = (page) =>
  page.locator('.mg-options .mg-font-picker.mg-compact button[aria-label="字体"]');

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

/** 文字工具新建文字用的字体：'' 是“自动”。从选项栏里选（和用户一样）。 */
async function setNewTextFont(page, family) {
  const current = await page.evaluate(() => window.__magpdf.store.getState().textFont);
  if (current === family) return;
  await pickFont(page, fontButton(page), family === '' ? '自动' : family);
  await waitFor(
    `新建文字的字体是“${family || '自动'}”`,
    () => page.evaluate((f) => window.__magpdf.store.getState().textFont === f, family),
    3_000,
  );
}

/**
 * 用 CDP 发真的输入法事件：开始选字（`compositionstart`、`compositionupdate`，期间按键的 `isComposing` 是真的），
 * 跑 `during`（里面按 Enter、Esc 之类），再把 `chosen` 选定（`compositionend`）。
 * 返回选字期间收到的输入法事件名。
 */
async function composing(page, field, text, during, chosen) {
  await field.evaluate((element) => {
    window.__imeEvents = [];
    for (const type of ['compositionstart', 'compositionupdate', 'compositionend']) {
      element.addEventListener(type, () => window.__imeEvents.push(type));
    }
  });
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
    const started = await page.evaluate(() => window.__imeEvents.slice());
    assert.ok(
      started.includes('compositionstart'),
      '没有收到 compositionstart：输入法的模拟没起作用',
    );
    await during();
    await cdp.send('Input.insertText', { text: chosen });
    const events = await page.evaluate(() => window.__imeEvents.slice());
    assert.ok(events.includes('compositionend'), '没有收到 compositionend');
    return events;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** 起一个程序，连上，返回 `{ app, browser, page, scratch }`。 */
async function start(files, options = {}) {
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
  await page.keyboard.press('Control+n');
  const dialog = page.locator('dialog.mg-new-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  await waitFor(
    '空白文档打开了',
    () => page.evaluate(() => window.__magpdf.store.getState().documentOrder.length >= 1),
    15_000,
  );
  await tilesSettled(page, 1);
}

/** 复制一份测试用的 PDF 到临时目录（不动仓库里的）；`as` 是副本的文件名，默认和原来一样。 */
function copyCorpus(name, as = name) {
  const dest = join(work, as);
  copyFileSync(join(repo, 'tests/corpus/synthetic', name), dest);
  return dest;
}

// ---------- 落点 ----------

/** 落点要量的几种：字体（'' 是自动）× 语言 × 缩放。第一行英文用 Hxg：H 有竖笔，量得出基线。 */
const PLACEMENT_CASES = [
  { text: 'Hxg', font: '', zoom: 1 },
  { text: '测试', font: '', zoom: 1 },
  { text: 'Hxg', font: '', zoom: 2 },
  { text: '测试', font: '', zoom: 2 },
  { text: 'Hxg', font: 'Arial', zoom: 1 },
  { text: 'Hxg', font: 'Arial', zoom: 2 },
  { text: 'Hxg', font: 'Times New Roman', zoom: 1 },
  { text: 'Hxg', font: 'Times New Roman', zoom: 2 },
  { text: '测试', font: '宋体', zoom: 1 },
  { text: '测试', font: '宋体', zoom: 2 },
  { text: '测试', font: '微软雅黑', zoom: 1 },
  { text: '测试', font: '微软雅黑', zoom: 2 },
];

const round1 = (value) => Math.round(value * 10) / 10;
const grow = (rect, left, top, right, bottom) => ({
  x: rect.x - left,
  y: rect.y - top,
  width: rect.width + left + right,
  height: rect.height + top + bottom,
});

/**
 * 在页面上 `y`（pt）这一行新建一段文字，量两次字迹：编辑框开着时（用户提交前看到的）和提交之后画布上（引擎画的）。
 * 差值是“提交后 − 提交前”，单位 CSS 像素；正数是向右、向下偏。另外量提交后的字迹离点击的那一点多远
 * （手册：文字左边贴着点下去的地方，第一行上下居中对着那一点）。
 */
async function measurePlacement(page, c, y) {
  const latin = /^[\x20-\x7e]+$/.test(c.text);
  const label = `${c.font || '自动'}·${latin ? '英文' : '中文'}·${c.zoom * 100}%`;
  await setNewTextFont(page, c.font);
  await viewPageAt(page, c.zoom, { x: 150, y });
  const before = await uiState(page);
  const click = await clickPage(page, 150, y);
  const box = page.locator(BOX);
  await box.waitFor({ timeout: 5_000 });
  await typeText(page, c.text);
  // 光标会闪，闪到的那一帧会多出一道竖线；只为量字的位置把它藏起来
  await box.evaluate((element) => {
    element.style.caretColor = 'transparent';
  });
  const rect = await box.boundingBox();
  assert.ok(rect, '编辑框有位置');
  const editor = await analyzeShot(
    page,
    await page.screenshot({ scale: 'css' }),
    grow(rect, -2, -2, -2, -2),
  );
  assert.ok(editor.ink, `${label}：编辑框里量不到字迹`);
  await page.keyboard.press('Control+Enter');
  await editSettled(page, before.version + 1, `${label}：新建文字`);
  await waitFor('新组件被选中', async () => (await uiState(page)).selection.length === 1, 5_000);
  const component = (await textComponents(page)).at(-1);
  // 取消选中、挪开鼠标：画面上只剩引擎画的字
  await deselect(page);
  await parkMouse(page);
  await canvasIdle(page);
  const after = await analyzeShot(
    page,
    await page.screenshot({ scale: 'css' }),
    grow(rect, 10, 10, 30, 10),
  );
  assert.ok(after.ink, `${label}：画布上量不到字迹`);
  const diff = {
    left: after.ink.left - editor.ink.left,
    top: after.ink.top - editor.ink.top,
    bottom: after.ink.bottom - editor.ink.bottom,
    baseline: latin ? after.stemBottom - editor.stemBottom : null,
    centroidX: round1(after.centroid.x - editor.centroid.x),
    centroidY: round1(after.centroid.y - editor.centroid.y),
    width: after.ink.right - after.ink.left - (editor.ink.right - editor.ink.left),
    height: after.ink.bottom - after.ink.top - (editor.ink.bottom - editor.ink.top),
  };
  const emPx = (12 * 96 * c.zoom) / 72;
  const fromClick = {
    left: round1(after.ink.left - click.x),
    midY: round1((after.ink.top + after.ink.bottom) / 2 - click.y),
  };
  const tolerance = c.zoom >= 2 ? 3 : 2;
  const worst = Math.max(
    Math.abs(diff.left),
    Math.abs(diff.top),
    Math.abs(diff.bottom),
    Math.abs(diff.baseline ?? 0),
  );
  summary.placement.push({
    case: label,
    editor: {
      left: editor.ink.left,
      top: editor.ink.top,
      bottom: editor.ink.bottom,
      baseline: latin ? editor.stemBottom : null,
    },
    committed: {
      left: after.ink.left,
      top: after.ink.top,
      bottom: after.ink.bottom,
      baseline: latin ? after.stemBottom : null,
    },
    diff,
    fromClick,
    bboxPt: {
      x: round1(component.bbox.x),
      y: round1(component.bbox.y),
      width: round1(component.bbox.width),
      height: round1(component.bbox.height),
    },
  });
  console.log(
    `落点 ${label}：提交后−提交前 左 ${diff.left}、顶 ${diff.top}、底 ${diff.bottom}、基线 ${diff.baseline ?? '-'}` +
      `（重心 ${diff.centroidX}, ${diff.centroidY}；宽 ${diff.width}、高 ${diff.height}）；离点击处 左 ${fromClick.left}、垂直中线 ${fromClick.midY}`,
  );
  expectThat(
    `3 ${label}`,
    worst <= tolerance,
    `提交前后字迹的左边、顶、底（基线）相差不超过 ${tolerance} px`,
    diff,
  );
  expectThat(
    `3 ${label} 离点击处`,
    Math.abs(fromClick.left) <= Math.max(3, 0.2 * emPx) && Math.abs(fromClick.midY) <= 0.2 * emPx,
    `字迹左边离点击处不超过 ${Math.max(3, round1(0.2 * emPx))} px、垂直中线离点击处不超过 ${round1(0.2 * emPx)} px`,
    fromClick,
  );
  await page.screenshot({
    path: join(shots, `text-tool-placement-${summary.placement.length}.png`),
    clip: {
      x: Math.max(0, rect.x - 30),
      y: Math.max(0, rect.y - 20),
      width: Math.min(300, rect.width + 90),
      height: rect.height + 40,
    },
  });
}

// ---------- A：空白的 A4 ----------

async function sessionA() {
  const run = await start([]);
  const { page } = run;
  try {
    const problems = [];
    page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
    const statuses = await watchStatusTones(page);
    await newBlankDocument(page);
    await parkMouse(page);
    summary.window = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
    }));

    // 1. 按 t：工具是 text，选项栏出现字体、字号（12）和那句提示
    await step('1 按 T 选文字工具', page, async () => {
      await page.keyboard.press('t');
      await waitFor('工具换成文字', async () => (await uiState(page)).tool === 'text', 3_000);
      const options = page.locator('.mg-options');
      assert.equal(await fontButton(page).count(), 1, '选项栏里有字体下拉');
      assert.equal(await sizeField(page).inputValue(), '12', '字号默认 12');
      assert.equal(await options.locator('.mg-hint').textContent(), HINT);
      assert.equal(await fontButton(page).locator('.mg-font-name').textContent(), '自动');
      assert.equal((await uiState(page)).textSize, 12);
      observe('1', {
        tool: 'text',
        size: await sizeField(page).inputValue(),
        font: await fontButton(page).locator('.mg-font-name').textContent(),
        hint: await options.locator('.mg-hint').textContent(),
      });
      await page.screenshot({
        path: join(shots, 'text-tool-options.png'),
        clip: { x: 0, y: 28, width: 1440, height: 40 },
      });
    });

    // 2. 点空白处新建：Hello / 第二行，Ctrl+Enter
    await step('2 新建文字、撤销、重做', page, async () => {
      const before = await uiState(page);
      const historyBefore = await history(page);
      await clickPage(page, 150, 100);
      const box = page.locator(BOX);
      await box.waitFor({ timeout: 5_000 });
      assert.equal(await box.getAttribute('aria-label'), '新建文字');
      const focused = await page.evaluate(
        () => document.activeElement?.classList.contains('mg-canvas-text-box') ?? false,
      );
      expectThat('2', focused, '点空白处之后编辑框有焦点', 'activeElement 不是编辑框');
      await page.keyboard.type('Hello');
      await page.keyboard.press('Enter');
      await page.keyboard.insertText('第二行');
      assert.equal(await box.inputValue(), 'Hello\n第二行');
      await page.screenshot({ path: join(shots, 'text-tool-box.png') });
      await page.keyboard.press('Control+Enter');
      await editSettled(page, before.version + 1, '新建文字');
      assert.equal(await page.locator(BOX).count(), 0, '提交之后编辑框关了');
      const made = await waitFor(
        '新组件被选中',
        async () => {
          const state = await uiState(page);
          if (state.selection.length !== 1) return null;
          return (await textComponents(page)).find((c) => c.id === state.selection[0]) ?? null;
        },
        5_000,
      );
      expectThat(
        '2',
        made.values.content === 'Hello\n第二行',
        '内容 Hello\\n第二行',
        made.values.content,
      );
      expectThat('2', made.values.size === 12, '字号 12', made.values.size);
      expectThat('2', made.added === true, '新加的组件', made.added);
      const toolAfter = (await uiState(page)).tool;
      expectThat('2', toolAfter === 'text', '文字工具不变', toolAfter);
      const after = await history(page);
      expectThat('2', after.count === historyBefore.count + 1, '历史多一步', {
        before: historyBefore,
        after,
      });
      // 文字工具下按 Esc：记下选区会不会清掉（手册没写）
      await page.keyboard.press('Escape');
      const stillSelected = (await uiState(page)).selection.length;
      // Ctrl+Z 它没了，Ctrl+Shift+Z 回来
      await page.keyboard.press('Control+z');
      await editSettled(page, before.version + 2, '撤销新建文字');
      const gone = (await textComponents(page)).length;
      expectThat('2', gone === 0, 'Ctrl+Z 之后文字没了', gone);
      await page.keyboard.press('Control+Shift+z');
      await editSettled(page, before.version + 3, '重做新建文字');
      const redone = await textComponents(page);
      expectThat(
        '2',
        redone.length === 1 && redone[0].values.content === 'Hello\n第二行',
        'Ctrl+Shift+Z 之后文字回来了',
        redone.map((c) => c.values.content),
      );
      observe('2', {
        content: made.values.content,
        size: made.values.size,
        values: made.values,
        bboxPt: made.bbox,
        history: after.labels,
        selectionAfterEscWithTextTool: stillSelected,
        undoLeft: gone,
        redoContent: redone.map((c) => c.values.content),
      });
      await parkMouse(page);
      await canvasIdle(page);
      await page.screenshot({ path: join(shots, 'text-tool-created.png') });
    });

    // 3. 落点：提交前编辑框里的字迹，和提交后画布上的字迹，位置差多少像素
    await step('3 落点', page, async () => {
      let y = 160;
      for (const c of PLACEMENT_CASES) {
        await measurePlacement(page, c, y);
        y += 55;
      }
    });

    // 4. 空提交什么也不建；Esc 不建；提交用的那一下点击不新建下一个；之后再点空白处才出现下一个框
    await step('4 空提交、Esc、点外面提交', page, async () => {
      await fitView(page);
      await setNewTextFont(page, '');
      const start = await uiState(page);
      const startHistory = await history(page);
      const statusBefore = (await statuses()).length;
      const boxes = () => page.locator(BOX).count();
      // 空的：Ctrl+Enter
      await clickPage(page, 300, 120);
      await page.locator(BOX).waitFor({ timeout: 5_000 });
      await page.keyboard.press('Control+Enter');
      expectThat('4', (await boxes()) === 0, '空的框 Ctrl+Enter 之后关掉', await boxes());
      // 只有空格和空行
      await clickPage(page, 300, 120);
      await page.locator(BOX).waitFor({ timeout: 5_000 });
      await page.keyboard.type('   ');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Control+Enter');
      expectThat('4', (await boxes()) === 0, '只有空白的框交出去之后关掉', await boxes());
      // Esc
      await clickPage(page, 300, 120);
      await page.locator(BOX).waitFor({ timeout: 5_000 });
      await page.keyboard.type('abc');
      await page.keyboard.press('Escape');
      expectThat('4', (await boxes()) === 0, 'Esc 之后框关掉', await boxes());
      const midState = await uiState(page);
      const midHistory = await history(page);
      expectThat(
        '4',
        midState.version === start.version &&
          midHistory.count === startHistory.count &&
          midState.objects[0] === start.objects[0],
        '空提交、只有空白、Esc 都不新建，版本、历史、对象数不变',
        { start, midState, startHistory, midHistory },
      );
      const said = (await statuses()).slice(statusBefore);
      expectThat('4', said.length === 0, '空提交、Esc 没有提示', said);
      // 点外面提交：那一下点击不新建下一个，再点才出现
      await clickPage(page, 300, 120);
      await page.locator(BOX).waitFor({ timeout: 5_000 });
      await page.keyboard.type('Outside');
      await clickPage(page, 300, 260);
      await editSettled(page, midState.version + 1, '点外面提交');
      const boxesAfterOutside = await boxes();
      expectThat(
        '4',
        boxesAfterOutside === 0,
        '点外面提交的那一下不新建下一个框',
        boxesAfterOutside,
      );
      const outside = (await textComponents(page)).find((c) => c.values.content === 'Outside');
      expectThat(
        '4',
        outside !== undefined,
        '点外面提交：文字建出来了',
        (await textComponents(page)).map((c) => c.values.content),
      );
      await clickPage(page, 300, 260);
      await page.locator(BOX).waitFor({ timeout: 5_000 });
      const boxesAfterSecond = await boxes();
      expectThat('4', boxesAfterSecond === 1, '之后再点空白处才出现下一个框', boxesAfterSecond);
      await page.keyboard.press('Escape');
      observe('4', {
        versions: [start.version, midState.version],
        historyDelta: (await history(page)).count - startHistory.count,
        statusesDuringEmptyAndEsc: said,
        boxesAfterOutsideClick: boxesAfterOutside,
        boxesAfterSecondClick: boxesAfterSecond,
      });
    });

    // 5. 选项栏字号改成 24 再新建；输入 3、201 标红不生效
    await step('5 选项栏字号', page, async () => {
      await fitView(page);
      const size = sizeField(page);
      await size.fill('24');
      await size.press('Enter');
      const after24 = (await uiState(page)).textSize;
      expectThat('5', after24 === 24, '选项栏改成 24 之后新建文字的字号是 24', after24);
      const made = await newText(page, 300, 330, 'Big24');
      expectThat('5', made.values.size === 24, '新建的组件字号 24', made.values.size);
      const bad = {};
      for (const value of ['3', '201']) {
        await size.fill(value);
        const invalid = await size.getAttribute('aria-invalid');
        const red = await size.evaluate((el) => el.classList.contains('mg-bad'));
        const title = await size.getAttribute('title');
        const kept = (await uiState(page)).textSize;
        bad[value] = { invalid, red, title, textSize: kept };
        expectThat(`5 输入 ${value}`, invalid === 'true' && red, '框标红', { invalid, red });
        expectThat(
          `5 输入 ${value}`,
          (title ?? '').includes('4–200'),
          '提示里说字号要在 4–200 pt 之间',
          title,
        );
        expectThat(`5 输入 ${value}`, kept === 24, '不生效：新建文字的字号还是 24', kept);
      }
      await size.press('Escape');
      const restored = await size.inputValue();
      expectThat('5', restored === '24', 'Esc 之后框里恢复成 24', restored);
      // 编辑框开着时改选项栏的字号：框里的字马上跟着变，框不关，回车之后焦点回到编辑框
      await clickPage(page, 300, 400);
      const box = page.locator(BOX);
      await box.waitFor({ timeout: 5_000 });
      await page.keyboard.type('Live');
      const scale = (await pageToScreen(page, 0, 0)).scale;
      const px = () => box.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      const px24 = await px();
      expectThat('5', Math.abs(px24 - 24 * scale) < 0.01, '编辑框的字号是 24 pt', {
        px: px24,
        scale,
      });
      await size.fill('36');
      await waitFor(
        '编辑框的字号变成 36 pt',
        async () => Math.abs((await px()) - 36 * scale) < 0.01,
        3_000,
      );
      expectThat('5', (await box.count()) === 1, '改字号时编辑框不关', await box.count());
      await size.press('Enter');
      const refocused = await page.evaluate(
        () => document.activeElement?.classList.contains('mg-canvas-text-box') ?? false,
      );
      expectThat('5', refocused, '在字号框里回车之后焦点回到编辑框', 'activeElement 不是编辑框');
      await page.keyboard.press('Control+Enter');
      await waitFor(
        '新组件字号 36',
        async () =>
          (await textComponents(page)).some(
            (c) => c.values.content === 'Live' && c.values.size === 36,
          ),
        5_000,
      );
      await size.fill('12');
      await size.press('Enter');
      const back = (await uiState(page)).textSize;
      expectThat('5', back === 12, '字号改回 12', back);
      observe('5', { size24: made.values.size, bad, liveBoxPx: [px24, scale], restored });
    });

    // 6. 选择工具双击文本组件进多行编辑：没改、改了、清空、Esc；文字工具单击也能进
    await step('6 改文本组件的文字', page, async () => {
      await fitView(page);
      const made = await newText(page, 300, 470, 'Alpha\nBeta');
      await useTool(page, 'select');
      const centerOf = async (id) => {
        const c = (await textComponents(page)).find((entry) => entry.id === id);
        return pageToScreen(page, c.bbox.x + c.bbox.width / 2, c.bbox.y + c.bbox.height / 2);
      };
      const open = async (how) => {
        const center = await centerOf(made.id);
        if (how === 'dblclick') await page.mouse.dblclick(center.x, center.y);
        else await page.mouse.click(center.x, center.y);
        await page.locator(BOX).waitFor({ timeout: 5_000 });
      };
      const contentNow = async () =>
        (await textComponents(page)).find((c) => c.id === made.id)?.values.content;
      const box = page.locator(BOX);
      const blank = () => clickPage(page, 300, 700);

      // (a) 双击：框里是原内容，标签是“编辑文本组件的文字”
      await open('dblclick');
      const opened = {
        value: await box.inputValue(),
        label: await box.getAttribute('aria-label'),
      };
      expectThat('6', opened.value === 'Alpha\nBeta', '框里是原内容', opened.value);
      expectThat(
        '6',
        opened.label === '编辑文本组件的文字',
        'aria-label 是“编辑文本组件的文字”',
        opened.label,
      );
      await page.screenshot({ path: join(shots, 'text-tool-edit-component.png') });
      // (b) 不改：点外面，历史不变
      const h0 = await history(page);
      const v0 = (await uiState(page)).version;
      await blank();
      expectThat('6', (await box.count()) === 0, '点外面之后框关了', await box.count());
      expectThat(
        '6',
        (await history(page)).count === h0.count,
        '没改内容：历史不变',
        await history(page),
      );
      expectThat(
        '6',
        (await uiState(page)).version === v0,
        '没改内容：文档版本不变',
        (await uiState(page)).version,
      );
      // (c) 改了：点外面，内容变了，历史多一步
      await open('dblclick');
      await box.fill('Alpha\nBeta\nGamma');
      await blank();
      await editSettled(page, v0 + 1, '改文本组件的文字');
      expectThat(
        '6',
        (await contentNow()) === 'Alpha\nBeta\nGamma',
        '内容变成三行',
        await contentNow(),
      );
      expectThat(
        '6',
        (await history(page)).count === h0.count + 1,
        '历史多一步',
        await history(page),
      );
      const editLabel = (await history(page)).labels.at(-1);
      // (d) 清空：标红不关，Ctrl+Enter 和点外面都不关
      await open('dblclick');
      await box.fill('');
      await page.keyboard.press('Control+Enter');
      const emptyState = {
        count: await box.count(),
        invalid: await box.getAttribute('aria-invalid'),
        title: await box.getAttribute('title'),
      };
      expectThat(
        '6',
        emptyState.count === 1 && emptyState.invalid === 'true',
        '清空后 Ctrl+Enter：框标红留着',
        emptyState,
      );
      expectThat('6', Boolean(emptyState.title), '框的提示里有原因', emptyState.title);
      await page.screenshot({ path: join(shots, 'text-tool-invalid-empty.png') });
      await blank();
      expectThat('6', (await box.count()) === 1, '清空后点外面：框还留着', await box.count());
      const emptyStatus = await statusNow(page);
      expectThat('6', emptyStatus !== null, '状态栏说了原因', emptyStatus);
      // (e) Esc 放弃
      await page.keyboard.press('Escape');
      expectThat('6', (await box.count()) === 0, 'Esc 之后框关了', await box.count());
      expectThat(
        '6',
        (await contentNow()) === 'Alpha\nBeta\nGamma',
        'Esc 放弃：内容不变',
        await contentNow(),
      );
      await open('dblclick');
      await box.fill('Discard');
      await page.keyboard.press('Escape');
      expectThat(
        '6',
        (await contentNow()) === 'Alpha\nBeta\nGamma',
        '改了又 Esc：内容不变',
        await contentNow(),
      );
      expectThat(
        '6',
        (await history(page)).count === h0.count + 1,
        '改了又 Esc：历史不变',
        await history(page),
      );
      // (f) 文字工具单击文本组件也能进
      await useTool(page, 'text');
      const center = await centerOf(made.id);
      await page.mouse.click(center.x, center.y);
      await box.waitFor({ timeout: 5_000 });
      const viaText = {
        value: await box.inputValue(),
        label: await box.getAttribute('aria-label'),
      };
      expectThat(
        '6',
        viaText.value === 'Alpha\nBeta\nGamma',
        '文字工具单击：框里是组件的内容',
        viaText.value,
      );
      expectThat(
        '6',
        viaText.label === '编辑文本组件的文字',
        '文字工具单击：是改组件的框',
        viaText.label,
      );
      await page.keyboard.press('Escape');
      observe('6', {
        opened,
        unchangedHistoryDelta: 0,
        editedContent: 'Alpha\nBeta\nGamma',
        editLabel,
        emptyState,
        emptyStatus,
        viaText,
      });
    });

    // 8. 输入到一半点工具栏“选择”、按 Ctrl+P：字被提交；输入 501 个字：标红不关，状态栏有原因
    await step('8 输入到一半离开、501 个字', page, async () => {
      await fitView(page);
      await useTool(page, 'text');
      const box = page.locator(BOX);
      // 点工具栏的“选择”
      const v0 = (await uiState(page)).version;
      await clickPage(page, 300, 540);
      await box.waitFor({ timeout: 5_000 });
      await page.keyboard.type('ToolbarSelect');
      await page.locator('.mg-toolbar button[aria-label^="选择"]').click();
      await editSettled(page, v0 + 1, '点工具栏“选择”提交');
      const toolAfter = (await uiState(page)).tool;
      expectThat('8', toolAfter === 'select', '点“选择”之后工具换成选择', toolAfter);
      const made1 = (await textComponents(page)).map((c) => c.values.content);
      expectThat('8', made1.includes('ToolbarSelect'), '输入到一半点“选择”：字交掉了', made1);
      expectThat('8', (await box.count()) === 0, '框关了', await box.count());
      await useTool(page, 'text');
      // Ctrl+P
      const v1 = (await uiState(page)).version;
      await clickPage(page, 300, 580);
      await box.waitFor({ timeout: 5_000 });
      await page.keyboard.type('PrintCommit');
      await page.keyboard.press('Control+p');
      await editSettled(page, v1 + 1, 'Ctrl+P 提交');
      const made2 = (await textComponents(page)).map((c) => c.values.content);
      expectThat('8', made2.includes('PrintCommit'), '输入到一半按 Ctrl+P：字交掉了', made2);
      const dialog = page.locator('.mg-print-dialog');
      await dialog.waitFor({ timeout: 10_000 });
      await dialog.locator('button', { hasText: '取消' }).click();
      await dialog.waitFor({ state: 'detached', timeout: 10_000 });
      // 501 个字
      const v2 = (await uiState(page)).version;
      const statusBefore = (await statuses()).length;
      await clickPage(page, 300, 620);
      await box.waitFor({ timeout: 5_000 });
      await box.fill('x'.repeat(501));
      await page.keyboard.press('Control+Enter');
      const invalid = await box.getAttribute('aria-invalid');
      const count = await box.count();
      expectThat('8', count === 1 && invalid === 'true', '501 个字：框标红不关', {
        count,
        invalid,
      });
      const said = (await statuses()).slice(statusBefore);
      expectThat(
        '8',
        said.length > 0 && /500/.test(said.at(-1).text),
        '状态栏说明原因（最多 500 个字）',
        said,
      );
      const title = await box.getAttribute('title');
      expectThat('8', title === said.at(-1)?.text, '框的提示和状态栏是同一句', { title, said });
      const v3 = (await uiState(page)).version;
      expectThat('8', v3 === v2, '没通过检查：不发给引擎', v3);
      await page.screenshot({ path: join(shots, 'text-tool-invalid-501.png') });
      await page.keyboard.press('Escape');
      observe('8', {
        toolbarSelectCommitted: made1.includes('ToolbarSelect'),
        printCommitted: made2.includes('PrintCommit'),
        tooLong: said.map((entry) => entry.text),
        tooLongTitle: title,
      });
    });

    // 9. 编辑框开着时按 v、t、Delete、方向键、Ctrl+A：工具不变、对象不动，字进了框
    await step('9 编辑框开着时按快捷键', page, async () => {
      await fitView(page);
      await useTool(page, 'text');
      const box = page.locator(BOX);
      const keys = ['v', 't', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
      const target = (await textComponents(page)).find((c) => c.values.content === 'Outside');
      assert.ok(target, '页面上有“Outside”');
      const middle = (box) => ({
        x: box.x + box.width / 2,
        y: box.y + box.height / 2,
      });
      const near = (a, b) => Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;
      const seen = {};
      for (const kind of ['改组件的框', '新建文字的框']) {
        if (kind === '改组件的框') {
          // 文字工具单击组件：它是选中的。键要是漏给了画布，它会被删、被挪
          const at = await pageToScreen(page, middle(target.bbox).x, middle(target.bbox).y);
          await page.mouse.click(at.x, at.y);
        } else {
          await clickPage(page, 300, 660);
        }
        await box.waitFor({ timeout: 5_000 });
        const before = await uiState(page);
        const start = await box.inputValue();
        if (kind === '改组件的框') {
          expectThat(
            '9',
            before.selection.join() === target.id,
            `${kind}开着时组件是选中的`,
            before.selection,
          );
        }
        await page.keyboard.press('Control+End');
        await page.keyboard.type('ab');
        for (const key of keys) await page.keyboard.press(key);
        await page.keyboard.press('Control+a');
        const range = await box.evaluate((el) => [
          el.selectionStart,
          el.selectionEnd,
          el.value.length,
        ]);
        expectThat(
          '9',
          range[0] === 0 && range[1] === range[2],
          `${kind}：Ctrl+A 选的是框里的字`,
          range,
        );
        await page.keyboard.press('Control+End');
        const after = await uiState(page);
        const value = await box.inputValue();
        const now = (await textComponents(page)).find((c) => c.id === target.id);
        expectThat('9', after.tool === 'text', `${kind}：工具不变`, after.tool);
        expectThat(
          '9',
          value === `${start}abvt`,
          `${kind}：字进了框（v、t 是字，Delete 在末尾什么也没删）`,
          value,
        );
        expectThat('9', after.version === before.version, `${kind}：文档版本不变`, {
          before: before.version,
          after: after.version,
        });
        expectThat('9', after.selection.join() === before.selection.join(), `${kind}：选区不变`, {
          before: before.selection,
          after: after.selection,
        });
        expectThat(
          '9',
          now !== undefined && near(now.bbox, target.bbox),
          `${kind}：Outside 没被删、没被挪走`,
          { before: target.bbox, after: now?.bbox ?? null },
        );
        seen[kind] = { selection: before.selection, value, range, tool: after.tool };
        await page.keyboard.press('Escape');
        expectThat('9', (await box.count()) === 0, `${kind}：Esc 之后框关了`, await box.count());
      }
      observe('9', seen);
    });

    // 10. 输入法选字期间：Enter、Ctrl+Enter、Esc 不提交也不放弃（CDP 发真的输入法事件）
    await step('10 输入法选字期间', page, async () => {
      await fitView(page);
      await useTool(page, 'text');
      const box = page.locator(BOX);
      const v0 = (await uiState(page)).version;
      await clickPage(page, 300, 700);
      await box.waitFor({ timeout: 5_000 });
      await page.keyboard.type('ime');
      let during = null;
      const events = await composing(
        page,
        box,
        'ce',
        async () => {
          await page.keyboard.press('Enter');
          await page.keyboard.press('Control+Enter');
          await page.keyboard.press('Escape');
          during = { boxes: await box.count(), version: (await uiState(page)).version };
        },
        '测试',
      );
      expectThat('10', during?.boxes === 1, '选字期间 Enter、Ctrl+Enter、Esc：框还在', during);
      expectThat('10', during?.version === v0, '选字期间没有提交', during);
      const value = await box.inputValue();
      expectThat(
        '10',
        value.startsWith('ime') && value.includes('测试'),
        '选字结束后选的字进了框',
        value,
      );
      await page.keyboard.press('Control+Enter');
      await editSettled(page, v0 + 1, '选字结束后 Ctrl+Enter 提交');
      const made = (await textComponents(page)).find((c) => c.values.content.startsWith('ime'));
      expectThat(
        '10',
        made !== undefined && made.values.content.includes('测试'),
        '选字结束后 Ctrl+Enter 才提交',
        (await textComponents(page)).map((c) => c.values.content),
      );
      // 选字结束后 Esc 照常放弃
      await clickPage(page, 300, 700);
      await box.waitFor({ timeout: 5_000 });
      await page.keyboard.type('gone');
      await composing(page, box, 'x', async () => undefined, 'y');
      await page.keyboard.press('Escape');
      expectThat('10', (await box.count()) === 0, '选字结束后 Esc 放弃', await box.count());
      observe('10', { events, during, committedContent: made?.values.content ?? null });
    });

    summary.problems = problems;
    summary.statuses = await statuses();
  } finally {
    await stop(run);
  }
}

// ---------- B：color-devicergb.pdf 的副本 ----------

async function sessionB(saved) {
  saved.path = copyCorpus('color-devicergb.pdf');
  const run = await start([saved.path]);
  const { page } = run;
  try {
    const statuses = await watchStatusTones(page);
    await tilesSettled(page, 1);
    await parkMouse(page);
    await fitView(page);
    await useTool(page, 'text');
    const input = page.locator(LINE);
    const box = page.locator(BOX);

    // 7. 文字工具单击原有的单行文字：单行输入框，改字，Enter / Ctrl+Enter / 点外面提交，Esc 放弃
    await step('7 文字工具改原有的单行文字', page, async () => {
      const [target] = await originalTexts(page);
      assert.ok(target, '第 1 页上有原有的文字');
      const original = await engineText(page, target.id);
      // 改完字之后文字的宽度变了：点第一个字的位置（左边不变）而不是中心
      const open = async () => {
        const at = await pageToScreen(
          page,
          target.bbox.x + 2.5,
          target.bbox.y + target.bbox.height / 2,
        );
        await page.mouse.click(at.x, at.y);
        await input.waitFor({ timeout: 5_000 });
      };
      const v0 = (await uiState(page)).version;
      const h0 = await history(page);
      await open();
      const opened = {
        boxes: await box.count(),
        value: await input.inputValue(),
        label: await input.getAttribute('aria-label'),
      };
      expectThat('7', opened.boxes === 0, '原有的单行文字用单行输入框，不是多行框', opened);
      expectThat('7', opened.value === original.content, '框里是原来的文字', { opened, original });
      expectThat('7', opened.label === '编辑页面文字', 'aria-label 是“编辑页面文字”', opened.label);
      await page.screenshot({
        path: join(shots, 'text-tool-edit-original.png'),
        clip: await input.boundingBox().then((r) => grow(r, 60, 40, 200, 60)),
      });
      // Esc 放弃
      await input.fill('Cancelled');
      await page.keyboard.press('Escape');
      expectThat('7', (await input.count()) === 0, 'Esc 之后输入框关了', await input.count());
      expectThat(
        '7',
        (await uiState(page)).version === v0,
        'Esc 放弃：文档版本不变',
        (await uiState(page)).version,
      );
      // 输入法选字期间 Enter、Esc 不提交
      await open();
      let during = null;
      await composing(
        page,
        input,
        'ce',
        async () => {
          await page.keyboard.press('Enter');
          await page.keyboard.press('Control+Enter');
          await page.keyboard.press('Escape');
          during = { inputs: await input.count(), version: (await uiState(page)).version };
        },
        '测试',
      );
      expectThat(
        '7',
        during?.inputs === 1 && during.version === v0,
        '选字期间 Enter、Ctrl+Enter、Esc：输入框还在、没提交',
        during,
      );
      await page.keyboard.press('Escape');
      // Enter 提交
      await open();
      await input.fill('Enter 7');
      await page.keyboard.press('Enter');
      await editSettled(page, v0 + 1, 'Enter 提交原有文字');
      const afterEnter = await engineText(page, target.id);
      expectThat('7', afterEnter.content === 'Enter 7', 'Enter 提交：引擎读回新文字', afterEnter);
      const h1 = await history(page);
      expectThat('7', h1.count === h0.count + 1, 'Enter 提交：历史多一步', h1);
      expectThat('7', h1.labels.at(-1) === '改字', '历史里那一步叫“改字”', h1.labels.at(-1));
      // Ctrl+Enter 提交
      await open();
      await input.fill('Ctrl 7');
      await page.keyboard.press('Control+Enter');
      await editSettled(page, v0 + 2, 'Ctrl+Enter 提交原有文字');
      const afterCtrl = await engineText(page, target.id);
      expectThat('7', afterCtrl.content === 'Ctrl 7', 'Ctrl+Enter 提交：引擎读回新文字', afterCtrl);
      // 点外面提交：那一下点击不新建文字
      await open();
      await input.fill('Outside 7');
      await clickPage(page, 20, 100);
      await editSettled(page, v0 + 3, '点外面提交原有文字');
      const afterOutside = await engineText(page, target.id);
      expectThat(
        '7',
        afterOutside.content === 'Outside 7',
        '点外面提交：引擎读回新文字',
        afterOutside,
      );
      expectThat(
        '7',
        (await box.count()) === 0 && (await input.count()) === 0,
        '点外面提交的那一下不新建文字',
        {
          boxes: await box.count(),
          inputs: await input.count(),
        },
      );
      // 没改内容：Enter 不产生历史
      await open();
      await page.keyboard.press('Enter');
      const unchanged = (await uiState(page)).version;
      expectThat('7', unchanged === v0 + 3, '没改内容就 Enter：文档版本不变', unchanged);
      await parkMouse(page);
      await canvasIdle(page);
      await page.screenshot({ path: join(shots, 'text-tool-edited-original.png') });
      observe('7', {
        original,
        opened,
        during,
        afterEnter,
        afterCtrl,
        afterOutside,
        history: h1.labels,
        versions: [v0, unchanged],
      });
    });

    // 7b. 在图形上单击也是在那里新建文字（手册第 6 节）
    await step('7b 在图形上新建文字', page, async () => {
      const paths = await pathObjects(page);
      assert.ok(paths.length > 0, '页面上有图形');
      const big = paths.sort(
        (a, b) => b.bbox.width * b.bbox.height - a.bbox.width * a.bbox.height,
      )[0];
      const spot = { x: big.bbox.x + big.bbox.width / 2, y: big.bbox.y + big.bbox.height / 2 };
      const v0 = (await uiState(page)).version;
      await clickPage(page, spot.x, spot.y);
      const opened = {
        boxes: await box.count(),
        label: await box.getAttribute('aria-label').catch(() => null),
        inputs: await input.count(),
      };
      expectThat(
        '7b',
        opened.boxes === 1 && opened.label === '新建文字',
        '在图形上单击：出现新建文字的框',
        opened,
      );
      await page.keyboard.type('OnPath');
      await page.keyboard.press('Control+Enter');
      await editSettled(page, v0 + 1, '在图形上新建文字');
      const made = (await textComponents(page)).find((c) => c.values.content === 'OnPath');
      expectThat(
        '7b',
        made !== undefined,
        '在图形上建出了文本组件',
        (await textComponents(page)).map((c) => c.values.content),
      );
      observe('7b', { spot, opened, made: made?.bbox ?? null });
      // 撤销掉，免得挡住后面的点击
      await page.keyboard.press('Control+z');
      await editSettled(page, v0 + 2, '撤销图形上的新建文字');
    });

    // 12a. 新建一段文字（多行、中英文），关文档标签时先交掉写到一半的字，再保存
    await step('12a 写到一半关文档标签、新建后保存', page, async () => {
      const made = await newText(page, 60, 60, 'Saved 12\n第二行');
      observe('12a-made', { id: made.id, values: made.values, bbox: made.bbox });
      // 写到一半关文档标签：先交掉
      const v0 = (await uiState(page)).version;
      await clickPage(page, 160, 90);
      await box.waitFor({ timeout: 5_000 });
      await page.keyboard.type('HalfWritten');
      await page.locator('.mg-doc-tab-close').click();
      const question = page.getByRole('alertdialog', {
        name: '要保存对“color-devicergb.pdf”的修改吗？',
      });
      await question.waitFor({ timeout: 5_000 });
      await question.getByRole('button', { name: '取消' }).click();
      await editSettled(page, v0 + 1, '关标签时提交写到一半的字');
      const contents = (await textComponents(page)).map((c) => c.values.content);
      expectThat(
        '12a',
        contents.includes('HalfWritten'),
        '关文档标签时写到一半的字先交掉',
        contents,
      );
      // 保存
      await useTool(page, 'select');
      const before = statSync(saved.path);
      await page.keyboard.press('Control+s');
      await waitFor(
        '保存后文档是干净的',
        async () => (await uiState(page)).dirty === false,
        15_000,
      );
      const after = statSync(saved.path);
      expectThat('12a', after.mtimeMs > before.mtimeMs, '保存后文件的修改时间变了', {
        before: before.mtimeMs,
        after: after.mtimeMs,
      });
      const objects = await engineObjects(page);
      saved.expected = {
        saved: made.values.content,
        half: 'HalfWritten',
        original: 'Outside 7',
        components: (await textComponents(page)).map((c) => c.values.content),
        objects: objects.map((o) => ({ id: o.id, kind: o.kind, comp: o.comp?.type ?? null })),
      };
      observe('12a', {
        closeCommitted: contents,
        fileBytes: [before.size, after.size],
        saved: saved.expected,
      });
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
    const box = page.locator(BOX);

    // 12. 重开：新建的文字还在，还是文本组件，能继续双击改
    await step('12 重开：文字还在、还是文本组件、能接着改', page, async () => {
      const comps = await textComponents(page);
      const saved1 = comps.find((c) => c.values.content === 'Saved 12\n第二行');
      expectThat(
        '12',
        saved1 !== undefined,
        '重开后新建的文字还在，还是文本组件',
        comps.map((c) => c.values.content),
      );
      expectThat(
        '12',
        comps.some((c) => c.values.content === 'HalfWritten'),
        '写到一半交掉的字也在',
        comps.map((c) => c.values.content),
      );
      const objects = await engineObjects(page);
      const engineComps = objects.filter((o) => o.comp?.type === 'text');
      expectThat('12', engineComps.length === comps.length, '引擎里也认得这几个文本组件', {
        engine: engineComps.length,
        ui: comps.length,
      });
      const [original] = await originalTexts(page);
      const originalText = original ? await engineText(page, original.id) : null;
      expectThat(
        '12',
        originalText?.content === 'Outside 7',
        '改过的原有文字重开后还是改后的',
        originalText,
      );
      assert.ok(saved1, '找得到新建的文字');
      // 双击接着改
      await useTool(page, 'select');
      const at = await pageToScreen(
        page,
        saved1.bbox.x + saved1.bbox.width / 2,
        saved1.bbox.y + saved1.bbox.height / 2,
      );
      const v0 = (await uiState(page)).version;
      await page.mouse.dblclick(at.x, at.y);
      await box.waitFor({ timeout: 5_000 });
      const opened = await box.inputValue();
      expectThat('12', opened === 'Saved 12\n第二行', '双击：框里是存下来的内容', opened);
      await box.fill('Saved 12\n第二行\nReopened');
      await page.keyboard.press('Control+Enter');
      await editSettled(page, v0 + 1, '重开后接着改');
      const edited = (await textComponents(page)).find((c) => c.id === saved1.id);
      expectThat(
        '12',
        edited?.values.content === 'Saved 12\n第二行\nReopened',
        '重开后改字生效',
        edited?.values.content,
      );
      await page.keyboard.press('Control+z');
      await editSettled(page, v0 + 2, '撤销重开后的修改');
      const undone = (await textComponents(page)).find((c) => c.id === saved1.id);
      expectThat(
        '12',
        undone?.values.content === 'Saved 12\n第二行',
        '撤销之后回到存下来的内容',
        undone?.values.content,
      );
      observe('12', {
        components: comps.map((c) => ({
          id: c.id,
          content: c.values.content,
          size: c.values.size,
        })),
        engineComponents: engineComps.map((o) => ({ id: o.id, comp: o.comp })),
        originalText,
        opened,
        edited: edited?.values.content,
        undone: undone?.values.content,
      });
      await page.screenshot({ path: join(shots, 'text-tool-reopened.png') });
    });
  } finally {
    await stop(run);
  }
}

// ---------- D：旋转过的页 ----------

/** 某一页上某种组件（界面里的快照）：编号、包围盒（页面坐标，pt）、参数。 */
function componentsOfKind(page, kind, index = 0) {
  return page.evaluate(
    ([kind, index]) => {
      const state = window.__magpdf.store.getState();
      const doc = state.documents[state.activeDocumentId];
      return doc.snapshot.pages[index].objects
        .filter((o) => o.component?.kind === kind)
        .map((o) => ({ id: o.id, bbox: o.bbox, values: o.component.values }));
    },
    [kind, index],
  );
}

/** 组件面板里点 `name`（面板上写的名字），再点第 `index` 页上的一点（页面坐标，pt）。返回点的屏幕位置。 */
async function placeFromPanel(page, name, x, y, index = 0) {
  await page.locator('.mg-comp-item:not([disabled])', { hasText: name }).first().click();
  return clickPage(page, x, y, index);
}

async function sessionD() {
  const pdf = copyCorpus('struct-page-rotate.pdf');
  const run = await start([pdf]);
  const { page } = run;
  try {
    await tilesSettled(page, 1);
    await parkMouse(page);
    const zoom = 1.5;
    /** 字迹在画布上的位置、编辑框里的字迹，差多少算对：和会话 A 的落点一样 */
    const tolerance = zoom >= 2 ? 3 : 2;
    const rotated = [];
    const edited = [];
    const barcodes = [];
    const undone = [];
    for (const [index, angle] of [
      [0, 90],
      [1, 180],
      [2, 270],
    ]) {
      /** 这一页上前面几步量到的，后面几步接着用 */
      const kept = {};
      /** 取消选中、鼠标挪开，画面上只剩引擎画的东西 */
      const settle = async () => {
        await deselect(page);
        await parkMouse(page);
        await canvasIdle(page);
      };

      await step(`11 /Rotate ${angle} 的页上新建文字`, page, async () => {
        await useTool(page, 'text');
        const size = await page.evaluate((index) => {
          const rect = window.__magpdf.controller().pageLayout.pageRect(index);
          return { width: rect.width, height: rect.height };
        }, index);
        await viewPageAt(page, zoom, { x: size.width / 2, y: size.height / 2 }, index);
        await parkMouse(page);
        const base = await page.screenshot({ scale: 'css' });
        const point = { x: size.width * 0.2, y: size.height * 0.35 };
        const click = await pageToScreen(page, point.x, point.y, index);
        const content = `R${angle} Hxg 测试`;
        const made = await newText(page, point.x, point.y, content, index);
        await settle();
        const shot = await page.screenshot({ scale: 'css' });
        const corner0 = await pageToScreen(page, 0, 0, index);
        const corner1 = await pageToScreen(page, size.width, size.height, index);
        const region = {
          x: corner0.x,
          y: corner0.y,
          width: corner1.x - corner0.x,
          height: corner1.y - corner0.y,
        };
        const found = await analyzeShot(page, shot, region, { base });
        assert.ok(found.ink, `第 ${index + 1} 页上量不到新文字的字迹`);
        const inkWidth = found.ink.right - found.ink.left;
        const inkHeight = found.ink.bottom - found.ink.top;
        const upright = inkWidth > inkHeight;
        const offsets = {
          left: round1(found.ink.left - click.x),
          midY: round1((found.ink.top + found.ink.bottom) / 2 - click.y),
        };
        const objects = await engineObjects(page, index);
        const engineBbox = objects.find((o) => o.id === engineIdOf(made.id))?.bbox ?? null;
        const entry = {
          page: index + 1,
          angle,
          displaySizePt: { width: size.width, height: size.height },
          clickPx: { x: round1(click.x), y: round1(click.y) },
          ink: { ...found.ink, width: inkWidth, height: inkHeight },
          upright,
          offsets,
          uiBboxPt: made.bbox,
          engineBboxUserSpace: engineBbox,
        };
        rotated.push(entry);
        Object.assign(kept, { size, base, region, content, made, ink: found.ink });
        console.log(
          `旋转页 /Rotate ${angle}：字迹 ${inkWidth}×${inkHeight} px（${upright ? '横着，正的' : '竖着，歪的'}），离点击处 左 ${offsets.left}、垂直中线 ${offsets.midY}`,
        );
        expectThat(
          `11 /Rotate ${angle}`,
          upright,
          '新建的文字在屏幕上是正的（横排，宽大于高）',
          entry,
        );
        expectThat(
          `11 /Rotate ${angle}`,
          Math.abs(offsets.left) <= 6 && Math.abs(offsets.midY) <= 8,
          '字迹左边、第一行的垂直中线离点击处不超过 6 / 8 px（手册：文字左边贴着点下去的地方，第一行上下居中对着那一点）',
          entry,
        );
        await page.screenshot({
          path: join(shots, `text-tool-rotate-${angle}.png`),
          clip: grow(region, 0, 0, 0, 0),
        });
      });

      // 选择工具双击刚建的文字：编辑框里的字迹和页面上的对得上；改一个字提交，字还是正的，左上角不动
      await step(`11 /Rotate ${angle} 的页上双击改字`, page, async () => {
        assert.ok(kept.made, '前面没有建出文字');
        const { base, region, made, ink } = kept;
        await useTool(page, 'select');
        const center = await pageToScreen(
          page,
          made.bbox.x + made.bbox.width / 2,
          made.bbox.y + made.bbox.height / 2,
          index,
        );
        await page.mouse.dblclick(center.x, center.y);
        const box = page.locator(BOX);
        await box.waitFor({ timeout: 5_000 });
        // 光标会闪，闪到的那一帧会多出一道竖线；只为量字的位置把它藏起来
        await box.evaluate((element) => {
          element.style.caretColor = 'transparent';
        });
        const rect = await box.boundingBox();
        assert.ok(rect, '编辑框有位置');
        const editor = await analyzeShot(
          page,
          await page.screenshot({ scale: 'css' }),
          grow(rect, -2, -2, -2, -2),
        );
        assert.ok(editor.ink, `/Rotate ${angle}：编辑框里量不到字迹`);
        const boxDiff = {
          left: ink.left - editor.ink.left,
          top: ink.top - editor.ink.top,
          bottom: ink.bottom - editor.ink.bottom,
        };
        console.log(
          `旋转页 /Rotate ${angle} 双击：页面上的字迹 − 编辑框里的 左 ${boxDiff.left}、顶 ${boxDiff.top}、底 ${boxDiff.bottom}`,
        );
        expectThat(
          `11 /Rotate ${angle} 双击`,
          Math.max(...Object.values(boxDiff).map(Math.abs)) <= tolerance,
          `编辑框里字迹的左边、顶、底和页面上的相差不超过 ${tolerance} px`,
          { ...boxDiff, editorInk: editor.ink, pageInk: ink },
        );

        // 改一个字（H 换成 K，字高一样）：提交，等引擎做好
        const changed = kept.content.replace('H', 'K');
        await box.fill(changed);
        const before = await uiState(page);
        await page.keyboard.press('Control+Enter');
        await editSettled(page, before.version + 1, `/Rotate ${angle} 的页上改一个字`);
        await settle();
        const after = (await textComponents(page, index)).find((c) => c.id === made.id);
        assert.ok(after, '改完之后还是那个组件');
        const found = await analyzeShot(page, await page.screenshot({ scale: 'css' }), region, {
          base,
        });
        assert.ok(found.ink, `/Rotate ${angle}：改字之后页面上量不到字迹`);
        const inkWidth = found.ink.right - found.ink.left;
        const inkHeight = found.ink.bottom - found.ink.top;
        const moved = {
          bboxX: round1(after.bbox.x - made.bbox.x),
          bboxY: round1(after.bbox.y - made.bbox.y),
          inkLeft: found.ink.left - ink.left,
          inkTop: found.ink.top - ink.top,
        };
        const entry = {
          page: index + 1,
          angle,
          content: after.values.content,
          boxDiff,
          before: { uiBboxPt: made.bbox, ink },
          after: {
            uiBboxPt: after.bbox,
            ink: { ...found.ink, width: inkWidth, height: inkHeight },
          },
          moved,
        };
        edited.push(entry);
        console.log(
          `旋转页 /Rotate ${angle} 改字之后：字迹 ${inkWidth}×${inkHeight} px，外框左上角挪了 ${moved.bboxX}, ${moved.bboxY} pt，字迹左边挪了 ${moved.inkLeft}、顶 ${moved.inkTop} px`,
        );
        expectThat(
          `11 /Rotate ${angle} 改字`,
          after.values.content === changed,
          `内容变成“${changed}”`,
          after.values.content,
        );
        expectThat(
          `11 /Rotate ${angle} 改字`,
          inkWidth > inkHeight,
          '改了一个字之后文字还是正的（宽大于高）',
          entry,
        );
        expectThat(
          `11 /Rotate ${angle} 改字`,
          Math.abs(moved.bboxX) <= 0.5 && Math.abs(moved.bboxY) <= 0.5,
          '改了一个字之后外框的左上角不动（不超过 0.5 pt）',
          entry,
        );
        expectThat(
          `11 /Rotate ${angle} 改字`,
          Math.abs(moved.inkLeft) <= tolerance && Math.abs(moved.inkTop) <= tolerance,
          `改了一个字之后字迹的左边、顶不动（不超过 ${tolerance} px）`,
          entry,
        );
        kept.afterEdit = after;
      });

      // 组件面板里点 Code 128，再点页面：条码是横的，左上角在点的地方
      await step(`11 /Rotate ${angle} 的页上放 Code 128`, page, async () => {
        assert.ok(kept.afterEdit, '前面没有改成字');
        const { size, region } = kept;
        await settle();
        const base = await page.screenshot({ scale: 'css' });
        const before = await uiState(page);
        const point = { x: size.width * 0.1, y: size.height * 0.6 };
        const click = await placeFromPanel(page, 'Code 128', point.x, point.y, index);
        await editSettled(page, before.version + 1, `/Rotate ${angle} 的页上放 Code 128`);
        const code = await waitFor(
          '新放的条码被选中',
          async () => {
            const state = await uiState(page);
            if (state.selection.length !== 1) return null;
            return (
              (await componentsOfKind(page, 'code128', index)).find(
                (c) => c.id === state.selection[0],
              ) ?? null
            );
          },
          5_000,
        );
        await settle();
        const found = await analyzeShot(page, await page.screenshot({ scale: 'css' }), region, {
          base,
        });
        assert.ok(found.ink, `/Rotate ${angle}：页面上量不到条码`);
        const inkWidth = found.ink.right - found.ink.left;
        const inkHeight = found.ink.bottom - found.ink.top;
        const corner = await pageToScreen(page, code.bbox.x, code.bbox.y, index);
        const offsets = {
          left: round1(found.ink.left - click.x),
          top: round1(found.ink.top - click.y),
          bboxLeft: round1(corner.x - click.x),
          bboxTop: round1(corner.y - click.y),
        };
        const objects = await engineObjects(page, index);
        const entry = {
          page: index + 1,
          angle,
          clickPx: { x: round1(click.x), y: round1(click.y) },
          ink: { ...found.ink, width: inkWidth, height: inkHeight },
          offsets,
          uiBboxPt: code.bbox,
          engineBboxUserSpace: objects.find((o) => o.id === engineIdOf(code.id))?.bbox ?? null,
        };
        barcodes.push(entry);
        Object.assign(kept, { code, codeInk: found.ink, codeClick: click });
        console.log(
          `旋转页 /Rotate ${angle} Code 128：${inkWidth}×${inkHeight} px（${inkWidth > inkHeight ? '横着，正的' : '竖着，歪的'}），离点击处 左 ${offsets.left}、顶 ${offsets.top}`,
        );
        expectThat(
          `11 /Rotate ${angle} Code 128`,
          inkWidth > inkHeight && code.bbox.width > code.bbox.height,
          '条码是横的（画面上和外框都是宽大于高）',
          entry,
        );
        expectThat(
          `11 /Rotate ${angle} Code 128`,
          Math.abs(offsets.left) <= 6 && Math.abs(offsets.top) <= 6,
          '条码的左上角离点击处不超过 6 px',
          entry,
        );
        await page.screenshot({
          path: join(shots, `text-tool-rotate-${angle}-barcode.png`),
          clip: grow(region, 0, 0, 0, 0),
        });
      });

      // 撤销两次（条码没了、字改回去），重做两次（都回来）：对象数、内容、位置对得上
      await step(`11 /Rotate ${angle} 的页上撤销两次、重做两次`, page, async () => {
        assert.ok(kept.code, '前面没有放出条码');
        const look = async () => ({
          version: (await uiState(page)).version,
          uiObjects: (await uiState(page)).objects[index],
          engineObjects: (await engineObjects(page, index)).length,
          texts: (await textComponents(page, index)).map((c) => [c.values.content, c.bbox]),
          codes: (await componentsOfKind(page, 'code128', index)).map((c) => c.bbox),
        });
        const full = await look();
        for (const n of [1, 2]) {
          await page.keyboard.press('Control+z');
          await editSettled(page, full.version + n, `第 ${n} 次撤销`);
        }
        const gone = await look();
        for (const n of [1, 2]) {
          await page.keyboard.press('Control+Shift+z');
          await editSettled(page, full.version + 2 + n, `第 ${n} 次重做`);
        }
        const back = await look();
        undone.push({ page: index + 1, angle, full, gone, back });
        console.log(
          `旋转页 /Rotate ${angle} 撤销两次、重做两次：对象数（界面、引擎）${full.uiObjects}、${full.engineObjects} → ${gone.uiObjects}、${gone.engineObjects} → ${back.uiObjects}、${back.engineObjects}`,
        );
        expectThat(
          `11 /Rotate ${angle} 撤销`,
          gone.uiObjects === full.uiObjects - 1 &&
            gone.engineObjects === full.engineObjects - 1 &&
            gone.codes.length === 0,
          '撤销两次：条码没了，对象数少一个',
          { full, gone },
        );
        expectThat(
          `11 /Rotate ${angle} 撤销`,
          gone.texts.length === 1 && gone.texts[0][0] === kept.content,
          '撤销两次：文字改回原来的内容',
          gone.texts.map((text) => text[0]),
        );
        expectThat(
          `11 /Rotate ${angle} 重做`,
          back.uiObjects === full.uiObjects &&
            back.engineObjects === full.engineObjects &&
            JSON.stringify(back.texts) === JSON.stringify(full.texts) &&
            JSON.stringify(back.codes) === JSON.stringify(full.codes),
          '重做两次：对象数、文字的内容和位置、条码的位置都和撤销前一样',
          { full, back },
        );
      });
    }
    observe('11', rotated);
    observe('11 双击改字', edited);
    observe('11 Code 128', barcodes);
    observe('11 撤销重做', undone);
  } finally {
    await stop(run);
  }
}

// ---------- E：只能添加内容的页 ----------

async function sessionE() {
  // PDFium（原版和修补版都）写不出 Type3 字体的文字，重写这一页会丢掉它，所以这一页只能添加内容
  const pdf = copyCorpus('text-type3.pdf');
  const run = await start([pdf]);
  const { page } = run;
  try {
    const statuses = await watchStatusTones(page);
    await tilesSettled(page, 1);
    await parkMouse(page);
    await fitView(page);
    const box = page.locator(BOX);
    const input = page.locator(LINE);

    await step('E 只能添加内容的页', page, async () => {
      // 最上面的一个：Helvetica 的那一行，不是 Type3 的
      const target = (await originalTexts(page)).at(-1);
      assert.ok(target, '页面上有原有的文字');
      const center = await pageToScreen(
        page,
        target.bbox.x + target.bbox.width / 2,
        target.bbox.y + target.bbox.height / 2,
      );
      const v0 = (await uiState(page)).version;
      // 文字工具单击原有的文字：不能改，状态栏说原因，不新建
      await useTool(page, 'text');
      const statusBefore = (await statuses()).length;
      await page.mouse.click(center.x, center.y);
      const said = await waitFor(
        '状态栏说这一页只能添加内容',
        async () => {
          const list = (await statuses()).slice(statusBefore);
          return list.length > 0 ? list : null;
        },
        3_000,
      );
      expectThat(
        'E',
        said.at(-1).text === '这一页只能添加内容，无法修改原有文字',
        '状态栏：这一页只能添加内容，无法修改原有文字',
        said,
      );
      const opened = { boxes: await box.count(), inputs: await input.count() };
      expectThat(
        'E',
        opened.boxes === 0 && opened.inputs === 0,
        '原有的文字没有打开编辑框',
        opened,
      );
      expectThat(
        'E',
        (await uiState(page)).version === v0,
        '文档没变',
        (await uiState(page)).version,
      );
      // 选择工具双击：同样
      await useTool(page, 'select');
      const statusMid = (await statuses()).length;
      await page.mouse.dblclick(center.x, center.y);
      const saidAgain = await waitFor(
        '双击也说这一页只能添加内容',
        async () => {
          const list = (await statuses()).slice(statusMid);
          return list.length > 0 ? list : null;
        },
        3_000,
      );
      expectThat(
        'E',
        saidAgain.at(-1).text === '这一页只能添加内容，无法修改原有文字',
        '选择工具双击：同样的提示',
        saidAgain,
      );
      // 新建的能建，也能改
      await useTool(page, 'text');
      // 落在 Helvetica 那一行和下面的绿条之间的空白处
      const made = await newText(page, 100, 137, 'Added on overlay');
      expectThat('E', made.added === true, '只能添加内容的页上能新建文字', made);
      await useTool(page, 'select');
      const at = await pageToScreen(
        page,
        made.bbox.x + made.bbox.width / 2,
        made.bbox.y + made.bbox.height / 2,
      );
      const v1 = (await uiState(page)).version;
      await page.mouse.dblclick(at.x, at.y);
      await box.waitFor({ timeout: 5_000 });
      await box.fill('Added on overlay 2');
      await page.keyboard.press('Control+Enter');
      await editSettled(page, v1 + 1, '改新建的文字');
      const edited = (await textComponents(page)).find((c) => c.id === made.id);
      expectThat(
        'E',
        edited?.values.content === 'Added on overlay 2',
        '新建的文字能改',
        edited?.values.content,
      );
      await parkMouse(page);
      await canvasIdle(page);
      await page.screenshot({ path: join(shots, 'text-tool-overlay.png') });
      observe('E', {
        textToolStatus: said.map((s) => s.text),
        dblclickStatus: saidAgain.map((s) => s.text),
        opened,
        created: made.values.content,
        edited: edited?.values.content,
      });
    });
  } finally {
    await stop(run);
  }
}

// ---------- F：编辑框开着时，用别的办法离开 ----------

/** 所有打开的文档：名字、版本、改过没有、是不是当前文档、第 1 页上的文本组件内容（界面里的快照）。 */
function documentsOf(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documentOrder.map((id) => {
      const doc = state.documents[id];
      return {
        id,
        name: doc.snapshot.name,
        version: doc.snapshot.version,
        dirty: doc.snapshot.dirty,
        active: state.activeDocumentId === id,
        texts: doc.snapshot.pages[0].objects
          .filter((o) => o.component?.kind === 'text')
          .map((o) => o.component.values.content),
      };
    });
  });
}

/**
 * 文档 A（color-devicergb.pdf 的副本）第 1 页上几处互不重叠的空白（页面坐标，pt）：每个场景用一处，免得点到
 * 前面新建的文字。页面底部的原有文字占 x 21–149、y 173–182，这里都躲开。
 */
const FREE_SPOTS = [
  [20, 192],
  [90, 192],
  [160, 192],
  [230, 192],
  [165, 176],
  [235, 176],
];

async function sessionF() {
  const fileA = copyCorpus('color-devicergb.pdf', 'leave-a.pdf');
  const fileB = copyCorpus('freight-bl-composite.pdf', 'leave-b.pdf');
  const run = await start([fileA, fileB]);
  const { page } = run;
  const kept = [];
  try {
    await tilesSettled(page, 1);
    await parkMouse(page);
    const box = page.locator(BOX);
    const tabOf = (name) => page.locator('.mg-doc-tab-title', { hasText: name });
    const docOf = async (name) => (await documentsOf(page)).find((d) => d.name === name);
    const QUESTION = '要保存对“leave-a.pdf”的修改吗？';

    /** 回到文档 A，文字工具，整页，在 `spot` 点一下并输入 `text`：编辑框开着、字还没提交。 */
    const openBox = async (spot, text) => {
      if (!(await docOf('leave-a.pdf')).active) {
        await tabOf('leave-a.pdf').click();
        await waitFor('A 成了当前文档', async () => (await docOf('leave-a.pdf')).active, 5_000);
        await tilesSettled(page, 1);
      }
      // 焦点在标签页、面板的控件上时，v、t 不是快捷键
      await page.evaluate(
        () => document.activeElement instanceof HTMLElement && document.activeElement.blur(),
      );
      await useTool(page, 'text');
      await fitView(page);
      await clickPage(page, spot[0], spot[1]);
      await box.waitFor({ timeout: 5_000 });
      await typeText(page, text);
    };
    /** 等编辑框关掉、文档 A 里多了内容是 `text` 的文本组件；等不到返回 false。 */
    const committed = (text) =>
      waitFor(
        `“${text}”被交掉了`,
        async () => (await box.count()) === 0 && (await docOf('leave-a.pdf')).texts.includes(text),
        4_000,
      ).then(
        () => true,
        () => false,
      );

    await step('F1 编辑框开着时切到另一个文档', page, async () => {
      await openBox(FREE_SPOTS[0], 'F1Tab');
      const v0 = (await docOf('leave-a.pdf')).version;
      await tabOf('leave-b.pdf').click();
      const ok = await committed('F1Tab');
      const after = await documentsOf(page);
      expectThat(
        'F1',
        ok,
        '切到另一个文档时，写了一半的字先交掉（手册 6：切换或关闭文档时写好的字会先交掉）',
        after,
      );
      if (ok) kept.push('F1Tab');
      expectThat(
        'F1',
        ok && after.find((d) => d.name === 'leave-a.pdf').version === v0 + 1,
        '交掉的字在 A 里是一步历史，B 没被改',
        {
          a: after.find((d) => d.name === 'leave-a.pdf'),
          b: after.find((d) => d.name === 'leave-b.pdf'),
        },
      );
      observe('F1', { committed: ok, documents: after });
    });

    await step('F2 编辑框开着时点图层面板', page, async () => {
      await openBox(FREE_SPOTS[1], 'F2Layer');
      await page.getByText('路径 3', { exact: true }).click();
      const ok = await committed('F2Layer');
      expectThat('F2', ok, '点图层面板里的一行：写了一半的字先交掉', await documentsOf(page));
      if (ok) kept.push('F2Layer');
      observe('F2', { committed: ok });
    });

    await step('F3 编辑框开着时点菜单栏', page, async () => {
      await openBox(FREE_SPOTS[2], 'F3Menu');
      await page
        .locator('.mg-menubar .mg-menu')
        .filter({ hasText: /^编辑$/ })
        .click();
      const ok = await committed('F3Menu');
      expectThat('F3', ok, '点菜单栏：写了一半的字先交掉', await documentsOf(page));
      if (ok) kept.push('F3Menu');
      await page.keyboard.press('Escape');
      await waitFor(
        '菜单关了',
        async () => (await page.locator('.mg-menubar .mg-menu-item').count()) === 0,
        3_000,
      );
      observe('F3', { committed: ok });
    });

    await step('F5 编辑框开着时按 Ctrl+Z', page, async () => {
      await openBox(FREE_SPOTS[3], 'F5Undo');
      const before = await docOf('leave-a.pdf');
      await page.keyboard.press('Control+z');
      await canvasIdle(page);
      const value = await box.inputValue();
      const after = await docOf('leave-a.pdf');
      expectThat(
        'F5',
        (await box.count()) === 1 && after.version === before.version,
        'Ctrl+Z 只撤销框里的输入：框还开着，文档的历史没动',
        { boxes: await box.count(), before: before.version, after: after.version },
      );
      expectThat(
        'F5',
        kept.every((text) => after.texts.includes(text)),
        '前面交掉的文字没有被 Ctrl+Z 撤销',
        { kept, texts: after.texts },
      );
      await page.keyboard.press('Escape');
      await waitFor('框关了', async () => (await box.count()) === 0, 3_000);
      observe('F5', { valueAfterUndo: value, version: [before.version, after.version] });
    });

    await step('F6 编辑框开着时按 Ctrl+S', page, async () => {
      await openBox(FREE_SPOTS[4], 'F6Save');
      const before = statSync(fileA);
      await page.keyboard.press('Control+s');
      const saved = await waitFor(
        '保存完',
        async () => (await docOf('leave-a.pdf')).dirty === false,
        5_000,
      ).then(
        () => true,
        () => false,
      );
      const after = statSync(fileA);
      const boxesAfter = await box.count();
      const status = await statusNow(page);
      // 手册 6 没把“保存”列进“先交掉写好的字”的清单（打印、拆分、批量生成、存储为模板在里面），但按了 Ctrl+S
      // 什么也不发生、也没有提示，用户会以为存了：期望是保存（写了一半的字先交掉，和 Ctrl+P 一样）
      expectThat(
        'F6',
        saved,
        'Ctrl+S 要保存文档（写了一半的字先交掉再存，和 Ctrl+P 一样），不能没有任何反应',
        { saved, boxStillOpen: boxesAfter === 1, fileBytes: [before.size, after.size], status },
      );
      observe('F6', {
        saved,
        boxStillOpen: boxesAfter === 1,
        fileBytes: [before.size, after.size],
        status,
      });
      if (boxesAfter === 1) {
        await page.keyboard.press('Control+Enter');
      }
      const ok = await committed('F6Save');
      expectThat('F6', ok, 'Ctrl+S 之后框里写了一半的字没丢，还能交掉', await documentsOf(page));
      if (ok) kept.push('F6Save');
    });

    await step('F7 编辑框开着时关窗口，保存，重开', page, async () => {
      await openBox(FREE_SPOTS[5], 'F7Close');
      requestWindowClose(run.app.pid);
      const ask = page.getByRole('alertdialog', { name: QUESTION });
      await ask.waitFor({ timeout: 5_000 });
      const ok = await committed('F7Close');
      expectThat('F7', ok, '关窗口：问要不要保存之前，写了一半的字先交掉', await documentsOf(page));
      if (ok) kept.push('F7Close');
      await ask.getByRole('button', { name: '保存', exact: true }).click();
      await waitFor(
        '程序退出',
        () => run.app.exitCode !== null || run.app.signalCode !== null,
        10_000,
      );
    });
  } finally {
    await stop(run);
  }

  // 重开存好的文件：交掉的字都在
  const again = await start([fileA]);
  try {
    await step('F7 重开：交掉的字都在', again.page, async () => {
      await tilesSettled(again.page, 1);
      const texts = (await textComponents(again.page)).map((c) => c.values.content);
      expectThat(
        'F7',
        kept.length > 0 && kept.every((text) => texts.includes(text)),
        '保存、重开之后，前面交掉的字都在',
        { kept, texts },
      );
      observe('F7-reopen', { kept, texts });
    });
  } finally {
    await stop(again);
  }
}

// ---------- 主程序 ----------

/** 一次会话：起不来、连不上这类整体失败也只记一条，不拦着后面的会话。 */
async function session(name, body) {
  // MAGPDF_E2E_ONLY=D：只跑名字以 D 开头的那次
  if (only.length > 0 && !only.includes(name.split(' ')[0])) return;
  const started = Date.now();
  try {
    await body();
  } catch (error) {
    failures.push({ step: `会话 ${name}`, error: describeError(error) });
    console.log(`会话失败 [${name}]：${describeError(error).split(' | ')[0]}`);
  }
  summary.steps[`会话 ${name}`] = Number(((Date.now() - started) / 1000).toFixed(1));
}

const saved = { path: null, expected: null };
try {
  await session('A 空白文档', () => sessionA());
  await session('B 原有文字、保存', () => sessionB(saved));
  await session('C 重开', () => sessionC(saved));
  await session('D 旋转页', () => sessionD());
  await session('E 只能添加内容的页', () => sessionE());
  await session('F 离开编辑框的其他办法', () => sessionF());
  console.log(JSON.stringify(summary));
  if (findings.length > 0 || failures.length > 0) {
    console.log(`发现的问题 ${findings.length} 条，步骤失败 ${failures.length} 个`);
    console.log(JSON.stringify({ findings, failures }, null, 1));
    process.exitCode = 1;
  } else {
    console.log('文字工具：通过');
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
