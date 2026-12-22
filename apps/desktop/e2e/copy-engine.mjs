/**
 * 复制、粘贴、复制对象的引擎部分（《接口协议》`clipboard.copy`、`edit.paste`、`edit.duplicate`）：直接给引擎发命令，
 * 不经界面（界面那一半见 copy-paste.mjs）。画面用引擎渲染的位图来比。
 *
 * 打开提单样本的一份副本（300×440 pt；右上角一块 CMYK 蓝色标志 x 236–288、y 392–428：蓝块、底边的黑条、白字
 * “CMYK”三个对象）和标签样本的一份副本：
 *   复制标志 → 删掉原来的 → 原位粘回去：画面和打开时一样
 *   → 粘到右下角空白处、再原样复制一份挪到左边：两处和原来的一模一样
 *   → 粘到标签那份文档的中间：一模一样
 *   → 撤销到头和打开时一样，全部重做 → 两份都保存，关掉程序重开：画面一样
 * 记号对不上的粘贴要拒绝，什么也不改。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/copy-engine.mjs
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
  editSettled,
  engineDoc,
  engineRequest,
  engineTry,
  invokeTry,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const corpus = (name) => join(repo, 'tests/corpus/synthetic', `${name}.pdf`);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-copy-engine-e2e-'));
const bill = join(work, '提单.pdf');
const label = join(work, '标签.pdf');
copyFileSync(corpus('freight-bl-composite'), bill);
copyFileSync(corpus('freight-label-composite'), label);

/** 参数不合法（`E_INVALID_ARGUMENT`）。 */
const INVALID_ARGUMENT = 3005;
/** 标志的外框（PDF 用户空间），黑条和字在蓝块里面。 */
const BLOCK = [236, 392, 288, 428];
/** 粘到的地方：右下角空白处，以这一点为中心。 */
const AT = [270, 42];
/** 复制出来的再往左挪这么多。 */
const OFFSET = [-56, 0];

const near = (actual, expected, tolerance) =>
  actual.length === expected.length &&
  actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance);

/** 以 `center` 为中心、和标志一样大的框。 */
function boxAt([x, y]) {
  const [w, h] = [BLOCK[2] - BLOCK[0], BLOCK[3] - BLOCK[1]];
  return [x - w / 2, y - h / 2, x + w / 2, y + h / 2];
}

/** 打开着的文档里名字带 `name` 的那一份，连同现在的版本号和第 1 页的页编号。 */
async function docNamed(page, name) {
  const opened = await invokeTry(page, 'open_documents');
  assert.ok(opened.ok, `open_documents：${JSON.stringify(opened.err)}`);
  const info = opened.ok.find((doc) => doc.title.includes(name));
  assert.ok(info, `没有打开“${name}”`);
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
  return { docId: info.docId, version: snapshot.version, pageId: snapshot.pages[0].pageId };
}

const objects = async (page, name) => {
  const doc = await docNamed(page, name);
  return engineRequest(page, 'obj.list', { docId: doc.docId, pageId: doc.pageId });
};

/** 对象清单里只看编号、类型、外框和是不是新加的。 */
const outline = (list) =>
  list.map(({ id, kind, bbox, added }) => ({
    id,
    kind,
    bbox: bbox.map((value) => Math.round(value * 10)),
    added: added ?? false,
  }));

/** 引擎把页面上的一块画成的 PNG（Base64）。 */
async function picture(page, name, rect, dpi = 144) {
  const doc = await docNamed(page, name);
  const region = await engineRequest(page, 'render.region', {
    docId: doc.docId,
    pageId: doc.pageId,
    rect,
    dpi,
  });
  return region.png;
}

const wholeBill = (page) => picture(page, '提单', [0, 0, 300, 440]);

/** 两张画面里有一个颜色分量差超过 `tolerance` 的像素个数；大小不一样是 -1。 */
function differing(page, a, b, tolerance = 0) {
  return page.evaluate(
    async ([a, b, tolerance]) => {
      const first = await window.__pixels(a);
      const second = await window.__pixels(b);
      if (first.width !== second.width || first.height !== second.height) return -1;
      let count = 0;
      for (let i = 0; i < first.data.length; i += 4) {
        if ([0, 1, 2].some((c) => Math.abs(first.data[i + c] - second.data[i + c]) > tolerance)) {
          count += 1;
        }
      }
      return count;
    },
    [a, b, tolerance],
  );
}

/** 发一条改活动文档（提单）的命令（带上现在的版本号），等界面画好新版本。返回应答。 */
async function edit(page, method, params, what) {
  const doc = await engineDoc(page);
  const result = await engineRequest(page, method, {
    docId: doc.docId,
    ...(method.startsWith('history.') ? {} : { baseVersion: doc.version }),
    ...params,
  });
  await editSettled(page, result.version, what);
  return result;
}

async function screenshot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `copy-engine-${name}.png`) });
}

async function withApp(body) {
  const { app, port, scratch } = await launchApp(appBin, [label, bill]);
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    await page.evaluate(() => {
      window.__pixels = async (text) => {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height);
      };
    });
    return await body(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(200);
    await cleanUp(scratch);
  }
}

