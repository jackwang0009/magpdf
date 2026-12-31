/**
 * 选中几个数自动求和（《交互设计》9.1）：状态栏出合计，点一下复制；再照原来的写法填进另一个数（《交互设计》5.5）。
 *
 * 在 Node 里现拼一页（Helvetica），数是编的：金额一栏三行和下面的合计，重量一栏带单位 `KG`，每个数在一个矩形剪切的
 * 栏位里靠右、带着补位的空格；另有一段编码 `7706.02.63` 和行号 `003`。走一遍：
 *   0. 字符面板在前面，只点一个金额 → 「内容」下面写「按住 Shift 再点别的数，可以求和」；点编码没有这一句
 *   1. 点第一个金额、按住 Shift 点后两个 → 状态栏写「合计 1,262.15 · 3 个数 · 平均 420.72」，属性面板里是同样的数；
 *      再加上编码，合计不变；状态栏那一条截图
 *   2. 点「合计」→ 提示「已复制合计 1,262.15」，假的剪贴板收到这几个字（进页面就换掉了，不碰系统剪贴板）；
 *      切到字符面板 → 那里也写着合计，最上面是「已选 3 个对象」，截图；点「复制合计」，剪贴板里也是合计
 *   3. 点金额的合计 → 属性面板「内容」下面出「填入合计 1,262.15」，点它 → 引擎读回来是新的数（补位空格、千分位
 *      照旧），右端没动；面板里换成「和刚才 3 个数的合计一致」；整个窗口截图
 *   4. 不重新选那三个数，直接把第三个金额在「内容」里改成 100.00、回车，再点金额的合计：不再写「一致」，按钮上
 *      是新的合计 1,304.35，点它填进去、引擎读回来对；Ctrl+Z 两次撤掉这一步的两处改动，又是「一致」
 *   5. 金额和重量混着选 → 状态栏说单位不一样
 *   6. 切到字符面板（属性面板不在前面）→ 选三个重量、点重量的合计 → 字符面板里也有按钮，点了改得对
 *   7. Ctrl+Z 两次回到原样
 *   8. 窗口缩到最小（960×600）：状态栏还是一行，合计按钮露全
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/amount-sum.mjs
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
  fakeClipboard,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  resizeWindow,
  sleep,
  tilesSettled,
  viewPageAt,
  waitFor,
} from './harness.mjs';
import { buildPdf, streamObject } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-sum-e2e-'));
const pdf = join(scratch, 'amounts.pdf');
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const SIZE = 8.2;
/** 用到的 Helvetica 字宽（千分之一 em）；没列的是数字，556。 */
const WIDTHS = { ' ': 278, ',': 278, '.': 278, K: 667, G: 778 };
const textWidth = (text) =>
  ([...text].reduce((sum, c) => sum + (WIDTHS[c] ?? 556), 0) * SIZE) / 1000;

/** 一个靠右的栏位：矩形剪切里一段字。`right` 是字的右端，`top` 是框顶离页顶多少（整页开头 `1 0 0 1 0 792 cm`）。 */
const field = (right, top, text) =>
  `q\n${(right - 91.7).toFixed(2)} -${top} 92 -11.05 re\nW\nn\nBT\n/F1 ${SIZE} Tf\n` +
  `1 0 0 1 ${(right - textWidth(text)).toFixed(2)} -${(top + 9.5).toFixed(2)} Tm\n(${text}) Tj\nET\nQ\n`;
/** 栏位外面的字：左端在 `x`。 */
const label = (x, top, text) =>
  `BT /F1 ${SIZE} Tf 1 0 0 1 ${x} -${(top + 9.5).toFixed(2)} Tm (${text}) Tj ET\n`;

const ROWS = [348.6, 359.65, 370.7];
const TOTAL = 396;
const MONEY_RIGHT = 371.7;
const WEIGHT_RIGHT = 481.7;

