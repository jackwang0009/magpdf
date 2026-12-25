/**
 * 端到端：打印校准页（《交互设计》6.4）。用系统自带的 Microsoft Print to PDF 真打校准页。
 *
 * 先是主进程、引擎这一半，不开任何文档，直接调主进程命令 print_calibrate：
 *   偏移 0 打一张（份数、缩放、双面、批注、作为图像打印故意写成别的：应当不管）→ 任务做完，settings.json 里没有记
 *   这台打印机（printer_capabilities 的 remembered 还是空的）→ 参数不对的（没选打印机、偏移超范围）报参数不合法，
 *   界面不能直接调 print.calibration → 换一个实例，偏移 (1.5, −2)、标签模式打一张 → printer_remember_offset 记住
 *   偏移，remembered 里读得到、纸张没有记。
 *   最后开一个实例打开两张打出来的 PDF：各一页 A4，左上角十字线的中心偏移 0 在 (20, 20) mm ±0.2、偏移 (1.5, −2)
 *   在 (21.5, 18) mm，右下角的十字线同样平移。打出来的页另存成图（tests/out/e2e/print-calibration-*.png）供看。
 *
 * 再走一遍界面：新建套打模板 → Ctrl+P → 选 Microsoft Print to PDF：这台打印机没记过偏移，“高级”自动展开，偏移
 * 下面提一句先打校准页 → 打印校准页… → 打印校准页（对话框不关，状态栏说已保存）→ 量到的填 18.5、21 → 算出偏移：
 * 偏移框变成 (1.5, −1)，记给了这台打印机，那句提示没了 → 按新偏移再打一张，十字线在 (21.5, 19) mm。对话框的
 * 截图存到 tests/out/e2e/print-calibration-dialog*.png。
 *
 * 打印到文件的打印机本来要弹“另存为”，这里用 MAGPDF_PRINT_OUTPUT 直接指定输出文件。机器上没有
 * Microsoft Print to PDF 时跳过（退出码 0，打印一行说明）。只往这一台打印机发任务。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/print-calibration.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  engineRequest,
  engineTry,
  invokeTry,
  launchApp,
  openOverlayDialog,
  repo,
  sleep,
  vectorPdf,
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
/** A4 在驱动里的纸张编号（DMPAPER_A4）。 */
const A4_ID = 9;
const INVALID_ARGUMENT = 3005;

const must = async (page, command, args) => {
  const result = await invokeTry(page, command, args);
  assert.ok(!result.err, `${command}：${JSON.stringify(result.err)}`);
  return result.ok;
};

/** 起一个实例做 `work`，做完关掉。引擎起来之后才开始做。 */
async function withApp(options, files, work) {
  const { app, port } = await launchApp(appBin, files, options);
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await page.waitForFunction(() => Boolean(window.__TAURI_INTERNALS__), null, {
      timeout: 30_000,
    });
    // 引擎还没连上时请求立刻返回 E_ENGINE_RESTARTED；问一份不存在的文档，引擎回参数不合法就是起来了
    await waitFor(
      '引擎起来了',
      async () =>
        (await engineTry(page, 'doc.snapshot', { docId: 999_999 })).err?.code === INVALID_ARGUMENT,
      30_000,
      100,
    );
    return await work(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

/** 记下主进程转发的任务事件，等这个任务做完。 */
async function printJob(page, settings) {
  await page.evaluate(async () => {
    const events = (window.__jobEvents = []);
    const handler = window.__TAURI_INTERNALS__.transformCallback((event) =>
      events.push(event.payload),
    );
    await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', {
      event: 'engine-event',
      target: { kind: 'Any' },
      handler,
    });
  });
  const jobId = await must(page, 'print_calibrate', { params: { settings } });
  assert.equal(typeof jobId, 'number', `任务编号：${jobId}`);
  const ended = await waitFor(
    '校准页的打印任务做完',
    () =>
      page.evaluate(
        (jobId) =>
          window.__jobEvents.find(
            (event) =>
              (event.method === 'job.done' || event.method === 'job.failed') &&
              event.params.jobId === jobId,
          ) ?? null,
        jobId,
      ),
    60_000,
    100,
  );
  assert.equal(ended.method, 'job.done', JSON.stringify(ended.params));
  assert.equal(ended.params.pages, 1, '只打一页');
  assert.equal(ended.params.kind, 'print');
}

