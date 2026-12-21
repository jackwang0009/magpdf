/**
 * 运行日志、崩溃转储、诊断包、“关于”（方案 13.4）：日志、转储、诊断包里默认不能有客户的东西——
 * 文档内容、组件参数、识别出来的文字、文件名和路径、Windows 用户名、电脑名。
 *
 * 做法：造一份文件名、正文、组件内容都带着“特征串”的 PDF，把平时会碰到的事都做一遍——打开、改字、放条码、
 * 识别文字、保存、保存失败、界面脚本报错、强制结束引擎——再从“帮助 → 导出诊断包…”导出（不附文档）。
 * 把导出的 zip 解开，逐个文件、连同文件名，在字节里找：特征串、识别出来的每一行字、Windows 用户名、电脑名
 * （UTF-8 和 UTF-16LE 两种编码都找，不分大小写），一处命中都不行。接着核对：
 *   - 日志每一行都有时间、级别、来源（主进程、引擎）；启动时记了软件版本、Windows 版本、WebView2 版本、引擎启动；
 *     强制结束引擎之后记了退出码和引擎重启；界面脚本报错只记了错误类型名，没有错误消息；
 *   - 系统信息里该有的项都有，包里没有崩溃转储（这次没有崩溃）；
 *   - 再导出一份“附上当前文档”的：包里的文档就是磁盘上最后保存的那一份（有没保存的修改也是这一份）；
 *     从没保存过的新文档附不了，灰着并说明原因；
 *   - “关于”：名字、版本、PDFium、ONNX Runtime；第三方许可在程序旁边没有声明文件时说“安装版里才有”，
 *     有时显示全文（约 1 MB），打开和滚动都不卡；
 *   - WebView2 自己的崩溃转储只留在本机：它的崩溃库里“允许上传”是关着的（`webview_env.rs`）。
 * 崩溃转储本身（引擎故意崩溃一次，转储里没有私密内容）在 engine/magpdf-engine-proc/tests/crash_dump.rs 里测：
 * 发布版里没有让引擎崩溃的开关，这里测不了。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/diagnostics.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN    被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_NOTICES_FILE   测“第三方许可”用的声明文件，默认 target/installer/THIRD-PARTY-NOTICES.txt
 *                         （node scripts/generate-notices.mjs 生成）；测的时候临时复制到程序旁边，测完删掉。
 *                         程序旁边本来就有声明文件（拿 target/installer/staging 里的程序测）时先挪开，测完放回去
 *
 * 结果打印成一行 JSON。测试窗口不抢焦点，不动真实的鼠标键盘；数据目录在临时目录里，不碰真实的 %LOCALAPPDATA%\MagPDF。
 */
