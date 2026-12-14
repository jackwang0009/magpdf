/**
 * 新建空白文档（方案 11.7，《交互设计》6.1）：Ctrl+N 打开新建对话框，左边是分组（空白文档、内置模板、我的模板），空白文档里选
 * 纸张尺寸（预设或自定义）、方向、页数。不带文档启动程序，一路新建四份：
 *   Ctrl+N：默认选着“空白文档”和 A4，直接点“新建”→ 一页 A4（210×297 mm）
 *   → 再 Ctrl+N 选 100×150 mm、页数改成 3 → 3 页，每页 100×150 mm
 *   → 再 Ctrl+N 选 60×40 mm（预设就是横向），按 Enter 新建 → 一页 60×40 mm
 *   → 再 Ctrl+N 选“自定义”填 80×120、点“横向”（宽高对调成 120×80）→ 一页 120×80 mm
 * 每一份都核对两处：界面里的页数和各页尺寸，和引擎那边（`doc.snapshot`）的页数和各页尺寸；标题是“未命名-n.pdf”，
 * 是还没有保存过的草稿。另外：左边的分组用键盘上下键切换，从“空白文档”往下依次是“内置模板”（有四个模板，第一个默认选中，
 * “新建”能点）、“我的模板”（用户一个模板也没有时，即使内置模板有四个，也写“还没有模板…”、“新建”不能点，不列内置模板的卡片；
 * 内置模板的各项见 builtin-templates.mjs）；自定义的宽填 9 mm 时说明写在输入框下面、“新建”不能点；Esc 关掉对话框
 * 什么也不新建；窗口矮的时候（调试接口把页面高度模拟成 300 px，程序窗口本身最矮 600 px）右边的内容出滚动条，“取消”“新建”
 * 一排仍然在窗口里。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/new-document.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，对话框的截图存到 tests/out/e2e/new-document.png（还有别的状态：-templates、-invalid、-short）。
 * 测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cleanUp, connect, isRunning, launchApp, repo, tilesSettled, waitFor } from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const MM = 72 / 25.4;
/** 页面尺寸（pt）的容差：引擎里是 f32 */
const TOLERANCE = 0.01;

/** 打开的文档：标题、页数、各页尺寸（pt），按打开的先后。 */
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

/** 引擎那边每份文档的每一页尺寸（`doc.snapshot`），按标题找。 */
function enginePages(page, title) {
  return page.evaluate(async (title) => {
    const { invoke } = window.__TAURI_INTERNALS__;
    const doc = (await invoke('open_documents')).find((info) => info.title === title);
    if (!doc) return null;
    const snapshot = await invoke('engine_request', {
      method: 'doc.snapshot',
      params: { docId: doc.docId },
    });
    return {
      draft: doc.draft === true,
      pageCount: doc.pageCount,
      pages: snapshot.pages.map((p) => [p.width, p.height]),
    };
  }, title);
}

