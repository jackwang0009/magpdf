/**
 * 端到端：最近使用的界面（方案 8、10.4，《交互设计》5.1、6.1）。主进程这一半另有 recent.mjs。
 *
 *   不带文档启动：启动页有“打开…”“新建…”，没有列表
 *   → 把“提单.pdf”拖进来（“打开…”的系统对话框没有测试用的开关）→ 关掉 → 启动页列出它 → 点它打开
 *   → 文件 > 最近打开的文档里有它 → 放一个二维码、画一个矩形 → 组件面板“最近使用”是矩形、二维码
 *   → Ctrl+N 从内置模板新建一份 → 再按 Ctrl+N 选在“最近使用”、第一张就是它，按 Enter 新建
 *   → 再打开一份“箱单.pdf”、全关掉 → 删掉磁盘上的“提单.pdf”，从启动页打开报错，在提示里“从列表里去掉”
 *   → “清空列表”，菜单里那一项灰着。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/recent-ui.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/recent-ui-*.png。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  connect,
  editSettled,
  invokeTry,
  isRunning,
  launchApp,
  pageToScreen,
  repo,
  sleep,
  tilesSettled,
  vectorPdf,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-recent-ui-'));
const work = join(scratch, '单证');
mkdirSync(work);
const bill = join(work, '提单.pdf');
const packing = join(work, '箱单.pdf');
for (const path of [bill, packing]) {
  writeFileSync(
    path,
    vectorPdf({ width: 210, height: 297 }, ['0.8 0.8 0.8 rg 36 760 200 40 re f']),
  );
}

const { app, port } = await launchApp(appBin, [], { scratch });
let browser;
let page;
let cdp;

const shot = (name) => page.screenshot({ path: join(shots, `recent-ui-${name}.png`) });

/** 开着的文档名，按标签页的先后。 */
const documentNames = () =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documentOrder.map((id) => state.documents[id].snapshot.name);
  });

const waitDocuments = (names) =>
  waitFor(
    `开着的文档是 ${names.join('、') || '（没有）'}`,
    async () => JSON.stringify(await documentNames()) === JSON.stringify(names),
    20_000,
  );

/** 把文件拖进窗口、放在启动页上。 */
async function dropFile(path) {
  const box = await page.locator('.mg-start').boundingBox();
  assert.ok(box, '启动页在');
  const at = { x: box.x + box.width / 2, y: box.y + box.height - 40 };
  const drag = (type) =>
    cdp.send('Input.dispatchDragEvent', {
      type,
      x: at.x,
      y: at.y,
      data: { items: [], files: [path], dragOperationsMask: 1 },
    });
  await drag('dragEnter');
  await drag('dragOver');
  await page.locator('.mg-file-drop').waitFor({ timeout: 5_000 });
  await drag('drop');
}

/** 启动页列表的每一行：名字、文件夹、时间。 */
const startRows = () =>
  page
    .locator('.mg-start-row')
    .evaluateAll((rows) =>
      rows.map((row) =>
        ['.mg-start-name', '.mg-start-folder', '.mg-start-time'].map(
          (selector) => row.querySelector(selector)?.textContent ?? null,
        ),
      ),
    );

const startRow = (name) =>
  page.locator('.mg-start-row').filter({
    has: page.locator('.mg-start-name').getByText(name, { exact: true }),
  });

/** 关掉所有文档（新建的草稿有没保存的修改，直接关，不问）。 */
async function closeAll() {
  await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    for (const id of [...state.documentOrder]) state.closeDocument(id);
  });
  await waitDocuments([]);
  await waitFor(
    '主进程里也关干净了',
    async () => (await invokeTry(page, 'open_documents')).ok?.length === 0,
    10_000,
  );
  await page.locator('.mg-start').waitFor({ timeout: 10_000 });
}

/** 展开文件菜单，返回“最近打开的文档”那一项。 */
async function openRecentMenuItem() {
  await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
  return page.locator('.mg-menubar .mg-menu-item', {
    has: page.locator('.mg-menu-label', { hasText: '最近打开的文档' }),
  });
}

/** 组件面板里名字正好是 `name` 的按钮（用过的在“最近使用”里还有一个，取第一个）。 */
const component = (name) =>
  page
    .locator('.mg-comp-items li')
    .filter({ has: page.locator('.mg-comp-name', { hasText: new RegExp(`^${name}$`) }) })
    .first()
    .locator('button.mg-comp-item');

