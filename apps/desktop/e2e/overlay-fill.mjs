/**
 * 端到端：套打的“填写”页（方案 10.6，《交互设计》6.7），用真引擎走一遍：
 *   画着六个格子的 A4 单据 → 新建套打模板 → 用文字工具拖出四个空框（其中一个很窄），放一个日期、一个箱号
 *   → 起名字、排填写顺序（和从上到下的顺序不一样）→ 存储为模板
 *   → 从模板新建：自动切到“填写”，光标在第 1 项 → 只用键盘填完：长文字缩小字号、窄格子放不下标红、校验位错的
 *     箱号标红、中文；画布跟着描蓝框；在画布上点一个字段，光标跟过去
 *   → 键盘打开打印对话框（顶上提醒放不下的那一个），打印到 PDF → 另起一个实例打开打出来的 PDF：字都在框里（放
 *     不下的那一个往下伸出去），没有底图的颜色
 *   → 把填好的存起来、用另一个实例打开：内容还在；在“填写”页改一项按 Ctrl+S，再打开一次还在。
 * 机器上没有 Microsoft Print to PDF 时只跳过打印那一段。
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN   被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *
 * 用法：node e2e/overlay-fill.mjs。结果打印成一行 JSON，截图存到 tests/out/e2e/overlay-fill-*.png。
 */
import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  cleanUp,
  clickMenu,
  colorShares,
  connect,
  darkBounds,
  dragTextBox,
  editSettled,
  engineDoc,
  isRunning,
  launchApp,
  newFromTemplate,
  openOverlayDialog,
  pageColors,
  pageToScreen,
  parkMouse,
  printFromDialog,
  repo,
  saveAsTemplate,
  sleep,
  tilesSettled,
  vectorPdf,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });
const MM = 72 / 25.4;
const A4 = { width: 210, height: 297 };
/** 文字工具拖的格子（mm，左上角为原点）。货物品名的格子很窄，填长了放不下。 */
const CELLS = {
  托运人: { x: 20, y: 30, width: 80, height: 20 },
  目的站: { x: 110, y: 30, width: 80, height: 20 },
  货物品名: { x: 20, y: 60, width: 30, height: 6 },
  唛头: { x: 110, y: 60, width: 60, height: 10 },
};
/** 日期、箱号放下去的位置（组件的左上角，mm）。 */
const PLACED = { 签发日期: { x: 20, y: 90 }, 集装箱号: { x: 110, y: 90 } };
/** 排的填写顺序。和从上到下、从左到右的顺序不一样。 */
const ORDER = ['目的站', '托运人', '货物品名', '唛头', '签发日期', '集装箱号'];
const FILL = {
  目的站: 'LOS ANGELES',
  托运人:
    'SAMPLE TRADING CO., LTD.\nROOM 1208, BUILDING 3, NO. 88 SAMPLE ROAD, BEILUN DISTRICT, NINGBO, CHINA\n' +
    '宁波市北仑区示例路 88 号 3 号楼 1208 室',
  货物品名:
    'LED DESK LAMPS, USB CHARGING CABLES, ADAPTERS AND OTHER ACCESSORIES, 20 CARTONS IN TOTAL',
  唛头: '示例货代 N/M C/NO. 1-20',
  签发日期: '2026-11-06',
  // 校验位错的：应当是 CSQU3054383
  集装箱号: 'CSQU3054384',
};

const formPdf = () =>
  vectorPdf(A4, [
    `1 0 0 RG 1 w ${[
      ...Object.values(CELLS),
      ...Object.values(PLACED).map((at) => ({ x: at.x - 2, y: at.y - 2, width: 70, height: 14 })),
    ]
      .map((cell) =>
        [cell.x, A4.height - cell.y - cell.height, cell.width, cell.height]
          .map((v) => (v * MM).toFixed(3))
          .join(' '),
      )
      .map((numbers) => `${numbers} re S`)
      .join(' ')}`,
  ]);

/**
 * 活动文档：第 1 页上起了名字的字段（按名字）、版本、选区、“填写”正在哪一格。位置换成 mm。还没有打开的文档时是
 * null。
 */
