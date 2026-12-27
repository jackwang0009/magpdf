/**
 * 端到端：《交互设计》里原来写着“没有做”的七项，对着真引擎走一遍。版本太新的组件、图层面板拖进拖出编组、单行编辑框
 * 旁的“字体已替换”提示、在名称上拖动改值、进到组里时别的对象变淡、选框角上的记号、画布右键缺的几项。
 *
 *   A 一页 A4（一个内容组、一行 Helvetica 文字、五个色块、一个白块）
 *     → 双击文字行打“柒”：框下面提示换了哪个字、这个字画点状下划线，和提交以后状态栏那句一样；打希伯来文时提示说
 *       改不了
 *     → 起名、编成两组：图层面板里把红块拖进乙组、再拖出来，撤销；组拖到自己成员上没有落点
 *     → 双击进组：别的对象变淡，拖成员时挖空跟着走；出组恢复
 *     → 选项栏、属性面板旋转、组件参数、自由变换栏、参考线对话框：在名称上拖动改值，Esc 放弃
 *     → 放一个被白块盖住一半的条码和一个放不下的文本框：选框角上红点、黄三角，停在上面有说明
 *     → 画布右键：旋转、复制以后原位粘贴、拆开内容组、编辑参数…；窗口矮时菜单能滚
 *   B 一页建文本、二维码两个组件，存盘；脚本用增量更新给文本组件的标记加上 `ver`（像更新版本的软件做的）
 *   C 打开 B：图层面板的小锁、属性面板只读、角上的锁、双击不开编辑框、右键“编辑参数…”灰着、引擎拒绝改参数、能移动
 *   D 一页五千个方块、组里五百个：进组以后每帧画叠加层的时间比不进组时多不到 2 ms
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/left-items.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/left-*.png。测试窗口不抢焦点；系统剪贴板换成假的，选文件这类对话框
 * 一律当作取消，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  canvasIdle,
  cleanUp,
  connect,
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
  engineTry,
  fakeClipboard,
  interceptCommands,
  isRunning,
  launchApp,
  menuItem,
  OUTSIDE_COMMANDS,
  pageToScreen,
  parkMouse,
  repo,
  requestWindowClose,
  sleep,
  subMenuItem,
  tilesSettled,
  vectorPdf,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const shot = (page, name) => page.screenshot({ path: join(shots, `left-${name}.png`) });

const work = mkdtempSync(join(tmpdir(), 'magpdf-e2e-left-'));
/** A4 的宽、高（pt） */
const WIDTH = 595.28;
const HEIGHT = 841.89;
const TOO_NEW = '这个组件是用更新版本的 MagPDF 做的，更新软件以后才能修改参数。';
const NEEDS_UPDATE = '需要更新软件才能修改';
const SUBSTITUTED = /^字体已替换：原字体缺少“柒”字，这个字用了\S+/;
/** 毫米换 pt */
const mm = (value) => (value * 72) / 25.4;

const result = {};
/** 这个脚本自己开的程序：最后还在的结束掉。 */
const launched = [];

/** 页面上的一点（左上角为原点，pt）换成 PDF 用户空间。 */
const pdfPoint = (x, y) => [x, HEIGHT - y];

const exact = (label) => new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

async function start(file) {
  const running = await launchApp(appBin, [file]);
  launched.push(running);
  const { browser, page } = await connect(running.port);
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await tilesSettled(page, 1);
  // 选文件这类对话框一律当作取消；关窗口时要用的 confirm_exit 照发
  await interceptCommands(
    page,
    OUTSIDE_COMMANDS.filter((name) => name !== 'confirm_exit'),
  );
  await fakeClipboard(page);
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
      // 不用 getByRole：大页面的图层面板有一万多个按钮，逐个算名字要几十秒
      const discard = run.page.locator('[role="alertdialog"] button', {
        hasText: exact('不保存'),
      });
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

/** 第 1 页上的对象：编号、种类、名字、外框（左上角为原点，pt）、所在编组、组件信息。 */
const objects = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[0].objects.map((o) => ({
      id: o.id,
      type: o.type,
      name: o.customName ?? o.name,
      bbox: o.bbox,
      groups: (o.groups ?? []).map((group) => group.id),
      component: o.component ?? null,
    }));
  });

async function objectOf(page, id) {
  const found = (await objects(page)).find((o) => o.id === id);
  assert.ok(found, `没有对象 ${id}`);
  return found;
}

async function objectNamed(page, name) {
  const found = (await objects(page)).find((o) => o.name === name);
  assert.ok(found, `没有叫“${name}”的对象`);
  return found;
}

/** 界面的对象编号（`p0-3`）换成引擎的。 */
const engineId = (id) => Number(id.split('-')[1]);

const center = ({ bbox }) => ({ x: bbox.x + bbox.width / 2, y: bbox.y + bbox.height / 2 });

const select = (page, ids) =>
  page.evaluate((ids) => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, ids);
  }, ids);

const selection = async (page) => (await documentState(page)).selection;

const scope = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].groupScope?.ids ?? null;
  });

/** 做一件改文档的事，等改完、画好。 */
async function changed(page, what, action) {
  const { version } = await documentState(page);
  await action();
  await editSettled(page, version + 1, what);
}

/** 直接给引擎发一条修改，等画好。 */
async function edit(page, method, params, what) {
  const doc = await engineDoc(page);
  const done = await engineRequest(page, method, {
    docId: doc.docId,
    baseVersion: doc.version,
    ...params,
  });
  await editSettled(page, done.version, what);
  return done;
}

const undo = (page, what) => changed(page, what, () => page.keyboard.press('Control+z'));

/** 现在生效的最后一步历史记录和步数。 */
async function lastStep(page) {
  const { docId } = await engineDoc(page);
  const history = await engineRequest(page, 'history.list', { docId });
  return { count: history.current, label: history.entries[history.current - 1]?.label };
}

