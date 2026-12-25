/**
 * 端到端：打印前条码检查（方案 11.5，《交互设计》6.3、6.6）。用系统自带的 Microsoft Print to PDF 真查一遍：
 *   一页空白 A4，放一个 Code 128（默认大小）→ 文件 > 打印… → 选 Microsoft Print to PDF、实际大小：预览下面写
 *   “条码检查通过，共 1 个条码。”，没有清单，预览上没有框
 *   → 缩放改成自定义 20%：写“有 1 个条码可能扫不出：”，清单里一行（第 1 页、Code 128、原因），预览上框出这个条码，
 *     框在预览图之内、位置和条码对得上 → 点清单里这一行：框加重 → 点“打印”：不开始，出确认条“有 1 个条码可能扫不出。
 *     仍然打印吗？”，焦点在“返回”上 → 点“返回”：确认条收起，对话框还在，没有任务；确认条出来后按 Esc 也只收起确认条
 *   → 缩放改回实际大小：重新检查，通过，清单和框都没了
 *   → 打印偏移 X 设成 -40 mm，条码一部分推到纸外：“有一部分在可打印区域外面，打不全”，偏移改回 0，再次通过
 *   → 点“打印”：不出确认条，直接开始，状态栏“已打印到“printed.pdf”，共 1 页”
 *   → 再开一次打印对话框缩到 20%：点“打印”出确认条，点“仍然打印”这才开始，状态栏又说发出去了。
 * 然后另起一个实例，一页空白的 140×50 mm 上放两个 Code 128，按 2 列 × 1 行拆成两页：
 *   标签尺寸选 20×20 mm（条码缩得太小）：状态栏先说“…正在检查条码 k/2…”，最后说“拆分完成，共 2 页，有 2 个条码可能
 *   扫不出”，弹出“条码检查”对话框，清单两行；点第 2 页那一行：对话框关掉，编辑器翻到第 2 页 → 回到原文档再拆一次，
 *   标签和格子一样大（不缩小）：说“…条码检查通过（共 2 个条码）”，不弹对话框。
 *
 * 打印到文件的打印机本来要弹“另存为”，这里用 MAGPDF_PRINT_OUTPUT 直接指定输出文件。机器上没有
 * Microsoft Print to PDF 时跳过（退出码 0，打印一行说明）。文案以 packages/editor/src/i18n/zh-CN.ts 的 barcodeCheck、
 * split 两节为准。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/barcode-check.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 结果打印成一行 JSON（各步实际看到的文字、数值、用时），截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的
 * 鼠标键盘。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  editSettled,
  launchApp,
  parkMouse,
  repo,
  sleep,
  tilesSettled,
  waitFor,
  watchStatus,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const PRINTER = 'Microsoft Print to PDF';
const MM = 72 / 25.4;
/** 一次条码检查最多等多久（ms）：A4 的一页要零点几秒，几页也用不了这么久 */
const CHECK_MS = 60_000;

/** 界面上的文字，以 zh-CN.ts 为准 */
const TEXT = {
  passed: '条码检查通过，共 1 个条码。',
  problem: '有 1 个条码可能扫不出：',
  confirm: '有 1 个条码可能扫不出。仍然打印吗？',
  cut: '有一部分在可打印区域外面，打不全',
  sent: '已打印到“printed.pdf”，共 1 页',
  dialogNote: '按 203 dpi 的标签打印机、实际大小检查。打印时会按选的打印机再检查一遍。',
};

