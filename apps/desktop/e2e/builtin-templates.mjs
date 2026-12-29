/**
 * 内置标签模板（方案 11.7，《货代业务规则》第 2 节）：Ctrl+N 打开新建对话框，左边选“内置模板”，右边是四张卡片
 * （箱唛、进仓标签、空运货物标签、分拣标签），新建时由引擎现做成文档。不带文档启动程序，走一遍：
 *   Ctrl+N → 内置模板：四张卡片，名字、尺寸页数、缩略图都对，上面有一行说明，第一张默认选中
 *   → 直接按 Enter：新建“箱唛（主唛、侧唛）”，2 页 100×100 mm，状态栏说接下来怎么做，没有可以撤销的步骤，
 *     第 1 页有序号组件 C/NO. {n}/{N}
 *   → 再 Ctrl+N，双击“进仓标签”：1 页 100×100 mm，Code 128 的内容是 202608150001；点选“进仓编号”那个文本组件，
 *     内容改成 WH2612140088，条码的内容也改成一样的
 *   → 文件 > 批量生成…：总数 25，新文档 25 页，状态栏“批量生成完成，共 25 页”，第 1、13、25 页的序号是 1/25、13/25、25/25
 *   → 对这 25 页开打印对话框（Microsoft Print to PDF）：条码检查通过，共 25 个条码，取消，不打印
 *   → 再 Ctrl+N，选“空运货物标签”点“新建”，再选“分拣标签”点“新建”：各 1 页 100×150 mm，空运标签上有空运单号
 *     999-1234 5675，分拣标签上有 Code 128 NB2608150001
 *   → 四份新建的文档各直接问一次主进程的 print_check（第 1 页，还没选打印机）：箱唛没有条码，其余各 1 个，没有问题。
 * 状态栏那句提示过几秒自己消失（长的按字数多留一会儿）：测它有没有挤成两行、被截断、压到旁边的东西，以及留了多久。
 *
 * 机器上没有 Microsoft Print to PDF 时，打印前条码检查那一步说明原因后跳过，别的照常。
 * 文案以 packages/editor/src/i18n/zh-CN.ts 的 templates、batch、barcodeCheck 三节为准；模板的定义在
 * assets/templates/labels/*.json。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/builtin-templates.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON（各步实际看到的文字、数值、用时），截图存到 tests/out/e2e/builtin-templates-*.png：
 * dialog（新建对话框）、carton、carton-side（箱唛的主唛、侧唛）、warehouse（进仓标签，改过内容）、batch（批量生成对话框）、
 * print（打印对话框）、air、sorting、status（状态栏上那句提示）。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  isRunning,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  waitFor,
  watchStatus,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const PRINTER = 'Microsoft Print to PDF';
const MM = 72 / 25.4;
/** 页面尺寸（pt）的容差：引擎里是 f32 */
const TOLERANCE = 0.01;
/** 一次条码检查最多等多久（ms）：25 页实测约 9 秒（每页 0.35 秒） */
const CHECK_MS = 120_000;

/** 界面上的文字，以 zh-CN.ts 为准 */
const TEXT = {
  note: '模板里的字段都是组件，新建后在属性面板里改内容；要出一批，用 文件 > 批量生成…。',
  created: (name) => `已从模板“${name}”新建。改好内容后，用 文件 > 批量生成… 按件数生成。`,
  batchDone: '批量生成完成，共 25 页',
  passed: '条码检查通过，共 25 个条码。',
};

/** 四个内置模板：名字、卡片上写的尺寸和页数、页数、页面尺寸 [宽, 高]（mm）。`order` 是它们在卡片上从前到后的先后。 */
const TEMPLATES = {
  carton: {
    name: '箱唛（主唛、侧唛）',
    details: '100 × 100 mm · 2 页',
    pages: 2,
    size: [100, 100],
  },
  receipt: { name: '进仓标签', details: '100 × 100 mm · 1 页', pages: 1, size: [100, 100] },
  air: { name: '空运货物标签', details: '100 × 150 mm · 1 页', pages: 1, size: [100, 150] },
  sorting: { name: '分拣标签', details: '100 × 150 mm · 1 页', pages: 1, size: [100, 150] },
};
const order = ['carton', 'receipt', 'air', 'sorting'];

const call = (page, command, args) =>
  page.evaluate(
    async ([command, args]) => {
      try {
        return { ok: await window.__TAURI_INTERNALS__.invoke(command, args) };
      } catch (err) {
        return { err: typeof err === 'object' ? err : { message: String(err) } };
      }
    },
    [command, args],
  );

/** 问主进程一个命令，出错就报错。 */
async function asked(page, command, args) {
  const result = await call(page, command, args);
  assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
  return result.ok;
}

