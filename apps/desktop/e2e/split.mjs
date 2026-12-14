/**
 * 按网格拆分（方案 11.7，《交互设计》6.6）：自己生成一份两页的 A4，每页 2 列 3 行共 6 张标签（四边空 10 mm，
 * 标签之间空 6 mm，每张有黑框、“LABEL n”和一条颜色各不相同的色带），走一遍：
 *   选中两页 → 页面 > 按网格拆分… → 自动检测：认出 2 列 × 3 行 → 标签尺寸选 100×100 mm → 拆分：任务进程做完，
 *   12 页的新文档自动打开，状态栏先说“…正在检查条码 k/12…”（拆分之后自动做打印前条码检查），查完说“拆分完成，
 *   共 12 页，没有找到条码”（标签上只有黑框、文字和色带，没有条码），不弹条码检查的结果对话框；每页 100×100 mm，
 *   按原页序、每页从上到下从左到右（看每页色带的颜色），每页都通过保真校验（能修改，不是只能叠加内容）→
 *   原文档还是两页，没有改动。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/split.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  launchApp,
  parkMouse,
  repo,
  tilesSettled,
  waitFor,
  watchStatus,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const MM = 72 / 25.4;
const PAGE = { width: 210 * MM, height: 297 * MM };
const MARGIN = 10 * MM;
const GAP = 6 * MM;
const LABEL = {
  width: (PAGE.width - 2 * MARGIN - GAP) / 2,
  height: (PAGE.height - 2 * MARGIN - 2 * GAP) / 3,
};

/** 第 n 张标签（从 1 数）色带的红色分量：20、40……240，各不相同。 */
const red = (n) => n * 20;

/** 一页上的 6 张标签，第 `first` 张起。色带在标签下半截（从标签顶上量 50%–92%）。 */
function pageContent(first) {
  const ops = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 2; col++) {
      const n = first + row * 2 + col;
      const x = MARGIN + col * (LABEL.width + GAP);
      const top = PAGE.height - MARGIN - row * (LABEL.height + GAP);
      const bottom = top - LABEL.height;
      const f = (v) => v.toFixed(2);
      ops.push(
        `0 0 0 RG 1 w ${f(x + 0.5)} ${f(bottom + 0.5)} ${f(LABEL.width - 1)} ${f(LABEL.height - 1)} re S`,
        `BT /F1 28 Tf 0 0 0 rg ${f(x + 20)} ${f(top - 50)} Td (LABEL ${n}) Tj ET`,
        `${(red(n) / 255).toFixed(4)} 0.2 0.6 rg ${f(x + 20)} ${f(bottom + LABEL.height * 0.08)} ${f(LABEL.width - 40)} ${f(LABEL.height * 0.42)} re f`,
      );
    }
  }
  return ops.join('\n');
}

