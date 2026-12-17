/**
 * 覆盖画布上双击原位改字和属性面板改字。引擎按方案 5.2 生成新的文字对象，保留原对象的编号。
 *
 * 用 color-devicergb.pdf：文字是不嵌入的 Helvetica。走一遍：
 *   双击文字 → 原位编辑后按 Esc 放弃 → 属性面板改成英文，原字体写得出
 *   → 双击原位整行改成中文，缺的“提单号”换成系统字体、数字仍是 Helvetica，状态栏说缺哪几个字、用了什么字体
 *     → 撤销两步，回到原文
 *   → 历史记录面板里两步“改字”划掉了，点最上面那条一次重做两步，又是中文。
 *   → 保存后再原位改字，直接点标签页关闭，等到保存提示后仍可取消关闭。
 * 整行改字之后一行可能是好几个对象（换了字体的字另成一个对象），选中的是这一行的全部对象，属性面板读不出单个文字，
 * 所以改过的那几处是问引擎整行读出来是什么（`text.line`），再核对选中的是这一行的全部对象。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/text.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs';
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
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-text-e2e-'));
const pdf = join(scratch, 'color-devicergb.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/color-devicergb.pdf'), pdf);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 第 1 页上第一段点得中的文字：编号、包围盒（页面坐标，pt）、中心在窗口里的位置、截图用的区域。 */
function firstText(page, objectId = null) {
  return page.evaluate((objectId) => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    const controller = window.__magpdf.controller();
    const view = controller.view;
    const scale = (view.zoom * 96) / 72;
    const pageRect = controller.pageLayout.pageRect(0);
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    const objects = doc.snapshot.pages[0].objects;
    const contains = (box, x, y) =>
      x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
    for (let i = 0; i < objects.length; i++) {
      const { id, type, bbox, pickable } = objects[i];
      if (objectId && id !== objectId) continue;
      if (type !== 'text' || pickable === false || bbox.width * scale < 5) continue;
      const [cx, cy] = [bbox.x + bbox.width / 2, bbox.y + bbox.height / 2];
      if (objects.slice(i + 1).some((above) => contains(above.bbox, cx, cy))) continue;
      const toScreen = (x, y) => ({
        x: canvas.left + (pageRect.x + x - view.x) * scale,
        y: canvas.top + (pageRect.y + y - view.y) * scale,
      });
      const corner = toScreen(bbox.x - 4, bbox.y - 4);
      return {
        id,
        bbox,
        center: toScreen(cx, cy),
        // 新文字可能比原来的宽：往右多截一些
        clip: {
          x: corner.x,
          y: corner.y,
          width: (bbox.width * 2 + 8) * scale,
          height: (bbox.height + 8) * scale,
        },
      };
    }
    return null;
  }, objectId);
}

const statusMessage = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);

/** 属性面板里的文字输入框读到了 `content`（文档改了之后面板重新读一遍）。 */
async function panelShows(page, content, what) {
  const input = page.locator('#mg-text-content');
  await waitFor(what, async () => (await input.inputValue().catch(() => null)) === content, 5_000);
}

/**
 * 引擎里 `id` 所在的整行现在读出来是 `content`；返回这一行的全部对象（界面上的编号）。
 * 整行改字之后一行可能是好几个对象，属性面板只读得出选中的那一个，所以问引擎读整行。
 */
async function lineShows(page, doc, id, content, what) {
  const read = () =>
    engineRequest(page, 'text.line', { docId: doc.docId, id: Number(id.split('-')[1]) });
  await waitFor(what, async () => (await read()).text === content, 5_000);
  return (await read()).ids.map((n) => `p0-${n}`);
}

