/**
 * 端到端：批注和表单域的选中、移动、删除（《交互设计》2.8、《接口协议》annot.*）。
 *
 * 脚本自己拼一份两页 A4 的 PDF：第 1 页一个文字批注（带外观流）、一个只有 /QuadPoints（没有外观流）的高亮、一个图章、
 * 一个带弹出框和一条回复的便签、一个文本框域（域和控件一个字典）、一个带两个按钮的单选域；第 2 页转了 90°，上面一个
 * 方框批注。
 *   → 打开：图层面板的“批注和表单域”一组列得对
 *   → 点图章：画布上选中、图层面板里那一行亮着、状态栏说一句 → “对象”菜单里只对对象有意义的灰着、说原因
 *   → 拖动图章：原处空了、新处有（比画面里的颜色），引擎里的框对 → 撤销、重做，还选中着 → 方向键、Shift+方向键微移
 *   → 删掉带回复的便签：两个图标都没了 → 撤销回来、还选中着 → 重做
 *   → 删单选域的一个按钮，另一个还在
 *   → 第 2 页拖方框：转过的页方向对
 *   → 完整保存（引擎 doc.save，不弹对话框）→ 文件里没有 MagAnnot → 另开实例：挪过的在新位置、删掉的不在
 *
 * 不碰系统剪贴板，不弹系统对话框（会弹的命令在页面里截住）。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/annots.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  fakeClipboard,
  interceptCommands,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  viewPageAt,
  waitFor,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-annots-e2e-'));
const pdf = join(work, '批注.pdf');

/** 选中批注时只对对象有意义的命令灰着说的这一句（和界面的 `t.annots.objectsOnly` 一样）。 */
const OBJECTS_ONLY = '选中的是批注或表单域，只能移动、删除';
/** 微移一次是 0.1 mm（偏好设置默认值）。 */
const NUDGE = (0.1 * 72) / 25.4;

/** PDF 里的中文字符串：带 BOM 的 UTF-16BE，写成十六进制。 */
const hexText = (text) =>
  `<FEFF${[...text].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>`;

/** 一个表单 XObject 外观：`width`×`height`，内容是 `drawing`。 */
const form = (width, height, drawing) =>
  streamObject(`/Type /XObject /Subtype /Form /BBox [0 0 ${width} ${height}]`, drawing);

function annotsPdf() {
  const annot = (subtype, rect, more) =>
    `<< /Type /Annot /Subtype /${subtype} /Rect [${rect}] /F 4 /P 3 0 R ${more} >>`;
  const radio = (rect, on) =>
    annot('Widget', rect, `/Parent 14 0 R /AS /Off /AP << /N << /${on} 21 0 R /Off 22 0 R >> >>`);
  return buildPdf([
    // 1
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [13 0 R 14 0 R] ' +
      '/DR << /Font << /Helv 5 0 R >> >> /DA (/Helv 0 Tf 0 g) >> >>',
    // 2
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    // 3
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> ' +
      '/Contents 6 0 R /Annots [7 0 R 8 0 R 9 0 R 10 0 R 11 0 R 12 0 R 13 0 R 15 0 R 16 0 R] >>',
    // 4
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Rotate 90 /Annots [17 0 R] >>',
    // 5
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    // 6
    streamObject('', '0 0 0 rg BT /F1 18 Tf 60 800 Td (ANNOTS PAGE ONE) Tj ET'),
    // 7 文字批注
    annot(
      'FreeText',
      '60 720 220 750',
      '/Contents (FreeText note) /DA (/Helv 12 Tf 0 g) /AP << /N 18 0 R >>',
    ),
    // 8 高亮：只有 /QuadPoints
    annot('Highlight', '60 660 220 680', '/QuadPoints [60 680 220 680 60 660 220 660] /C [1 1 0]'),
    // 9 图章
    annot('Stamp', '300 720 420 760', '/AP << /N 19 0 R >>'),
    // 10 便签
    annot('Text', '60 600 80 620', `/Contents ${hexText('请核对数量')} /Popup 11 0 R`),
    // 11 弹出框
    '<< /Type /Annot /Subtype /Popup /Rect [120 560 260 640] /Parent 10 0 R /Open false >>',
    // 12 便签的回复
    annot('Text', '90 600 110 620', `/Contents ${hexText('好的')} /IRT 10 0 R`),
    // 13 文本框域
    annot(
      'Widget',
      '60 520 200 545',
      '/FT /Tx /T (PONumber) /V (PO-0042) /DA (/Helv 14 Tf 0 0.6 0 rg)',
    ),
    // 14 单选域
    '<< /FT /Btn /Ff 49152 /T (choice) /V /Off /Kids [15 0 R 16 0 R] >>',
    // 15、16 两个按钮
    radio('60 460 76 476', 'A'),
    radio('90 460 106 476', 'B'),
    // 17 第 2 页的方框
    `<< /Type /Annot /Subtype /Square /Rect [200 300 320 380] /F 4 /P 4 0 R /C [0 0.6 0] ` +
      '/AP << /N 20 0 R >> >>',
    // 18–22 外观：文字批注、图章、方框，单选按钮的选中和没选中
    form(160, 30, '0 0 1 rg 0 0 160 30 re f'),
    form(120, 40, '1 0 0 rg 0 0 120 40 re f'),
    form(120, 80, '0 0.6 0 rg 0 0 120 80 re f'),
    form(16, 16, '0 0 0 rg 0 0 16 16 re f'),
    form(16, 16, '0 0 0 RG 2 w 1 1 14 14 re S'),
  ]);
}

