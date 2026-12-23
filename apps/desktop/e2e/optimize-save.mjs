/**
 * 优化保存（方案 9.1）：直接调主进程命令 `choose_optimize_path`、`optimize_save`，`job.*` 事件在页面里订阅着。存到哪
 * 里用 MAGPDF_OPTIMIZE_OUTPUT 指定，不弹系统对话框。走一遍：
 *   打开一份有三张一样大图的 PDF → 挪一张图、插一张空白页（都不存）→ 没选地方时 `optimize_save` 报错 → 选地方、优化
 *   保存：进度按页报，`job.done` 带原来和优化后的大小，优化后小得多；选一次只能用一次；开着的文档和原文件不变，放
 *   快照的临时目录删掉了 → 界面直接调 `doc.writeCopy` 被拒 → 另起一次打开优化出来的那一份：两页，导出的图和原来那份
 *   （带着没存的修改）逐字节一样 → 选到正开着的文档上报错；已签名、加密的文档 `doc.open` 带着标记，选地方时就报错。
 *   另外：选好地方以后引擎重启了（文档编号重新分配），`optimize_save` 报 1002、不写文件，重新选一次能存。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/optimize-save.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON。文件写在临时目录里，跑完删掉。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  engineRequest,
  engineTry,
  enginePid,
  invokeTry,
  launchApp,
  repo,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);

const IMAGE_WIDTH = 400;
const IMAGE_HEIGHT = 300;

/** 压不小的彩色噪声（线性同余序列），这样变小只能靠合并。 */
function noise(length) {
  const data = Buffer.alloc(length);
  let state = 1;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    data[i] = state >>> 16;
  }
  return data;
}

/** 按对象（从 1 号起，1 号是目录）拼一份 PDF，交叉引用表按实际字节算。 */
function pdfOf(objects, trailerExtra = '') {
  const parts = [Buffer.from('%PDF-1.7\n')];
  let length = parts[0].length;
  const offsets = objects.map((body, index) => {
    const at = length;
    const part = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      Buffer.from(body),
      Buffer.from('\nendobj\n'),
    ]);
    parts.push(part);
    length += part.length;
    return at;
  });
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) tail += `${String(at).padStart(10, '0')} 00000 n \n`;
  tail += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra} >>\nstartxref\n${length}\n%%EOF\n`;
  parts.push(Buffer.from(tail));
  return Buffer.concat(parts);
}

/** 一页 600×400 pt，上面三张内容一样、各写各的图（没压缩）。 */
function threeImages() {
  const pixels = noise(IMAGE_WIDTH * IMAGE_HEIGHT * 3);
  const stream = (dict, data) =>
    Buffer.concat([
      Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`),
      data,
      Buffer.from('\nendstream'),
    ]);
  const image = stream(
    `/Type /XObject /Subtype /Image /Width ${IMAGE_WIDTH} /Height ${IMAGE_HEIGHT} /ColorSpace /DeviceRGB /BitsPerComponent 8`,
    pixels,
  );
  const content = [20, 210, 400].map((x, i) => `q 180 0 0 135 ${x} 200 cm /Im${i} Do Q`).join('\n');
  return pdfOf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R /Im1 6 0 R /Im2 7 0 R >> >> >>',
    stream('', Buffer.from(content)),
    image,
    image,
    image,
  ]);
}

/** 一页、带一个签名域的 PDF（签名是假的，PDFium 只看有没有签名域）。 */
const SIGNED = pdfOf([
  '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /SigFlags 3 >> >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Annots [4 0 R] >>',
  '<< /FT /Sig /T (Signature1) /Type /Annot /Subtype /Widget /Rect [0 0 0 0] /P 3 0 R /V 5 0 R >>',
  '<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 0 0 0] /Contents <00> >>',
]);

