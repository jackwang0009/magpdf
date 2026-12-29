/**
 * 按表格批量生成（方案 11.7，《交互设计》6.5）：拿两页空白的 100×100 mm 标签做模板，走一遍：
 *   放一个文本（内容写 PO: {po号} TO {目的港}）、一个 Code 128（{箱号}）、一个序号组件
 *   → 文件 > 批量生成…：停在“按表格”，没选表格时“生成”灰着、停上去说先选表格
 *   → 选表格（现造的 xlsx）：列的勾、总数、预览；件数选“件数”列、换成每行重新编号 → 生成：新文档 12 页，
 *     逐页读字核对
 *   → 文件 > 打印…（只开对话框看条码检查，不打）：生成的文档不提模板；模板的清单里有“第 1 页是还没换内容的模板”，
 *     点“打印”先问一句，点“返回”。这台机器上没有 Microsoft Print to PDF 时跳过这一步
 *   → 回到模板：记着上次的表格和选项；把表格文件换成 GBK 编码的 csv（有一行箱号是中文），点“重新读取”：问题列出
 *     行号，“生成”灰着说原因 → 勾“跳过有问题的行” → 生成：少了那一行
 *   → 模板里加一个表格里没有的列名：标红、不能生成
 *   → 把一份 PDF 当表格选：说得出原因
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/batch-table.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 表格用环境变量 `MAGPDF_TABLE_FILE` 指给主进程（“选择表格…”不弹系统对话框，直接用它），内容在步骤之间改写。
 * `MAGPDF_PRINT_OUTPUT` 指到临时目录里（万一打出去了也不弹“另存为”），脚本最后核对它没有生成。
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/batch-table-*.png。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  clickMenu,
  connect,
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  vectorPdf,
  waitFor,
  watchStatus,
} from './harness.mjs';
import { gbkCsv, xlsx } from './xlsx-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const HEADER = ['PO 号', '箱号', '件数', '目的港'];
const PACKING = [
  ['PO-1001', 'BX001', 2, '汉堡'],
  ['PO-1002', 'BX002', 3, '鹿特丹'],
  ['PO-1003', 'BX003', 1, '汉堡'],
];
/** 第 2 条（表格里第 3 行）的箱号是中文，Code 128 编不出来；最后一行是合计，不算数据 */
const WITH_PROBLEM = [
  ['PO号', '箱号', '件数', '目的港'],
  ['PO-2001', 'BX101', '2', '汉堡'],
  ['PO-2002', '箱三', '3', '鹿特丹'],
  ['PO-2003', 'BX103', '1', '汉堡'],
  ['合计', '', '6', ''],
];
const TEXT = 'PO: {po号} TO {目的港}';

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

/** 第 1 页上的组件：编号、种类、参数、包围盒。 */
function components(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[0].objects
      .filter((o) => o.component)
      .map((o) => ({ id: o.id, bbox: o.bbox, ...o.component }));
  });
}

/** 在组件面板里点一下，再点页面上的 (x, y)，等新组件放好、被选中。 */
async function place(page, label, kind, x, y) {
  const { version } = await documentState(page);
  await page.locator('.mg-comp-item:not([disabled])', { hasText: label }).first().click();
  const at = await onPage(page, x, y);
  await page.mouse.click(at.x, at.y);
  await editSettled(page, version + 1, `置入${label}`);
  await waitFor(
    `新放的${label}被选中`,
    async () => {
      const { selection } = await documentState(page);
      const found = (await components(page)).find((entry) => entry.id === selection[0]);
      return found?.kind === kind;
    },
    5_000,
  );
}

/** 点选第 1 页上这种组件，在属性面板里把内容改成 `content`。文本是多行框（Ctrl+Enter 生效），别的 Enter。 */
async function setContent(page, kind, content) {
  const found = (await components(page)).find((entry) => entry.kind === kind);
  assert.ok(found, `第 1 页上有 ${kind}`);
  const at = await onPage(
    page,
    found.bbox.x + found.bbox.width / 2,
    found.bbox.y + found.bbox.height / 2,
  );
  await page.mouse.click(at.x, at.y);
  await waitFor(
    `选中了 ${kind}`,
    async () => {
      const { selection } = await documentState(page);
      return selection.length === 1 && selection[0] === found.id;
    },
    5_000,
  );
  const { version } = await documentState(page);
  const field = page.locator('#mg-comp-content');
  await field.fill(content);
  await field.press(kind === 'text' ? 'Control+Enter' : 'Enter');
  await editSettled(page, version + 1, `把 ${kind} 的内容改成 ${content}`);
}

function documents(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documentOrder.map((id) => ({
      id,
      name: state.documents[id].snapshot.name,
      pages: state.documents[id].snapshot.pages.length,
    }));
  });
}

