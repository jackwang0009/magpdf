/**
 * 端到端：零碎几项的界面（《交互设计》4.3、5.1、5.3、5.5、7）。
 *
 *   A 一页 A4：组件面板上停在“QR 码”上出大图，移开收起
 *     → 页面空白处右键 >“页面属性”：信息面板“页面”一节各行对
 *     → 文字工具建两行文字（没框），设字距 200、首行缩进 10 mm：引擎给的外框变宽、右移，编辑框里的字迹和页面上的
 *       对得上；撤销两次回去
 *     → 拖框建有框的文本，设字距、缩进：外框不变，编辑框（可编辑的 div）里的字迹和页面上的对得上
 *   B 另一页：建一个蓝色的文本组件存盘
 *     → 脚本直接改文件里那个内容组的内容流（颜色改一个数字，文件长度、各对象偏移不变），改之前的另存一份
 *   C 两份一起打开：原样的那份不算改过；改过的那份图层面板有灰色感叹号、属性面板有说明、画布右键有“按参数重新生成”
 *     → 图层右键“按参数重新生成”：记号没了，页面上回到蓝色
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/small-items.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/small-items-*.png。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { constants as zlib, deflateSync, inflateSync } from 'node:zlib';
import {
  analyzeShot,
  canvasIdle,
  cleanUp,
  connect,
  documentState,
  dragTextBox,
  editSettled,
  engineDoc,
  engineRequest,
  invokeTry,
  isRunning,
  launchApp,
  pageColors,
  pageToScreen,
  parkMouse,
  repo,
  requestWindowClose,
  sleep,
  tilesSettled,
  vectorPdf,
  viewPageAt,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const shot = (page, name, clip) =>
  page.screenshot({ path: join(shots, `small-items-${name}.png`), ...(clip ? { clip } : {}) });

const work = mkdtempSync(join(tmpdir(), 'magpdf-e2e-small-items-'));
/** A4 一页 */
const A4 = { width: 210, height: 297 };
/** 10 mm 是多少 pt */
const INDENT = (10 * 72) / 25.4;
const MODIFIED = '内容被别的软件改过，和参数对不上了';
/** 编辑框里的字迹和页面上的最多差几个 CSS 像素（放大到 200% 量） */
const TOLERANCE = 4;

const result = { inkDiff: {} };
/** 这个脚本自己开的程序：最后还在的结束掉。 */
const launched = [];

async function start(files) {
  const running = await launchApp(appBin, files);
  launched.push(running);
  const { browser, page } = await connect(running.port);
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await tilesSettled(page, 1);
  await parkMouse(page);
  return { ...running, browser, page, problems };
}

/** 关窗口；改过的话点“不保存”。 */
async function quit(run) {
  requestWindowClose(run.app.pid);
  await waitFor(
    '测试窗口退出',
    async () => {
      if (!isRunning(run.app.pid)) return true;
      const discard = run.page.getByRole('button', { name: '不保存' });
      if (await discard.isVisible().catch(() => false))
        await discard.click().catch(() => undefined);
      return false;
    },
    15_000,
    200,
  );
  await run.browser.close().catch(() => undefined);
  assert.deepEqual(run.problems, []);
}

/** 第 1 页上的对象：编号、包围盒（页面坐标，pt）、组件参数、是不是被改过。 */
const objects = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[0].objects.map((o) => ({
      id: o.id,
      bbox: o.bbox,
      values: o.component?.values ?? null,
      modified: o.component?.modified === true,
    }));
  });

async function objectOf(page, id) {
  const found = (await objects(page)).find((o) => o.id === id);
  assert.ok(found, `没有对象 ${id}`);
  return found;
}

/** 刚建好、被选中的组件。 */
const selectedComponent = (page) =>
  waitFor(
    '新组件被选中',
    async () => {
      const { selection } = await documentState(page);
      if (selection.length !== 1) return null;
      return (await objects(page)).find((o) => o.id === selection[0] && o.values) ?? null;
    },
    5_000,
  );

const blur = (page) =>
  page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });

async function useTool(page, tool) {
  // 焦点在面板的输入框里时，v、t 是输入的字
  await blur(page);
  await page.keyboard.press(tool === 'text' ? 't' : 'v');
  await waitFor(
    `工具换成 ${tool}`,
    () => page.evaluate((t) => window.__magpdf.store.getState().activeTool === t, tool),
    3_000,
  );
}

async function deselect(page) {
  await useTool(page, 'select');
  await page.keyboard.press('Escape');
  await waitFor('取消选中', async () => (await documentState(page)).selection.length === 0, 3_000);
}

/** 做一件改文档的事，等改完。 */
async function changed(page, what, action) {
  const { version } = await documentState(page);
  await action();
  await editSettled(page, version + 1, what);
}

async function fitPage(page) {
  await page.evaluate(() => window.__magpdf.controller().fitPage());
  await canvasIdle(page);
}

const showPanel = (page, name) => page.locator('.dv-tab', { hasText: name }).first().click();

/** 在面板 `panel`（标签名）的输入框 `label` 里填 `value` 回车，等改完。 */
async function setPanelValue(page, panel, root, label, value) {
  await showPanel(page, panel);
  const input = page.locator(`${root} input[aria-label="${label}"]`);
  await input.waitFor({ state: 'visible', timeout: 5_000 });
  await changed(page, `设${label} ${value}`, async () => {
    await input.fill(value);
    await input.press('Enter');
  });
  await blur(page);
}

/**
 * 文本组件在画布上的字迹：取消选中、挪开鼠标、放大（最多 200%，画布放得下整个外框），量外框那一块。
 */