/** 标准安全处理器（40 位 RC4），两个口令都是空的，打开不用输口令。O、U 按空口令和这个 /ID 算好。 */
const ENCRYPTED = pdfOf(
  [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
    '<< /Filter /Standard /V 1 /R 2 /P -4 /O <2055C756C72E1AD702608E8196ACAD447AD32D17CFF583235F6DD15FED7DAB67> /U <B6271BB74F4FD4BF931172DCDE8682912EDC27B84AD0DC7CB83DC19FB91734D5> >>',
  ],
  '/Encrypt 4 0 R /ID [<000102030405060708090A0B0C0D0E0F> <000102030405060708090A0B0C0D0E0F>]',
);

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const source = join(scratch, '三张图.pdf');
const original = threeImages();
writeFileSync(source, original);
const signed = join(scratch, '已签名.pdf');
const encrypted = join(scratch, '加密.pdf');
writeFileSync(signed, SIGNED);
writeFileSync(encrypted, ENCRYPTED);
const outFolder = join(scratch, '优化');
const output = join(outFolder, '优化结果.pdf');
const picturesBefore = join(scratch, '原来');
const picturesAfter = join(scratch, '优化后');
for (const dir of [outFolder, picturesBefore, picturesAfter]) mkdirSync(dir);
const summary = {};
let scratch2;

const listing = (dir) => readdirSync(dir).sort();

/** 打开的文档里标题是 `title` 的那一份。 */
async function docOf(page, title) {
  const opened = await invokeTry(page, 'open_documents');
  const info = opened.ok.find((doc) => doc.title === title);
  assert.ok(info, `没有打开 ${title}`);
  const snapshot = await engineRequest(page, 'doc.snapshot', { docId: info.docId });
  return { info, docId: info.docId, snapshot };
}

/** 订阅主进程发给界面的任务事件，攒在 `window.__jobs` 里。 */
function watchJobs(page) {
  return page.evaluate(() => {
    window.__jobs = [];
    const tauri = window.__TAURI_INTERNALS__;
    return tauri.invoke('plugin:event|listen', {
      event: 'engine-event',
      target: { kind: 'Any' },
      handler: tauri.transformCallback((event) => {
        if (event.payload.method.startsWith('job.')) window.__jobs.push(event.payload);
      }),
    });
  });
}

/** 这个任务的全部事件，按到的先后。 */
function jobEvents(page, jobId) {
  return page.evaluate(
    (jobId) => window.__jobs.filter((event) => event.params.jobId === jobId),
    jobId,
  );
}

/** 等任务结束，返回它的全部事件，最后一个是 `job.done` 或 `job.failed`。 */
function jobEnd(page, jobId) {
  return waitFor(
    '任务结束',
    async () => {
      const events = await jobEvents(page, jobId);
      return events.some((event) => event.method !== 'job.progress') ? events : null;
    },
    120_000,
    100,
  );
}

/** 整份文档按 100 dpi 导出成 PNG（目标文件夹由环境变量定），返回按页号排的文件内容。 */
async function pictures(page, docId, pageIds, folder) {
  const started = await invokeTry(page, 'export_images', {
    params: {
      docId,
      pageIds,
      pageNumbers: pageIds.map((_, i) => i + 1),
      hidden: [],
      only: [],
      format: 'png',
      dpi: 100,
      quality: 90,
      backdrop: true,
    },
  });
  assert.ok(started.ok, `export_images：${JSON.stringify(started.err)}`);
  const events = await jobEnd(page, started.ok.jobId);
  assert.equal(events.at(-1).method, 'job.done', JSON.stringify(events));
  return listing(folder).map((name) => readFileSync(join(folder, name)));
}