const state = (page) =>
  page.evaluate(() => {
    const store = window.__magpdf.store.getState();
    const doc = store.documents[store.activeDocumentId];
    if (!doc) return null;
    const mm = (v) => (v * 25.4) / 72;
    const components = doc.snapshot.pages[0].objects.filter((o) => o.component);
    const describe = (o) => ({
      id: o.id,
      kind: o.component.kind,
      content: o.component.values.content,
      box: o.component.box ?? null,
      tab: o.component.field?.tab ?? null,
      rect: {
        x: mm(o.bbox.x),
        y: mm(o.bbox.y),
        width: mm(o.bbox.width),
        height: mm(o.bbox.height),
      },
    });
    return {
      name: doc.snapshot.name,
      version: doc.snapshot.version,
      dirty: doc.snapshot.dirty,
      count: store.documentOrder.length,
      focus: doc.fillFocus ?? null,
      selection: [...doc.selection],
      status: store.statusMessage?.text ?? null,
      components: components.map(describe),
      fields: Object.fromEntries(
        components
          .filter((o) => o.component.field?.name)
          .map((o) => [o.component.field.name, describe(o)]),
      ),
    };
  });

/** “填写”页现在的样子；没显示是 null。 */
const panel = (page) =>
  page.evaluate(() => {
    const root = document.querySelector('.mg-fill-panel');
    if (!root) return null;
    const items = [...root.querySelectorAll('.mg-fill-item')];
    const name = (item) => item.querySelector('.mg-fill-name').textContent;
    return {
      names: items.map(name),
      values: Object.fromEntries(
        items.map((item) => [name(item), item.querySelector('[data-fill-key]').value]),
      ),
      bad: items.filter((item) => item.querySelector('[data-fill-key].mg-bad')).map(name),
      messages: Object.fromEntries(
        items.map((item) => [
          name(item),
          [...item.querySelectorAll('.mg-check-line')].map((p) => p.textContent.trim()),
        ]),
      ),
      count: document.querySelector('.mg-status-fill')?.textContent ?? null,
    };
  });

/** 光标在“填写”页的哪一项；在“打印…”上是 '打印…'，不在这一页里是 null。 */
const focused = (page) =>
  page.evaluate(() => {
    const element = document.activeElement;
    if (element?.classList.contains('mg-fill-print')) return '打印…';
    return element?.closest('.mg-fill-item')?.querySelector('.mg-fill-name')?.textContent ?? null;
  });

const waitFocus = (page, name) =>
  waitFor(`光标到“${name}”`, async () => (await focused(page)) === name, 5_000);

/** 画布上一块（mm）周围蓝色像素占多少：“填写”页正在填的那一格描着蓝框。 */
async function blueAround(page, cell) {
  const a = await pageToScreen(page, cell.x * MM, cell.y * MM);
  const b = await pageToScreen(page, (cell.x + cell.width) * MM, (cell.y + cell.height) * MM);
  const png = await page.screenshot({
    scale: 'css',
    clip: { x: a.x - 5, y: a.y - 5, width: b.x - a.x + 10, height: b.y - a.y + 10 },
  });
  return (await colorShares(page, png.toString('base64'))).blue;
}

async function clickCenter(page, rect) {
  const at = await pageToScreen(
    page,
    (rect.x + rect.width / 2) * MM,
    (rect.y + rect.height / 2) * MM,
  );
  await page.mouse.click(at.x, at.y);
}