async function fitPage(page) {
  await page.evaluate(() => window.__magpdf.controller().fitPage());
  await canvasIdle(page);
}

const tab = (page, name) => page.locator('.dv-tab', { hasText: name }).first().click();

const at = (page, point) => pageToScreen(page, point.x, point.y);

async function click(page, point, options) {
  const screen = await at(page, point);
  await page.mouse.click(screen.x, screen.y, options);
}

async function doubleClick(page, point) {
  const screen = await at(page, point);
  await page.mouse.dblclick(screen.x, screen.y);
}

const statusMessage = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage ?? null);

// ---------- 画布右键 ----------

const canvasMenu = (page) => page.locator('.mg-canvas-menu');
const item = (page, label) => menuItem(canvasMenu(page), label);

async function openMenu(page, point) {
  await click(page, point, { button: 'right' });
  await canvasMenu(page).waitFor({ timeout: 5_000 });
}

async function pick(page, label) {
  await item(page, label).click();
  await canvasMenu(page).waitFor({ state: 'detached', timeout: 5_000 });
}

async function closeMenu(page) {
  await page.keyboard.press('Escape');
  await canvasMenu(page).waitFor({ state: 'detached', timeout: 5_000 });
}

// ---------- 名称上拖动 ----------

/** 在名称上按住横着拖 `dx` 个像素；`during` 在松手之前做，`escape` 时拖着按 Esc。 */
async function scrub(page, caption, dx, { escape = false, during } = {}) {
  await caption.scrollIntoViewIfNeeded();
  const box = await caption.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  assert.equal(await caption.evaluate((element) => getComputedStyle(element).cursor), 'ew-resize');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 6 });
  if (during) await during();
  if (escape) await page.keyboard.press('Escape');
  await page.mouse.up();
}

// ---------- 画面上的颜色 ----------

/** 页面上一块（`[左, 上, 右, 下]`，pt）在画面上的平均颜色。`still` 时不挪鼠标（正拖着）。 */
async function average(page, [left, top, right, bottom], { still = false } = {}) {
  if (!still) await parkMouse(page);
  await canvasIdle(page);
  const from = await pageToScreen(page, left, top);
  const to = await pageToScreen(page, right, bottom);
  const png = await page.screenshot({
    clip: { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y },
  });
  return page.evaluate(async (text) => {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const sum = [0, 0, 0];
    for (let i = 0; i < data.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += data[i + k];
    return sum.map((value) => Math.round(value / (data.length / 4)));
  }, png.toString('base64'));
}

/** 色块里面往里收 5 pt 的那一块。 */
const inner = ({ bbox }) => [
  bbox.x + 5,
  bbox.y + 5,
  bbox.x + bbox.width - 5,
  bbox.y + bbox.height - 5,
];

/** 对象选框右上角外侧记号的中心（窗口坐标）：离角 12 px。 */
async function markAt(page, object) {
  const corner = await pageToScreen(page, object.bbox.x + object.bbox.width, object.bbox.y);
  return { x: corner.x + 12, y: corner.y - 12 };
}

/** 叠加层在记号那一块里红、黄、深灰像素各有多少。 */
const markPixels = (page, center) =>
  page.evaluate(({ x, y }) => {
    const canvas = window.__magpdf.controller().container.querySelector('.mg-canvas-overlay');
    const rect = canvas.getBoundingClientRect();
    const ratio = canvas.width / rect.width;
    const size = Math.round(14 * ratio);
    const { data } = canvas
      .getContext('2d')
      .getImageData(
        Math.round((x - rect.left - 7) * ratio),
        Math.round((y - rect.top - 7) * ratio),
        size,
        size,
      );
    const found = { red: 0, yellow: 0, dark: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b, a] = data.subarray(i, i + 4);
      if (a < 200) continue;
      if (r > 190 && g < 130 && b < 130) found.red += 1;
      else if (r > 200 && g > 165 && b < 130) found.yellow += 1;
      else if (Math.max(r, g, b) < 80 && Math.min(r, g, b) > 40) found.dark += 1;
    }
    return found;
  }, center);

/** 停在记号上，叠加层的说明。 */
async function hint(page, center) {
  await page.mouse.move(center.x, center.y);
  return waitFor(
    '记号上有说明',
    () =>
      page.evaluate(
        () => window.__magpdf.controller().container.querySelector('.mg-canvas-overlay').title,
      ),
    5_000,
  );
}

// ---------- 图层面板 ----------

const layerRow = (page, name) =>
  page
    .locator('.mg-layers li.mg-layer-row')
    .filter({ has: page.locator('.mg-layer-name', { hasText: exact(name) }) })
    .first();

async function expand(page, name) {
  const row = layerRow(page, name);
  if ((await row.getAttribute('aria-expanded')) !== 'true')
    await row.locator('.mg-layer-fold').click();
  await waitFor(
    `${name}展开了`,
    async () => (await row.getAttribute('aria-expanded')) === 'true',
    3_000,
  );
}

/** 按住 `source` 行拖到 `target` 行高度的 `ratio` 处（0 是上边）；松手前做 `during`，它拿到目标行的类名。 */
async function dragRow(page, source, target, ratio, during) {
  await source.scrollIntoViewIfNeeded();
  const from = await source.locator('button.mg-layer').boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  const to = await target.boundingBox();
  await page.mouse.move(to.x + 40, to.y + to.height * ratio, { steps: 8 });
  // 再挪一下：刚进到新的一行时 dragover 可能还没到
  await page.mouse.move(to.x + 41, to.y + to.height * ratio);
  await sleep(100);
  if (during) await during((await target.getAttribute('class')) ?? '');
  await page.mouse.up();
}

