/** 印章库：导入、去重、重启复用、从库移除；已保存的 PDF 仍带原图。 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  isRunning,
  launchApp,
  pageRectOnScreen,
  repo,
  requestWindowClose,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const asset = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAYAAABU1PscAAAAtklEQVR4nO2XSw6AIAwF64vnMB7Fo/coxotoXJi4AARaQjGdnQrJPIp8iBzHcXoyxT7wsp5khO3Yo56gwZkl6VvDGbNg+AqABgdkABYsGLAiz5Uh0FOEX21rFwu0kM8JoSGvEiAmkgqhJS8OEBL5CqEpLwqQErmfn3d3u9DU0togUdMpVyRWDc3dHaUdSkVC1SFFUNK4dhRD/0eXAJtApNWhEFZEhj1KNL8PWLqZ/bICjuM41JUL93JqKVFg738AAAAASUVORK5CYII=',
  'base64',
);
const target = realpathSync(join(repo, 'target'));
const work = realpathSync(mkdtempSync(join(target, 'magpdf-stamp-library-')));
assert.equal(dirname(work), target);
const dataDir = join(work, 'data');
const sample = join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf');
const first = join(work, '印章库测试甲.pdf');
const second = join(work, '印章库测试乙.pdf');
const sealName = '测试印章.png';
const signatureName = '测试签名.png';
const libraryButton = (page) => page.getByRole('button', { name: '印章库', exact: true });

async function usingApp(pdf, run) {
  const scratch = mkdtempSync(join(work, 'webview-'));
  const { app, port } = await launchApp(appBin, [pdf], {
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
  await libraryButton(page).click();
  const dialog = page.getByRole('dialog', { name: '印章库', exact: true });
  await dialog.getByText('正在读取印章库…').waitFor({ state: 'hidden' });
  return dialog;
}

async function importAsset(page, dialog, name, bytes = asset) {
  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: '导入图片…', exact: true }).click();
  await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: bytes });
}

function entry(dialog, name) {
  return dialog.getByRole('button', { name, exact: true });
}

async function place(page, dialog, name, kind, x) {
  await entry(dialog, name).click();
  await dialog.getByRole('button', { name: '置入', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const before = await documentState(page);
  const paper = await pageRectOnScreen(page);
  await page.mouse.click(paper.x + paper.width * x, paper.y + paper.height * 0.3);
  await editSettled(page, before.version + 1, '从印章库置入');
  assert.ok((await placedImages(page)).some((image) => image.name === name && image.kind === kind));
}

function placedImages(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    return doc.snapshot.pages[0].objects.flatMap((object) => object.image ?? []);
  });
}

async function save(page) {
  await page.keyboard.press('Control+s');
  await page
    .locator('.mg-status')
    .getByText(/已保存/)
    .waitFor();
}

try {
  copyFileSync(sample, first);
  copyFileSync(sample, second);
  await usingApp(first, async (page) => {
    const dialog = await openLibrary(page);
    await dialog.getByText('这里还没有印章', { exact: false }).waitFor();
    await importAsset(page, dialog, '坏图.png', Buffer.from('坏图'));
    await dialog
      .getByRole('alert')
      .getByText(/请选择能正常打开/)
      .waitFor();
    await importAsset(page, dialog, sealName);
    await entry(dialog, sealName).waitFor();
    assert.ok(
      await entry(dialog, sealName)
        .locator('img')
        .evaluate(async (image) => {
          await image.decode();
          return image.naturalWidth > 0;
        }),
    );
    await importAsset(page, dialog, '同一张图.png');
    await dialog.locator('.mg-stamp-library-body[aria-busy="false"]').waitFor();
    assert.equal(await dialog.locator('.mg-stamp-library-item').count(), 1);
    await dialog.getByRole('button', { name: '签名', exact: true }).click();
    await importAsset(page, dialog, signatureName);
    await entry(dialog, signatureName).waitFor();
    await dialog.getByRole('button', { name: '印章', exact: true }).click();
    const output = join(repo, 'tests/out/e2e');
    mkdirSync(output, { recursive: true });
    await entry(dialog, sealName).click();
    await dialog.screenshot({ path: join(output, 'stamp-library.png') });
    await place(page, dialog, sealName, 'seal', 0.2);
    await save(page);
  });
  await usingApp(second, async (page) => {
    const savedSeals = await openLibrary(page);
    await entry(savedSeals, sealName).waitFor();
    assert.equal(await savedSeals.locator('.mg-stamp-library-item').count(), 1);
    await place(page, savedSeals, sealName, 'seal', 0.2);
    const signatures = await openLibrary(page);
    await signatures.getByRole('button', { name: '签名', exact: true }).click();
    await place(page, signatures, signatureName, 'signature', 0.57);
    const seals = await openLibrary(page);
    await entry(seals, sealName).click();
    await seals.getByRole('button', { name: '移除…', exact: true }).click();
    await seals.getByRole('button', { name: '移除', exact: true }).click();
    await entry(seals, sealName).waitFor({ state: 'hidden' });
    assert.deepEqual((await placedImages(page)).map((image) => image.kind).sort(), [
      'seal',
      'signature',
    ]);
    await page.keyboard.press('Escape');
    await seals.waitFor({ state: 'hidden' });
    await save(page);
  });
  await usingApp(first, async (page) => {
    assert.equal((await placedImages(page)).find((image) => image.kind === 'seal')?.name, sealName);
    const dialog = await openLibrary(page);
    await dialog.getByText('这里还没有印章', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: '签名', exact: true }).click();
    await entry(dialog, signatureName).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  });
  console.log('印章库通过：导入、缩略图、去重、跨文档复用、重启保留、移除和已保存 PDF 重开。');
} finally {
  await cleanUp(work);
}
