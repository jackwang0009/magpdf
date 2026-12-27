/**
 * 图层面板在对象很多的页上有多慢（方案第 7 节的线：修改到重绘 < 150 ms）：一页五千个文字对象，图层面板开着（默认的版面，
 * 它列五千行）。量两件事，每件都对照“图层面板收起”的同一个操作，差就是图层面板占的：
 *   选区变化   用 `setSelection` 换选中的对象，浏览器主线程上各花了多少：脚本（React 渲染）、样式重算、布局，
 *              加上到下一帧画完的墙钟时间。每次换的对象不同，选中的一行和上一次选中的一行都要变。
 *   改动       选中一个对象按方向键微移（一次改动），按下到收到 doc.changed、到画面重画完，和 `perf.mjs` 的 edit 一样。
 *
 * 浏览器的数字来自 CDP 的 `Performance.getMetrics`（累计值，取前后的差）。收起图层面板是切到“页面”标签：dockview 把不显示的
 * 标签页留在 React 树里（只摘掉它的 DOM），所以收起的图层面板每次也照样重画，只是不排版、不绘制。开着减收起量到的是排版、绘制那一份；
 * 重画（脚本）那一份两种状态里都有，要看总数就看“开着”那一栏。
 *
 * 行上写的是文字内容（`text.names`），顺带量一次读五千个名字要多久（从界面发出到收到，含传过来），和列表从头滚到底
 * 每一步花多久。改之前的程序没有这个方法，行上写“文字 N”，脚本照样能跑（前后对比用）。
 *
 * 另外守一件事：屏外的行不排版（样式表里 `content-visibility: auto`），键盘照常能用。五千行的列表里把焦点放到屏外的最后一行，
 * 按 Shift+Tab 往回走到倒数第 41 行，那一行要被排版出来、滚进视野，按回车选中它。焦点环的截图存到 tests/out/e2e/layers-focus-ring.png，
 * 焦点环要完整（不被行的绘制范围裁掉），这一条要看图。
 *
 * 先构建发布版（步骤见 smoke.mjs 开头），再运行：
 *   node apps/desktop/e2e/layers-perf.mjs
 *
 * 环境变量：
 *   MAGPDF_DESKTOP_BIN    被测的可执行文件，默认 target/release/magpdf-desktop.exe；引擎要在同一个目录
 *   MAGPDF_LAYERS_ROUNDS  每一项量几次，默认 20
 *   MAGPDF_LAYERS_NO_CV   设成 1 时把图层行的 content-visibility 关掉（只为对照：量它省了多少），这时不卡线
 *   MAGPDF_LAYERS_DIAG    设成 1 时只做诊断，不卡线：图层面板开着、收起各做 5 次选区变化和 5 次微移，
 *                         抓浏览器的跟踪（脚本、样式、布局、绘制各多久，布局碰了多少对象）、CPU 采样里自己用时最多的函数、
 *                         页面里 DOM 改了多少处。发布版的函数名是压缩过的，要看名字就先 `vite build --minify false`
 *                         再重新编桌面程序
 *
 * 结果打印成一行 JSON（只有分位数）。卡的线按方案的目标：图层面板开着时，选区变化让图层面板多花的主线程时间（开着减收起）
 * 的中位数 < 30 ms；改动到重画完的中位数 < 150 ms。测试窗口不抢焦点，不动真实的鼠标键盘。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  cleanUp,
  connect,
  editSettled,
  engineDoc,
  engineTry,
  installEditTimer,
  launchApp,
  parkMouse,
  repo,
  sleep,
  summarize,
  tilesSettled,
  waitFor,
} from './harness.mjs';

const appBin = resolve(
  process.env.MAGPDF_DESKTOP_BIN ?? join(repo, 'target/release/magpdf-desktop.exe'),
);
const rounds = Number(process.env.MAGPDF_LAYERS_ROUNDS ?? 20);
const diagnose = process.env.MAGPDF_LAYERS_DIAG === '1';
const withoutContentVisibility = process.env.MAGPDF_LAYERS_NO_CV === '1';
const scratch = mkdtempSync(join(tmpdir(), 'magpdf-layers-e2e-'));
const shots = join(repo, 'tests/out/e2e');
mkdirSync(shots, { recursive: true });

const ROWS = 100;
const WORDS = 50;

/** 一页 2000×1500 放五千个文字对象：100 行，每行 50 个词，Helvetica 12 号（和 line-edit.mjs 里那页一样）。 */
function crowdedPdf() {
  const stream = [];
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < WORDS; col++) {
      const x = (20 + col * 39.9).toFixed(2);
      const y = 1470 - row * 14;
      const word = `w${String(row * WORDS + col).padStart(4, '0')}`;
      stream.push(`BT /F1 12 Tf 1 0 0 1 ${x} ${y} Tm (${word}) Tj ET`);
    }
  }
  const content = stream.join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 2000 1500] ' +
      '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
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