/** 引擎里这几个对象各自所在的编组（从外到里的组编号）。 */
async function groupsOf(page, ids) {
  const doc = await engineDoc(page);
  const list = await engineRequest(page, 'obj.list', {
    docId: doc.docId,
    pageId: doc.pageIds[0],
    offset: 0,
  });
  return ids.map((id) => {
    const found = (list.objects ?? list).find((o) => o.id === engineId(id));
    assert.ok(found, `引擎里没有对象 ${id}`);
    return (found.groups ?? []).map((group) => group.id);
  });
}

// ---------- A：一页上走前六项和画布右键 ----------

const RECTS = [
  ['红块', '0.9 0.1 0.1 rg', 60],
  ['绿块', '0 0.7 0 rg', 160],
  ['蓝块', '0.1 0.2 0.9 rg', 260],
  ['黄块', '0.95 0.8 0 rg', 360],
  ['紫块', '0.5 0 0.8 rg', 460],
];

/** 内容组、一行文字、五个色块（左上角 y≈282，高 60）、一个白块（y≈742）。从下到上就是写的先后。 */
function samplePdf() {
  const content = [
    'q 1 0 0 1 40 760 cm /Fm1 Do Q',
    'BT /F1 24 Tf 1 0 0 1 60 700 Tm (Total paid: 1300) Tj ET',
    ...RECTS.map(([, color, x]) => `${color} ${x} 500 70 60 re f`),
    '1 1 1 rg 60 60 70 40 re f',
  ].join('\n');
  const form = '0.3 0.5 0.6 rg 0 0 100 40 re f BT /F1 12 Tf 1 g 8 14 Td (INSIDE FORM) Tj ET';
  const font = '<< /Font << /F1 5 0 R >> >>';
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${WIDTH} ${HEIGHT}] /Contents 4 0 R ` +
      '/Resources << /Font << /F1 5 0 R >> /XObject << /Fm1 6 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Type /XObject /Subtype /Form /BBox [0 0 100 40] /Resources ${font} ` +
      `/Length ${form.length} >>\nstream\n${form}\nendstream`,
  ];
  let out = '%PDF-1.7\n';
  const offsets = bodies.map((body, index) => {
    const offset = out.length;
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** 给五个色块和白块起名（按从下到上的先后认），编成甲组（红、绿）、乙组（蓝、黄）。 */
async function prepareGroups(page) {
  const paths = (await objects(page)).filter((o) => o.type === 'path');
  assert.equal(paths.length, 6, `六个色块：${JSON.stringify(paths)}`);
  const names = [...RECTS.map(([name]) => name), '白块'];
  for (const [i, path] of paths.entries()) {
    await edit(page, 'edit.setMeta', { ids: [engineId(path.id)], name: names[i] }, '起名');
  }
  const groups = {};
  const { pageIds } = await engineDoc(page);
  for (const [group, members] of [
    ['甲组', ['红块', '绿块']],
    ['乙组', ['蓝块', '黄块']],
  ]) {
    const ids = [];
    for (const name of members) ids.push(engineId((await objectNamed(page, name)).id));
    const done = await edit(page, 'edit.group', { ids }, `编${group}`);
    const ref = { pageId: pageIds[0], id: done.group };
    await edit(page, 'edit.setMeta', { group: ref, name: group }, `${group}起名`);
    groups[group] = done.group;
  }
  return groups;
}

/** 3：单行编辑框旁的“字体已替换”提示。 */
async function textCheck(page) {
  const text = (await objects(page)).find((o) => o.type === 'text');
  assert.ok(text, '有文字对象');
  const editor = page.locator('input.mg-canvas-text-edit');
  const note = page.locator('.mg-canvas-text-hint');
  const { version } = await documentState(page);

  await doubleClick(page, center(text));
  await editor.waitFor({ timeout: 5_000 });
  await editor.fill('Total paid: 1300 柒');
  const said = await waitFor(
    '提示换了字体',
    async () => {
      const now = (await note.textContent()) ?? '';
      return SUBSTITUTED.test(now) ? now : null;
    },
    10_000,
  );
  assert.equal(await note.getAttribute('role'), 'status');
  assert.equal(await page.locator('.mg-canvas-text-missing').textContent(), '柒');
  await shot(page, 'text-hint');

  // 从右往左的字引擎不收：提示里写原因
  await editor.fill('Total paid: שלום');
  const blocked = page.locator('.mg-canvas-text-hint.is-blocked');
  await blocked.waitFor({ timeout: 10_000 });
  const reason = await blocked.textContent();
  assert.ok(reason, '写着原因');
  await shot(page, 'text-blocked');
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached', timeout: 5_000 });
  assert.equal(await note.count(), 0, '关框以后提示没了');
  assert.equal((await documentState(page)).version, version, '问过、放弃：文档没改');

  // 提交以后状态栏说的是同一句
  await doubleClick(page, center(text));
  await editor.waitFor({ timeout: 5_000 });
  await editor.fill('Total paid: 1300 柒');
  await waitFor('又提示了', async () => (await note.textContent()) === said, 10_000);
  await changed(page, '打“柒”', () => editor.press('Enter'));
  const status = await waitFor(
    '状态栏说换了字体',
    async () => {
      const now = (await statusMessage(page))?.text ?? '';
      return SUBSTITUTED.test(now) ? now : null;
    },
    10_000,
  );
  assert.equal(status, said, '提示和状态栏是同一句');
  await undo(page, '撤销打字');
  result.textCheck = { said, blocked: reason };
}

/** 2：图层面板里拖进、拖出编组。 */
async function regroup(page, groups) {
  await tab(page, '图层');
  await page.locator('.mg-layers').waitFor({ timeout: 5_000 });
  await expand(page, '甲组');
  const red = await objectNamed(page, '红块');
  const before = await groupsOf(page, [red.id]);

  // 组拖到自己的成员上：没有落点
  await dragRow(page, layerRow(page, '甲组'), layerRow(page, '红块'), 0.3, (classes) => {
    assert.ok(!/mg-drop-/.test(classes), `放进自己里面没有落点：${classes}`);
  });
  const { version } = await documentState(page);
  await sleep(300);
  assert.equal((await documentState(page)).version, version, '什么也没改');

  // 红块拖到乙组行中间：放进乙组
  await select(page, [red.id]);
  await changed(page, '拖进乙组', () =>
    dragRow(page, layerRow(page, '红块'), layerRow(page, '乙组'), 0.5, async (classes) => {
      assert.match(classes, /mg-drop-into/);
      await shot(page, 'layers-into');
    }),
  );
  assert.deepEqual(await groupsOf(page, [red.id]), [[groups['乙组']]]);
  assert.equal((await lastStep(page)).label, '移进编组');
  assert.equal(await layerRow(page, '乙组').getAttribute('aria-expanded'), 'false', '不自动展开');
  assert.deepEqual(await selection(page), [red.id], '选中的还是红块');

  // 从乙组拖到紫块那一行上面：移到最外层
  await expand(page, '乙组');
  await changed(page, '拖出乙组', () =>
    dragRow(page, layerRow(page, '红块'), layerRow(page, '紫块'), 0.25, (classes) => {
      assert.match(classes, /mg-drop-above/);
    }),
  );
  assert.deepEqual(await groupsOf(page, [red.id]), [[]]);
  assert.equal((await lastStep(page)).label, '移出编组');
  const order = (await objects(page)).map((o) => o.name);
  assert.ok(order.indexOf('红块') > order.indexOf('紫块'), `红块在紫块上面：${order}`);
  await shot(page, 'layers-out');

  await undo(page, '撤销移出');
  await undo(page, '撤销移进');
  assert.deepEqual(await groupsOf(page, [red.id]), before);
  result.regroup = true;
}

/** 5：进到组里时别的对象变淡。 */
async function dimming(page, groups) {
  await select(page, []);
  await fitPage(page);
  const green = await objectNamed(page, '绿块');
  const purple = await objectNamed(page, '紫块');
  const plain = await average(page, inner(purple));
  assert.ok(plain[1] < 40, `紫块本来的颜色：${plain}`);

  await doubleClick(page, center(green));
  await waitFor('进到了甲组', async () => (await scope(page))?.[0] === groups['甲组'], 5_000);
  const dimmed = await average(page, inner(purple));
  const member = await average(page, inner(green));
  assert.ok(dimmed[1] > plain[1] + 60, `组外的变淡了：${plain} → ${dimmed}`);
  assert.ok(member[0] < 40 && member[1] > 140, `组里的不淡：${member}`);
  await shot(page, 'dim');

  // 拖着成员：挖空跟着走
  const from = await at(page, center(green));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y + 90, { steps: 8 });
  const shift = 90 / from.scale;
  const [left, top, right, bottom] = inner(green);
  const moved = await waitFor(
    '拖到的地方不淡',
    async () => {
      const color = await average(page, [left, top + shift, right, bottom + shift], {
        still: true,
      });
      return color[0] < 60 && color[1] > 130 ? color : null;
    },
    5_000,
  );
  await shot(page, 'dim-drag');
  await changed(page, '组里拖动', () => page.mouse.up());
  await undo(page, '撤销组里拖动');

  for (let i = 0; i < 4 && (await scope(page)); i++) await page.keyboard.press('Escape');
  await waitFor('出了组', async () => (await scope(page)) === null, 3_000);
  await select(page, []);
  const back = await average(page, inner(purple));
  assert.ok(back[1] < 40, `出组以后颜色回来了：${back}`);
  result.dim = { plain, dimmed, member, moved };
}

/** 4：在名称上拖动改值。 */
async function scrubbing(page) {
  await fitPage(page);
  let purple = await objectNamed(page, '紫块');
  await click(page, center(purple));
  await waitFor('选中紫块', async () => (await selection(page)).join() === purple.id, 5_000);

  // 选项栏的 X：每像素 0.5 mm
  const caption = page.locator('.mg-options [data-scrub]', { hasText: exact('X') });
  const field = page.locator('.mg-options input[aria-label="选区 X"]');
  const x = Number(await field.inputValue());
  const steps = (await lastStep(page)).count;
  await changed(page, '拖 X', () =>
    scrub(page, caption, 40, {
      during: async () => {
        assert.ok(Math.abs(Number(await field.inputValue()) - (x + 20)) < 0.02, '框里跟着变');
        assert.equal((await lastStep(page)).count, steps, '松手才生效');
      },
    }),
  );
  const shifted = await objectNamed(page, '紫块');
  assert.ok(Math.abs(shifted.bbox.x - purple.bbox.x - mm(20)) < 0.1, `右移 20 mm`);
  assert.equal((await lastStep(page)).count, steps + 1, '一步');
  await undo(page, '撤销拖 X');

  // Esc 放弃，不往下传（选区还在）
  const { version } = await documentState(page);
  await scrub(page, caption, 30, { escape: true });
  await waitFor('框里回到原值', async () => Number(await field.inputValue()) === x, 3_000);
  await sleep(300);
  assert.equal((await documentState(page)).version, version, 'Esc 放弃不改文档');
  assert.deepEqual(await selection(page), [purple.id], 'Esc 没有取消选中');

  // 属性面板的旋转：每像素 1°
  await tab(page, '属性');
  const rotation = page.locator('.mg-properties-panel .mg-transform-angle [data-scrub]');
  await changed(page, '拖旋转', () => scrub(page, rotation, 45));
  const turned = await objectNamed(page, '紫块');
  const diagonal = (70 + 60) * Math.SQRT1_2;
  assert.ok(Math.abs(turned.bbox.width - diagonal) < 0.2, `转了 45°：${turned.bbox.width}`);
  await undo(page, '撤销旋转');

  // 自由变换栏：只改预览，跟着实时变
  purple = await objectNamed(page, '紫块');
  await openMenu(page, center(purple));
  await (await subMenuItem(canvasMenu(page), '变换', '自由变换')).click();
  await canvasMenu(page).waitFor({ state: 'detached', timeout: 5_000 });
  const bar = page.locator('.mg-transform-bar');
  await bar.waitFor({ timeout: 5_000 });
  const pivot = bar.locator('input').first();
  const pivotX = Number(await pivot.inputValue());
  await scrub(page, bar.locator('[data-scrub]', { hasText: exact('X') }), 20, {
    during: async () => {
      assert.ok(Math.abs(Number(await pivot.inputValue()) - (pivotX + 10)) < 0.02, '实时变');
      await shot(page, 'scrub-transform');
    },
  });
  await changed(page, '确定变换', () => bar.locator('.mg-primary').click());
  const transformed = await objectNamed(page, '紫块');
  assert.ok(Math.abs(transformed.bbox.x - purple.bbox.x - mm(10)) < 0.1, '变换右移 10 mm');
  await undo(page, '撤销变换');

  // 参考线对话框：Esc 只放弃拖动，不关对话框
  const rulerLeft = await page.evaluate(
    () => window.__magpdf.controller().container.getBoundingClientRect().left,
  );
  const spot = await at(page, { x: 560, y: 600 });
  await page.mouse.move(rulerLeft + 8, spot.y);
  await page.mouse.down();
  await page.mouse.move(spot.x, spot.y, { steps: 8 });
  await page.mouse.up();
  const guide = await waitFor(
    '拖出了参考线',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return [...(state.documents[state.activeDocumentId].guides?.values() ?? [])].flat()[0];
      }),
    3_000,
  );
  await doubleClick(page, { x: guide.position, y: 600 });
  const dialog = page.locator('.mg-guide-dialog');
  await dialog.waitFor({ timeout: 5_000 });
  const position = dialog.locator('input');
  const value = Number(await position.inputValue());
  const label = dialog.locator('[data-scrub]');
  await scrub(page, label, -20, { escape: true });
  assert.equal(await dialog.isVisible(), true, 'Esc 没有关对话框');
  assert.equal(Number(await position.inputValue()), value, '数回到原样');
  await scrub(page, label, -20);
  assert.ok(Math.abs(Number(await position.inputValue()) - (value - 10)) < 0.02, '左移 10 mm');
  await dialog.locator('button', { hasText: exact('取消') }).click();
  await dialog.waitFor({ state: 'detached', timeout: 5_000 });
  result.scrub = true;
}