/** 问引擎一个方法（经 `engine_request`，和界面发的是同一条路）。 */
const engine = (page, method, params) => asked(page, 'engine_request', { method, params });

/** 打开的文档：编号、标题、各页尺寸（pt），按打开的先后。 */
function documents(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documentOrder.map((id) => ({
      id,
      name: state.documents[id].snapshot.name,
      pages: state.documents[id].snapshot.pages.map((p) => [p.width, p.height]),
    }));
  });
}

/** 一批页面（[宽, 高]，pt）都是 `size`（mm）这么大。 */
function assertSize(pages, size, what) {
  for (const [width, height] of pages) {
    assert.ok(
      Math.abs(width - size[0] * MM) < TOLERANCE && Math.abs(height - size[1] * MM) < TOLERANCE,
      `${what}的页面 ${width}×${height} pt，应当是 ${size[0]}×${size[1]} mm`,
    );
  }
}

/** 引擎那边这份文档（按标题找）：编号、是不是草稿、各页的编号和尺寸。 */
async function engineDoc(page, title) {
  const doc = (await asked(page, 'open_documents')).find((info) => info.title === title);
  assert.ok(doc, `引擎里有 ${title}`);
  const snapshot = await engine(page, 'doc.snapshot', { docId: doc.docId });
  return { docId: doc.docId, draft: doc.draft === true, pages: snapshot.pages };
}

/**
 * 等新文档（编号不在 `known` 里的）打开，核对它：标题是“未命名-n.pdf”，是还没保存过的草稿，页数、每页尺寸对（界面里的
 * 和引擎里的都看），是活动文档。返回编号、标题、引擎里的编号和页编号，以及它出现的时刻（`Date.now()`）。
 */
async function newDocument(page, known, { pages, size }) {
  const doc = await waitFor(
    '新文档打开了',
    async () => (await documents(page)).find((candidate) => !known.has(candidate.id)),
    15_000,
  );
  const openedAt = Date.now();
  known.add(doc.id);
  assert.match(doc.name, /^未命名-\d+\.pdf$/, `标题 ${doc.name}`);
  assert.equal(doc.pages.length, pages, `界面里 ${doc.name} 的页数`);
  assertSize(doc.pages, size, '界面里');
  const inEngine = await engineDoc(page, doc.name);
  assert.equal(inEngine.draft, true, '新建的是草稿');
  assert.equal(inEngine.pages.length, pages, `引擎里 ${doc.name} 的页数`);
  assertSize(
    inEngine.pages.map((p) => [p.width, p.height]),
    size,
    '引擎里',
  );
  const active = await page.evaluate(() => window.__magpdf.store.getState().activeDocumentId);
  assert.equal(active, doc.id, '新建的文档是活动文档');
  return {
    id: doc.id,
    name: doc.name,
    docId: inEngine.docId,
    pageIds: inEngine.pages.map((p) => p.pageId),
    openedAt,
  };
}

/** 引擎里这份文档第 `index` 页（从 0 数）上的组件：每个是 `{ kind, content, size, extra… }`。 */
async function engineComponents(page, doc, index) {
  const objects = await engine(page, 'obj.list', {
    docId: doc.docId,
    pageId: doc.pageIds[index],
  });
  assert.ok(Array.isArray(objects), 'obj.list 返回一列对象');
  return objects.filter((o) => o.comp).map((o) => ({ kind: o.comp.type, ...o.comp.params }));
}

/** 序号组件现在显示的字：内容里的 {n} 换成预览的序号、{N} 换成总数。 */
function serialText(params) {
  assert.equal(params.extra.pad, 0, '序号没有补零');
  return params.content
    .replace('{n}', String(params.extra.preview))
    .replace('{N}', String(params.extra.total));
}

/** 界面里（`snapshot`）第 1 页上的组件：编号、种类、参数、包围盒（页面坐标，pt，左上角为原点）。 */
function storeComponents(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[0].objects
      .filter((o) => o.component)
      .map((o) => ({
        id: o.id,
        name: o.name,
        kind: o.component.kind,
        values: o.component.values,
        bbox: o.bbox,
      }));
  });
}

/** 第 1 页上一点（页面坐标，pt）在窗口里的位置。 */
function onPage(page, x, y) {
  return page.evaluate(
    ([x, y]) => {
      const controller = window.__magpdf.controller();
      const view = controller.view;
      const rect = controller.pageLayout.pageRect(0);
      const scale = (view.zoom * 96) / 72;
      const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
      return {
        x: canvas.left + (rect.x + x - view.x) * scale,
        y: canvas.top + (rect.y + y - view.y) * scale,
      };
    },
    [x, y],
  );
}