/** 日期框里年月日的先后（跟界面语言走），按这个先后打数字：年 4 位、月日 2 位，打满自动跳下一段。 */
async function typeDate(page, value) {
  const [year, month, day] = value.split('-');
  const order = await page.evaluate(() =>
    new Intl.DateTimeFormat(navigator.language, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(new Date(2000, 0, 31))
      .map((part) => part.type)
      .filter((type) => ['year', 'month', 'day'].includes(type)),
  );
  const digits = { year, month, day };
  await page.keyboard.type(order.map((part) => digits[part]).join(''));
}

/** 名字叫 `name` 的模板在模板库里的那份 PDF。 */
function templateFile(dataDir, name) {
  const root = join(dataDir, 'roaming', 'templates');
  for (const id of readdirSync(root)) {
    const entry = JSON.parse(readFileSync(join(root, id, 'entry.json'), 'utf8'));
    if (entry.name === name) return join(root, id, 'template.pdf');
  }
  throw new Error(`模板库里没有“${name}”`);
}

const scratch = mkdtempSync(join(tmpdir(), 'magpdf-e2e-'));
const base = join(scratch, '六个格子.pdf');
const printed = join(scratch, '打出来的.pdf');
const filled = join(scratch, '已填.pdf');
writeFileSync(base, formPdf(), 'latin1');
/** 另外几个实例的临时目录，最后一起删。 */
const extra = [];
const summary = {};
/** 填好以后每一格的位置（mm），核对打出来的字用。 */
let boxes = null;
let hasPrinter = true;

/** 起一个实例做一件事，页面里抛了异常算失败；失败时截一张图。做完关掉。 */
async function withApp(files, options, shot, act) {
  const { app, port, scratch: dir } = await launchApp(appBin, files, options);
  if (dir !== scratch) extra.push(dir);
  let browser;
  try {
    let page;
    ({ browser, page } = await connect(port));
    const problems = [];
    page.on('pageerror', (error) => problems.push(`页面里抛了异常：${error.message}`));
    await waitFor('界面起来了', () => page.evaluate(() => Boolean(window.__magpdf?.store)), 30_000);
    await act(page);
    assert.deepEqual(problems, [], '页面里没有抛异常');
  } catch (error) {
    await browser
      ?.contexts()[0]
      ?.pages()[0]
      ?.screenshot({ path: join(shots, `overlay-fill-${shot}-failure.png`) })
      .catch(() => undefined);
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    if (isRunning(app.pid)) app.kill();
    await sleep(500);
  }
}

/** 第一个实例：做模板、从模板新建、填、打印、把填好的存起来。 */
async function fillForm(page) {
  // 1. 新建套打模板（不裁、不校正）。正在做模板，不自动切到“填写”
  const dialog = await openOverlayDialog(page);
  await dialog.getByRole('button', { name: '新建', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 30_000 });
  await waitFor(
    '底图的对象列表回来',
    () =>
      page.evaluate(() => {
        const store = window.__magpdf.store.getState();
        const doc = store.documents[store.activeDocumentId];
        return doc?.snapshot.pages[0].objects.some((o) => o.backdrop) ?? false;
      }),
    20_000,
  );
  await parkMouse(page);
  await tilesSettled(page, 1);
  assert.equal(await panel(page), null, '做模板的时候不切到“填写”');
  let version = (await state(page)).version;

  // 2. 文字工具拖四个空框，放一个日期、一个箱号
  await page.keyboard.press('t');
  for (const [name, cell] of Object.entries(CELLS)) {
    const editor = await dragTextBox(page, cell);
    await editor.press('Control+Enter');
    await editSettled(page, (version += 1), `拖出${name}`);
  }
  for (const [name, label] of [
    ['签发日期', '日期'],
    ['集装箱号', '箱号'],
  ]) {
    await page.locator('.mg-comp-item:not([disabled])', { hasText: label }).first().click();
    const at = await pageToScreen(page, PLACED[name].x * MM, PLACED[name].y * MM);
    await page.mouse.click(at.x, at.y);
    await editSettled(page, (version += 1), `放${label}`);
  }
  const made = (await state(page)).components;
  assert.deepEqual(
    made.map((c) => c.kind),
    ['text', 'text', 'text', 'text', 'date', 'container'],
  );
  const byName = Object.fromEntries(
    [...Object.keys(CELLS), ...Object.keys(PLACED)].map((name, i) => [name, made[i]]),
  );

  // 3. 起名字
  await page.keyboard.press('v');
  await page.locator('.dv-tab', { hasText: '属性' }).click();
  for (const [name, component] of Object.entries(byName)) {
    await clickCenter(page, component.rect);
    await waitFor(
      `选中${name}`,
      async () => (await state(page)).selection.join() === component.id,
      5_000,
    );
    const field = page.locator('#mg-field-name');
    await field.fill(name);
    await field.press('Enter');
    await editSettled(page, (version += 1), `起名字“${name}”`);
    await field.blur();
  }

  // 4. 排填写顺序：按 ORDER 依次点
  await clickMenu(page, '视图', '显示填写顺序');
  for (const [index, name] of ORDER.entries()) {
    await clickCenter(page, byName[name].rect);
    const next =
      index + 1 < ORDER.length
        ? `点第 ${index + 2} 个要填的格子……`
        : `这一页的 ${ORDER.length} 个格子都编好了，按 Esc 结束`;
    await waitFor(`点了${name}`, async () => (await state(page)).status === next, 5_000);
  }
  await waitFor(
    '顺序写进了文档',
    async () => {
      const { fields } = await state(page);
      return ORDER.every((name, i) => fields[name]?.tab === i + 1);
    },
    10_000,
  );
  await page.keyboard.press('Escape');
  await page.screenshot({ path: join(shots, 'overlay-fill-template.png') });

  // 5. 存储为模板，从它新建：自动切到“填写”，光标在第 1 项
  await saveAsTemplate(page, '套打填写');
  await newFromTemplate(page, '套打填写');
  await waitFor('从模板新建的文档打开', async () => (await state(page)).count === 2, 20_000);
  await waitFocus(page, ORDER[0]);
  let shown = await panel(page);
  assert.deepEqual(shown.names, ORDER, '按排好的顺序列出来');
  assert.equal(shown.count, '已填 2 项，共 6 项', '空框不算填了，日期、箱号有默认内容');
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, 'overlay-fill-start.png') });

  // 6. 只用键盘填
  await page.keyboard.type(FILL.目的站);
  await page.keyboard.press('Tab');
  await waitFocus(page, '托运人');
  await page.keyboard.type(FILL.托运人);
  await page.keyboard.press('Tab');
  await waitFocus(page, '货物品名');
  await page.keyboard.type(FILL.货物品名);
  await page.keyboard.press('Tab');
  await waitFocus(page, '唛头');
  await page.keyboard.type(FILL.唛头);
  await page.keyboard.press('Tab');
  await waitFocus(page, '签发日期');
  await typeDate(page, FILL.签发日期);
  assert.equal((await panel(page)).values.签发日期, FILL.签发日期);
  await page.keyboard.press('Tab');
  await waitFocus(page, '集装箱号');
  await page.keyboard.type(FILL.集装箱号);
  await page.keyboard.press('Tab');
  await waitFocus(page, '打印…');
  await waitFor(
    '六项都写进了文档',
    async () => {
      const { fields } = await state(page);
      return ORDER.every((name) => fields[name].content === FILL[name]);
    },
    20_000,
  );
  let now = await state(page);
  assert.ok(
    now.fields.托运人.box.size < 12 && !now.fields.托运人.box.overflow,
    `长地址缩小字号放下了：${JSON.stringify(now.fields.托运人.box)}`,
  );
  assert.deepEqual(
    { size: now.fields.货物品名.box.size, overflow: now.fields.货物品名.box.overflow },
    { size: 6, overflow: true },
    '窄格子缩到最小字号还放不下',
  );
  assert.equal(now.fields.目的站.box.overflow, false);
  assert.equal(now.fields.唛头.box.overflow, false);
  await waitFor(
    '放不下、校验位不对的都标红',
    async () => (await panel(page)).bad.join() === '货物品名,集装箱号',
    5_000,
  );
  shown = await panel(page);
  assert.deepEqual(shown.messages.货物品名, ['已缩到最小字号 6 pt，仍超出格子']);
  assert.deepEqual(shown.messages.集装箱号, ['校验位应为 3，正确的箱号是 CSQU3054383']);
  assert.equal(shown.count, '已填 6 项，共 6 项，1 项超出格子');
  summary.boxes = Object.fromEntries(ORDER.slice(0, 4).map((name) => [name, now.fields[name].box]));
  boxes = Object.fromEntries(ORDER.map((name) => [name, CELLS[name] ?? now.fields[name].rect]));
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, 'overlay-fill-filled.png') });

  // 7. Shift+Tab 回到货物品名：画布上那一格描蓝框，别的格子没有
  for (const name of ['集装箱号', '签发日期', '唛头', '货物品名']) {
    await page.keyboard.press('Shift+Tab');
    await waitFocus(page, name);
  }
  assert.equal((await state(page)).focus, now.fields.货物品名.id);
  await waitFor(
    '货物品名描着蓝框',
    async () => (await blueAround(page, CELLS.货物品名)) > 0.05,
    5_000,
  );
  assert.ok((await blueAround(page, CELLS.托运人)) < 0.01, '别的格子没有蓝框');
  await page.screenshot({ path: join(shots, 'overlay-fill-current.png') });

  // 8. 在画布上点唛头：照样选中，光标跟过去
  await clickCenter(page, CELLS.唛头);
  await waitFocus(page, '唛头');
  now = await state(page);
  assert.deepEqual(now.selection, [now.fields.唛头.id]);
  assert.equal(now.focus, now.fields.唛头.id);

  // 9. 键盘打开打印对话框：顶上提醒放不下的那一个，照样能打
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await waitFocus(page, '打印…');
  await page.keyboard.press('Enter');
  hasPrinter = await printFromDialog(page, printed, {
    paper: 'A4',
    onPreview: async (colors) => {
      assert.equal(colors.red, 0, '打印预览里没有底图');
      assert.equal(
        await page.locator('.mg-print-overflow').textContent(),
        '有 1 个格子的内容放不下：货物品名。',
      );
      await page.screenshot({ path: join(shots, 'overlay-fill-print.png') });
    },
  });
  if (!hasPrinter) console.log('跳过打印：这台机器上没有 Microsoft Print to PDF');

  // 10. 把填好的存起来（存储为模板，模板库里的那份就是存下来的 PDF）
  await saveAsTemplate(page, '套打填写-已填');
  copyFileSync(templateFile(join(scratch, 'data'), '套打填写-已填'), filled);
}