/** 4 的组件参数、6 的记号、7 里和组件有关的部分。 */
async function marksAndParams(page) {
  await select(page, []);
  const { pageIds } = await engineDoc(page);
  const before = new Set((await objects(page)).map((o) => o.id));
  const place = async (type, params, point) => {
    const known = new Set((await objects(page)).map((o) => o.id));
    await edit(
      page,
      'comp.place',
      { pageId: pageIds[0], type, params, at: pdfPoint(...point) },
      type,
    );
    const added = (await objects(page)).filter((o) => !known.has(o.id));
    assert.equal(added.length, 1, `${type}：${JSON.stringify(added)}`);
    return added[0].id;
  };
  const code = await place('code128', { content: 'LEFT-0001' }, [80, 420]);
  const box = await place(
    'text',
    {
      content: 'OVERFLOW OVERFLOW OVERFLOW',
      size: 18,
      extra: { boxWidth: 80, boxHeight: 20, overflow: 'warn' },
    },
    [360, 420],
  );
  const qr = await place('qr', { content: 'LEFT-QR', size: mm(1) }, [360, 180]);
  assert.equal(before.has(code), false);
  assert.equal((await objectOf(page, box)).component.box.overflow, true, '框里放不下');

  // 白块挪到条码中间、置于顶层：回读读不出来
  const white = await objectNamed(page, '白块');
  const bars = await objectOf(page, code);
  const dx = center(bars).x - center(white).x;
  const dy = center(bars).y - center(white).y;
  const moved = { ids: [engineId(white.id)], matrix: [1, 0, 0, 1, dx, -dy], clipFollows: true };
  await edit(page, 'edit.transform', moved, '挪白块');
  await edit(page, 'edit.zOrder', { ids: [engineId(white.id)], op: 'front' }, '白块置顶');

  await fitPage(page);
  await select(page, [code]);
  const barMark = await markAt(page, await objectOf(page, code));
  await waitFor('条码角上红点', async () => (await markPixels(page, barMark)).red > 20, 15_000);
  const barHint = await hint(page, barMark);
  await shot(page, 'mark-error');
  await parkMouse(page);
  await tab(page, '图层');
  const bad = page.locator('.mg-layers .mg-layer-mark.mg-bad');
  await bad.first().waitFor({ timeout: 5_000 });
  assert.equal(await bad.first().getAttribute('aria-label'), barHint, '和图层面板说的一样');

  await select(page, [code, box]);
  const boxMark = await markAt(page, await objectOf(page, box));
  await waitFor(
    '文本框角上黄三角',
    async () => (await markPixels(page, boxMark)).yellow > 20,
    5_000,
  );
  assert.ok((await markPixels(page, barMark)).red > 20, '选两个各画各的');
  const boxHint = await hint(page, boxMark);
  await parkMouse(page);
  await shot(page, 'marks');
  result.marks = { barHint, boxHint };

  // 组件参数的长度项：模块尺寸每像素 0.05 mm
  await select(page, [qr]);
  await tab(page, '属性');
  const size = page.locator('.mg-params-form [data-scrub]', { hasText: '模块尺寸' });
  const steps = (await lastStep(page)).count;
  const was = (await objectOf(page, qr)).component.values.size;
  await changed(page, '拖模块尺寸', () => scrub(page, size, 10));
  const now = (await objectOf(page, qr)).component.values.size;
  assert.ok(Math.abs(now - was - mm(0.5)) < 0.02, `模块尺寸大了 0.5 mm：${was} → ${now}`);
  assert.equal((await lastStep(page)).count, steps + 1, '一步');
  await undo(page, '撤销模块尺寸');
  await fitPage(page);
  return { code, box, qr };
}

