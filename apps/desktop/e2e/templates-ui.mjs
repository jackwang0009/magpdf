/**
 * 端到端：模板管理的界面（方案 10.1、10.4，《交互设计》6.1、6.2、6.8）。主进程这一半另有 templates.mjs。弹系统对话框
 * 的几处（导出、导入、添加共享文件夹）用环境变量指定文件。
 *
 *   打开一份提单 → 文件 > 存储为模板… 存两份；同名再存一次，要勾“换掉原来的”才能存
 *   → 文件 > 管理模板…：右键“名称和分类…”改名换分类 → 按分类筛 → “编辑模板”（标签页标“模板”、提示条）
 *   → 转一页、保存（状态栏“模板「…」已更新”）→ 文件 > 从模板新建…（“我的模板”），新建出来是改过的样子
 *   → 模板库里导出 → 导入（导出的那份加一个坏文件）：打开“名称和分类”，坏文件列出原因
 *   → 偏好设置 > 模板：添加共享文件夹 → 存储为模板时“存到”选它，文件按分类放进子文件夹
 *   → 同事放进来的 PDF 在新建对话框的“共享模板”里读出缩略图 → 模板库里按 Delete 删掉（先确认），文件跟着删掉
 *   → 删掉“我的模板”里导进来的那一份。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/templates-ui.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/templates-ui-*.png。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  connect,
  isRunning,
  launchApp,
  repo,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const shot = (page, name) => page.screenshot({ path: join(shots, `templates-ui-${name}.png`) });

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-templates-ui-'));
const source = join(scratch, '提单.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), source);
const exported = join(scratch, '导出的箱唛.pdf');
const broken = join(scratch, '坏文件.pdf');
writeFileSync(broken, '这不是 PDF');
const shared = join(scratch, '公司模板');
mkdirSync(shared);

/** 状态栏上现在的话。 */
const statusText = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? '');
const waitStatus = (page, text) =>
  waitFor(`状态栏说“${text}”`, async () => (await statusText(page)).startsWith(text), 30_000);

/** 活动文档：名字、第一页尺寸、是不是模板。 */
const activeDocument = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    const [first] = doc.snapshot.pages;
    return {
      id: state.activeDocumentId,
      name: doc.snapshot.name,
      size: [Math.round(first.width), Math.round(first.height)],
      template: doc.template ?? null,
    };
  });

/** 对话框里名字正好是 `name` 的模板卡片。 */
const card = (dialog, name) =>
  dialog.locator('.mg-template-card').filter({
    has: dialog.page().locator('.mg-template-card-name').getByText(name, { exact: true }),
  });

const button = (dialog, name) => dialog.getByRole('button', { name, exact: true });

/** 菜单里开一个对话框，等它出来。 */
async function openFromMenu(page, label, selector) {
  await clickMenu(page, '文件', label);
  const dialog = page.locator(selector);
  await dialog.waitFor({ timeout: 15_000 });
  return dialog;
}

const openLibrary = (page) => openFromMenu(page, '管理模板…', 'dialog.mg-library-dialog');

async function closeDialog(page, dialog) {
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });
}

/**
 * 文件 > 存储为模板…。`folder` 是“存到”里选的名字（不给就不动）；`replace` 为真时应当出现“已经有…”，勾上
 * “换掉原来的”再存。
 */
async function storeTemplate(page, { name, category, folder, replace = false }) {
  const dialog = await openFromMenu(page, '存储为模板…', 'dialog[aria-label="存储为模板"]');
  if (folder !== undefined) {
    // “存到”的下拉框包在 label 里，按标签文字找会连选项一起算进去
    await dialog.locator('.mg-template-fields select').selectOption({ label: folder });
  }
  await dialog.getByLabel('名称', { exact: true }).fill(name);
  await dialog.getByLabel('分类', { exact: true }).fill(category);
  const save = button(dialog, '存入模板库');
  if (replace) {
    await dialog.getByText(`已经有「${name}」了`).waitFor({ timeout: 15_000 });
    assert.equal(await save.isDisabled(), true, '没勾“换掉原来的”不能存');
    await dialog.getByLabel('换掉原来的').check();
  }
  await save.click();
  await dialog.waitFor({ state: 'detached', timeout: 30_000 });
  await waitStatus(page, `已存储模板「${name}」`);
}

