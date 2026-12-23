/**
 * 复制、粘贴、剪切、复制对象、画布右键菜单（《交互设计》2.2、7）：从界面走一遍。
 *
 * 打开提单样本的一份拷贝（300×440 pt）和另一份单证样本：
 *   点选发货人那一行字、按着 Shift 点右上角的蓝色标志块 → 复制 → 粘贴两次（一次比一次往右下多挪 5 mm）
 *   → 换到另一份文档粘贴（原位）→ 回到提单，剪切第二次粘的那两个
 *   → 按住 Alt 拖蓝块复制一份 → Ctrl+J 再复制一份（右下 3 mm）
 *   → 右键点在叠着的两块蓝块上，从清单里选中压在下面的原来那块
 *   → 撤销到头，画面和打开时一样 → 重做到头，Ctrl+S 保存，关掉重开：复制出来的还在
 * 每一步查版本号、对象的包围盒和状态栏，存截图。
 *
 * **不碰系统剪贴板**（跑脚本的电脑上可能正复制着东西）：复制、剪切、粘贴由脚本自己派发带 `DataTransfer` 的
 * `copy`、`cut`、`paste` 事件，界面对脚本派发的事件只读写事件里的数据；不走按键、菜单触发的复制和粘贴。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/copy-paste.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  launchApp,
  pageToScreen,
  parkMouse,
  repo,
  sleep,
  snapOff,
  tilesSettled,
  viewPageAt,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const corpus = (name) => join(repo, 'tests/corpus/synthetic', `${name}.pdf`);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-copy-'));
const file = join(work, 'copy-paste.pdf');
const other = join(work, 'copy-paste-other.pdf');
copyFileSync(corpus('freight-bl-composite'), file);
copyFileSync(corpus('freight-label-composite'), other);

/** 提单上发货人那一行字、右上角蓝色标志块里的一点（页面坐标 pt） */
const TEXT = [40, 79];
const BLOCK = [270, 18];
/** 按住 Alt 把蓝块拖到这里 */
const DRAG_TO = [210, 118];
/** 蓝块和第一次粘出来的蓝块叠着的地方（避开块上的“CMYK”字和下边的黑条） */
const STACKED = [275, 36];
/** 页面上面这一大块：打开时、撤销到头时比画面用（整页在画布里放不下） */
const PAGE = [0, 0, 300, 300];
/** 视图定在 125%、这一点居中 */
const ZOOM = 1.25;
const VIEW = { x: 150, y: 150 };
const MM = 72 / 25.4;

const near = (actual, expected, tolerance = 1.5) => Math.abs(actual - expected) <= tolerance;
/** `box` 是 `base` 挪了 `(dx, dy)` 的样子。 */
const moved = (box, base, dx, dy, tolerance) =>
  near(box.x, base.x + dx, tolerance) &&
  near(box.y, base.y + dy, tolerance) &&
  near(box.width, base.width, tolerance) &&
  near(box.height, base.height, tolerance);
const union = (boxes) => {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
    height: Math.max(...boxes.map((b) => b.y + b.height)) - y,
  };
};

/** 当前文档第 1 页上的对象。 */
function objects(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[0].objects.map((o) => ({
      id: o.id,
      type: o.type,
      bbox: o.bbox,
    }));
  });
}

/** 等第 1 页的对象数变成 `count`（撤销以后对象列表晚一步到）。 */
const counted = (page, count) =>
  waitFor(`第 1 页有 ${count} 个对象`, async () => (await objects(page)).length === count, 5_000);

const statusText = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);
const said = (page, text) =>
  waitFor(`状态栏说“${text}”`, async () => (await statusText(page)) === text, 5_000);

const selection = async (page) => (await documentState(page)).selection;
const selected = (page, count) =>
  waitFor(`选中 ${count} 个对象`, async () => (await selection(page)).length === count, 3_000);
/** 粘出来、复制出来的对象列进页面以后才选中：等选区换成 `count` 个不在 `before` 里的。 */
const placed = (page, before, count) =>
  waitFor(
    `选中新的 ${count} 个对象`,
    async () => {
      const ids = await selection(page);
      return ids.length === count && ids.every((id) => !before.includes(id));
    },
    5_000,
  );
/** 选中的那几个对象。 */
async function chosen(page) {
  const ids = new Set(await selection(page));
  return (await objects(page)).filter((o) => ids.has(o.id));
}

/**
 * 脚本自己派发剪贴板事件，数据放在页面里的一个 `DataTransfer` 上：复制、剪切换一个新的，粘贴用现在这个。
 */
