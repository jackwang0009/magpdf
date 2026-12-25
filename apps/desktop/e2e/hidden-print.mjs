/**
 * 端到端：隐藏的对象不打印、保存前提醒（《交互设计》2.3、6.3）。
 *   一页 A4（红块、蓝块、一行字）→ 图层面板点红块的眼睛 → Ctrl+P：预览里没有红色、有蓝色，下面写“有 1 个隐藏的
 *   对象不会打印” → 打印到 PDF → 勾“作为图像打印”再打一遍 → Ctrl+S 弹提醒（焦点在“照常保存”上，问完之前没有存），
 *   点“照常保存” → 再改一处（蓝块往右挪一步），Ctrl+S 不再弹 → 另开实例看：两次打出来的都没有红色、有蓝色和字；
 *   存下来的文件里红块还在。
 *
 * 打印只用系统自带的 Microsoft Print to PDF（MAGPDF_PRINT_OUTPUT 指定输出文件）；没有它时打印那两遍跳过（打印
 * 一行说明），保存提醒照测。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/hidden-print.mjs
 */
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  colorShares,
  connect,
  documentState,
  editSettled,
  launchApp,
  pageColors,
  parkMouse,
  printFromDialog,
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

/** 一页 A4：左边红块、右边蓝块、下面一行黑字（字要字体资源，`vectorPdf` 不带资源，这里自己拼）。 */
function samplePdf() {
  const content = [
    '1 0 0 rg 80 520 180 140 re f',
    '0 0 1 rg 330 520 180 140 re f',
    '0 0 0 rg BT /F1 24 Tf 80 440 Td (HIDDEN PRINT TEST) Tj ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents 4 0 R ' +
      '/Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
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

/** 第 1 页的对象（从底到顶）。 */
const pageObjects = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[0].objects.map(
      ({ id, type, bbox }) => ({ id, type, bbox }),
    );
  });

const hiddenIds = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return [...(state.documents[state.activeDocumentId].hidden ?? [])];
  });

/** 打印的样子：红块不在，蓝块和那行字在。 */
function assertRedGone(colors, what) {
  assert.ok(
    colors.red < 0.001 && colors.blue > 0.02 && colors.dark > 0,
    `${what}应该没有红色、有蓝色和字：${JSON.stringify(colors)}`,
  );
}

/** 等预览按现在的设置画好（不是压暗着的旧图），返回里面各种颜色的占比。 */
function previewColors(page, dialog) {
  const image = dialog.locator('.mg-print-sheet img');
  return waitFor(
    '预览画好',
    async () => {
      if ((await dialog.locator('.mg-print-stale').count()) > 0) return null;
      const src = (await image.count()) > 0 ? await image.getAttribute('src') : null;
      if (!src?.startsWith('data:image/png;base64,')) return null;
      return colorShares(page, src.slice('data:image/png;base64,'.length));
    },
    20_000,
    100,
  );
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const spare = [];
const pdf = join(scratch, '隐藏对象.pdf');
writeFileSync(pdf, samplePdf(), 'latin1');
const output = join(scratch, '打印输出.pdf');
const printed = [];
const summary = {};

/** 起一个实例打开 `file`，等画好了做 `run`，做完关掉。 */
async function withApp(file, dir, env, run) {
  const { app, port } = await launchApp(appBin, [file], { scratch: dir, env });
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    await tilesSettled(page, 1);
    await parkMouse(page);
    return await run(page);
  } finally {
    await browser?.close().catch(() => undefined);
    app.kill();
    await sleep(500);
  }
}

/** 另开一个实例（自己的数据目录）打开 `file`，返回第 1 页里各种颜色的占比。 */
function colorsOf(file) {
  const dir = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
  spare.push(dir);
  return withApp(file, dir, {}, pageColors);
}