const crowded = join(scratch, 'crowded.pdf');
writeFileSync(crowded, crowdedPdf());

const round1 = (value) => Math.round(value * 10) / 10;

let browser;
let app;
try {
  const launched = await launchApp(appBin, [crowded], { scratch: join(scratch, 'data') });
  app = launched.app;
  let page;
  ({ browser, page } = await connect(launched.port));
  await tilesSettled(page, 1);
  await parkMouse(page);
  if (withoutContentVisibility) {
    await page.addStyleTag({
      content: '.mg-layers > li { content-visibility: visible !important; }',
    });
  }

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  /** 浏览器主线程到现在累计花的秒数。 */
  const metrics = async () => {
    const { metrics: list } = await cdp.send('Performance.getMetrics');
    const get = (name) => list.find((entry) => entry.name === name)?.value ?? 0;
    return {
      script: get('ScriptDuration'),
      style: get('RecalcStyleDuration'),
      layout: get('LayoutDuration'),
      task: get('TaskDuration'),
    };
  };

  /** 图层面板现在画了多少行。 */
  const rows = () => page.locator('.mg-layer-row').count();
  /** 切到面板组的哪个标签。 */
  const showTab = async (label) => {
    await page.locator('.dv-tab', { hasText: label }).click();
  };
  // 对象列表是打开文档之后才取回来的
  const textObjectIds = () =>
    page.evaluate(() => {
      const state = window.__magpdf.store.getState();
      const doc = state.documents[state.activeDocumentId];
      return doc.snapshot.pages[0].objects.filter((o) => o.type === 'text').map((o) => o.id);
    });
  await waitFor(
    '第 1 页的五千个文字对象取回来',
    async () => (await textObjectIds()).length === ROWS * WORDS,
    30_000,
  );
  const textIds = await textObjectIds();
  await installEditTimer(page, 'Arrow');

  // 引擎认得 text.names 时行上写文字内容，读五次记时间
  const engineInfo = await engineDoc(page);
  const namesParams = { docId: engineInfo.docId, pageId: engineInfo.pageIds[0] };
  const named = !(await engineTry(page, 'text.names', namesParams)).err;
  let namesMs = null;
  if (named) {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const { ms, count } = await page.evaluate(async (params) => {
        const started = performance.now();
        const found = await window.__TAURI_INTERNALS__.invoke('engine_request', {
          method: 'text.names',
          params,
        });
        return { ms: performance.now() - started, count: found.names.length };
      }, namesParams);
      assert.equal(count, ROWS * WORDS, '每个词一个名字');
      samples.push(ms);
    }
    namesMs = summarize(samples);
  }
  /** 从下往上第 `i` 个对象行上应当写的字 */
  const expectedName = (i, object) => (named ? `w${String(i).padStart(4, '0')}` : object);

  /** 在页面里换选中的对象，等到下一帧画完（两个 requestAnimationFrame）；返回墙钟毫秒数。 */
  const select = (id) =>
    page.evaluate(async (id) => {
      const state = window.__magpdf.store.getState();
      const started = performance.now();
      state.setSelection(state.activeDocumentId, [id]);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return performance.now() - started;
    }, id);
  /** 选相隔很远的两个：上一次选中的一行、这一次的一行都要变。 */
  const pick = (i) => textIds[(i * 997 + 13) % textIds.length];

  /**
   * 换选中的对象 `rounds` 次：记主线程这段时间里脚本、样式重算、布局各花了多久，和墙钟总共多久（毫秒）。
   */
  const selectionCost = async (label) => {
    const samples = [];
    for (let i = 0; i < rounds; i++) {
      const before = await metrics();
      const wall = await select(pick(i));
      const after = await metrics();
      samples.push({
        wall,
        script: (after.script - before.script) * 1000,
        style: (after.style - before.style) * 1000,
        layout: (after.layout - before.layout) * 1000,
        task: (after.task - before.task) * 1000,
      });
      await sleep(30);
    }
    const column = (key) => summarize(samples.map((sample) => sample[key]));
    return {
      label,
      wallMs: column('wall'),
      scriptMs: column('script'),
      styleMs: column('style'),
      layoutMs: column('layout'),
      mainThreadMs: column('task'),
    };
  };

  /** 选中一个对象，按方向键微移 `count` 次：每次按下到收到 doc.changed、到画面重画完。 */
  const nudges = async (count) => {
    await select(textIds[Math.floor(textIds.length / 2)]);
    const version = () =>
      page.evaluate(() => {
        const state = window.__magpdf.store.getState();
        return state.documents[state.activeDocumentId].snapshot.version;
      });
    const first = await page.evaluate(() => window.__editTimer.samples.length);
    let at = await version();
    for (let i = 0; i < count; i++) {
      const before = await page.evaluate(() => window.__editTimer.samples.length);
      await page.keyboard.press(i % 2 === 0 ? 'ArrowRight' : 'ArrowLeft');
      await editSettled(page, ++at, `第 ${i + 1} 次微移`);
      await waitFor(
        '重画完的记录',
        () => page.evaluate((now) => window.__editTimer.samples.length > now, before),
        5_000,
      );
      await sleep(30);
    }
    const samples = await page.evaluate((first) => window.__editTimer.samples.slice(first), first);
    return {
      changedMs: summarize(samples.map((sample) => sample.changed)),
      repaintedMs: summarize(samples.map((sample) => sample.repainted)),
    };
  };

  /**
   * 诊断：跑 `work` 的时候抓浏览器的跟踪和 CPU 采样，返回：主线程上各类事件的次数和总用时、用时 1 ms 以上的布局
   * 碰了多少对象、自己用时最多的函数（`times` 是 `work` 里操作的次数，用时按每次操作平均）、页面里 DOM 改了多少处。
   */
  const diagnosis = async (work, times) => {
    await page.evaluate(() => {
      window.__mutations = 0;
      window.__added = 0;
      const observer = new MutationObserver((records) => {
        window.__mutations += records.length;
        for (const record of records) window.__added += record.addedNodes.length;
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      window.__observer = observer;
    });
    const events = [];
    const onData = ({ value }) => events.push(...value);
    cdp.on('Tracing.dataCollected', onData);
    const complete = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.start', {
      categories: 'devtools.timeline',
      transferMode: 'ReportEvents',
    });
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
    await cdp.send('Profiler.start');
    await work();
    const { profile } = await cdp.send('Profiler.stop');
    await cdp.send('Tracing.end');
    await complete;
    cdp.off('Tracing.dataCollected', onData);
    const dom = await page.evaluate(() => {
      window.__observer.takeRecords();
      window.__observer.disconnect();
      return { changes: window.__mutations, nodesAdded: window.__added };
    });

    const mainThread = events.find(
      (event) => event.name === 'thread_name' && event.args?.name === 'CrRendererMain',
    );
    const onMain = events.filter(
      (event) => event.pid === mainThread?.pid && event.tid === mainThread?.tid && event.ph === 'X',
    );
    const byName = new Map();
    for (const event of onMain) {
      const entry = byName.get(event.name) ?? { count: 0, ms: 0 };
      entry.count++;
      entry.ms += (event.dur ?? 0) / 1000;
      byName.set(event.name, entry);
    }
    const kinds = {};
    const wanted = ['RunTask', 'FunctionCall', 'UpdateLayoutTree', 'Layout', 'PrePaint', 'Paint'];
    for (const name of [...wanted, 'Layerize', 'Commit', 'MinorGC', 'MajorGC']) {
      const entry = byName.get(name);
      if (entry) kinds[name] = { count: entry.count, ms: round1(entry.ms) };
    }
    const layouts = onMain
      .filter((event) => event.name === 'Layout' && (event.dur ?? 0) >= 1000)
      .map((event) => ({
        ms: round1((event.dur ?? 0) / 1000),
        dirty: event.args?.beginData?.dirtyObjects,
        total: event.args?.beginData?.totalObjects,
        partial: event.args?.beginData?.partialLayout,
      }));

    const own = new Map();
    const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
    profile.samples.forEach((id, i) => {
      const frame = nodes.get(id).callFrame;
      const where = `${frame.functionName || '(匿名)'} ${basename(frame.url) || '-'}:${frame.lineNumber + 1}`;
      own.set(where, (own.get(where) ?? 0) + (profile.timeDeltas[i] ?? 0) / 1000);
    });
    const hot = [...own.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 14)
      .map(([where, ms]) => `${round1(ms / times)} ms  ${where}`);
    return { operations: times, kinds, layouts, dom, hot };
  };

  /**
   * 键盘：焦点放到最后一行的对象上（它在屏外），按 Shift+Tab 往回走。每一行有三个停靠点（显示、锁定、对象本身），
   * 走 3 × 40 次，到倒数第 41 行的对象：它要被排版出来、滚进视野，按回车选中它。
   * （Tab 在这个程序里是“显示、隐藏面板”的快捷键，图层面板里不拿它走焦点，所以用 Shift+Tab。）
   * 返回那一行的名字。
   */
  const keyboardWorks = async () => {
    const back = 40;
    await showTab('图层');
    await waitFor('图层面板画满五千行', async () => (await rows()) === ROWS * WORDS, 30_000);
    if (named) {
      // 最上面一行是最后画的那个词
      await waitFor(
        '名字读到了',
        async () =>
          (await page.locator('.mg-layer-row .mg-layer-name').first().textContent()) ===
          expectedName(ROWS * WORDS - 1),
        10_000,
      );
    }
    await page.locator('.mg-layer-row').last().locator('button.mg-layer').focus();
    // 沿途记下焦点在哪，出了错好看它是从哪一步偏的
    const trail = [];
    for (let i = 0; i < 3 * back; i++) {
      await page.keyboard.press('Shift+Tab');
      if (i < 6 || i % 20 === 0) {
        trail.push(
          await page.evaluate(() => {
            const active = document.activeElement;
            const row = active?.closest('.mg-layer-row');
            const index = row ? [...document.querySelectorAll('.mg-layers > li')].indexOf(row) : -1;
            return `${active?.tagName}.${active?.className}@${index}`;
          }),
        );
      }
    }
    const focused = await page.evaluate(() => {
      const active = document.activeElement;
      const row = active?.closest('.mg-layer-row');
      const scroller = row?.closest('.mg-panel-body');
      if (!row || !scroller) return null;
      const box = scroller.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      return {
        index: [...document.querySelectorAll('.mg-layers > li')].indexOf(row),
        onObject: active.matches('button.mg-layer'),
        name: row.querySelector('.mg-layer-name')?.textContent ?? null,
        inView: rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      };
    });
    assert.ok(focused, `Shift+Tab 之后焦点还在图层行里，沿途 ${trail.join(' ')}`);
    assert.equal(
      focused.index,
      ROWS * WORDS - 1 - back,
      `焦点走到了倒数第 ${back + 1} 行：${JSON.stringify(focused)}，沿途 ${trail.join(' ')}`,
    );
    assert.ok(focused.onObject, `焦点在那一行的对象上：${JSON.stringify(focused)}`);
    assert.ok(focused.inView, `那一行滚进了视野：${JSON.stringify(focused)}`);
    const { x, y, width, height } = focused.rect;
    await page.screenshot({
      path: join(
        shots,
        withoutContentVisibility ? 'layers-focus-ring-nocv.png' : 'layers-focus-ring.png',
      ),
      clip: {
        x: Math.max(0, x - 8),
        y: Math.max(0, y - 8),
        width: width + 16,
        height: height + 16,
      },
    });
    // 从下往上第 `back` 个对象
    const object = await page.evaluate((back) => {
      const state = window.__magpdf.store.getState();
      return state.documents[state.activeDocumentId].snapshot.pages[0].objects[back];
    }, back);
    assert.equal(focused.name, expectedName(back, object.name), '那一行写的字');
    await page.keyboard.press('Enter');
    await waitFor(
      '回车选中了那一行的对象',
      () =>
        page.evaluate((id) => {
          const state = window.__magpdf.store.getState();
          const doc = state.documents[state.activeDocumentId];
          return doc.selection.length === 1 && doc.selection[0] === id;
        }, object.id),
      5_000,
    );
    return focused.name;
  };

  /** 图层列表从头滚到底分 `rounds` 步，每步等两帧画完：墙钟和主线程时间（毫秒） */
  const scrollCost = async () => {
    const samples = [];
    for (let i = 0; i < rounds; i++) {
      const before = await metrics();
      const wall = await page.evaluate(
        async ([i, rounds]) => {
          const scroller = document.querySelector('.mg-layers').closest('.mg-panel-body');
          const started = performance.now();
          scroller.scrollTop = ((i + 1) / rounds) * (scroller.scrollHeight - scroller.clientHeight);
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          return performance.now() - started;
        },
        [i, rounds],
      );
      const after = await metrics();
      samples.push({ wall, task: (after.task - before.task) * 1000 });
      await sleep(30);
    }
    const column = (key) => summarize(samples.map((sample) => sample[key]));
    return { wallMs: column('wall'), mainThreadMs: column('task') };
  };

  // 默认的版面：图层面板开着，五千个对象它列五千行
  await waitFor('图层面板画满五千行', async () => (await rows()) === ROWS * WORDS, 30_000);

  if (diagnose) {
    await selectionCost('预热');
    const report = {};
    for (const [label, tab, expected] of [
      ['图层面板开着', '图层', ROWS * WORDS],
      ['图层面板收起', '页面', 0],
    ]) {
      await showTab(tab);
      await waitFor(label, async () => (await rows()) === expected, 30_000);
      report[`${label}：换选区`] = await diagnosis(async () => {
        for (let i = 0; i < 5; i++) {
          await select(pick(100 + i));
          await sleep(30);
        }
      }, 5);
      report[`${label}：微移`] = await diagnosis(() => nudges(5), 5);
    }
    console.log(JSON.stringify(report, null, 1));
  } else {
    const keyboard = await keyboardWorks();
    const warm = await selectionCost('预热');
    const selectionWith = await selectionCost('图层面板开着');
    const nudgeWith = await nudges(rounds);
    const scroll = await scrollCost();

    // 收起：切到“页面”标签
    await showTab('页面');
    await waitFor('图层面板收起', async () => (await rows()) === 0, 5_000);
    const selectionWithout = await selectionCost('图层面板收起');
    const nudgeWithout = await nudges(rounds);

    // 再打开，回到五千行
    await showTab('图层');
    await waitFor('图层面板又画满五千行', async () => (await rows()) === ROWS * WORDS, 30_000);

    const panelCost = {
      scriptMs: round1(selectionWith.scriptMs.median - selectionWithout.scriptMs.median),
      styleMs: round1(selectionWith.styleMs.median - selectionWithout.styleMs.median),
      layoutMs: round1(selectionWith.layoutMs.median - selectionWithout.layoutMs.median),
      mainThreadMs: round1(
        selectionWith.mainThreadMs.median - selectionWithout.mainThreadMs.median,
      ),
    };
    const result = {
      objects: ROWS * WORDS,
      rounds,
      namesMs,
      scroll,
      selection: { with: selectionWith, without: selectionWithout, panelCost },
      nudge: { with: nudgeWith, without: nudgeWithout },
      warm: warm.mainThreadMs,
      keyboard,
    };
    console.log(JSON.stringify(result));

    // 方案第 7 节的线：选区变化让图层面板多花的主线程时间 < 30 ms；改动到重画完的中位数 < 150 ms（默认版面，图层面板开着）
    if (!withoutContentVisibility) {
      assert.ok(
        panelCost.mainThreadMs < 30,
        `选区变化时图层面板多花的主线程时间要在 30 ms 以内：${JSON.stringify(result)}`,
      );
      assert.ok(
        nudgeWith.repaintedMs.median < 150,
        `图层面板开着，改动到重画完的中位数要在 150 ms 以内：${JSON.stringify(result)}`,
      );
    }
  }
} finally {
  await browser?.close().catch(() => undefined);
  app?.kill();
  await sleep(200);
  await cleanUp(scratch);
}