async function pageInk(page, box) {
  await deselect(page);
  const zoom = await page.evaluate(
    ([width, height]) => {
      const { viewport } = window.__magpdf.controller();
      const fit = (side, points) => (0.85 * side) / ((points * 96) / 72);
      return Math.min(2, fit(viewport.width, width), fit(viewport.height, height));
    },
    [box.width, box.height],
  );
  await viewPageAt(page, zoom, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  await parkMouse(page);
  await canvasIdle(page);
  const a = await pageToScreen(page, box.x, box.y);
  const b = await pageToScreen(page, box.x + box.width, box.y + box.height);
  const measured = await analyzeShot(page, await page.screenshot({ scale: 'css' }), {
    x: a.x - 6,
    y: a.y - 6,
    width: b.x - a.x + 12,
    height: b.y - a.y + 12,
  });
  assert.ok(measured.ink, '外框里量不到字迹');
  return { ...measured.ink, scale: a.scale };
}

/**
 * 双击组件打开编辑框（视图用 `pageInk` 定好的），量编辑框里的字迹，Esc 放弃。返回字迹和编辑框是什么元素。
 */
async function editorInk(page, id, name) {
  const { bbox } = await objectOf(page, id);
  const center = await pageToScreen(page, bbox.x + bbox.width / 2, bbox.y + bbox.height / 2);
  await page.mouse.dblclick(center.x, center.y);
  const editor = page.locator('.mg-canvas-text-box');
  await editor.waitFor({ timeout: 5_000 });
  // 光标、选中的底色也算“有墨”：光标藏起来、收到末尾
  const tag = await editor.evaluate((element) => {
    element.style.caretColor = 'transparent';
    if (element instanceof HTMLTextAreaElement) {
      element.setSelectionRange(element.value.length, element.value.length);
    } else {
      window.getSelection()?.collapse(element, element.childNodes.length);
    }
    return element.tagName;
  });
  await parkMouse(page);
  const rect = await editor.boundingBox();
  assert.ok(rect, '编辑框有位置');
  // 边上一圈是虚线边框，不量
  const measured = await analyzeShot(page, await page.screenshot({ scale: 'css' }), {
    x: rect.x + 2,
    y: rect.y + 2,
    width: rect.width - 4,
    height: rect.height - 4,
  });
  await shot(page, name, rect);
  assert.ok(measured.ink, '编辑框里量不到字迹');
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached', timeout: 5_000 });
  return { ink: measured.ink, tag };
}

/** 页面上的字迹减编辑框里的，四边各差多少像素；超过容差不过。 */
function compareInk(name, onPage, inEditor) {
  const diff = Object.fromEntries(
    ['left', 'top', 'right', 'bottom'].map((side) => [side, onPage[side] - inEditor[side]]),
  );
  result.inkDiff[name] = diff;
  assert.ok(
    Object.values(diff).every((value) => Math.abs(value) <= TOLERANCE),
    `${name}：编辑框里的字迹和页面上的对不上 ${JSON.stringify(diff)}`,
  );
}

// ---------- A：大图、页面属性、字距和首行缩进 ----------

async function sessionA() {
  const path = join(work, '单证.pdf');
  writeFileSync(path, vectorPdf(A4, ['0.8 0.8 0.8 rg 36 760 200 40 re f']));
  const run = await start([path]);
  const { page } = run;

  // 组件面板只有自己的滚动条：外面几层都没有被撑得能滚
  const overflowing = await page.evaluate(() => {
    const found = [];
    for (let at = document.querySelector('.mg-components-panel'); at; at = at.parentElement) {
      if (at.scrollHeight > at.clientHeight + 1 && getComputedStyle(at).overflowY !== 'visible') {
        found.push(`${at.className || at.tagName} ${at.scrollHeight} > ${at.clientHeight}`);
      }
    }
    return found;
  });
  assert.deepEqual(overflowing, []);

  // 悬停大图
  const qr = page
    .locator('.mg-comp-items li')
    .filter({ has: page.locator('.mg-comp-name', { hasText: /^QR 码$/ }) })
    .first();
  await qr.scrollIntoViewIfNeeded();
  // 滚动会收起大图：滚完再停上去
  await sleep(200);
  await qr.hover();
  const card = page.locator('.mg-comp-card');
  await card.waitFor({ timeout: 3_000 });
  assert.equal(await card.locator('.mg-comp-card-name').textContent(), 'QR 码');
  assert.equal(await card.locator('.mg-comp-card-size').textContent(), '默认尺寸：模块尺寸 0.5 mm');
  const [at, item] = [await card.boundingBox(), await qr.boundingBox()];
  const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert.ok(at.x >= item.x + item.width || at.x + at.width <= item.x, '大图在旁边，不盖住卡片');
  assert.ok(at.y >= 0 && at.y + at.height <= view.height && at.x + at.width <= view.width);
  await shot(page, 'hover');
  await parkMouse(page);
  await card.waitFor({ state: 'detached', timeout: 3_000 });

  // 页面属性
  await fitPage(page);
  const blank = await pageToScreen(page, 400, 600);
  await page.mouse.click(blank.x, blank.y, { button: 'right' });
  await page.locator('.mg-canvas-menu [role="menuitem"]', { hasText: '页面属性' }).click();
  const section = page.locator('.mg-info section[aria-label="页面"]');
  await section.waitFor({ timeout: 5_000 });
  const rows = await waitFor(
    '“页面”一节查完了',
    async () => {
      const found = await section.evaluate((element) =>
        Object.fromEntries(
          [...element.querySelectorAll('dt')].map((dt) => [
            dt.textContent,
            dt.nextElementSibling?.textContent,
          ]),
        ),
      );
      return found['修改'] === '可以修改' ? found : null;
    },
    20_000,
  );
  assert.deepEqual(rows, {
    页码: '第 1 页，共 1 页',
    尺寸: '210.00 × 297.00 mm · 595.28 × 841.89 pt（A4）',
    旋转: '0°',
    可见区域: '[0.00, 0.00, 210.00, 297.00] mm',
    对象: '1 个',
    修改: '可以修改',
  });
  await shot(page, 'page-info');
  result.page = rows;

  // 没框的文本：两行，每行都是一段
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.setTextStyle({ font: 'Arial' });
    state.setTextSize(24);
  });
  await fitPage(page);
  await useTool(page, 'text');
  const spot = await pageToScreen(page, 80, 200);
  await page.mouse.click(spot.x, spot.y);
  await page.locator('textarea.mg-canvas-text-box').waitFor({ timeout: 5_000 });
  await page.keyboard.type('ABCDEFGH');
  await page.keyboard.press('Enter');
  await page.keyboard.type('IJKL');
  await changed(page, '新建文字', () => page.keyboard.press('Control+Enter'));
  const made = await selectedComponent(page);
  await setPanelValue(page, '字符', '.mg-character-panel', '字距', '200');
  const tracked = await objectOf(page, made.id);
  assert.equal(tracked.values.extra.tracking, 200);
  // 最宽的一行 8 个字，中间 7 个字距
  const widened = tracked.bbox.width - made.bbox.width;
  assert.ok(Math.abs(widened - 7 * 0.2 * 24) < 0.6, `外框宽了 ${widened} pt`);
  await setPanelValue(page, '段落', '.mg-paragraph-panel', '首行缩进', '10');
  const indented = await objectOf(page, made.id);
  assert.ok(Math.abs(indented.values.extra.indent - INDENT) < 0.001);
  // 两行都缩进：外框整个右移，宽不变
  const moved = indented.bbox.x - tracked.bbox.x;
  assert.ok(Math.abs(moved - INDENT) < 0.6, `外框右移了 ${moved} pt`);
  assert.ok(Math.abs(indented.bbox.width - tracked.bbox.width) < 0.6);
  result.unboxed = { made: made.bbox, tracked: tracked.bbox, indented: indented.bbox };

  const seen = await pageInk(page, indented.bbox);
  const editing = await editorInk(page, made.id, 'editor');
  assert.equal(editing.tag, 'TEXTAREA');
  compareInk('unboxed', seen, editing.ink);

  await deselect(page);
  await changed(page, '撤销首行缩进', () => page.keyboard.press('Control+z'));
  await changed(page, '撤销字距', () => page.keyboard.press('Control+z'));
  const undone = await objectOf(page, made.id);
  assert.ok(!undone.values.extra.tracking && !undone.values.extra.indent);
  for (const side of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(undone.bbox[side] - made.bbox[side]) < 0.01, `撤销以后 ${side} 回去`);
  }

  // 有框的文本：外框是框，不跟着变；编辑框是可编辑的 div
  await fitPage(page);
  await useTool(page, 'text');
  await dragTextBox(page, { x: 20, y: 150, width: 100, height: 35 });
  await page.keyboard.type('ABCD EFGH');
  await page.keyboard.press('Enter');
  await page.keyboard.type('IJKL');
  await changed(page, '新建有框的文本', () => page.keyboard.press('Control+Enter'));
  const boxed = await selectedComponent(page);
  assert.ok(boxed.values.extra.boxWidth > 0, '拖出来的是有框的文本');
  await setPanelValue(page, '字符', '.mg-character-panel', '字距', '200');
  const before = await pageInk(page, boxed.bbox);
  await page.evaluate((id) => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, [id]);
  }, boxed.id);
  await setPanelValue(page, '段落', '.mg-paragraph-panel', '首行缩进', '10');
  const shifted = await objectOf(page, boxed.id);
  for (const side of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(shifted.bbox[side] - boxed.bbox[side]) < 0.01, `框的 ${side} 不变`);
  }
  const after = await pageInk(page, shifted.bbox);
  const shift = after.left - before.left;
  assert.ok(Math.abs(shift - INDENT * after.scale) <= 2, `页面上的字右移了 ${shift} px`);
  const editingBox = await editorInk(page, boxed.id, 'editor-boxed');
  assert.equal(editingBox.tag, 'DIV');
  compareInk('boxed', after, editingBox.ink);
  await quit(run);
}