/** 打到文件的输出写完了（后台处理程序在任务结束之后才写完）。 */
async function fileWritten(path) {
  let last = -1;
  await waitFor(
    `${path} 写完`,
    async () => {
      if (!existsSync(path)) return false;
      const size = statSync(path).size;
      if (size > 0 && size === last) return true;
      last = size;
      await sleep(500);
      return false;
    },
    60_000,
    200,
  );
}

const capabilities = (page) =>
  must(page, 'printer_capabilities', { params: { printer: PRINTER, devmode: null } });

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const outputs = [join(scratch, '偏移0.pdf'), join(scratch, '偏移1.5.pdf')];
const summary = {};
let scratch2;
let skipped = false;
let base;

/** 偏移 0：别的设置故意写成要改掉的样子。 */
await withApp({ scratch, env: { MAGPDF_PRINT_OUTPUT: outputs[0] } }, [], async (page) => {
  const printers = await must(page, 'printers_list');
  if (!printers.some((printer) => printer.name === PRINTER)) {
    skipped = true;
    const names = printers.map((printer) => printer.name).join('、');
    console.log(`跳过：这台机器上没有 ${PRINTER}（有的是：${names}）`);
    return;
  }
  const caps = await capabilities(page);
  const a4 = caps.papers.find((paper) => paper.id === A4_ID);
  assert.ok(a4, `纸张里有 A4：${caps.papers.map((paper) => paper.name).join('、')}`);
  base = {
    printer: PRINTER,
    devmode: caps.devmode,
    paperId: a4.id,
    copies: 3,
    collate: true,
    scale: { mode: 'custom', percent: 50 },
    duplex: 'long',
    color: 'color',
    annotations: 'docAndAnnots',
    offsetMm: [0, 0],
    asImage: true,
    label: false,
  };
  await printJob(page, base);
  await fileWritten(outputs[0]);
  assert.deepEqual(
    (await capabilities(page)).remembered,
    { offsetMm: null, paper: null },
    '打校准页不记设置',
  );

  // 参数不对的：现在就报错，不打印
  for (const [what, command, params] of [
    ['没选打印机', 'print_calibrate', { settings: { ...base, printer: '' } }],
    ['偏移超范围', 'print_calibrate', { settings: { ...base, offsetMm: [0, 500] } }],
    ['记偏移没有打印机名', 'printer_remember_offset', { printer: ' ', offsetMm: [0, 0] }],
    ['记的偏移超范围', 'printer_remember_offset', { printer: PRINTER, offsetMm: [101, 0] }],
  ]) {
    const result = await invokeTry(page, command, { params });
    assert.equal(result.err?.code, INVALID_ARGUMENT, `${what}：${JSON.stringify(result)}`);
  }
  const direct = await engineTry(page, 'print.calibration', {
    path: join(scratch, '直接调.pdf'),
    paper: [595, 842],
    printer: PRINTER,
    paperName: null,
    offsetMm: [0, 0],
  });
  assert.equal(
    direct.err?.code,
    1001,
    `界面不能直接调 print.calibration：${JSON.stringify(direct)}`,
  );
  assert.ok(!existsSync(join(scratch, '直接调.pdf')));
});

if (!skipped) {
  /** 偏移 (1.5, −2)、标签模式；量过之后记偏移。 */
  await withApp({ scratch, env: { MAGPDF_PRINT_OUTPUT: outputs[1] } }, [], async (page) => {
    await printJob(page, { ...base, offsetMm: [1.5, -2], label: true });
    await fileWritten(outputs[1]);
    await must(page, 'printer_remember_offset', {
      params: { printer: PRINTER, offsetMm: [1.5, -2] },
    });
    summary.remembered = (await capabilities(page)).remembered;
    assert.deepEqual(summary.remembered, { offsetMm: [1.5, -2], paper: null });
  });

  scratch2 = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  await withApp({ scratch: scratch2 }, outputs, checkPrinted);
  await throughTheDialog();
  console.log(JSON.stringify(summary));
}
await cleanUp(scratch);
if (scratch2) await cleanUp(scratch2);

