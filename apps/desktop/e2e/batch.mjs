/**
 * 序号和按序号批量生成（方案 11.7，《交互设计》6.5）：用提单样本做模板，走一遍：
 *   放一个序号组件，总数改成 5 → 放一个 Code 128，内容写 BOX{n}（编辑时显示 BOX1）
 *   → 文件 > 批量生成…：默认值取序号组件的参数，预览 1、2、3 和 5 → 生成：任务进程做完，新文档 5 页自动打开，
 *     第 1 页的条码是 BOX1、序号的预览是 1
 *   → 回到模板，生成 1000 张，记下用了多久（方案 11.7：100×150 mm 的标签 1000 张 30 秒以内；样本的页面是
 *     106×155 mm）
 *   → 再生成 10000 张，做到一半在状态栏点“取消”：不留下新文档。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/batch.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_PDF       模板，默认 tests/corpus/synthetic/freight-bl-composite.pdf
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  editSettled,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const pdf = resolve(
  process.env.MAGPDF_E2E_PDF ?? join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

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

/** 选中的那一个对象，是置入的组件时返回它。 */
function selectedComponent(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    if (doc.selection.length !== 1) return null;
    const object = doc.snapshot.pages[0].objects.find((o) => o.id === doc.selection[0]);
    return object?.component ? { id: object.id, name: object.name, ...object.component } : null;
  });
}

/** 在组件面板里点一下，再点页面上的 (x, y)，等到第 `version` 版、新组件被选中。 */
async function place(page, label, kind, x, y, version) {
  await page.locator('.mg-comp-item:not([disabled])', { hasText: label }).first().click();
  const at = await onPage(page, x, y);
  await page.mouse.click(at.x, at.y);
  await editSettled(page, version, `置入${label}`);
  return waitFor(
    `新放的${label}被选中`,
    async () => {
      const found = await selectedComponent(page);
      return found?.kind === kind ? found : null;
    },
    5_000,
  );
}

/** 属性面板里改一个参数（回车生效），等到第 `version` 版。 */
async function setParam(page, id, value, version, what) {
  const input = page.locator(`#${id}`);
  await input.fill(value);
  await input.press('Enter');
  await editSettled(page, version, what);
}

/** 打开的文档：名字和页数。 */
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

async function openBatchDialog(page) {
  await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: '批量生成…' }),
    })
    .click();
  const dialog = page.locator('.mg-batch-dialog');
  await dialog.locator('tbody tr').first().waitFor({ timeout: 10_000 });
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