/** 7：画布右键缺的几项。 */
async function contextItems(run, { qr }) {
  const { page } = run;
  await select(page, []);
  const yellow = await objectNamed(page, '黄块');

  // 旋转收在“变换”里；原位粘贴紧跟在粘贴后面
  await openMenu(page, center(yellow));
  const labels = await canvasMenu(page).locator('.mg-menu-item .mg-menu-label').allTextContents();
  assert.equal(labels[labels.indexOf('粘贴') + 1], '原位粘贴', `${labels}`);
  assert.ok(!labels.includes('编辑参数…') && !labels.includes('拆开内容组'), `${labels}`);
  for (const label of ['顺时针旋转 90°', '逆时针旋转 90°', '旋转 180°']) {
    assert.equal(await (await subMenuItem(canvasMenu(page), '变换', label)).isDisabled(), false);
  }
  await shot(page, 'menu-object');
  await changed(page, '右键旋转', async () => {
    await (await subMenuItem(canvasMenu(page), '变换', '顺时针旋转 90°')).click();
    await canvasMenu(page).waitFor({ state: 'detached', timeout: 5_000 });
  });
  const turned = await objectNamed(page, '黄块');
  assert.ok(Math.abs(turned.bbox.width - yellow.bbox.height) < 0.1, '宽高换了');
  await undo(page, '撤销旋转');

  // 复制（假剪贴板）以后原位粘贴
  const blue = await objectNamed(page, '蓝块');
  await openMenu(page, center(blue));
  await pick(page, '复制');
  await waitFor(
    '复制到了（假）剪贴板',
    () => page.evaluate(async () => (await navigator.clipboard.read()).length > 0),
    10_000,
  );
  const known = new Set((await objects(page)).map((o) => o.id));
  await openMenu(page, { x: 540, y: 120 });
  await changed(page, '原位粘贴', () => pick(page, '原位粘贴'));
  const pasted = (await objects(page)).filter((o) => !known.has(o.id));
  assert.equal(pasted.length, 2, `整组复制，贴出两个：${JSON.stringify(pasted)}`);
  const same = pasted.find((o) => Math.abs(o.bbox.x - blue.bbox.x) < 0.1);
  assert.ok(same && Math.abs(same.bbox.y - blue.bbox.y) < 0.1, `原位：${JSON.stringify(pasted)}`);
  await undo(page, '撤销原位粘贴');

  // 拆开内容组
  await select(page, []);
  const form = (await objects(page)).find((o) => o.type === 'form');
  assert.ok(form, '有内容组');
  await openMenu(page, center(form));
  await changed(page, '拆开内容组', () => pick(page, '拆开内容组'));
  assert.ok(!(await objects(page)).some((o) => o.type === 'form'), '内容组拆开了');
  await undo(page, '撤销拆开');

  // 编辑参数…：打开属性面板、焦点进第一个参数
  await select(page, []);
  await tab(page, '图层');
  await openMenu(page, center(await objectOf(page, qr)));
  await pick(page, '编辑参数…');
  await waitFor(
    '焦点在内容框里',
    () => page.evaluate(() => document.activeElement?.id === 'mg-comp-content'),
    5_000,
  );
  await shot(page, 'menu-params');
  await page.evaluate(() => document.activeElement?.blur());

  // 窗口矮时菜单不伸出去、能滚。窗口本身最矮 600，菜单收成两级以后放得下了，这里让页面按更矮的高度排
  await page.setViewportSize({ width: 1280, height: 420 });
  // 等画布也收到了新的大小：早一步排页面，右键会点偏
  await waitFor(
    '页面变矮了，画布跟着变了',
    () =>
      page.evaluate(() => {
        const { container, containerSize } = window.__magpdf.controller();
        const rect = container.getBoundingClientRect();
        return (
          window.innerHeight <= 420 &&
          rect.bottom <= window.innerHeight &&
          Math.abs(rect.width - containerSize.width) < 1 &&
          Math.abs(rect.height - containerSize.height) < 1
        );
      }),
    5_000,
  );
  await fitPage(page);
  await openMenu(page, center(await objectOf(page, qr)));
  const menu = await canvasMenu(page).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      view: window.innerHeight,
      scroll: element.scrollHeight,
      client: element.clientHeight,
    };
  });
  assert.ok(menu.top >= 0 && menu.bottom <= menu.view, `菜单在窗口里：${JSON.stringify(menu)}`);
  assert.ok(menu.scroll > menu.client, `菜单比窗口高，能滚：${JSON.stringify(menu)}`);
  const last = canvasMenu(page).locator('.mg-menu-item').last();
  await last.scrollIntoViewIfNeeded();
  const spot = await last.boundingBox();
  assert.ok(spot.y >= menu.top - 1 && spot.y + spot.height <= menu.bottom + 1, '最后一项滚得到');
  await shot(page, 'menu-short');
  await closeMenu(page);
  result.menu = menu;
}