await withApp(pdf, scratch, { MAGPDF_PRINT_OUTPUT: output }, async (page) => {
  const status = await watchStatus(page);
  const saidTimes = async (text) =>
    (await status()).filter((message) => message.text === text).length;

  // 1. 图层面板点红块的眼睛
  const objects = await waitFor(
    '第 1 页的三个对象列出来',
    async () => {
      const found = await pageObjects(page);
      return found.length === 3 ? found : null;
    },
    10_000,
  );
  const red = objects.findIndex((object) => object.type === 'path' && object.bbox.x < 200);
  const blue = objects.findIndex((object) => object.type === 'path' && object.bbox.x > 200);
  assert.ok(red >= 0 && blue >= 0, `认不出红块、蓝块：${JSON.stringify(objects)}`);
  await page.locator('.dv-tab', { hasText: '图层' }).click();
  // 图层面板顶层在上：第 i 个对象在倒数第 i + 1 行
  const row = (index) => page.locator('.mg-layers li').nth(objects.length - 1 - index);
  await row(red).locator('.mg-layer-toggle').first().click();
  await waitFor(
    '只有红块隐藏了',
    async () => (await hiddenIds(page)).join() === objects[red].id,
    5_000,
  );
  assert.ok(
    (await row(red).locator('.mg-layer-name').getAttribute('title')).endsWith(
      '（已隐藏：不显示、不打印）',
    ),
  );

  // 2. 打两遍：照常一遍，勾上“作为图像打印”一遍。预览里没有红色，预览下面写着有几个不打印
  for (const asImage of [false, true]) {
    const name = asImage ? '作为图像打印' : '照常打印';
    await page.keyboard.press('Control+p');
    const dialog = page.locator('.mg-print-dialog');
    // 不用 rmSync：Node 24.11 在 Windows 上删中文名的文件不报错，文件却还在
    await waitFor(
      '上一遍的输出能删掉',
      () => {
        try {
          if (existsSync(output)) unlinkSync(output);
          return true;
        } catch {
          return false;
        }
      },
      10_000,
      200,
    );
    const sent = await printFromDialog(page, output, {
      paper: 'A4',
      onPreview: async (colors) => {
        assertRedGone(colors, `${name}的预览`);
        assert.equal(
          await dialog.locator('.mg-print-hidden').textContent(),
          '有 1 个隐藏的对象不会打印',
        );
        if (asImage) {
          await dialog.locator('.mg-print-advanced-toggle').click();
          await dialog.getByRole('checkbox', { name: '作为图像打印' }).check();
          assertRedGone(await previewColors(page, dialog), '勾上“作为图像打印”后的预览');
        }
        await page.screenshot({
          path: join(shots, `hidden-print-${asImage ? 'image' : 'normal'}.png`),
        });
      },
    });
    if (!sent) {
      summary.skipped = '这台机器上没有 Microsoft Print to PDF，打印的两遍没跑';
      break;
    }
    await waitFor(
      '状态栏说发出去了',
      async () => (await saidTimes('已打印到“打印输出.pdf”，共 1 页')) === printed.length + 1,
      30_000,
      100,
    );
    const copy = join(scratch, `${name}.pdf`);
    copyFileSync(output, copy);
    printed.push({ name, path: copy });
  }

  // 3. Ctrl+S 先问，问完之前不存；点“照常保存”
  const saved = '已保存“隐藏对象.pdf”';
  await page.keyboard.press('Control+s');
  const question = page.getByRole('alertdialog');
  await question.waitFor({ timeout: 10_000 });
  assert.ok(
    (await question.textContent()).includes(
      '有 1 个对象处于隐藏状态，保存后在其他阅读器里仍然可见',
    ),
  );
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), '照常保存');
  assert.equal(await saidTimes(saved), 0, '还没答就存了');
  await page.screenshot({ path: join(shots, 'hidden-save.png') });
  await question.getByRole('button', { name: '照常保存' }).click();
  await waitFor('存好了', async () => (await saidTimes(saved)) === 1, 30_000);

  // 4. 再改一处（蓝块往右挪一步），Ctrl+S 直接存
  await row(blue).locator('button.mg-layer').click();
  await waitFor(
    '蓝块选中了',
    async () => (await documentState(page)).selection.join() === objects[blue].id,
    5_000,
  );
  const { version } = await documentState(page);
  await page.keyboard.press('ArrowRight');
  await editSettled(page, version + 1, '挪蓝块');
  await page.keyboard.press('Control+s');
  await waitFor('又存好了', async () => (await saidTimes(saved)) === 2, 30_000);
  assert.equal(await page.getByRole('alertdialog').count(), 0, '没有再多隐藏别的，不再问');
});

// 5. 另开实例：打出来的没有红色，存下来的文件里红块还在
for (const { name, path } of printed) {
  summary[name] = await colorsOf(path);
  assertRedGone(summary[name], `${name}打出来的文件`);
}
summary.saved = await colorsOf(pdf);
assert.ok(
  summary.saved.red > 0.02 && summary.saved.blue > 0.02,
  `存下来的文件里红块应该还在：${JSON.stringify(summary.saved)}`,
);

console.log(JSON.stringify(summary));
for (const dir of [scratch, ...spare]) await cleanUp(dir);
