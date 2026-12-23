/**
 * 编组、名字、锁定的引擎部分（《接口协议》6.5 `edit.group`、`edit.ungroup`、`edit.setMeta`）：直接给引擎发命令，
 * 不经界面。画面用引擎渲染的位图来比。
 *
 * 在提单样本的一份副本上（页面 300×440 pt；右上角一块 CMYK 蓝色标志 x 236–288、y 392–428：蓝块、底边的黑条、白字
 * “CMYK”三个对象；左上角是标题文字 x 13–122、y 410–420）：
 *   标志编成一组（画面一点不变）→ 标题起名字 → 整组起名字、锁住：组里的移动、删除、改色、调层级、取消编组、再编组
 *   都报 3003，组外的标题照样能移动 → 和现在一样的改法版本号不变；`ids`、`group` 都给报 3005
 *   → 解锁：只带组里一部分编组报 3005 → 连标题编成外层组，再锁住里层 → 整个外层组复制一份：新的两层组、名字带上、
 *   锁不带
 *   → 撤销到头，画面和对象和打开时一样 → 全部重做 → 增量保存，关掉程序重开：组、名字、锁都在，画面一样
 *   → 解锁、取消外层组 → 完整保存，再重开：只剩里层组。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/group-engine.mjs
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
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'magpdf-group-engine-e2e-'));
const pdf = join(work, '提单.pdf');
copyFileSync(join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'), pdf);

/** 参数不合法（`E_INVALID_ARGUMENT`）。 */
const INVALID_ARGUMENT = 3005;
/** 对象锁定（`E_OBJECT_LOCKED`）。 */
const OBJECT_LOCKED = 3003;
const LOCKED_MESSAGE = '对象已锁定，先解锁再改';
/** 标志的外框（PDF 用户空间），黑条和字在蓝块里面。 */
const BLOCK = [236, 392, 288, 428];
const TITLE = ['text', [13, 410, 122, 420]];

const near = (actual, expected, tolerance) =>
  actual.length === expected.length &&
  actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance);

/** 问引擎一个方法，参数里自动带上当前文档。 */
async function ask(page, method, params) {
  const doc = await engineDoc(page);
  return engineRequest(page, method, { docId: doc.docId, ...params });
}

const pageId = async (page) => (await engineDoc(page)).pageIds[0];

const objects = async (page) => ask(page, 'obj.list', { pageId: await pageId(page) });

/** 对象清单里只看类型、外框、锁定、名字和编组（不看编号：重开以后会变）。 */
const outline = (list) =>
  list.map(({ kind, bbox, locked, name, groups }) => ({
    kind,
    bbox: bbox.map((value) => Math.round(value * 10)),
    locked,
    name: name ?? null,
    groups: (groups ?? []).map((group) => [group.id, group.name ?? null, group.locked ?? false]),
  }));

/** 这几个对象现在的样子（同 {@link outline}），按给的先后。 */
async function looks(page, ids) {
  const list = await objects(page);
  return outline(
    ids.map((id) => {
      const object = list.find((entry) => entry.id === id);
      assert.ok(object, `没有对象 ${id}`);
      return object;
    }),
  );
}

const groupsOf = async (page, ids) => (await looks(page, ids)).map((object) => object.groups);
const locksOf = async (page, ids) => (await looks(page, ids)).map((object) => object.locked);

/** 按类型和外框找对象（外框差 1.5 pt 以内算数）。 */
function find(list, [kind, box]) {
  const found = list.filter((object) => object.kind === kind && near(object.bbox, box, 1.5));
  assert.equal(found.length, 1, `${kind} ${box}：${JSON.stringify(found)}`);
  return found[0].id;
}

/** 引擎把整页画成的 PNG（Base64）。 */
async function picture(page) {
  const region = await ask(page, 'render.region', {
    pageId: await pageId(page),
    rect: [0, 0, 300, 440],
    dpi: 144,
  });
  return region.png;
}

/** 两张画面里有一个颜色分量不一样的像素个数；大小不一样是 -1。 */
function differing(page, a, b) {
  return page.evaluate(
    async ([a, b]) => {
      const first = await window.__pixels(a);
      const second = await window.__pixels(b);
      if (first.width !== second.width || first.height !== second.height) return -1;
      let count = 0;
      for (let i = 0; i < first.data.length; i += 4) {
        if ([0, 1, 2].some((c) => first.data[i + c] !== second.data[i + c])) count += 1;
      }
      return count;
    },
    [a, b],
  );
}