const { app, port } = await launchApp(appBin, [pdf], { scratch });
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  const before = await documentState(page);
  assert.equal(before.version, 0);
  const doc = await engineDoc(page);

  // 1. 点文字：属性面板读出原文、字体
  const target = await firstText(page);
  assert.ok(target, '第 1 页上没有点得中的文字');
  await page.mouse.click(target.center.x, target.center.y);
  await waitFor(
    '文字被选中',
    async () => (await documentState(page)).selection.join() === target.id,
    3_000,
  );
  const input = page.locator('#mg-text-content');
  await input.waitFor({ timeout: 5_000 });
  await waitFor('读出原文', async () => (await input.inputValue()).length > 0, 5_000);
  const original = await input.inputValue();
  const panel = page.locator('.mg-panel', { has: input });
  assert.match(await panel.textContent(), /Helvetica/);
  const inline = page.locator('.mg-canvas-text-edit');
  await page.mouse.dblclick(target.center.x, target.center.y);
  await inline.waitFor({ timeout: 5_000 });
  assert.equal(await inline.inputValue(), original);
  await inline.fill('Cancelled');
  await inline.press('Escape');
  assert.equal(await inline.count(), 0);
  assert.equal((await documentState(page)).version, before.version);
  await parkMouse(page);
  const shotBefore = await page.screenshot({ clip: target.clip });

  // 2. 改成英文：原字体写得出，不提示换字体；编号不变，画面变了
  await input.fill('MagPDF 123');
  await input.press('Enter');
  await editSettled(page, 1, '改成英文');
  await panelShows(page, 'MagPDF 123', '面板读到新文字');
  assert.equal(await statusMessage(page), null, '原字体写得出时不提示');
  assert.deepEqual((await documentState(page)).selection, [target.id], '改字不换编号');
  await parkMouse(page);
  await tilesSettled(page, 1);
  const shotEnglish = await page.screenshot({ clip: target.clip });
  assert.ok(!shotEnglish.equals(shotBefore), '画面上的文字变了');
  await page.screenshot({ path: join(shots, 'text-english.png') });

  // 3. 在画布上原位改成中文：换成系统字体，状态栏提示
  const edited = await firstText(page, target.id);
  assert.ok(edited, '改成英文的文字应该还可以点中');
  await page.mouse.dblclick(edited.center.x, edited.center.y);
  await inline.waitFor({ timeout: 5_000 });
  assert.equal(await inline.inputValue(), 'MagPDF 123');
  await inline.fill('提单号 0042');
  await page.screenshot({ path: join(shots, 'text-inline.png') });
  await inline.press('Control+Enter');
  await editSettled(page, 2, '改成中文');
  const lineIds = await lineShows(page, doc, target.id, '提单号 0042', '整行读到中文');
  assert.equal(lineIds[0], target.id, '原来的编号留给整行的第一个对象');
  assert.ok(lineIds.length >= 2, `汉字和数字不是同一种字体，分成了两个对象：${lineIds}`);
  assert.deepEqual((await documentState(page)).selection, lineIds, '选中这一行的全部对象');
  const notice = await waitFor('状态栏提示换了字体', () => statusMessage(page), 3_000);
  assert.match(notice, /^字体已替换：原字体缺少“提单号”，这些字用了\S+/);
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, 'text-chinese.png') });

  // 4. 撤销两步：回到原文（点画布让输入框交出焦点再按 Ctrl+Z）
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  for (let version = 3; version <= 4; version++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, version, `第 ${version - 2} 次撤销`);
  }
  await page.mouse.click(target.center.x, target.center.y);
  await panelShows(page, original, '撤销之后面板读到原文');
  assert.equal((await documentState(page)).objects, before.objects);

  // 5. 历史记录面板：两步“改字”都撤销了（划掉），现在在“打开文档”；点最上面那条，一次重做两步
  await page.locator('.dv-tab', { hasText: '历史记录' }).click();
  const steps = page.locator('.mg-history-step');
  await waitFor('历史记录列出三条', async () => (await steps.count()) === 3, 3_000);
  const listed = await steps.evaluateAll((items) =>
    items.map((item) => ({
      label: item.textContent,
      on: item.classList.contains('mg-on'),
      undone: item.classList.contains('mg-undone'),
    })),
  );
  assert.deepEqual(listed, [
    { label: '改字', on: false, undone: true },
    { label: '改字', on: false, undone: true },
    { label: '打开文档', on: true, undone: false },
  ]);
  await steps.first().click();
  await editSettled(page, 6, '历史记录跳到最后一步');
  await waitFor(
    '最上面那条成了现在的位置',
    async () => (await steps.first().getAttribute('class')).includes('mg-on'),
    3_000,
  );
  await page.locator('.dv-tab', { hasText: '属性' }).click();
  await lineShows(page, doc, target.id, '提单号 0042', '跳回去之后整行读到中文');
  await panelShows(page, '提单号', '跳回去之后面板读到选中的那一段（汉字）');
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'text-history.png') });

  // 6. 保存后从干净状态开始，点关闭时提交原位文字，关闭流程等命令完成再判断是否需要提示。
  await page.mouse.click(corner.x, corner.y);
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
  const savedText = await firstText(page, target.id);
  assert.ok(savedText, '保存后应该还可以选中原来的文字');
  await page.mouse.dblclick(savedText.center.x, savedText.center.y);
  await inline.waitFor({ timeout: 5_000 });
  await inline.fill('提单号 0044');
  await page.locator('.mg-doc-tab-close').evaluate((button) => {
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    button.click();
  });
  const saveQuestion = page.getByRole('alertdialog', {
    name: '要保存对“color-devicergb.pdf”的修改吗？',
  });
  await saveQuestion.waitFor({ timeout: 5_000 });
  await saveQuestion.getByRole('button', { name: '取消' }).click();
  await editSettled(page, 7, '关标签时提交改字');
  const closeIds = await lineShows(
    page,
    doc,
    target.id,
    '提单号 0044',
    '取消关闭后整行仍是刚改的字',
  );
  assert.deepEqual((await documentState(page)).selection, closeIds, '提交之后选中这一行的全部对象');

  console.log(
    JSON.stringify({
      object: target.id,
      originalLength: original.length,
      english: 'MagPDF 123',
      chineseNotice: notice,
      undone: true,
      historyJump: listed.length,
      askedBeforeClose: true,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
}