/** 点一下第 1 页上这个组件的中心，等它成了唯一选中的。 */
async function selectComponent(page, component) {
  const at = await onPage(
    page,
    component.bbox.x + component.bbox.width / 2,
    component.bbox.y + component.bbox.height / 2,
  );
  await page.mouse.click(at.x, at.y);
  await waitFor(
    `选中了“${component.name}”`,
    async () => {
      const { selection } = await documentState(page);
      return selection.length === 1 && selection[0] === component.id;
    },
    5_000,
  );
}

/** 点选这个组件，在属性面板里把内容改成 `content`，等引擎生成完。文本是多行输入框（Ctrl+Enter 生效），别的 Enter。 */
async function setContent(page, component, content) {
  await selectComponent(page, component);
  const { version } = await documentState(page);
  const field = page.locator('#mg-comp-content');
  await field.fill(content);
  await field.press(component.kind === 'text' ? 'Control+Enter' : 'Enter');
  await editSettled(page, version + 1, `把“${component.name}”的内容改成 ${content}`);
}

/** 打印预览里的预览行：每行的单元格用 | 隔开。 */
function previewRows(dialog) {
  return dialog
    .locator('tbody tr')
    .evaluateAll((rows) =>
      rows.map((row) => [...row.children].map((cell) => cell.textContent).join(' | ')),
    );
}

/** 缩略图（data URL 里的 PNG）上深色像素占的比例。PNG 交给页面自己解码，不另装依赖。 */
function darkShare(page, src) {
  return page.evaluate(async (src) => {
    const bytes = Uint8Array.from(atob(src.slice('data:image/png;base64,'.length)), (c) =>
      c.charCodeAt(0),
    );
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] + data[i + 1] + data[i + 2] < 3 * 128) dark++;
    }
    return dark / (data.length / 4);
  }, src);
}

/**
 * 状态栏上那句提示现在的样子：有几行，有没有被截断、挤出状态栏，或者压到右边的东西。
 * 没有提示时是 null。
 */
function statusMessageLayout(page) {
  return page.evaluate(() => {
    const bar = document.querySelector('.mg-status');
    const message = bar?.querySelector('.mg-status-message');
    if (!bar || !message) return null;
    const range = document.createRange();
    range.selectNodeContents(message);
    const box = message.getBoundingClientRect();
    const barBox = bar.getBoundingClientRect();
    // 右边第一个占地方的：只给读屏念的那一个（没选中东西时空着）不占地方，不算
    let sibling = message.nextElementSibling;
    while (sibling?.classList.contains('mg-visually-hidden')) sibling = sibling.nextElementSibling;
    const next = sibling?.getBoundingClientRect() ?? null;
    return {
      text: message.textContent,
      chars: [...(message.textContent ?? '')].length,
      lines: new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size,
      textClipped: message.scrollWidth > message.clientWidth,
      box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
      bar: { left: barBox.left, right: barBox.right, top: barBox.top, bottom: barBox.bottom },
      barOverflows: bar.scrollWidth > bar.clientWidth,
      nextLeft: next ? next.left : null,
      windowWidth: window.innerWidth,
    };
  });
}

/**
 * 在页面里记下状态栏的提示每一次自己消失（从有变成没有）的时刻（页面的 `performance.now()`）。
 * 返回读记录的函数。
 */
async function watchStatusCleared(page) {
  await page.evaluate(() => {
    const log = (window.__statusCleared = []);
    let last = null;
    window.__magpdf.store.subscribe((state) => {
      const message = state.statusMessage;
      if (!message && last) log.push(performance.now());
      last = message;
    });
  });
  return () => page.evaluate(() => window.__statusCleared.slice());
}

/** Ctrl+N，点左边的“内置模板”，等四张卡片出来（模板列表是引擎现做的，第一次要等一会儿）。 */
async function openBuiltin(page) {
  const started = Date.now();
  await page.keyboard.press('Control+n');
  const dialog = page.locator('dialog.mg-new-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  await dialog.locator('label.mg-new-group', { hasText: '内置模板' }).click();
  const cards = dialog.locator('.mg-template-card');
  await waitFor('四张内置模板卡片', async () => (await cards.count()) === 4, 30_000);
  return { dialog, cards, listMs: Date.now() - started };
}

/** 文件菜单里点这一项。 */
async function fileMenu(page, label) {
  await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: label }),
    })
    .click();
}

/** 直接问主进程 `print_check`（和界面发的是同一个命令）：这份文档第 `index + 1` 页上的条码，还没选打印机。 */
function checkPage(page, doc, index) {
  return asked(page, 'print_check', {
    params: { docId: doc.docId, pageId: doc.pageIds[index], settings: null },
  });
}

