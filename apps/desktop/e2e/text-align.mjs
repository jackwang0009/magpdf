/**
 * 覆盖改了栏位里的数值以后照原来对齐（方案 5.2）：报关软件这类程序导出的单据，每个栏位一个矩形剪切，靠右的数值靠算
 * 起点对齐、前面带着补位的空格。
 *
 * 在 Node 里现拼一页（Helvetica）：金额一栏四行，各带几个补位空格，右端对齐；税率一栏靠右、不带空格；下方是合计块，
 * 一个 `BT` 里用 `Td` 挪位置的四个数右端对齐，没有栏位剪切（按同一栏别的行认）。走一遍：
 *   属性面板把 `419.42` 改成 `33419.42`（多两位）；切到字符面板（属性面板不在前面），在它最上面的「内容」里把
 *   `3264.20` 改成 `99.50`（少两位）
 *   → 画布上双击税率 `38.2%` 改成 `338.2%`
 *   → 三个对象的包围盒右端都没动，截图看一眼对得齐
 *   → 撤销回到原样
 *   → 合计块里把最后一个数、`0.00` 改长：右端没动，截图
 *   → 改一个金额、存盘、关掉程序重新打开（文件里没有栏位框了），再把同一栏另一个金额改长：右端没动，截图
 *   → 同一页加了密（打开密码是空的，打开时不问）的文件：改一个金额，右端一样没动。栏位框要重新打开原文件找，
 *     加了密的要带着密码
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/text-align.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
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
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-align-e2e-'));
const pdf = join(scratch, 'form.pdf');
const locked = join(scratch, 'form-locked.pdf');
const saved = join(scratch, 'form-saved.pdf');
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 一个栏位：矩形剪切里一段字。`top` 是框顶离页顶多少（整页开头 `1 0 0 1 0 792 cm`，往下是负的）。 */
const field = (left, width, top, x, text) =>
  `q\n${left} -${top} ${width} -11.05 re\nW\nn\nBT\n/F1 8.2 Tf\n` +
  `1 0 0 1 ${x} -${(top + 9.5).toFixed(2)} Tm\n(${text}) Tj\nET\nQ\n`;

/**
 * 金额一栏（框 495–587.25）右端离框右边 0.3 pt，税率一栏（框 420–480）同样。栏位的外框另画出来（不剪切），
 * 截图上看得出对齐。合计块照真实单据的写法，四个数的右端按进距算都在 579.8。
 */
function formPdf(encryption) {
  const content = [
    '1 0 0 1 0 792 cm',
    'q',
    '18 -774 576 756 re',
    'W',
    'n',
    '0.5 w',
    '495 -348.6 92.25 -55.25 re S',
    '420 -348.6 60 -55.25 re S',
    'BT /F1 8.2 Tf 1 0 0 1 495 -346 Tm (Duty) Tj ET',
    'BT /F1 8.2 Tf 1 0 0 1 420 -346 Tm (Rate) Tj ET',
    field(495, 92.25, 348.6, 548.2, '      419.42'),
    field(495, 92.25, 359.65, 545.9, '     3264.20'),
    field(495, 92.25, 370.7, 550.5, '       83.60'),
    field(495, 92.25, 381.75, 548.2, '      499.00'),
    field(420, 60, 348.6, 456.45, '38.2%'),
    field(420, 60, 359.65, 461, '2.0%'),
    'BT',
    '1 0 0 1 258 -500 Tm /F1 6.95 Tf (OR) Tj',
    '281.55 69.25 Td /F1 9.65 Tf ( 8,601.82) Tj',
    '21.45 -18 Td (0.00) Tj',
    '-8.05 -24 Td ( 65.29) Tj',
    '-13.4 -24 Td ( 8,650.96) Tj',
    'ET',
    'Q',
  ].join('\n');
  return buildPdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
        '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      streamObject('', content),
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ],
    encryption,
  );
}
writeFileSync(pdf, formPdf());
writeFileSync(locked, formPdf({ handler: 'aes-256' }));
writeFileSync(saved, formPdf());