const { app, port } = await launchApp(appBin, [source], {
  scratch,
  env: {
    MAGPDF_TEMPLATE_EXPORT: exported,
    MAGPDF_TEMPLATE_IMPORT: [exported, broken].join('|'),
    MAGPDF_TEMPLATE_FOLDER: shared,
  },
});
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await tilesSettled(page, 1);
  const original = await activeDocument(page);
  assert.equal(original.template, null, '打开的是普通文档');
  const result = {};

  // 1. 存两份模板；同名同分类的再存一次要换掉
  await storeTemplate(page, { name: '发货单', category: '货代' });
  await storeTemplate(page, { name: '箱唛', category: '海运' });
  await storeTemplate(page, { name: '发货单', category: '货代', replace: true });

  // 2. 模板库：右键改名换分类，按分类筛
  let library = await openLibrary(page);
  await card(library, '发货单').waitFor();
  assert.equal(await library.locator('.mg-template-card').count(), 2);
  await card(library, '发货单').click({ button: 'right' });
  const menu = library.locator('[role="menu"]');
  await menu.waitFor();
  assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), [
    '从模板新建',
    '编辑模板',
    '名称和分类…',
    '导出…',
    '删除…',
  ]);
  await menu.getByRole('menuitem', { name: '名称和分类…', exact: true }).click();
  const naming = page.locator('dialog[aria-label="名称和分类"]');
  await naming.getByLabel('名称', { exact: true }).fill('发货单（空运）');
  await naming.getByLabel('分类', { exact: true }).fill('空运');
  await button(naming, '确定').click();
  await naming.waitFor({ state: 'detached', timeout: 15_000 });
  await card(library, '发货单（空运）').waitFor();
  const filter = library.getByLabel('分类', { exact: true });
  await filter.selectOption('空运');
  assert.equal(await library.locator('.mg-template-card').count(), 1);
  await filter.selectOption({ label: '全部分类' });
  assert.equal(await library.locator('.mg-template-card').count(), 2);
  await shot(page, 'library');

  // 3. 编辑模板：标签页标“模板”、提示条；转一页、保存
  await card(library, '发货单（空运）').click();
  await button(library, '编辑模板').click();
  await library.waitFor({ state: 'detached', timeout: 30_000 });
  await waitFor('模板打开了', async () => (await activeDocument(page)).template !== null, 30_000);
  const editing = await activeDocument(page);
  assert.deepEqual(editing.template, { name: '发货单（空运）', shared: false });
  assert.equal(editing.name, '发货单（空运）.pdf', '标题是模板名，不是 template.pdf');
  await page.locator('.mg-doc-tab.mg-on .mg-doc-tab-tag', { hasText: '模板' }).waitFor();
  await page
    .locator('.mg-template-banner', { hasText: '正在编辑模板「发货单（空运）」' })
    .waitFor();
  await tilesSettled(page, 1);
  await clickMenu(page, '页面', '顺时针旋转 90°');
  await waitFor(
    '页面转过来了',
    async () => (await activeDocument(page)).size[0] === editing.size[1],
    15_000,
  );
  await shot(page, 'editing');
  await page.keyboard.press('Control+s');
  await waitStatus(page, '模板「发货单（空运）」已更新');

  // 4. 从模板新建：改过的样子，是普通文档
  let dialog = await openFromMenu(page, '从模板新建…', 'dialog.mg-new-dialog');
  assert.equal(
    await dialog.getByRole('radio', { name: '我的模板', exact: true }).isChecked(),
    true,
    '“从模板新建…”选在“我的模板”',
  );
  await card(dialog, '发货单（空运）').click();
  await button(dialog, '新建').click();
  await dialog.waitFor({ state: 'detached', timeout: 30_000 });
  const created = await waitFor(
    '新建出来了',
    async () => {
      const doc = await activeDocument(page);
      return doc.id !== editing.id && doc;
    },
    30_000,
  );
  assert.deepEqual(created.size, [editing.size[1], editing.size[0]], '新建出来是转过的页');
  assert.equal(created.template, null);
  await tilesSettled(page, 1);

  // 5. 导出、再导入（还有一个坏文件）
  library = await openLibrary(page);
  await card(library, '箱唛').click();
  await button(library, '导出…').click();
  await waitStatus(page, '已导出模板');
  assert.ok(existsSync(exported), '导出的文件在');
  await button(library, '导入…').click();
  // 状态栏的话过几秒自己消失，先看它
  await waitStatus(page, '已导入 1 份模板');
  await naming.waitFor({ timeout: 30_000 });
  assert.equal(await naming.getByLabel('名称', { exact: true }).inputValue(), '导出的箱唛');
  await closeDialog(page, naming);
  const failures = library.locator('.mg-template-failures');
  assert.match(await failures.textContent(), /“坏文件\.pdf”/);
  assert.equal(
    await card(library, '导出的箱唛').getAttribute('aria-pressed'),
    'true',
    '导进来的那份选着',
  );
  await shot(page, 'imported');
  await closeDialog(page, library);

  // 6. 偏好设置里添加共享文件夹
  await page.keyboard.press('Control+k');
  const preferences = page.locator('dialog.mg-preferences-dialog');
  await preferences.waitFor();
  await preferences.getByRole('tab', { name: '模板', exact: true }).click();
  await button(preferences, '添加文件夹…').click();
  await preferences.locator('.mg-preferences-folder-name', { hasText: '公司模板' }).waitFor();
  assert.deepEqual(
    await preferences.evaluate((dialog) => ({
      overflow: dialog.scrollWidth - dialog.clientWidth,
      squeezed: dialog.querySelector('.mg-preferences-tabs').clientWidth < 110,
    })),
    { overflow: 0, squeezed: false },
    '路径再长也不出横向滚动条、不挤窄页签',
  );
  await shot(page, 'preferences');
  await button(preferences, '取消').click();
  await preferences.waitFor({ state: 'detached' });

  // 7. 存进共享文件夹：按分类放进子文件夹
  await storeTemplate(page, { name: '订舱单', category: '订舱', folder: '公司模板' });
  assert.ok(existsSync(join(shared, '订舱', '订舱单.pdf')), '共享文件夹里有这份文件');

  // 8. 同事放进来的文件：列出来、读出缩略图
  copyFileSync(source, join(shared, '同事的提单.pdf'));
  await page.keyboard.press('Control+n');
  dialog = page.locator('dialog.mg-new-dialog');
  await dialog.waitFor();
  await dialog.locator('label.mg-new-group', { hasText: '共享模板' }).click();
  await card(dialog, '同事的提单').locator('img').waitFor({ timeout: 60_000 });
  await card(dialog, '订舱单').locator('img').waitFor({ timeout: 60_000 });
  await shot(page, 'shared');
  await closeDialog(page, dialog);

  // 9. 模板库里按 Delete 删掉共享模板：先确认，文件跟着删掉
  library = await openLibrary(page);
  await library.locator('label.mg-new-group', { hasText: '共享模板' }).click();
  await card(library, '同事的提单').locator('img').waitFor({ timeout: 60_000 });
  await card(library, '同事的提单').click();
  await page.keyboard.press('Delete');
  const confirm = page.locator('dialog[aria-label="删除模板"]');
  await confirm.getByText('共享文件夹里的文件会一起删掉，别的同事也用不到它了。').waitFor();
  await button(confirm, '删除').click();
  await confirm.waitFor({ state: 'detached', timeout: 15_000 });
  await card(library, '同事的提单').waitFor({ state: 'detached' });
  assert.equal(existsSync(join(shared, '同事的提单.pdf')), false, '文件删掉了');

  // 10. 删掉导进来的那一份
  await library.locator('label.mg-new-group', { hasText: '我的模板' }).click();
  await card(library, '导出的箱唛').click();
  await button(library, '删除…').click();
  await confirm.getByText('删掉之后找不回来。已经从它新建的文档不受影响。').waitFor();
  await button(confirm, '删除').click();
  await card(library, '导出的箱唛').waitFor({ state: 'detached', timeout: 15_000 });
  result.templates = await library.locator('.mg-template-card-name').allTextContents();
  assert.deepEqual([...result.templates].sort(), ['发货单（空运）', '箱唛'].sort());
  await closeDialog(page, library);

  assert.deepEqual(problems, [], '页面里没有抛异常');
  console.log(JSON.stringify(result));
  console.log('模板管理界面：通过');
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await new Promise((done) => setTimeout(done, 200));
  await cleanUp(scratch);
}