/** 等对话框按填的数查完，“生成”能点了，点下去。 */
async function generate(page, dialog) {
  const button = dialog.locator('button[type="submit"]');
  await waitFor('“生成”能点了', () => button.isEnabled(), 10_000);
  await button.click();
  try {
    await page.locator('.mg-batch-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  } catch (error) {
    const text = await dialog.locator('.mg-template-error').allTextContents();
    throw new Error(`点了“生成”对话框没关：${JSON.stringify(text)}`, { cause: error });
  }
}

const { app, port, scratch } = await launchApp(appBin, [pdf]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  const [template] = await documents(page);

  // 1. 序号：默认 C/NO. {n}/{N}，总数改成 5
  const serial = await place(page, '序号', 'serial', 60, 80, 1);
  assert.equal(serial.values.content, 'C/NO. {n}/{N}');
  assert.equal(serial.name, '序号 · C/NO. 1/1');
  await setParam(page, 'mg-comp-extra-total', '5', 2, '序号总数改成 5');
  assert.equal((await selectedComponent(page)).name, '序号 · C/NO. 1/5');

  // 2. Code 128 写 BOX{n}：编辑时按预览序号显示
  await place(page, 'Code 128', 'code128', 60, 140, 3);
  await setParam(page, 'mg-comp-content', 'BOX{n}', 4, '条码内容改成 BOX{n}');
  const barcode = await selectedComponent(page);
  assert.equal(barcode.values.content, 'BOX{n}');
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-template.png') });

  // 3. 批量生成 5 张：默认值取序号组件，预览前 3 张和最后一张
  let dialog = await openBatchDialog(page);
  // 模板里没写 {列名}：停在“按序号”
  assert.equal(await dialog.locator('[role="tab"][aria-selected="true"]').textContent(), '按序号');
  assert.equal(await dialog.locator('input').nth(0).inputValue(), '5');
  assert.deepEqual(await previewRows(dialog), [
    '1 | C/NO. 1/5 | BOX1',
    '2 | C/NO. 2/5 | BOX2',
    '3 | C/NO. 3/5 | BOX3',
    '…',
    '5 | C/NO. 5/5 | BOX5',
  ]);
  await page.screenshot({ path: join(shots, 'batch-dialog.png') });
  await generate(page, dialog);
  const five = await waitFor(
    '生成的 5 页新文档打开了',
    async () => (await documents(page)).find((doc) => doc.id !== template.id && doc.pages === 5),
    30_000,
  );
  assert.equal(
    await page.evaluate(() => window.__magpdf.store.getState().activeDocumentId),
    five.id,
  );
  await tilesSettled(page, 1);
  const firstLabel = await waitFor(
    '新文档第 1 页的组件',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        const components = state.documents[state.activeDocumentId].snapshot.pages[0].objects
          .map((o) => o.component)
          .filter(Boolean);
        return components.length === 2 ? components : null;
      }),
    10_000,
  );
  const labelOf = (kind) => firstLabel.find((c) => c.kind === kind).values;
  assert.equal(labelOf('code128').content, 'BOX1');
  assert.equal(labelOf('serial').content, 'C/NO. {n}/{N}');
  assert.deepEqual(
    { preview: labelOf('serial').extra.preview, total: labelOf('serial').extra.total },
    { preview: 1, total: 5 },
  );
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'batch-result.png') });

  // 4. 回到模板，生成 1000 张，计时
  await page.locator('.mg-doc-tab-title', { hasText: template.name }).click();
  dialog = await openBatchDialog(page);
  await dialog.locator('input').nth(0).fill('1000');
  await waitFor(
    '预览按 1000 张查完',
    async () => (await previewRows(dialog)).at(-1)?.startsWith('1000 |'),
    10_000,
  );
  const started = Date.now();
  await generate(page, dialog);
  await waitFor(
    '生成的 1000 页新文档打开了',
    async () => (await documents(page)).some((doc) => doc.pages === 1000),
    120_000,
    100,
  );
  const thousandMs = Date.now() - started;
  assert.ok(thousandMs < 30_000, `1000 张用了 ${thousandMs} ms`);

  // 5. 生成 10000 张，做到一半取消：不留下新文档
  await page.locator('.mg-doc-tab-title', { hasText: template.name }).click();
  const before = (await documents(page)).length;
  dialog = await openBatchDialog(page);
  await dialog.locator('input').nth(0).fill('10000');
  await waitFor(
    '预览按 10000 张查完',
    async () => (await previewRows(dialog)).at(-1)?.startsWith('10000 |'),
    20_000,
  );
  await generate(page, dialog);
  const progress = page.locator('.mg-status-batch');
  await waitFor(
    '状态栏上有进度',
    () => page.evaluate(() => (window.__magpdf.store.getState().runningJob?.done ?? 0) > 0),
    30_000,
  );
  const shown = await progress.textContent();
  await progress.locator('button').click();
  await waitFor(
    '取消之后进度没了',
    () => page.evaluate(() => window.__magpdf.store.getState().runningJob === null),
    10_000,
  );
  assert.equal(
    await page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text),
    '已取消批量生成',
  );
  await sleep(500);
  assert.equal((await documents(page)).length, before, '取消了不留下新文档');

  console.log(
    JSON.stringify({
      template: template.name,
      generated: five.pages,
      firstLabel: labelOf('code128').content,
      thousandMs,
      cancelledAt: shown,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
}