/** 第 1 页上的对象：编号、种类、包围盒（页面坐标，pt，左上角为原点）。 */
const pageObjects = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[0].objects.map(({ id, type, bbox }) => ({ id, type, bbox }));
  });

/** 引擎里这个对象所在的一行（`text.line`）。`id` 是界面的对象编号（`p0-3`）。 */
const engineLine = (page, doc, id) =>
  engineRequest(page, 'text.line', { docId: doc.docId, id: Number(id.split('-')[1]) });

const right = (bbox) => bbox.x + bbox.width;

const center = (page, bbox) =>
  pageToScreen(page, bbox.x + bbox.width / 2, bbox.y + bbox.height / 2);

/** 页面上一块地方（页面坐标）的截图，默认是金额、税率两栏。 */
async function columnsShot(page, name, area = [412, 334, 596, 412]) {
  const from = await pageToScreen(page, area[0], area[1]);
  const to = await pageToScreen(page, area[2], area[3]);
  await page.screenshot({
    path: join(shots, name),
    clip: { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y },
  });
}

/**
 * 起程序打开 `file`（数据目录放在 `scratch` 下面的 `name`），按读出来的字认出文字对象，交给 `run`；做完关掉。
 */
async function withForm(file, name, run) {
  const { app, port } = await launchApp(appBin, [file], { scratch: join(scratch, name) });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    const doc = await engineDoc(page);
    await viewPageAt(page, 3, { x: 505, y: 375 });
    const byText = {};
    for (const object of (await pageObjects(page)).filter((o) => o.type === 'text')) {
      byText[(await engineLine(page, doc, object.id)).text] = object;
    }
    return await run(page, doc, byText);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(1_000);
  }
}

/** 取消选中（选中框盖在字上），等画面画完。 */
async function deselect(page) {
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, []);
  });
  await parkMouse(page);
  await tilesSettled(page, 1);
}

/** 现在的包围盒。 */
const bbox = async (page, id) => (await pageObjects(page)).find((o) => o.id === id).bbox;

/** 右端没动（`before` 是改之前的包围盒）。返回改之前、之后的右端。 */
async function rightEndKept(page, object, what) {
  const now = await bbox(page, object.id);
  const found = { rightBefore: right(object.bbox), rightAfter: right(now) };
  assert.ok(
    Math.abs(found.rightAfter - found.rightBefore) < 0.1,
    `${what} 的右端没动：${found.rightBefore} → ${found.rightAfter}`,
  );
  return found;
}

/** 右边的面板切到 `name` 这一页。 */
const showTab = (page, name) => page.locator('.dv-tab', { hasText: name }).first().click();

/**
 * 点中 `object`，在面板的「内容」里改成 `typed`：右端没动，左端挪了。`version` 是改完以后文档的版本号；
 * `input` 是哪个面板里的输入框（缺省是属性面板的）。
 */
async function retype(page, doc, object, typed, version, input = '#mg-text-content') {
  const at = await center(page, object.bbox);
  await page.mouse.click(at.x, at.y);
  await waitFor(
    '点中了金额',
    async () => (await documentState(page)).selection.join() === object.id,
    3_000,
  );
  const panelInput = page.locator(input);
  await panelInput.waitFor({ timeout: 5_000 });
  assert.equal(await panelInput.inputValue(), (await engineLine(page, doc, object.id)).text);
  await panelInput.fill(typed);
  await panelInput.press('Enter');
  await editSettled(page, version, `改成 ${typed}`);
  assert.equal((await engineLine(page, doc, object.id)).text, typed);
  const found = await rightEndKept(page, object, typed);
  const left = (await bbox(page, object.id)).x;
  assert.ok(Math.abs(left - object.bbox.x) > 4, `${typed} 的左端挪了：${object.bbox.x} → ${left}`);
  return found;
}

