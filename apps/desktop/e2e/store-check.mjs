/**
 * 端到端：存为模板时的检查（方案 10.3，《交互设计》6.2）。
 *
 * 自己拼一份四页的 PDF（在 text-truetype-embedded.pdf 后面追加一段增量更新）：第 1 页是样本原来的内容（子集字体
 * MagSynthGeo，这台电脑上没有）加一个方块；第 2、3 页共用一条内容流，保真校验过不了；第 4 页是一张扫描图（用
 * System.Drawing 画的）。设置里关掉自动识别。
 *
 *   打开 → 图层面板里锁定第 1 页最上面的方块 → 文件 > 存储为模板…：页面、扫描页、字体、锁定四行的话都对
 *   → 点“识别这几页”，识别完那一行打勾 → 存，状态栏说写入了 1 页的文字层
 *   → 从模板新建：第 4 页有文字（引擎说不是纯扫描页，搜得到），锁着的方块还锁着，再开“存储为模板…”没有
 *     扫描页那一行
 *
 * 要先有本机的 OCR 模型（`models/fetch-models.ps1`）。先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/store-check.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/store-check-*.png。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  connect,
  engineDoc,
  engineRequest,
  isRunning,
  launchApp,
  newFromTemplate,
  repo,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const shot = (page, name) => page.screenshot({ path: join(shots, `store-check-${name}.png`) });

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-store-check-'));
// 关掉自动识别：扫描页留给对话框里的“识别这几页”
const roaming = join(scratch, 'data', 'roaming');
mkdirSync(roaming, { recursive: true });
writeFileSync(
  join(roaming, 'settings.json'),
  JSON.stringify({ fmt: 1, ocr: { autoStart: false } }),
);

/** 扫描图的像素大小 */
const SCAN = { width: 1600, height: 1200 };

/** 一张白底黑字的 JPEG，当扫描图用。 */
function scanImage(path) {
  const script = [
    'Add-Type -AssemblyName System.Drawing',
    `$bitmap = New-Object System.Drawing.Bitmap ${SCAN.width}, ${SCAN.height}`,
    '$graphics = [System.Drawing.Graphics]::FromImage($bitmap)',
    '$graphics.Clear([System.Drawing.Color]::White)',
    "$graphics.TextRenderingHint = 'AntiAliasGridFit'",
    "$font = New-Object System.Drawing.Font 'Arial', 64",
    "$lines = 'PACKING LIST', 'INVOICE NO. MAG2026', 'CONSIGNEE: SHANGHAI PORT'",
    'for ($i = 0; $i -lt $lines.Count; $i++) {' +
      ' $graphics.DrawString($lines[$i], $font, [System.Drawing.Brushes]::Black, 80, 120 + 260 * $i) }',
    '$bitmap.Save($env:SCAN_IMAGE, [System.Drawing.Imaging.ImageFormat]::Jpeg)',
  ].join('; ');
  execFileSync('powershell', ['-NoProfile', '-Command', script], {
    env: { ...process.env, SCAN_IMAGE: path },
  });
  return readFileSync(path);
}