/** 发一条修改命令（带上现在的版本号），等界面画好新版本。返回应答。 */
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

/** 引擎按这个错误码拒绝，什么也不改。`message` 是说明：命令本身参数不对的放在 `data.detail` 里。 */
async function refused(page, method, params, code, message) {
  const doc = await engineDoc(page);
  const result = await engineTry(page, method, {
    docId: doc.docId,
    baseVersion: doc.version,
    ...params,
  });
  const what = `${method} ${JSON.stringify(params)}`;
  assert.equal(result.err?.code, code, `${what}：${JSON.stringify(result)}`);
  assert.equal(result.err.data?.detail ?? result.err.message, message, what);
  assert.equal((await engineDoc(page)).version, doc.version, `${what}：版本号不该变`);
}

async function screenshot(page, name) {
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, `group-engine-${name}.png`) });
}

async function withApp(body) {
  const { app, port, scratch } = await launchApp(appBin, [pdf]);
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

/** 第一次打开：编组、命名、锁定、复制、撤销重做、增量保存。返回重开时要比的东西。 */
async function groupAndSave(page) {
  const base = await picture(page);
  const listed = await objects(page);
  const initial = outline(listed);
  const inside = (object) =>
    object.bbox[0] >= BLOCK[0] - 1 &&
    object.bbox[1] >= BLOCK[1] - 1 &&
    object.bbox[2] <= BLOCK[2] + 1 &&
    object.bbox[3] <= BLOCK[3] + 1;
  const logo = listed.filter(inside).map((object) => object.id);
  assert.equal(logo.length, 3, `标志的三个对象：${JSON.stringify(listed.filter(inside))}`);
  const title = find(listed, TITLE);
  const at = await pageId(page);

  // 1. 编组：画面一点不变
  const { group: inner } = await edit(page, 'edit.group', { ids: logo }, '编组');
  assert.match(inner, /^[0-9a-f]{8}$/);
  assert.equal(await differing(page, base, await picture(page)), 0, '编组不改画面');
  assert.deepEqual(
    await groupsOf(page, logo),
    logo.map(() => [[inner, null, false]]),
  );

  // 2. 名字、锁定
  await edit(page, 'edit.setMeta', { ids: [title], name: ' 抬头 ' }, '起名字');
  const ref = { pageId: at, id: inner };
  await edit(page, 'edit.setMeta', { group: ref, name: '色标', locked: true }, '整组锁住');
  assert.deepEqual(
    await groupsOf(page, logo),
    logo.map(() => [[inner, '色标', true]]),
  );
  assert.deepEqual(await locksOf(page, [...logo, title]), [true, true, true, false]);
  assert.equal((await looks(page, [title]))[0].name, '抬头');
  await screenshot(page, 'locked');

  // 3. 锁着的改不了，组外的照常
  for (const [method, params] of [
    ['edit.transform', { ids: [logo[0]], matrix: [1, 0, 0, 1, 5, 0] }],
    ['edit.delete', { ids: [title, logo[1]] }],
    ['edit.setStyle', { ids: [logo[0]], fill: { space: 'rgb', components: [0, 1, 0] } }],
    ['edit.zOrder', { ids: [logo[0]], op: 'back' }],
    ['edit.ungroup', { ids: [logo[2]] }],
    ['edit.group', { ids: [title, ...logo] }],
  ]) {
    await refused(page, method, params, OBJECT_LOCKED, LOCKED_MESSAGE);
  }
  await edit(page, 'edit.transform', { ids: [title], matrix: [1, 0, 0, 1, 0, -2] }, '移动标题');
  await edit(page, 'history.undo', {}, '撤销移动');

  // 4. 和现在一样的改法版本号不变；参数不对
  const before = await engineDoc(page);
  const same = await ask(page, 'edit.setMeta', {
    baseVersion: before.version,
    group: ref,
    name: '色标',
  });
  assert.equal(same.version, before.version);
  await refused(
    page,
    'edit.setMeta',
    { ids: [title], group: ref, name: 'x' },
    INVALID_ARGUMENT,
    'ids 和 group 要正好给一个',
  );

  // 5. 解锁，连标题编成外层组，再锁住里层
  await edit(page, 'edit.setMeta', { group: ref, locked: false }, '解锁');
  await refused(
    page,
    'edit.group',
    { ids: [title, logo[0]] },
    INVALID_ARGUMENT,
    '编组里的对象要一起选上',
  );
  const { group: outer } = await edit(page, 'edit.group', { ids: [title, ...logo] }, '外层组');
  assert.notEqual(outer, inner);
  await edit(page, 'edit.setMeta', { group: ref, locked: true }, '锁住里层');
  const nested = [
    [outer, null, false],
    [inner, '色标', true],
  ];
  assert.deepEqual(await groupsOf(page, [title, ...logo]), [
    [[outer, null, false]],
    nested,
    nested,
    nested,
  ]);

  // 6. 整个外层组复制一份：新的两层组，名字带上，锁不带
  const copy = await edit(
    page,
    'edit.duplicate',
    { ids: [title, ...logo], offset: [0, -60] },
    '复制对象',
  );
  assert.equal(copy.ids.length, 4);
  const copies = await looks(page, copy.ids);
  assert.ok(
    copies.every((object) => !object.locked),
    '锁不带',
  );
  const copiedTitle = copies.find((object) => object.kind === 'text' && object.name === '抬头');
  assert.ok(copiedTitle, JSON.stringify(copies));
  const [[newOuter]] = copiedTitle.groups;
  assert.ok(newOuter !== outer && newOuter !== inner, newOuter);
  const copiedLogo = copies.filter((object) => object !== copiedTitle);
  const [, [newInner]] = copiedLogo[0].groups;
  assert.ok(![outer, inner, newOuter].includes(newInner), newInner);
  assert.deepEqual(
    copiedLogo.map((object) => object.groups),
    copiedLogo.map(() => [
      [newOuter, null, false],
      [newInner, '色标', false],
    ]),
  );
  await screenshot(page, 'duplicated');

  // 7. 撤销到头和打开时一样，全部重做回来
  const done = await picture(page);
  const listedDone = await objects(page);
  const doneOutline = outline(listedDone);
  const steps = 7;
  for (let i = 0; i < steps; i++) await edit(page, 'history.undo', {}, `第 ${i + 1} 次撤销`);
  assert.equal(await differing(page, base, await picture(page)), 0, '撤销到头');
  assert.deepEqual(outline(await objects(page)), initial);
  for (let i = 0; i < steps; i++) await edit(page, 'history.redo', {}, `第 ${i + 1} 次重做`);
  assert.equal(await differing(page, done, await picture(page)), 0, '全部重做');
  assert.deepEqual(outline(await objects(page)), doneOutline);

  // 8. 增量保存
  const saved = await ask(page, 'doc.save', { mode: 'incremental' });
  assert.equal(saved.mode, 'incremental');
  const order = listedDone.map((object) => object.id);
  return { done, outline: doneOutline, logoAt: logo.map((id) => order.indexOf(id)), inner };
}

/** 第二次打开：组、名字、锁都在。解锁、取消外层组，完整保存。 */
async function reopenAndUngroup(page, first) {
  assert.equal(await differing(page, first.done, await picture(page)), 0, '重开的画面');
  const listed = await objects(page);
  assert.deepEqual(outline(listed), first.outline);
  const logo = first.logoAt.map((z) => listed[z].id);
  const ref = { pageId: await pageId(page), id: first.inner };
  await refused(page, 'edit.delete', { ids: [logo[0]] }, OBJECT_LOCKED, LOCKED_MESSAGE);
  await edit(page, 'edit.setMeta', { group: ref, locked: false }, '重开后解锁');
  await edit(page, 'edit.ungroup', { ids: [logo[0]] }, '取消外层组');
  assert.deepEqual(
    await groupsOf(page, logo),
    logo.map(() => [[first.inner, '色标', false]]),
  );
  assert.equal(await differing(page, first.done, await picture(page)), 0, '取消编组不改画面');
  const saved = await ask(page, 'doc.save', { mode: 'full' });
  assert.equal(saved.mode, 'full');
  return { outline: outline(await objects(page)) };
}

/** 第三次打开：和上次保存时一样。 */
async function reopenAgain(page, first, second) {
  assert.equal(await differing(page, first.done, await picture(page)), 0, '完整保存后重开的画面');
  assert.deepEqual(outline(await objects(page)), second.outline);
  await screenshot(page, 'reopened');
}

try {
  const first = await withApp(groupAndSave);
  const second = await withApp((page) => reopenAndUngroup(page, first));
  await withApp((page) => reopenAgain(page, first, second));
  console.log(JSON.stringify({ grouped: 2, locked: true, duplicated: 4, reopened: 2 }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