// ---------- B、C：组件被别的软件改过 ----------

/** 建一个蓝色的文本组件，存盘。 */
async function sessionB(path) {
  writeFileSync(path, vectorPdf(A4, ['0.8 0.8 0.8 rg 36 36 60 20 re f']));
  const run = await start([path]);
  const { page } = run;
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.setTextStyle({ font: 'Arial', color: '#336699' });
    state.setTextSize(24);
  });
  await fitPage(page);
  await useTool(page, 'text');
  const spot = await pageToScreen(page, 100, 200);
  await page.mouse.click(spot.x, spot.y);
  await page.locator('textarea.mg-canvas-text-box').waitFor({ timeout: 5_000 });
  await page.keyboard.type('MODIFY ME');
  await changed(page, '新建文字', () => page.keyboard.press('Control+Enter'));
  await useTool(page, 'select');
  await page.keyboard.press('Control+s');
  await waitFor(
    '存好了',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return state.documents[state.activeDocumentId].snapshot.dirty === false;
      }),
    15_000,
  );
  await quit(run);
}

/** 内容组内容里画字用的 RGB 颜色（`r g b rg`）。开头那句 `0 0 0 rg` 是 PDFium 每条流都写的默认值，不是它。 */
const COLOR = /(?!0 0 0 rg)(?<![0-9.])([0-9.]+)( [0-9.]+ [0-9.]+ rg\b)/;

