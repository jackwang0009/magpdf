/**
 * 端到端：最近使用（方案 8、10.4，《交互设计》5.1、6.1）的主进程这一半。直接调主进程的命令（界面另有测试）。
 *
 *   命令行带两份文档（和一份有打开密码的）启动 → 列表次序（后打开的在前）→ 输对密码的那份记进来 → 再打开第一份
 *   提到最前 → 另存为记新路径 → 新建的草稿、编辑模板不进列表 → 从内置、我的、共享模板（含有打开密码的）新建后
 *   recent_templates 对，改名、删除后跟着变 → 结束引擎进程，接回来的不重记 → 关掉文档，open_recent 打开；要密码的
 *   返回 null → 删掉磁盘上的文件再打开，报错、那一条还在 → 去掉一条 → 关窗口退出、重启，列表还在 → 清空。
 *
 * 选文件夹、“另存为”用环境变量指定，不弹系统对话框。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/recent.mjs。结果打印成一行 JSON。
 */
import assert from 'node:assert/strict';
import {
  copyFileSync,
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
  connect,
  enginePid,
  engineRequest,
  invokeTry,
  launchApp,
  repo,
  requestWindowClose,
  vectorPdf,
  waitFor,
} from './harness.mjs';
import { buildPdf } from './pdf-builder.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);

const started = Date.now();
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-recent-'));
const work = join(scratch, '单证');
const shared = join(scratch, '共享');
for (const dir of [work, shared]) mkdirSync(dir, { recursive: true });
const first = join(work, '提单.pdf');
const second = join(work, '箱单.pdf');
const locked = join(work, '加密.pdf');
const copy = join(work, '提单 副本.pdf');
for (const path of [first, second]) {
  writeFileSync(path, vectorPdf({ width: 100, height: 150 }, ['1 0 0 rg 20 20 150 150 re f']));
}
writeFileSync(
  locked,
  buildPdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
    ],
    { handler: 'rc4-128', user: Buffer.from('123456') },
  ),
);
const env = { MAGPDF_TEMPLATE_FOLDER: shared, MAGPDF_SAVE_AS: copy };
const record = join(scratch, 'data', 'local', 'recent.json');

let page;

async function call(command, args) {
  const result = await invokeTry(page, command, args);
  assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
  return result.ok;
}

const names = async () => (await call('recent_documents')).map((item) => item.name);
const idOf = async (name) =>
  (await call('recent_documents')).find((item) => item.name === name)?.id;
const close = (docId) => engineRequest(page, 'doc.close', { docId });
const newFrom = (templateId) => call('create_document', { templateId, blank: null });

async function ready(port) {
  const connected = await connect(port);
  page = connected.page;
  await page.waitForFunction(() => window.__magpdfTransport && window.__magpdf, null, {
    timeout: 20_000,
  });
  return connected.browser;
}

async function exited(app, what) {
  await waitFor(what, () => app.exitCode !== null || app.signalCode !== null, 10_000);
}