function clipboard(page, type) {
  return page.evaluate((type) => {
    if (type !== 'paste') window.__e2eClipboard = new DataTransfer();
    document.body.dispatchEvent(
      new ClipboardEvent(type, {
        clipboardData: window.__e2eClipboard,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, type);
}

const clipboardData = (page, type) =>
  page.evaluate((type) => window.__e2eClipboard.getData(type), type);

/** 页面上一块在画面里的截图。 */
async function grab(page, [x0, y0, x1, y1]) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  const a = await pageToScreen(page, x0, y0);
  const b = await pageToScreen(page, x1, y1);
  return page.screenshot({ clip: { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y } });
}

/** 两张一样大的截图里差得明显的像素占多少。 */
function differing(page, a, b) {
  return page.evaluate(
    async ([a, b]) => {
      const read = async (text) => {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      };
      const [x, y] = [await read(a), await read(b)];
      if (x.length !== y.length) return 1;
      let count = 0;
      for (let i = 0; i < x.length; i += 4) {
        const apart =
          Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]);
        if (apart > 60) count++;
      }
      return count / (x.length / 4);
    },
    [a.toString('base64'), b.toString('base64')],
  );
}

/** 鼠标挪开、画面画完以后截整个窗口。 */
async function shot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `copy-paste-${name}.png`) });
}

async function click(page, [x, y], shift = false) {
  const at = await pageToScreen(page, x, y);
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.click(at.x, at.y);
  if (shift) await page.keyboard.up('Shift');
}

/** 换到文件名里带 `part` 的那一份文档。 */
async function activate(page, part) {
  await page.evaluate((part) => {
    const state = window.__magpdf.store.getState();
    const doc = Object.values(state.documents).find((d) => d.snapshot.name === part);
    state.activateDocument(doc.snapshot.id);
  }, part);
  await waitFor(`换到 ${part}`, async () => (await documentState(page)).name === part, 5_000);
  await tilesSettled(page, 1);
  await viewPageAt(page, ZOOM, VIEW);
  await waitFor('读到第 1 页的对象', async () => (await objects(page)).length > 0, 10_000);
}

/** 打开几份文档，看第一份。 */
async function start(files, first) {
  const launched = await launchApp(appBin, files);
  const { browser, page } = await connect(launched.port);
  await snapOff(page);
  await waitFor(
    '文档都打开了',
    () =>
      page.evaluate(
        (count) => window.__magpdf?.store.getState().documentOrder.length === count,
        files.length,
      ),
    10_000,
  );
  await activate(page, first);
  const stop = async () => {
    await browser.close().catch(() => undefined);
    launched.app.kill();
    await sleep(200);
    await cleanUp(launched.scratch);
  };
  return { page, stop };
}

