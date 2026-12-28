/**
 * 组件原型（方案第 11 节；P0 只有“文本”和“Code 128”两种）：在组件面板里点一下再点页面，或者直接拖到页面上，
 * 组件就放在那里并被选中；属性面板显示内容和尺寸，改了之后引擎按新参数重新生成。
 *
 * 用提单样本：原版 PDFium 下它的第 1 页只能叠加内容，新放的组件照样能放、能改、能移动（修过生成器的构建下
 * 这一页可以修改，流程一样）。走一遍：
 *   点 Code 128 → 点页面：条码出现在点的位置、被选中，画面上那一块变黑
 *   → 属性面板改内容：引擎重新生成，左上角不动；写中文：提示原因，不发命令
 *   → 方向键微移条码 → 把“文本”拖到页面上，内容改成中文（嵌系统字体的子集）→ 点了组件又按 Esc：不放了
 *   → 放一个箱号，改成校验位不对的：照样生成，输入框标红、给出正确的箱号
 *   → 放一个大写数量与金额：引擎写出 SAY TOTAL TWENTY (20) CARTONS ONLY.
 *   → 放一个 EAN-13（Zint 生成）：模块宽度按 203 dpi 取整，校验位写错了提示正确的编号，不发命令
 *   → 撤销九步，对象回到原样。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/components.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_E2E_PDF       打开的 PDF，默认 tests/corpus/synthetic/freight-bl-composite.pdf
 *
 * 结果打印成一行 JSON，截图存到 tests/out/e2e/。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  documentState,
  editSettled,
  launchApp,
  parkMouse,
  repo,
  sleep,
  snapOff,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const pdf = resolve(
  process.env.MAGPDF_E2E_PDF ?? join(repo, 'tests/corpus/synthetic/freight-bl-composite.pdf'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 第 1 页上一点（页面坐标，pt）在窗口里的位置，和每 pt 多少 CSS 像素。 */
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
        scale,
      };
    },
    [x, y],
  );
}

/** 选中的那一个对象，是置入的组件时返回它（编号、包围盒、参数、是否新加的）。 */
function selectedComponent(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    if (doc.selection.length !== 1) return null;
    const object = doc.snapshot.pages[0].objects.find((o) => o.id === doc.selection[0]);
    return object?.component
      ? { id: object.id, bbox: object.bbox, component: object.component, added: object.added }
      : null;
  });
}

const placing = (page) => page.evaluate(() => window.__magpdf.store.getState().placing);

/** 截图里这一块（窗口坐标）有多少比例的像素是深色的。PNG 交给页面自己解码，不另装依赖。 */
async function darkShare(page, clip) {
  const png = await page.screenshot({ clip });
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] + data[i + 1] + data[i + 2] < 3 * 80) dark++;
    }
    return dark / (data.length / 4);
  }, png.toString('base64'));
}