import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';
import {
  canvasIdle,
  cleanUp,
  connect,
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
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
const noticesSource = resolve(
  process.env.MAGPDF_NOTICES_FILE ?? join(repo, 'target/installer/THIRD-PARTY-NOTICES.txt'),
);
/** 程序读第三方许可声明的地方：和主程序在同一个目录。 */
const noticesBeside = join(dirname(appBin), 'THIRD-PARTY-NOTICES.txt');

// ---- 特征串：客户的东西，哪里都不许出现 ----
const FILE_STEM = '客户机密甲乙-FILE4417';
const BODY_FIRST = 'BODY8842QXZ';
const BODY_SECOND = 'SECOND5931LINE';
const EDITED_TEXT = 'EDIT7716机密乙丙';
const COMPONENT_CONTENT = 'COMP5529ZXV';
const UI_ERROR_TEXT = 'UIERR3305机密丁';
const UI_REJECT_TEXT = 'REJ6671机密戊';
const FEATURES = [
  FILE_STEM,
  'FILE4417',
  '客户机密甲乙',
  BODY_FIRST,
  BODY_SECOND,
  EDITED_TEXT,
  'EDIT7716',
  '机密乙丙',
  COMPONENT_CONTENT,
  UI_ERROR_TEXT,
  'UIERR3305',
  UI_REJECT_TEXT,
  'REJ6671',
];

const work = mkdtempSync(join(tmpdir(), 'magpdf-diag-e2e-'));
const pdf = join(work, `${FILE_STEM}.pdf`);
const exportPath = join(work, 'diag.zip');

/** 一页 A4：两行大字（带特征串）和一句普通的英文，Helvetica，不嵌入字体。 */
function featurePdf() {
  const content = [
    `BT /F1 24 Tf 60 420 Td (${BODY_FIRST}) Tj ET`,
    `BT /F1 24 Tf 60 370 Td (${BODY_SECOND}) Tj ET`,
    'BT /F1 14 Tf 60 330 Td (Ordinary words so that the recognizer has something to read.) Tj ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let out = '%PDF-1.7\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** 文件里所有流的内容（压缩过的解开，解不开的原样），拼成一个 latin1 字符串。 */
function streamText(bytes) {
  const text = bytes.toString('latin1');
  const parts = [];
  const pattern = /stream\r?\n/g;
  let match;
  while ((match = pattern.exec(text))) {
    const start = match.index + match[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) break;
    const raw = bytes.subarray(start, end);
    try {
      parts.push(inflateSync(raw).toString('latin1'));
    } catch {
      parts.push(raw.toString('latin1'));
    }
    pattern.lastIndex = end + 'endstream'.length;
  }
  return parts.join('\n');
}

/**
 * 读 zip（不借助别的程序）：返回每一项的名字、名字用的是不是 UTF-8 标志、解压后的内容。
 * 只认诊断包会用到的：存储和 deflate 两种压缩，没有 zip64。
 */
function readZip(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, '不是 zip 文件：找不到目录结尾');
  const count = buffer.readUInt16LE(eocd + 10);
  let at = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let index = 0; index < count; index++) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50, '中央目录的项对不上');
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const compressed = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const utf8 = (flags & 0x800) !== 0;
    const rawName = buffer.subarray(at + 46, at + 46 + nameLength);
    const name = rawName.toString(utf8 ? 'utf8' : 'latin1');
    assert.equal(buffer.readUInt32LE(local), 0x04034b50, `“${name}”的本地头对不上`);
    const dataAt = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(dataAt, dataAt + compressed);
    assert.ok(method === 0 || method === 8, `“${name}”用了没见过的压缩方式 ${method}`);
    entries.push({ name, utf8, rawName, data: method === 8 ? inflateRawSync(raw) : raw });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** 把 ASCII 大写字母换成小写（逐字节），不分大小写地找东西用。 */
function lowerAscii(buffer) {
  const copy = Buffer.from(buffer);
  for (let i = 0; i < copy.length; i++) if (copy[i] >= 0x41 && copy[i] <= 0x5a) copy[i] += 0x20;
  return copy;
}

/** 在 `texts`（名字 → 字节）里找 `needles`，UTF-8 和 UTF-16LE 两种编码，不分大小写。返回所有命中。 */
function findHits(files, needles) {
  const hits = [];
  const wanted = [...new Set(needles.filter((needle) => needle && needle.length >= 2))];
  for (const [name, bytes] of files) {
    const haystack = lowerAscii(bytes);
    for (const needle of wanted) {
      for (const [encoding, code] of [
        ['UTF-8', 'utf8'],
        ['UTF-16LE', 'utf16le'],
      ]) {
        const target = lowerAscii(Buffer.from(needle, code));
        const offset = haystack.indexOf(target);
        if (offset >= 0) hits.push({ file: name, needle, encoding, offset });
      }
    }
  }
  return hits;
}

/** 日志每一行的开头：时间、级别、来源。 */
const LOG_LINE =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} (?:INFO |WARN |ERROR) \[(主进程|引擎|任务进程)\] /;

const statusText = (page) =>
  page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null);

/** 打开“帮助”菜单，点 `item`。 */
async function chooseHelp(page, item) {
  await page.getByRole('button', { name: '帮助', exact: true }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}

/** 点一下画布的标尺交汇处（那里没有对象），让输入框交出焦点，之后按的快捷键才送到画布。 */
async function releaseFocus(page) {
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
}

function documentDirty(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.dirty;
  });
}

/** 第 1 页上第一段文字的中心在窗口里的位置。 */
function firstTextCenter(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    const controller = window.__magpdf.controller();
    const view = controller.view;
    const scale = (view.zoom * 96) / 72;
    const pageRect = controller.pageLayout.pageRect(0);
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    const object = doc.snapshot.pages[0].objects.find(
      (candidate) => candidate.type === 'text' && candidate.pickable !== false,
    );
    if (!object) return null;
    const { bbox } = object;
    return {
      id: object.id,
      x: canvas.left + (pageRect.x + bbox.x + bbox.width / 2 - view.x) * scale,
      y: canvas.top + (pageRect.y + bbox.y + bbox.height / 2 - view.y) * scale,
    };
  });
}

