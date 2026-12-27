/**
 * 端到端：偏好设置补齐（方案 8.3、8.4、9.4，《交互设计》6.8、8）的主进程这一半：界面颜色、界面字号、自定义快捷键、
 * 打印机记录。直接调主进程的命令（界面另有测试）。
 *
 *   数据目录里先放一份 settings.json（不认识的键、写错的快捷键、编的打印机记录）→ settings_get：不认识的颜色按
 *   dark-2、字号按 standard，写错的快捷键不给 → settings_set 改颜色、字号和快捷键，不认识的键、写错的条目还在 →
 *   一样的再设一次不写文件 → 不合样子的整个拒绝 → printer_memories、printer_remember_offset、printer_forget →
 *   关窗口退出、重启，设置和打印机记录还在 → 快捷键全部恢复默认。
 *
 * 打印机名是编的，这几个命令只读写 settings.json，不碰真打印机。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/settings-shortcuts.mjs。结果打印成一行 JSON。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  invokeTry,
  launchApp,
  repo,
  requestWindowClose,
  sleep,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);

const started = Date.now();
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-settings-'));
const roaming = join(scratch, 'data', 'roaming');
const file = join(roaming, 'settings.json');
const initial = {
  fmt: 1,
  ui: { theme: 'white', fontSize: 'huge', workspace: '货代单证' },
  editor: { historyLimit: 80 },
  shortcuts: {
    'object.group': ['Ctrl+Alt+G'],
    // 写错的两条：值不是数组、命令编号里有空格
    'edit.redo': 'Ctrl+Y',
    'bad key': ['Ctrl+B'],
  },
  printers: {
    'MagPDF 测试机 B': { offsetMm: [1.5, -0.5], paper: '空运单 8.5×11in', future: true },
    'MagPDF 测试机 a': { paper: 'A4' },
    // 偏移超出范围、又没记纸张：不给界面
    'MagPDF 测试机 C': { offsetMm: [500, 0] },
  },
  future: { keep: 1 },
};
mkdirSync(roaming, { recursive: true });
writeFileSync(file, JSON.stringify(initial, null, 2));

const saved = () => JSON.parse(readFileSync(file, 'utf8'));

let page;

async function call(command, args) {
  const result = await invokeTry(page, command, args);
  assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
  return result.ok;
}

const set = (patch) => call('settings_set', { patch });
const rows = (list) => list.map((item) => [item.printer, item.offsetMm, item.paper]);

/** 做完 `action`，settings.json 没有重新写过。 */
async function untouched(what, action) {
  const before = statSync(file).mtimeMs;
  await sleep(50);
  await action();
  assert.equal(statSync(file).mtimeMs, before, what);
}

async function ready(port) {
  const connected = await connect(port);
  page = connected.page;
  await page.waitForFunction(() => window.__magpdfTransport && window.__magpdf, null, {
    timeout: 20_000,
  });
  return connected.browser;
}