async function sessionA() {
  const file = join(work, '左一.pdf');
  writeFileSync(file, samplePdf());
  const run = await start(file);
  const { page } = run;
  await page.evaluate(() => window.__magpdf.store.getState().setViewAids({ snap: false }));
  await waitFor('列出了对象', async () => (await objects(page)).length === 8, 10_000);
  await fitPage(page);
  await textCheck(page);
  const groups = await prepareGroups(page);
  await regroup(page, groups);
  await dimming(page, groups);
  await scrubbing(page);
  const placed = await marksAndParams(page);
  await contextItems(run, placed);
  await quit(run);
}

// ---------- B、C：版本太新的组件 ----------

async function sessionB(path) {
  writeFileSync(path, vectorPdf({ width: 210, height: 297 }, ['0.8 0.8 0.8 rg 36 36 60 20 re f']));
  const run = await start(path);
  const { page } = run;
  const { pageIds } = await engineDoc(page);
  for (const [type, params, point] of [
    ['text', { content: 'TOO NEW', size: 24 }, [72, 150]],
    ['qr', { content: 'NEWER', size: mm(1) }, [320, 150]],
  ]) {
    await edit(
      page,
      'comp.place',
      { pageId: pageIds[0], type, params, at: pdfPoint(...point) },
      type,
    );
  }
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

/**
 * 像更新版本的软件那样给“文本”组件的标记加上 `ver`：用增量更新换一份含那个标记的内容流，原来的字节一个不动。
 */
function markTooNew(path) {
  const data = readFileSync(path);
  const text = data.toString('latin1');
  const last = (pattern) => [...text.matchAll(pattern)].at(-1)?.[1];
  const prev = last(/startxref\s+(\d+)/g);
  const root = last(/\/Root\s+(\d+\s+\d+\s+R)/g);
  assert.ok(prev && root, '找得到交叉引用表和根对象');
  const info = last(/\/Info\s+(\d+\s+\d+\s+R)/g);
  const id = last(/\/ID\s*(\[[^\]]*\])/g);
  /** 每个对象号最后一次写的内容流 */
  const streams = new Map();
  let size = 0;
  for (const match of text.matchAll(/(\d+)\s+\d+\s+obj\b/g))
    size = Math.max(size, Number(match[1]) + 1);
  for (const match of text.matchAll(/\/Size\s+(\d+)/g)) size = Math.max(size, Number(match[1]));
  for (const match of text.matchAll(
    /(\d+)\s+(\d+)\s+obj\s*<<((?:(?!endobj)[\s\S])*?)>>\s*stream\r?\n/g,
  )) {
    const [head, number, generation, dictionary] = match;
    const start = match.index + head.length;
    const length = /\/Length\s+(\d+)(?!\d|\s+\d+\s+R)/.exec(dictionary);
    const end = length ? start + Number(length[1]) : text.indexOf('endstream', start);
    const raw = data.subarray(start, end);
    let content;
    try {
      content = (/\/FlateDecode\b/.test(dictionary) ? inflateSync(raw) : raw).toString('latin1');
    } catch {
      continue;
    }
    streams.set(number, { generation, dictionary, content });
  }
  const mark = /\/MagComponent\s*<<(?=(?:(?!BDC)[\s\S])*?\/type\s*\(text\))/;
  const found = [...streams].filter(([, stream]) => mark.test(stream.content));
  assert.equal(found.length, 1, `含“文本”组件标记的内容流有一个：${found.length}`);
  const [[number, stream]] = found;
  const content = stream.content.replace(mark, (opening) => `${opening}/ver(2)`);
  const dictionary = stream.dictionary
    .replace(/\/Length\s+\d+(\s+\d+\s+R)?/, '')
    .replace(/\/DecodeParms\s*(<<[^>]*>>|\[[^\]]*\])/, '')
    .replace(/\/Filter\s*(\/\w+|\[[^\]]*\])/, '');
  let out = `${text}\n`;
  const offset = out.length;
  out +=
    `${number} ${stream.generation} obj\n<<${dictionary} /Length ${content.length} >>\n` +
    `stream\n${content}\nendstream\nendobj\n`;
  const xref = out.length;
  out +=
    `xref\n0 1\n0000000000 65535 f \n${number} 1\n` +
    `${String(offset).padStart(10, '0')} ${String(stream.generation).padStart(5, '0')} n \n` +
    `trailer\n<< /Size ${size} /Root ${root}${info ? ` /Info ${info}` : ''}` +
    `${id ? ` /ID ${id}` : ''} /Prev ${prev} >>\nstartxref\n${xref}\n%%EOF\n`;
  writeFileSync(path, Buffer.from(out, 'latin1'));
}