function sumPdf() {
  const content = [
    '1 0 0 1 0 792 cm\n',
    ...['Duty', 'Tax', 'Other'].map((name, i) => label(240, ROWS[i], `${37 + i}. ${name}`)),
    label(215, ROWS[0], '003'),
    label(240, TOTAL, '40. Total'),
    label(240, 430, '7706.02.63'),
    field(MONEY_RIGHT, ROWS[0], '      1,204.35'),
    field(MONEY_RIGHT, ROWS[1], '          0.00'),
    field(MONEY_RIGHT, ROWS[2], '         57.80'),
    field(MONEY_RIGHT, TOTAL, '      1,000.00'),
    field(WEIGHT_RIGHT, ROWS[0], '   1,020.00 KG'),
    field(WEIGHT_RIGHT, ROWS[1], '     260.50 KG'),
    field(WEIGHT_RIGHT, ROWS[2], '      19.50 KG'),
    field(WEIGHT_RIGHT, TOTAL, '     0.00 KG'),
  ].join('');
  return buildPdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    streamObject('', content),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]);
}
writeFileSync(pdf, sumPdf());

/** 第 1 页上的对象：编号、种类、包围盒（页面坐标，pt，左上角为原点）。 */
const pageObjects = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[0].objects.map(({ id, type, bbox }) => ({ id, type, bbox }));
  });

/** 引擎里这个对象所在的一行（`text.line`）。`id` 是界面的对象编号（`p0-3`）。 */
const engineLine = async (page, doc, id) =>
  (await engineRequest(page, 'text.line', { docId: doc.docId, id: Number(id.split('-')[1]) })).text;

const bbox = async (page, id) => (await pageObjects(page)).find((o) => o.id === id).bbox;

const right = (box) => box.x + box.width;

/** 右端没动（`object.bbox` 是改之前的包围盒）。返回改之前、之后的右端。 */
async function rightEndKept(page, object, what) {
  const now = await bbox(page, object.id);
  const found = { before: right(object.bbox), after: right(now) };
  assert.ok(
    Math.abs(found.after - found.before) < 0.1,
    `${what}的右端没动：${found.before} → ${found.after}`,
  );
  return found;
}

/** 在对象中心点一下；`shift` 时按着 Shift（页面里合成的按键，不动真实的键盘）。 */
async function click(page, object, shift = false) {
  const at = await pageToScreen(
    page,
    object.bbox.x + object.bbox.width / 2,
    object.bbox.y + object.bbox.height / 2,
  );
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.click(at.x, at.y);
  if (shift) await page.keyboard.up('Shift');
}

const waitSelected = (page, objects, what) =>
  waitFor(
    what,
    async () =>
      (await documentState(page)).selection.toSorted().join() ===
      objects
        .map((o) => o.id)
        .toSorted()
        .join(),
    3_000,
  );

/** 状态栏上合计那一段的字；没有、或者还是旧的（字没读回来）时是 null。 */
const sumText = (page) =>
  page.evaluate(
    () => document.querySelector('.mg-status-sum:not(.mg-status-stale)')?.textContent ?? null,
  );

async function waitSum(page, expected) {
  let seen = null;
  await waitFor(`状态栏的合计`, async () => (seen = await sumText(page)) === expected, 5_000).catch(
    (error) => {
      throw new Error(`状态栏应当写“${expected}”，现在是“${seen}”`, { cause: error });
    },
  );
}

const barText = (page) => page.locator('footer.mg-status').textContent();

const statusMessage = (page) =>
  page.evaluate(() => document.querySelector('.mg-status-message')?.textContent ?? null);

/** `panel` 里合计那一块的合计、个数和平均，写成状态栏上的样子；没有、或者还是旧的时是 null。 */
const panelSum = (page, panel) =>
  page.evaluate((selector) => {
    const card = document.querySelector(`${selector} .mg-sum-card:not(.mg-sum-stale)`);
    if (!card) return null;
    const lines = card.querySelectorAll('.mg-sum-total, .mg-sum-rest');
    return [...lines].map((line) => line.textContent).join(' · ');
  }, panel);