/** 流解开以后（解不开的原样）和流以外的字节连在一起，找字符串用。 */
function allText(bytes) {
  const text = bytes.toString('latin1');
  const parts = [text];
  const pattern = /stream\r?\n/g;
  let match;
  while ((match = pattern.exec(text))) {
    const start = match.index + match[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) break;
    try {
      parts.push(inflateSync(bytes.subarray(start, end)).toString('latin1'));
    } catch {
      // 没压缩的流已经在原文里了
    }
    pattern.lastIndex = end + 'endstream'.length;
  }
  return parts.join('\n');
}

const near = (actual, expected, tolerance) =>
  actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance);

/** 第 `index` 页（从 0 起）引擎里的批注和表单域。 */
async function engineAnnots(page, index) {
  const doc = await engineDoc(page);
  const list = await engineRequest(page, 'annot.list', {
    docId: doc.docId,
    pageId: doc.pageIds[index],
  });
  return list.annots;
}

/** 界面手里第 `index` 页的批注清单（框是页面坐标），还没取到是 null。 */
const uiAnnots = (page, index) =>
  page.evaluate((index) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    const key = doc.snapshot.pages[index].key;
    return doc.annotPages?.get(key) ?? null;
  }, index);

/** 界面上选中的批注编号。 */
const chosen = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const selection = state.documents[state.activeDocumentId].annotSelection;
    return selection ? [...selection.ids].sort((a, b) => a - b) : [];
  });

async function listed(page, index) {
  return waitFor(`第 ${index + 1} 页的批注清单`, () => uiAnnots(page, index), 10_000);
}

/** 等修改做完：文档到了第 `version` 版、画面画好、这一页的批注清单是这一版的。 */
async function settled(page, index, version, what) {
  await editSettled(page, version, what);
  await waitFor(
    `${what}之后批注清单是第 ${version} 版`,
    async () => (await uiAnnots(page, index))?.version === version,
    10_000,
  );
}

/** 界面手里编号是 `id` 的那一个。 */
async function uiAnnot(page, index, id) {
  const list = await listed(page, index);
  const found = list.annots.find((annot) => annot.id === id);
  assert.ok(found, `第 ${index + 1} 页的清单里没有 ${id}`);
  return found;
}

/** 在画布上点一下页面坐标里的框的中心。 */
async function clickBox(page, box, index = 0) {
  const at = await pageToScreen(page, box.x + box.width / 2, box.y + box.height / 2, index);
  await page.mouse.click(at.x, at.y);
}