/** 在样本 PDF 后面追加增量更新：页树改成四页，第 1 页换内容流（多一个方块），另加第 2–4 页。 */
function fourPages(jpeg) {
  const original = readFileSync(join(repo, 'tests/corpus/synthetic/text-truetype-embedded.pdf'));
  const text = original.toString('latin1');
  const previous = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(text)[1]);
  const header = /\n6 0 obj\s*<<\s*\/Length (\d+)\s*>>\s*stream\r?\n/.exec(text);
  const start = header.index + header[0].length;
  const first = text.slice(start, start + Number(header[1]));

  const chunks = [original, Buffer.from('\n')];
  let length = original.length + 1;
  const offsets = new Map();
  const push = (data) => {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id, dictionary, stream) => {
    offsets.set(id, length);
    if (stream === undefined) {
      push(`${id} 0 obj\n${dictionary}\nendobj\n`);
      return;
    }
    push(`${id} 0 obj\n${dictionary}\nstream\n`);
    push(stream);
    push('\nendstream\nendobj\n');
  };
  const content = (id, operators) => object(id, `<< /Length ${operators.length} >>`, operators);
  const textPage = (id, contents, fonts) =>
    object(
      id,
      `<< /Type /Page /Parent 1 0 R /MediaBox [0 0 300 200] ` +
        `/Resources << /Font << ${fonts} >> >> /Contents ${contents} 0 R >>`,
    );

  object(1, '<< /Type /Pages /Kids [7 0 R 11 0 R 12 0 R 13 0 R] /Count 4 >>');
  textPage(7, 10, '/F1 2 0 R /FT 5 0 R');
  content(10, `${first}\nq 0.2 0.4 0.8 rg 220 20 50 30 re f Q`);
  textPage(11, 14, '/F1 2 0 R');
  textPage(12, 14, '/F1 2 0 R');
  content(14, 'BT /F1 14 Tf 30 150 Td (SHARED CONTENT) Tj ET 1 0.8 0 rg 30 40 120 60 re f');
  object(
    13,
    '<< /Type /Page /Parent 1 0 R /MediaBox [0 0 400 300] ' +
      '/Resources << /XObject << /Im0 15 0 R >> >> /Contents 16 0 R >>',
  );
  object(
    15,
    `<< /Type /XObject /Subtype /Image /Width ${SCAN.width} /Height ${SCAN.height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`,
    jpeg,
  );
  content(16, 'q 400 0 0 300 0 0 cm /Im0 Do Q');

  const xref = length;
  const entries = [...offsets]
    .sort(([a], [b]) => a - b)
    .map(([id, offset]) => `${id} 1\n${String(offset).padStart(10, '0')} 00000 n \n`);
  push(`xref\n${entries.join('')}`);
  push(
    `trailer\n<< /Size 17 /Root 8 0 R /Info 9 0 R /Prev ${previous} >>\n` +
      `startxref\n${xref}\n%%EOF\n`,
  );
  return Buffer.concat(chunks);
}

const source = join(scratch, 'four-pages.pdf');
writeFileSync(source, fourPages(scanImage(join(scratch, 'scan.jpg'))));

/** 活动文档的编号。 */
const activeId = (page) => page.evaluate(() => window.__magpdf.store.getState().activeDocumentId);

/** 对话框里检查的几行：`{ pages: { state, lines }, … }`。 */
const rows = (dialog) =>
  dialog.locator('.mg-template-checks li').evaluateAll((items) =>
    Object.fromEntries(
      items.map((li) => [
        li.dataset.check,
        {
          state: li.dataset.state,
          lines: [...li.querySelectorAll('p')].map((p) => p.textContent),
        },
      ]),
    ),
  );

/** 等几行都查完。 */
const settledRows = (dialog, what) =>
  waitFor(
    what,
    async () => {
      const all = await rows(dialog);
      const list = Object.values(all);
      return list.length > 0 && list.every((row) => row.state !== 'busy') && all;
    },
    60_000,
    200,
  );

async function openStoreDialog(page) {
  await clickMenu(page, '文件', '存储为模板…');
  const dialog = page.locator('dialog[aria-label="存储为模板"]');
  await dialog.waitFor({ timeout: 15_000 });
  return dialog;
}

const LOCKED = '锁定了 1 个对象，从模板新建后它们不能被选中、修改';