/** 页面上一块 [x, y, w, h]（mm，纸的左上角为原点）里墨的重心在横向（axis 0）或纵向（axis 1）的位置（mm）。 */
async function inkCenter(page, sheet, [x, y, w, h], axis) {
  const region = await engineRequest(page, 'render.region', {
    docId: sheet.docId,
    pageId: sheet.pageId,
    rect: [x * MM, sheet.height - (y + h) * MM, (x + w) * MM, sheet.height - y * MM],
    dpi: 600,
  });
  const at = await page.evaluate(
    async ([png, axis]) => {
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const { data, width, height } = context.getImageData(0, 0, bitmap.width, bitmap.height);
      let weight = 0;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const ink = 255 - data[i + 1];
        const px = (i / 4) % width;
        const py = Math.floor(i / 4 / width);
        weight += ink;
        sum += ink * ((axis === 0 ? px : py) + 0.5);
      }
      return weight > 0 ? sum / weight / (axis === 0 ? width : height) : null;
    },
    [region.png, axis],
  );
  assert.ok(at !== null, `这一块里没有线：${[x, y, w, h]}`);
  return axis === 0 ? x + at * w : y + at * h;
}

/**
 * 量两个十字线的中心。`[cx, cy]` 是应当在的位置；窗口只含十字线的一臂（旁边的“20 mm”、刻度、数字都在窗口外），
 * 放宽到 ±3 mm，偏得多了也量得出来。
 */
async function crossCenters(page, sheet, [dx, dy]) {
  const [width, height] = [sheet.width / MM, sheet.height / MM];
  const measure = async ([cx, cy], side) => {
    const armX = [cx - 3, cy + (side < 0 ? -9.5 : 5), 6, 4.5];
    const armY = [cx + (side < 0 ? -9.8 : 9), cy - 3, 0.8, 6];
    return [await inkCenter(page, sheet, armX, 0), await inkCenter(page, sheet, armY, 1)];
  };
  return [
    await measure([20 + dx, 20 + dy], -1),
    await measure([width - 20 + dx, height - 20 + dy], 1),
  ];
}

async function checkPrinted(
  page,
  sheets = [
    { path: outputs[0], offset: [0, 0], shot: 'print-calibration-0' },
    { path: outputs[1], offset: [1.5, -2], shot: 'print-calibration-1' },
  ],
) {
  const opened = await waitFor(
    '打出来的页都打开了',
    async () => {
      const documents = await must(page, 'open_documents');
      return documents.length === sheets.length ? documents : null;
    },
    30_000,
    200,
  );
  for (const { path, offset, shot } of sheets) {
    const doc = opened.find((candidate) => candidate.path.toLowerCase() === path.toLowerCase());
    assert.ok(doc, `打开了 ${path}：${opened.map((d) => d.path)}`);
    const snapshot = await engineRequest(page, 'doc.snapshot', { docId: doc.docId });
    assert.equal(snapshot.pages.length, 1, '一页');
    const [info] = snapshot.pages;
    assert.ok(
      Math.abs(info.width - 210 * MM) < 1 && Math.abs(info.height - 297 * MM) < 1,
      `打出来的页是 A4：${info.width}×${info.height}`,
    );
    const sheet = { docId: doc.docId, pageId: info.pageId, width: info.width, height: info.height };
    const whole = await engineRequest(page, 'render.region', {
      docId: sheet.docId,
      pageId: sheet.pageId,
      rect: [0, 0, sheet.width, sheet.height],
      dpi: 150,
    });
    writeFileSync(join(shots, `${shot}.png`), Buffer.from(whole.png, 'base64'));
    const found = await crossCenters(page, sheet, offset);
    const [width, height] = [sheet.width / MM, sheet.height / MM];
    const expected = [
      [20 + offset[0], 20 + offset[1]],
      [width - 20 + offset[0], height - 20 + offset[1]],
    ];
    summary[`offset ${offset.join(',')}`] = found.map((point) =>
      point.map((value) => Number(value.toFixed(3))),
    );
    found.forEach((point, which) => {
      point.forEach((value, axis) => {
        assert.ok(
          Math.abs(value - expected[which][axis]) <= 0.2,
          `偏移 ${offset}：第 ${which + 1} 个十字线在 ${point.map((v) => v.toFixed(3))} mm，应当在 ${expected[which]}`,
        );
      });
    });
  }
}

/**
 * 界面这一段：套打文档里开打印对话框，打校准页，填量到的数算偏移、记住，按新偏移再打一张量十字线。用的是一份新的
 * 数据目录，这台打印机没记过偏移。
 */
