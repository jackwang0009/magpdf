/**
 * 端到端：打印（方案 9.4、11.7，《交互设计》6.3）。用系统自带的 Microsoft Print to PDF 真打一遍：
 *   三页 A4（每页中间一块颜色：红、绿、蓝）→ 文件 > 打印… → 选 Microsoft Print to PDF → 预览出来，内容没有
 *   超出可打印区域，不出提示条 → 缩放改成 400%：预览里标出被裁掉的部分 → 改回实际大小 → 页码填“3, 1-2”，预览
 *   的第一张是蓝的 → 等预览下面的条码检查查完（三页色块，没有条码：“没有找到条码。”）→ 打印：不出确认条，
 *   对话框关掉，任务进程做完、文件写出来了，状态栏“已打印到“打出来的.pdf”，共 3 页” → 再开一个实例打开打出来的
 *   PDF：三页 A4，顺序是蓝、红、绿 → 这台打印机的纸张记进了 settings.json。条码有问题时的确认条、清单、预览上的框见
 *   barcode-check.mjs。
 *
 * 打印到文件的打印机本来要弹“另存为”，这里用 MAGPDF_PRINT_OUTPUT 直接指定输出文件。机器上没有
 * Microsoft Print to PDF 时跳过（退出码 0，打印一行说明）。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/print.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const PRINTER = 'Microsoft Print to PDF';
const MM = 72 / 25.4;
const COLORS = [
  ['红', [255, 0, 0]],
  ['绿', [0, 178, 0]],
  ['蓝', [0, 0, 255]],
];

/** 三页 A4，每页中间一块颜色（红、绿、蓝），四周留着很宽的白边。 */
function colorPdf() {
  const W = 595.28;
  const H = 841.89;
  const fills = ['1 0 0', '0 0.698 0', '0 0 1'];
  const kids = fills.map((_, i) => `${3 + 2 * i} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count 3 >>`,
  ];
  fills.forEach((fill, i) => {
    const content = `${fill} rg 150 300 295 240 re f`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Contents ${4 + 2 * i} 0 R /Resources << >> >>`,
    );
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  });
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

const call = (page, command, args) =>
  page.evaluate(
    async ([command, args]) => {
      try {
        return { ok: await window.__TAURI_INTERNALS__.invoke(command, args) };
      } catch (err) {
        return { err: typeof err === 'object' ? err : { message: String(err) } };
      }
    },
    [command, args],
  );
const must = async (promise, what) => {
  const result = await promise;
  assert.ok(!result.err, `${what}：${JSON.stringify(result.err)}`);
  return result.ok;
};
const pixelAt = (page, png, fx, fy) =>
  page.evaluate(
    async ([png, fx, fy]) => {
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const [r, g, b] = context.getImageData(
        Math.round(bitmap.width * fx),
        Math.round(bitmap.height * fy),
        1,
        1,
      ).data;
      return [r, g, b];
    },
    [png, fx, fy],
  );
const near = (a, b, t = 12) => a.every((v, i) => Math.abs(v - b[i]) <= t);

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const out = join(scratch, 'out');
mkdirSync(out);
const pdf = join(scratch, '三页.pdf');
writeFileSync(pdf, colorPdf(), 'latin1');
const printed = join(out, '打出来的.pdf');
let scratch2;
let skipped = false;
const summary = {};

async function printFromDialog() {
  const { app, port } = await launchApp(appBin, [pdf], {
    scratch,
    env: { MAGPDF_PRINT_OUTPUT: printed },
  });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);

    // 文件 > 打印…
    await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
    await page
      .locator('.mg-menubar .mg-menu-item', {
        has: page.locator('.mg-menu-label', { hasText: '打印…' }),
      })
      .click();
    const dialog = page.locator('.mg-print-dialog');
    await dialog.waitFor({ timeout: 10_000 });

    // 1. 打印机下拉里有 Microsoft Print to PDF 才能往下走；选它，等设置读出来
    const printerSelect = dialog.locator('select').first();
    await waitFor(
      '打印机列表有了',
      async () => (await printerSelect.locator('option').count()) > 0,
      10_000,
    );
    summary.printers = await printerSelect.locator('option').allTextContents();
    if (!summary.printers.some((name) => name.includes(PRINTER))) {
      skipped = true;
      console.log(`跳过：这台机器上没有 ${PRINTER}（有的是：${summary.printers.join('、')}）`);
      return;
    }
    await printerSelect.selectOption(PRINTER);
    await waitFor(
      '打印机的设置读出来了',
      async () =>
        (await dialog.locator('.mg-print-note').allTextContents()).join('').includes('存成文件'),
      10_000,
    );

    // 2. 预览出来：A4 打 A4，内容在中间，不出提示条，也没有被裁掉的标记
    const preview = dialog.locator('.mg-print-sheet img');
    const previewOf = (what, wanted) =>
      waitFor(
        what,
        async () => {
          if ((await dialog.locator('.mg-print-stale').count()) > 0) return null;
          const src = (await preview.count()) > 0 ? await preview.getAttribute('src') : null;
          if (!src?.startsWith('data:image/png;base64,')) return null;
          const rgb = await pixelAt(page, src.slice('data:image/png;base64,'.length), 0.5, 0.5);
          return near(rgb, wanted) ? rgb : null;
        },
        15_000,
        100,
      );
    await previewOf('预览的是第 1 页（红）', COLORS[0][1]);
    assert.equal(await dialog.locator('.mg-print-warning').count(), 0, '没有提示条');
    assert.equal(await dialog.locator('.mg-print-clipped-note').count(), 0, '没有被裁掉的内容');
    await page.screenshot({ path: join(shots, 'print-dialog.png') });

    // 3. 放大到 400%：色块伸出纸外，预览下面说明有内容被裁掉；改回实际大小就没有了
    const scale = dialog.locator('select:has(option[value="custom"])');
    await scale.selectOption('custom');
    await dialog.locator('input[aria-label="缩放比例"]').fill('400');
    await dialog.locator('.mg-print-clipped-note').waitFor({ timeout: 10_000 });
    // 这台打印机整张纸都能打，被裁掉的在纸外，预览上没有地方画斜线，只有说明
    assert.equal(
      await dialog.locator('.mg-print-clipped-note').textContent(),
      '有内容超出了纸张，会被裁掉。',
    );
    assert.equal(await dialog.locator('.mg-print-clipped').count(), 0);
    await page.screenshot({ path: join(shots, 'print-clipped.png') });
    await scale.selectOption('actual');
    await dialog.locator('.mg-print-clipped-note').waitFor({ state: 'detached', timeout: 10_000 });

    // 4. 页码填 3, 1-2：打 3 页，预览的第一张是第 3 页（蓝）
    await dialog.locator('input[aria-label="要打印的页码"]').fill('3, 1-2');
    await waitFor(
      '页数算出来了',
      async () => (await dialog.locator('.mg-print-count').textContent()).includes('共打印 3 页'),
      5_000,
    );
    summary.previewCenter = await previewOf('预览的第一张是第 3 页（蓝）', COLORS[2][1]);

    // 5. 点“打印”之前等预览下面的条码检查查完：改了页码要重新查这三页，三页色块上没有条码，结论是“没有找到条码。”。
    // 还没查完时点“打印”会出确认条、对话框不关，所以一定要等到结论再点；这时不出确认条，对话框关掉，
    // 任务进程做完，状态栏说发出去了
    const checkStart = Date.now();
    await waitFor(
      '条码检查查完，没有找到条码',
      async () =>
        (await dialog.locator('.mg-print-check-headline').allTextContents()).join('') ===
        '没有找到条码。',
      60_000,
      100,
    );
    summary.checkWaitSeconds = Number(((Date.now() - checkStart) / 1000).toFixed(1));
    await dialog.locator('button[type="submit"]').click();
    assert.equal(await dialog.locator('.mg-print-confirm').count(), 0, '没有条码问题，不出确认条');
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
    await waitFor(
      '状态栏说发出去了',
      async () =>
        (await page.evaluate(() => window.__magpdf.store.getState().statusMessage?.text)) ===
        '已打印到“打出来的.pdf”，共 3 页',
      30_000,
      100,
    );
    let last = -1;
    await waitFor(
      '输出文件写完',
      async () => {
        if (!existsSync(printed)) return null;
        const size = statSync(printed).size;
        if (size > 0 && size === last) return size;
        last = size;
        await sleep(400);
        return null;
      },
      30_000,
      200,
    );
    await page.screenshot({ path: join(shots, 'print-after.png') });

    // 6. 这台打印机这次用的纸张记下来了（下次打开对话框先选它）
    const settings = JSON.parse(
      readFileSync(join(scratch, 'data', 'roaming', 'settings.json'), 'utf8'),
    );
    summary.remembered = settings.printers?.[PRINTER];
    assert.equal(summary.remembered?.paper, 'A4');
    assert.deepEqual(summary.remembered?.offsetMm, [0, 0]);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

/** 7. 打出来的 PDF：再开一个实例打开它，三页 A4，顺序是蓝、红、绿。 */
async function checkPrinted() {
  scratch2 = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  const { app, port } = await launchApp(appBin, [printed], { scratch: scratch2 });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    const [doc] = await must(call(page, 'open_documents'), 'open_documents');
    const snapshot = await must(
      call(page, 'engine_request', { method: 'doc.snapshot', params: { docId: doc.docId } }),
      'doc.snapshot',
    );
    for (const info of snapshot.pages) {
      assert.ok(
        Math.abs(info.width - 210 * MM) < 1 && Math.abs(info.height - 297 * MM) < 1,
        `打出来的页是 A4：${info.width}×${info.height}`,
      );
    }
    const colors = [];
    for (const info of snapshot.pages) {
      const thumb = await must(
        call(page, 'engine_request', {
          method: 'render.thumbnail',
          params: { docId: doc.docId, pageId: info.pageId, width: 64, height: 90 },
        }),
        'render.thumbnail',
      );
      const rgb = await pixelAt(page, thumb.png, 0.5, 0.5);
      const hit = COLORS.findIndex(([, c]) => near(rgb, c));
      colors.push(hit < 0 ? `?${rgb}` : COLORS[hit][0]);
    }
    summary.printedColors = colors;
    assert.deepEqual(colors, ['蓝', '红', '绿'], '3、1、2 页');
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

await printFromDialog();
if (!skipped) {
  await checkPrinted();
  console.log(JSON.stringify(summary));
}
await cleanUp(scratch);
if (scratch2) await cleanUp(scratch2);
