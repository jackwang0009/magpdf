/**
 * 图层列表、画布右键清单、属性面板标题写文字内容（《交互设计》5.2），画布右键菜单收成两级（第 7 节）。提单样本
 * （freight-bl-composite）上走一遍：
 *   → 图层列表的文字行写内容，不是“文字 43”
 *   → 按内容筛选
 *   → 点选标题：属性面板标题是内容、下面小字“文字 · 第 1 页”；右键：光标下的清单写内容
 *   → 改字、撤销：行上的字跟着换，中间不闪别的名字
 *   → 1366×768 的窗口里右键文字对象：菜单放得下、不用滚
 *   → 二级菜单在窗口四个角上都不出窗口、没被挡住
 *   → 键盘走一遍二级菜单：→、Enter 展开到第一项，←、Esc 只收这一级
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/layer-names.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/layer-names-*.png。测试窗口不抢焦点，不动真实的鼠标键盘，不碰系统
 * 剪贴板。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canvasIdle,
  cleanUp,
  connect,
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
  launchApp,
  menuItem,
  pageToScreen,
  parkMouse,
  repo,
  resizeWindow,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-names-e2e-'));
const bill = join(work, '提单.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), bill);

const TITLE = 'BILL OF LADING';
const CHANGED = 'BILL OF LADING 2';

const { app, port, scratch } = await launchApp(appBin, [bill]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  const shot = (name) => page.screenshot({ path: join(shots, `layer-names-${name}.png`) });

  const showTab = (label) => page.locator('.dv-tab', { hasText: label }).click();
  const objects = () =>
    page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      return state.documents[state.activeDocumentId].snapshot.pages[0].objects.map(
        ({ id, type, name, bbox }) => ({ id, type, name, bbox }),
      );
    });
  const rowNames = () => page.locator('.mg-layers-panel .mg-layer-name').allTextContents();
  const centre = async ({ bbox }) =>
    pageToScreen(page, bbox.x + bbox.width / 2, bbox.y + bbox.height / 2);
  const menu = page.locator('.mg-canvas-menu');
  const flyout = menu.locator('.mg-submenu-flyout');
  const closeMenu = async () => {
    // 开着下一级时第一下只收下一级
    for (let i = 0; i < 2 && (await menu.count()) > 0; i++) await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached', timeout: 5_000 });
  };

  // 1. 图层列表写内容
  const doc = await engineDoc(page);
  const { names } = await engineRequest(page, 'text.names', {
    docId: doc.docId,
    pageId: doc.pageIds[0],
  });
  const byId = new Map(names.map(({ id, text }) => [`p0-${id}`, text]));
  await waitFor('列出了对象', async () => (await objects()).length > 0, 10_000);
  const texts = (await objects()).filter((object) => object.type === 'text');
  assert.ok(texts.length > 3, `提单样本有几行字：${texts.length}`);
  assert.ok(
    texts.every((object) => byId.has(object.id)),
    `每行字都读得出：${JSON.stringify(texts.filter((o) => !byId.has(o.id)))}`,
  );
  const title = texts.find((object) => byId.get(object.id) === TITLE);
  assert.ok(title, `有标题：${JSON.stringify(names)}`);
  await showTab('图层');
  await waitFor('图层列表写出内容', async () => (await rowNames()).includes(TITLE), 5_000);
  const rows = await rowNames();
  for (const object of texts) assert.ok(rows.includes(byId.get(object.id)), `${object.name}`);
  assert.ok(!rows.some((name) => /^文字 \d+$/.test(name)), `不写“文字 N”：${rows}`);
  await shot('layers');

  // 2. 按内容筛选（不分大小写）
  const search = page.locator('.mg-layers-panel .mg-panel-search-input');
  await search.fill('lading');
  await waitFor(
    '只剩内容对得上的行',
    async () => {
      const shown = await rowNames();
      return shown.length > 0 && shown.every((name) => name.toLowerCase().includes('lading'));
    },
    5_000,
  );
  await shot('filter');
  await search.fill('');
  await waitFor('筛选清掉了', async () => (await rowNames()).length === rows.length, 5_000);

  // 3. 点选标题：属性面板标题写内容；右键清单写内容
  const at = await centre(title);
  await page.mouse.click(at.x, at.y);
  await waitFor(
    '标题选中了',
    async () => (await documentState(page)).selection.join() === title.id,
    3_000,
  );
  await showTab('属性');
  const head = page.locator('.mg-props-head');
  await waitFor(
    '属性面板标题写内容',
    async () => (await head.locator('.mg-props-name').textContent()) === TITLE,
    5_000,
  );
  assert.equal(await head.locator('.mg-props-meta').textContent(), '文字 · 第 1 页');
  await shot('properties');
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await menu.waitFor({ timeout: 5_000 });
  const under = await menu.locator('.mg-canvas-menu-objects .mg-menu-label').allTextContents();
  assert.ok(under.includes(TITLE), `光标下的清单写内容：${under}`);
  await shot('canvas-menu');
  await closeMenu();

  // 4. 改字、撤销：行上跟着换，中间不闪别的名字
  await showTab('图层');
  await waitFor('图层列表回来了', async () => (await rowNames()).includes(TITLE), 5_000);
  const before = new Set(await rowNames());
  await page.evaluate(() => {
    const list = document.querySelector('.mg-layers');
    const seen = new Set();
    const read = () => {
      for (const name of list.querySelectorAll('.mg-layer-name')) seen.add(name.textContent);
    };
    const observer = new MutationObserver(read);
    observer.observe(list, { subtree: true, childList: true, characterData: true });
    window.__seenNames = () => {
      observer.disconnect();
      read();
      return [...seen];
    };
  });
  const changed = await engineRequest(page, 'edit.setText', {
    docId: doc.docId,
    baseVersion: (await engineDoc(page)).version,
    id: Number(title.id.split('-')[1]),
    text: CHANGED,
  });
  await editSettled(page, changed.version, '改字');
  await waitFor('行上换成新的字', async () => (await rowNames()).includes(CHANGED), 5_000);
  await shot('edited');
  const undone = await engineRequest(page, 'history.undo', { docId: doc.docId });
  await editSettled(page, undone.version, '撤销');
  await waitFor(
    '行上换回原来的字',
    async () => {
      const shown = await rowNames();
      return shown.includes(TITLE) && !shown.includes(CHANGED);
    },
    5_000,
  );
  const seen = await page.evaluate(() => window.__seenNames());
  const flashed = seen.filter((name) => !before.has(name) && name !== CHANGED);
  assert.deepEqual(flashed, [], '改字、撤销中间没有闪过别的名字');

  // 5. 1366×768：右键文字对象，菜单放得下、不用滚
  resizeWindow(app.pid, { width: 1366, height: 768 });
  await waitFor(
    '窗口缩到 1366×768',
    () => page.evaluate(() => window.innerWidth <= 1366 && window.innerHeight <= 768),
    5_000,
  );
  await sleep(300);
  await canvasIdle(page);
  const spot = await centre(title);
  await page.mouse.click(spot.x, spot.y, { button: 'right' });
  await menu.waitFor({ timeout: 5_000 });
  const size = await menu.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      height: rect.height,
      top: rect.top,
      bottom: rect.bottom,
      view: window.innerHeight,
      scroll: element.scrollHeight,
      client: element.clientHeight,
    };
  });
  assert.ok(size.scroll <= size.client, `菜单不用滚：${JSON.stringify(size)}`);
  assert.ok(size.top >= 0 && size.bottom <= size.view, `菜单在窗口里：${JSON.stringify(size)}`);
  await menuItem(menu, '变换').click();
  await flyout.waitFor({ timeout: 5_000 });
  await shot('menu-1366');
  await closeMenu();

  // 6. 二级菜单在四个角上
  const view = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const corners = [
    ['左上', 4, 4],
    ['右上', view.width - 4, 4],
    ['左下', 4, view.height - 4],
    ['右下', view.width - 4, view.height - 4],
  ];
  const flyouts = {};
  for (const [corner, x, y] of corners) {
    await page.evaluate(
      ([x, y, id]) => {
        const state = window.__magpdf.store.getState();
        const documentId = state.activeDocumentId;
        state.setSelection(documentId, [id]);
        state.setCanvasMenu({ documentId, x, y, objects: [id], blank: false });
      },
      [x, y, title.id],
    );
    await menu.waitFor({ timeout: 5_000 });
    for (const parent of ['变换', '排列', '剪切路径']) {
      await menuItem(menu, parent).click();
      await menu.locator(`.mg-submenu-flyout[aria-label="${parent}"]`).waitFor({ timeout: 5_000 });
      const place = await flyout.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const middle = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          inside:
            rect.left >= 0 &&
            rect.top >= 0 &&
            rect.right <= window.innerWidth &&
            rect.bottom <= window.innerHeight,
          shown: element.contains(middle),
        };
      });
      assert.ok(place.inside && place.shown, `${corner} ${parent}：${JSON.stringify(place)}`);
      flyouts[`${corner} ${parent}`] = [Math.round(place.left), Math.round(place.top)];
    }
    await shot(`corner-${corner}`);
    await closeMenu();
  }

  // 7. 键盘走一遍二级菜单
  const focused = () =>
    page.evaluate(
      () => document.activeElement?.querySelector('.mg-menu-label')?.textContent ?? null,
    );
  const press = async (key, label) => {
    await page.keyboard.press(key);
    await waitFor(`${key} 之后焦点在“${label}”`, async () => (await focused()) === label, 2_000);
  };
  const again = await centre(title);
  await page.mouse.click(again.x, again.y, { button: 'right' });
  await menu.waitFor({ timeout: 5_000 });
  const walked = [];
  for (let i = 0; i < 40 && (await focused()) !== '变换'; i++) {
    walked.push(await focused());
    await page.keyboard.press('ArrowDown');
  }
  assert.equal(await focused(), '变换', `上下键走到“变换”：${walked}`);
  await press('ArrowRight', '自由变换');
  await press('ArrowDown', '水平翻转');
  await shot('keyboard');
  await press('ArrowLeft', '变换');
  await flyout.waitFor({ state: 'detached', timeout: 2_000 });
  await press('ArrowDown', '排列');
  await press('Enter', '置顶');
  await press('Escape', '排列');
  await flyout.waitFor({ state: 'detached', timeout: 2_000 });
  assert.equal(await menu.count(), 1, 'Esc 先只收下一级');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached', timeout: 5_000 });

  console.log(
    JSON.stringify({
      texts: texts.length,
      rows: rows.length,
      under,
      menu: { height: size.height, view: size.view },
      flyouts,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true });
}