/** 文件 > 批量生成…，等它停在 `tab` 那一页。 */
async function openBatchDialog(page, tab) {
  await clickMenu(page, '文件', '批量生成…');
  const dialog = page.locator('.mg-batch-dialog');
  await dialog
    .locator('[role="tab"][aria-selected="true"]', { hasText: tab })
    .waitFor({ timeout: 10_000 });
  return dialog;
}

/** 预览表格的各行，单元格用 | 隔开。 */
function previewRows(dialog) {
  return dialog
    .locator('tbody tr')
    .evaluateAll((rows) =>
      rows.map((row) => [...row.children].map((cell) => cell.textContent).join(' | ')),
    );
}

/** 等检查完，底下那一句总数是 `expected`；等不到时报错里带上对话框里写着的字。 */
async function totalIs(dialog, expected) {
  try {
    await waitFor(
      `总数是“${expected}”`,
      async () =>
        (await dialog.locator('.mg-batch-status').count()) === 0 &&
        (await dialog.locator('.mg-batch-total').allTextContents()).join('') === expected,
      15_000,
    );
  } catch (error) {
    const shown = await dialog.textContent();
    throw new Error(`${error.message}；对话框里写着：${shown}`, { cause: error });
  }
}

/** “生成”灰着时停上去说的话；能点是 null。 */
async function blocked(dialog) {
  const button = dialog.locator('button[type="submit"]');
  return (await button.isDisabled()) ? await button.getAttribute('title') : null;
}