/** 打出来的 PDF：格子里的字都在框里（放不下的那一个从框里往下伸出去），没有底图。 */
async function checkPrinted(page) {
  await tilesSettled(page, 1);
  const colors = await pageColors(page);
  assert.ok(colors.dark > 0, '打出来有字');
  assert.equal(colors.red, 0, '打出来没有底图');
  const around = (rect, margin) => ({
    x: rect.x - margin,
    y: rect.y - margin,
    width: rect.width + 2 * margin,
    height: rect.height + 2 * margin,
  });
  const inks = {};
  for (const [name, rect] of Object.entries(boxes)) {
    const ink = await darkBounds(page, around(rect, 6), A4.height);
    assert.ok(ink, `${name}里有字`);
    inks[name] = ink;
    const slack = 0.8;
    assert.ok(
      ink.left >= rect.x - slack &&
        ink.top >= rect.y - slack &&
        ink.right <= rect.x + rect.width + slack,
      `${name}的字从框里开始、不出左右：${JSON.stringify(ink)}，框 ${JSON.stringify(rect)}`,
    );
    const bottom = rect.y + rect.height + slack;
    if (name === '货物品名') assert.ok(ink.bottom > bottom, '放不下的字往下伸出框');
    else assert.ok(ink.bottom <= bottom, `${name}的字在框里：${JSON.stringify(ink)}`);
  }
  summary.printed = inks;
  await page.screenshot({ path: join(shots, 'overlay-fill-printed.png') });
}

