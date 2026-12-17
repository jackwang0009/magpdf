/**
 * 覆盖双击原位按整行改原有文字（方案 5.1、5.2，《交互设计》3.1、3.2）：编辑框盖住整行、里面是整行的字、光标在点到的字旁边；
 * 提交之后没动的对象不动、后面的对象平移、缺的字只换缺的那几个字的字体；做完选中这一行里的全部对象；
 * 撤销、重做都是一步；存盘重开之后还能整行改。
 *
 * 在 Node 里现拼一份 PDF（Helvetica 24 号三个词、三个文字对象，词和词隔一个字宽、文件里没有空格字符）。走一遍：
 *   双击中间的词 → 编辑框里是整行 `Total paid: 1200`，盖住三个词，光标在中间那个词里
 *   → 改最后一个词，只有它重新生成，前两个对象一个像素都没变，选中三个对象
 *   → 在中间插字，后面的对象右移，前面的不动
 *   → 打中文：状态栏说是哪几个字、换成了什么字体，一行里有了中文（嵌入的子集）和英文两个字体
 *   → 撤销、重做各一步，每一步都和前后的样子对得上
 *   → 改英文那部分，中文那个对象一个像素都没变
 *   → 保存，再起程序打开存出来的文件，整行读出来还是改后的字；双击补一个子集里没有的汉字，同一款字体补上，不提示换字体
 *   → 再起程序打开一页五千个文字对象的文件：读一行（`text.line`）用多久，整行改字从按下 Enter 到收到 doc.changed、
 *     到画面重画完各用多久；同一页上用属性面板只改一个对象（老办法）对照，图层面板开着（五千行）、收起各量一遍。
 *     方案第 7 节的线是修改到重绘 < 150 ms，数字打印在结果里；这里只卡宽松的线（到 doc.changed 的中位数 < 100 ms，
 *     到重画完不比老办法慢 100 ms 以上、不超过 300 ms）。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/line-edit.mjs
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
  documentState,
  editSettled,
  engineDoc,
  engineRequest,
  installEditTimer,
  launchApp,
  parkMouse,
  repo,
  sleep,
  summarize,
  tilesSettled,
  watchStatus,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-line-e2e-'));
const pdf = join(scratch, 'line.pdf');
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

/** 一页 `width`×`height` 的 PDF，内容流是 `stream`，字体表里只有 `F1`（Helvetica，不嵌入）。 */
function buildPdf(width, height, stream) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
      '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.7\n';
  const offsets = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/**
 * 一页 400×200：三个词各一个文字对象，Helvetica 24 号，基线 y=100。词和词之间正好一个空格的宽度（0.278 em = 6.672 pt），
 * 文件里没有空格字符：`Total`(40) `paid:`(100) `1200`(158.7)。
 */
function linePdf() {
  const word = (x, text) => `BT /F1 24 Tf 1 0 0 1 ${x} 100 Tm (${text}) Tj ET`;
  const stream = [word(40, 'Total'), word(100.02, 'paid:'), word(158.7, '1200')].join('\n');
  return buildPdf(400, 200, stream);
}

/** 一页 2000×1500 放五千个文字对象：100 行，每行 50 个词（`w0000`…`w4999`），Helvetica 12 号，词和词隔 4.6 pt。 */
const CROWDED_ROWS = 100;
const CROWDED_WORDS = 50;
function crowdedPdf() {
  const stream = [];
  for (let row = 0; row < CROWDED_ROWS; row++) {
    for (let col = 0; col < CROWDED_WORDS; col++) {
      const x = (20 + col * 39.9).toFixed(2);
      const y = 1470 - row * 14;
      const word = `w${String(row * CROWDED_WORDS + col).padStart(4, '0')}`;
      stream.push(`BT /F1 12 Tf 1 0 0 1 ${x} ${y} Tm (${word}) Tj ET`);
    }
  }
  return buildPdf(2000, 1500, stream.join('\n'));
}
writeFileSync(pdf, linePdf());