/** 点“生成”，等对话框关掉、有 `pages` 页的新文档打开。 */
async function generate(page, dialog, pages) {
  const known = new Set((await documents(page)).map((doc) => doc.id));
  await dialog.locator('button[type="submit"]').click();
  try {
    await page.locator('.mg-batch-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  } catch (error) {
    const text = await dialog.locator('.mg-template-error').allTextContents();
    throw new Error(`点了“生成”对话框没关：${JSON.stringify(text)}`, { cause: error });
  }
  const made = await waitFor(
    `生成的 ${pages} 页新文档打开了`,
    async () => (await documents(page)).find((doc) => !known.has(doc.id)),
    60_000,
  );
  assert.equal(made.pages, pages, `新文档的页数`);
  await tilesSettled(page, 1);
  return made;
}

const PRINTER = 'Microsoft Print to PDF';

/** 关掉打印对话框（点“取消”）。 */
async function closePrint(page, dialog) {
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.locator('.mg-print-dialog').waitFor({ state: 'detached', timeout: 5_000 });
}

/** 文件 > 打印…，选 Microsoft Print to PDF，等条码检查查完；这台机器上没有这个打印机时关掉对话框、得到 null。 */
async function openPrintCheck(page) {
  await clickMenu(page, '文件', '打印…');
  const dialog = page.locator('.mg-print-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  const select = dialog.locator('select').first();
  await waitFor('打印机列表有了', async () => (await select.locator('option').count()) > 0, 10_000);
  const names = await select.locator('option').allTextContents();
  if (!names.some((name) => name.includes(PRINTER))) {
    await closePrint(page, dialog);
    return null;
  }
  await select.selectOption(PRINTER);
  await waitFor(
    '打印机的设置读出来了',
    async () =>
      (await dialog.locator('.mg-print-note').allTextContents()).join('').includes('存成文件'),
    10_000,
  );
  await waitFor(
    '条码检查查完了',
    async () => (await dialog.locator('.mg-print-check[aria-busy="false"]').count()) === 1,
    60_000,
  );
  return dialog;
}

/**
 * 打印前提醒“这一页是模板”（《交互设计》6.3）：刚生成的文档（当前的）不提；模板 `name` 的清单里有这一项，点“打印”
 * 先问一句。只看不打。
 */
async function checkPrintReminder(page, name) {
  let dialog = await openPrintCheck(page);
  if (!dialog) return `跳过：没有 ${PRINTER}`;
  const made = await dialog.locator('.mg-print-check').textContent();
  assert.ok(!made.includes('模板'), made);
  await closePrint(page, dialog);

  await page.locator('.mg-doc-tab-title', { hasText: name }).click();
  await canvasIdle(page);
  dialog = await openPrintCheck(page);
  const row = dialog.locator('.mg-barcode-issue', { hasText: '第 1 页是还没换内容的模板' });
  await row.waitFor({ timeout: 5_000 });
  const text = await row.textContent();
  for (const part of ['{箱号}', '{po号}', '还没换成表格里的内容', '批量生成']) {
    assert.ok(text.includes(part), `${text} 里有 ${part}`);
  }
  await row.click();
  assert.equal(await row.getAttribute('aria-current'), 'true');
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-table-print-template.png') });
  // 点“打印”：先问一句，话里带上这一项；点“返回”，不打
  await dialog.locator('button[type="submit"]').click();
  const confirm = dialog.locator('.mg-print-confirm');
  await confirm.waitFor({ timeout: 5_000 });
  const asked = await confirm.textContent();
  assert.ok(asked.includes('有 1 页是还没换内容的模板'), asked);
  await confirm.getByRole('button', { name: '返回' }).click();
  await confirm.waitFor({ state: 'detached', timeout: 5_000 });
  await closePrint(page, dialog);
  return { made, template: text, asked };
}

/** 引擎里活动文档各页读得出来的字。 */
async function pageTexts(page) {
  const doc = await engineDoc(page);
  const texts = [];
  for (const pageId of doc.pageIds) {
    const found = await engineRequest(page, 'text.page', { docId: doc.docId, pageId });
    texts.push(found.text);
  }
  return texts;
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const table = join(scratch, '装箱单.xlsx');
writeFileSync(table, xlsx('装箱单', [HEADER, ...PACKING]));
const template = join(scratch, '标签.pdf');
// 两页 100×100 mm，各画一个框
const frame = '0.5 w 10 10 263 263 re S';
writeFileSync(
  template,
  Buffer.from(vectorPdf({ width: 100, height: 100 }, [frame, frame]), 'latin1'),
);

const printed = join(scratch, '不该打出来.pdf');
const { app, port } = await launchApp(appBin, [template], {
  scratch,
  env: { MAGPDF_TABLE_FILE: table, MAGPDF_PRINT_OUTPUT: printed },
});
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  const [source] = await documents(page);
  const statuses = await watchStatus(page);

  // 1. 放三个组件
  await place(page, '文本', 'text', 100, 40);
  await setContent(page, 'text', TEXT);
  await place(page, 'Code 128', 'code128', 30, 90);
  await setContent(page, 'code128', '{箱号}');
  // 属性面板说到时换成什么
  await page
    .locator('.mg-props-hint', { hasText: '批量生成时，{箱号} 换成表格里这一列的内容' })
    .waitFor({ timeout: 5_000 });
  await place(page, '序号', 'serial', 30, 180);
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-table-template.png') });

  // 2. 停在“按表格”；按序号生成不了
  let dialog = await openBatchDialog(page, '按表格');
  assert.equal(await blocked(dialog), '先选择表格');
  await dialog.getByRole('tab', { name: '按序号' }).click();
  await waitFor(
    '按序号说要按表格生成',
    async () => (await blocked(dialog))?.includes('按表格'),
    10_000,
  );
  await dialog.getByRole('tab', { name: '按表格' }).click();

  // 3. 选表格
  await dialog.getByRole('button', { name: '选择表格…' }).click();
  await totalIs(dialog, '共 3 行，生成 3 张（每张 2 页，共 6 页）');
  assert.equal(await dialog.locator('.mg-batch-file-name').textContent(), '装箱单.xlsx');
  assert.deepEqual(await dialog.locator('.mg-batch-columns li').allTextContents(), HEADER);
  assert.deepEqual(await dialog.locator('.mg-batch-columns li.mg-batch-used').allTextContents(), [
    'PO 号',
    '箱号',
    '目的港',
  ]);
  let rows = await previewRows(dialog);
  assert.equal(rows.length, 3);
  for (const part of ['2 | 1 |', 'PO: PO-1001 TO 汉堡', 'BX001', 'C/NO. 1/3']) {
    assert.ok(rows[0].includes(part), `预览第一行 ${rows[0]} 里有 ${part}`);
  }
  assert.equal(await blocked(dialog), null);

  // 4. 件数列、每行重新编号
  const quantity = dialog.locator('label', { hasText: '件数' }).locator('select');
  await quantity.selectOption({ label: '件数（C 列）' });
  await totalIs(dialog, '共 3 行，生成 6 张（每张 2 页，共 12 页）');
  await dialog.getByRole('radio', { name: '每行重新编号' }).click();
  await waitFor(
    '每行重新编号',
    async () => (await previewRows(dialog)).at(-1)?.startsWith('4 | 1 |'),
    10_000,
  );
  rows = await previewRows(dialog);
  assert.deepEqual(
    rows.map((row) => row.split(' | ').slice(0, 2).join(' | ')),
    ['2 | 1', '2 | 2', '3 | 1', '…', '4 | 1'],
  );
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-table-dialog.png') });
  const twelve = await generate(page, dialog, 12);
  await waitFor(
    '状态栏说做完了',
    async () => (await statuses()).some((entry) => entry.text === '批量生成完成，共 12 页'),
    10_000,
  );
  // 第 k 张在第 2k、2k+1 页（从 0 数）：第 2 张是第 2 行第 2 件，第 3 张是第 3 行第 1 件，最后是第 4 行
  const texts = await pageTexts(page);
  for (const [index, parts] of [
    [0, ['PO: PO-1001 TO 汉堡', 'C/NO. 1/2']],
    [2, ['PO: PO-1001 TO 汉堡', 'C/NO. 2/2']],
    [4, ['PO: PO-1002 TO 鹿特丹', 'C/NO. 1/3']],
    [10, ['PO: PO-1003 TO 汉堡', 'C/NO. 1/1']],
  ]) {
    for (const part of parts) {
      assert.ok(
        texts[index].includes(part),
        `第 ${index + 1} 页 ${JSON.stringify(texts[index])} 里有 ${part}`,
      );
    }
  }
  const firstCode = (await components(page)).find((entry) => entry.kind === 'code128');
  assert.equal(firstCode?.values.content, 'BX001');
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-table-result.png') });

  // 4b. 打印前提醒“这一页是模板”
  const reminder = await checkPrintReminder(page, source.name);

  // 5. 回到模板：记着表格和选项。表格换成有一行编不出来的 csv，重新读取
  await page.locator('.mg-doc-tab-title', { hasText: source.name }).click();
  await canvasIdle(page);
  dialog = await openBatchDialog(page, '按表格');
  await totalIs(dialog, '共 3 行，生成 6 张（每张 2 页，共 12 页）');
  assert.equal(await quantity.inputValue(), 'C');
  writeFileSync(table, gbkCsv(WITH_PROBLEM));
  await dialog.getByRole('button', { name: '重新读取' }).click();
  await waitFor(
    '问题列出来了',
    async () => (await dialog.locator('.mg-batch-problems li').count()) === 1,
    10_000,
  );
  const problem = await dialog.locator('.mg-batch-problems li').textContent();
  assert.match(problem, /^第 3 行 · .*Code 128.*：.*（填进去是“箱三”）$/, problem);
  // 合计那一行不算数据：不是问题（箱号是空的），不占张数，底下提醒一句
  assert.deepEqual(await dialog.locator('.mg-batch-notes li').allTextContents(), [
    '第 5 行是合计行，没有算进来',
  ]);
  await waitFor(
    '“生成”灰着说原因',
    async () =>
      (await blocked(dialog)) === '有 1 处问题：改好表格后点“重新读取”，或者勾选“跳过有问题的行”',
    10_000,
  );
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-table-problem.png') });
  await dialog.locator('.mg-batch-skip input').check();
  await totalIs(dialog, '共 2 行，生成 3 张（每张 2 页，共 6 页），跳过 1 行（3 张）');
  assert.equal(await blocked(dialog), null);
  const six = await generate(page, dialog, 6);
  const kept = (await pageTexts(page)).join('\n');
  assert.ok(kept.includes('PO-2001') && kept.includes('PO-2003'), kept);
  assert.ok(!kept.includes('PO-2002'), '跳过的那一行不在');

  // 6. 模板里写一个表格里没有的列名
  await page.locator('.mg-doc-tab-title', { hasText: source.name }).click();
  await canvasIdle(page);
  await setContent(page, 'text', `${TEXT} {船名}`);
  dialog = await openBatchDialog(page, '按表格');
  await dialog.locator('.mg-batch-missing', { hasText: '{船名}' }).waitFor({ timeout: 10_000 });
  await waitFor('缺列时不能生成', async () => (await blocked(dialog))?.includes('{船名}'), 10_000);
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-table-missing.png') });

  // 7. 把一份 PDF 当表格选
  writeFileSync(table, Buffer.from(vectorPdf({ width: 10, height: 10 }, ['']), 'latin1'));
  await dialog.getByRole('button', { name: '选择表格…' }).click();
  const reason = await waitFor(
    '说读不了的原因',
    async () =>
      (await dialog.locator('.mg-template-error').allTextContents()).find((text) =>
        text.includes('PDF'),
      ),
    10_000,
  );
  assert.equal(await blocked(dialog), reason);
  assert.equal(await dialog.getByRole('button', { name: '重新读取' }).count(), 0);
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-table-unreadable.png') });
  await dialog.getByRole('button', { name: '取消' }).click();
  await page.locator('.mg-batch-dialog').waitFor({ state: 'detached', timeout: 5_000 });
  assert.ok(!existsSync(printed), '整个过程没有打印');

  console.log(
    JSON.stringify({
      template: source.name,
      generated: [twelve.pages, six.pages],
      reminder,
      problem,
      unreadable: reason,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
}