const running = await launchApp(appBin, [first, second, locked], { scratch, env });
let again;
let browser;
try {
  browser = await ready(running.port);

  // ---------- 命令行、密码 ----------
  await waitFor(
    '命令行给的文档打开',
    async () => (await call('open_documents')).length === 2,
    20_000,
  );
  const listed = await call('recent_documents');
  assert.deepEqual(
    listed.map((item) => [item.name, item.folder]),
    [
      ['箱单.pdf', work],
      ['提单.pdf', work],
    ],
  );
  assert.ok(listed.every((item) => /^[0-9a-f]{16}$/.test(item.id) && Number.isInteger(item.at)));
  assert.ok(listed[0].at >= listed[1].at);
  assert.ok(existsSync(record), '记在本机数据目录');
  const [waiting] = await call('pending_passwords');
  await call('open_with_password', { token: waiting.token, password: '123456' });
  assert.deepEqual(await names(), ['加密.pdf', '箱单.pdf', '提单.pdf']);

  // ---------- 已经开着的再打开 ----------
  const reopened = await call('open_recent', { id: await idOf('提单.pdf') });
  assert.equal(reopened.path, first);
  assert.deepEqual(await names(), ['提单.pdf', '加密.pdf', '箱单.pdf']);
  assert.equal((await call('open_documents')).length, 3, '已经开着的不开第二份');

  // ---------- 另存为 ----------
  assert.equal(await call('choose_save_path', { docId: reopened.docId }), true);
  await call('save_to_chosen_path', { docId: reopened.docId });
  assert.ok(existsSync(copy));
  const documents = ['提单 副本.pdf', '提单.pdf', '加密.pdf', '箱单.pdf'];
  assert.deepEqual(await names(), documents);

  // ---------- 草稿、编辑模板不记 ----------
  const draft = await call('create_document', {
    templateId: null,
    blank: { width: 300, height: 400, pages: 1 },
  });
  assert.equal(draft.draft, true);
  const packing = (await call('open_documents')).find((doc) => doc.path === second);
  const mine = await call('store_template', { docId: packing.docId, name: '箱唛', category: '' });
  const editing = await call('template_edit', { id: mine.id });
  assert.ok(editing.template);
  assert.deepEqual(await names(), documents, '草稿、编辑模板不进列表');

  // ---------- 最近用过的模板 ----------
  assert.deepEqual(await call('recent_templates'), [], '新建空白文档不算');
  await newFrom('builtin:carton-mark');
  await newFrom(mine.id);
  assert.deepEqual(await call('recent_templates'), [mine.id, 'builtin:carton-mark']);
  const [folder] = await call('template_folder_add');
  const put = await call('store_template', {
    docId: packing.docId,
    name: '进仓单',
    category: '出口',
    folder: folder.id,
  });
  await newFrom(put.id);
  assert.deepEqual(await call('recent_templates'), [put.id, mine.id, 'builtin:carton-mark']);
  const moved = await call('template_update', {
    id: put.id,
    name: '进仓单 新版',
    category: '进口',
  });
  assert.notEqual(moved.id, put.id);
  assert.deepEqual(
    await call('recent_templates'),
    [moved.id, mine.id, 'builtin:carton-mark'],
    '共享模板改名换了编号，跟着换',
  );
  await close(editing.docId);
  await call('template_remove', { id: mine.id });
  assert.deepEqual(await call('recent_templates'), [moved.id, 'builtin:carton-mark']);
  await call('template_remove', { id: moved.id });
  assert.deepEqual(await call('recent_templates'), ['builtin:carton-mark']);
  copyFileSync(locked, join(shared, '加密模板.pdf'));
  const { templates } = await call('template_shared_list', { folder: folder.id });
  const secret = templates.find((entry) => entry.name === '加密模板').id;
  assert.equal(await newFrom(secret), null);
  const [asked] = await call('pending_passwords');
  await call('cancel_password', { token: asked.token });
  const used = [secret, 'builtin:carton-mark'];
  assert.deepEqual(await call('recent_templates'), used, '要密码的模板也算');
  assert.deepEqual(await names(), documents, '从模板新建的草稿不进列表');

  // ---------- 引擎重启接回来的不重记 ----------
  const before = await call('recent_documents');
  await page.evaluate(() => {
    window.__recentEvents = [];
    window.__magpdfTransport.onEvent((event) => window.__recentEvents.push(event.method));
  });
  process.kill(enginePid(running.app.pid));
  await waitFor(
    '引擎重启后接回来',
    () => page.evaluate(() => window.__recentEvents.includes('engine.restored')),
    20_000,
    100,
  );
  assert.deepEqual(await call('recent_documents'), before);
  // 有打开密码的那份用记着的密码自动接回来，不再问
  assert.deepEqual(await call('pending_passwords'), []);
  assert.ok((await call('open_documents')).some((doc) => doc.path === locked));

  // ---------- 关掉再从最近里打开 ----------
  for (const doc of await call('open_documents')) await close(doc.docId);
  const secondId = await idOf('箱单.pdf');
  const back = await call('open_recent', { id: secondId });
  assert.equal(back.path, second);
  assert.equal((await names())[0], '箱单.pdf');
  assert.equal(await call('open_recent', { id: await idOf('加密.pdf') }), null, '要密码时是 null');
  const [prompt] = await call('pending_passwords');
  await call('cancel_password', { token: prompt.token });
  assert.equal((await names())[0], '箱单.pdf', '没打开的不提到最前');

  // ---------- 文件不在了 ----------
  await close(back.docId);
  // 这台机器的 Node 24.11 在 Windows 上 fs.rmSync 删不掉中文名的文件（不报错，有时直接崩），这里用 unlinkSync
  unlinkSync(second);
  assert.ok(!existsSync(second));
  const gone = await invokeTry(page, 'open_recent', { id: secondId });
  assert.deepEqual(
    [gone.err?.code, gone.err?.message],
    [2001, '找不到这个文件，可能被移走、改名或者删掉了'],
  );
  assert.ok((await names()).includes('箱单.pdf'), '那一条不自动去掉');
  const unknown = await invokeTry(page, 'open_recent', { id: '0'.repeat(16) });
  assert.equal(unknown.err?.code, 3005);

  // ---------- 去掉一条，退出再启动 ----------
  const left = await call('recent_document_remove', { id: secondId });
  assert.deepEqual(
    left.map((item) => item.name),
    ['提单 副本.pdf', '提单.pdf', '加密.pdf'],
  );
  await browser.close();
  requestWindowClose(running.app.pid);
  await exited(running.app, '第一次运行正常退出');

  again = await launchApp(appBin, [], { scratch, env });
  browser = await ready(again.port);
  assert.deepEqual(await call('recent_documents'), left, '重启后列表还在');
  assert.deepEqual(await call('recent_templates'), used);
  assert.equal((await call('open_recent', { id: left[0].id })).path, copy);

  // ---------- 清空 ----------
  assert.deepEqual(await call('recent_document_remove', {}), []);
  assert.deepEqual(await call('recent_documents'), []);
  assert.deepEqual(await call('recent_templates'), used, '清空文档不动模板');
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).documents, []);

  console.log(JSON.stringify({ ok: true, ms: Date.now() - started }));
} finally {
  await browser?.close().catch(() => {});
  running.app.kill();
  again?.app.kill();
  await cleanUp(scratch);
}