/** 红色分量（0.2）小数点后第一位换成 9、8、7：都比绿、蓝大得多，看得出偏红。长度不变。 */
function redder(number) {
  const dot = number.indexOf('.');
  assert.ok(dot >= 0, `红色分量是小数：${number}`);
  return [...'987'].map((digit) => number.slice(0, dot + 1) + digit + number.slice(dot + 2));
}

/**
 * 改红色分量、压回去，不能比原来长（多出来的没地方写）：换几个数字、压缩级别和算法试，空白并起来也试。
 */
function recompress(content, color, size) {
  for (const number of redder(color[1])) {
    const edited =
      content.slice(0, color.index) + number + content.slice(color.index + color[1].length);
    for (const text of [edited, edited.replace(/\s+/g, ' ').trim()]) {
      for (const strategy of [zlib.Z_DEFAULT_STRATEGY, zlib.Z_FILTERED, zlib.Z_RLE]) {
        for (let level = 9; level >= 1; level--) {
          const packed = deflateSync(Buffer.from(text, 'latin1'), { level, strategy });
          if (packed.length <= size) return packed;
        }
      }
    }
  }
  return assert.fail(`改过的内容压不进原来的 ${size} 字节`);
}

/**
 * 像别的软件那样改掉文件里组件内容组的颜色：红色分量改一个数字（偏红了）。文件长度、各对象的偏移都不变：流是压缩
 * 的就解开改完再压回去，压出来短了改小 /Length、在 endstream 后面补空格。返回改了几个内容组。
 */
function recolor(path) {
  const data = readFileSync(path);
  const text = data.toString('latin1');
  let count = 0;
  for (const match of text.matchAll(/\d+ \d+ obj\s*<<(?:(?!endobj)[\s\S])*?>>\s*stream\r?\n/g)) {
    const [head] = match;
    if (!/\/Subtype\s*\/Form\b/.test(head)) continue;
    const length = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(head);
    assert.ok(length, '内容组的 /Length 是直接写的数');
    const start = match.index + head.length;
    const size = Number(length[1]);
    const raw = data.subarray(start, start + size);
    const compressed = /\/FlateDecode\b/.test(head);
    const content = (compressed ? inflateSync(raw) : raw).toString('latin1');
    const color = /T[jJ]\b/.test(content) ? COLOR.exec(content) : null;
    if (!color) continue;
    const stream = compressed
      ? recompress(content, color, size)
      : Buffer.from(
          content.slice(0, color.index) +
            redder(color[1])[0] +
            content.slice(color.index + color[1].length),
          'latin1',
        );
    const end = text.indexOf('endstream', start + size) + 'endstream'.length;
    Buffer.concat([
      stream,
      data.subarray(start + size, end),
      Buffer.alloc(size - stream.length, ' '),
    ]).copy(data, start);
    const digits = match.index + length.index + length[0].length - length[1].length;
    data.write(String(stream.length).padEnd(length[1].length), digits, 'latin1');
    count += 1;
  }
  writeFileSync(path, data);
  return count;
}