/** 两页的 PDF，交叉引用表按实际字节算。 */
function labelSheet() {
  const box = `[0 0 ${PAGE.width.toFixed(2)} ${PAGE.height.toFixed(2)}]`;
  const stream = (text) => `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`;
  const page = (contents) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Contents ${contents} 0 R /Resources << /Font << /F1 7 0 R >> >> >>`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    page(4),
    stream(pageContent(1)),
    page(6),
    stream(pageContent(7)),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.7\n';
  const offsets = objects.map((body, index) => {
    const at = Buffer.byteLength(out);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

/** 打开的文档：名字、页数、各页尺寸（pt）、改过没有。 */
function documents(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documentOrder.map((id) => ({
      id,
      name: state.documents[id].snapshot.name,
      pages: state.documents[id].snapshot.pages.map((p) => [p.width, p.height]),
      dirty: state.documents[id].snapshot.dirty,
    }));
  });
}

/**
 * 引擎里页数是 `count` 的那份文档，每页渲染成 64×64 的缩略图，取 (32, 46) 处（色带上）像素的红色分量。
 * 直接问引擎（`doc.snapshot`、`render.thumbnail`），不经过界面。
 */
function bandColors(page, count) {
  return page.evaluate(async (count) => {
    const transport = window.__magpdfTransport;
    for (let docId = 1; docId <= 8; docId++) {
      let snapshot;
      try {
        snapshot = await transport.request('doc.snapshot', { docId });
      } catch {
        continue;
      }
      if (snapshot.pages.length !== count) continue;
      const reds = [];
      for (const info of snapshot.pages) {
        const { png } = await transport.request('render.thumbnail', {
          docId,
          pageId: info.pageId,
          width: 64,
          height: 64,
        });
        const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, 0, 0);
        const [r, g, b] = context.getImageData(
          Math.round(bitmap.width / 2),
          Math.round(bitmap.height * 0.72),
          1,
          1,
        ).data;
        reds.push([r, g, b]);
      }
      return reds;
    }
    return null;
  }, count);
}

/**
 * 页数是 `count` 的那份文档每一页保真校验的结论（`ok` 或 `overlayOnly`）：请引擎把每页都校验一遍，等结论都有了。
 * 拆出来的页要能修改（方案 2.3），不能只能叠加内容。
 */
async function fidelityOfAll(page, count) {
  // 在 Node 这边轮询：waitForFunction 的判断函数是 async 时，返回的 Promise 本身就算“成立”，不会等结论
  return waitFor(
    `${count} 页的保真校验都有结论`,
    () =>
      page.evaluate(async (count) => {
        const { invoke } = window.__TAURI_INTERNALS__;
        for (const doc of await invoke('open_documents')) {
          const snapshot = await invoke('engine_request', {
            method: 'doc.snapshot',
            params: { docId: doc.docId },
          });
          if (snapshot.pages.length !== count) continue;
          if (!window.__splitFidelityAsked) {
            window.__splitFidelityAsked = true;
            await invoke('engine_request', {
              method: 'fidelity.check',
              params: { docId: doc.docId, pageIds: snapshot.pages.map((info) => info.pageId) },
            });
          }
          const verdicts = snapshot.pages.map((info) =>
            info.fidelity === 'ok'
              ? 'ok'
              : info.fidelity === 'pending'
                ? null
                : `${info.fidelity}：${info.fidelityReason}`,
          );
          return verdicts.includes(null) ? null : verdicts;
        }
        return null;
      }, count),
    30_000,
    100,
  );
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const pdf = join(scratch, '平台标签-2x3.pdf');
writeFileSync(pdf, labelSheet(), 'latin1');
const { app, port } = await launchApp(appBin, [pdf], { scratch });
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  const [source] = await documents(page);
  assert.equal(source.pages.length, 2);

  // 1. 选中两页，页面 > 按网格拆分…
  await page.evaluate(
    (id) => window.__magpdf.store.getState().setPageSelection(id, [0, 1]),
    source.id,
  );
  await page.locator('.mg-menubar .mg-menu', { hasText: '页面' }).click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: '按网格拆分…' }),
    })
    .click();
  const dialog = page.locator('.mg-split-dialog');
  await dialog.waitFor({ timeout: 10_000 });

  // 2. 自动检测：2 列 × 3 行，页边距约 7 mm（四边 10 mm 让出半条 6 mm 的空白带）
  await dialog.locator('button', { hasText: '自动检测' }).click();
  await waitFor(
    '自动检测有结果',
    async () => (await dialog.locator('[role="status"]').allTextContents()).join(''),
    10_000,
  );
  const note = (await dialog.locator('[role="status"]').allTextContents()).join('');
  assert.match(note, /认出 2 列 × 3 行/);
  const value = (label) =>
    dialog.locator('label', { hasText: label }).locator('input').first().inputValue();
  assert.equal(await value('列数'), '2');
  assert.equal(await value('行数'), '3');
  const margins = {
    top: Number(await value('上')),
    bottom: Number(await value('下')),
    left: Number(await value('左')),
    right: Number(await value('右')),
  };
  for (const [side, mm] of Object.entries(margins)) {
    assert.ok(Math.abs(mm - 7) <= 0.6, `${side} 页边距 ${mm} mm`);
  }
  assert.equal(await dialog.locator('.mg-split-cell').count(), 6);

  // 3. 标签尺寸选 100×100 mm，拆分；新文档打开后等条码自动检查的结论
  await dialog.locator('select').selectOption('100x100');
  const summary = await dialog.locator('.mg-split-settings .mg-dialog-meta').first().textContent();
  assert.match(summary, /拆成 12 页，每页 100\.0×100\.0 mm/);
  await page.screenshot({ path: join(shots, 'split-dialog.png') });
  // 状态栏的消息 4 秒后自己消失，先在页面里装好记录，拆分之后说过的每一句都读得到
  const statuses = await watchStatus(page);
  await dialog.locator('button[type="submit"]').click();
  try {
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  } catch (error) {
    const text = await dialog.locator('.mg-template-error').allTextContents();
    throw new Error(`点了“拆分”对话框没关：${JSON.stringify(text)}`, { cause: error });
  }
  const result = await waitFor(
    '拆出来的 12 页新文档打开了',
    async () => (await documents(page)).find((doc) => doc.pages.length === 12),
    30_000,
  );
  assert.equal(
    await page.evaluate(() => window.__magpdf.store.getState().activeDocumentId),
    result.id,
  );
  for (const [width, height] of result.pages) {
    assert.ok(
      Math.abs(width - 100 * MM) < 0.1 && Math.abs(height - 100 * MM) < 0.1,
      `${width}×${height}`,
    );
  }

  // 新文档打开之后，引擎在后台一页一页地检查条码：状态栏先说“…正在检查条码 k/12…”，查完才是结论。
  // 等到不再是“正在检查”的那一句；标签上没有条码，结论就该是“没有找到条码”，也不该弹出条码检查的结果对话框
  const opened = Date.now();
  const verdict = await waitFor(
    '条码检查有了结论',
    async () =>
      (await statuses())
        .map(({ text }) => text)
        .find((text) => text.startsWith('拆分完成') && !text.includes('正在检查条码')),
    60_000,
    100,
  );
  const checkSeconds = Number(((Date.now() - opened) / 1000).toFixed(1));
  const said = (await statuses()).map(({ text }) => text);
  const started = said.indexOf('拆分完成，共 12 页，正在检查条码 0/12…');
  assert.ok(started >= 0, `状态栏说过开始检查：${JSON.stringify(said)}`);
  assert.ok(said.lastIndexOf(verdict) > started, '结论在开始检查之后');
  assert.equal(verdict, '拆分完成，共 12 页，没有找到条码');
  assert.equal(await page.locator('.mg-barcode-dialog').count(), 0, '没有查出问题，不弹结果对话框');

  // 4. 顺序：第 k 页是第 k 张标签（色带的红色分量是 20k）
  const colors = await bandColors(page, 12);
  assert.ok(colors, '引擎里找到 12 页的文档');
  colors.forEach(([r, g, b], index) => {
    const n = index + 1;
    assert.ok(
      Math.abs(r - red(n)) <= 3 && Math.abs(g - 51) <= 3 && Math.abs(b - 153) <= 3,
      `第 ${n} 页色带 ${r},${g},${b}`,
    );
  });
  // 5. 拆出来的页都能修改：保真校验全部通过，没有“只能添加内容”的提示条
  const verdicts = await fidelityOfAll(page, 12);
  assert.deepEqual(verdicts, Array(12).fill('ok'));
  await tilesSettled(page, 1);
  await parkMouse(page);
  assert.equal(await page.locator('.mg-doc-banner').count(), 0, '没有提示条');
  // 整个过程里都没有弹出过条码检查的结果对话框
  assert.equal(await page.locator('.mg-barcode-dialog').count(), 0, '没有结果对话框');
  await page.screenshot({ path: join(shots, 'split-result.png') });

  // 6. 原文档不变
  const after = (await documents(page)).find((doc) => doc.id === source.id);
  assert.equal(after.pages.length, 2);
  assert.equal(after.dirty, false);

  console.log(
    JSON.stringify({
      source: source.name,
      detected: { cols: 2, rows: 3, margins },
      pages: result.pages.length,
      size: result.pages[0].map((pt) => Number((pt / MM).toFixed(1))),
      reds: colors.map(([r]) => r),
      barcodeCheck: { verdict, seconds: checkSeconds, statusMessages: said.length },
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await new Promise((done) => setTimeout(done, 200));
  await cleanUp(scratch);
}