/** 一页空白的 PDF（`width`×`height` pt），交叉引用表按实际字节算。 */
function blankPdf(width, height) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width.toFixed(2)} ${height.toFixed(2)}] /Contents 4 0 R /Resources << >> >>`,
    '<< /Length 0 >>\nstream\n\nendstream',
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

/** 第 1 页上一点（页面坐标，pt）在窗口里的位置。 */
function onPage(page, x, y) {
  return page.evaluate(
    ([x, y]) => {
      const controller = window.__magpdf.controller();
      const view = controller.view;
      const rect = controller.pageLayout.pageRect(0);
      const scale = (view.zoom * 96) / 72;
      const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
      return {
        x: canvas.left + (rect.x + x - view.x) * scale,
        y: canvas.top + (rect.y + y - view.y) * scale,
      };
    },
    [x, y],
  );
}

/** 选中的那一个对象，是置入的组件时返回它（编号、包围盒、参数）。 */
function selectedComponent(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    if (doc.selection.length !== 1) return null;
    const object = doc.snapshot.pages[0].objects.find((o) => o.id === doc.selection[0]);
    return object?.component
      ? { id: object.id, bbox: object.bbox, component: object.component }
      : null;
  });
}

/** 在组件面板里点 Code 128，再点第 1 页上的 (x, y)，等到第 `version` 版、新条码被选中。 */
async function placeCode128(page, x, y, version) {
  await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
  const at = await onPage(page, x, y);
  await page.mouse.click(at.x, at.y);
  await editSettled(page, version, '置入条码');
  return waitFor(
    '新放的条码被选中',
    async () => {
      const found = await selectedComponent(page);
      return found?.component.kind === 'code128' ? found : null;
    },
    5_000,
  );
}

/**
 * 预览图（data URL 里的 PNG）上不是纯白的像素的外接矩形，占整张图的比例（左、上、右、下，0–1）。
 * 页面是空白的，只有条码在上面，所以这就是条码在预览上的位置；整张图都是白的时是 null。
 */
function inkOf(page, src) {
  return page.evaluate(async (src) => {
    const bytes = Uint8Array.from(atob(src.slice('data:image/png;base64,'.length)), (c) =>
      c.charCodeAt(0),
    );
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data, width, height } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let [left, top, right, bottom] = [width, height, -1, -1];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4;
        if (data[at] + data[at + 1] + data[at + 2] < 3 * 250) {
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x + 1);
          bottom = Math.max(bottom, y + 1);
        }
      }
    }
    return right < 0
      ? null
      : { left: left / width, top: top / height, right: right / width, bottom: bottom / height };
  }, src);
}

/** 活动文档的画布上，第 `index` 页（从 0 数）有多少比例在视口里（0–1，页面竖着排）。 */
function pageVisibleShare(page, index) {
  return page.evaluate((index) => {
    const controller = window.__magpdf.controller();
    const view = controller.view;
    const rect = controller.pageLayout.pageRect(index);
    const scale = (view.zoom * 96) / 72;
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    const top = Math.max(rect.y, view.y);
    const bottom = Math.min(rect.y + rect.height, view.y + canvas.height / scale);
    return Math.max(0, bottom - top) / rect.height;
  }, index);
}

/** 打开的文档：编号、名字、页数、各页尺寸（pt）、当前页。 */
function documents(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documentOrder.map((id) => ({
      id,
      name: state.documents[id].snapshot.name,
      pages: state.documents[id].snapshot.pages.map((p) => [p.width, p.height]),
      currentPage: state.documents[id].currentPage,
    }));
  });
}

const summary = { seconds: {} };
let skipped = false;
let lap = Date.now();
/** 记下从上一次到现在用了多少秒。 */
function took(what) {
  const now = Date.now();
  summary.seconds[what] = Number(((now - lap) / 1000).toFixed(1));
  lap = now;
}

/** 失败时把当时的画面存下来，再把错误原样抛出去。 */
async function withFailureShot(page, name, run) {
  try {
    return await run();
  } catch (error) {
    await page?.screenshot({ path: join(shots, name) }).catch(() => undefined);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// 一、打印对话框里的检查：A4 空白页上一个默认大小的 Code 128
// ---------------------------------------------------------------------------------------------

async function checkInPrintDialog() {
  const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  // 输出文件的名字用英文：这台机器的 Node 24.11 在 Windows 上 fs.rmSync 删不掉中文名的文件（不报错，文件还在），
  // 下面第 7b 步要先删掉它
  const printed = join(scratch, 'printed.pdf');
  const pdf = join(scratch, '空白A4.pdf');
  writeFileSync(pdf, blankPdf(210 * MM, 297 * MM), 'latin1');
  const { app, port } = await launchApp(appBin, [pdf], {
    scratch,
    env: { MAGPDF_PRINT_OUTPUT: printed },
  });
  let browser;
  let page;
  try {
    ({ browser, page } = await connect(port));
    await withFailureShot(page, 'barcode-check-failure.png', async () => {
      await tilesSettled(page, 1);
      await parkMouse(page);
      const statuses = await watchStatus(page);
      lap = Date.now();

      // 0. 放一个 Code 128（默认大小），文件 > 打印…
      const barcode = await placeCode128(page, 60, 80, 1);
      assert.deepEqual(barcode.component, {
        kind: 'code128',
        values: { content: 'SAMPLE-0001', size: 36, extra: { showText: false } },
      });
      await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
      await page
        .locator('.mg-menubar .mg-menu-item', {
          has: page.locator('.mg-menu-label', { hasText: '打印…' }),
        })
        .click();
      const dialog = page.locator('.mg-print-dialog');
      await dialog.waitFor({ timeout: 10_000 });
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

      const check = dialog.locator('.mg-print-check');
      const headline = dialog.locator('.mg-print-check-headline');
      const rows = dialog.locator('.mg-barcode-issue');
      const marks = dialog.locator('.mg-print-barcode-mark');
      const sheet = dialog.locator('.mg-print-preview .mg-print-sheet img');
      const scale = dialog.locator('select:has(option[value="custom"])');
      const submit = dialog.locator('button[type="submit"]');
      const confirm = dialog.locator('.mg-print-confirm');
      const headlineText = async () => (await headline.allTextContents()).join('');
      /** 等预览下面第一行变成 `wanted`（检查要重新查一遍，中间会写“正在检查条码 0/1…”）。 */
      const waitHeadline = (what, wanted) =>
        waitFor(what, async () => (await headlineText()) === wanted, CHECK_MS, 100);
      const runningJob = () => page.evaluate(() => window.__magpdf.store.getState().runningJob);
      const focused = () => page.evaluate(() => document.activeElement?.textContent ?? null);
      took('0 放条码、打开打印对话框、选打印机');

      // 1. 实际大小：检查通过，没有清单，预览上没有框
      await scale.selectOption('actual');
      await waitHeadline('检查通过', TEXT.passed);
      assert.equal(await check.getAttribute('aria-busy'), 'false', '检查做完了');
      assert.equal(await dialog.locator('.mg-barcode-issues').count(), 0, '没有清单');
      assert.equal(await marks.count(), 0, '预览上没有框');
      summary.actual = { headline: await headlineText() };
      took('1 实际大小检查通过');

      // 2. 缩放改成自定义 20%：条码缩得太小，扫不出
      await scale.selectOption('custom');
      await dialog.locator('input[aria-label="缩放比例"]').fill('20');
      await waitHeadline('有 1 个条码可能扫不出', TEXT.problem);
      assert.equal(await dialog.locator('.mg-barcode-issues').count(), 1, '有清单');
      assert.equal(await rows.count(), 1, '清单里一行');
      const row = (await rows.first().textContent()) ?? '';
      assert.ok(row.includes('第 1 页'), row);
      assert.ok(row.includes('Code 128'), row);
      assert.match(row, /模块宽度|打印后可能扫不出/);
      await waitFor('预览上有一个框', async () => (await marks.count()) === 1, 30_000, 100);
      took('2 缩到 20%');

      // 框落在预览图之内，位置和条码对得上。先直接问一遍主进程的 print_check（和界面发的是同一个命令），拿到引擎量出来
      // 的原始结果：条码的矩形（纸张坐标，pt）、页面落在纸上的位置、模块宽度
      const raw = await rawCheck(page);
      assert.equal(raw.barcodes.length, 1);
      const [found] = raw.barcodes;
      assert.equal(found.symbology, 'code128');
      assert.equal(found.text, 'SAMPLE-0001');
      assert.ok(found.problems.length > 0, '引擎也报了问题');
      // 清单上写的原因就是引擎报的：几种问题、模块宽度都对得上
      for (const problem of found.problems) {
        if (problem.kind === 'unreadable') assert.ok(row.includes('打印后可能扫不出'), row);
        if (problem.kind === 'smallModule') {
          const text = `模块宽度 ${problem.moduleMm.toFixed(2)} mm，低于建议的 ${problem.recommendedMm.toFixed(2)} mm`;
          assert.ok(row.includes(text), `${row} / ${text}`);
        }
      }
      // 条码在页面落在纸上的范围之内（页面缩成 20%，居中放在纸上）
      const [left, top, right, bottom] = raw.placement;
      assert.ok(
        found.rect[0] >= left - 0.5 &&
          found.rect[1] >= top - 0.5 &&
          found.rect[2] <= right + 0.5 &&
          found.rect[3] <= bottom + 0.5,
        `条码在页面的范围之内：${JSON.stringify(found.rect)} / ${JSON.stringify(raw.placement)}`,
      );
      took('2b 直接问 print_check');

      // 预览上的框：在预览图之内，中心和引擎报的矩形对得上，并且套着预览图里画出来的条码（整页空白，预览图上
      // 不是白色的像素全是条码）
      const imageBox = await sheet.boundingBox();
      const markBox = await marks.first().boundingBox();
      const tolerance = 0.5;
      assert.ok(
        markBox.x >= imageBox.x - tolerance &&
          markBox.y >= imageBox.y - tolerance &&
          markBox.x + markBox.width <= imageBox.x + imageBox.width + tolerance &&
          markBox.y + markBox.height <= imageBox.y + imageBox.height + tolerance,
        `框要在预览图之内：框 ${JSON.stringify(markBox)}，图 ${JSON.stringify(imageBox)}`,
      );
      const [paperWidth, paperHeight] = raw.paper;
      const expected = {
        x: imageBox.x + (((found.rect[0] + found.rect[2]) / 2) * imageBox.width) / paperWidth,
        y: imageBox.y + (((found.rect[1] + found.rect[3]) / 2) * imageBox.height) / paperHeight,
      };
      const center = { x: markBox.x + markBox.width / 2, y: markBox.y + markBox.height / 2 };
      assert.ok(
        Math.abs(center.x - expected.x) <= 1.5 && Math.abs(center.y - expected.y) <= 1.5,
        `框的中心要和引擎报的矩形对上：框 ${JSON.stringify(center)}，矩形 ${JSON.stringify(expected)}`,
      );
      const ink = await inkOf(page, await sheet.getAttribute('src'));
      assert.ok(ink, '预览图上画出了条码');
      const mark = {
        left: (markBox.x - imageBox.x) / imageBox.width,
        top: (markBox.y - imageBox.y) / imageBox.height,
        right: (markBox.x + markBox.width - imageBox.x) / imageBox.width,
        bottom: (markBox.y + markBox.height - imageBox.y) / imageBox.height,
      };
      // 框比条码每边宽 2 个 CSS 像素，加上框线的一半和预览图缩放的取整，不会差过 3 个像素
      const slackX = 3 / imageBox.width;
      const slackY = 3 / imageBox.height;
      assert.ok(
        mark.left - slackX <= ink.left &&
          mark.top - slackY <= ink.top &&
          mark.right + slackX >= ink.right &&
          mark.bottom + slackY >= ink.bottom,
        `框要套着条码：框 ${JSON.stringify(mark)}，条码 ${JSON.stringify(ink)}`,
      );
      summary.scaled = {
        headline: await headlineText(),
        row,
        raw: {
          dpi: raw.dpi,
          label: raw.label,
          paper: raw.paper,
          placement: raw.placement,
          ...found,
        },
        mark: { ...mark, imageBox, markBox },
        ink,
      };
      lap = Date.now();

      // 3. 点清单里这一行：框加重
      await rows.first().click();
      await waitFor(
        '框加重了',
        async () => (await dialog.locator('.mg-print-barcode-mark.is-selected').count()) === 1,
        5_000,
        50,
      );
      assert.ok((await rows.first().getAttribute('class')).includes('is-selected'), '这一行选中');
      assert.equal(await rows.first().getAttribute('aria-current'), 'true');
      await page.screenshot({ path: join(shots, 'barcode-check-issue.png') });

      // 4. 点“打印”：有问题，不开始，出确认条，焦点在“返回”上
      await submit.click();
      await confirm.waitFor({ timeout: 5_000 });
      assert.equal(await confirm.locator('p').textContent(), TEXT.confirm);
      assert.deepEqual(await confirm.locator('button').allTextContents(), ['仍然打印', '返回']);
      await waitFor('焦点在“返回”上', async () => (await focused()) === '返回', 3_000, 50);
      assert.equal(await dialog.isVisible(), true, '对话框没关');
      assert.equal(await runningJob(), null, '没有任务开始');
      assert.equal(existsSync(printed), false, '没有开始打印');
      summary.confirm = { text: await confirm.locator('p').textContent() };
      await page.screenshot({ path: join(shots, 'barcode-check-confirm.png') });
      await confirm.locator('button', { hasText: '返回' }).click();
      await confirm.waitFor({ state: 'detached', timeout: 5_000 });
      assert.equal(await dialog.isVisible(), true, '点“返回”之后对话框还在');
      assert.equal(await runningJob(), null, '点“返回”之后也没有任务');
      assert.equal(existsSync(printed), false, '还是没有开始打印');
      await waitFor('焦点回到“打印”上', async () => (await focused()) === '打印', 3_000, 50);

      // 4b. 确认条出来之后按 Esc：先收起确认条，对话框还在，也没有开始打印（再按一次才会关对话框）
      await submit.click();
      await confirm.waitFor({ timeout: 5_000 });
      await page.keyboard.press('Escape');
      await confirm.waitFor({ state: 'detached', timeout: 5_000 });
      assert.equal(await dialog.isVisible(), true, '按 Esc 只收起确认条，对话框还在');
      assert.equal(await runningJob(), null, '按 Esc 之后没有任务');
      assert.equal(existsSync(printed), false, '按 Esc 之后没有开始打印');
      took('3-4 点清单、确认条');

      // 5. 缩放改回实际大小：重新检查，通过，清单和框都没了
      await scale.selectOption('actual');
      await waitHeadline('重新检查，通过', TEXT.passed);
      assert.equal(await dialog.locator('.mg-barcode-issues').count(), 0, '清单没了');
      assert.equal(await marks.count(), 0, '框没了');
      assert.equal(await confirm.count(), 0, '确认条没有再冒出来');
      took('5 改回实际大小');

      // 6. 打印偏移 X 设成 -40 mm：条码有一部分推到纸外面（“高级”折叠着，先展开）
      const toggle = dialog.locator('.mg-print-advanced-toggle');
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
      const offsetX = dialog.locator('.mg-print-offset input').first();
      await offsetX.fill('-40');
      await waitHeadline('偏移之后有问题', TEXT.problem);
      assert.equal(await rows.count(), 1);
      const cutRow = (await rows.first().textContent()) ?? '';
      assert.ok(cutRow.includes(TEXT.cut), cutRow);
      await waitFor('预览上有一个框', async () => (await marks.count()) === 1, 30_000, 100);
      // 条码在纸外的那一部分不画，框贴着预览图的左边
      const cutBox = await marks.first().boundingBox();
      const cutImage = await sheet.boundingBox();
      assert.ok(
        Math.abs(cutBox.x - cutImage.x) <= 1,
        `框贴着预览图的左边：${cutBox.x} ${cutImage.x}`,
      );
      summary.cut = { row: cutRow };
      await page.screenshot({ path: join(shots, 'barcode-check-cut.png') });
      await offsetX.fill('0');
      await waitHeadline('偏移改回 0，通过', TEXT.passed);
      assert.equal(await dialog.locator('.mg-barcode-issues').count(), 0, '清单没了');
      assert.equal(await marks.count(), 0, '框没了');
      took('6 打印偏移');

      // 7. 点“打印”：检查通过，不出确认条，直接开始，状态栏说发出去了
      await submit.click();
      assert.equal(await confirm.count(), 0, '检查通过，不出确认条');
      await dialog.waitFor({ state: 'detached', timeout: 10_000 });
      await waitFor(
        '状态栏说发出去了',
        async () => (await statuses()).some(({ text }) => text === TEXT.sent),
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
      summary.printed = { status: TEXT.sent, bytes: statSync(printed).size };
      took('7 打印');

      // 7b. 再开一次打印对话框（先选上次用的打印机），缩到 20%：点“打印”出确认条，点“仍然打印”才开始
      rmSync(printed, { force: true });
      assert.equal(existsSync(printed), false, '上一次打出来的文件删掉了');
      await page.locator('.mg-menubar .mg-menu', { hasText: '文件' }).click();
      await page
        .locator('.mg-menubar .mg-menu-item', {
          has: page.locator('.mg-menu-label', { hasText: '打印…' }),
        })
        .click();
      await dialog.waitFor({ timeout: 10_000 });
      await waitFor(
        '又选上了上次用的打印机，设置读出来了',
        async () =>
          (await printerSelect.inputValue()) === PRINTER &&
          (await dialog.locator('.mg-print-note').allTextContents()).join('').includes('存成文件'),
        10_000,
      );
      await scale.selectOption('custom');
      await dialog.locator('input[aria-label="缩放比例"]').fill('20');
      await waitHeadline('缩到 20%，有问题', TEXT.problem);
      await submit.click();
      await confirm.waitFor({ timeout: 5_000 });
      assert.equal(await confirm.locator('p').textContent(), TEXT.confirm);
      assert.equal(existsSync(printed), false, '还没点“仍然打印”，没有开始打印');
      await confirm.locator('button', { hasText: '仍然打印' }).click();
      await dialog.waitFor({ state: 'detached', timeout: 10_000 });
      await waitFor(
        '状态栏又说发出去了',
        async () => (await statuses()).filter(({ text }) => text === TEXT.sent).length === 2,
        30_000,
        100,
      );
      await waitFor('输出文件又写出来了', async () => existsSync(printed), 30_000, 200);
      took('7b 仍然打印');
    });
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
    await cleanUp(scratch);
  }
}

/**
 * 直接问主进程 `print_check`（和界面发的是同一个命令），查第 1 页按 20%、Microsoft Print to PDF 的设置打出来
 * 之后的条码：返回引擎量出来的原始结果（条码的矩形、模块宽度、问题，纸张和页面落在纸上的位置），加上这台打印机
 * 的分辨率。界面上的文字只写了两位小数，位置只画了个框，这里拿到没取整的数，用来和界面对照。
 */
async function rawCheck(page) {
  const asked = async (command, args) => {
    const result = await call(page, command, args);
    assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
    return result.ok;
  };
  const [doc] = await asked('open_documents');
  const snapshot = await asked('engine_request', {
    method: 'doc.snapshot',
    params: { docId: doc.docId },
  });
  const caps = await asked('printer_capabilities', { params: { printer: PRINTER, devmode: null } });
  const settings = {
    printer: PRINTER,
    devmode: caps.devmode,
    paperId: caps.paperId,
    copies: 1,
    collate: false,
    scale: { mode: 'custom', percent: 20 },
    duplex: 'none',
    color: 'color',
    annotations: 'docAndAnnots',
    offsetMm: [0, 0],
    asImage: false,
    label: caps.label,
  };
  const result = await asked('print_check', {
    params: { docId: doc.docId, pageId: snapshot.pages[0].pageId, settings },
  });
  return { dpi: caps.dpi, label: caps.label, ...result };
}

// ---------------------------------------------------------------------------------------------
// 二、按网格拆分之后的自动检查：140×50 mm 的空白页上两个 Code 128，拆成左右两页
// ---------------------------------------------------------------------------------------------

/** 页面 > 按网格拆分…，填成 2 列 × 1 行。`label` 是 'cell'（和格子一样大）或者 [宽, 高]（mm）。 */
async function openSplitDialog(page, label) {
  await page.locator('.mg-menubar .mg-menu', { hasText: '页面' }).click();
  await page
    .locator('.mg-menubar .mg-menu-item', {
      has: page.locator('.mg-menu-label', { hasText: '按网格拆分…' }),
    })
    .click();
  const dialog = page.locator('.mg-split-dialog');
  await dialog.waitFor({ timeout: 10_000 });
  const field = (name) => dialog.locator('label', { hasText: name }).locator('input').first();
  await field('列数').fill('2');
  await field('行数').fill('1');
  if (label !== 'cell') {
    await dialog.locator('select').selectOption('custom');
    await field('宽（mm）').fill(String(label[0]));
    await field('高（mm）').fill(String(label[1]));
  }
  return dialog;
}

/** 点“拆分”，等对话框关掉。 */
async function submitSplit(dialog) {
  await dialog.locator('button[type="submit"]').click();
  try {
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
  } catch (error) {
    const text = await dialog.locator('.mg-template-error').allTextContents();
    throw new Error(`点了“拆分”对话框没关：${JSON.stringify(text)}`, { cause: error });
  }
}

async function checkAfterSplit() {
  const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  const pdf = join(scratch, '两个条码.pdf');
  writeFileSync(pdf, blankPdf(140 * MM, 50 * MM), 'latin1');
  const { app, port } = await launchApp(appBin, [pdf], { scratch });
  let browser;
  let page;
  try {
    ({ browser, page } = await connect(port));
    await withFailureShot(page, 'barcode-check-split-failure.png', async () => {
      await tilesSettled(page, 1);
      await parkMouse(page);
      const statuses = await watchStatus(page);
      const [source] = await documents(page);
      lap = Date.now();

      // 8.0 放两个 Code 128：左边的一格一个，右边的一格一个（格子是 70×50 mm，条码约 55×12.7 mm）。
      // 右边的内容改成 SAMPLE-0002，清单里分得出是哪一个
      await placeCode128(page, 10, 8, 1);
      await placeCode128(page, 205, 8, 2);
      const content = page.locator('#mg-comp-content');
      await content.fill('SAMPLE-0002');
      await content.press('Enter');
      await editSettled(page, 3, '改第二个条码的内容');
      took('8 放两个条码');

      /** 拆一次，等新文档打开、条码检查有结论；返回结论、新文档和用时。 */
      async function splitOnce(label, expectedSummary) {
        const known = (await documents(page)).map((doc) => doc.id);
        const dialog = await openSplitDialog(page, label);
        assert.match(
          await dialog.locator('.mg-split-settings .mg-dialog-meta').first().textContent(),
          expectedSummary,
        );
        const before = (await statuses()).length;
        await submitSplit(dialog);
        const started = Date.now();
        const result = await waitFor(
          '拆出来的 2 页新文档打开了',
          async () => (await documents(page)).find((doc) => !known.includes(doc.id)),
          30_000,
        );
        assert.equal(result.pages.length, 2);
        assert.equal(
          await page.evaluate(() => window.__magpdf.store.getState().activeDocumentId),
          result.id,
        );
        // 状态栏先说“…正在检查条码 k/2…”，查完才是结论；消息 4 秒后自己消失，看页面里记下的全部消息
        const verdict = await waitFor(
          '条码检查有了结论',
          async () =>
            (await statuses())
              .slice(before)
              .map(({ text }) => text)
              .find((text) => text.startsWith('拆分完成') && !text.includes('正在检查条码')),
          CHECK_MS,
          100,
        );
        const said = (await statuses()).slice(before).map(({ text }) => text);
        assert.equal(said[0], '拆分完成，共 2 页，正在检查条码 0/2…', JSON.stringify(said));
        assert.ok(said.includes('拆分完成，共 2 页，正在检查条码 1/2…'), JSON.stringify(said));
        return {
          verdict,
          result,
          said,
          seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
        };
      }

      // 8.1 标签尺寸 20×20 mm：格子（70×50 mm）缩到 29%，条码的模块只有 0.1 mm，打不出来
      const small = await splitOnce(
        [20, 20],
        /拆成 2 页，每页 20\.0×20\.0 mm。 格子按比例缩放到 29%/,
      );
      const report = page.locator('.mg-barcode-dialog');
      await report.waitFor({ timeout: 10_000 });
      assert.match(small.verdict, /^拆分完成，共 2 页，有 (\d+) 个条码可能扫不出$/);
      const flagged = Number(/有 (\d+) 个/.exec(small.verdict)[1]);
      assert.equal(flagged, 2, small.verdict);
      assert.equal(await report.locator('.mg-dialog-title').textContent(), '条码检查');
      assert.equal(await report.locator('.mg-dialog-meta').first().textContent(), TEXT.dialogNote);
      assert.equal(
        await report.locator('.mg-barcode-heading').textContent(),
        '有 2 个条码可能扫不出：',
      );
      const issueRows = report.locator('.mg-barcode-issue');
      assert.equal(await issueRows.count(), flagged, '清单里每个有问题的条码一行');
      const rowTexts = await issueRows.allTextContents();
      assert.ok(
        rowTexts[0].includes('第 1 页') && rowTexts[0].includes('SAMPLE-0001'),
        rowTexts[0],
      );
      assert.ok(
        rowTexts[1].includes('第 2 页') && rowTexts[1].includes('SAMPLE-0002'),
        rowTexts[1],
      );
      for (const text of rowTexts) {
        assert.ok(text.includes('Code 128'), text);
        assert.match(text, /模块宽度|打印后可能扫不出/);
      }
      await page.screenshot({ path: join(shots, 'barcode-check-split.png') });
      took('8.1 拆成 20×20 mm，弹出结果');

      // 点第 2 页的一行：对话框关掉，编辑器翻到第 2 页（当前页换了，画布也滚到了那一页）
      const shownBefore = await pageVisibleShare(page, 1);
      await issueRows.nth(1).click();
      await report.waitFor({ state: 'detached', timeout: 5_000 });
      await waitFor(
        '编辑器翻到第 2 页',
        async () =>
          (await documents(page)).find((doc) => doc.id === small.result.id)?.currentPage === 1,
        5_000,
        50,
      );
      await waitFor(
        '状态栏写着第 2/2 页',
        async () =>
          ((await page.locator('.mg-status').first().textContent()) ?? '').includes('第 2/2 页'),
        5_000,
        50,
      );
      await waitFor(
        '画布滚到了第 2 页',
        async () => (await pageVisibleShare(page, 1)) >= 0.5,
        5_000,
        50,
      );
      // 画布停下来之后，当前页还是第 2 页，不会弹回第 1 页
      await tilesSettled(page, 1);
      assert.equal(
        (await documents(page)).find((doc) => doc.id === small.result.id).currentPage,
        1,
        '翻到第 2 页之后一直停在那里',
      );
      const shownAfter = await pageVisibleShare(page, 1);
      assert.ok(shownAfter >= 0.5, `画布没有滚回去：${shownAfter}`);
      assert.equal(await page.locator('.mg-barcode-dialog').count(), 0);
      await parkMouse(page);
      await page.screenshot({ path: join(shots, 'barcode-check-split-page2.png') });
      took('8.2 点第 2 页那一行');

      // 8.3 回到原文档，再拆一次，标签和格子一样大：条码够大，检查通过，不弹对话框
      await page.locator('.mg-doc-tab').nth(0).click();
      await waitFor(
        '回到原文档',
        async () =>
          (await page.evaluate(() => window.__magpdf.store.getState().activeDocumentId)) ===
          source.id,
        5_000,
        50,
      );
      const normal = await splitOnce('cell', /拆成 2 页，每页 70\.0×50\.0 mm。/);
      assert.equal(normal.verdict, '拆分完成，共 2 页，条码检查通过（共 2 个条码）');
      // 对话框要弹的话在“有结论”的同一刻就会弹，等一帧再看
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done())));
      assert.equal(await page.locator('.mg-barcode-dialog').count(), 0, '检查通过，不弹对话框');
      took('8.3 正常大小的拆分');

      summary.split = {
        small: {
          verdict: small.verdict,
          rows: rowTexts,
          seconds: small.seconds,
          messages: small.said,
          page2Visible: { beforeClick: shownBefore, afterClick: shownAfter },
        },
        normal: { verdict: normal.verdict, seconds: normal.seconds, messages: normal.said },
      };
    });
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
    await cleanUp(scratch);
  }
}

await checkInPrintDialog();
if (!skipped) {
  await checkAfterSplit();
  console.log(JSON.stringify(summary));
}