/** 按文件名找打开的文档，问引擎它第 1 页上的对象。 */
async function engineObjectsOf(page, title) {
  const opened = await invokeTry(page, 'open_documents');
  const info = opened.ok?.find((doc) => doc.title === title);
  assert.ok(info, `打开着 ${title}`);
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
  return engineRequest(page, 'obj.list', {
    docId: info.docId,
    pageId: snapshot.pages[0].pageId,
  });
}

async function sessionC(untouched, edited) {
  const run = await start([untouched, edited]);
  const { page } = run;
  const component = await waitFor(
    '改过的那份列出了组件',
    async () => (await objects(page)).find((o) => o.values) ?? null,
    10_000,
  );
  assert.equal(component.modified, true, '改过的组件认得出来');
  const comps = (await engineObjectsOf(page, '原样.pdf')).filter((o) => o.comp);
  assert.equal(comps.length, 1);
  assert.equal(comps[0].comp.modified, undefined, '原样的文件不能算改过');
  const changedColors = await pageColors(page);
  assert.ok(changedColors.red > 0, `改过以后偏红：${JSON.stringify(changedColors)}`);

  // 图层面板的记号
  await fitPage(page);
  await showPanel(page, '图层');
  const mark = page.locator('.mg-layers .mg-layer-mark.mg-modified');
  await mark.waitFor({ timeout: 5_000 });
  assert.equal(await mark.count(), 1);
  assert.equal(await mark.locator('title').textContent(), MODIFIED);
  const row = page.locator('.mg-layers li', { has: page.locator('.mg-layer-mark.mg-modified') });
  await row.locator('.mg-layer-name').click();
  await showPanel(page, '属性');
  const note = page.locator('.mg-properties-panel .mg-comp-modified');
  await note.waitFor({ timeout: 5_000 });
  assert.match(await note.textContent(), /内容被别的软件改过。改参数会按参数重新生成/);
  await shot(page, 'modified');

  // 画布右键也有这一项
  const at = await pageToScreen(
    page,
    component.bbox.x + component.bbox.width / 2,
    component.bbox.y + component.bbox.height / 2,
  );
  await page.mouse.click(at.x, at.y, { button: 'right' });
  const menuItem = page.locator('.mg-canvas-menu [role="menuitem"]', {
    hasText: '按参数重新生成',
  });
  await menuItem.waitFor({ timeout: 5_000 });
  await page.keyboard.press('Escape');
  await menuItem.waitFor({ state: 'detached', timeout: 5_000 });

  // 图层右键重新生成
  await row.locator('.mg-layer-name').click({ button: 'right' });
  await changed(page, '按参数重新生成', () =>
    page.locator('.mg-layer-context-menu [role="menuitem"]', { hasText: '按参数重新生成' }).click(),
  );
  await mark.waitFor({ state: 'detached', timeout: 5_000 });
  await note.waitFor({ state: 'detached', timeout: 5_000 });
  assert.equal((await objectOf(page, component.id)).modified, false);
  const { docId } = await engineDoc(page);
  const history = await engineRequest(page, 'history.list', { docId });
  // 前 current 步现在生效，最后一步就是重新生成
  const { label } = history.entries[history.current - 1];
  assert.match(label, /^重新生成/);
  const regenerated = await pageColors(page);
  assert.ok(
    regenerated.red === 0 && regenerated.blue > 0,
    `回到参数里的蓝色：${JSON.stringify(regenerated)}`,
  );
  await shot(page, 'regenerated');
  result.modified = { history: label, changedColors, regenerated };
  await quit(run);
}

try {
  await sessionA();
  const edited = join(work, '改过.pdf');
  const untouched = join(work, '原样.pdf');
  await sessionB(edited);
  copyFileSync(edited, untouched);
  result.recolored = recolor(edited);
  assert.ok(result.recolored >= 1, '文件里找到了组件的内容组');
  await sessionC(untouched, edited);
  console.log(JSON.stringify(result));
  console.log('零碎几项（界面）：通过');
} finally {
  for (const run of launched) {
    if (isRunning(run.app.pid)) run.app.kill();
    await cleanUp(run.scratch);
  }
  await cleanUp(work);
}