/** 第 1 页上的文字对象（从下到上）：编号、包围盒（页面坐标，pt）、屏幕上的包围盒和中心（CSS 像素）。 */
function textObjects(page) {
  return page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    const doc = state.documents[state.activeDocumentId];
    const controller = window.__magpdf.controller();
    const view = controller.view;
    const scale = (view.zoom * 96) / 72;
    const pageRect = controller.pageLayout.pageRect(0);
    const canvas = controller.container.querySelector('.mg-canvas-gl').getBoundingClientRect();
    const toScreen = (x, y) => ({
      x: canvas.left + (pageRect.x + x - view.x) * scale,
      y: canvas.top + (pageRect.y + y - view.y) * scale,
    });
    return doc.snapshot.pages[0].objects
      .filter((object) => object.type === 'text')
      .map(({ id, bbox }) => {
        const corner = toScreen(bbox.x, bbox.y);
        return {
          id,
          bbox,
          screen: {
            x: corner.x,
            y: corner.y,
            width: bbox.width * scale,
            height: bbox.height * scale,
          },
          center: toScreen(bbox.x + bbox.width / 2, bbox.y + bbox.height / 2),
          scale,
        };
      });
  });
}

/** 按页面上从左到右的先后。 */
const leftToRight = (objects) => [...objects].sort((a, b) => a.bbox.x - b.bbox.x);

/** 引擎里这个对象所在的一行（`text.line`，和界面发的是同一条路）。`id` 是界面的对象编号（`p0-3`）。 */
function engineLine(page, doc, id) {
  return engineRequest(page, 'text.line', { docId: doc.docId, id: Number(id.split('-')[1]) });
}

/** 清掉选区：选中框盖在对象上，截图比对之前要拿掉。 */
const deselect = (page) =>
  page.evaluate(() => {
    const state = window.__magpdf.store.getState();
    state.setSelection(state.activeDocumentId, []);
  });

/** 一块屏幕区域的截图（对象换了位置、没动的对象一个像素都不该变，拿它比）。 */
const shot = (page, rect) =>
  page.screenshot({
    clip: {
      x: Math.floor(rect.x) - 2,
      y: Math.floor(rect.y) - 2,
      width: Math.ceil(rect.width) + 4,
      height: Math.ceil(rect.height) + 4,
    },
  });

/** 等编辑框出现；等不到时把状态栏说过的话和文档的状态写进错误里。 */
async function inlineOpened(page, readStatus, what) {
  try {
    await page.locator('input.mg-canvas-text-edit').waitFor({ timeout: 5_000 });
  } catch (error) {
    await page.screenshot({ path: join(shots, 'line-edit-failed.png') }).catch(() => undefined);
    throw new Error(
      `${what}：编辑框没有出现：${JSON.stringify({ said: await readStatus(), ...(await documentState(page)) })}`,
      { cause: error },
    );
  }
}