/** 从框的中心拖 (dx, dy)（页面坐标，pt）。 */
async function dragBox(page, box, dx, dy, index = 0) {
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  const from = await pageToScreen(page, x, y, index);
  const to = await pageToScreen(page, x + dx, y + dy, index);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

/** 画布上页面坐标里的框（往里收 3 pt，不算选框）不是白色的像素占多少。 */
async function ink(page, box, index = 0) {
  await parkMouse(page);
  await canvasIdle(page);
  const from = await pageToScreen(page, box.x + 3, box.y + 3, index);
  const to = await pageToScreen(page, box.x + box.width - 3, box.y + box.height - 3, index);
  const clip = { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y };
  const png = (await page.screenshot({ clip })).toString('base64');
  return page.evaluate(async (png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let marked = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (Math.min(data[i], data[i + 1], data[i + 2]) < 235) marked += 1;
    }
    return marked / (data.length / 4);
  }, png);
}

const rowNames = (page) =>
  page.locator('.mg-layers li[data-row^="annot:"] .mg-layer-name').allTextContents();
const selectedRows = (page) =>
  page
    .locator('.mg-layers li[data-row^="annot:"][aria-selected="true"] .mg-layer-name')
    .allTextContents();
const statusSelection = (page) => page.locator('.mg-status span[aria-live="polite"]').textContent();

/** “对象”“编辑”菜单里的每一项：名字、灰没灰、悬停说什么。 */
async function menuItems(page, title) {
  await page.locator('.mg-menubar .mg-menu', { hasText: title }).first().click();
  await page.locator('.mg-menubar .mg-menu-popup').first().waitFor({ timeout: 2000 });
  const items = await page.evaluate(() =>
    [...document.querySelectorAll('.mg-menubar .mg-menu-popup .mg-menu-item')].map((button) => ({
      label: button.querySelector('.mg-menu-label')?.textContent ?? '',
      disabled: button.disabled,
      title: button.title,
    })),
  );
  await page.keyboard.press('Escape');
  await page.locator('.mg-menubar .mg-menu-popup').first().waitFor({ state: 'detached' });
  return items;
}

/** 起一个实例打开 `file`，做完关掉。 */
async function withApp(file, run) {
  const { app, port, scratch } = await launchApp(appBin, [file]);
  let browser;
  const errors = [];
  try {
    let page;
    ({ browser, page } = await connect(port));
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text().slice(0, 300));
    });
    await tilesSettled(page, 1);
    await interceptCommands(page);
    await fakeClipboard(page);
    await viewPageAt(page, 1, { x: 240, y: 260 }, 0);
    const result = await run(page);
    assert.deepEqual(errors, [], '界面没有报错');
    return result;
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(300);
    await cleanUp(scratch);
  }
}