/** 1：版本太新的组件。 */
async function sessionC(path) {
  const run = await start(path);
  const { page } = run;
  const text = await waitFor(
    '认出了版本太新的组件',
    async () => (await objects(page)).find((o) => o.component?.tooNew) ?? null,
    10_000,
  );
  const qr = (await objects(page)).find((o) => o.component && !o.component.tooNew);
  assert.ok(qr, '二维码照常');
  const doc = await engineDoc(page);
  const listed = await engineRequest(page, 'obj.list', {
    docId: doc.docId,
    pageId: doc.pageIds[0],
    offset: 0,
  });
  const comp = (listed.objects ?? listed).find((o) => o.id === engineId(text.id)).comp;
  assert.equal(comp.tooNew, true);
  assert.equal(comp.modified, undefined, '太新的不查校验值');
  await fitPage(page);

  // 图层面板的小锁
  await tab(page, '图层');
  const lock = page.locator('.mg-layers .mg-layer-mark.mg-too-new');
  await lock.waitFor({ timeout: 5_000 });
  assert.equal(await lock.count(), 1);
  assert.equal(await lock.locator('title').textContent(), NEEDS_UPDATE);
  await page
    .locator('.mg-layers li', { has: page.locator('.mg-layer-mark.mg-too-new') })
    .locator('.mg-layer-name')
    .click();
  await waitFor('选中了它', async () => (await selection(page)).join() === text.id, 5_000);

  // 属性面板：说明、参数只读
  await tab(page, '属性');
  const note = page.locator('.mg-properties-panel .mg-comp-outdated');
  await note.waitFor({ timeout: 5_000 });
  assert.ok((await note.textContent()).includes(TOO_NEW));
  assert.equal(await page.locator('#mg-comp-content').isDisabled(), true);

  // 角上的锁
  const badge = await markAt(page, text);
  await waitFor(
    '角上画着锁',
    async () => {
      const found = await markPixels(page, badge);
      return found.dark > 40 && found.yellow > 5;
    },
    5_000,
  );
  assert.equal(await hint(page, badge), NEEDS_UPDATE);
  await parkMouse(page);
  await shot(page, 'too-new');

  // 双击不开编辑框，状态栏黄字说原因
  await doubleClick(page, center(text));
  await waitFor(
    '状态栏说原因',
    async () => {
      const said = await statusMessage(page);
      return said?.text === TOO_NEW && said.tone === 'warning';
    },
    5_000,
  );
  assert.equal(
    await page.locator('input.mg-canvas-text-edit, textarea.mg-canvas-text-box').count(),
    0,
  );

  // 右键“编辑参数…”灰着、写原因
  await openMenu(page, center(text));
  assert.equal(await item(page, '编辑参数…').isDisabled(), true);
  assert.equal(await item(page, '编辑参数…').getAttribute('title'), TOO_NEW);
  await closeMenu(page);

  // 引擎拒绝改参数
  const current = await engineDoc(page);
  const refused = await engineTry(page, 'comp.update', {
    docId: current.docId,
    baseVersion: current.version,
    compId: engineId(text.id),
    params: { content: 'CHANGED' },
  });
  assert.equal(refused.err?.code, 5002, JSON.stringify(refused));
  assert.equal((await engineDoc(page)).version, current.version);

  // 能整体移动，移了还是太新
  await select(page, [text.id]);
  // 焦点在面板里时方向键是在树里走
  await page.evaluate(() => document.activeElement?.blur());
  await changed(page, '方向键移动', () => page.keyboard.press('ArrowRight'));
  const moved = await objectOf(page, text.id);
  assert.ok(moved.bbox.x > text.bbox.x, '移动了');
  assert.equal(moved.component.tooNew, true, '版本跟着走');
  await undo(page, '撤销移动');
  result.tooNew = true;
  await quit(run);
}