/** 导出一份诊断包：点菜单、可选勾“附上当前文档”、点“导出…”，等写完。返回对话框里的表格和写出的文件字节。 */
async function exportBundle(page, { attach }) {
  rmSync(exportPath, { force: true });
  await chooseHelp(page, '导出诊断包…');
  const dialog = page.locator('dialog.mg-diagnostics-dialog');
  await dialog.waitFor({ timeout: 5_000 });
  const table = dialog.locator('table.mg-diagnostics-items');
  await table.waitFor({ timeout: 10_000 });
  const rows = await table
    .locator('tr')
    .evaluateAll((trs) =>
      trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)),
    );
  const intro = await dialog.locator('.mg-diagnostics-body').innerText();
  const checkbox = dialog.getByRole('checkbox', { name: /附上当前文档/ });
  assert.equal(await checkbox.isChecked(), false, '“附上当前文档”默认不勾');
  let warning = null;
  if (attach) {
    await checkbox.check();
    warning = await dialog.locator('.mg-diagnostics-warning').innerText();
  }
  await dialog.getByRole('button', { name: '导出…', exact: true }).click();
  await waitFor('诊断包写好', async () => existsSync(exportPath), 20_000, 100);
  await dialog
    .getByRole('button', { name: '打开所在文件夹', exact: true })
    .waitFor({ timeout: 10_000 });
  const done = await dialog.locator('.mg-diagnostics-body').innerText();
  const status = await waitFor(
    '状态栏写“诊断包已导出”',
    async () => {
      const text = await statusText(page);
      return /^诊断包已导出（/.test(text ?? '') ? text : null;
    },
    5_000,
  );
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 5_000 });
  assert.ok(!existsSync(`${exportPath}.part`), '导出之后不留 .part 临时文件');
  return { rows, intro, warning, done, status, bytes: readFileSync(exportPath) };
}

/**
 * WebView2 的崩溃库（Crashpad）允不允许上传转储。开关记在 `settings.dat` 里：开头 4 个字节是标记 `sdPC`，
 * 第 8 个字节起是 32 位的选项，最低一位是“允许上传”。这是 WebView2 内部的文件，标记变了就报错，不当成没问题。
 */
function webviewUploadsCrashes(userDataDir) {
  const settings = readFileSync(join(userDataDir, 'EBWebView', 'Crashpad', 'settings.dat'));
  assert.equal(settings.toString('latin1', 0, 4), 'sdPC', 'WebView2 崩溃库的设置文件换了格式');
  return (settings.readUInt32LE(8) & 1) === 1;
}

writeFileSync(pdf, featurePdf());
const { app, port, scratch } = await launchApp(appBin, [pdf], {
  env: { MAGPDF_DIAG_EXPORT: exportPath },
});
const logDir = join(scratch, 'data', 'local', 'logs');
/** 现在日志目录里所有日志文件的行（程序在写，读到哪算哪）。 */
const liveLines = () =>
  existsSync(logDir)
    ? readdirSync(logDir)
        .filter((name) => /^magpdf-.*\.log$/.test(name))
        .sort()
        .flatMap((name) => readFileSync(join(logDir, name), 'utf8').split('\n'))
        .filter(Boolean)
    : [];