const summary = { seconds: {} };
const skipped = [];
let lap = Date.now();
/** 记下从上一次到现在用了多少秒。 */
function took(what) {
  const now = Date.now();
  summary.seconds[what] = Number(((now - lap) / 1000).toFixed(1));
  lap = now;
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const out = join(scratch, 'out');
mkdirSync(out);
// 这个脚本不真的打印；万一打印对话框里真点了“打印”，用这个文件名就不会弹“另存为”，也看得出来
const printed = join(out, 'printed.pdf');
const { app, port } = await launchApp(appBin, [], {
  scratch,
  env: { MAGPDF_PRINT_OUTPUT: printed },
});
let browser;
let page;
try {
  ({ browser, page } = await connect(port));
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  assert.deepEqual(await documents(page), [], '不带文档启动');
  const statuses = await watchStatus(page);
  const cleared = await watchStatusCleared(page);
  const known = new Set();
  /** 四份新建的文档（步骤 2、3、6 里记下来，步骤 7 回头查条码） */
  const made = {};
  lap = Date.now();

  // 1. Ctrl+N → 内置模板：四张卡片
  const { dialog, cards, listMs } = await openBuiltin(page);
  assert.equal(
    await dialog.getByRole('radio', { name: '内置模板', exact: true }).isChecked(),
    true,
    '选中了“内置模板”',
  );
  assert.deepEqual(
    await cards.locator('.mg-template-card-name').allTextContents(),
    order.map((key) => TEMPLATES[key].name),
    '四张卡片的名字和先后',
  );
  assert.deepEqual(
    await cards.locator('.mg-template-card-details').allTextContents(),
    order.map((key) => TEMPLATES[key].details),
    '每张卡片上的尺寸和页数（内置模板的卡片上不再写分类）',
  );
  // 每张卡片都有缩略图：img 加载成功、有宽高，是 PNG，不是白纸，宽高比和页面一样，四张各不相同
  const images = await waitFor(
    '四张缩略图都加载好了',
    async () => {
      const found = await cards.locator('img').evaluateAll((list) =>
        list.map((img) => ({
          complete: img.complete,
          width: img.naturalWidth,
          height: img.naturalHeight,
          src: img.getAttribute('src'),
        })),
      );
      return found.length === 4 &&
        found.every((img) => img.complete && img.width > 0 && img.height > 0)
        ? found
        : null;
    },
    10_000,
  );
  const thumbnails = [];
  for (const [index, key] of order.entries()) {
    const image = images[index];
    const [width, height] = TEMPLATES[key].size;
    assert.ok(
      image.src.startsWith('data:image/png;base64,'),
      `${TEMPLATES[key].name}的缩略图是 PNG`,
    );
    assert.ok(
      Math.abs(image.width / image.height - width / height) < 0.02,
      `${TEMPLATES[key].name}的缩略图 ${image.width}×${image.height}，宽高比应当和 ${width}×${height} mm 一样`,
    );
    const dark = await darkShare(page, image.src);
    assert.ok(dark > 0.05, `${TEMPLATES[key].name}的缩略图上画着内容：深色像素 ${dark}`);
    thumbnails.push({ width: image.width, height: image.height, darkShare: +dark.toFixed(3) });
  }
  assert.equal(new Set(images.map((img) => img.src)).size, 4, '四张缩略图各不相同');
  // 上面有一行说明，没有搜索框（一共四个，不用搜），也没有“正在读取”“读不到”那样的别的说明
  assert.deepEqual(await dialog.locator('.mg-new-pane > .mg-dialog-meta').allTextContents(), [
    TEXT.note,
  ]);
  assert.equal(await dialog.locator('input[type="search"]').count(), 0, '内置模板里没有搜索框');
  // 第一张默认选中，直接就能“新建”
  assert.deepEqual(
    await cards.evaluateAll((list) => list.map((card) => card.getAttribute('aria-pressed'))),
    ['true', 'false', 'false', 'false'],
    '第一张默认选中',
  );
  assert.equal(
    await dialog.getByRole('button', { name: '新建', exact: true }).isDisabled(),
    false,
    '默认选着第一张，“新建”能点',
  );
  // 排版：卡片都在对话框里，不用滚动，说明在卡片上面
  const layout = await dialog.evaluate((node) => {
    const rectOf = (el) => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      return { left, top, right, bottom };
    };
    const note = node.querySelector('.mg-new-pane > .mg-dialog-meta');
    const range = document.createRange();
    range.selectNodeContents(note);
    const pane = node.querySelector('.mg-new-pane');
    return {
      dialog: rectOf(node),
      pane: rectOf(pane),
      paneScrolls: pane.scrollHeight > pane.clientHeight,
      note: rectOf(note),
      noteLines: new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size,
      cards: [...node.querySelectorAll('.mg-template-card')].map(rectOf),
    };
  });
  assert.equal(layout.paneScrolls, false, `四张卡片不用滚动就能看全：${JSON.stringify(layout)}`);
  assert.ok(layout.note.bottom <= layout.cards[0].top, `说明在卡片上面：${JSON.stringify(layout)}`);
  for (const card of layout.cards) {
    assert.ok(
      card.left >= layout.pane.left &&
        card.right <= layout.pane.right &&
        card.top >= layout.pane.top &&
        card.bottom <= layout.pane.bottom,
      `卡片在对话框右边的范围里：${JSON.stringify({ card, pane: layout.pane })}`,
    );
  }
  await page.mouse.move(5, 5);
  await page.screenshot({ path: join(shots, 'builtin-templates-dialog.png') });
  summary.dialog = {
    listMs,
    names: await cards.locator('.mg-template-card-name').allTextContents(),
    details: await cards.locator('.mg-template-card-details').allTextContents(),
    note: TEXT.note,
    noteLines: layout.noteLines,
    thumbnails,
    cardSizes: layout.cards.map((card) => [
      Math.round(card.right - card.left),
      Math.round(card.bottom - card.top),
    ]),
  };
  took('1 打开对话框，看四张卡片');

  // 2. 直接按 Enter：新建第一张“箱唛（主唛、侧唛）”
  const submitted = Date.now();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  made.carton = await newDocument(page, known, TEMPLATES.carton);
  const cartonOpenedMs = made.carton.openedAt - submitted;
  // 状态栏的提示过几秒自己消失，趁它还在先量它
  const shown = await waitFor('状态栏上出现提示', () => statusMessageLayout(page), 5_000, 20);
  assert.equal(shown.text, TEXT.created(TEMPLATES.carton.name));
  assert.equal(shown.lines, 1, `状态栏上那句提示排成一行：${JSON.stringify(shown)}`);
  assert.equal(shown.textClipped, false, `那句提示没有被截断：${JSON.stringify(shown)}`);
  assert.equal(shown.barOverflows, false, `状态栏没有被撑出去：${JSON.stringify(shown)}`);
  assert.ok(
    shown.box.top >= shown.bar.top && shown.box.bottom <= shown.bar.bottom,
    `那句提示在状态栏的高度之内：${JSON.stringify(shown)}`,
  );
  assert.ok(
    shown.box.right <= (shown.nextLeft ?? shown.bar.right),
    `那句提示没有压到右边的东西：${JSON.stringify(shown)}`,
  );
  await page.screenshot({
    path: join(shots, 'builtin-templates-status.png'),
    clip: {
      x: 0,
      y: shown.bar.top - 2,
      width: shown.windowWidth,
      height: shown.bar.bottom - shown.bar.top + 2,
    },
  });
  const shownAt = (await statuses()).find(({ text }) => text === shown.text).at;

  await tilesSettled(page, 1);
  // 新建出来的文档没有撤销记录：引擎的历史是空的，“编辑 > 撤销”“重做”都灰着
  assert.deepEqual(await engine(page, 'history.list', { docId: made.carton.docId }), {
    entries: [],
    current: 0,
  });
  await page.locator('.mg-menubar .mg-menu', { hasText: '编辑' }).click();
  const editItem = (label) =>
    page.locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: label }),
    });
  assert.equal(await editItem('撤销').isDisabled(), true, '没有可以撤销的步骤');
  assert.equal(await editItem('重做').isDisabled(), true, '也没有可以重做的步骤');
  await page.keyboard.press('Escape');
  await page.locator('.mg-menu-popup').waitFor({ state: 'detached', timeout: 3_000 });
  // 第 1 页（主唛）上有序号组件，内容是 C/NO. {n}/{N}，总数预设 10；第 2 页（侧唛）上没有
  const cartonSerials = (await engineComponents(page, made.carton, 0)).filter(
    (c) => c.kind === 'serial',
  );
  assert.equal(cartonSerials.length, 1, '第 1 页上有一个序号组件');
  assert.equal(cartonSerials[0].content, 'C/NO. {n}/{N}');
  assert.equal(cartonSerials[0].extra.total, 10);
  const cartonSerial = (await storeComponents(page)).find((c) => c.kind === 'serial');
  assert.ok(cartonSerial, '界面里第 1 页上也有序号组件');
  assert.equal(cartonSerial.values.content, 'C/NO. {n}/{N}');
  assert.equal(cartonSerial.name, '序号 · C/NO. 1/10');
  assert.equal(
    (await engineComponents(page, made.carton, 1)).filter((c) => c.kind === 'serial').length,
    0,
    '侧唛上没有序号',
  );
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'builtin-templates-carton.png') });
  // 翻到第 2 页（侧唛）再截一张
  await page.evaluate(() => window.__magpdf.controller().scrollToPage(1));
  await waitFor(
    '翻到第 2 页',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return state.documents[state.activeDocumentId].currentPage === 1;
      }),
    5_000,
    50,
  );
  await tilesSettled(page, 1);
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'builtin-templates-carton-side.png') });
  summary.carton = {
    name: made.carton.name,
    openedMs: cartonOpenedMs,
    status: {
      text: shown.text,
      chars: shown.chars,
      lines: shown.lines,
      windowWidth: shown.windowWidth,
      messageWidth: Math.round(shown.box.right - shown.box.left),
    },
    serial: cartonSerial.name,
  };
  took('2 按 Enter 新建箱唛');
  // 提示留了多久：从出现到消失（等它消失了再往下走，不然下一条提示把它顶掉就量不到了）
  await waitFor(
    '状态栏的提示自己消失了',
    async () => (await cleared()).some((at) => at > shownAt),
    15_000,
    50,
  );
  summary.carton.status.visibleMs = Math.round(
    (await cleared()).find((at) => at > shownAt) - shownAt,
  );
  lap = Date.now();

  // 3. 再 Ctrl+N，双击“进仓标签”
  {
    const { dialog: second, cards: secondCards } = await openBuiltin(page);
    const before = Date.now();
    await secondCards.filter({ hasText: TEMPLATES.receipt.name }).dblclick();
    await second.waitFor({ state: 'detached', timeout: 15_000 });
    made.receipt = await newDocument(page, known, TEMPLATES.receipt);
    summary.receipt = { name: made.receipt.name, openedMs: made.receipt.openedAt - before };
  }
  await tilesSettled(page, 1);
  await parkMouse(page);
  const receiptBefore = await storeComponents(page);
  const receiptCode = receiptBefore.find((c) => c.kind === 'code128');
  const receiptNumber = receiptBefore.find(
    (c) => c.kind === 'text' && c.values.content === '202608150001',
  );
  assert.ok(receiptCode, '页面上有 Code 128 组件');
  assert.equal(receiptCode.values.content, '202608150001');
  assert.ok(receiptNumber, '页面上有写着进仓编号的文本组件');
  assert.equal(receiptNumber.name, '文本 · 202608150001');
  // 进仓编号的栏目名在它的上面
  assert.ok(
    receiptBefore.some((c) => c.kind === 'text' && c.values.content === '进仓编号'),
    '有“进仓编号”这个栏目名',
  );
  // 改内容：先文本，再条码，都改成 WH2612140088
  await setContent(page, receiptNumber, 'WH2612140088');
  await setContent(page, receiptCode, 'WH2612140088');
  const receiptAfter = await storeComponents(page);
  const editedNumber = receiptAfter.find((c) => c.id === receiptNumber.id);
  const editedCode = receiptAfter.find((c) => c.id === receiptCode.id);
  assert.equal(editedNumber.values.content, 'WH2612140088');
  assert.equal(editedCode.values.content, 'WH2612140088');
  assert.equal(
    receiptAfter.filter((c) => c.values.content === '202608150001').length,
    0,
    '页面上不再有旧的进仓编号',
  );
  // 引擎里也是新的：写着新编号的恰好是一个文本、一个 Code 128，旧编号一个也不剩
  const receiptEngine = await engineComponents(page, made.receipt, 0);
  assert.deepEqual(
    receiptEngine
      .filter((c) => c.content === 'WH2612140088')
      .map((c) => c.kind)
      .sort(),
    ['code128', 'text'],
    '引擎里写着新编号的组件',
  );
  assert.equal(
    receiptEngine.filter((c) => c.content === '202608150001').length,
    0,
    '引擎里不再有旧的进仓编号',
  );
  // 12 位字母数字比示例长一点，文字和条码也都还在外框里面（右边的竖线是页面上最高的、最靠右的那条路径）
  const frameRight = await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const snapshot = state.documents[state.activeDocumentId].snapshot.pages[0];
    return Math.max(
      ...snapshot.objects
        .filter((o) => o.type === 'path' && o.bbox.height > 0.8 * snapshot.height)
        .map((o) => o.bbox.x),
    );
  });
  for (const edited of [editedNumber, editedCode]) {
    assert.ok(
      edited.bbox.x + edited.bbox.width <= frameRight,
      `改成 12 位字母数字之后“${edited.name}”没有伸出外框：右边缘 ${edited.bbox.x + edited.bbox.width} pt，框 ${frameRight} pt`,
    );
  }
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'builtin-templates-warehouse.png') });
  summary.receipt = {
    ...summary.receipt,
    before: ['202608150001', '202608150001'],
    after: [editedNumber.values.content, editedCode.values.content],
    textRightEdgePt: +(editedNumber.bbox.x + editedNumber.bbox.width).toFixed(1),
    frameRightPt: +frameRight.toFixed(1),
  };
  took('3 进仓标签：新建、改内容');

  // 4. 文件 > 批量生成…：总数 25
  await fileMenu(page, '批量生成…');
  const batch = page.locator('.mg-batch-dialog');
  await batch.locator('tbody tr').first().waitFor({ timeout: 10_000 });
  assert.deepEqual(
    await batch.locator('input').evaluateAll((inputs) => inputs.map((input) => input.value)),
    ['10', '1', '1'],
    '默认值取序号组件的参数：总数 10，起始 1，步长 1',
  );
  await batch.locator('input').nth(0).fill('25');
  await waitFor(
    '预览按 25 张查完',
    async () => (await previewRows(batch)).at(-1)?.startsWith('25 |'),
    10_000,
  );
  const rows = await previewRows(batch);
  assert.deepEqual(rows, ['1 | 1/25', '2 | 2/25', '3 | 3/25', '…', '25 | 25/25']);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: join(shots, 'builtin-templates-batch.png') });
  const generate = batch.locator('button[type="submit"]');
  await waitFor('“生成”能点了', () => generate.isEnabled(), 10_000);
  const generating = Date.now();
  await generate.click();
  try {
    await batch.waitFor({ state: 'detached', timeout: 10_000 });
  } catch (error) {
    const text = await batch.locator('.mg-template-error').allTextContents();
    throw new Error(`点了“生成”对话框没关：${JSON.stringify(text)}`, { cause: error });
  }
  const generated = await newDocument(page, known, {
    pages: 25,
    size: TEMPLATES.receipt.size,
  });
  await waitFor(
    '状态栏说批量生成完成',
    async () => (await statuses()).some(({ text }) => text === TEXT.batchDone),
    30_000,
    100,
  );
  const batchMs = Date.now() - generating;
  await tilesSettled(page, 1);
  // 第 1、13、25 页的序号：序号组件的内容里的 {n} 是这一页的序号，{N} 是 25。生成出来的文档里只有序号（和写了 {n} 的
  // 组件）还是组件，别的固定内容每张共用一份，不再是组件；所以进仓编号改过的那个，靠条码检查读出来对
  const serials = {};
  for (const n of [1, 13, 25]) {
    const found = (await engineComponents(page, generated, n - 1)).filter(
      (c) => c.kind === 'serial',
    );
    assert.equal(found.length, 1, `第 ${n} 页上有一个序号组件`);
    serials[n] = serialText(found[0]);
    const { barcodes } = await checkPage(page, generated, n - 1);
    assert.deepEqual(
      barcodes.map((barcode) => barcode.text),
      ['WH2612140088'],
      `第 ${n} 页上的条码是改过的那个`,
    );
  }
  assert.deepEqual(serials, { 1: '1/25', 13: '13/25', 25: '25/25' });
  summary.batch = { previewRows: rows, generated: generated.name, serials, ms: batchMs };
  took('4 批量生成 25 张');

  // 5. 打印前条码检查：对这 25 页开打印对话框，选 Microsoft Print to PDF，等检查做完，取消
  await fileMenu(page, '打印…');
  const print = page.locator('.mg-print-dialog');
  await print.waitFor({ timeout: 10_000 });
  const printerSelect = print.locator('select').first();
  await waitFor(
    '打印机列表有了',
    async () => (await printerSelect.locator('option').count()) > 0,
    10_000,
  );
  const printers = await printerSelect.locator('option').allTextContents();
  if (printers.some((name) => name.includes(PRINTER))) {
    await printerSelect.selectOption(PRINTER);
    await waitFor(
      '打印机的设置读出来了',
      async () =>
        (await print.locator('.mg-print-note').allTextContents()).join('').includes('存成文件'),
      10_000,
    );
    const headline = print.locator('.mg-print-check-headline');
    const checkStarted = Date.now();
    await waitFor(
      '25 页条码检查通过',
      async () => (await headline.allTextContents()).join('') === TEXT.passed,
      CHECK_MS,
      100,
    );
    assert.equal(
      await print.locator('.mg-print-check').getAttribute('aria-busy'),
      'false',
      '检查做完了',
    );
    assert.equal(await print.locator('.mg-barcode-issues').count(), 0, '没有问题清单');
    summary.printCheck = {
      printer: PRINTER,
      headline: (await headline.allTextContents()).join(''),
      seconds: Number(((Date.now() - checkStarted) / 1000).toFixed(1)),
    };
    await page.screenshot({ path: join(shots, 'builtin-templates-print.png') });
  } else {
    skipped.push(`打印前条码检查：这台机器上没有 ${PRINTER}（有的是：${printers.join('、')}）`);
    console.log(`跳过：${skipped.at(-1)}`);
  }
  // 不真的打印：点“取消”，对话框关掉，没有打印任务，也没有输出文件
  await print.locator('button', { hasText: '取消' }).click();
  await print.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal(
    await page.evaluate(() => window.__magpdf.store.getState().runningJob),
    null,
    '没有打印任务',
  );
  assert.equal(existsSync(printed), false, '没有真的打印');
  took('5 打印前条码检查');

  // 6. 再 Ctrl+N，选“空运货物标签”点“新建”，再选“分拣标签”点“新建”
  for (const key of ['air', 'sorting']) {
    const template = TEMPLATES[key];
    const { dialog: next, cards: nextCards } = await openBuiltin(page);
    await nextCards.filter({ hasText: template.name }).click();
    assert.deepEqual(
      await nextCards.evaluateAll((list) => list.map((card) => card.getAttribute('aria-pressed'))),
      order.map((candidate) => String(candidate === key)),
      `点中了“${template.name}”`,
    );
    const before = Date.now();
    await next.getByRole('button', { name: '新建', exact: true }).click();
    await next.waitFor({ state: 'detached', timeout: 15_000 });
    made[key] = await newDocument(page, known, template);
    summary[key] = { name: made[key].name, openedMs: made[key].openedAt - before };
    await tilesSettled(page, 1);
    assert.equal(
      (await statuses()).filter(({ text }) => text === TEXT.created(template.name)).length,
      1,
      `新建“${template.name}”之后状态栏说了那句话`,
    );
    const components = await storeComponents(page);
    if (key === 'air') {
      // 主单号是空运单号组件（条码只编 11 位主单号数字）
      const awb = components.filter((c) => c.kind === 'awb');
      assert.equal(awb.length, 1, '页面上有一个空运单号组件');
      assert.equal(awb[0].values.content, '999-1234 5675');
      summary.air.awb = { name: awb[0].name, barcode: awb[0].values.extra.barcode };
    } else {
      const codes = components.filter((c) => c.kind === 'code128');
      assert.equal(codes.length, 1, '页面上有一个 Code 128');
      assert.equal(codes[0].values.content, 'NB2608150001');
      summary.sorting.code128 = codes[0].name;
    }
    await parkMouse(page);
    await page.screenshot({ path: join(shots, `builtin-templates-${key}.png`) });
  }
  took('6 新建空运货物标签和分拣标签');

  // 7. 四份新建的文档各对第 1 页做一次条码检查（直接问主进程，还没选打印机）
  const expected = {
    carton: [],
    receipt: [{ text: 'WH2612140088' }],
    air: [{ text: '99912345675' }],
    sorting: [{ text: 'NB2608150001' }],
  };
  summary.barcodes = {};
  for (const key of order) {
    const result = await checkPage(page, made[key], 0);
    assert.equal(
      result.barcodes.length,
      expected[key].length,
      `“${TEMPLATES[key].name}”第 1 页的条码个数：${JSON.stringify(result.barcodes)}`,
    );
    for (const [index, barcode] of result.barcodes.entries()) {
      assert.equal(barcode.symbology, 'code128');
      assert.equal(barcode.text, expected[key][index].text);
      assert.deepEqual(
        barcode.problems,
        [],
        `“${TEMPLATES[key].name}”的条码没有问题：${JSON.stringify(barcode)}`,
      );
    }
    summary.barcodes[key] = result.barcodes.map((barcode) => ({
      symbology: barcode.symbology,
      text: barcode.text,
      moduleMm: barcode.moduleMm,
      problems: barcode.problems,
    }));
  }
  took('7 四份文档各查第 1 页的条码');

  assert.deepEqual(problems, [], '页面里没有抛异常');
  if (skipped.length > 0) summary.skipped = skipped;
  console.log(JSON.stringify(summary));
  console.log('内置标签模板：通过');
} catch (error) {
  await page
    ?.screenshot({ path: join(shots, 'builtin-templates-failure.png') })
    .catch(() => undefined);
  throw error;
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await sleep(500);
  await cleanUp(scratch);
}