try {
  const changed = await withForm(pdf, 'plain', async (page, doc, byText) => {
    await columnsShot(page, 'text-align-before.png');
    const amount = byText[' 419.42'];
    const larger = byText[' 3264.20'];
    const rate = byText['38.2%'];
    assert.ok(amount && larger && rate, `读到的字：${JSON.stringify(Object.keys(byText))}`);
    let version = 0;
    const changed = {};

    // 属性面板里改金额：位数变多
    changed['33419.42'] = await retype(page, doc, amount, '33419.42', ++version);
    // 属性面板不在前面时，字符面板最上面的「内容」一样能改：位数变少
    await showTab(page, '字符');
    changed['99.50'] = await retype(page, doc, larger, '99.50', ++version, '#mg-character-content');
    assert.equal(await page.locator('#mg-text-content').count(), 0, '这时属性面板不在前面');
    await page.locator('.mg-character-panel').screenshot({
      path: join(shots, 'text-align-character-panel.png'),
    });
    await showTab(page, '属性');

    // 画布上双击改税率（不带补位空格的靠右栏位）
    const at = await center(page, rate.bbox);
    await page.mouse.dblclick(at.x, at.y);
    const inline = page.locator('input.mg-canvas-text-edit');
    await inline.waitFor({ timeout: 5_000 });
    assert.equal(await inline.inputValue(), '38.2%');
    await inline.fill('338.2%');
    await inline.press('Enter');
    await editSettled(page, ++version, '改税率');
    changed['338.2%'] = await rightEndKept(page, rate, '税率');

    await deselect(page);
    await columnsShot(page, 'text-align-after.png');

    // 撤销三步回到原样
    const corner = await page.evaluate(() => {
      const rect = window.__magpdf.controller().container.getBoundingClientRect();
      return { x: rect.left + 6, y: rect.top + 6 };
    });
    await page.mouse.click(corner.x, corner.y);
    for (let step = 0; step < 3; step++) {
      await page.keyboard.press('Control+z');
      await editSettled(page, ++version, `第 ${step + 1} 次撤销`);
    }
    for (const object of [amount, larger, rate]) {
      assert.deepEqual(await bbox(page, object.id), object.bbox, '撤销之后回到原位');
    }

    // 合计块没有栏位框：最后一个数、`0.00` 改长，右端照样不动
    await viewPageAt(page, 3, { x: 505, y: 465 });
    const totals = [524, 418, 592, 505];
    await columnsShot(page, 'text-align-totals-before.png', totals);
    const total = byText[' 8,650.96'];
    const zero = byText['0.00'];
    assert.ok(total && zero, `读到的字：${JSON.stringify(Object.keys(byText))}`);
    changed['338,650.96'] = await retype(page, doc, total, '338,650.96', ++version);
    changed['1,250.00'] = await retype(page, doc, zero, '1,250.00', version + 1);
    await deselect(page);
    await columnsShot(page, 'text-align-totals-after.png', totals);
    return changed;
  });

  // 改过的页存盘以后文件里没有栏位框了：重新打开再改，按同一栏别的行认
  await withForm(saved, 'saving', async (page, doc, byText) => {
    await retype(page, doc, byText[' 419.42'], '33419.42', 1);
    await deselect(page);
    await page.keyboard.press('Control+s');
    await waitFor(
      '保存后文档是干净的',
      () =>
        page.evaluate(() => {
          const state = window.__magpdf.store.getState();
          return !state.documents[state.activeDocumentId].snapshot.dirty;
        }),
      5_000,
    );
  });
  const reopened = await withForm(saved, 'reopened', async (page, doc, byText) => {
    const found = await retype(page, doc, byText[' 3264.20'], '33264.20', 1);
    await deselect(page);
    await columnsShot(page, 'text-align-reopened.png');
    return found;
  });

  const lockedChanged = await withForm(locked, 'locked', (page, doc, byText) =>
    retype(page, doc, byText[' 419.42'], '33419.42', 1),
  );

  console.log(JSON.stringify({ changed, undone: true, reopened, locked: lockedChanged }));
} finally {
  await cleanUp(scratch);
}
