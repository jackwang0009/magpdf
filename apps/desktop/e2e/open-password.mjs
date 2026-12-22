/**
 * 打开有打开密码的文档（《交互设计》6.9“密码”，《用户手册》第 4 节），走真程序，用命令行打开（拖放和“打开”对话框脚本
 * 驱动不了）。样本是脚本自己生成的小 PDF：三份有打开密码（AES-256 的中文带空格密码、RC4-128 的法文密码、超过
 * 127 字节的 AES-256 密码），一份没有。
 *
 * 期望：
 * - 没有密码的直接打开，有密码的一份一份问；输错了框不关、写“密码不对”，输对了打开；
 * - 改一处、Ctrl+S，存出来的文件还是加密的；关掉重开还要密码，改的还在；
 * - 杀掉引擎进程，有密码的文档用记着的密码接回来，没保存的修改还在，接着能改；
 * - 强制结束程序，崩溃恢复里要密码的照样问；取消、关掉程序都不删备份，下次启动还能恢复；
 * - 密码不进 store，不写进数据目录里的任何文件（日志、恢复文件、设置）。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/open-password.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/open-password-*.png。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  connect,
  enginePid,
  engineRequest,
  invokeTry,
  launchApp,
  repo,
  requestWindowClose,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

// ---- 生成带打开密码的 PDF（标准安全处理器） ----

/** 不限制任何权限。 */
const PERMISSIONS = -4;
const PADDING = Buffer.from(
  '28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A',
  'hex',
);

function digest(algorithm, ...parts) {
  const hash = createHash(algorithm);
  for (const part of parts) hash.update(part);
  return hash.digest();
}

const md5 = (...parts) => digest('md5', ...parts);
const xor = (key, value) => Buffer.from(Array.from(key, (byte) => byte ^ value));

function le32(number) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(number);
  return bytes;
}