const { app, port, scratch } = await launchApp(appBin, [pdf]);
let browser;
try {
  let page;
  ({ browser, page } = await connect(port));
  await snapOff(page);
  await tilesSettled(page, 1);
  await parkMouse(page);
  const before = await documentState(page);
  assert.equal(before.version, 0);
  const pageFidelity = await page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    return state.documents[state.activeDocumentId].snapshot.pages[0].overlayOnly
      ? 'overlayOnly'
      : 'ok';
  });

  // 1. 点 Code 128，再点页面：放在点的位置，选中，画面上那一块变黑
  const at = await onPage(page, 60, 80);
  // 条码默认 36 pt 高，SAMPLE-0001 连静区一共 167 个模块（1 pt 一个）
  const area = { x: at.x, y: at.y, width: 150 * at.scale, height: 36 * at.scale };
  const darkBefore = await darkShare(page, area);
  await page.locator('.mg-comp-item:not([disabled])', { hasText: 'Code 128' }).first().click();
  assert.equal(await placing(page), 'code128');
  await page.mouse.click(at.x, at.y);
  await editSettled(page, 1, '置入条码');
  const barcode = await waitFor('新放的条码被选中', () => selectedComponent(page), 5_000);
  assert.deepEqual(barcode.component, {
    kind: 'code128',
    values: { content: 'SAMPLE-0001', size: 36, extra: { showText: false } },
  });
  assert.equal(barcode.added, true);
  assert.ok(
    Math.abs(barcode.bbox.x - 60) < 0.5 && Math.abs(barcode.bbox.y - 80) < 0.5,
    `条码的左上角应当在点下的位置：${JSON.stringify(barcode.bbox)}`,
  );
  assert.equal(await placing(page), null);
  await parkMouse(page);
  await tilesSettled(page, 1);
  const darkAfter = await darkShare(page, area);
  assert.ok(darkAfter - darkBefore > 0.2, `条码画出来了：深色像素 ${darkBefore} → ${darkAfter}`);
  await page.screenshot({ path: join(shots, 'components-placed.png') });

  // 2. 属性面板改内容：重新生成，左上角不动，变窄
  const content = page.locator('#mg-comp-content');
  assert.equal(await content.inputValue(), 'SAMPLE-0001');
  await content.fill('BL-0042');
  await content.press('Enter');
  await editSettled(page, 2, '改条码内容');
  const updated = await waitFor(
    '属性面板改过的内容到了对象上',
    async () => {
      const found = await selectedComponent(page);
      return found?.component.values.content === 'BL-0042' ? found : null;
    },
    5_000,
  );
  assert.equal(updated.id, barcode.id, '改参数不换编号');
  assert.ok(Math.abs(updated.bbox.x - barcode.bbox.x) < 0.01);
  assert.ok(Math.abs(updated.bbox.y - barcode.bbox.y) < 0.01);
  assert.ok(updated.bbox.width < barcode.bbox.width);

  // 写中文：提示原因，不发命令
  await content.fill('提单号');
  await content.press('Enter');
  const alert = page.locator('.mg-panel [role="alert"]');
  await alert.waitFor({ timeout: 2_000 });
  assert.match(await alert.textContent(), /ASCII 32–126/);
  await sleep(300);
  assert.equal((await documentState(page)).version, 2, '不合法的参数不发给引擎');
  await content.press('Escape');

  // 3. 方向键微移：只能叠加内容的页上，新放的组件也能动
  const center = await onPage(
    page,
    updated.bbox.x + updated.bbox.width / 2,
    updated.bbox.y + updated.bbox.height / 2,
  );
  await page.mouse.click(center.x, center.y);
  await page.keyboard.press('ArrowRight');
  await editSettled(page, 3, '微移条码');
  const nudged = await selectedComponent(page);
  assert.ok(nudged.bbox.x > updated.bbox.x, '条码往右挪了');

  // 4. 把“文本”拖到页面上：拿着时中心在指针上，放在松手的地方
  const dropAt = await onPage(page, 60, 200);
  const overlay = page.locator('.mg-canvas-overlay');
  const box = await overlay.boundingBox();
  await page
    .locator('.mg-comp-item:not([disabled])', { hasText: '文本' })
    .first()
    .dragTo(overlay, { targetPosition: { x: dropAt.x - box.x, y: dropAt.y - box.y } });
  await editSettled(page, 4, '拖进文本');
  const text = await waitFor(
    '拖进来的文本被选中',
    async () => {
      const found = await selectedComponent(page);
      return found?.component.kind === 'text' ? found : null;
    },
    5_000,
  );
  // 文本组件多了字体、粗体、斜体、颜色（组件参数定义 4.1 的出入：默认自动字体、非粗非斜、黑）、框、字距和首行缩进（默认都没有）
  assert.deepEqual(text.component.values, {
    color: '#000000',
    content: 'Text',
    size: 12,
    extra: {
      align: 'left',
      bold: false,
      boxHeight: 0,
      boxWidth: 0,
      font: '',
      indent: 0,
      italic: false,
      lineHeight: 1.2,
      minSize: 6,
      overflow: 'none',
      tracking: 0,
    },
  });
  assert.ok(
    Math.abs(text.bbox.x + text.bbox.width / 2 - 60) < 1 &&
      Math.abs(text.bbox.y + text.bbox.height / 2 - 200) < 1,
    `文本的中心在松手的地方：${JSON.stringify(text.bbox)}`,
  );

  // 文本写两行中文：Enter 换行，Ctrl+Enter 生效；引擎嵌一份系统字体的子集，两行共用
  const twoLines = '收货人：上海\nSHANGHAI, CHINA';
  await page.locator('#mg-comp-content').fill(twoLines);
  await page.locator('#mg-comp-content').press('Control+Enter');
  await editSettled(page, 5, '文本改成两行中文');
  const chinese = await waitFor(
    '文本组件换成了两行中文',
    async () => {
      const found = await selectedComponent(page);
      return found?.component.values.content === twoLines ? found : null;
    },
    5_000,
  );
  assert.ok(chinese.bbox.width > 50, `中文画出来了：${JSON.stringify(chinese.bbox)}`);
  // 两行：一个行距（1.2 × 12 pt）加第一行在基线以上、第二行在基线以下的字高
  assert.ok(
    chinese.bbox.height > 14.4 + 6 && chinese.bbox.height < 14.4 + 24,
    `排成了两行：${JSON.stringify(chinese.bbox)}`,
  );
  assert.ok(Math.abs(chinese.bbox.x - text.bbox.x) < 2, '左边不动');
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'components-chinese.png') });

  // 5. 点了组件又按 Esc：不放了
  await page.locator('.mg-comp-item:not([disabled])', { hasText: '文本' }).first().click();
  assert.equal(await placing(page), 'text');
  await page.keyboard.press('Escape');
  assert.equal(await placing(page), null);

  // 6. 箱号：点一下再点页面放下；改成校验位不对的照样生成，输入框标红，下面给出正确的箱号
  const containerAt = await onPage(page, 60, 300);
  await page.locator('.mg-comp-item:not([disabled])', { hasText: '箱号' }).first().click();
  assert.equal(await placing(page), 'container');
  await page.mouse.click(containerAt.x, containerAt.y);
  await editSettled(page, 6, '置入箱号');
  const container = await waitFor(
    '新放的箱号被选中',
    async () => {
      const found = await selectedComponent(page);
      return found?.component.kind === 'container' ? found : null;
    },
    5_000,
  );
  assert.equal(container.component.values.content, 'CSQU3054383');
  assert.equal(container.component.values.extra.sizeType, '40HQ');
  assert.ok(
    Math.abs(container.bbox.x - 60) < 0.5 && Math.abs(container.bbox.y - 300) < 0.5,
    `箱号的左上角应当在点下的位置：${JSON.stringify(container.bbox)}`,
  );
  await page.locator('#mg-comp-content').fill('CSQU3054384');
  await page.locator('#mg-comp-content').press('Enter');
  await editSettled(page, 7, '箱号改成校验位不对的');
  await page
    .locator('.mg-check-line.mg-bad', { hasText: '校验位应为 3，正确的箱号是 CSQU3054383' })
    .waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('#mg-comp-content.mg-bad').count(), 1, '箱号输入框标红');
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'components-container.png') });

  // 7. 大写数量与金额：默认写英文数量
  const wordsAt = await onPage(page, 60, 360);
  await page
    .locator('.mg-comp-item:not([disabled])', { hasText: '大写数量与金额' })
    .first()
    .click();
  assert.equal(await placing(page), 'amountwords');
  await page.mouse.click(wordsAt.x, wordsAt.y);
  await editSettled(page, 8, '置入大写数量与金额');
  const words = await waitFor(
    '新放的大写数量与金额被选中',
    async () => {
      const found = await selectedComponent(page);
      return found?.component.kind === 'amountwords' ? found : null;
    },
    5_000,
  );
  assert.equal(words.component.values.content, '20');
  assert.equal(words.component.values.extra.mode, 'qtyEn');
  // “SAY TOTAL TWENTY (20) CARTONS ONLY.” 用 10 pt 的 Helvetica 约 190 pt 宽
  assert.ok(
    words.bbox.width > 150 && words.bbox.width < 230,
    `大写数量写出来了：${JSON.stringify(words.bbox)}`,
  );
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'components-amount-words.png') });

  // 8. EAN-13：Zint 生成，0.33 mm 的模块按 203 dpi 取整成 3 个点，连静区 113 个模块；
  // 校验位写错了提示正确的编号，不发命令
  // 页面是 106×155 mm 的标签，条码约 42×26 mm，放在右上的收发货人一栏里
  const eanAt = await onPage(page, 175, 150);
  const eanArea = { x: eanAt.x, y: eanAt.y, width: 110 * eanAt.scale, height: 60 * eanAt.scale };
  const eanDarkBefore = await darkShare(page, eanArea);
  await page.locator('.mg-comp-item:not([disabled])', { hasText: 'EAN-13' }).first().click();
  assert.equal(await placing(page), 'ean13');
  await page.mouse.click(eanAt.x, eanAt.y);
  await editSettled(page, 9, '置入 EAN-13');
  const ean = await waitFor(
    '新放的 EAN-13 被选中',
    async () => {
      const found = await selectedComponent(page);
      return found?.component.kind === 'ean13' ? found : null;
    },
    5_000,
  );
  assert.equal(ean.component.values.content, '6901234567892');
  assert.ok(
    Math.abs(ean.bbox.width - (113 * 3 * 72) / 203) < 1,
    `EAN-13 连静区 113 个模块，每个 3 个点：${JSON.stringify(ean.bbox)}`,
  );
  await page
    .locator('.mg-props-hint', {
      hasText: '按 203 dpi 的打印机取整，模块宽度实际是 0.3754 mm（3 个点）',
    })
    .waitFor({ timeout: 5_000 });
  await parkMouse(page);
  await tilesSettled(page, 1);
  const eanDarkAfter = await darkShare(page, eanArea);
  assert.ok(
    eanDarkAfter - eanDarkBefore > 0.15,
    `EAN-13 画出来了：深色像素 ${eanDarkBefore} → ${eanDarkAfter}`,
  );
  await page.screenshot({ path: join(shots, 'components-ean13.png') });
  const eanContent = page.locator('#mg-comp-content');
  await eanContent.fill('6901234567890');
  await eanContent.press('Enter');
  const eanAlert = page.locator('.mg-panel [role="alert"]');
  await eanAlert.waitFor({ timeout: 2_000 });
  assert.match(await eanAlert.textContent(), /校验位应为 2，正确的内容是 6901234567892/);
  await sleep(300);
  assert.equal((await documentState(page)).version, 9, '校验位不对的 EAN-13 不发给引擎');
  await eanContent.press('Escape');

  // 9. 撤销九步：置入 EAN-13、置入大写数量与金额、改箱号、置入箱号、文本改成两行中文、拖进文本、微移、改内容、
  // 置入条码（点画布让输入框交出焦点再按 Ctrl+Z）
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  for (let version = 10; version <= 18; version++) {
    await page.keyboard.press('Control+z');
    await editSettled(page, version, `第 ${version - 9} 次撤销`);
  }
  const after = await documentState(page);
  assert.equal(after.objects, before.objects, '撤销之后对象数回到原样');
  await parkMouse(page);
  await page.screenshot({ path: join(shots, 'components-undone.png') });

  console.log(
    JSON.stringify({
      page: pageFidelity,
      objects: before.objects,
      darkShare: { before: +darkBefore.toFixed(3), after: +darkAfter.toFixed(3) },
      barcodeWidthPt: {
        placed: +barcode.bbox.width.toFixed(1),
        updated: +updated.bbox.width.toFixed(1),
      },
      dropped: text.component.kind,
      containerPt: {
        width: +container.bbox.width.toFixed(1),
        height: +container.bbox.height.toFixed(1),
      },
      amountWordsPt: +words.bbox.width.toFixed(1),
      undone: true,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  await sleep(200);
  await cleanUp(scratch);
}