async function openNewDialog() {
  // 焦点在输入框里时快捷键归输入框
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Control+n');
  const dialog = page.locator('dialog.mg-new-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  return dialog;
}

try {
  ({ browser, page } = await connect(port));
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  cdp = await page.context().newCDPSession(page);
  const result = {};

  // 1. 不带文档启动：启动页两个按钮，没有列表
  const start = page.locator('.mg-start');
  await start.waitFor({ timeout: 10_000 });
  assert.deepEqual(await documentNames(), [], '不带文档启动');
  assert.deepEqual(await start.locator('.mg-start-actions button').allTextContents(), [
    '打开…',
    '新建…',
  ]);
  assert.match(await start.textContent(), /也可以把 PDF 拖进来/);
  assert.equal(await page.locator('.mg-start-recent').count(), 0, '还没有记录');
  await shot('empty');

  // 2. 拖进来打开，关掉，启动页列出它
  await dropFile(bill);
  await waitDocuments(['提单.pdf']);
  await tilesSettled(page, 1);
  await page.locator('.mg-doc-tab-close').click();
  await waitDocuments([]);
  await startRow('提单.pdf').waitFor({ timeout: 10_000 });
  const [row] = await startRows();
  assert.deepEqual(row.slice(0, 2), ['提单.pdf', work]);
  assert.match(row[2], /^\d\d:\d\d$/, `今天打开的只写时刻：${row[2]}`);
  assert.equal(await startRow('提单.pdf').locator('.mg-start-open').getAttribute('title'), bill);
  await shot('start');

  // 3. 点它打开
  await startRow('提单.pdf').locator('.mg-start-open').click();
  await waitDocuments(['提单.pdf']);
  await tilesSettled(page, 1);

  // 4. 文件菜单里有它
  const recentItem = await openRecentMenuItem();
  await waitFor('最近打开的文档读到了', async () => !(await recentItem.isDisabled()), 10_000);
  await recentItem.click();
  const menuLabels = await page.locator('.mg-recent-menu .mg-menu-label').allTextContents();
  assert.deepEqual(menuLabels, ['提单.pdf', '清空列表']);
  await shot('menu');
  await page.locator('.mg-status').click();
  await page.locator('.mg-menu-popup').waitFor({ state: 'detached', timeout: 5_000 });

  // 5. 放一个二维码、画一个矩形，组件面板“最近使用”跟着有
  await page.evaluate(() => window.__magpdf.controller().fitPage());
  await canvasIdle(page);
  await component('QR 码').click();
  const spot = await pageToScreen(page, 100, 200);
  await page.mouse.click(spot.x, spot.y);
  await editSettled(page, 1, '放二维码');
  await component('矩形').click();
  const from = await pageToScreen(page, 100, 320);
  const to = await pageToScreen(page, 300, 420);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  await editSettled(page, 2, '画矩形');
  const recentGroup = page.locator('.mg-comp-group').first();
  await waitFor(
    '“最近使用”是矩形、二维码',
    async () =>
      (await recentGroup.locator('summary').textContent())?.startsWith('最近使用') &&
      JSON.stringify(await recentGroup.locator('.mg-comp-name').allTextContents()) ===
        JSON.stringify(['矩形', 'QR 码']),
    10_000,
  );
  await shot('components');

  // 6. 从内置模板新建
  let dialog = await openNewDialog();
  await dialog.locator('label.mg-new-group', { hasText: '内置模板' }).click();
  const cards = dialog.locator('.mg-template-card');
  await waitFor('内置模板的卡片', async () => (await cards.count()) > 0, 30_000);
  const template = await cards.first().locator('.mg-template-card-name').textContent();
  await cards.first().click();
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 20_000 });
  await waitFor('从模板新建好了', async () => (await documentNames()).length === 2, 20_000);
  result.template = template;

  // 7. 再按 Ctrl+N：选在“最近使用”，第一张就是刚才那个模板，Enter 直接新建
  dialog = await openNewDialog();
  const recentRadio = dialog.getByRole('radio', { name: '最近使用', exact: true });
  await waitFor('选在“最近使用”', () => recentRadio.isChecked().catch(() => false), 30_000);
  assert.deepEqual(await dialog.locator('.mg-template-card-name').allTextContents(), [template]);
  await shot('new-dialog');
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'detached', timeout: 20_000 });
  await waitFor('又新建了一份', async () => (await documentNames()).length === 3, 20_000);

  // 8. 再打开一份，全关掉：启动页按打开的先后列两份
  await closeAll();
  await dropFile(packing);
  await waitDocuments(['箱单.pdf']);
  await closeAll();
  await waitFor('列出两份', async () => (await startRows()).length === 2, 10_000);
  assert.deepEqual(
    (await startRows()).map(([name]) => name),
    ['箱单.pdf', '提单.pdf'],
  );

  // 9. 文件删掉了：打开报错，那一条还在；在提示里点“从列表里去掉”
  for (let attempt = 0; ; attempt++) {
    try {
      // Node 24.11.1 的 rmSync 删不掉中文名的文件，也不报错
      unlinkSync(bill);
      break;
    } catch (error) {
      // 引擎刚关掉文档，文件可能还没放开
      if (attempt >= 40) throw error;
      await sleep(250);
    }
  }
  assert.equal(existsSync(bill), false, '文件删掉了');
  await startRow('提单.pdf').locator('.mg-start-open').click();
  const notice = page.locator('.mg-notice');
  await notice.waitFor({ timeout: 10_000 });
  const message = await notice.locator('.mg-notice-message').textContent();
  assert.match(message, /这个文件打不开：找不到这个文件/);
  assert.equal((await startRows()).length, 2, '打不开的那条留着');
  await shot('missing');
  await notice.getByRole('button', { name: '从列表里去掉', exact: true }).click();
  await notice.waitFor({ state: 'detached', timeout: 5_000 });
  await waitFor('去掉了', async () => (await startRows()).length === 1, 10_000);
  assert.deepEqual(
    (await startRows()).map(([name]) => name),
    ['箱单.pdf'],
  );

  // 10. 清空列表
  await start.getByRole('button', { name: '清空列表', exact: true }).click();
  await page.locator('.mg-start-recent').waitFor({ state: 'detached', timeout: 10_000 });
  const listed = await invokeTry(page, 'recent_documents');
  assert.deepEqual(listed.ok, [], `主进程里也清空了：${JSON.stringify(listed)}`);
  const emptied = await openRecentMenuItem();
  await sleep(500);
  assert.equal(await emptied.isDisabled(), true, '一条都没有时灰着');
  await page.locator('.mg-status').click();
  await shot('cleared');

  assert.deepEqual(problems, [], '页面里没有抛异常');
  console.log(JSON.stringify(result));
  console.log('最近使用（界面）：通过');
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await sleep(500);
  await cleanUp(scratch);
}