const { app, port } = await launchApp(appBin, [source], { scratch });
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  const problems = [];
  page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
  await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
  await tilesSettled(page, 1);
  await waitFor(
    '问完哪些页是扫描页，自动识别是暂停的',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        const doc = state.documents[state.activeDocumentId];
        return doc.ocrAuto?.checked === true && doc.ocrAuto.paused && !doc.ocr;
      }),
    30_000,
  );
  const original = await activeId(page);
  const result = {};

  // 1. 图层面板里锁定第 1 页最上面的方块
  await page
    .locator('.dv-tab', { hasText: /^图层$/ })
    .first()
    .click();
  await page
    .locator('.mg-layers li.mg-layer-row')
    .first()
    .locator('.mg-layer-toggle')
    .nth(1)
    .click();
  const locked = await waitFor(
    '锁定了一个对象',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        const doc = state.documents[state.activeDocumentId];
        const found = doc.snapshot.pages[0].objects.filter((object) => object.locked);
        return found.length === 1 ? found[0] : null;
      }),
    10_000,
  );
  assert.equal(locked.type, 'path', `锁的是那个方块：${JSON.stringify(locked)}`);

  // 2. 存储为模板：四行
  let dialog = await openStoreDialog(page);
  const before = await settledRows(dialog, '检查都查完了');
  assert.deepEqual(before, {
    pages: { state: 'warn', lines: ['第 2、3 页原有的内容不能改，只能往上添加'] },
    scan: { state: 'warn', lines: ['第 4 页是扫描页，文字还没有识别，存成模板后搜不到、复制不了'] },
    fonts: {
      state: 'warn',
      lines: ['只带了用到的字：MagSynthGeo。这台电脑上也没有这些字体，改字时会换成别的字体'],
    },
    locks: { state: 'info', lines: [LOCKED] },
  });
  await shot(page, 'checks');

  // 3. 识别这几页
  await dialog.getByRole('button', { name: '识别这几页', exact: true }).click();
  const scan = await waitFor(
    '扫描页识别完',
    async () => {
      const row = (await rows(dialog)).scan;
      return row.state === 'ok' && row;
    },
    60_000,
    200,
  );
  assert.deepEqual(scan.lines, ['扫描页的文字已经识别，会一起存进模板']);
  result.recognized = await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].ocr[3].lines.map((line) => line.text);
  });
  assert.ok(
    result.recognized.some((text) => /PACKING\s*LIST/i.test(text)),
    `没认出扫描图上的字：${result.recognized.join(' / ')}`,
  );
  await shot(page, 'recognized');

  // 4. 存：先写文字层
  await dialog.getByLabel('名称', { exact: true }).fill('store-check');
  await dialog.getByRole('button', { name: '存入模板库', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 30_000 });
  result.status = await waitFor(
    '状态栏说存好了',
    () =>
      page.evaluate(() => {
        const text = window.__magpdf.store.getState().statusMessage?.text ?? '';
        return text.startsWith('已存储模板') ? text : null;
      }),
    30_000,
  );
  assert.equal(result.status, '已存储模板「store-check」，写入了 1 页的文字层');

  // 5. 从模板新建：第 4 页有文字，锁着的还锁着
  await newFromTemplate(page, 'store-check');
  await waitFor('新建出来了', async () => (await activeId(page)) !== original, 30_000);
  await tilesSettled(page, 1);
  const doc = await engineDoc(page);
  const kinds = await engineRequest(page, 'ocr.pageKinds', {
    docId: doc.docId,
    pageIds: doc.pageIds,
  });
  assert.equal(kinds.pages[3].kind, 'scanWithText', '扫描页带上了文字层');
  const list = (pageId) =>
    engineRequest(page, 'obj.list', { docId: doc.docId, pageId, offset: 0, limit: 2000 });
  assert.ok(
    (await list(doc.pageIds[3])).some((object) => object.ocrText),
    '第 4 页有识别文字层',
  );
  assert.equal((await list(doc.pageIds[0])).filter((object) => object.locked).length, 1);
  await shot(page, 'created');
  dialog = await openStoreDialog(page);
  const after = await settledRows(dialog, '新建的文档检查完了');
  assert.equal(after.scan, undefined, '已经有文字层的不算扫描页');
  assert.deepEqual(after.locks, { state: 'info', lines: [LOCKED] });
  result.after = after;
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 10_000 });

  assert.deepEqual(problems, [], '页面里没有抛异常');
  console.log(JSON.stringify(result));
  console.log('存为模板时的检查：通过');
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await new Promise((done) => setTimeout(done, 200));
  await cleanUp(scratch);
}