/** Ctrl+N，等新建对话框出来。 */
async function openDialog(page) {
  await page.keyboard.press('Control+n');
  const dialog = page.locator('dialog.mg-new-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  return dialog;
}

/** 右边的纸张预设（单选框）：点它外面的那一行，和用户点的一样。 */
const paper = (dialog, name) =>
  dialog
    .locator('label.mg-paper-size')
    .filter({ has: dialog.page().getByText(name, { exact: true }) });
const field = (dialog, label) => dialog.getByLabel(label, { exact: true });
const radioChecked = (dialog, name) => dialog.getByRole('radio', { name, exact: true }).isChecked();

/**
 * 核对新建出来的第 `index` 份文档（从 0 数）：标题、页数、每页尺寸，界面里的和引擎里的都对，是还没有保存过的草稿。
 * `size` 是 [宽, 高]（mm）。返回它的标题。
 */
async function assertDocument(page, index, { pages, size }) {
  const doc = await waitFor(
    `第 ${index + 1} 份文档打开了`,
    async () => (await documents(page))[index],
    15_000,
  );
  assert.match(doc.name, /^未命名-\d+\.pdf$/, `标题 ${doc.name}`);
  assert.equal(doc.pages.length, pages, `界面里 ${doc.name} 的页数`);
  for (const [width, height] of doc.pages) {
    assert.ok(
      Math.abs(width - size[0] * MM) < TOLERANCE && Math.abs(height - size[1] * MM) < TOLERANCE,
      `界面里的页面 ${width}×${height} pt，应当是 ${size[0]}×${size[1]} mm`,
    );
  }
  const engine = await enginePages(page, doc.name);
  assert.ok(engine, `引擎里有 ${doc.name}`);
  assert.equal(engine.draft, true, '新建的是草稿');
  assert.equal(engine.pageCount, pages, `引擎里 ${doc.name} 的页数`);
  assert.equal(engine.pages.length, pages);
  for (const [width, height] of engine.pages) {
    assert.ok(
      Math.abs(width - size[0] * MM) < TOLERANCE && Math.abs(height - size[1] * MM) < TOLERANCE,
      `引擎里的页面 ${width}×${height} pt，应当是 ${size[0]}×${size[1]} mm`,
    );
  }
  const active = await page.evaluate(() => window.__magpdf.store.getState().activeDocumentId);
  assert.equal(active, doc.id, '新建的文档是活动文档');
  return doc.name;
}

const { app, port, scratch } = await launchApp(appBin, []);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  assert.deepEqual(await documents(page), [], '不带文档启动');
  const names = [];
  const result = {};

  // 1. 默认：空白文档、A4、纵向、一页，直接新建
  let dialog = await openDialog(page);
  assert.equal(await radioChecked(dialog, '空白文档'), true);
  assert.equal(await radioChecked(dialog, 'A4（210×297 mm）'), true);
  assert.equal(await radioChecked(dialog, '纵向'), true);
  assert.equal(await field(dialog, '页数').inputValue(), '1');
  assert.equal(await field(dialog, '宽').inputValue(), '210');
  assert.equal(await field(dialog, '宽').isDisabled(), true, '选预设时宽高不能改');
  assert.equal(
    await dialog.locator('.mg-paper-preview figcaption').textContent(),
    '210 × 297 mm · 1 页',
  );
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  names.push(await assertDocument(page, 0, { pages: 1, size: [210, 297] }));
  await tilesSettled(page, 1);

  // 2. 100×150 mm、3 页
  dialog = await openDialog(page);
  await paper(dialog, '100×150 mm').click();
  assert.equal(await field(dialog, '宽').inputValue(), '100');
  assert.equal(await field(dialog, '高').inputValue(), '150');
  await field(dialog, '页数').fill('3');
  assert.equal(
    await dialog.locator('.mg-paper-preview figcaption').textContent(),
    '100 × 150 mm · 3 页',
  );
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  names.push(await assertDocument(page, 1, { pages: 3, size: [100, 150] }));
  await tilesSettled(page, 1);

  // 3. 60×40 mm：预设就是横向；在“新建”之外的地方按 Enter 也新建
  dialog = await openDialog(page);
  await paper(dialog, '60×40 mm').click();
  assert.equal(await radioChecked(dialog, '横向'), true, '60×40 是横向的预设');
  assert.equal(await field(dialog, '宽').inputValue(), '60');
  assert.equal(await field(dialog, '高').inputValue(), '40');
  await dialog.getByRole('radio', { name: '60×40 mm', exact: true }).focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  names.push(await assertDocument(page, 2, { pages: 1, size: [60, 40] }));
  await tilesSettled(page, 1);

  // 4. 自定义 80×120，点“横向”：宽高对调成 120×80
  dialog = await openDialog(page);
  await paper(dialog, '自定义').click();
  assert.equal(await field(dialog, '宽').isDisabled(), false, '自定义时宽高可以填');
  await field(dialog, '宽').fill('80');
  await field(dialog, '高').fill('120');
  assert.equal(await radioChecked(dialog, '纵向'), true, '高大于宽：纵向');
  await dialog.locator('label', { hasText: '横向' }).click();
  assert.equal(await field(dialog, '宽').inputValue(), '120');
  assert.equal(await field(dialog, '高').inputValue(), '80');
  assert.equal(await radioChecked(dialog, '横向'), true);
  assert.equal(
    await dialog.locator('.mg-paper-preview figcaption').textContent(),
    '120 × 80 mm · 1 页',
  );
  await page.screenshot({ path: join(shots, 'new-document.png') });
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 15_000 });
  names.push(await assertDocument(page, 3, { pages: 1, size: [120, 80] }));
  await tilesSettled(page, 1);
  assert.equal(new Set(names).size, 4, `四份文档的标题各不相同：${names}`);
  result.documents = names;

  // 5. 左边的分组用键盘上下键换，从上到下是“空白文档”“内置模板”“我的模板”：内置模板里有四个，第一个默认选中；
  // “我的模板”里一份模板也没有，内置的四个不算在里面
  dialog = await openDialog(page);
  const blankGroup = dialog.getByRole('radio', { name: '空白文档', exact: true });
  const builtinGroup = dialog.getByRole('radio', { name: '内置模板', exact: true });
  const mineGroup = dialog.getByRole('radio', { name: '我的模板', exact: true });
  const createButton = dialog.getByRole('button', { name: '新建', exact: true });
  await blankGroup.focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await builtinGroup.isChecked(), true, '按下键：选中“内置模板”');
  assert.equal(await dialog.locator('.mg-paper').count(), 0, '纸张设置换成了模板列表');
  await waitFor(
    '内置模板的四张卡片出来了',
    async () => (await dialog.locator('.mg-template-card').count()) === 4,
    15_000,
  );
  assert.equal(
    await dialog.locator('.mg-template-card').first().getAttribute('aria-pressed'),
    'true',
    '内置模板默认选中第一个',
  );
  assert.equal(await createButton.isDisabled(), false, '内置模板默认选着第一个，“新建”能点');
  assert.equal(
    await dialog.getByText('还没有模板。可以用 文件 > 存储为模板… 把当前文档存进来。').count(),
    0,
    '内置模板里不写“还没有模板”',
  );
  await page.keyboard.press('ArrowDown');
  assert.equal(await mineGroup.isChecked(), true, '再按下键：选中“我的模板”');
  assert.equal(await dialog.locator('.mg-paper').count(), 0, '纸张设置换成了模板列表');
  // 内置模板有四个，“我的模板”里一个也没有：照样写“还没有模板…”，内置模板的卡片不出现在这里
  await dialog.getByText('还没有模板。可以用 文件 > 存储为模板… 把当前文档存进来。').waitFor();
  assert.equal(await createButton.isDisabled(), true, '没有选中模板时不能新建');
  assert.equal(await dialog.locator('.mg-template-card').count(), 0);
  await page.screenshot({ path: join(shots, 'new-document-templates.png') });
  await page.keyboard.press('ArrowUp');
  assert.equal(await builtinGroup.isChecked(), true, '按上键：回到“内置模板”');
  await page.keyboard.press('ArrowUp');
  assert.equal(await blankGroup.isChecked(), true, '再按上键：回到“空白文档”');
  assert.equal(await dialog.locator('.mg-paper').count(), 1);

  // 6. 自定义的宽填 9 mm：说明写在输入框下面，“新建”不能点；改回 10 就能点
  await paper(dialog, '自定义').click();
  await field(dialog, '宽').fill('9');
  const message = await dialog.locator('.mg-paper-problem').allTextContents();
  assert.deepEqual(message, ['宽度要在 10 到 5080 mm 之间']);
  assert.equal(await field(dialog, '宽').getAttribute('aria-invalid'), 'true');
  const create = dialog.getByRole('button', { name: '新建', exact: true });
  assert.equal(await create.isDisabled(), true);
  await page.screenshot({ path: join(shots, 'new-document-invalid.png') });
  await field(dialog, '宽').fill('10');
  assert.equal(await dialog.locator('.mg-paper-problem').count(), 0);
  assert.equal(await create.isDisabled(), false);
  await field(dialog, '页数').fill('501');
  assert.deepEqual(await dialog.locator('.mg-paper-problem').allTextContents(), [
    '页数要填 1 到 500 之间的整数',
  ]);
  assert.equal(await create.isDisabled(), true);

  // 7. Esc 关掉，什么也没有新建
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal((await documents(page)).length, 4, 'Esc 之后没有多出文档');

  // 8. 窗口矮：右边的内容滚动，“取消”“新建”一排始终在窗口里。程序窗口最矮 600 px，这样矮的窗口放不出来，
  // 所以通过调试接口把页面的高度模拟成 300 px
  const cdp = await page.context().newCDPSession(page);
  const normal = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: normal.width,
    height: 300,
    deviceScaleFactor: 0,
    mobile: false,
  });
  await page.waitForFunction(() => window.innerHeight === 300, null, { timeout: 10_000 });
  dialog = await openDialog(page);
  const measure = () =>
    page.evaluate(() => {
      const pane = document.querySelector('.mg-new-pane');
      const dialogBox = document.querySelector('dialog.mg-new-dialog').getBoundingClientRect();
      const actions = document.querySelector('.mg-template-actions').getBoundingClientRect();
      return {
        viewport: window.innerHeight,
        scrolls: pane.scrollHeight > pane.clientHeight,
        dialogTop: dialogBox.top,
        dialogBottom: dialogBox.bottom,
        actionsTop: actions.top,
        actionsBottom: actions.bottom,
      };
    });
  const layout = await measure();
  assert.ok(layout.scrolls, `窗口矮的时候右边的内容要能滚动：${JSON.stringify(layout)}`);
  assert.ok(
    layout.actionsBottom <= layout.viewport && layout.dialogBottom <= layout.viewport,
    `“取消”“新建”一排要在窗口里：${JSON.stringify(layout)}`,
  );
  assert.ok(layout.dialogTop >= 0, `对话框顶上不能出窗口：${JSON.stringify(layout)}`);
  await page.screenshot({ path: join(shots, 'new-document-short.png') });
  // 滚到底，最下面的“页数”也能点到，而且没有被底下那一排盖住
  await field(dialog, '页数').scrollIntoViewIfNeeded();
  const pages = await field(dialog, '页数').boundingBox();
  const actions = await measure();
  assert.ok(
    pages.y >= 0 && pages.y + pages.height <= actions.actionsTop + 1,
    `滚到底之后“页数”露出来：${JSON.stringify({ pages, actions })}`,
  );
  result.shortWindow = layout;
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  assert.deepEqual(problems, [], '页面里没有抛异常');
  console.log(JSON.stringify(result));
  console.log('新建空白文档：通过');
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await new Promise((done) => setTimeout(done, 200));
  await cleanUp(scratch);
}
