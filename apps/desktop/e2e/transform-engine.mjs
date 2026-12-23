/**
 * `edit.transformEach`（《接口协议》6.5）的引擎部分：直接给引擎发命令，不经界面。画面用引擎渲染的位图来比。
 *
 * 样本是三页 100×100 mm，每页一个红色长条、一个蓝色的 L 形；另在第 2 页放一段文字，第 3 页放一个条码。
 *   三页上的三个对象各挪各的、放大、转 90°：一步，历史叫“变换 3 个对象” → 两页的 L 形和那段文字一起左右翻转
 *   （“翻转 3 个对象”）→ 有一项不行整条不做：条码翻转报 3005，没有的对象报 3002，版本号、画面不变 → 锁住一个
 *   对象，和别的一起变换报 3003 → 撤销三步和放好文字、条码时一样（画面逐像素相同、包围盒一个数不差），重做回来
 *   → 增量保存，关掉程序重开：一样，锁还在 → 解锁，几页的对象一起挪回原处。
 *
 * 另一份样本是一页两处用文字做的剪切（下面的词剪一块红色，上面的词剪一块蓝色）：单独挪、删剪切用的词报 3005 → 只挪
 * 蓝色块，剪切留在原地 → 上面的词和蓝色块一起挪，和直接写在新位置画出来的一样 → 撤销、重做、增量保存重开都在，再挪回来
 * 和打开时一样。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/transform-engine.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  vectorPdf,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const work = mkdtempSync(join(tmpdir(), 'magpdf-transform-engine-e2e-'));
const pdf = join(work, '三页.pdf');
/** 长条 [30, 200, 80, 220]，L 形 [150, 100, 210, 160]（PDF 用户空间，pt）。 */
const CONTENT =
  '1 0 0 rg 30 200 50 20 re f 0 0 1 rg 150 100 m 210 100 l 210 115 l 165 115 l 165 160 l 150 160 l h f';
writeFileSync(pdf, vectorPdf({ width: 100, height: 100 }, [CONTENT, CONTENT, CONTENT]), 'latin1');
const SIZE = (100 * 72) / 25.4;