/** 第一次打开：选中、拖动、微移、删除、撤销重做、保存。返回重开时要比的东西。 */
async function editAndSave(page) {
  // 0. 清单和图层面板
  const listedByEngine = await engineAnnots(page, 0);
  const one = (kind, text) => {
    const found = listedByEngine.filter(
      (annot) => annot.kind === kind && (text === undefined || annot.text === text),
    );
    assert.equal(
      found.length,
      1,
      `引擎里应该正好有一个 ${kind} ${text ?? ''}：${JSON.stringify(listedByEngine)}`,
    );
    return found[0];
  };
  const stamp = one('stamp');
  const note = one('text', '请核对数量');
  const reply = one('text', '好的');
  const highlight = one('highlight');
  const radios = listedByEngine.filter(
    (annot) => annot.kind === 'widget' && annot.text !== 'PONumber',
  );
  assert.equal(radios.length, 2, `两个单选按钮：${JSON.stringify(listedByEngine)}`);
  assert.ok(near(stamp.rect, [300, 720, 420, 760], 0.5), `图章的框 ${stamp.rect}`);
  assert.ok(near(highlight.rect, [60, 660, 220, 680], 2), `高亮的框 ${highlight.rect}`);

  await listed(page, 0);
  await page.locator('.dv-tab', { hasText: '图层' }).click();
  const names = await waitFor(
    '图层面板列出批注',
    async () => {
      const rows = await rowNames(page);
      return rows.length === listedByEngine.length ? rows : null;
    },
    10_000,
  );
  // 表单域在最上面，其余从后往前
  assert.deepEqual(names.slice(2), [
    '表单域（文本框）：PONumber',
    '便签：好的',
    '便签：请核对数量',
    '图章',
    '高亮',
    '文字批注：FreeText note',
  ]);

  // 1. 点图章
  const stampBox = (await uiAnnot(page, 0, stamp.id)).bbox;
  await clickBox(page, stampBox);
  await waitFor('点中图章', async () => (await chosen(page)).join() === `${stamp.id}`, 5_000);
  assert.deepEqual(await selectedRows(page), ['图章'], '图层面板里那一行亮着');
  assert.equal(await statusSelection(page), '已选 1 个图章');
  await page.screenshot({ path: join(shots, 'annots-selected.png') });

  const object = await menuItems(page, '对象');
  for (const label of ['创建副本', '编组', '置顶']) {
    const item = object.find((each) => each.label === label);
    assert.ok(item?.disabled, `选着批注时“${label}”应该灰着`);
    assert.ok(item.title.includes(OBJECTS_ONLY), `“${label}”灰着的原因：${item.title}`);
  }
  assert.ok(
    object.every((item) => !item.disabled || item.title !== ''),
    `灰着的都要说原因：${JSON.stringify(object.filter((item) => item.disabled && !item.title))}`,
  );
  const edit = await menuItems(page, '编辑');
  assert.equal(edit.find((item) => item.label === '删除')?.disabled, false, '删除能用');
  assert.deepEqual(await chosen(page), [stamp.id], '收菜单不取消选择');
  // 焦点还在菜单栏的按钮上，方向键要交给画布
  await page.evaluate(() => document.activeElement?.blur?.());

  // 2. 拖动图章往下 300 pt
  assert.ok((await ink(page, stampBox)) > 0.9, '图章画出来了');
  let version = (await documentState(page)).version;
  await dragBox(page, stampBox, 0, 300);
  await settled(page, 0, ++version, '拖动图章');
  const moved = (await uiAnnot(page, 0, stamp.id)).bbox;
  assert.ok((await ink(page, stampBox)) < 0.02, '原处空了');
  assert.ok((await ink(page, moved)) > 0.9, '新处有图章');
  const after = (await engineAnnots(page, 0)).find((annot) => annot.id === stamp.id);
  assert.ok(near(after.rect, [300, 420, 420, 460], 1.5), `拖过的图章 ${after.rect}`);

  // 撤销、重做：还选中着
  await page.keyboard.press('Control+z');
  await settled(page, 0, ++version, '撤销');
  const undone = (await engineAnnots(page, 0)).find((annot) => annot.id === stamp.id);
  assert.ok(near(undone.rect, stamp.rect, 0.01), `撤销以后 ${undone.rect}`);
  assert.deepEqual(await chosen(page), [stamp.id], '撤销以后还选中');
  assert.ok((await ink(page, stampBox)) > 0.9, '撤销以后画面回来');
  await page.keyboard.press('Control+Shift+z');
  await settled(page, 0, ++version, '重做');

  // 3. 微移
  const before = (await engineAnnots(page, 0)).find((annot) => annot.id === stamp.id).rect;
  await page.keyboard.press('ArrowRight');
  await settled(page, 0, ++version, '方向键微移');
  await page.keyboard.press('Shift+ArrowDown');
  await settled(page, 0, ++version, 'Shift+方向键微移');
  const nudged = (await engineAnnots(page, 0)).find((annot) => annot.id === stamp.id).rect;
  const expected = [
    before[0] + NUDGE,
    before[1] - NUDGE * 10,
    before[2] + NUDGE,
    before[3] - NUDGE * 10,
  ];
  assert.ok(near(nudged, expected, 0.02), `微移以后 ${nudged}，要 ${expected}`);

  // 4. 删掉带回复的便签
  const noteBox = (await uiAnnot(page, 0, note.id)).bbox;
  const replyBox = (await uiAnnot(page, 0, reply.id)).bbox;
  assert.ok((await ink(page, noteBox)) > 0.1, '便签画出来了');
  assert.ok((await ink(page, replyBox)) > 0.1, '回复画出来了');
  await clickBox(page, noteBox);
  await waitFor('点中便签', async () => (await chosen(page)).join() === `${note.id}`, 5_000);
  await page.keyboard.press('Delete');
  await settled(page, 0, ++version, '删便签');
  const left = await engineAnnots(page, 0);
  assert.ok(!left.some((annot) => annot.kind === 'text'), '便签和回复都删掉了');
  assert.ok((await ink(page, noteBox)) < 0.02, '便签图标没了');
  assert.ok((await ink(page, replyBox)) < 0.02, '回复图标没了');
  await page.keyboard.press('Control+z');
  await settled(page, 0, ++version, '撤销删除');
  assert.deepEqual(await chosen(page), [note.id], '撤销以后还选中着便签');
  assert.ok((await ink(page, noteBox)) > 0.1, '便签图标回来了');
  await page.keyboard.press('Control+Shift+z');
  await settled(page, 0, ++version, '重做删除');
  assert.ok((await ink(page, noteBox)) < 0.02, '重做以后又没了');

  // 5. 删单选域的一个按钮
  const [first, second] = radios;
  await clickBox(page, (await uiAnnot(page, 0, first.id)).bbox);
  await waitFor('点中单选按钮', async () => (await chosen(page)).join() === `${first.id}`, 5_000);
  await page.keyboard.press('Delete');
  await settled(page, 0, ++version, '删单选按钮');
  const remaining = (await engineAnnots(page, 0)).map((annot) => annot.id);
  assert.ok(!remaining.includes(first.id) && remaining.includes(second.id), '只删掉点的那一个');

  // 6. 第 2 页（转了 90°）拖方框往右 50、往下 30
  await viewPageAt(page, 1, { x: 340, y: 270 }, 1);
  await listed(page, 1);
  const [square] = await engineAnnots(page, 1);
  assert.equal(square.kind, 'square');
  const squareBox = (await uiAnnot(page, 1, square.id)).bbox;
  assert.ok(
    near([squareBox.x, squareBox.y], [300, 200], 0.5),
    `方框在页面上的位置 ${JSON.stringify(squareBox)}`,
  );
  await clickBox(page, squareBox, 1);
  await waitFor('点中方框', async () => (await chosen(page)).join() === `${square.id}`, 5_000);
  await dragBox(page, squareBox, 50, 30, 1);
  await settled(page, 1, version + 1, '拖第 2 页的方框');
  const turned = (await engineAnnots(page, 1))[0];
  assert.ok(near(turned.rect, [230, 350, 350, 430], 1.5), `转过的页上拖过的方框 ${turned.rect}`);
  const dragged = (await uiAnnot(page, 1, square.id)).bbox;
  assert.ok((await ink(page, dragged, 1)) > 0.9, '画面上方框跟过去了');
  await page.screenshot({ path: join(shots, 'annots-rotated.png') });

  // 7. 完整保存（不经对话框）
  const doc = await engineDoc(page);
  const saved = await engineRequest(page, 'doc.save', { docId: doc.docId, mode: 'full' });
  assert.equal(saved.mode, 'full');
  assert.ok(!allText(readFileSync(pdf)).includes('MagAnnot'), '写出去的文件里没有私有键');
  return { stamp: nudged, square: turned.rect, radio: second.rect, count: remaining.length };
}