const { app, port } = await launchApp(appBin, [pdf], { scratch });
let browser;
let second;
let third;
try {
  let page;
  ({ browser, page } = await connect(port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  const readStatus = await watchStatus(page);
  const said = async () => (await readStatus()).map((entry) => entry.text);
  const doc = await engineDoc(page);
  assert.equal((await documentState(page)).version, 0);
  const inline = page.locator('input.mg-canvas-text-edit');

  // 1. 双击中间的词：编辑框里是整行，盖住三个词，光标在中间那个词里，不是全选
  let objects = leftToRight(await textObjects(page));
  assert.equal(objects.length, 3, '三个文字对象');
  const [total, paid, amount] = objects;
  const line = await engineLine(page, doc, paid.id);
  assert.deepEqual(
    line.ids.map((id) => `p0-${id}`),
    objects.map((o) => o.id),
    '三个对象是一行',
  );
  assert.equal(line.text, 'Total paid: 1200');
  const untouchedShot = await shot(page, {
    ...total.screen,
    width: paid.screen.x + paid.screen.width - total.screen.x,
  });
  await page.mouse.dblclick(paid.center.x + 10, paid.center.y);
  await inlineOpened(page, readStatus, '双击中间的词');
  assert.equal(await inline.inputValue(), 'Total paid: 1200');
  const caret = await inline.evaluate((input) => [input.selectionStart, input.selectionEnd]);
  assert.equal(caret[0], caret[1], '光标不是选区');
  assert.ok(caret[0] >= 6 && caret[0] <= 11, `光标在“paid:”里：${caret}`);
  const box = await inline.boundingBox();
  assert.ok(
    box.x <= total.screen.x + 1 && box.x + box.width >= amount.screen.x + amount.screen.width - 1,
    `编辑框盖住整行：${JSON.stringify(box)}`,
  );
  await page.screenshot({ path: join(shots, 'line-edit-inline.png') });

  // 2. 只改最后一个词：1200 → 1300。前两个对象一个像素都没变；三个对象都被选中；原字体写得出，不提示
  await inline.fill('Total paid: 1300');
  await inline.press('Enter');
  await editSettled(page, 1, '改最后一个词');
  assert.equal((await engineLine(page, doc, paid.id)).text, 'Total paid: 1300');
  assert.deepEqual(
    (await documentState(page)).selection,
    objects.map((o) => o.id),
    '选中这一行的全部对象',
  );
  assert.deepEqual(await said(), [], '原字体写得出时不提示');
  await deselect(page);
  await parkMouse(page);
  await tilesSettled(page, 1);
  objects = leftToRight(await textObjects(page));
  assert.deepEqual(
    objects.map((o) => o.id),
    [total.id, paid.id, amount.id],
    '改字不换编号',
  );
  assert.deepEqual(objects[0].bbox, total.bbox, 'Total 没动');
  assert.deepEqual(objects[1].bbox, paid.bbox, 'paid: 没动');
  assert.ok(
    (
      await shot(page, {
        ...total.screen,
        width: paid.screen.x + paid.screen.width - total.screen.x,
      })
    ).equals(untouchedShot),
    '前两个词的画面一个像素都没变',
  );

  // 3. 在中间插字：Total amount paid: 1300，后面的两个对象右移，Total 不动
  await page.mouse.dblclick(objects[0].center.x, objects[0].center.y);
  await inlineOpened(page, readStatus, '双击第一个词');
  assert.equal(await inline.inputValue(), 'Total paid: 1300');
  await inline.fill('Total amount paid: 1300');
  await inline.press('Enter');
  await editSettled(page, 2, '在中间插字');
  assert.equal((await engineLine(page, doc, total.id)).text, 'Total amount paid: 1300');
  const moved = leftToRight(await textObjects(page));
  assert.equal(moved[0].bbox.x, total.bbox.x, 'Total 不动');
  const shift = moved.at(-1).bbox.x - objects.at(-1).bbox.x;
  // “amount ” 在 Helvetica 24 号下 3.613 个字号宽 = 86.7 pt
  assert.ok(Math.abs(shift - 86.71) < 0.5, `后面的对象右移了“amount ”的宽度：${shift}`);
  await page.screenshot({ path: join(shots, 'line-edit-inserted.png') });

  // 4. 打中文：缺的字只换缺的那几个字的字体，状态栏说是哪几个字、换成了什么
  const lastWord = leftToRight(await textObjects(page)).at(-1);
  await page.mouse.dblclick(lastWord.center.x, lastWord.center.y);
  await inlineOpened(page, readStatus, '双击最后一个词');
  await inline.fill('Total amount paid: 1300 元');
  await inline.press('Enter');
  await editSettled(page, 3, '打中文');
  const notice = await waitFor('状态栏说换了字体', async () => (await said()).at(-1), 5_000);
  assert.match(notice, /^字体已替换：原字体缺少“元”字，这个字用了\S+/, notice);
  const mixed = await engineLine(page, doc, total.id);
  assert.equal(mixed.text, 'Total amount paid: 1300 元');
  assert.ok(mixed.ids.length >= 4, `中文是单独的对象：${JSON.stringify(mixed.ids)}`);
  const fonts = mixed.segments.map((segment) => segment.font);
  assert.ok(
    fonts.slice(0, 3).every((font) => font === 'Helvetica'),
    `英文还是 Helvetica：${fonts}`,
  );
  assert.notEqual(fonts.at(-1), 'Helvetica', `汉字换了字体：${fonts}`);
  await parkMouse(page);
  await tilesSettled(page, 1);
  await page.screenshot({ path: join(shots, 'line-edit-chinese.png') });

  // 5. 撤销、重做各一步（点画布左上角让焦点离开输入框）
  const corner = await page.evaluate(() => {
    const rect = window.__magpdf.controller().container.getBoundingClientRect();
    return { x: rect.left + 6, y: rect.top + 6 };
  });
  await page.mouse.click(corner.x, corner.y);
  await page.keyboard.press('Control+z');
  await editSettled(page, 4, '撤销打中文');
  assert.equal((await engineLine(page, doc, total.id)).text, 'Total amount paid: 1300');
  await page.keyboard.press('Control+Shift+z');
  await editSettled(page, 5, '重做打中文');
  assert.equal((await engineLine(page, doc, total.id)).text, 'Total amount paid: 1300 元');
  for (const step of [6, 7]) {
    await page.keyboard.press('Control+z');
    await editSettled(page, step, `撤销第 ${step - 5} 次`);
  }
  assert.equal((await engineLine(page, doc, total.id)).text, 'Total paid: 1300', '撤销到插字之前');
  for (const step of [8, 9]) {
    await page.keyboard.press('Control+Shift+z');
    await editSettled(page, step, `重做第 ${step - 7} 次`);
  }
  assert.equal((await engineLine(page, doc, total.id)).text, 'Total amount paid: 1300 元');

  // 6. 改英文那部分：中文那个对象一个像素都没变
  await deselect(page);
  await parkMouse(page);
  await tilesSettled(page, 1);
  const parts = leftToRight(await textObjects(page));
  const chinese = parts.at(-1);
  const chineseShot = await shot(page, chinese.screen);
  const english = parts.find((o) => o.id !== chinese.id && o.bbox.x > parts[0].bbox.x + 100);
  assert.ok(english, '英文对象');
  const saidBefore = (await said()).length;
  await page.mouse.dblclick(english.center.x, english.center.y);
  await inlineOpened(page, readStatus, '双击英文那部分');
  assert.equal(await inline.inputValue(), 'Total amount paid: 1300 元');
  await inline.fill('Total amount paid: 1400 元');
  await inline.press('Enter');
  await editSettled(page, 10, '改英文那部分');
  assert.equal((await said()).length, saidBefore, '没有字换字体，状态栏没有新消息');
  await deselect(page);
  await parkMouse(page);
  await tilesSettled(page, 1);
  assert.equal((await engineLine(page, doc, total.id)).text, 'Total amount paid: 1400 元');
  const after = leftToRight(await textObjects(page)).at(-1);
  assert.deepEqual(after.bbox, chinese.bbox, '中文对象没动');
  assert.ok(
    (await shot(page, after.screen)).equals(chineseShot),
    '中文那个对象的画面一个像素都没变',
  );

  // 7. 保存，再起程序打开存出来的文件：整行读出来还是改后的字
  await page.mouse.click(corner.x, corner.y);
  await page.keyboard.press('Control+s');
  await waitFor(
    '保存后文档是干净的',
    () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return !state.documents[state.activeDocumentId].snapshot.dirty;
      }),
    5_000,
  );
  await browser.close().catch(() => undefined);
  browser = undefined;
  app.kill();
  await sleep(1_000);

  // 新的数据目录：上一个程序是被杀掉的，同一个数据目录会弹“上次没有正常退出”的恢复对话框
  const relaunched = await launchApp(appBin, [pdf], { scratch: join(scratch, 'again') });
  second = relaunched.app;
  let reopened;
  ({ browser, page: reopened } = await connect(relaunched.port));
  await tilesSettled(reopened, 1);
  await parkMouse(reopened);
  const readSecond = await watchStatus(reopened);
  const reopenedDoc = await engineDoc(reopened);
  const reopenedInline = reopened.locator('input.mg-canvas-text-edit');
  const saved = leftToRight(await textObjects(reopened));
  const savedLine = await engineLine(reopened, reopenedDoc, saved[0].id);
  assert.equal(savedLine.text, 'Total amount paid: 1400 元', '存盘重开之后整行读出来是改后的字');
  assert.equal(savedLine.ids.length, saved.length, '整行都读到');

  // 8. 存出来的文件里汉字的字体是嵌入的子集：补一个子集里没有的汉字，同一款字体补上，不提示换字体
  const tail = saved.at(-1);
  await reopened.mouse.dblclick(tail.center.x, tail.center.y);
  await inlineOpened(reopened, readSecond, '重开之后双击最后一个对象');
  assert.equal(await reopenedInline.inputValue(), 'Total amount paid: 1400 元');
  await reopenedInline.fill('Total amount paid: 1400 元整');
  await reopenedInline.press('Enter');
  await editSettled(reopened, 1, '补汉字');
  assert.equal(
    (await engineLine(reopened, reopenedDoc, saved[0].id)).text,
    'Total amount paid: 1400 元整',
  );
  await sleep(300);
  const sayings = await readSecond();
  assert.ok(
    !sayings.some((entry) => /字体已替换/.test(entry.text)),
    `同一款字体补字不提示换字体：${JSON.stringify(sayings)}`,
  );
  await parkMouse(reopened);
  await tilesSettled(reopened, 1);
  await reopened.screenshot({ path: join(shots, 'line-edit-reopened.png') });

  // 9. 五千个文字对象的一页：读一行、整行改字到画面重画完
  await browser.close().catch(() => undefined);
  browser = undefined;
  second.kill();
  await sleep(1_000);
  const crowded = join(scratch, 'crowded.pdf');
  writeFileSync(crowded, crowdedPdf());
  const heavy = await launchApp(appBin, [crowded], { scratch: join(scratch, 'crowded-data') });
  third = heavy.app;
  let big;
  ({ browser, page: big } = await connect(heavy.port));
  await tilesSettled(big, 1);
  await parkMouse(big);
  const bigDoc = await engineDoc(big);
  const bigInline = big.locator('input.mg-canvas-text-edit');
  const panelInput = big.locator('#mg-text-content');
  const readBig = await watchStatus(big);
  await installEditTimer(big, 'Enter');
  // 第 50 行第 25 个词（内容流里的第 2526 个对象）
  const targetNumber = Math.floor(CROWDED_ROWS / 2) * CROWDED_WORDS + 25 + 1;
  const target = `p0-${targetNumber}`;
  const readMs = [];
  for (let i = 0; i < 5; i++) {
    readMs.push(
      await big.evaluate(
        async ([docId, id]) => {
          const started = performance.now();
          await window.__TAURI_INTERNALS__.invoke('engine_request', {
            method: 'text.line',
            params: { docId, id },
          });
          return performance.now() - started;
        },
        [bigDoc.docId, targetNumber],
      ),
    );
  }
  const bigLine = await engineRequest(big, 'text.line', { docId: bigDoc.docId, id: targetNumber });
  assert.equal(bigLine.ids.length, CROWDED_WORDS, '这一行 50 个词');
  const bigText = bigLine.text;
  assert.ok(bigText.includes('w2525') && bigText.startsWith('w2500 w2501'), bigText.slice(0, 40));

  let word = 'w2525';
  let bigVersion = 0;
  /** 每次整行改字：画面重画完之后又过了多久，选区才换成这一行的全部对象（毫秒） */
  const selectionLateMs = [];
  /** 双击这个词，在编辑框里改整行里的这一个词，回车；返回从回车到画面重画完的记录。 */
  const editLine = async () => {
    const next = word === 'w2525' ? 'w9999' : 'w2525';
    const here = (await textObjects(big)).find((o) => o.id === target);
    assert.ok(here, '五千个对象的页上找得到目标');
    await big.mouse.dblclick(here.center.x, here.center.y);
    await inlineOpened(big, readBig, `五千个对象的页上第 ${bigVersion + 1} 次双击`);
    const value = await bigInline.inputValue();
    assert.equal(value, bigText.replace('w2525', word), '框里是整行');
    const before = await big.evaluate(() => window.__editTimer.samples.length);
    await bigInline.fill(value.replace(word, next));
    await bigInline.press('Enter');
    await editSettled(big, ++bigVersion, `五千个对象的页上第 ${bigVersion} 次整行改字`);
    word = next;
    const sample = await recorded(before);
    // 整行改字之后选中这一行的全部对象。对象多的页上要等对象列表重新取回来才换选区：它可能比画面重画完还晚到
    // （图层面板不再白白重画五千行之后，重画完得早了），不等它的话，后面按“只选这一个对象”的操作会被它盖掉
    const waited = Date.now();
    await waitFor(
      '整行改字之后选中了这一行的全部对象',
      async () => (await documentState(big)).selection.length === CROWDED_WORDS,
      10_000,
      10,
    );
    selectionLateMs.push(Date.now() - waited);
    return sample;
  };
  /** 对照：用属性面板只改这一个对象（`scope: "object"`，改字的老办法）。 */
  const editObject = async () => {
    const next = word === 'w2525' ? 'w9999' : 'w2525';
    await big.evaluate((id) => {
      const state = window.__magpdf.store.getState();
      state.setSelection(state.activeDocumentId, [id]);
    }, target);
    await panelInput.waitFor({ timeout: 5_000 });
    await waitFor('面板读到这个词', async () => (await panelInput.inputValue()) === word, 5_000);
    const before = await big.evaluate(() => window.__editTimer.samples.length);
    await panelInput.fill(next);
    await panelInput.press('Enter');
    await editSettled(big, ++bigVersion, `五千个对象的页上第 ${bigVersion} 次改单个对象`);
    word = next;
    return recorded(before);
  };
  /** 回车之后的那条计时记录（收到 doc.changed、画面重画完各用了多久）。 */
  const recorded = async (before) => {
    await waitFor(
      '重画完的记录',
      () => big.evaluate((count) => window.__editTimer.samples.length > count, before),
      5_000,
    );
    const sample = await big.evaluate(() => window.__editTimer.samples.at(-1));
    await parkMouse(big);
    return sample;
  };
  const repeat = async (times, edit) => {
    const samples = [];
    for (let i = 0; i < times; i++) samples.push(await edit());
    return samples;
  };
  const summary = (samples) => ({
    changedMs: summarize(samples.map((sample) => sample.changed)),
    repaintedMs: summarize(samples.map((sample) => sample.repainted)),
    // 重画期间向引擎取了几块瓦片
    engineTiles: summarize(samples.map((sample) => sample.engineTiles)),
  });

  // 默认的版面：右下的图层面板开着，五千个对象它画五千行
  const [firstEdit, ...lineSteady] = await repeat(6, editLine);
  const objectSteady = await repeat(4, editObject);
  // 图层面板收起来（切到“页面”标签）：量改字本身加画布重画
  await big.locator('.dv-tab', { hasText: '页面' }).click();
  await waitFor(
    '图层面板收起',
    async () => (await big.locator('.mg-layer-row').count()) === 0,
    5_000,
  );
  const lineNoPanel = await repeat(5, editLine);
  const objectNoPanel = await repeat(4, editObject);
  assert.equal(
    (await engineRequest(big, 'text.line', { docId: bigDoc.docId, id: targetNumber })).text,
    bigText.replace('w2525', word),
    '改完整行读出来是改后的字',
  );
  const perf = {
    readLineMs: summarize(readMs),
    // 第一次改这一页（引擎还要把页面的文字页建起来）
    firstEdit: {
      changedMs: Math.round(firstEdit.changed),
      repaintedMs: Math.round(firstEdit.repainted),
    },
    // 默认版面（图层面板开着）：整行改字、改单个对象
    withLayersPanel: { line: summary(lineSteady), object: summary(objectSteady) },
    // 图层面板收起
    withoutLayersPanel: { line: summary(lineNoPanel), object: summary(objectNoPanel) },
    // 画面重画完之后，选区换成这一行的全部对象又等了多久（对象列表重新取回来才换）
    selectionLateMs: summarize(selectionLateMs),
  };
  // 方案第 7 节的线是修改到重绘 < 150 ms：默认版面（图层面板开着）、收起时整行改字的中位数都要在线内。
  // 另外几条宽松的线卡 doc.changed 的到达，和整行改字不比只改一个对象慢多少；真实的数字在上面。
  // 图层面板的每一行单独记忆、屏外的行不排版（LayersPanel.tsx、shell.css）之后，五千行的图层面板每次改动只多花几毫秒；
  // 在这之前它每次改动要多花几十毫秒，开着时中位数 155~162 ms
  for (const [label, { line, object }] of Object.entries({
    图层面板开着: perf.withLayersPanel,
    图层面板收起: perf.withoutLayersPanel,
  })) {
    assert.ok(
      line.repaintedMs.median < 150,
      `${label}：五千个对象的页上整行改字到重画完的中位数要在 150 ms 以内：${JSON.stringify(perf)}`,
    );
    assert.ok(
      line.changedMs.median < 100,
      `${label}：五千个对象的页上整行改字到收到 doc.changed 的中位数要在 100 ms 以内：${JSON.stringify(perf)}`,
    );
    assert.ok(
      line.repaintedMs.median <= object.repaintedMs.median + 100 && line.repaintedMs.median < 300,
      `${label}：整行改字到重画完不比只改一个对象慢多少：${JSON.stringify(perf)}`,
    );
  }

  console.log(
    JSON.stringify({
      line: 'Total paid: 1200',
      caret: caret[0],
      notice,
      mixedFonts: fonts,
      undone: true,
      reopened: savedLine.text,
      crowded: perf,
    }),
  );
} finally {
  await browser?.close().catch(() => undefined);
  app.kill();
  second?.kill();
  third?.kill();
  await sleep(200);
  await cleanUp(scratch);
}