/** 一页 100×100 mm、资源里有 Helvetica（叫 F1）的样本。 */
function wordPdf(content) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${SIZE} ${SIZE}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => {
    const at = out.length;
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, '0')} 00000 n \n`;
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

/** 一个当剪切用的词（`Tr` 7）和它剪的色块；`dx` 是整个往右挪多少。 */
const word = (y, paint, dx) =>
  `q BT /F1 60 Tf 7 Tr ${20 + dx} ${y} Td (XX) Tj ET ${paint[0]} ${dx} ${paint[1]} 290 130 re f Q`;
const clipped = (dx) => `${word(40, ['1 0 0 rg', 0], 0)} ${word(180, ['0 0 1 rg', 150], dx)}`;
const clipPdf = join(work, '文字剪切.pdf');
const movedPdf = join(work, '挪好的.pdf');
writeFileSync(clipPdf, wordPdf(clipped(0)), 'latin1');
writeFileSync(movedPdf, wordPdf(clipped(150)), 'latin1');

/** 参数不合法（`E_INVALID_ARGUMENT`）、没有这个对象、对象锁定。 */
const INVALID_ARGUMENT = 3005;
const NOT_FOUND = 3002;
const OBJECT_LOCKED = 3003;

/** 问引擎一个方法，参数里自动带上当前文档。 */
async function ask(page, method, params) {
  const doc = await engineDoc(page);
  return engineRequest(page, method, { docId: doc.docId, ...params });
}

/** 第 `index` 页的对象清单。 */
async function objects(page, index) {
  const { pageIds } = await engineDoc(page);
  return ask(page, 'obj.list', { pageId: pageIds[index] });
}

/** 三页的对象：类型、包围盒（原样，不取整）、锁定。 */
async function outlines(page) {
  const all = [];
  for (let index = 0; index < 3; index++) {
    const list = await objects(page, index);
    all.push(list.map(({ kind, bbox, locked }) => ({ kind, bbox, locked })));
  }
  return all;
}

/** 同 {@link outlines}，包围盒取到 0.1 pt（内容流里的数字位数有限，重开后差在更后面）。 */
const rounded = (all) =>
  all.map((list) =>
    list.map((object) => ({ ...object, bbox: object.bbox.map((v) => Math.round(v * 10)) })),
  );

async function bbox(page, index, id) {
  const found = (await objects(page, index)).find((object) => object.id === id);
  assert.ok(found, `第 ${index + 1} 页没有对象 ${id}`);
  return found.bbox;
}

async function assertBox(page, index, id, expected, what) {
  const actual = await bbox(page, index, id);
  assert.ok(
    actual.every((value, i) => Math.abs(value - expected[i]) <= 0.01),
    `${what}：${JSON.stringify(actual)} 应该是 ${JSON.stringify(expected)}`,
  );
}

/** 按包围盒找对象（差 1 pt 以内算数）。 */
async function find(page, index, box) {
  const list = await objects(page, index);
  const found = list.filter((object) => object.bbox.every((v, i) => Math.abs(v - box[i]) <= 1));
  assert.equal(found.length, 1, `第 ${index + 1} 页 ${box}：${JSON.stringify(list)}`);
  return found[0].id;
}

/** 引擎把三页各画成 PNG（Base64）。 */
async function pictures(page) {
  const { pageIds } = await engineDoc(page);
  const all = [];
  for (const pageId of pageIds) {
    const region = await ask(page, 'render.region', { pageId, rect: [0, 0, SIZE, SIZE], dpi: 72 });
    all.push(region.png);
  }
  return all;
}

/** 两张画面里有一个颜色分量不一样的像素个数；大小不一样是 -1。 */
function differing(page, a, b) {
  return page.evaluate(
    async ([a, b]) => {
      const pixels = async (text) => {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height);
      };
      const [first, second] = [await pixels(a), await pixels(b)];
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

/** 三页画面各差多少像素。 */
async function differences(page, a, b) {
  const all = [];
  for (let i = 0; i < 3; i++) all.push(await differing(page, a[i], b[i]));
  return all;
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

/** 引擎按这个错误码拒绝，版本号不变。给了 `message` 就核对说明。 */
async function refused(page, method, params, code, message) {
  const doc = await engineDoc(page);
  const result = await engineTry(page, method, {
    docId: doc.docId,
    baseVersion: doc.version,
    ...params,
  });
  const what = `${method} ${JSON.stringify(params)}`;
  assert.equal(result.err?.code, code, `${what}：${JSON.stringify(result)}`);
  if (message) assert.equal(result.err.data?.detail ?? result.err.message, message, what);
  assert.equal((await engineDoc(page)).version, doc.version, `${what}：版本号不该变`);
}

/** 历史记录里做到哪一步、最后一步叫什么。 */
async function history(page) {
  const list = await ask(page, 'history.list', {});
  return { current: list.current, label: list.entries[list.current - 1]?.label };
}

const item = (id, ...matrix) => ({ ids: [id], matrix });
const move = (dx, dy) => [1, 0, 0, 1, dx, dy];
/** 绕 x = `at` 左右翻。 */
const mirror = (at) => [-1, 0, 0, 1, 2 * at, 0];

async function withApp(body, file = pdf) {
  const { app, port, scratch } = await launchApp(appBin, [file]);
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    return await body(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(200);
    await cleanUp(scratch);
  }
}

/** 第一次打开：几页一起变换、翻转、拒绝、撤销重做、增量保存。返回重开时要比的东西。 */
async function transformAndSave(page) {
  const bars = [];
  const ells = [];
  for (let index = 0; index < 3; index++) {
    bars.push(await find(page, index, [30, 200, 80, 220]));
    ells.push(await find(page, index, [150, 100, 210, 160]));
  }
  const { pageIds } = await engineDoc(page);
  const place = async (index, type, content, at) => {
    const before = new Set((await objects(page, index)).map((object) => object.id));
    await edit(page, 'comp.place', { pageId: pageIds[index], type, params: { content }, at }, type);
    const added = (await objects(page, index)).filter((object) => !before.has(object.id));
    assert.equal(added.length, 1, `${type}：${JSON.stringify(added)}`);
    return added[0].id;
  };
  const text = await place(1, 'text', 'Text', [40, 80]);
  const code = await place(2, 'code128', 'MAG123456', [60, 70]);

  const base = await pictures(page);
  const initial = await outlines(page);
  const steps = (await history(page)).current;

  // 1. 三页一起：第 1 页挪，第 2 页放大 1.5 倍（左下角不动），第 3 页绕中心转 90°
  const version = (await engineDoc(page)).version;
  const moved = await edit(
    page,
    'edit.transformEach',
    {
      items: [
        item(bars[0], ...move(12, -8)),
        item(ells[1], 1.5, 0, 0, 1.5, -75, -50),
        item(bars[2], 0, 1, -1, 0, 265, 155),
      ],
    },
    '几页一起变换',
  );
  assert.equal(moved.version, version + 1, '一步');
  assert.deepEqual(await history(page), { current: steps + 1, label: '变换 3 个对象' });
  await assertBox(page, 0, bars[0], [42, 192, 92, 212], '挪');
  await assertBox(page, 1, ells[1], [150, 100, 240, 190], '放大');
  await assertBox(page, 2, bars[2], [45, 185, 65, 235], '旋转');

  // 2. 翻转：两页的 L 形和第 2 页的文字（文字组件可以翻）
  const beforeFlip = await pictures(page);
  const textBox = await bbox(page, 1, text);
  const textMiddle = (textBox[0] + textBox[2]) / 2;
  await edit(
    page,
    'edit.transformEach',
    {
      items: [
        item(ells[0], ...mirror(180)),
        item(ells[2], ...mirror(180)),
        item(text, ...mirror(textMiddle)),
      ],
      label: 'flip',
    },
    '翻转',
  );
  assert.equal((await history(page)).label, '翻转 3 个对象');
  await assertBox(page, 0, ells[0], [150, 100, 210, 160], '绕中线翻，外框不变');
  const flipped = await differences(page, beforeFlip, await pictures(page));
  assert.ok(
    flipped.every((count) => count > 100),
    `三页都变了：${flipped}`,
  );

  // 3. 有一项不行，整条不做
  const codeBox = await bbox(page, 2, code);
  const current = await pictures(page);
  await refused(
    page,
    'edit.transformEach',
    { items: [item(bars[0], ...move(5, 0)), item(code, ...mirror((codeBox[0] + codeBox[2]) / 2))] },
    INVALID_ARGUMENT,
    '条码翻转以后扫不出来，不能翻转',
  );
  await refused(
    page,
    'edit.transformEach',
    { items: [item(bars[0], ...move(5, 0)), item(999999, ...move(5, 0))] },
    NOT_FOUND,
  );
  await refused(
    page,
    'edit.transformEach',
    { items: [item(bars[0], ...move(5, 0)), item(bars[0], ...move(1, 0))] },
    INVALID_ARGUMENT,
    '同一个对象列了两次',
  );
  assert.deepEqual(await differences(page, current, await pictures(page)), [0, 0, 0], '什么也没改');

  // 4. 锁住第 2 页的长条：和别的一起变换整条不做
  await edit(page, 'edit.setMeta', { ids: [bars[1]], locked: true }, '锁定');
  await refused(
    page,
    'edit.transformEach',
    { items: [item(bars[0], ...move(5, 0)), item(bars[1], ...move(5, 0))] },
    OBJECT_LOCKED,
    '对象已锁定，先解锁再改',
  );

  // 5. 撤销三步（锁定、翻转、变换）和放好文字、条码时一样，重做回来
  const done = await pictures(page);
  const outline = await outlines(page);
  for (let i = 0; i < 3; i++) await edit(page, 'history.undo', {}, `第 ${i + 1} 次撤销`);
  assert.deepEqual(await differences(page, base, await pictures(page)), [0, 0, 0], '撤销的画面');
  assert.deepEqual(await outlines(page), initial, '撤销后包围盒一个数不差');
  for (let i = 0; i < 3; i++) await edit(page, 'history.redo', {}, `第 ${i + 1} 次重做`);
  assert.deepEqual(await differences(page, done, await pictures(page)), [0, 0, 0], '重做的画面');
  assert.deepEqual(await outlines(page), outline, '重做后包围盒一个数不差');

  // 6. 增量保存
  const saved = await ask(page, 'doc.save', { mode: 'incremental' });
  assert.equal(saved.mode, 'incremental');
  return { done, outline: rounded(outline), bars: bars.length };
}

/** 第二次打开：和保存时一样，锁还在。解锁后几页一起挪回原处。 */
async function reopen(page, first) {
  assert.deepEqual(await differences(page, first.done, await pictures(page)), [0, 0, 0], '重开');
  assert.deepEqual(rounded(await outlines(page)), first.outline);
  const bar = [
    await find(page, 0, [42, 192, 92, 212]),
    await find(page, 1, [30, 200, 80, 220]),
    await find(page, 2, [45, 185, 65, 235]),
  ];
  await refused(
    page,
    'edit.transformEach',
    { items: [item(bar[0], ...move(-12, 8)), item(bar[1], ...move(1, 0))] },
    OBJECT_LOCKED,
  );
  await edit(page, 'edit.setMeta', { ids: [bar[1]], locked: false }, '解锁');
  await edit(
    page,
    'edit.transformEach',
    { items: [item(bar[0], ...move(-12, 8)), item(bar[2], 0, -1, 1, 0, -155, 265)] },
    '挪回原处',
  );
  await assertBox(page, 0, bar[0], [30, 200, 80, 220], '挪回');
  await assertBox(page, 2, bar[2], [30, 200, 80, 220], '转回');
}

/** 两处文字剪切：上面的词和它剪的色块一起挪，拆开来挪、删的不做。`moved` 是直接写在新位置的画面。 */
async function moveClippedWord(page, moved) {
  const shown = async () => (await pictures(page))[0];
  const base = await shown();
  const list = await objects(page, 0);
  assert.deepEqual(
    list.map((object) => object.kind),
    ['text', 'path', 'text', 'path'],
  );
  const [, red, upper, blue] = list.map((object) => object.id);
  const together = (dx) => ({ items: [item(upper, ...move(dx, 0)), item(blue, ...move(dx, 0))] });

  const MOVE_TEXT = '这行文字用来剪切别的对象，和被它剪的一起选中再移动';
  await refused(
    page,
    'edit.transform',
    { ids: [upper], matrix: move(20, 0) },
    INVALID_ARGUMENT,
    MOVE_TEXT,
  );
  await refused(
    page,
    'edit.transformEach',
    { items: [item(upper, ...move(20, 0)), item(red, ...move(20, 0))] },
    INVALID_ARGUMENT,
    MOVE_TEXT,
  );
  await refused(
    page,
    'edit.delete',
    { ids: [upper] },
    INVALID_ARGUMENT,
    '这行文字用来剪切别的对象，和被它剪的一起选中再删除',
  );
  assert.equal(await differing(page, base, await shown()), 0, '什么也没改');

  // 色块比字大，只挪色块画面不变：剪切留在原地
  await edit(page, 'edit.transform', { ids: [blue], matrix: move(10, 0) }, '色块在字里挪');
  assert.equal(await differing(page, base, await shown()), 0, '剪切没动');
  await edit(page, 'history.undo', {}, '撤销');

  await edit(page, 'edit.transformEach', together(150), '词和色块一起挪');
  assert.equal(await differing(page, moved, await shown()), 0, '和写在新位置的一样');
  assert.ok((await differing(page, base, await shown())) > 100);
  await edit(page, 'history.undo', {}, '撤销');
  assert.equal(await differing(page, base, await shown()), 0, '撤销的画面');
  await edit(page, 'history.redo', {}, '重做');
  assert.equal(await differing(page, moved, await shown()), 0, '重做的画面');
  const saved = await ask(page, 'doc.save', { mode: 'incremental' });
  assert.equal(saved.mode, 'incremental');
  return base;
}

/** 重开：还是挪好的样子，再挪回去和打开时一样。 */
async function moveClippedWordBack(page, moved, base) {
  const shown = async () => (await pictures(page))[0];
  assert.equal(await differing(page, moved, await shown()), 0, '重开');
  const [, , upper, blue] = (await objects(page, 0)).map((object) => object.id);
  await edit(
    page,
    'edit.transformEach',
    { items: [item(upper, ...move(-150, 0)), item(blue, ...move(-150, 0))] },
    '挪回原处',
  );
  assert.equal(await differing(page, base, await shown()), 0, '挪回原处');
}

try {
  const first = await withApp(transformAndSave);
  await withApp((page) => reopen(page, first));
  const moved = await withApp(async (page) => (await pictures(page))[0], movedPdf);
  const base = await withApp((page) => moveClippedWord(page, moved), clipPdf);
  await withApp((page) => moveClippedWordBack(page, moved, base), clipPdf);
  console.log(
    JSON.stringify({ pages: first.bars, flipped: 3, refused: 5, reopened: true, textClips: true }),
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