async function optimizeWithUnsavedChanges() {
  const { app, port } = await launchApp(appBin, [source], {
    scratch,
    env: { MAGPDF_OPTIMIZE_OUTPUT: output, MAGPDF_EXPORT_OUTPUT: picturesBefore },
  });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await watchJobs(page);

    // 两处没存的修改：挪第一张图，末尾插一张空白页
    let doc = await docOf(page, '三张图.pdf');
    const [{ pageId }] = doc.snapshot.pages;
    const objects = await engineRequest(page, 'obj.list', { docId: doc.docId, pageId });
    assert.equal(objects.length, 3, JSON.stringify(objects));
    const { version } = await engineRequest(page, 'edit.transform', {
      docId: doc.docId,
      baseVersion: doc.snapshot.version,
      ids: [objects[0].id],
      matrix: [1, 0, 0, 1, 0, -150],
    });
    await engineRequest(page, 'page.insert', {
      docId: doc.docId,
      baseVersion: version,
      at: 1,
      source: { blank: { width: 200, height: 100 } },
    });
    doc = await docOf(page, '三张图.pdf');
    assert.equal(doc.snapshot.pages.length, 2);

    // 没选地方不能存
    const early = await invokeTry(page, 'optimize_save', { docId: doc.docId });
    assert.match(early.err?.message ?? '', /还没有选好/, JSON.stringify(early));

    const chosen = await invokeTry(page, 'choose_optimize_path', { docId: doc.docId });
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
    const started = await invokeTry(page, 'optimize_save', { docId: doc.docId });
    assert.ok(started.ok, `optimize_save：${JSON.stringify(started.err)}`);
    assert.equal(started.ok.name, '优化结果.pdf');
    // 选一次只能用一次
    const again = await invokeTry(page, 'optimize_save', { docId: doc.docId });
    assert.match(again.err?.message ?? '', /还没有选好/, JSON.stringify(again));
    const events = await jobEnd(page, started.ok.jobId);
    const done = events.at(-1);
    assert.equal(done.method, 'job.done', JSON.stringify(events));
    assert.equal(done.params.kind, 'optimize');
    assert.equal(done.params.pages, 2);
    assert.ok(done.params.document == null, '优化保存不打开新文档');
    assert.deepEqual(
      events.slice(0, -1).map((event) => [event.params.done, event.params.total]),
      [
        [1, 2],
        [2, 2],
      ],
    );
    const written = statSync(output).size;
    assert.deepEqual(done.params.optimized, {
      before: original.length,
      after: written,
      fallback: false,
    });
    assert.ok(written < original.length / 2, `${original.length} → ${written}`);
    assert.deepEqual(listing(outFolder), ['优化结果.pdf'], '没有留下临时文件');
    summary.bytes = { before: original.length, after: written };

    // 开着的文档还是原来的文件、原来没存的状态；放快照的临时目录删掉了
    const after = await docOf(page, '三张图.pdf');
    assert.equal(after.info.path, doc.info.path);
    assert.equal(after.snapshot.version, doc.snapshot.version);
    assert.ok(readFileSync(source).equals(original), '原文件没有动');
    const spool = join(scratch, 'data', 'local', 'print');
    await waitFor('快照删掉', () => !existsSync(spool) || listing(spool).length === 0, 10_000);

    const direct = await engineTry(page, 'doc.writeCopy', {
      docId: doc.docId,
      path: join(outFolder, '直接.pdf'),
    });
    assert.ok(direct.err, '界面不能直接调 doc.writeCopy');
    assert.deepEqual(listing(outFolder), ['优化结果.pdf']);

    const pageIds = after.snapshot.pages.map((entry) => entry.pageId);
    return await pictures(page, after.docId, pageIds, picturesBefore);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

async function openTheResult(expected) {
  scratch2 = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  // 最后一份是活动文档
  const { app, port } = await launchApp(appBin, [signed, encrypted, output], {
    scratch: scratch2,
    env: { MAGPDF_OPTIMIZE_OUTPUT: output, MAGPDF_EXPORT_OUTPUT: picturesAfter },
  });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await watchJobs(page);
    const doc = await docOf(page, '优化结果.pdf');
    const pageIds = doc.snapshot.pages.map((entry) => entry.pageId);
    assert.equal(pageIds.length, 2, '没存的空白页也在');
    const actual = await pictures(page, doc.docId, pageIds, picturesAfter);
    assert.equal(actual.length, expected.length);
    for (const [i, picture] of actual.entries()) {
      assert.ok(picture.equals(expected[i]), `第 ${i + 1} 页画得不一样`);
    }
    summary.pages = actual.length;

    const before = readFileSync(output);
    const refused = await invokeTry(page, 'choose_optimize_path', { docId: doc.docId });
    assert.match(refused.err?.message ?? '', /正开着/, JSON.stringify(refused));

    // 签过名的、加密的：问存到哪里之前就拒绝，界面从文档信息里就知道
    for (const [title, flag, code, message] of [
      ['已签名.pdf', 'signed', 2008, /已签名/],
      ['加密.pdf', 'encrypted', 2005, /^加密的文档不能优化保存$/],
    ]) {
      const { info, docId } = await docOf(page, title);
      assert.equal(info[flag], true, JSON.stringify(info));
      const answer = await invokeTry(page, 'choose_optimize_path', { docId });
      assert.equal(answer.err?.code, code, JSON.stringify(answer));
      assert.match(answer.err.message, message);
    }
    assert.ok(readFileSync(output).equals(before));
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

/** 选好地方之后、存之前引擎重启：旧编号可能是别的文档了，不能照着存。 */
async function restartBetweenTheSteps() {
  const folder = join(scratch, '重启');
  mkdirSync(folder);
  const files = ['甲.pdf', '乙.pdf'].map((name) => join(folder, name));
  for (const file of files) writeFileSync(file, original);
  const target = join(folder, '乙-优化.pdf');
  const { app, port } = await launchApp(appBin, files, {
    scratch,
    env: { MAGPDF_OPTIMIZE_OUTPUT: target },
  });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await watchJobs(page);
    const { docId } = await docOf(page, '乙.pdf');
    const chosen = await invokeTry(page, 'choose_optimize_path', { docId });
    assert.equal(chosen.ok, true, JSON.stringify(chosen));

    const pid = enginePid(app.pid);
    assert.ok(pid, '找到引擎进程');
    process.kill(pid);
    await page.waitForSelector('.mg-notice', { timeout: 15_000 });
    await tilesSettled(page, 1);

    const stale = await invokeTry(page, 'optimize_save', { docId });
    assert.equal(stale.err?.code, 1002, JSON.stringify(stale));
    const forgotten = await invokeTry(page, 'optimize_save', { docId });
    assert.match(forgotten.err?.message ?? '', /还没有选好/, JSON.stringify(forgotten));
    assert.ok(!existsSync(target), '没有写出文件');

    // 旧画面一直是齐的，上面等瓦片看不出引擎补开好了没有：等它答得上来
    const fresh = await waitFor(
      '引擎重启后补开了文档',
      () => docOf(page, '乙.pdf').catch(() => null),
      15_000,
    );
    const again = await invokeTry(page, 'choose_optimize_path', { docId: fresh.docId });
    assert.equal(again.ok, true, JSON.stringify(again));
    const started = await invokeTry(page, 'optimize_save', { docId: fresh.docId });
    assert.ok(started.ok, `optimize_save：${JSON.stringify(started.err)}`);
    const events = await jobEnd(page, started.ok.jobId);
    assert.equal(events.at(-1).method, 'job.done', JSON.stringify(events));
    assert.ok(statSync(target).size < original.length / 2);
    for (const file of files) assert.ok(readFileSync(file).equals(original), '原文件没有动');
    summary.restart = stale.err.code;
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

const expected = await optimizeWithUnsavedChanges();
await restartBetweenTheSteps();
await openTheResult(expected);
console.log(JSON.stringify(summary));
await cleanUp(scratch);
if (scratch2) await cleanUp(scratch2);
