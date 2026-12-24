/**
 * 印章库密码（《交互设计》4.2、《文件私有数据格式规范》9.3）：在真的桌面程序里导入一枚印章、设密码，看磁盘上只剩
 * 加密的原图；置入输错一次、输对一次；关掉重开还是设了密码的；用它盖骑缝章；更改密码（旧的不行、新的行）；
 * 去掉密码后原图的字节和导入的一样、置入不再问。最后翻一遍数据目录和 WebView2 的用户目录，密码哪里都没有。
 *
 * 数据目录和 WebView2 的用户目录都是这次新建的，用完删掉。测试窗口不抢焦点，不动真实的鼠标键盘。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/stamp-password.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 截图存到 tests/out/e2e/stamp-password-*.png。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
  isRunning,
  launchApp,
  pageRectOnScreen,
  repo,
  requestWindowClose,
  tilesSettled,
  vectorPdf,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
// 48×32 的小 PNG
const asset = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAYAAABU1PscAAAAtklEQVR4nO2XSw6AIAwF64vnMB7Fo/coxotoXJi4AARaQjGdnQrJPIp8iBzHcXoyxT7wsp5khO3Yo56gwZkl6VvDGbNg+AqABgdkABYsGLAiz5Uh0FOEX21rFwu0kM8JoSGvEiAmkgqhJS8OEBL5CqEpLwqQErmfn3d3u9DU0togUdMpVyRWDc3dHaUdSkVC1SFFUNK4dhRD/0eXAJtApNWhEFZEhj1KNL8PWLqZ/bICjuM41JUL93JqKVFg738AAAAASUVORK5CYII=',
  'base64',
);
const sealName = '测试印章.png';
const lockedName = `${sealName}（设了密码）`;
// 第一个密码带中文和前后空格：空格照算，不裁
const firstPassword = ' 印章 seal-secret-4321 ';
const secondPassword = 'seal-secret-8765';
/** 文件里不该出现的字节：两个密码里那段英文，UTF-8、UTF-16 都查 */
const passwordBytes = ['seal-secret-4321', 'seal-secret-8765'].flatMap((text) => [
  Buffer.from(text, 'utf8'),
  Buffer.from(text, 'utf16le'),
]);

const target = realpathSync(join(repo, 'target'));
const work = realpathSync(mkdtempSync(join(target, 'magpdf-stamp-password-')));
assert.equal(dirname(work), target);
const dataDir = join(work, 'data');
const sample = join(work, '印章库密码测试.pdf');
const output = join(repo, 'tests/out/e2e');

/** PNG 里第一个 IDAT 块的数据：明文哪怕只剩一段也认得出来。 */
function idatOf(png) {
  for (let at = 8; at + 8 <= png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') {
      return png.subarray(at + 8, at + 8 + png.readUInt32BE(at));
    }
  }
  throw new Error('样本图里没有 IDAT');
}

/** PNG 长边的像素数（IHDR 里的宽、高）。 */
function longSide(png) {
  return Math.max(png.readUInt32BE(16), png.readUInt32BE(20));
}