/** 第二次打开：挪过的在新位置，删掉的不在。 */
async function reopen(page, first) {
  await listed(page, 0);
  const annots = await engineAnnots(page, 0);
  assert.equal(annots.length, first.count, `第 1 页的批注个数：${JSON.stringify(annots)}`);
  assert.ok(!annots.some((annot) => annot.kind === 'text'), '删掉的便签不在');
  const stamp = annots.find((annot) => annot.kind === 'stamp');
  assert.ok(near(stamp.rect, first.stamp, 0.02), `图章在新位置 ${stamp.rect}`);
  const widgets = annots.filter((annot) => annot.kind === 'widget' && annot.text !== 'PONumber');
  assert.equal(widgets.length, 1, '单选按钮剩一个');
  assert.ok(near(widgets[0].rect, first.radio, 0.02), '剩下的是没删的那个');
  const [square] = await engineAnnots(page, 1);
  assert.ok(near(square.rect, first.square, 0.02), `第 2 页的方框在新位置 ${square.rect}`);
  const box = (await uiAnnot(page, 0, stamp.id)).bbox;
  assert.ok((await ink(page, box)) > 0.9, '重开以后图章画在新位置');
  await page.screenshot({ path: join(shots, 'annots-reopened.png') });
}

writeFileSync(pdf, annotsPdf());
try {
  const first = await withApp(pdf, editAndSave);
  await withApp(pdf, (page) => reopen(page, first));
  console.log(JSON.stringify({ annots: 'ok', moved: 2, deleted: 3, reopened: true }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