async function waitPanelSum(page, panel, expected) {
  let seen = null;
  await waitFor(
    '面板里的合计',
    async () => (seen = await panelSum(page, panel)) === expected,
    5_000,
  ).catch((error) => {
    throw new Error(`面板里应当写“${expected}”，现在是“${seen}”`, { cause: error });
  });
}

/** 假剪贴板里的纯文字。 */
const clipboardText = (page) =>
  page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    return item ? (await item.getType('text/plain')).text() : null;
  });

/** 取消选中，免得下一次点到的是已经选着的（那样选区不变）。 */
async function deselect(page) {
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, []);
  });
}

/** 右边的面板切到 `name` 这一页。 */
const showTab = (page, name) => page.locator('.dv-tab', { hasText: name }).first().click();

/** `panel` 里的“填入合计”按钮写着 `label`，点它，等改完（文档到第 `version` 版）。 */
async function fill(page, panel, label, version) {
  const button = page.locator(`${panel} button.mg-fill-sum`);
  await button.waitFor({ timeout: 5_000 });
  assert.equal(await button.textContent(), label);
  await button.click();
  await editSettled(page, version, label);
}

/** 点一下画布角上的空白处（让焦点离开面板里的框），按几次 Ctrl+Z；`versions` 是每一次撤销之后文档的版本。 */
async function undo(page, versions) {
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  for (const version of versions) {
    await page.keyboard.press('Control+z');
    await editSettled(page, version, '撤销');
  }
}

/** `panel` 里“一致”那行小字。 */
async function matched(page, panel, count) {
  const hint = page.locator(`${panel} p.mg-fill-sum`);
  await hint.waitFor({ timeout: 5_000 });
  assert.equal(await hint.textContent(), `和刚才 ${count} 个数的合计一致`);
}