const running = await launchApp(appBin, [], { scratch });
let again;
let browser;
try {
  browser = await ready(running.port);

  // ---------- 读 ----------
  const first = await call('settings_get');
  assert.equal(first.theme, 'dark-2', '不认识的颜色按默认');
  assert.equal(first.fontSize, 'standard', '不认识的字号按默认');
  assert.equal(first.historyLimit, 80);
  assert.deepEqual(first.shortcuts, { 'object.group': ['Ctrl+Alt+G'] }, '写错的条目不给');

  // ---------- 改 ----------
  const shortcuts = {
    'object.group': ['Ctrl+G', 'F6'],
    'edit.delete': [],
    'tool.direct-select': ['Q'],
    // 界面不认识、样子对的命令（新版本写的）：界面原样带回来
    'future.command': ['Ctrl+Alt+F1'],
  };
  const changed = await set({ theme: 'dark-4', fontSize: 'large', shortcuts });
  assert.deepEqual(
    [changed.theme, changed.fontSize, changed.shortcuts],
    ['dark-4', 'large', shortcuts],
  );
  assert.deepEqual(await call('settings_get'), changed);
  const written = saved();
  assert.deepEqual(written.ui, { theme: 'dark-4', fontSize: 'large', workspace: '货代单证' });
  assert.deepEqual(written.future, { keep: 1 });
  assert.deepEqual(written.printers, initial.printers);
  assert.deepEqual(written.shortcuts, {
    ...shortcuts,
    'edit.redo': 'Ctrl+Y',
    'bad key': ['Ctrl+B'],
  });
  await untouched('和原来一样不写文件', () =>
    set({ theme: 'dark-4', fontSize: 'large', shortcuts }),
  );

  // ---------- 不合样子的整个拒绝 ----------
  const text = readFileSync(file, 'utf8');
  const tooMany = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`c${i}`, []]));
  for (const patch of [
    { theme: 'white' },
    { fontSize: 'huge' },
    { theme: 'dark-3', fontSize: 'Large' },
    { theme: 'dark-3', shortcuts: { 'bad key': ['Ctrl+B'] } },
    { shortcuts: { ['x'.repeat(65)]: ['F1'] } },
    { shortcuts: { 'edit.undo': ['F1', 'F2', 'F3', 'F5', 'F6'] } },
    { shortcuts: { 'edit.undo': [''] } },
    { shortcuts: { 'edit.undo': ['x'.repeat(33)] } },
    { shortcuts: { 'edit.undo': ['Ctrl+\n'] } },
    { shortcuts: tooMany },
  ]) {
    const result = await invokeTry(page, 'settings_set', { patch });
    assert.equal(result.err?.code, 3005, `${JSON.stringify(patch).slice(0, 200)} 应该拒绝`);
  }
  // 类型不对的读参数时就拒绝
  const wrongType = await invokeTry(page, 'settings_set', {
    patch: { theme: 'dark-3', shortcuts: { 'edit.undo': 'Ctrl+Z' } },
  });
  assert.ok(wrongType.err, '值不是数组应该拒绝');
  const numberSize = await invokeTry(page, 'settings_set', { patch: { fontSize: 14 } });
  assert.ok(numberSize.err, '字号不是字符串应该拒绝');
  assert.equal(readFileSync(file, 'utf8'), text, '拒绝的什么也不改');
  assert.deepEqual(await call('settings_get'), changed);

  // ---------- 打印机记录 ----------
  assert.deepEqual(await call('printer_memories'), [
    { printer: 'MagPDF 测试机 a', offsetMm: null, paper: 'A4' },
    { printer: 'MagPDF 测试机 B', offsetMm: [1.5, -0.5], paper: '空运单 8.5×11in' },
  ]);
  // 改偏移用 printer_remember_offset：已有的改（名字不分大小写）、没有的新建，纸张不动
  for (const [printer, offsetMm] of [
    ['MagPDF 测试机 A', [-2, 3]],
    ['MagPDF 测试机 D', [0.25, 0]],
  ]) {
    await call('printer_remember_offset', { params: { printer, offsetMm } });
  }
  const listed = await call('printer_memories');
  assert.deepEqual(rows(listed), [
    ['MagPDF 测试机 a', [-2, 3], 'A4'],
    ['MagPDF 测试机 B', [1.5, -0.5], '空运单 8.5×11in'],
    ['MagPDF 测试机 D', [0.25, 0], null],
  ]);
  await untouched('删没有的打印机不写文件', async () => {
    assert.deepEqual(await call('printer_forget', { printer: '没有这一台' }), listed);
  });
  const left = await call('printer_forget', { printer: 'magpdf 测试机 b' });
  assert.deepEqual(rows(left), [
    ['MagPDF 测试机 a', [-2, 3], 'A4'],
    ['MagPDF 测试机 D', [0.25, 0], null],
  ]);
  const { printers } = saved();
  assert.ok(!('MagPDF 测试机 B' in printers));
  assert.deepEqual(printers['MagPDF 测试机 C'], { offsetMm: [500, 0] }, '别的记录原样');

  // ---------- 退出再启动 ----------
  await browser.close();
  requestWindowClose(running.app.pid);
  await waitFor(
    '第一次运行正常退出',
    () => running.app.exitCode !== null || running.app.signalCode !== null,
    10_000,
  );
  again = await launchApp(appBin, [], { scratch });
  browser = await ready(again.port);
  assert.deepEqual(await call('settings_get'), changed, '重启后还在');
  assert.deepEqual(await call('printer_memories'), left);

  // ---------- 快捷键全部恢复默认 ----------
  const reset = await set({ theme: 'dark-2', fontSize: 'standard', shortcuts: {} });
  assert.deepEqual([reset.theme, reset.fontSize, reset.shortcuts], ['dark-2', 'standard', {}]);
  assert.deepEqual(saved().shortcuts, { 'edit.redo': 'Ctrl+Y', 'bad key': ['Ctrl+B'] });

  console.log(JSON.stringify({ ok: true, ms: Date.now() - started }));
} finally {
  await browser?.close().catch(() => {});
  running.app.kill();
  again?.app.kill();
  await cleanUp(scratch);
}
