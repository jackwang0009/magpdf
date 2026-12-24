/**
 * 端到端：模板管理（方案 10.1、10.2、10.4，《交互设计》6.1、6.2、6.8）的主进程这一半。直接调主进程的命令（界面另有
 * 测试），弹对话框的几处用环境变量指定文件。
 *
 *   存一份模板 → 重名要“换掉”才行 → 改名称、分类（名称里带 `/`、`:`）→ 编辑模板 → 开着时不能改名、删除、换掉
 *   → 插一页、保存：完整重写，模板库里的页数、缩略图跟着变 → 从它新建是改过的样子 → 导出 → 导入两次（第二份叫“(2)”，
 *   坏文件、有密码的报原因）→ 拖到模板库上导入 → 有打开密码的模板：编辑时密码框上是模板名
 *   → 添加共享文件夹 → 存进去（分类是子文件夹）→ 同事放进来的文件列出、预览 → 改名换分类（文件跟着挪）→ 从它新建
 *   → 编辑共享模板，外面改掉文件后保存被拦下 → 删除
 *   → 结束引擎进程：接回来的模板标题还对 → 结束主进程，同事趁这时改了共享模板 → 再启动：恢复清单里的名字对，我的
 *   模板能存回去，共享模板存盘被拦下 → 移除文件夹，文件还在。
 *
 * 从头到尾，界面拿到的标题、名字里没有 template.pdf（我的模板的文件都叫这个）。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/templates.mjs。结果打印成一行 JSON。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
  vectorPdf,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);

/** 有打开密码的一页空白 PDF（标准安全处理器，40 位 RC4）：没有字符串和流，只要 O、U 算对。 */
function lockedPdf(password) {
  const PAD = Buffer.from(
    '28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a',
    'hex',
  );
  const padded = (text) => Buffer.concat([Buffer.from(text, 'latin1'), PAD]).subarray(0, 32);
  const md5 = (...parts) => createHash('md5').update(Buffer.concat(parts)).digest();
  const rc4 = (key, data) => {
    const s = [...Array(256).keys()];
    for (let i = 0, j = 0; i < 256; i++) {
      j = (j + s[i] + key[i % key.length]) & 255;
      [s[i], s[j]] = [s[j], s[i]];
    }
    let i = 0;
    let j = 0;
    return Buffer.from(
      data.map((byte) => {
        i = (i + 1) & 255;
        j = (j + s[i]) & 255;
        [s[i], s[j]] = [s[j], s[i]];
        return byte ^ s[(s[i] + s[j]) & 255];
      }),
    );
  };
  const permissions = Buffer.alloc(4);
  permissions.writeInt32LE(-4);
  const id = Buffer.from('magpdf-templates');
  const owner = rc4(md5(padded(password)).subarray(0, 5), padded(password));
  const key = md5(padded(password), owner, permissions, id).subarray(0, 5);
  const user = rc4(key, PAD);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
    `<< /Filter /Standard /V 1 /R 2 /P -4 /O <${owner.toString('hex')}> /U <${user.toString('hex')}> >>`,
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
  const hex = id.toString('hex');
  out +=
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<${hex}> <${hex}>] >>\n` +
    `startxref\n${xref}\n%%EOF\n`;
  return out;
}

const started = Date.now();
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-templates-'));
const work = join(scratch, 'docs');
const shared = join(scratch, '共享');
const exported = join(scratch, '导出', '导出的模板.pdf');
for (const dir of [work, shared, join(scratch, '导出')]) mkdirSync(dir, { recursive: true });
const source = join(work, '发货单.pdf');
writeFileSync(source, vectorPdf({ width: 100, height: 150 }, ['1 0 0 rg 20 20 150 150 re f']));
const locked = join(work, '加密.pdf');
writeFileSync(locked, lockedPdf('123456'), 'latin1');
const broken = join(work, '坏的.pdf');
writeFileSync(broken, 'not a pdf');
const env = {
  MAGPDF_RECOVERY_INTERVAL_MS: '300',
  MAGPDF_TEMPLATE_EXPORT: exported,
  MAGPDF_TEMPLATE_IMPORT: [exported, exported, broken, locked].join('|'),
  MAGPDF_TEMPLATE_FOLDER: shared,
};
const library = join(scratch, 'data', 'roaming', 'templates');

/** 界面拿到过的标题和名字。 */
const seenTitles = [];
const see = (...titles) => seenTitles.push(...titles);
let page;

async function call(command, args) {
  const result = await invokeTry(page, command, args);
  assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
  return result.ok;
}

async function refused(command, args, message) {
  const result = await invokeTry(page, command, args);
  assert.ok(result.err, `${command} 应当失败`);
  assert.match(result.err.message ?? String(result.err), message, command);
}

/** 插一页空白页在最前面。 */
async function insertBlank(docId) {
  const { version } = await engineRequest(page, 'doc.snapshot', { docId });
  await engineRequest(page, 'page.insert', {
    docId,
    baseVersion: version,
    at: 0,
    source: { blank: { width: 300, height: 200 } },
  });
}

/** 界面存盘的写法（主进程对模板去掉 `mode`）。 */
const save = (docId) => engineRequest(page, 'doc.save', { docId, mode: 'incremental' });

async function ready(port) {
  const connected = await connect(port);
  page = connected.page;
  await page.waitForFunction(() => window.__magpdfTransport && window.__magpdf, null, {
    timeout: 20_000,
  });
  await page.evaluate(() => {
    window.__templateEvents = [];
    window.__magpdfTransport.onEvent((event) => window.__templateEvents.push(event));
  });
  return connected.browser;
}

const events = (method) =>
  page.evaluate(
    (method) =>
      window.__templateEvents.filter((e) => e.method === method).map((event) => event.params),
    method,
  );

const myTemplate = async (id) => (await call('template_list')).find((entry) => entry.id === id);

/**
 * 把几个磁盘上的文件当作拖到模板库上的，发给主进程（界面发的就是这条消息连同这些 `File`），返回 `templates-dropped`
 * 事件的载荷。`File` 要带磁盘路径，所以用 CDP 直接给一个文件选择框指定文件。
 */
async function dropOnLibrary(files, token) {
  await page.evaluate((token) => {
    const input = document.createElement('input');
    Object.assign(input, { type: 'file', multiple: true, id: 'e2e-drop' });
    document.body.append(input);
    const internals = window.__TAURI_INTERNALS__;
    window.__dropped = new Promise((done) => {
      window.__listening = internals.invoke('plugin:event|listen', {
        event: 'templates-dropped',
        target: { kind: 'Any' },
        handler: internals.transformCallback((event) => {
          if (event.payload.token === token) done(event.payload);
        }),
      });
    });
    return window.__listening;
  }, token);
  const cdp = await page.context().newCDPSession(page);
  const { result } = await cdp.send('Runtime.evaluate', {
    expression: 'document.getElementById("e2e-drop")',
  });
  await cdp.send('DOM.setFileInputFiles', { objectId: result.objectId, files });
  await cdp.detach();
  return page.evaluate(async (token) => {
    const input = document.getElementById('e2e-drop');
    window.chrome.webview.postMessageWithAdditionalObjects(
      JSON.stringify({ magpdfDroppedTemplates: token }),
      input.files,
    );
    const late = new Promise((done) => setTimeout(() => done('没有收到事件'), 10_000));
    const payload = await Promise.race([window.__dropped, late]);
    input.remove();
    return payload;
  }, token);
}

async function exited(app, what) {
  await waitFor(what, () => app.exitCode !== null || app.signalCode !== null, 10_000);
}

const first = await launchApp(appBin, [source, locked], { scratch, env });
let second;
let browser;
try {
  browser = await ready(first.port);
  const [doc] = await waitFor(
    '命令行给的文档打开',
    async () => {
      const docs = await call('open_documents');
      return docs.length > 0 ? docs : null;
    },
    20_000,
  );

  // ---------- 我的模板 ----------
  const stored = await call('store_template', { docId: doc.docId, name: '发货单', category: '' });
  assert.deepEqual(
    [stored.name, stored.category, stored.folder, stored.pageCount, stored.builtin],
    ['发货单', '未分类', null, 1, false],
  );
  await refused(
    'store_template',
    { docId: doc.docId, name: '发货单', category: '' },
    /已经有同名的模板/,
  );
  const replaced = await call('store_template', {
    docId: doc.docId,
    name: '发货单',
    category: '',
    folder: null,
    replace: true,
  });
  assert.equal(replaced.id, stored.id, '换掉时编号不变');
  const renamed = await call('template_update', {
    id: stored.id,
    name: '箱唛/A:1',
    category: '出口',
  });
  assert.deepEqual([renamed.name, renamed.category], ['箱唛/A:1', '出口']);

  const editing = await call('template_edit', { id: stored.id });
  see(editing.title);
  assert.equal(editing.title, '箱唛/A:1.pdf');
  assert.deepEqual(editing.template, { name: '箱唛/A:1', shared: false });
  await insertBlank(editing.docId);
  await refused('template_update', { id: stored.id, name: 'x', category: '' }, /正开着/);
  await refused('template_remove', { id: stored.id }, /正开着/);
  await refused(
    'store_template',
    { docId: doc.docId, name: '箱唛/A:1', category: '出口', replace: true },
    /正开着/,
  );
  const saved = await save(editing.docId);
  see(saved.title);
  assert.deepEqual([saved.title, saved.mode], ['箱唛/A:1.pdf', 'full']);
  const updated = await myTemplate(stored.id);
  assert.equal(updated.pageCount, 2, '保存返回时页数已经更新');
  assert.notEqual(updated.thumbnail, renamed.thumbnail);
  await waitFor('doc.saved 到了界面', async () => (await events('doc.saved')).length > 0, 10_000);
  see(...(await events('doc.saved')).map((params) => params.title));
  see(...(await call('open_documents')).map((info) => info.title));
  await engineRequest(page, 'doc.close', { docId: editing.docId });

  const created = await call('create_document', { templateId: stored.id, blank: null });
  see(created.title);
  assert.equal(created.pageCount, 2, '从模板新建是改过的样子');
  assert.ok(!created.template);

  assert.equal(await call('template_export', { id: stored.id }), '导出的模板.pdf');
  assert.ok(
    readFileSync(exported).equals(readFileSync(join(library, stored.id, 'template.pdf'))),
    '导出的就是模板的 PDF',
  );
  const imported = await call('template_import');
  assert.deepEqual(
    imported.imported.map((entry) => [entry.name, entry.category, entry.pageCount]),
    [
      ['导出的模板', '未分类', 2],
      ['导出的模板 (2)', '未分类', 2],
    ],
  );
  assert.deepEqual(
    imported.failures.map((failure) => failure.name),
    ['坏的.pdf', '加密.pdf'],
  );
  assert.match(imported.failures[1].message, /有打开密码/);
  await refused('template_remove', { id: 'builtin:sorting' }, /内置模板/);
  const dropped = await dropOnLibrary([source, broken], 7);
  assert.deepEqual(
    [
      dropped.imported?.map((entry) => entry.name),
      dropped.failures?.map((failure) => failure.name),
    ],
    [['发货单'], ['坏的.pdf']],
    JSON.stringify(dropped),
  );

  // ---------- 有打开密码的模板 ----------
  const [waiting] = await call('pending_passwords');
  const unlocked = await call('open_with_password', { token: waiting.token, password: '123456' });
  const secret = await call('store_template', {
    docId: unlocked.docId,
    name: '加密模板',
    category: '',
  });
  await engineRequest(page, 'doc.close', { docId: unlocked.docId });
  assert.equal(await call('template_edit', { id: secret.id }), null);
  const [asked] = await call('pending_passwords');
  see(asked.name);
  assert.equal(asked.name, '加密模板.pdf');
  const opened = await call('open_with_password', { token: asked.token, password: '123456' });
  see(opened.title);
  assert.deepEqual([opened.title, opened.template?.name], ['加密模板.pdf', '加密模板']);
  await engineRequest(page, 'doc.close', { docId: opened.docId });

  // ---------- 共享文件夹 ----------
  assert.deepEqual(await call('template_folders'), []);
  const folders = await call('template_folder_add');
  assert.equal(folders.length, 1);
  assert.equal(folders[0].name, '共享');
  const folder = folders[0].id;
  assert.match(folder, /^shared-[0-9a-f]{16}$/);
  await refused('template_folder_add', undefined, /已经在列表里/);
  const put = await call('store_template', {
    docId: doc.docId,
    name: '提单',
    category: '出口',
    folder,
  });
  assert.match(put.id, /^shared:[0-9a-f]{32}$/);
  assert.deepEqual(
    [put.folder, put.category, put.pageCount, put.pending],
    [folder, '出口', 1, false],
  );
  assert.ok(existsSync(join(shared, '出口', '提单.pdf')));

  // 同事放进来的
  copyFileSync(source, join(shared, '外来的.pdf'));
  copyFileSync(locked, join(shared, '锁着的.pdf'));
  writeFileSync(join(shared, '坏的.pdf'), 'not a pdf');
  writeFileSync(join(shared, '~$提单.pdf'), 'lock');
  let list = await call('template_shared_list', { folder });
  assert.equal(list.truncated, false);
  assert.deepEqual(
    list.templates.map((entry) => [entry.category, entry.name, entry.pending]),
    [
      ['出口', '提单', false],
      ['未分类', '坏的', true],
      ['未分类', '外来的', true],
      ['未分类', '锁着的', true],
    ],
  );
  const [, bad, outside, protectedOne] = list.templates;
  const seen = await call('template_preview', { id: outside.id });
  assert.deepEqual([seen.pending, seen.pageCount, typeof seen.thumbnail], [false, 1, 'string']);
  const unreadable = await call('template_preview', { id: bad.id });
  assert.match(unreadable.problem, /打不开/);
  assert.equal((await call('template_preview', { id: protectedOne.id })).locked, true);
  list = await call('template_shared_list', { folder });
  assert.ok(
    list.templates.every((entry) => !entry.pending),
    '看过的从缓存里带出来',
  );

  const moved = await call('template_update', { id: put.id, name: '提单 新版', category: '进口' });
  assert.notEqual(moved.id, put.id);
  assert.deepEqual([moved.name, moved.category, moved.pending], ['提单 新版', '进口', false]);
  const sharedFile = join(shared, '进口', '提单 新版.pdf');
  assert.ok(existsSync(sharedFile) && !existsSync(join(shared, '出口', '提单.pdf')));
  await refused('template_update', { id: moved.id, name: 'a/b', category: '' }, /不能有 \//);
  const fromShared = await call('create_document', { templateId: moved.id, blank: null });
  see(fromShared.title);
  assert.equal(fromShared.pageCount, 1);

  const editingShared = await call('template_edit', { id: moved.id });
  see(editingShared.title);
  assert.deepEqual(editingShared.template, { name: '提单 新版', shared: true });
  await insertBlank(editingShared.docId);
  assert.equal((await save(editingShared.docId)).mode, 'full');
  await insertBlank(editingShared.docId);
  writeFileSync(sharedFile, vectorPdf({ width: 80, height: 80 }, ['0 1 0 rg 0 0 50 50 re f']));
  const colleague = readFileSync(sharedFile);
  await refused(
    'engine_request',
    { method: 'doc.save', params: { docId: editingShared.docId, mode: 'incremental' } },
    /打开之后被别人改过了/,
  );
  assert.ok(readFileSync(sharedFile).equals(colleague), '别人的修改没被盖掉');
  await refused('template_remove', { id: moved.id }, /正开着/);
  await engineRequest(page, 'doc.close', { docId: editingShared.docId });
  await call('template_remove', { id: moved.id });
  assert.ok(!existsSync(sharedFile));

  // ---------- 引擎重启 ----------
  const again = await call('template_edit', { id: stored.id });
  see(again.title);
  const outsideDoc = await call('template_edit', { id: outside.id });
  assert.deepEqual(outsideDoc.template, { name: '外来的', shared: true });
  process.kill(enginePid(first.app.pid));
  const restored = await waitFor(
    '引擎重启后接回来',
    async () => (await events('engine.restored'))[0],
    20_000,
    100,
  );
  see(...restored.docs.map((info) => info.title));
  const back = restored.docs.find((info) => info.path === again.path);
  assert.deepEqual(
    [back?.title, back?.template],
    ['箱唛/A:1.pdf', { name: '箱唛/A:1', shared: false }],
  );
  const sharedBack = restored.docs.find((info) => info.path === outsideDoc.path);
  assert.deepEqual(sharedBack?.template, { name: '外来的', shared: true });

  // ---------- 主进程被结束 ----------
  await insertBlank(back.docId);
  await insertBlank(sharedBack.docId);
  const leftover = join(scratch, 'data', 'local', 'recovery', `session-${first.app.pid}.json`);
  await waitFor(
    '两份的自动备份记进恢复文件',
    () => {
      try {
        const { docs } = JSON.parse(readFileSync(leftover, 'utf8'));
        return [again.path, outsideDoc.path].every((path) => {
          const entry = docs.find((item) => item.path === path);
          return Boolean(entry?.snapshot && existsSync(entry.snapshot));
        });
      } catch {
        return false;
      }
    },
    10_000,
  );
  await browser.close();
  first.app.kill();
  await exited(first.app, '第一次运行结束');
  // 同事趁这时改了共享模板
  const changed = vectorPdf({ width: 90, height: 90 }, ['0 0 1 rg 0 0 50 50 re f']);
  writeFileSync(outsideDoc.path, changed);

  second = await launchApp(appBin, [], { scratch, env });
  browser = await ready(second.port);
  const recoverable = await call('recoverable_documents');
  see(...recoverable.map((item) => item.name));
  const names = ['箱唛/A:1.pdf', '外来的.pdf'];
  const items = names.map((name) => recoverable.find((entry) => entry.name === name));
  assert.ok(
    items.every((item) => item?.unsaved),
    `恢复清单：${JSON.stringify(recoverable)}`,
  );
  const opening = await call('recover_documents', { ids: items.map((item) => item.id) });
  see(...opening.map((info) => info.title));
  const recovered = opening.find((info) => info.path === again.path);
  assert.deepEqual(
    [recovered?.title, recovered?.template?.name, recovered?.unsaved],
    ['箱唛/A:1.pdf', '箱唛/A:1', true],
  );
  const savedBack = await save(recovered.docId);
  see(savedBack.title);
  assert.equal((await myTemplate(stored.id)).pageCount, 3, '恢复后存回了模板');
  const stale = opening.find((info) => info.path === outsideDoc.path);
  await refused(
    'engine_request',
    { method: 'doc.save', params: { docId: stale.docId } },
    /打开之后被别人改过了/,
  );
  assert.equal(readFileSync(outsideDoc.path, 'latin1'), changed, '别人的修改没被盖掉');
  await engineRequest(page, 'doc.close', { docId: stale.docId });
  await engineRequest(page, 'doc.close', { docId: recovered.docId });
  await call('template_remove', { id: stored.id });
  assert.ok(!existsSync(join(library, stored.id)));
  assert.deepEqual(await call('template_folder_remove', { id: folder }), []);
  assert.ok(existsSync(join(shared, '外来的.pdf')), '移除只是不再列出');

  assert.ok(
    seenTitles.every((title) => !title.includes('template.pdf')),
    `标题里出现了 template.pdf：${seenTitles.join('、')}`,
  );
  console.log(JSON.stringify({ ok: true, titles: seenTitles.length, ms: Date.now() - started }));
} finally {
  await browser?.close().catch(() => {});
  first.app.kill();
  second?.app.kill();
  await cleanUp(scratch);
}