/** `directory` 下的全部文件。WebView2 的进程退出要一会儿，走到时已经没了的目录跳过。 */
function filesUnder(directory) {
  let items;
  try {
    items = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return items.flatMap((item) => {
    const path = join(directory, item.name);
    return item.isDirectory() ? filesUnder(path) : [path];
  });
}

/** `directory` 下内容里有 `needles` 中任何一个的文件；读不了的记进 `skipped`。 */
function filesContaining(directory, needles, skipped) {
  return filesUnder(directory).filter((file) => {
    let content;
    try {
      content = readFileSync(file);
    } catch {
      skipped.push(file);
      return false;
    }
    return needles.some((needle) => content.includes(needle));
  });
}

/** 印章库里唯一一条印章的目录。设了 `MAGPDF_DATA_DIR` 时，漫游数据在它下面的 roaming 里。 */
function entryDirectory() {
  const seals = join(dataDir, 'roaming', 'components', 'stamp-images', 'seal');
  const names = readdirSync(seals).filter((name) => /^[0-9a-f]{64}$/.test(name));
  assert.equal(names.length, 1, `印章库里应只有一条：${names.join('、')}`);
  return join(seals, names[0]);
}

const entryJson = (directory) => JSON.parse(readFileSync(join(directory, 'entry.json'), 'utf8'));

async function usingApp(run) {
  const scratch = mkdtempSync(join(work, 'webview-'));
  const { app, port } = await launchApp(appBin, [sample], {
    scratch,
    env: { MAGPDF_DATA_DIR: dataDir },
  });
  let browser;
  try {
    const connection = await connect(port);
    browser = connection.browser;
    await tilesSettled(connection.page, 1);
    await run(connection.page);
    requestWindowClose(app.pid);
    await waitFor('测试窗口退出', () => !isRunning(app.pid), 10_000);
  } finally {
    await browser?.close().catch(() => undefined);
    if (isRunning(app.pid)) app.kill();
  }
}

async function openLibrary(page) {
  await page.getByRole('button', { name: '印章库', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '印章库', exact: true });
  await dialog.getByText('正在读取印章库…').waitFor({ state: 'hidden' });
  return dialog;
}

const button = (dialog, name) => dialog.getByRole('button', { name, exact: true });
const passwordDialog = (page, title) => page.getByRole('dialog', { name: title, exact: true });
const field = (dialog, label) => dialog.getByLabel(label, { exact: true });
const statusSays = (page, text) => page.locator('.mg-status').getByText(text).waitFor();

/** 正在等着放下的图片文件名，没有是 null。 */
function placingName(page) {
  return page.evaluate(() => {
    const placing = window.__magpdf.store.getState().placing;
    return placing && typeof placing !== 'string' ? placing.file.name : null;
  });
}

/** 按 Esc 退出放置。 */
async function cancelPlacing(page) {
  await page.keyboard.press('Escape');
  await waitFor('退出放置', async () => (await placingName(page)) === null, 5_000);
}

/** 点一下页面放下等着的图，等修改生效。 */
async function placeOnPage(page, x, what) {
  const before = await documentState(page);
  const paper = await pageRectOnScreen(page);
  await page.mouse.click(paper.x + paper.width * x, paper.y + paper.height * 0.3);
  await editSettled(page, before.version + 1, what);
}

/** 各页上的图片对象。问引擎要：界面只载入看得到的那几页的对象。 */
async function pageImages(page) {
  const { docId, pageIds } = await engineDoc(page);
  const pages = [];
  for (const pageId of pageIds) {
    const objects = await engineRequest(page, 'obj.list', { docId, pageId, offset: 0 });
    pages.push(objects.flatMap((object) => object.image ?? []));
  }
  return pages;
}

async function save(page) {
  await page.keyboard.press('Control+s');
  await statusSays(page, /已保存/);
}

/** 密码不在界面的本地存储、store 和页面上。 */
async function assertNotKept(page) {
  const seen = await page.evaluate(
    () =>
      JSON.stringify({ ...localStorage }) +
      JSON.stringify(window.__magpdf.store.getState()) +
      document.body.innerHTML,
  );
  assert.ok(!seen.includes('seal-secret'), '密码不该留在界面上');
}

/** 错了之后密码全选中、好直接重输。 */
function waitAllSelected(input) {
  return waitFor(
    '错了之后密码全选中',
    () =>
      input.evaluate(
        (node) =>
          document.activeElement === node &&
          node.selectionStart === 0 &&
          node.selectionEnd === node.value.length,
      ),
    5_000,
  );
}

try {
  mkdirSync(output, { recursive: true });
  writeFileSync(
    sample,
    vectorPdf({ width: 100, height: 150 }, [
      '1 w 20 20 243 385 re S',
      '1 w 40 40 203 345 re S',
      '1 w 60 60 163 305 re S',
    ]),
    'latin1',
  );

  await usingApp(async (page) => {
    const library = await openLibrary(page);
    const chooser = page.waitForEvent('filechooser');
    await button(library, '导入图片…').click();
    await (await chooser).setFiles({ name: sealName, mimeType: 'image/png', buffer: asset });
    await button(library, sealName).waitFor();

    // 设密码
    await button(library, sealName).click();
    await button(library, '密码…').click();
    const setting = passwordDialog(page, `给「${sealName}」设置密码`);
    await field(setting, '新密码').fill(firstPassword);
    await field(setting, '再输一次').fill(firstPassword);
    await setting.screenshot({ path: join(output, 'stamp-password-set.png') });
    await page.keyboard.press('Enter');
    await setting.waitFor({ state: 'hidden' });
    await statusSays(page, `已给「${sealName}」设置密码`);
    const card = button(library, lockedName);
    await card.locator('.mg-stamp-lock svg').waitFor();
    const tiny = await card.locator('img').evaluate(async (image) => {
      await image.decode();
      const box = image.getBoundingClientRect();
      return {
        side: Math.max(image.naturalWidth, image.naturalHeight),
        shown: Math.max(box.width, box.height),
      };
    });
    assert.equal(tiny.side, 16, `设了密码的缩略图长边应是 16 像素：${JSON.stringify(tiny)}`);
    assert.ok(tiny.shown >= 60, `小图应放大铺满预览格：${JSON.stringify(tiny)}`);
    await library.screenshot({ path: join(output, 'stamp-password-library.png') });

    // 磁盘上：只有加密的原图，条目里是小缩略图；没有原图的字节，没有密码
    const directory = entryDirectory();
    assert.equal(existsSync(join(directory, 'source.bin')), false, '设了密码后不能有 source.bin');
    const sealed = readFileSync(join(directory, 'source.magseal'));
    assert.equal(sealed.toString('latin1', 0, 8), 'MAGSEAL1');
    assert.deepEqual(
      [sealed.readUInt32LE(8), sealed.readUInt32LE(12), sealed[16]],
      [65536, 3, 1],
      'Argon2id 参数应是 64 MiB、3 次、并行度 1',
    );
    assert.equal(sealed.length, 45 + asset.length + 16, '密文应是原图字节加认证标签');
    const described = entryJson(directory);
    assert.equal(described.protected, true);
    assert.equal(longSide(Buffer.from(described.thumbnail, 'base64')), 16);
    const skipped = [];
    const plain = [asset, idatOf(asset), Buffer.from(asset.toString('base64'))];
    assert.deepEqual(filesContaining(dataDir, plain, skipped), [], '不该再有原图的明文');
    assert.deepEqual(filesContaining(dataDir, passwordBytes, skipped), [], '不该记下密码');
    // 程序还开着，别处个别文件可能正占着；印章库在漫游数据里，那里的必须都读得到
    const roaming = join(dataDir, 'roaming');
    assert.deepEqual(
      skipped.filter((file) => file.startsWith(roaming)),
      [],
      '印章库里有读不了的文件',
    );

    // 置入先问密码；Esc 只关密码框，回到印章库，选中不变
    await card.click();
    await button(library, '置入').click();
    const unlock = passwordDialog(page, `输入「${sealName}」的密码`);
    await unlock.waitFor();
    await page.keyboard.press('Escape');
    await unlock.waitFor({ state: 'hidden' });
    assert.equal(await library.isVisible(), true, 'Esc 不该连印章库一起关掉');
    assert.equal(await card.getAttribute('aria-pressed'), 'true');

    // 置入：输错一次，输对一次
    await button(library, '置入').click();
    const password = field(unlock, '密码');
    // 少了前后空格就不是这个密码
    await password.fill(firstPassword.trim());
    await page.keyboard.press('Enter');
    await unlock.getByRole('alert').getByText('密码不对', { exact: true }).waitFor();
    assert.equal(await password.getAttribute('aria-invalid'), 'true');
    assert.equal(await placingName(page), null);
    await unlock.screenshot({ path: join(output, 'stamp-password-wrong.png') });
    await waitAllSelected(password);
    await page.keyboard.type(firstPassword);
    assert.equal(await password.inputValue(), firstPassword);
    await page.keyboard.press('Enter');
    await library.waitFor({ state: 'hidden' });
    await placeOnPage(page, 0.3, '置入设了密码的印章');
    assert.ok(
      (await pageImages(page))[0].some((image) => image.name === sealName && image.kind === 'seal'),
      '第 1 页上应有这枚印章',
    );
    await assertNotKept(page);
    await save(page);
  });

  await usingApp(async (page) => {
    // 重开还是设了密码的
    let library = await openLibrary(page);
    await button(library, lockedName).waitFor();
    assert.equal(await library.locator('.mg-stamp-library-item').count(), 1);
    await page.keyboard.press('Escape');
    await library.waitFor({ state: 'hidden' });

    // 盖骑缝章
    await page.locator('button.mg-comp-item[aria-haspopup="dialog"]').first().click();
    const seam = page.getByRole('dialog', { name: '骑缝章', exact: true });
    await button(seam, lockedName).click();
    const unlock = passwordDialog(page, `输入「${sealName}」的密码`);
    await field(unlock, '密码').fill(firstPassword);
    await button(unlock, '确定').click();
    await unlock.waitFor({ state: 'hidden' });
    await seam.locator('.mg-seam-stamp[aria-pressed="true"]').waitFor();
    await seam.screenshot({ path: join(output, 'stamp-password-seam.png') });
    const before = await documentState(page);
    await button(seam, '确定').click();
    await seam.waitFor({ state: 'hidden' });
    await editSettled(page, before.version + 1, '用设了密码的印章盖骑缝章');
    assert.deepEqual(
      (await pageImages(page)).map((images) => images.filter((image) => image.seam).length),
      [1, 1, 1],
      '每页应有一条骑缝章',
    );
    await save(page);

    // 更改密码
    library = await openLibrary(page);
    await button(library, lockedName).click();
    await button(library, '密码…').click();
    const change = passwordDialog(page, `更改「${sealName}」的密码`);
    await field(change, '现在的密码').fill(firstPassword);
    await field(change, '新密码').fill(secondPassword);
    await field(change, '再输一次').fill(secondPassword);
    await change.screenshot({ path: join(output, 'stamp-password-change.png') });
    await button(change, '确定').click();
    await change.waitFor({ state: 'hidden' });
    await statusSays(page, `已更改「${sealName}」的密码`);

    // 旧的不行，新的行
    await button(library, '置入').click();
    await field(unlock, '密码').fill(firstPassword);
    await page.keyboard.press('Enter');
    await unlock.getByRole('alert').getByText('密码不对', { exact: true }).waitFor();
    await field(unlock, '密码').fill(secondPassword);
    await page.keyboard.press('Enter');
    await library.waitFor({ state: 'hidden' });
    assert.equal(await placingName(page), sealName);
    await cancelPlacing(page);

    // 去掉密码
    library = await openLibrary(page);
    await button(library, lockedName).click();
    await button(library, '密码…').click();
    await field(change, '现在的密码').fill(secondPassword);
    await button(change, '去掉密码').click();
    await change.waitFor({ state: 'hidden' });
    await statusSays(page, `已去掉「${sealName}」的密码`);
    await button(library, sealName).waitFor();
    const directory = entryDirectory();
    assert.deepEqual(readFileSync(join(directory, 'source.bin')), asset, '原图应和导入的一样');
    assert.equal(existsSync(join(directory, 'source.magseal')), false);
    const described = entryJson(directory);
    assert.ok(!described.protected);
    assert.ok(longSide(Buffer.from(described.thumbnail, 'base64')) > 16, '缩略图应换回清楚的');

    // 置入不再问
    await button(library, sealName).click();
    await button(library, '置入').click();
    await library.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('dialog.mg-stamp-password').count(), 0);
    assert.equal(await placingName(page), sealName);
    await cancelPlacing(page);
    await assertNotKept(page);
  });

  // 整个工作目录（数据目录、WebView2 的用户目录、存下的 PDF）里都没有密码
  // WebView2 的进程比窗口晚退一会儿，退之前有几个文件占着：等到全都读得到再查
  let found = [];
  await waitFor(
    'WebView2 退干净、文件都读得到',
    () => {
      const skipped = [];
      found = filesContaining(work, passwordBytes, skipped);
      return skipped.length === 0;
    },
    20_000,
  );
  assert.deepEqual(found, [], '密码不该留在任何文件里');
  console.log('印章库密码通过：设置、磁盘上只有密文、解锁置入、重开保留、骑缝章、更改、去掉。');
} finally {
  await cleanUp(work);
}
