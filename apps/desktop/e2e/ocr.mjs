/**
 * 识别文字（方案 6.2）：「文字 → 识别当前页文字」打开识别面板并识别第 1 页；面板列出识别出的行；
 * Ctrl+F 把光标放进查找框，命中的行记成查找高亮；「复制本页文字」把整页文字写进剪贴板。
 * 要先有本机的 OCR 模型（`models/fetch-models.ps1`）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  isRunning,
  launchApp,
  repo,
  requestWindowClose,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const sample = join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf');

/** 活动文档第 `index` 页的识别状态。 */
function ocrPage(page, index) {
  return page.evaluate((at) => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId]?.ocr?.[at] ?? null;
  }, index);
}

const { app, port, scratch } = await launchApp(appBin, [sample]);
let browser;
try {
  const connection = await connect(port);
  browser = connection.browser;
  const { page } = connection;
  await tilesSettled(page, 1);

  await page.getByRole('button', { name: '文字', exact: true }).click();
  await page.getByRole('menuitem', { name: '识别当前页文字' }).click();
  const panel = page.locator('.mg-ocr-panel');
  await panel.waitFor();
  const started = Date.now();
  const result = await waitFor(
    '第 1 页识别完',
    async () => {
      const state = await ocrPage(page, 0);
      return state && state.status !== 'running' ? state : null;
    },
    60_000,
    100,
  );
  assert.equal(result.status, 'done', JSON.stringify(result));
  const texts = result.lines.map((line) => line.text);
  console.log(
    `识别第 1 页：${texts.length} 行，界面记的用时 ${result.elapsedMs} ms（等待 ${Date.now() - started} ms）`,
  );
  assert.ok(
    texts.some((text) => /BILL\s*OF\s*LADING/i.test(text)),
    `没有认出标题：\n${texts.join('\n')}`,
  );
  assert.equal(await panel.locator('.mg-ocr-line').count(), texts.length);
  assert.match(
    await panel.locator('.mg-ocr-status').textContent(),
    new RegExp(`第 1 页识别出 ${texts.length} 行`),
  );

  // Ctrl+F：光标进查找框，输入的词命中标题那一行
  await page.keyboard.press('Control+F');
  const find = panel.locator('.mg-ocr-find input');
  await waitFor(
    '查找框拿到焦点',
    () => find.evaluate((el) => el === document.activeElement),
    5_000,
  );
  await page.keyboard.type('lading');
  const highlight = await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].ocrHighlight;
  });
  assert.equal(highlight?.query, 'lading');
  assert.ok(highlight.focus, '有命中就要有当前那一处');
  assert.match(texts[highlight.focus.line], /lading/i);
  assert.match(await panel.locator('.mg-ocr-find-count').textContent(), /^1\/\d+$/);
  await page.keyboard.press('Escape');
  assert.equal(
    await page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      return state.documents[state.activeDocumentId].ocrHighlight ?? null;
    }),
    null,
    'Esc 清空查找框，高亮也去掉',
  );

  // 复制本页文字：写进系统剪贴板，状态栏说复制了几行
  await panel.getByRole('button', { name: '复制本页文字', exact: true }).click();
  const message = await waitFor(
    '状态栏说复制的结果',
    () => page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text ?? null),
    5_000,
  );
  assert.equal(message, `已复制 ${texts.length} 行文字`);
  // PowerShell 默认按控制台代码页（中文系统是 GBK）输出，读中文要先换成 UTF-8
  const clipboard = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(clipboard.replace(/\r\n/g, '\n').trimEnd(), texts.join('\n'));

  requestWindowClose(app.pid);
  await waitFor('测试窗口退出', () => !isRunning(app.pid), 10_000);
  console.log('识别文字：通过');
} finally {
  await browser?.close().catch(() => undefined);
  if (isRunning(app.pid)) app.kill();
  await cleanUp(scratch);
}