let run;
try {
  run = await start([file, other], 'copy-paste.pdf');
  let { page } = run;
  const opened = await grab(page, PAGE);
  const original = await objects(page);

  // 1. 点字、Shift 点蓝块，复制
  await click(page, TEXT);
  await selected(page, 1);
  await click(page, BLOCK, true);
  await selected(page, 2);
  const picked = await chosen(page);
  const text = picked.find((o) => o.type === 'text');
  const block = picked.find((o) => o.type === 'path');
  assert.ok(text && block, `选中的：${JSON.stringify(picked)}`);
  const source = union([text.bbox, block.bbox]);
  await clipboard(page, 'copy');
  await said(page, '已复制 2 个对象');
  await waitFor(
    '剪贴板数据写好了',
    async () => (await clipboardData(page, 'application/x-magpdf-objects')) !== '',
    5_000,
  );
  assert.equal(await clipboardData(page, 'text/plain'), 'SAMPLE Trading Co.');

  // 2. 粘贴两次：一次比一次往右下多挪 5 mm
  for (const [time, version] of [
    [1, 1],
    [2, 2],
  ]) {
    const previous = await selection(page);
    await clipboard(page, 'paste');
    await placed(page, previous, 2);
    await editSettled(page, version, `第 ${time} 次粘贴`);
    const pasted = union((await chosen(page)).map((o) => o.bbox));
    assert.ok(
      moved(pasted, source, 5 * MM * time, 5 * MM * time),
      `第 ${time} 次粘贴：${JSON.stringify({ pasted, source })}`,
    );
  }
  assert.equal((await objects(page)).length, original.length + 4);
  await shot(page, 'pasted');

  // 3. 换一份文档粘贴：原位
  await activate(page, 'copy-paste-other.pdf');
  const before = (await objects(page)).length;
  await clipboard(page, 'paste');
  await placed(page, [], 2);
  await editSettled(page, 1, '粘到另一份文档');
  await said(page, '已粘贴 2 个对象');
  const elsewhere = union((await chosen(page)).map((o) => o.bbox));
  assert.ok(moved(elsewhere, source, 0, 0), `另一份文档里：${JSON.stringify(elsewhere)}`);
  assert.equal((await objects(page)).length, before + 2);
  await shot(page, 'other');

  // 4. 回到提单，剪切第二次粘的那两个（还选中着）
  await activate(page, 'copy-paste.pdf');
  await selected(page, 2);
  const second = await selection(page);
  await clipboard(page, 'cut');
  await editSettled(page, 3, '剪切');
  await said(page, '已剪切 2 个对象');
  assert.ok(
    (await objects(page)).every((o) => !second.includes(o.id)),
    '剪掉了',
  );
  assert.equal((await objects(page)).length, original.length + 2);

  // 5. 按住 Alt 拖蓝块：复制一份到拖到的地方，原来的不动
  await page.keyboard.press('Escape');
  await selected(page, 0);
  const from = await pageToScreen(page, ...BLOCK);
  const to = await pageToScreen(page, ...DRAG_TO);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.keyboard.down('Alt');
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up('Alt');
  // 按下时先选中原来那块，复制出来的列进页面以后选区换成它
  await placed(page, [block.id], 1);
  await editSettled(page, 4, 'Alt 拖动');
  const [dragged] = await chosen(page);
  const dx = DRAG_TO[0] - BLOCK[0];
  const dy = DRAG_TO[1] - BLOCK[1];
  assert.ok(moved(dragged.bbox, block.bbox, dx, dy, 2), `拖出来的：${JSON.stringify(dragged)}`);
  assert.ok(
    (await objects(page)).some((o) => o.id === block.id && moved(o.bbox, block.bbox, 0, 0)),
    '原来的不动',
  );
  await shot(page, 'alt');

  // 6. Ctrl+J：再复制一份，往右下挪 3 mm
  await page.keyboard.press('Control+j');
  await placed(page, [dragged.id], 1);
  await editSettled(page, 5, '复制对象');
  const [again] = await chosen(page);
  assert.ok(moved(again.bbox, dragged.bbox, 3 * MM, 3 * MM), `Ctrl+J：${JSON.stringify(again)}`);

  // 7. 右键点在叠着的两块上，从清单里选中压在下面的原来那块
  const stacked = await pageToScreen(page, ...STACKED);
  await page.mouse.click(stacked.x, stacked.y, { button: 'right' });
  const rows = page.locator('.mg-canvas-menu-objects [role="menuitemcheckbox"]');
  await rows.nth(1).waitFor({ timeout: 3_000 });
  assert.equal(await rows.count(), 2, '清单里两块蓝块');
  assert.equal(await rows.nth(0).getAttribute('aria-checked'), 'true', '最上面的选中了');
  await rows.nth(1).hover();
  await page.screenshot({ path: join(shots, 'copy-paste-menu.png') });
  await rows.nth(1).click();
  await waitFor(
    '选中了压在下面的那块',
    async () => {
      const ids = await selection(page);
      return ids.length === 1 && ids[0] === block.id;
    },
    3_000,
  );

  // 8. 撤销到头：两次粘贴、剪切、Alt 拖动、Ctrl+J 一共 5 步
  for (let step = 1; step <= 5; step++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, 5 + step, `第 ${step} 次撤销`);
  }
  await page.keyboard.press('Escape');
  await selected(page, 0);
  await counted(page, original.length);
  await shot(page, 'undone');
  const differ = await differing(page, opened, await grab(page, PAGE));
  assert.ok(differ < 0.001, `撤销到头和打开时差了 ${(differ * 100).toFixed(2)}%`);

  // 9. 重做到头，保存，关掉重开
  for (let step = 1; step <= 5; step++) {
    await page.keyboard.press('Control+Shift+Z');
    await editSettled(page, 10 + step, `第 ${step} 次重做`);
  }
  await page.keyboard.press('Control+s');
  await said(page, '已保存“copy-paste.pdf”');
  await run.stop();
  run = await start([file], 'copy-paste.pdf');
  ({ page } = run);
  const reopened = await objects(page);
  assert.equal(reopened.length, original.length + 4, '复制出来的都在');
  for (const [name, box] of [
    ['拖出来的', dragged.bbox],
    ['Ctrl+J 的', again.bbox],
  ]) {
    assert.ok(
      reopened.some((o) => moved(o.bbox, box, 0, 0)),
      `重开后${name}还在原处`,
    );
  }
  await shot(page, 'reopened');

  console.log(
    JSON.stringify({
      copied: picked.length,
      pastedOffsetPt: +(5 * MM).toFixed(2),
      cut: second.length,
      undone: true,
      reopened: reopened.length - original.length,
    }),
  );
} finally {
  await run?.stop();
  rmSync(work, { recursive: true, force: true });
}
