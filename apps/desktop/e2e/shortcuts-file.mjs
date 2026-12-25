/**
 * 端到端：快捷键的导出、导入（偏好设置“快捷键”页）的主进程这一半。直接调主进程命令 `shortcuts_export`、
 * `shortcuts_import`（界面另有测试）。文件位置由 MAGPDF_SHORTCUTS_FILE 指定，不弹系统对话框。走一遍：
 *   导出 → 文件内容对、没有临时文件 → 导回来一样 → 再导出一份盖掉原来的 → 要导出的不对：报错、文件不动
 *   → 别的文件、更高版本、超过 256 KB、文件不在：导入报看得懂的错 → 导出、导入都不改设置。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/shortcuts-file.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cleanUp, connect, invokeTry, launchApp, repo, sleep } from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);

/** 主进程的错误码（`magpdf-ipc` 的 `ErrorCode`）。 */
const INVALID_ARGUMENT = 3005;
const FILE_NOT_FOUND = 2001;

const started = Date.now();
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-shortcuts-'));
const folder = join(scratch, '快捷键');
mkdirSync(folder);
const file = join(folder, 'MagPDF 快捷键.json');
const summary = {};

const mine = { 'object.group': ['Ctrl+Alt+G'], 'view.snap': ['Ctrl+G'], 'edit.redo': [] };

let page;

async function call(command, args) {
  const result = await invokeTry(page, command, args);
  assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
  return result.ok;
}

async function refused(command, args, code, message) {
  const result = await invokeTry(page, command, args);
  assert.equal(result.err?.code, code, `${command}：${JSON.stringify(result)}`);
  assert.match(result.err.message, message, command);
  return result.err.message;
}

const running = await launchApp(appBin, [], { scratch, env: { MAGPDF_SHORTCUTS_FILE: file } });
let browser;
try {
  ({ browser, page } = await connect(running.port));
  await page.waitForFunction(() => window.__magpdfTransport && window.__magpdf, null, {
    timeout: 20_000,
  });
  const before = await call('settings_get');

  // ---------- 导出、导入 ----------
  const saved = await call('shortcuts_export', { shortcuts: mine });
  assert.equal(resolve(saved), resolve(file), '返回存到的完整路径');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    format: 'magpdf-shortcuts',
    version: 1,
    shortcuts: mine,
  });
  assert.deepEqual(readdirSync(folder), ['MagPDF 快捷键.json'], '不留临时文件');
  assert.deepEqual(await call('shortcuts_import'), { shortcuts: mine });

  // 再导一份盖掉原来的
  const other = { 'file.open': ['Ctrl+Shift+O', 'F3'] };
  await call('shortcuts_export', { shortcuts: other });
  assert.deepEqual(await call('shortcuts_import'), { shortcuts: other });
  assert.deepEqual(readdirSync(folder), ['MagPDF 快捷键.json']);

  // 要导出的不对：现在就报，文件不动
  const content = readFileSync(file, 'utf8');
  await refused(
    'shortcuts_export',
    { shortcuts: { 'bad key': ['Ctrl+B'] } },
    INVALID_ARGUMENT,
    /命令编号/,
  );
  await refused(
    'shortcuts_export',
    { shortcuts: { 'edit.undo': ['A', 'B', 'C', 'D', 'E'] } },
    INVALID_ARGUMENT,
    /最多记 4 个/,
  );
  assert.equal(readFileSync(file, 'utf8'), content, '文件不动');

  // ---------- 导入别的文件 ----------
  const errors = [];
  const importing = async (text, code, message) => {
    writeFileSync(file, text);
    errors.push(await refused('shortcuts_import', undefined, code, message));
  };
  await importing('{"theme": "dark-1"}', INVALID_ARGUMENT, /不是 MagPDF 的快捷键文件/);
  await importing('不是 JSON', INVALID_ARGUMENT, /不是 MagPDF 的快捷键文件/);
  await importing(
    JSON.stringify({ format: 'magpdf-shortcuts', version: 2, shortcuts: {} }),
    INVALID_ARGUMENT,
    /更新版本/,
  );
  await importing(' '.repeat(256 * 1024 + 1), INVALID_ARGUMENT, /256 KB/);
  // 不用 rmSync：Node 24.11.1 用它删中文名的文件会直接崩掉
  unlinkSync(file);
  errors.push(await refused('shortcuts_import', undefined, FILE_NOT_FOUND, /找不到这个文件/));
  summary.errors = errors;

  // ---------- 不改设置 ----------
  assert.deepEqual(await call('settings_get'), before, '导出、导入都不改设置');

  summary.seconds = Number(((Date.now() - started) / 1000).toFixed(1));
  console.log(JSON.stringify(summary));
} finally {
  await browser?.close().catch(() => undefined);
  running.app.kill();
  await sleep(500);
  await cleanUp(scratch);
}