// ---------- D：大页面上进组以后画叠加层的时间 ----------

async function sessionD() {
  const file = join(work, '五千.pdf');
  const rects = ['0.2 0.4 0.9 rg'];
  for (let row = 0; row < 50; row++) {
    for (let col = 0; col < 100; col++) {
      rects.push(`${(20 + col * 5.5).toFixed(1)} ${800 - row * 15} 4 8 re f`);
    }
  }
  writeFileSync(file, vectorPdf({ width: 210, height: 297 }, [rects.join('\n')]));
  const run = await start(file);
  const { page } = run;
  await page.evaluate(() => window.__magpdf.store.getState().setViewAids({ snap: false }));
  await fitPage(page);
  const doc = await engineDoc(page);
  const listed = await waitFor(
    '列出了对象',
    async () => {
      const all = await objects(page);
      return all.length === 5000 ? all : null;
    },
    30_000,
  );
  const members = listed.slice(0, 500);
  // 大页面上编组要核对整页，比别的修改慢，单独多等一会儿
  const current = await engineDoc(page);
  await engineRequest(page, 'edit.group', {
    docId: current.docId,
    baseVersion: current.version,
    ids: members.map((o) => engineId(o.id)),
  });
  await waitFor(
    '界面列出了编组',
    async () => (await objects(page)).filter((o) => o.groups.length > 0).length === 500,
    30_000,
  );
  await doubleClick(page, center(members[0]));
  await waitFor('进到了组里', async () => (await scope(page)) !== null, 10_000);
  await select(page, []);
  await canvasIdle(page);
  assert.ok(await scope(page), '取消选中以后还在组里');
  await shot(page, 'dim-many');

  const timeOverlay = () =>
    page.evaluate(async () => {
      const controller = window.__magpdf.controller();
      const draw = controller.drawOverlayLayer;
      const times = [];
      controller.drawOverlayLayer = function (...args) {
        const started = performance.now();
        draw.apply(this, args);
        times.push(performance.now() - started);
      };
      for (let i = 0; i < 60; i++) {
        controller.invalidate();
        await new Promise((done) => requestAnimationFrame(() => done()));
      }
      delete controller.drawOverlayLayer;
      times.sort((a, b) => a - b);
      return { frames: times.length, median: times[Math.floor(times.length / 2)] };
    });
  const inside = await timeOverlay();
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.setGroupScope(state.activeDocumentId, null);
  });
  await canvasIdle(page);
  const outside = await timeOverlay();
  result.overlayFrame = { page: doc.title, inside, outside };
  assert.ok(inside.frames >= 30 && outside.frames >= 30, JSON.stringify(result.overlayFrame));
  assert.ok(
    inside.median - outside.median < 2,
    `变淡这一步：${JSON.stringify(result.overlayFrame)}`,
  );
  await quit(run);
}

try {
  await sessionA();
  const newer = join(work, '新版.pdf');
  await sessionB(newer);
  markTooNew(newer);
  await sessionC(newer);
  await sessionD();
  console.log(JSON.stringify(result));
  console.log('界面缺的七项：通过');
} finally {
  for (const run of launched) {
    if (isRunning(run.app.pid)) run.app.kill();
    await cleanUp(run.scratch);
  }
  await cleanUp(work);
}