try {
  const { app, port } = await launchApp(appBin, [pdf], { scratch: join(scratch, 'run') });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await fakeClipboard(page);
    await tilesSettled(page, 1);
    await parkMouse(page);
    const doc = await engineDoc(page);
    await viewPageAt(page, 2, { x: 360, y: 390 });

    const byText = {};
    for (const object of (await pageObjects(page)).filter((o) => o.type === 'text')) {
      byText[await engineLine(page, doc, object.id)] = object;
    }
    const found = (text) => {
      assert.ok(byText[text], `没读到“${text}”：${JSON.stringify(Object.keys(byText))}`);
      return byText[text];
    };
    const money = [' 1,204.35', ' 0.00', ' 57.80'].map(found);
    const moneyTotal = found(' 1,000.00');
    const weights = [' 1,020.00 KG', ' 260.50 KG', ' 19.50 KG'].map(found);
    const weightTotal = found(' 0.00 KG');
    const code = found('7706.02.63');

    // 0. 只选中一个数（字符面板在前面）：「内容」下面写怎么求和；编码不是数，不写
    await showTab(page, '字符');
    const tip = page.locator('.mg-character-panel p.mg-sum-tip');
    await click(page, money[0]);
    await waitSelected(page, [money[0]], '点中第一个金额');
    await tip.waitFor({ timeout: 5_000 });
    assert.equal(await tip.textContent(), '按住 Shift 再点别的数，可以求和');
    await deselect(page);
    await click(page, code);
    await waitSelected(page, [code], '点中编码');
    const codeInput = page.locator('#mg-character-content');
    await waitFor('框里是编码', async () => (await codeInput.inputValue()) === '7706.02.63', 3_000);
    assert.equal(await tip.count(), 0, '编码不是数，不写怎么求和');
    await deselect(page);
    await showTab(page, '属性');

    // 1. 三个金额：第一个点一下，后两个按住 Shift 点
    await click(page, money[0]);
    await click(page, money[1], true);
    await click(page, money[2], true);
    await waitSelected(page, money, '选中三个金额');
    const sum = '合计 1,262.15 · 3 个数 · 平均 420.72';
    await waitSum(page, sum);
    assert.ok((await barText(page)).includes('已选 3 个对象'));
    await waitPanelSum(page, '.mg-properties-panel', sum);
    // 编码不是数：多选一个，合计不变
    await click(page, code, true);
    await waitSelected(page, [...money, code], '加选编码');
    await waitSum(page, sum);
    assert.ok((await barText(page)).includes('已选 4 个对象'));
    await click(page, code, true);
    await waitSelected(page, money, '去掉编码');
    await waitSum(page, sum);
    await parkMouse(page);
    await page
      .locator('footer.mg-status')
      .screenshot({ path: join(shots, 'amount-sum-status.png') });

    // 2. 点“合计”复制
    await page.locator('.mg-status-total').click();
    await waitFor(
      '提示已复制',
      async () => (await statusMessage(page)) === '已复制合计 1,262.15',
      3_000,
    );
    assert.equal(await clipboardText(page), '1,262.15');

    // 字符面板里也写着合计：切过去，剪贴板里先放别的字、状态栏的提示收掉，再点“复制合计”
    await showTab(page, '字符');
    const characters = page.locator('.mg-character-panel');
    await waitPanelSum(page, '.mg-character-panel', sum);
    const lines = await characters.locator('.mg-panel-body > *').allTextContents();
    assert.equal(lines[0], '已选 3 个对象');
    assert.equal(lines.at(-1), '要改字体、字号或某个数的值，请只选中一个');
    await page.evaluate(async () => {
      window.__magpdf.store.getState().setStatusMessage(null);
      await navigator.clipboard.writeText('别的字');
    });
    await parkMouse(page);
    await characters.screenshot({ path: join(shots, 'amount-sum-panel.png') });
    await characters.getByRole('button', { name: '复制合计' }).click();
    await waitFor(
      '面板里点了也提示已复制',
      async () => (await statusMessage(page)) === '已复制合计 1,262.15',
      3_000,
    );
    assert.equal(await clipboardText(page), '1,262.15');
    await showTab(page, '属性');

    // 3. 点金额的合计，在属性面板里填进去
    await click(page, moneyTotal);
    await waitSelected(page, [moneyTotal], '点中金额的合计');
    await fill(page, '.mg-properties-panel', '填入合计 1,262.15', 1);
    assert.equal(await engineLine(page, doc, moneyTotal.id), ' 1,262.15');
    const moneyKept = await rightEndKept(page, moneyTotal, '金额合计');
    await matched(page, '.mg-properties-panel', 3);
    assert.equal(await page.locator('.mg-properties-panel p.mg-sum-tip').count(), 0);
    assert.equal(await page.locator('#mg-text-content').inputValue(), ' 1,262.15');
    // 面板标题上的名字等版本停住了才重读
    await waitFor(
      '标题换成新的数',
      async () =>
        (await page.locator('.mg-properties-panel .mg-props-name').textContent()) === '1,262.15',
      3_000,
    );
    await parkMouse(page);
    await tilesSettled(page, 1);
    await page.screenshot({ path: join(shots, 'amount-sum-filled.png') });

    // 4. 不重新选那三个数，直接改掉其中一个：记下的是“哪几个数”，总数上按钮是新的合计
    await deselect(page);
    await click(page, money[2]);
    await waitSelected(page, [money[2]], '点中第三个金额');
    const content = page.locator('.mg-properties-panel #mg-text-content');
    await waitFor('框里是它的字', async () => (await content.inputValue()) === ' 57.80', 3_000);
    await content.fill(' 100.00');
    await content.press('Enter');
    await editSettled(page, 2, '改一个加数');
    assert.equal(await engineLine(page, doc, money[2].id), ' 100.00');
    await click(page, moneyTotal);
    await waitSelected(page, [moneyTotal], '再点中金额的合计');
    await page.locator('.mg-properties-panel button.mg-fill-sum').waitFor({ timeout: 5_000 });
    assert.equal(await page.locator('.mg-properties-panel p.mg-fill-sum').count(), 0, '不再写一致');
    await fill(page, '.mg-properties-panel', '填入合计 1,304.35', 3);
    assert.equal(await engineLine(page, doc, moneyTotal.id), ' 1,304.35');
    await rightEndKept(page, moneyTotal, '金额合计');
    await matched(page, '.mg-properties-panel', 3);
    // 撤掉这两步：回到第 3 步之后，合计又对得上了
    await undo(page, [4, 5]);
    assert.equal(await engineLine(page, doc, money[2].id), ' 57.80');
    assert.equal(await engineLine(page, doc, moneyTotal.id), ' 1,262.15');
    await deselect(page);
    await click(page, moneyTotal);
    await matched(page, '.mg-properties-panel', 3);

    // 5. 金额和重量混着选
    await deselect(page);
    await click(page, money[0]);
    await click(page, weights[0], true);
    await waitSelected(page, [money[0], weights[0]], '金额和重量');
    const mixed = '选中的数单位不一样（无单位、KG），没有合计';
    await waitSum(page, mixed);
    // 面板里写的是同一句
    const mixedCard = page.locator('.mg-properties-panel .mg-sum-card:not(.mg-sum-stale)');
    await mixedCard.waitFor({ timeout: 3_000 });
    assert.equal(await mixedCard.textContent(), mixed);

    // 6. 字符面板里填重量的合计
    await showTab(page, '字符');
    assert.equal(await page.locator('#mg-text-content').count(), 0, '这时属性面板不在前面');
    await deselect(page);
    await click(page, weights[0]);
    await click(page, weights[1], true);
    await click(page, weights[2], true);
    await waitSelected(page, weights, '选中三个重量');
    await waitSum(page, '合计 1,300.00 KG · 3 个数 · 平均 433.33 KG');
    await click(page, weightTotal);
    await waitSelected(page, [weightTotal], '点中重量的合计');
    await fill(page, '.mg-character-panel', '填入合计 1,300.00 KG', 6);
    assert.equal(await engineLine(page, doc, weightTotal.id), ' 1,300.00 KG');
    const weightKept = await rightEndKept(page, weightTotal, '重量合计');
    await matched(page, '.mg-character-panel', 3);
    await showTab(page, '属性');

    // 7. 撤销两步回到原样
    await undo(page, [7, 8]);
    for (const [object, text] of [
      [moneyTotal, ' 1,000.00'],
      [weightTotal, ' 0.00 KG'],
    ]) {
      assert.equal(await engineLine(page, doc, object.id), text, '撤销回到原来的字');
      assert.deepEqual(await bbox(page, object.id), object.bbox, '撤销之后回到原位');
    }

    // 8. 最小的窗口：状态栏还是一行（和宽窗口时一样高），合计按钮露全
    const wide = await page.evaluate(() => ({
      width: window.innerWidth,
      bar: document.querySelector('footer.mg-status').getBoundingClientRect().height,
    }));
    resizeWindow(app.pid, { width: 960, height: 600 });
    await waitFor(
      '窗口缩小了',
      () => page.evaluate((before) => window.innerWidth < before, wide.width),
      5_000,
    );
    await page.evaluate(
      (ids) => {
        const state = window.__magpdf.store.getState();
        state.setSelection(state.activeDocumentId, ids);
      },
      money.map((o) => o.id),
    );
    await waitSum(page, sum);
    await parkMouse(page);
    const narrow = await page.evaluate(() => {
      const bar = document.querySelector('footer.mg-status');
      const button = bar.querySelector('.mg-status-total').getBoundingClientRect();
      const rect = bar.getBoundingClientRect();
      return {
        window: [window.innerWidth, window.innerHeight],
        height: rect.height,
        overflow: bar.scrollWidth - bar.clientWidth,
        buttonShown: button.width > 0 && button.right <= rect.right,
      };
    });
    assert.deepEqual(
      [narrow.height, narrow.overflow <= 0, narrow.buttonShown],
      [wide.bar, true, true],
      JSON.stringify(narrow),
    );
    await page
      .locator('footer.mg-status')
      .screenshot({ path: join(shots, 'amount-sum-narrow.png') });

    console.log(
      JSON.stringify({
        sum: '1,262.15',
        copied: true,
        moneyKept,
        weightKept,
        undone: true,
        narrow,
      }),
    );
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(1_000);
  }
} finally {
  await cleanUp(scratch);
}