async function throughTheDialog() {
  const scratch3 = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  const base = join(scratch3, '单据.pdf');
  writeFileSync(
    base,
    vectorPdf({ width: 210, height: 297 }, ['1 0 0 RG 1 w 60 600 240 60 re S']),
    'latin1',
  );
  const printed = join(scratch3, '界面打的.pdf');
  const saved = '已保存“界面打的.pdf”';
  const suggest = '套打前建议先打一张校准页';
  await withApp(
    { scratch: scratch3, env: { MAGPDF_OVERLAY_BASE: base, MAGPDF_PRINT_OUTPUT: printed } },
    [],
    async (page) => {
      const overlay = await openOverlayDialog(page);
      await overlay.getByRole('button', { name: '新建', exact: true }).click();
      await overlay.waitFor({ state: 'detached', timeout: 30_000 });
      await waitFor(
        '底图的对象列表回来',
        () =>
          page.evaluate(() => {
            const store = window.__magpdf.store.getState();
            const doc = store.documents[store.activeDocumentId];
            return doc?.snapshot.pages[0].objects.some((object) => object.backdrop) ?? false;
          }),
        20_000,
      );
      const status = await watchStatus(page);
      const savedTimes = async () => (await status()).filter(({ text }) => text === saved).length;
      await page.keyboard.press('Control+p');
      const dialog = page.locator('.mg-print-dialog');
      await dialog.waitFor({ timeout: 10_000 });
      const printers = dialog.locator('select').first();
      await waitFor(
        '打印机列表有了',
        async () => (await printers.locator('option').count()) > 0,
        10_000,
      );
      await printers.selectOption(PRINTER);
      // 没记过偏移：“高级”自己展开，偏移下面有那一句
      await dialog.getByText(suggest).waitFor({ timeout: 10_000 });
      // 纸张选 A4（英文系统上驱动默认是 Letter），后面按 A4 量
      await dialog.locator('select').nth(1).selectOption(String(A4_ID));
      await dialog.getByRole('button', { name: '打印校准页…', exact: true }).click();
      const section = dialog.locator('.mg-print-calibration');
      await section.waitFor({ timeout: 5_000 });
      await section.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shots, 'print-calibration-dialog.png') });

      const print = section.getByRole('button', { name: '打印校准页', exact: true });
      await waitFor('能点“打印校准页”', () => print.isEnabled(), 10_000);
      await print.click();
      await waitFor('状态栏说校准页存好了', async () => (await savedTimes()) === 1, 60_000, 100);
      assert.equal(await dialog.count(), 1, '对话框不关');
      await fileWritten(printed);

      // 量到离左边 18.5（打偏左 1.5）、离上边 21（打偏下 1）：偏移改成 (1.5, −1)
      await section.locator('input[aria-label="十字线离纸的左边"]').fill('18.5');
      await section.locator('input[aria-label="离上边"]').fill('21');
      await section.getByRole('button', { name: '算出偏移', exact: true }).click();
      await section
        .getByText('打印偏移改成了 X 1.5、Y -1 mm，已记到这台打印机。')
        .waitFor({ timeout: 10_000 });
      const offsets = dialog.locator('.mg-print-offset input');
      assert.deepEqual(
        [await offsets.nth(0).inputValue(), await offsets.nth(1).inputValue()],
        ['1.5', '-1'],
      );
      assert.equal(await dialog.getByText(suggest).count(), 0, '记过偏移就不提了');
      assert.deepEqual((await capabilities(page)).remembered, {
        offsetMm: [1.5, -1],
        paper: null,
      });
      await section.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shots, 'print-calibration-dialog-applied.png') });

      // 按新偏移再打一张核对
      await waitFor(
        '上一张的输出能删掉',
        () => {
          try {
            // 不用 rmSync：Node 24.11 在 Windows 上删中文名的文件不报错，文件却还在
            unlinkSync(printed);
            return true;
          } catch {
            return false;
          }
        },
        10_000,
        200,
      );
      await waitFor('能再打一张', () => print.isEnabled(), 10_000);
      await print.click();
      await waitFor('第二张也存好了', async () => (await savedTimes()) === 2, 60_000, 100);
      await fileWritten(printed);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached', timeout: 10_000 });
    },
  );

  const scratch4 = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  await withApp({ scratch: scratch4 }, [printed], (page) =>
    checkPrinted(page, [{ path: printed, offset: [1.5, -1], shot: 'print-calibration-ui' }]),
  );
  await cleanUp(scratch3);
  await cleanUp(scratch4);
}