let browser;
let placedNotices = false;
/** 程序旁边本来就有的声明文件的内容；没有是 null。 */
let originalNotices = null;
const result = {};
try {
  if (existsSync(noticesBeside)) {
    originalNotices = readFileSync(noticesBeside);
    rmSync(noticesBeside, { force: true });
  }
  const connection = await connect(port);
  browser = connection.browser;
  const { page } = connection;
  await tilesSettled(page, 1);

  const waitForLog = (pattern, what, timeoutMs = 10_000) =>
    waitFor(what, () => liveLines().find((line) => pattern.test(line)), timeoutMs, 100);

  // 1. 打开：命令行给的文档。日志里记了启动信息（不管控制台的日志级别，这里是 warn）
  await waitForLog(/\[主进程\] MagPDF \S+ 启动，进程号 \d+，/, '日志里有启动的一行');
  await waitForLog(/\[主进程\] WebView2 版本 \S+/, '日志里有 WebView2 的版本');
  await waitForLog(/\[主进程\] 引擎已启动：进程号 \d+/, '日志里有引擎启动的一行');

  // 2. 改字：双击第一行，改成带特征串的中英文混排
  const target = await firstTextCenter(page);
  assert.ok(target, '第 1 页上没有点得中的文字');
  await page.mouse.dblclick(target.x, target.y);
  const inline = page.locator('.mg-canvas-text-edit');
  await inline.waitFor({ timeout: 5_000 });
  assert.equal(await inline.inputValue(), BODY_FIRST);
  await inline.fill(EDITED_TEXT);
  await inline.press('Control+Enter');
  await editSettled(page, 1, '改字');
  const doc = await engineDoc(page);
  await waitFor(
    '引擎里这一行读出来是刚改的字',
    async () =>
      (
        await engineRequest(page, 'text.line', {
          docId: doc.docId,
          id: Number(target.id.split('-')[1]),
        })
      ).text === EDITED_TEXT,
    5_000,
  );

  // 3. 放条码，内容带特征串
  const at = await page.evaluate(() => {
    const controller = window.__magpdf.controller();
    const view = controller.view;
    const rect = controller.pageLayout.pageRect(0);
    const scale = (view.zoom * 96) / 72;
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    return {
      x: canvas.left + (rect.x + 60 - view.x) * scale,
      y: canvas.top + (rect.y + 80 - view.y) * scale,
    };
  });
  await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
  await page.mouse.click(at.x, at.y);
  await editSettled(page, 2, '置入条码');
  const content = page.locator('#mg-comp-content');
  await content.waitFor({ timeout: 5_000 });
  await content.fill(COMPONENT_CONTENT);
  await content.press('Enter');
  await editSettled(page, 3, '改条码内容');

  // 4. 识别文字（第 1 页）：识别出来的每一行也要查
  await page.getByRole('button', { name: '文字', exact: true }).click();
  await page.getByRole('menuitem', { name: '识别当前页文字' }).click();
  const ocr = await waitFor(
    '第 1 页识别完',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        const entry = state.documents[state.activeDocumentId]?.ocr?.[0];
        return entry && entry.status !== 'running' ? entry : null;
      }),
    90_000,
    200,
  );
  assert.equal(ocr.status, 'done', `识别没做成：${JSON.stringify(ocr).slice(0, 300)}`);
  const recognized = ocr.lines.map((entry) => entry.text.trim()).filter((text) => text.length >= 6);
  assert.ok(recognized.length >= 1, '识别出了文字');
  result.recognizedLines = ocr.lines.length;

  // 5. 保存：增量存回原文件，状态栏写“已保存”
  await releaseFocus(page);
  await page.keyboard.press('Control+s');
  await waitFor(
    '状态栏写“已保存”',
    async () => (await statusText(page)) === `已保存“${basename(pdf)}”`,
    10_000,
  );
  assert.equal(await documentDirty(page), false);
  const savedBytes = readFileSync(pdf);
  assert.ok(streamText(savedBytes).includes(COMPONENT_CONTENT), '存出来的文件里有条码的内容');

  // 6. 保存失败：再改一处，把文件设成只读，Ctrl+S 存不进去；界面上弹出提示说原因，磁盘上的文件一个字节没动
  const x = page.locator('input[aria-label="X"]');
  await x.fill('40');
  await x.press('Enter');
  await editSettled(page, 4, '改条码的 X');
  assert.equal(await documentDirty(page), true);
  chmodSync(pdf, 0o444);
  await releaseFocus(page);
  await page.keyboard.press('Control+s');
  // 保存失败弹出提示框（不是状态栏），说明原因
  const failedNotice = page.locator('.mg-notice[data-kind="error"]');
  await failedNotice.waitFor({ timeout: 10_000 });
  const failure = await failedNotice.locator('.mg-notice-message').innerText();
  assert.ok(failure.startsWith(`无法保存“${basename(pdf)}”：`), failure);
  result.saveFailure = failure.replace(basename(pdf), '<文件名>');
  await failedNotice.locator('button').click();
  await failedNotice.waitFor({ state: 'detached', timeout: 5_000 });
  assert.equal(await documentDirty(page), true, '没存成，还是已修改');
  assert.ok(readFileSync(pdf).equals(savedBytes), '没存成：磁盘上的文件一个字节没动');
  chmodSync(pdf, 0o666);
  await releaseFocus(page);
  await page.keyboard.press('Control+s');
  await waitFor(
    '解除只读之后保存成功',
    async () =>
      (await statusText(page)) === `已保存“${basename(pdf)}”` && !(await documentDirty(page)),
    10_000,
  );
  const finalBytes = readFileSync(pdf);
  assert.ok(!finalBytes.equals(savedBytes), '这一次存进去了');

  // 7. 界面脚本报错：日志只记错误类型名，不记消息（消息里常带文档内容）
  await page.evaluate(
    ([message, reason]) => {
      setTimeout(() => {
        throw new TypeError(message);
      }, 0);
      Promise.reject(new RangeError(reason));
    },
    [UI_ERROR_TEXT, UI_REJECT_TEXT],
  );
  await waitForLog(/\[主进程\] 界面脚本错误：TypeError，/, '日志里有界面脚本错误（只有类型名）');
  await waitForLog(
    /\[主进程\] 界面没人接的 Promise 拒绝：RangeError，/,
    '日志里有界面没人接的 Promise 拒绝（只有类型名）',
  );
  // 界面没法把任意的话写进日志：名字不像类型名、位置不像“文件名:行:列”的，主进程丢掉
  const forged = await invokeTry(page, 'log_ui_error', {
    kind: 'error',
    name: `${UI_ERROR_TEXT} ${COMPONENT_CONTENT}`,
    frames: [`C:\\Users\\${userInfo().username}\\${FILE_STEM}.pdf:1:1`, `${UI_ERROR_TEXT}:9`],
  });
  assert.ok(forged.ok !== undefined || forged.err !== undefined);
  await waitForLog(/界面脚本错误：（名称不合规），位置不明/, '不合规的名字和位置被丢掉了');

  // 8. 强制结束引擎：主进程重启它，界面不动；日志里记了退出码和重启
  const engine = enginePid(app.pid);
  assert.ok(engine, '没有找到引擎进程');
  process.kill(engine);
  await page.waitForSelector('.mg-notice', { timeout: 15_000 });
  await canvasIdle(page);
  await page.locator('.mg-notice button').click();
  await waitForLog(/\[主进程\] 引擎进程异常退出，退出码 \S+/, '日志里记了引擎的退出码');
  await waitFor(
    '日志里有第二次引擎启动',
    () =>
      liveLines().filter((entry) => /\[主进程\] 引擎已启动：进程号 \d+/.test(entry)).length >= 2,
    15_000,
    100,
  );
  assert.ok(
    liveLines().some((entry) => /\[引擎\] .*engine started/.test(entry)),
    '引擎自己的日志也进了同一个文件，来源是“引擎”',
  );
  assert.ok(
    !readdirSync(logDir).some((name) => name.endsWith('.dmp')),
    '被强制结束的程序留不下转储（这次没有崩溃）',
  );

  // 9. 导出诊断包（不附文档）
  const plain = await exportBundle(page, { attach: false });
  assert.match(plain.intro, /不含你的文档内容和文件名/);
  assert.deepEqual(
    plain.rows.map((row) => row[0]),
    ['说明', '系统信息', '运行日志', '崩溃转储'],
  );
  assert.match(plain.status, /^诊断包已导出（/);
  assert.match(plain.done, /^诊断包已经写好（/);
  const plainZip = readZip(plain.bytes);
  const names = plainZip.map((entry) => entry.name);
  for (const entry of plainZip) {
    if (/[^\x20-\x7e]/.test(entry.name))
      assert.ok(entry.utf8, `“${entry.name}”的名字要带 UTF-8 标志`);
  }
  assert.ok(names.includes('说明.txt') && names.includes('系统信息.txt'), names.join('、'));
  assert.ok(names.includes('logs/') && names.includes('dumps/'), names.join('、'));
  assert.ok(!names.some((name) => name.startsWith('文档/')), '没勾“附上当前文档”，包里不能有文档');
  const logEntries = plainZip.filter((entry) => /^logs\/magpdf-.*\.log$/.test(entry.name));
  assert.equal(logEntries.length, 1, '这次运行一个日志文件');
  assert.ok(!names.some((name) => name.endsWith('.dmp')), '没有崩溃，包里没有转储');
  const bundleLines = logEntries[0].data.toString('utf8').split('\n').filter(Boolean);
  const badLines = bundleLines.filter((entry) => !LOG_LINE.test(entry));
  assert.deepEqual(badLines, [], '日志里每一行都有时间、级别、来源');
  const sources = new Set(bundleLines.map((entry) => LOG_LINE.exec(entry)?.[1]));
  assert.ok(sources.has('主进程') && sources.has('引擎'), `来源只有 ${[...sources]}`);
  assert.ok(
    bundleLines.every((entry) => !/[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|file:\/\//.test(entry)),
    '日志里没有路径',
  );
  result.logLines = bundleLines.length;
  const info = plainZip.find((entry) => entry.name === '系统信息.txt').data.toString('utf8');
  for (const [item, pattern] of [
    ['软件版本', /软件版本：\d+\.\d+\.\d+/],
    ['引擎版本', /引擎版本：\S+/],
    ['PDFium', /PDFium：\S+/],
    ['pdfium.dll 的 SHA-256', /pdfium\.dll 的 SHA-256：[0-9a-f]{64}/],
    ['ONNX Runtime', /ONNX Runtime：\d/],
    ['识别模型', /识别模型：\r?\n\s+\S+（\S+）：有/],
    ['界面语言', /界面语言：zh-CN/],
    ['Windows 版本', /Windows：.*\d/],
    ['处理器', /处理器：\S/],
    ['逻辑处理器', /逻辑处理器：\d+ 个/],
    ['内存', /内存：共 [^，\r\n]+，可用 [^，\r\n]+/],
    ['磁盘剩余空间', /磁盘剩余空间：\r?\n\s+[A-Z]: 剩余 [^，\r\n]+，共 [^，\r\n]+/],
    ['屏幕', /显示器 1：\d+×\d+（物理像素），缩放 \d+%/],
    ['WebView2', /WebView2：\d+\./],
  ]) {
    assert.match(info, pattern, `系统信息里要有“${item}”`);
  }
  const readme = plainZip.find((entry) => entry.name === '说明.txt').data.toString('utf8');
  assert.match(readme, /包里不含你的文档内容和文件名/);

  // 10. 把包里的东西逐个找一遍：名字和内容
  const user = userInfo().username;
  const computer = hostname();
  const identity = [
    user,
    computer,
    process.env.USERNAME,
    process.env.COMPUTERNAME,
    process.env.USERDOMAIN,
  ];
  const folders = [basename(work), basename(scratch), work, scratch];
  const files = [
    ...plainZip.map((entry) => [entry.name, entry.data]),
    ...plainZip.map((entry) => [`（名字）${entry.name}`, entry.rawName]),
    // 磁盘上的日志目录也查一遍（和包里的同一批，但不是同一份字节）
    ...readdirSync(logDir).map((name) => [`日志目录/${name}`, readFileSync(join(logDir, name))]),
  ];
  const needles = [...FEATURES, ...recognized, ...identity, ...folders];
  const hits = findHits(files, needles);
  assert.deepEqual(hits, [], `诊断包里有客户的东西：\n${JSON.stringify(hits, null, 2)}`);
  result.bundle = {
    files: plainZip.length,
    bytes: plain.bytes.length,
    needles: new Set(needles).size,
    hits: hits.length,
  };

  // 11. 再导出一份“附上当前文档”的：先改一处（有没保存的修改），包里放的是磁盘上最后保存的那一份
  // （引擎重启之后文档重新载入，版本号和选区都重来，所以放一个新条码，不改原来的）
  const restored = await documentState(page);
  const another = await page.evaluate(() => {
    const controller = window.__magpdf.controller();
    const view = controller.view;
    const rect = controller.pageLayout.pageRect(0);
    const scale = (view.zoom * 96) / 72;
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    return {
      x: canvas.left + (rect.x + 60 - view.x) * scale,
      y: canvas.top + (rect.y + 200 - view.y) * scale,
    };
  });
  await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
  await page.mouse.click(another.x, another.y);
  await editSettled(page, restored.version + 1, '再放一个条码');
  assert.equal(await documentDirty(page), true);
  const attached = await exportBundle(page, { attach: true });
  assert.match(attached.warning, /里面有这份文档的全部内容/);
  assert.match(attached.warning, /没保存的修改，附上的是上次保存的样子/);
  const attachedZip = readZip(attached.bytes);
  const documentEntry = attachedZip.find((entry) => entry.name === `文档/${basename(pdf)}`);
  assert.ok(documentEntry, `包里有“文档/原文件名”：${attachedZip.map((entry) => entry.name)}`);
  assert.ok(documentEntry.data.equals(finalBytes), '附上的是磁盘上最后保存的那一份');
  assert.ok(documentEntry.utf8, '文档的名字带 UTF-8 标志');
  assert.match(
    attachedZip.find((entry) => entry.name === '说明.txt').data.toString('utf8'),
    /勾选了“附上当前文档”/,
  );
  // 附了文档，除了那份文档，别处照样不许有
  const rest = attachedZip.filter((entry) => !entry.name.startsWith('文档/'));
  const restHits = findHits(
    rest.map((entry) => [entry.name, entry.data]),
    [...FEATURES, ...recognized, ...identity, ...folders],
  );
  assert.deepEqual(
    restHits,
    [],
    `附了文档的包里，文档以外的东西有客户的东西：\n${JSON.stringify(restHits)}`,
  );
  // 附文档只认文档编号：不存在的编号被拒绝，界面给的路径不起作用
  const refused = await invokeTry(page, 'diagnostics_export', {
    attachDocId: 987654,
    path: join(work, 'elsewhere.zip'),
  });
  assert.ok(refused.err, '不存在的文档编号附不了');
  assert.ok(!existsSync(join(work, 'elsewhere.zip')), '界面传来的路径不起作用');

  // 12. 从没保存过的新文档附不了：框灰着，说明原因
  await releaseFocus(page);
  await page.keyboard.press('Control+n');
  const created = page.locator('dialog.mg-new-dialog');
  await created.waitFor({ timeout: 5_000 });
  await created.getByRole('button', { name: '新建', exact: true }).click();
  await waitFor(
    '新文档成了当前文档',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return (
          state.documentOrder.length === 2 &&
          /^未命名/.test(state.documents[state.activeDocumentId].snapshot.name)
        );
      }),
    10_000,
  );
  await chooseHelp(page, '导出诊断包…');
  const draft = page.locator('dialog.mg-diagnostics-dialog');
  await draft.waitFor({ timeout: 5_000 });
  await draft.locator('table.mg-diagnostics-items').waitFor({ timeout: 10_000 });
  const attachBox = draft.getByRole('checkbox', { name: /附上当前文档/ });
  assert.equal(await attachBox.isDisabled(), true, '新文档没保存过，附不了');
  assert.match(await draft.locator('.mg-diagnostics-body').innerText(), /还没有保存过/);
  await draft.getByRole('button', { name: '取消', exact: true }).click();
  await draft.waitFor({ state: 'detached', timeout: 5_000 });

  // 13. “关于”：名字、版本、PDFium、ONNX Runtime；没有更新、授权的内容
  await chooseHelp(page, '关于 MagPDF');
  const about = page.locator('dialog.mg-about-dialog');
  await about.waitFor({ timeout: 5_000 });
  await about.locator('.mg-about-name').waitFor({ timeout: 10_000 });
  const aboutText = await about.innerText();
  assert.equal(await about.locator('.mg-about-name').innerText(), 'MagPDF');
  assert.match(aboutText, /版本 \d+\.\d+\.\d+/);
  assert.match(aboutText, /PDFium \S+/);
  assert.match(aboutText, /ONNX Runtime \d/);
  assert.doesNotMatch(aboutText, /更新|授权|激活|注册/);
  const version = /版本 (\d+\.\d+\.\d+)/.exec(aboutText)[1];
  // 版本取自工作区的 Cargo.toml（tauri.conf.json 里没写，Tauri 用 Cargo 的）
  const workspaceVersion = /\[workspace\.package\][^[]*?\nversion\s*=\s*"([^"]+)"/.exec(
    readFileSync(join(repo, 'Cargo.toml'), 'utf8'),
  )?.[1];
  assert.equal(version, workspaceVersion, '“关于”里的版本和工作区 Cargo.toml 的版本一致');
  const infoPdfium = /PDFium：(\S+)/.exec(info)[1];
  assert.ok(aboutText.includes(`PDFium ${infoPdfium}`), '“关于”和系统信息里的 PDFium 版本一致');
  result.about = aboutText.split('\n').filter(Boolean).slice(0, 5);

  // 程序旁边没有声明文件（开发版、测试用的发布构建）：说“安装版里才有”
  assert.ok(!existsSync(noticesBeside), '程序旁边不该有声明文件');
  const licenses = about.getByRole('button', { name: '第三方许可…', exact: true });
  await licenses.click();
  await about.getByText('安装版里才有', { exact: false }).waitFor({ timeout: 10_000 });
  await about.getByRole('button', { name: '返回', exact: true }).click();
  await about.locator('.mg-about-name').waitFor({ timeout: 5_000 });

  // 有声明文件：显示全文（约 1 MB），可滚动、可选中，不卡
  if (existsSync(noticesSource)) {
    copyFileSync(noticesSource, noticesBeside);
    placedNotices = true;
    const fileText = readFileSync(noticesBeside, 'utf8').replace(/\r\n/g, '\n');
    const started = Date.now();
    await licenses.click();
    const area = about.locator('textarea.mg-about-licenses');
    await area.waitFor({ timeout: 20_000 });
    const shownMs = Date.now() - started;
    const shown = await area.inputValue();
    assert.equal(shown.length, fileText.length, '显示的就是整个声明文件');
    assert.ok(shown.startsWith(fileText.slice(0, 200)), '开头和文件一样');
    assert.equal(await area.getAttribute('readonly'), '', '只读，但能选中');
    const scroll = await page.evaluate(async () => {
      const box = document.querySelector('.mg-about-licenses');
      const steps = 60;
      let last = performance.now();
      let worst = 0;
      for (let step = 1; step <= steps; step++) {
        box.scrollTop = (box.scrollHeight / steps) * step;
        await new Promise((done) => requestAnimationFrame(done));
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
      }
      box.scrollTop = 0;
      return { worst: Math.round(worst), scrollable: box.scrollHeight > box.clientHeight * 5 };
    });
    assert.ok(scroll.scrollable, '内容比框高得多，要滚动才看得全');
    result.licenses = { chars: shown.length, shownMs, worstFrameMs: scroll.worst };
    assert.ok(shownMs < 3_000, `点开之后 ${shownMs} ms 才显示出来`);
    assert.ok(scroll.worst < 400, `滚动时最慢的一帧 ${scroll.worst} ms`);
    await about.getByRole('button', { name: '返回', exact: true }).click();
  } else {
    result.licenses = `没有 ${noticesSource}，没测显示全文`;
  }
  await about.getByRole('button', { name: '关闭', exact: true }).click();
  await about.waitFor({ state: 'detached', timeout: 5_000 });

  // WebView2 崩溃了也不把转储发给微软。放在最后查：刚启动时设置文件可能还没写好
  assert.equal(
    webviewUploadsCrashes(join(scratch, 'webview')),
    false,
    'WebView2 的崩溃转储会发给微软',
  );
  result.webviewUploadsCrashes = false;

  // 退出：日志里没有新增的私密内容（再查一遍磁盘上的日志）
  await browser.close();
  browser = undefined;
  app.kill();
  await waitFor('程序退出', () => app.exitCode !== null || app.signalCode !== null, 10_000);
  await sleep(300);
  const finalLogs = readdirSync(logDir)
    .filter((name) => name.endsWith('.log'))
    .map((name) => [name, readFileSync(join(logDir, name))]);
  const finalHits = findHits(finalLogs, [...FEATURES, ...recognized, ...identity, ...folders]);
  assert.deepEqual(finalHits, [], `退出之后日志里有客户的东西：${JSON.stringify(finalHits)}`);
  result.logFileBytes = finalLogs.reduce((sum, [, bytes]) => sum + bytes.length, 0);
  assert.ok(statSync(join(logDir, finalLogs[0][0])).size < 5 * 1024 * 1024);

  console.log(JSON.stringify(result));
} catch (error) {
  // 失败时留下日志的最后一段（已经过清理，没有客户的东西），看得出程序当时在做什么
  console.error(`失败时日志的最后 60 行：\n${liveLines().slice(-60).join('\n')}`);
  throw error;
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  if (originalNotices) writeFileSync(noticesBeside, originalNotices);
  else if (placedNotices) rmSync(noticesBeside, { force: true });
  try {
    chmodSync(pdf, 0o666);
  } catch {
    // 文件不在了
  }
  await cleanUp(scratch);
  rmSync(work, { recursive: true, force: true });
}