/** 打开存下来的那份：内容还在；返回打开的文档。 */
async function reopened(page, expected) {
  return waitFor(
    '存下来的文档打开，内容还在',
    async () => {
      const doc = await state(page);
      return doc && ORDER.every((name) => doc.fields[name]?.content === expected[name])
        ? doc
        : null;
    },
    20_000,
  );
}

try {
  await withApp(
    [],
    { scratch, env: { MAGPDF_OVERLAY_BASE: base, MAGPDF_PRINT_OUTPUT: printed } },
    'form',
    fillForm,
  );
  if (hasPrinter) await withApp([printed], {}, 'printed', checkPrinted);

  // 11. 重开：内容、放不下的标记都在。打开已有的套打文档不自动切；从“窗口”菜单打开“填写”，改一项按 Ctrl+S
  const edited = { ...FILL, 目的站: 'SAN FRANCISCO' };
  await withApp([filled], {}, 'reopen', async (page) => {
    const doc = await reopened(page, FILL);
    assert.equal(doc.fields.货物品名.box.overflow, true);
    assert.equal(await panel(page), null, '打开已有的文档不自动切到“填写”');
    await clickMenu(page, '窗口', '填写');
    await waitFor('“填写”页打开', async () => (await panel(page))?.names.length === 6, 10_000);
    const shown = await panel(page);
    assert.deepEqual(shown.names, ORDER);
    assert.deepEqual(shown.values, FILL);
    assert.deepEqual(shown.bad, ['货物品名', '集装箱号']);
    await page
      .locator('.mg-fill-item', { hasText: '目的站' })
      .locator('[data-fill-key]')
      .fill(edited.目的站);
    await page.keyboard.press('Control+s');
    await waitFor(
      '状态栏写“已保存”',
      async () => (await state(page)).status === '已保存“已填.pdf”',
      15_000,
    );
    assert.equal((await state(page)).dirty, false);
    assert.equal(await focused(page), '目的站', '保存之后光标还在框里');
    await page.screenshot({ path: join(shots, 'overlay-fill-reopened.png') });
  });
  await withApp([filled], {}, 'saved', async (page) => {
    await reopened(page, edited);
    assert.equal((await engineDoc(page)).title, '已填.pdf');
  });

  console.log(JSON.stringify(summary));
  console.log('套打填写：通过');
} finally {
  await cleanUp(scratch);
  for (const dir of extra) await cleanUp(dir);
}
