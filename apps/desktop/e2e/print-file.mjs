/**
 * 端到端：打印到文件以后核对。任务进程报做完只说明内容进了打印队列，文件是系统的打印服务过一会儿才写的；主进程
 * 看到文件真的写出来了才发 `job.done`（带 `file`）。用系统自带的 Microsoft Print to PDF 真打两遍：
 *   输出位置先放一份旧文件 → 直接调 `print_start` 打两页 → 收到 `job.done` 的那一刻文件已经写好（`%PDF`、末尾有
 *   `%%EOF`、不是旧的那一份），`file` 是文件名、`pages` 是 2 → 删掉文件后“打开所在文件夹”（`export_reveal`）说
 *   文件不在了（不弹资源管理器），没有的任务说没有这个任务
 *   → 经打印对话框再打一遍：状态栏“已打印到“打出来的.pdf”，共 2 页”，旁边有“打开文件夹”（不点它）。
 *
 * 打印到文件的打印机本来要弹“另存为”，这里用 MAGPDF_PRINT_OUTPUT 直接指定输出文件。机器上没有
 * Microsoft Print to PDF 时跳过（退出码 0，打印一行说明）。两遍一前一后打（这台打印机同时打两个任务会丢一个）。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/print-file.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  connect,
  engineDoc,
  invokeTry,
  launchApp,
  printFromDialog,
  repo,
  sleep,
  tilesSettled,
  vectorPdf,
  waitFor,
  watchStatus,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const PRINTER = 'Microsoft Print to PDF';
const INVALID_ARGUMENT = 3005;
const FILE_NOT_FOUND = 2001;

const started = Date.now();
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-print-file-'));
const out = join(scratch, 'out');
mkdirSync(out);
const pdf = join(scratch, '两页.pdf');
writeFileSync(
  pdf,
  vectorPdf({ width: 210, height: 297 }, [
    '1 0 0 rg 150 300 295 240 re f 0 g 150 600 295 60 re f',
    '0 0 1 rg 150 300 295 240 re f 0 g 150 600 295 60 re f',
  ]),
  'latin1',
);
const printed = join(out, '打出来的.pdf');
const OLD = '%PDF-1.4\n% 原来就在这里的旧文件\n%%EOF\n';
const summary = {};

/** 文件是不是一份写全了的 PDF：开头 `%PDF`，末尾 1 KB 里有 `%%EOF`。 */
function wholePdf(path) {
  if (!existsSync(path)) return '文件不在';
  const bytes = readFileSync(path);
  if (bytes.subarray(0, 4).toString('latin1') !== '%PDF')
    return `开头不是 %PDF（${bytes.length} 字节）`;
  if (!bytes.subarray(-1024).includes('%%EOF')) return `末尾没有 %%EOF（${bytes.length} 字节）`;
  if (bytes.equals(Buffer.from(OLD))) return '还是旧文件';
  return null;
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

/** 这个任务做完或失败的那条事件。20 ms 看一次：紧接着要看文件这时写好了没有。 */
function jobEnd(page, jobId) {
  return waitFor(
    `打印任务 ${jobId} 做完`,
    () =>
      page.evaluate(
        (jobId) =>
          window.__jobs.find(
            (event) =>
              (event.method === 'job.done' || event.method === 'job.failed') &&
              event.params.jobId === jobId,
          ) ?? null,
        jobId,
      ),
    90_000,
    20,
  );
}

async function call(page, command, args) {
  const result = await invokeTry(page, command, args);
  assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
  return result.ok;
}

async function refused(page, command, args, code, message) {
  const result = await invokeTry(page, command, args);
  assert.equal(result.err?.code, code, `${command}：${JSON.stringify(result)}`);
  assert.match(result.err.message, message, command);
}

writeFileSync(printed, OLD);
const running = await launchApp(appBin, [pdf], { scratch, env: { MAGPDF_PRINT_OUTPUT: printed } });
let browser;
let skipped = false;
try {
  let page;
  ({ browser, page } = await connect(running.port));
  await tilesSettled(page, 1);

  const printers = await call(page, 'printers_list');
  if (!printers.some((printer) => printer.name === PRINTER)) {
    skipped = true;
    const names = printers.map((printer) => printer.name).join('、');
    console.log(`跳过：这台机器上没有 ${PRINTER}（有的是：${names}）`);
  } else {
    // ---------- 直接调命令：job.done 的那一刻文件已经写好 ----------
    const doc = await engineDoc(page);
    const caps = await call(page, 'printer_capabilities', {
      params: { printer: PRINTER, devmode: null },
    });
    const a4 = caps.papers.find((paper) => paper.id === 9);
    assert.ok(a4, `纸张里有 A4：${caps.papers.map((paper) => paper.name).join('、')}`);
    const settings = {
      printer: PRINTER,
      devmode: caps.devmode,
      paperId: a4.id,
      copies: 1,
      collate: true,
      scale: { mode: 'actual' },
      duplex: 'none',
      color: 'color',
      annotations: 'docAndAnnots',
      offsetMm: [0, 0],
      asImage: false,
      label: false,
    };
    await watchJobs(page);
    const sent = Date.now();
    const jobId = await call(page, 'print_start', {
      params: { docId: doc.docId, pageIds: doc.pageIds, settings },
    });
    const ended = await jobEnd(page, jobId);
    summary.seconds = Number(((Date.now() - sent) / 1000).toFixed(1));
    assert.equal(ended.method, 'job.done', JSON.stringify(ended.params));
    assert.equal(wholePdf(printed), null, '报做完的时候文件已经写好');
    assert.equal(ended.params.kind, 'print');
    assert.equal(ended.params.pages, 2);
    assert.equal(ended.params.file, '打出来的.pdf');
    summary.bytes = readFileSync(printed).length;

    // ---------- “打开所在文件夹” ----------
    // 文件删掉以后报不在了：主进程认得这个打印任务写的文件，又不会弹资源管理器
    // 不用 rmSync：Node 24.11.1 用它删中文名的文件会直接崩掉
    unlinkSync(printed);
    await refused(
      page,
      'export_reveal',
      { jobId },
      FILE_NOT_FOUND,
      /打印出来的文件已经不在原来的地方了/,
    );
    await refused(page, 'export_reveal', { jobId: jobId + 1000 }, INVALID_ARGUMENT, /没有这个任务/);

    // ---------- 经打印对话框 ----------
    // 上一遍的提示还挂着的话拿掉，免得当成这一遍的
    await page.evaluate(() => window.__magpdf.store.getState().setStatusMessage(null));
    const status = await watchStatus(page);
    await clickMenu(page, '文件', '打印…');
    assert.ok(await printFromDialog(page, printed), '打印对话框里有这台打印机');
    const message = '已打印到“打出来的.pdf”，共 2 页';
    await waitFor(
      `状态栏写“${message}”`,
      async () => (await status()).some((entry) => entry.text === message),
      60_000,
      100,
    );
    assert.equal(wholePdf(printed), null);
    assert.equal(await page.locator('.mg-status-action').textContent(), '打开文件夹');
    summary.status = message;
  }
} finally {
  await browser?.close().catch(() => undefined);
  running.app.kill();
  await sleep(500);
  await cleanUp(scratch);
}
if (!skipped) {
  summary.total = Number(((Date.now() - started) / 1000).toFixed(1));
  console.log(JSON.stringify(summary));
}