/** 第一次打开：复制、粘贴、复制对象、撤销重做、保存。返回重开时要比的东西。 */
async function copyAndSave(page) {
  const base = await wholeBill(page);
  const listed = await objects(page, '提单');
  const initial = outline(listed);
  const inside = (object) =>
    object.bbox[0] >= BLOCK[0] - 1 &&
    object.bbox[1] >= BLOCK[1] - 1 &&
    object.bbox[2] <= BLOCK[2] + 1 &&
    object.bbox[3] <= BLOCK[3] + 1;
  const ids = listed.filter(inside).map((object) => object.id);
  assert.equal(ids.length, 3, `标志的三个对象：${JSON.stringify(listed.filter(inside))}`);
  const source = await picture(page, '提单', BLOCK);

  // 1. 复制，删掉原来的，原位粘回去
  const billDoc = await docNamed(page, '提单');
  const copied = await engineRequest(page, 'clipboard.copy', { docId: billDoc.docId, ids });
  assert.equal(copied.count, 3);
  assert.ok(near(copied.bounds, BLOCK, 1), `外框 ${copied.bounds}`);
  await edit(page, 'edit.delete', { ids }, '删掉原来的');
  assert.ok((await differing(page, base, await wholeBill(page))) > 1000);
  const back = await edit(
    page,
    'edit.paste',
    { pageId: billDoc.pageId, token: copied.token },
    '原位粘贴',
  );
  assert.equal(back.ids.length, 3);
  assert.equal(await differing(page, base, await wholeBill(page)), 0, '原位粘回去和打开时一样');

  // 2. 记号对不上的不粘
  const doc = await engineDoc(page);
  const stale = await engineTry(page, 'edit.paste', {
    docId: doc.docId,
    baseVersion: doc.version,
    pageId: billDoc.pageId,
    token: `${copied.token}x`,
  });
  assert.equal(stale.err?.code, INVALID_ARGUMENT, JSON.stringify(stale));
  assert.equal(stale.err.message, '剪贴板里的内容已经没有了，请重新复制');
  assert.equal((await engineDoc(page)).version, doc.version);

  // 3. 粘到空白处，再原样复制一份挪到左边
  const moved = await edit(
    page,
    'edit.paste',
    { pageId: billDoc.pageId, token: copied.token, at: AT },
    '粘到指定位置',
  );
  const duplicated = await edit(
    page,
    'edit.duplicate',
    { ids: moved.ids, offset: OFFSET },
    '复制对象',
  );
  const there = boxAt(AT);
  const left = boxAt([AT[0] + OFFSET[0], AT[1] + OFFSET[1]]);
  for (const [rect, what] of [
    [there, '粘过去的'],
    [left, '复制出来的'],
  ]) {
    assert.equal(await differing(page, source, await picture(page, '提单', rect)), 0, what);
  }
  const after = await objects(page, '提单');
  const added = [...back.ids, ...moved.ids, ...duplicated.ids];
  assert.deepEqual(
    after.slice(-added.length).map((object) => [object.id, object.added]),
    added.map((id) => [id, true]),
    '新对象在最上面，带 added',
  );
  await screenshot(page, 'pasted');

  // 4. 粘到另一份文档的中间
  const labelDoc = await docNamed(page, '标签');
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId: labelDoc.docId });
  const { width, height } = snapshot.pages[0];
  const center = [Math.round(width / 2), Math.round(height / 2)];
  const labelBefore = await objects(page, '标签');
  const across = await engineRequest(page, 'edit.paste', {
    docId: labelDoc.docId,
    baseVersion: labelDoc.version,
    pageId: labelDoc.pageId,
    token: copied.token,
    at: center,
  });
  assert.equal(across.ids.length, 3);
  assert.equal(
    await differing(page, source, await picture(page, '标签', boxAt(center))),
    0,
    '粘到另一份文档的',
  );
  assert.equal((await objects(page, '标签')).length, labelBefore.length + 3);

  // 5. 撤销到头和打开时一样，全部重做回来
  const done = await wholeBill(page);
  const doneOutline = outline(after);
  const steps = 4;
  for (let i = 0; i < steps; i++) await edit(page, 'history.undo', {}, `第 ${i + 1} 次撤销`);
  assert.equal(await differing(page, base, await wholeBill(page)), 0, '撤销到头');
  assert.deepEqual(outline(await objects(page, '提单')), initial);
  for (let i = 0; i < steps; i++) await edit(page, 'history.redo', {}, `第 ${i + 1} 次重做`);
  assert.equal(await differing(page, done, await wholeBill(page)), 0, '全部重做');
  assert.deepEqual(outline(await objects(page, '提单')), doneOutline);

  // 6. 两份都保存
  const pasted = await picture(page, '标签', boxAt(center));
  for (const name of ['提单', '标签']) {
    const { docId } = await docNamed(page, name);
    const saved = await engineRequest(page, 'doc.save', { docId, mode: 'full' });
    assert.equal(saved.mode, 'full');
  }
  return { done, pasted, center, count: after.length, labelCount: labelBefore.length + 3 };
}

/** 第二次打开：画面一样，对象个数一样。 */
async function reopen(page, first) {
  assert.equal(await differing(page, first.done, await wholeBill(page)), 0, '提单重开后的画面');
  assert.equal((await objects(page, '提单')).length, first.count);
  assert.equal(
    await differing(page, first.pasted, await picture(page, '标签', boxAt(first.center))),
    0,
    '标签重开后的画面',
  );
  assert.equal((await objects(page, '标签')).length, first.labelCount);
  await screenshot(page, 'reopened');
}

try {
  const first = await withApp(copyAndSave);
  await withApp((page) => reopen(page, first));
  console.log(JSON.stringify({ copied: 3, pasted: 3, duplicated: 1, reopened: true }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