function rc4(key, data) {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

function aesCbc(key, iv, data, padding) {
  const cipher = createCipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  cipher.setAutoPadding(padding);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

/** RC4-128（修订 3）：ISO 32000-1 算法 2、3、5。 */
function rc4Keys(user, owner, id) {
  const pad = (password) => Buffer.concat([password, PADDING]).subarray(0, 32);
  const repeat = (hashed) => {
    for (let i = 0; i < 50; i++) hashed = md5(hashed);
    return hashed;
  };
  const rounds = (key, data) => {
    for (let i = 0; i < 20; i++) data = rc4(xor(key, i), data);
    return data;
  };
  const o = rounds(repeat(md5(pad(owner))), pad(user));
  const key = repeat(md5(pad(user), o, le32(PERMISSIONS), id));
  const u = Buffer.concat([rounds(key, md5(PADDING, id)), Buffer.alloc(16)]);
  return { key, o, u };
}

/** AES-256（修订 6）的口令散列：ISO 32000-2 算法 2.B。 */
function hardenedHash(password, salt, extra) {
  let k = digest('sha256', password, salt, extra);
  for (let round = 1; ; round++) {
    const block = Buffer.concat([password, k, extra]);
    const e = aesCbc(
      k.subarray(0, 16),
      k.subarray(16, 32),
      Buffer.concat(Array(64).fill(block)),
      false,
    );
    const sum = e.subarray(0, 16).reduce((total, byte) => total + byte, 0);
    k = digest(['sha256', 'sha384', 'sha512'][sum % 3], e);
    if (round >= 64 && e[e.length - 1] <= round - 32) return k.subarray(0, 32);
  }
}

function aes256Keys(user, owner) {
  const key = randomBytes(32);
  const zero = Buffer.alloc(16);
  const none = Buffer.alloc(0);
  const [uv, uk, ov, ok] = [randomBytes(8), randomBytes(8), randomBytes(8), randomBytes(8)];
  const u = Buffer.concat([hardenedHash(user, uv, none), uv, uk]);
  const ue = aesCbc(hardenedHash(user, uk, none), zero, key, false);
  const o = Buffer.concat([hardenedHash(owner, ov, u), ov, ok]);
  const oe = aesCbc(hardenedHash(owner, ok, u), zero, key, false);
  const block = Buffer.concat([
    le32(PERMISSIONS),
    Buffer.from([255, 255, 255, 255]),
    Buffer.from('Tadb'),
    randomBytes(4),
  ]);
  const ecb = createCipheriv('aes-256-ecb', key, null);
  ecb.setAutoPadding(false);
  const perms = Buffer.concat([ecb.update(block), ecb.final()]);
  return { key, u, ue, o, oe, perms };
}

/**
 * 一页的 PDF，写着 `marker`。给了 `handler`（`rc4-128` 或 `aes-256`）和 `password`（字节）就加打开密码；AES-256
 * 按规范只用前 127 个字节。
 */
function pdf({ marker, handler, password }) {
  const hex = (bytes) => `<${bytes.toString('hex')}>`;
  const id = randomBytes(16);
  const owner = Buffer.from('owner-secret');
  let dictionary = null;
  /** 第 `number` 号对象里的数据加密 */
  let encrypt = (_number, data) => data;
  if (handler === 'rc4-128') {
    const { key, o, u } = rc4Keys(password, owner, id);
    dictionary = `<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${PERMISSIONS} /O ${hex(o)} /U ${hex(u)} >>`;
    encrypt = (number, data) => rc4(md5(key, Buffer.from([number, 0, 0, 0, 0])), data);
  } else if (handler === 'aes-256') {
    const { key, u, ue, o, oe, perms } = aes256Keys(password.subarray(0, 127), owner);
    dictionary =
      '<< /Filter /Standard /V 5 /R 6 /Length 256 /CF << /StdCF << /CFM /AESV3 /Length 32 >> >> ' +
      `/StmF /StdCF /StrF /StdCF /P ${PERMISSIONS} /U ${hex(u)} /O ${hex(o)} /UE ${hex(ue)} ` +
      `/OE ${hex(oe)} /Perms ${hex(perms)} >>`;
    encrypt = (_number, data) => {
      const iv = randomBytes(16);
      return Buffer.concat([iv, aesCbc(key, iv, data, true)]);
    };
  }
  const content = encrypt(
    4,
    Buffer.from(`0.2 0.4 0.8 rg 40 320 80 40 re f BT /F1 24 Tf 40 260 Td (${marker}) Tj ET`),
  );
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 5 0 R >> >> ' +
      '/Contents 4 0 R >>',
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`),
      content,
      Buffer.from('\nendstream'),
    ]),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...(dictionary ? [dictionary] : []),
  ];
  const parts = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = parts[0].length;
  const offsets = objects.map((body, index) => {
    const object = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      Buffer.from(body),
      Buffer.from('\nendobj\n'),
    ]);
    parts.push(object);
    const start = offset;
    offset += object.length;
    return start;
  });
  const encryption = dictionary ? ` /Encrypt 6 0 R /ID [${hex(id)} ${hex(id)}]` : '';
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
        offsets.map((start) => `${String(start).padStart(10, '0')} 00000 n \n`).join('') +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encryption} >>\n` +
        `startxref\n${offset}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}

// ---- 测试 ----

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

// `marker` 是页面上写的字（Helvetica，只写得了英文）
const BILL = {
  name: '提单.pdf',
  marker: 'BILL OF LADING',
  handler: 'aes-256',
  password: '提单 密码 2026',
};
const PACKING = {
  name: '箱单.pdf',
  marker: 'PACKING LIST',
  handler: 'rc4-128',
  password: 'hôtel café',
  // 老式加密的密码在文件里是 Latin-1（PDFDocEncoding）的字节
  bytes: Buffer.from('hôtel café', 'latin1'),
};
const CONTRACT = {
  name: '合同.pdf',
  marker: 'CONTRACT',
  handler: 'aes-256',
  password: 'contract-key-'.repeat(12),
};
const INVOICE = { name: '发票.pdf', marker: 'INVOICE' };
const PASSWORDS = [BILL.password, PACKING.password, CONTRACT.password.slice(0, 64), 'wrong-guess'];

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const work = join(scratch, 'docs');
mkdirSync(work);
for (const doc of [BILL, PACKING, CONTRACT, INVOICE]) {
  doc.path = join(work, doc.name);
  const password = doc.bytes ?? (doc.password && Buffer.from(doc.password));
  writeFileSync(doc.path, pdf({ marker: doc.marker, handler: doc.handler, password }));
}
const recoveryDir = join(scratch, 'data', 'local', 'recovery');
const env = {
  MAGPDF_RECOVERY_INTERVAL_MS: '300',
  MAGPDF_LOG: process.env.MAGPDF_LOG ?? 'warn',
};

let app;
let browser;

/** 起一次程序（接着用同一份数据目录），返回界面的页面。 */
async function start(files) {
  const launched = await launchApp(appBin, files, { scratch, env });
  app = launched.app;
  const connected = await connect(launched.port);
  browser = connected.browser;
  return connected.page;
}

const exited = () =>
  waitFor('程序退出', () => app.exitCode !== null || app.signalCode !== null, 10_000);

/** 像点右上角关闭按钮那样关掉（没有没保存的修改，直接退出）。 */
async function close() {
  await browser.close();
  requestWindowClose(app.pid);
  await exited();
}

const passwordDialog = (page) => page.locator('dialog.mg-document-password');

/** 等问到 `name` 的密码。 */
async function asked(page, name) {
  const dialog = passwordDialog(page);
  await dialog
    .locator('.mg-document-password-message', { hasText: name })
    .waitFor({ timeout: 15_000 });
  return dialog;
}

async function enter(page, name, password) {
  const input = (await asked(page, name)).locator('input');
  await input.fill(password);
  await input.press('Enter');
}

/** 界面里的一份文档：引擎那边的旋转、有没有没保存的修改；还没开着时是 null。 */
async function stateOf(page, name) {
  const dirty = await page.evaluate((name) => {
    const documents = Object.values(window.__magpdf.store.getState().documents);
    const found = documents.find((doc) => doc.snapshot.name === name);
    return found ? Boolean(found.snapshot.dirty) : null;
  }, name);
  const open = await invokeTry(page, 'open_documents');
  const info = open.ok?.find((doc) => doc.title === name);
  if (dirty === null || !info) return null;
  const docId = info.docId;
  const pages = await engineRequest(page, 'doc.snapshot', { docId });
  const snapshot = await engineRequest(page, 'doc.snapshot', {
    docId,
    pageIds: [pages.pages[0].pageId],
  });
  return { rotate: snapshot.pages[0].rotate, dirty };
}

const opened = (page, name) =>
  waitFor(`打开了 ${name}`, () => stateOf(page, name).catch(() => null), 15_000, 100);

const reaches = (page, name, expected, timeout = 15_000) =>
  waitFor(
    `${name} 变成 ${JSON.stringify(expected)}`,
    async () => {
      const state = await stateOf(page, name).catch(() => null);
      return state?.rotate === expected.rotate && state.dirty === expected.dirty;
    },
    timeout,
    100,
  );

const titles = (page) =>
  page.evaluate(() =>
    Object.values(window.__magpdf.store.getState().documents).map((doc) => doc.snapshot.name),
  );

/** 切到那一份，菜单里顺时针旋转 90°。 */
async function rotate(page, name, expected) {
  await page.evaluate((name) => {
    const state = window.__magpdf.store.getState();
    const [id] = Object.entries(state.documents).find(([, doc]) => doc.snapshot.name === name);
    state.activateDocument(id);
  }, name);
  await clickMenu(page, '页面', '顺时针旋转 90°');
  await reaches(page, name, { rotate: expected, dirty: true });
}

const notices = (page) => page.locator('.mg-notice-message').allTextContents();

/** 恢复文件里记着这份文档的、`since` 之后写的自动备份。 */
function backedUp(doc, since) {
  const file = join(recoveryDir, `session-${app.pid}.json`);
  return waitFor(
    `${doc.name} 的自动备份`,
    () => {
      if (!existsSync(file)) return false;
      const entry = (JSON.parse(readFileSync(file, 'utf8')).docs ?? []).find(
        (other) => other.path === doc.path,
      );
      const backup = entry?.snapshot;
      return backup && existsSync(backup) && statSync(backup).mtimeMs >= since ? backup : false;
    },
    10_000,
  );
}

const encrypted = (file) => readFileSync(file).includes('/Encrypt');

/** 上次没有正常退出的框：返回列着的 [文件名, 没保存的修改]，选“重新打开选中的”。 */
async function recover(page) {
  const dialog = page.getByRole('alertdialog', { name: '上次没有正常退出' });
  await dialog.waitFor({ timeout: 20_000 });
  const rows = await dialog.locator('tbody tr').evaluateAll((lines) =>
    lines.map((line) => {
      const cells = [...line.querySelectorAll('td')].slice(1).map((cell) => cell.textContent);
      return [cells[0], cells[2]];
    }),
  );
  assert.equal(await passwordDialog(page).count(), 0, '答复恢复的框之前不问密码');
  await dialog.getByRole('button', { name: '重新打开选中的' }).click();
  return rows.sort();
}

/** 数据目录里的文件（日志、恢复文件、设置）都不能有密码。 */
function assertNoPasswordIn(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) {
      assertNoPasswordIn(file);
      continue;
    }
    const bytes = readFileSync(file);
    for (const password of PASSWORDS) {
      assert.ok(!bytes.includes(password), `${file} 里有密码`);
    }
  }
}

const results = {};
const started = Date.now();
try {
  // 第一次：三份要密码的和一份不要的
  let page = await start([BILL.path, PACKING.path, CONTRACT.path, INVOICE.path]);
  await asked(page, BILL.name);
  await opened(page, INVOICE.name);
  assert.deepEqual(await titles(page), [INVOICE.name], '要密码的还没打开');
  await page.screenshot({ path: join(shots, 'open-password-1-ask.png') });

  await enter(page, BILL.name, 'wrong-guess');
  const problem = passwordDialog(page).locator('[role="alert"]');
  await problem.waitFor();
  assert.equal(await problem.textContent(), '密码不对，请重新输入');
  await page.screenshot({ path: join(shots, 'open-password-2-wrong.png') });
  await enter(page, BILL.name, BILL.password);
  await enter(page, PACKING.name, PACKING.password);
  await enter(page, CONTRACT.name, CONTRACT.password);
  await opened(page, CONTRACT.name);
  await passwordDialog(page).waitFor({ state: 'detached' });
  assert.deepEqual(
    (await titles(page)).sort(),
    [BILL, PACKING, CONTRACT, INVOICE].map((d) => d.name).sort(),
  );
  const kept = await page.evaluate(() => JSON.stringify(window.__magpdf.store.getState()));
  for (const password of PASSWORDS) assert.ok(!kept.includes(password), 'store 里有密码');
  results.opened = true;

  await rotate(page, BILL.name, 90);
  await page.keyboard.press('Control+s');
  await reaches(page, BILL.name, { rotate: 90, dirty: false });
  assert.ok(encrypted(BILL.path), 'Ctrl+S 之后文件还要是加密的');
  results.saved = true;
  await close();

  // 第二次：还要密码，改的还在；杀掉引擎，接回来接着改
  page = await start([BILL.path, INVOICE.path]);
  await opened(page, INVOICE.name);
  await enter(page, BILL.name, BILL.password);
  await reaches(page, BILL.name, { rotate: 90, dirty: false });
  await rotate(page, BILL.name, 180);
  await backedUp(BILL, 0);
  const engine = enginePid(app.pid);
  assert.ok(engine, '找得到自己起的引擎进程');
  process.kill(engine);
  await waitFor(
    '引擎换了一个',
    () => {
      const now = enginePid(app.pid);
      return now !== null && now !== engine;
    },
    20_000,
    200,
  );
  await reaches(page, BILL.name, { rotate: 180, dirty: true }, 20_000);
  await opened(page, INVOICE.name);
  assert.equal(await passwordDialog(page).count(), 0, '引擎重启后不用再输密码');
  // 只有引擎重启的那一条提示：没有说哪份没接回来
  const [notice, ...others] = await notices(page);
  assert.match(notice, /已经自动重新启动。没保存的修改从自动备份里恢复了/);
  assert.deepEqual(others, []);
  await page.getByRole('button', { name: '知道了' }).click();
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, 'open-password-3-engine-restarted.png') });
  // 接回来的文档接得上：再改一处，改的是提单，不是发票
  const edited = Date.now();
  await rotate(page, BILL.name, 270);
  assert.equal((await stateOf(page, INVOICE.name)).rotate, 0);
  results.engineRestarted = true;

  // 强制结束程序：恢复文件和备份留下
  await backedUp(BILL, edited);
  await browser.close();
  app.kill();
  await exited();

  // 第三次：崩溃恢复里要密码的照样问；取消、关掉程序
  page = await start([]);
  assert.deepEqual(
    await recover(page),
    [
      [BILL.name, '有自动备份'],
      [INVOICE.name, '—'],
    ].sort(),
  );
  await asked(page, BILL.name);
  await page.screenshot({ path: join(shots, 'open-password-4-recovery.png') });
  await passwordDialog(page).getByRole('button', { name: '取消' }).click();
  await passwordDialog(page).waitFor({ state: 'detached' });
  await opened(page, INVOICE.name);
  assert.deepEqual(await titles(page), [INVOICE.name]);
  assert.deepEqual(await notices(page), [], '取消不算失败');
  await close();

  // 第四次：备份还在，输了密码打开，改的还在；存回原来的文件，仍然要密码
  page = await start([]);
  assert.deepEqual(await recover(page), [[BILL.name, '有自动备份']]);
  await enter(page, BILL.name, BILL.password);
  await reaches(page, BILL.name, { rotate: 270, dirty: true });
  await page.keyboard.press('Control+s');
  await reaches(page, BILL.name, { rotate: 270, dirty: false });
  assert.ok(encrypted(BILL.path));
  await close();
  assert.deepEqual(
    readdirSync(recoveryDir).filter((file) => file.startsWith('held-')),
    [],
    '打开了的从恢复清单里划掉',
  );
  results.recovered = true;

  assertNoPasswordIn(join(scratch, 'data'));
  results.noPasswordOnDisk = true;
  console.log(JSON.stringify({ ...results, seconds: Math.round((Date.now() - started) / 1000) }));
} finally {
  await browser?.close().catch(() => undefined);
  app?.kill();
  await sleep(200);
  await cleanUp(scratch);
}
